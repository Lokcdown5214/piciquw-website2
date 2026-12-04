let state = {
    currentPage: 'home',
    selectedCountry: 'KR',
    statusFilter: 'ALL',
    qnaCategory: '',            // id kategori QnA yang sedang dibuka (kosong = kategori pertama)
    openQnaIndex: -1,
    qnaCategories: [],
    qnaItems: [],
    user: null,                 // admin yang sedang login (null = bukan admin)
    adminLookupError: '',       // pesan galat saat membaca tabel admins (untuk pesan login)
    customer: null,             // akun customer yang sedang login
    myInvoices: [],             // tagihan milik customer yang login
    authMode: 'login',          // 'login' | 'register' di modal akun customer
    comingSoonMap: { KR: false, CH: false, JP: true, THAI: true },
    simOverrides: {},           // kurs kalkulator yang diubah admin (tabel country_settings)
    batches: [],
    invoices: [],
    products: [],
    productVariants: [],
    auditLog: [],
    profiles: [],              // daftar akun customer (khusus admin)
    profile: null,             // profil customer yang sedang login
    orderFilter: 'ALL',
    proofSigned: {},           // cache signed URL bukti bayar (bucket privat)
    detailVariantId: null,
    checkoutVariantId: null,
    adminInvoiceFilter: 'ALL',
    adminInvoiceLimit: 20,
    customerLimit: 20,
    orderLimit: 12,
    activeCustomerInvoice: null,
    formInvoiceKey: null,
    serverOffsetMs: 0,
    selectedProofFile: null,
    reviewPhotoFile: null,
    checkoutProductId: null,
    checkoutMode: 'single',
    cart: loadCart(),
    marketCategory: 'ALL',
    marketSearch: '',
    marketSort: 'newest',
    marketCountry: 'ALL',
    marketPriceRange: 'ALL',
    detailProductId: null,
    productImageFiles: [],
    voucher: { code: '', discount: 0 },
    marketSections: [],
    marketSectionItems: [],
    homeSettings: null,        // pengaturan tampilan beranda (produk carousel & angka pencapaian)
    adminEmails: [],
    vouchers: [],
    voucherStats: {},
    reviews: [],              // testimoni/ulasan produk (customer & manual admin)
    invoiceCustomerCleared: false,   // admin menekan "Lepas" pada tautan akun tagihan
    announcement: null,              // banner pengumuman dari admin
    policies: [],                    // kebijakan pembatalan/refund dari admin
    wishlist: [],                    // produk yang disimpan customer
    marketWishlistOnly: false,       // filter marketplace: hanya produk disimpan
    guestInvoices: [],               // hasil pencarian tagihan lama tanpa akun
    restockRequests: [],
    // Sengaja kosong: kalau data payment_settings gagal dimuat, customer tidak boleh
    // melihat nomor rekening karangan. UI menampilkan pesan "hubungi admin" saja.
    paymentSettings: {
        qris_url: '',
        payment_methods: [],
        payment_note: '',
        order_expiry_hours: 24
    }
};

let sb = null;
let countdownInterval = null;

// QRIS hanya ditampilkan untuk tagihan sampai nominal ini. Di atasnya customer wajib transfer bank.
const QRIS_MAX_AMOUNT = 200000;

// Bucket publik khusus foto testimoni (terpisah dari bucket bukti bayar yang privat).
const REVIEW_BUCKET = 'piciquw-reviews';

// Kalau yang ditempel di config.js adalah alamat REST ("https://xxxx.supabase.co/rest/v1/"),
// ambil bagian utamanya saja ("https://xxxx.supabase.co") supaya login, storage, dan realtime tidak 404.
function normalizeSupabaseUrl(raw) {
    try { return new URL(String(raw).trim()).origin; } catch (_) { return raw; }
}

// Daftar admin hanya dibaca dari tabel `admins` di database, bukan dari kode
// website, supaya email admin tidak ikut terekspos di file publik.
function isAuthorizedAdmin(user) {
    if (!user || !user.email) return false;
    return state.adminEmails.includes(String(user.email).toLowerCase());
}

// Admin dicek ke tabel admins. Untuk yang bukan admin, RLS hanya mengizinkan
// membaca baris miliknya sendiri, jadi daftar admin tidak bisa diintip.
async function resolveAdmin(user) {
    if (!user || !user.email) return null;
    if (!sb) return null;

    const email = String(user.email).toLowerCase();

    // Email owner dari js/config.js selalu dianggap admin, termasuk saat tabel
    // `admins` belum ada. Jadi pemilik tetap bisa masuk sebelum setup.sql jalan.
    const ownerEmail = String(typeof OWNER_EMAIL === 'string' ? OWNER_EMAIL : '').trim().toLowerCase();

    const { data, error } = await sb.from('admins').select('email').order('created_at', { ascending: true });
    if (error) {
        console.warn('Gagal memeriksa daftar admin:', error.message);
        // Disimpan supaya login bisa menjelaskan penyebabnya (tabel belum ada, RLS, dsb).
        state.adminLookupError = error.message || 'tabel admins tidak bisa dibaca';
        state.adminEmails = ownerEmail ? [ownerEmail] : [];
        return ownerEmail && email === ownerEmail ? user : null;
    }

    state.adminLookupError = '';
    state.adminEmails = (data || []).map(row => (row.email || '').toLowerCase());
    if (ownerEmail && !state.adminEmails.includes(ownerEmail)) state.adminEmails.push(ownerEmail);

    return isAuthorizedAdmin(user) ? user : null;
}

// Satu sesi Supabase dipakai untuk dua peran: admin (state.user) dan customer (state.customer).
// Admin tidak sekaligus jadi customer, supaya panel admin dan keranjang tidak bercampur.
async function applyAuthSession(user) {
    const adminUser = await resolveAdmin(user);

    // Admin yang sudah memasang 2FA belum dianggap masuk sebelum kode 6 digit
    // dari authenticator diverifikasi (level sesi harus naik ke aal2).
    if (adminUser && await adminSessionNeedsMfa()) {
        pendingAdminUser = adminUser;
        state.user = null;
        state.customer = null;
        state.myInvoices = [];
        renderAccountUI();
        openAdminMfaChallenge();
        return;
    }

    pendingAdminUser = null;
    state.user = adminUser;
    state.customer = (user && !state.user)
        ? {
            id: user.id,
            email: user.email || '',
            name: (user.user_metadata?.full_name || user.user_metadata?.name || (user.email || '').split('@')[0] || '').trim()
        }
        : null;

    if (!state.customer) state.myInvoices = [];
    renderAccountUI();

    if (state.user) refreshAdminMfaStatus();
}

// Semua pesanan marketplace milik customer yang sedang login (RLS membatasi ke barisnya sendiri).
async function fetchMyInvoices() {
    if (!sb || !state.customer) return [];
    try {
        const { data, error } = await sb
            .from('invoices')
            .select('*')
            .eq('user_id', state.customer.id)
            .order('created_at', { ascending: false });
        if (error) throw error;
        return data || [];
    } catch (err) {
        console.warn('Gagal memuat pesanan customer:', err?.message || err);
        return [];
    }
}

// ==================== MENU NAVIGASI DI HP ====================
// Dua hal diatur di sini:
// 1. Kalau jumlah menu yang tampil ganjil, tombol terakhir diletakkan di tengah.
// 2. User bisa menyembunyikan / menampilkan menu di HP (diingat di perangkat ini).
const MOBILE_NAV_KEY = 'piciquw-nav-hidden';

function readMobileNavHidden() {
    try { return localStorage.getItem(MOBILE_NAV_KEY) === '1'; } catch (err) { return false; }
}

function applyMobileNavState(hidden) {
    const nav = document.getElementById('main-nav');
    const toggle = document.getElementById('nav-toggle');
    if (nav) nav.classList.toggle('nav-collapsed', hidden);
    if (toggle) {
        toggle.setAttribute('aria-expanded', hidden ? 'false' : 'true');
        const label = hidden ? 'Tampilkan menu' : 'Sembunyikan menu';
        toggle.setAttribute('aria-label', label);
        toggle.title = label;
    }
    const showIcon = document.getElementById('nav-toggle-icon-show');
    const hideIcon = document.getElementById('nav-toggle-icon-hide');
    if (showIcon) showIcon.classList.toggle('hidden', !hidden);
    if (hideIcon) hideIcon.classList.toggle('hidden', hidden);
}

function toggleMobileNav() {
    const nav = document.getElementById('main-nav');
    if (!nav) return;
    const hidden = !nav.classList.contains('nav-collapsed');
    applyMobileNavState(hidden);
    try { localStorage.setItem(MOBILE_NAV_KEY, hidden ? '1' : '0'); } catch (err) { /* mode privat */ }
}

// Menu yang tampil bisa berkurang (Dashboard untuk admin, "Masuk" setelah login),
// jadi hitung ulang tiap kali tampilan diperbarui.
function updateNavLayout() {
    const nav = document.getElementById('main-nav');
    if (!nav) return;
    const pills = [...nav.querySelectorAll('.nav-pill')];
    pills.forEach(btn => btn.classList.remove('nav-last'));
    const visible = pills.filter(btn => !btn.classList.contains('hidden'));
    if (visible.length % 2 === 1) visible[visible.length - 1].classList.add('nav-last');
}

// ==================== PUSAT BANTUAN: TANYA PICIQUW & TANYA ADMIN ====================
// "Tanya PICIQUW" menjawab pertanyaan dari panduan yang sudah ada di situs
// (aturan order/pembayaran + QnA & kebijakan yang diatur admin), jadi gratis,
// tanpa API berbayar, dan tetap jalan walau koneksi lambat.
// "Tanya Admin" langsung membuka LINE admin.
const CS_HIDDEN_KEY = 'piciquw-cs-hidden';
const CS_ADMIN_URL = 'https://line.me/ti/p/xB6NJvKz2t';

// Kata yang terlalu umum, tidak dipakai untuk mencocokkan pertanyaan.
const CS_STOPWORDS = new Set([
    'yang', 'untuk', 'saya', 'aku', 'kak', 'kaka', 'min', 'admin', 'piciquw', 'gimana', 'bagaimana',
    'apa', 'itu', 'ini', 'bisa', 'kah', 'dong', 'ya', 'nya', 'dengan', 'atau', 'dan', 'dari', 'kalau',
    'mau', 'ingin', 'gak', 'ga', 'tidak', 'engga', 'adalah', 'cara', 'berapa', 'kapan', 'dimana', 'mana',
    'sudah', 'belum', 'harus', 'cukup', 'juga', 'sih', 'deh', 'aja', 'saja', 'punya', 'kamu', 'kau',
    'kami', 'kita', 'ada', 'buat', 'bikin', 'nih', 'tuh', 'kok', 'kenapa', 'napa', 'tolong', 'minta',
    'boleh', 'pakai', 'bagi', 'pada', 'sama', 'biar', 'jadi', 'masih', 'the', 'and', 'you'
]);

// Jawaban inti. QnA dari admin dan kebijakan refund ditambahkan saat diminta,
// supaya teks terbaru dari Dashboard ikut terpakai.
const CS_KNOWLEDGE = [
    {
        id: 'order',
        title: 'Cara order',
        desc: 'Ikut PO & isi form order',
        icon: 'package',
        keywords: ['order', 'pesan', 'pesanan', 'beli', 'belanja', 'checkout', 'po', 'preorder', 'keranjang', 'marketplace', 'form', 'cara order'],
        answer: '<strong>Cara order di PICIQUW:</strong><br>1. Buka menu <strong>Marketplace</strong>.<br>2. Pilih produk &amp; variannya, lalu klik <strong>Beli</strong> (atau masukkan ke keranjang).<br>3. Isi nama, kontak LINE/WhatsApp, dan catatan, lalu klik <strong>Buat Pesanan</strong>.<br>4. Kode tagihan langsung muncul dan kamu diarahkan ke halaman <strong>Cek Tagihan</strong>.<br><br>Pesanan diproses setelah bukti bayar diverifikasi admin.'
    },
    {
        id: 'bayar',
        title: 'Pembayaran',
        desc: 'QRIS, transfer, kode unik',
        icon: 'credit-card',
        keywords: ['bayar', 'pembayaran', 'transfer', 'qris', 'rekening', 'bank', 'ewallet', 'e-wallet', 'dana', 'ovo', 'gopay', 'shopeepay', 'kode unik', 'nominal', 'lunas', 'dp', 'cicil'],
        answer: 'Pembayaran lewat halaman <strong>Cek Tagihan</strong>: masukkan kode tagihan (contoh <code>PCQ-7K4M-X9QA</code>), lalu transfer <strong>pas</strong> sesuai total yang tertera.<br><br>&bull; Total sudah termasuk <strong>kode unik 1–99 rupiah</strong>, jangan dibulatkan.<br>&bull; <strong>QRIS</strong> hanya untuk tagihan sampai <strong>Rp 200.000</strong>; di atas itu pakai transfer bank / e-wallet.<br>&bull; Pembayaran memakai <strong>Bayar Lunas</strong> (tidak ada DP).<br>&bull; Setelah transfer, unggah screenshot bukti bayar di halaman tagihan yang sama.'
    },
    {
        id: 'kirim',
        title: 'Pengiriman',
        desc: 'Estimasi barang sampai',
        icon: 'truck',
        keywords: ['kirim', 'pengiriman', 'ongkir', 'paket', 'resi', 'batch', 'tracker', 'estimasi', 'lama', 'sampai', 'gudang', 'konsolidasi', 'shipping', 'otw', 'done', 'wh'],
        answer: 'Alur paket bisa dipantau di menu <strong>Batch Tracker</strong> (KR, CH, JP, THAI). Tahapannya: <strong>Pre-order &rarr; Shipping &rarr; WH Luar &rarr; OTW INA &rarr; WH INA &rarr; Pelunasan &rarr; Done</strong>.<br><br>Pengiriman ke rumah dilakukan lewat <strong>checkout Shopee</strong> memakai link packing yang muncul di halaman tagihan (opsi CO Shopee). Ongkir lokal dihitung Shopee saat checkout.'
    },
    {
        id: 'shopee',
        title: 'CO Shopee',
        desc: 'Checkout barang via Shopee',
        icon: 'shopping-bag',
        keywords: ['shopee', 'packing', 'link', 'ditimbun', 'titip', 'simpan', 'penitipan', 'co'],
        answer: '<strong>CO Shopee</strong> &mdash; link checkout packing Shopee langsung muncul di halaman Cek Tagihan begitu bukti bayar terkirim, lalu barang dikirim ke rumah lewat Shopee.<br><br><strong>Ditimbun</strong> &mdash; barang disimpan dulu oleh admin, jadi tidak ada link checkout. Barang bisa diminta dikirim kapan saja.'
    },
    {
        id: 'cektagihan',
        title: 'Cek tagihan',
        desc: 'Lupa kode tagihan',
        icon: 'receipt',
        keywords: ['tagihan', 'invoice', 'kode', 'lupa', 'cek', 'lihat'],
        answer: 'Buka menu <strong>Cek Tagihan</strong>, masukkan <strong>kode tagihan</strong> (contoh <code>PCQ-7K4M-X9QA</code>), lalu klik <strong>Lihat Tagihan</strong>.<br><br>Lupa kodenya? Isi nama + kontak yang dipakai saat memesan di formulir pencarian tagihan pada halaman yang sama.'
    },
    {
        id: 'denda',
        title: 'Denda telat',
        desc: 'Batas 3 hari & denda harian',
        icon: 'alarm-clock',
        keywords: ['denda', 'telat', 'terlambat', 'batas', 'tempo', 'grace', '72', 'penalti', 'hari'],
        answer: 'Tagihan bebas denda <strong>3 hari (72 jam)</strong> sejak dibuat. Lewat dari itu dikenakan <strong>Rp 2.000 per hari</strong> sampai tagihan ditandai <strong>Lunas</strong>.<br><br>Sisa waktunya bisa dilihat langsung di halaman tagihan.'
    },
    {
        id: 'bukti',
        title: 'Bukti ditolak',
        desc: 'Upload ulang bukti bayar',
        icon: 'image',
        keywords: ['bukti', 'ditolak', 'tolak', 'upload', 'unggah', 'screenshot', 'foto', 'verifikasi', 'buram', 'blur'],
        answer: 'Kalau status tagihanmu <strong>Bukti Ditolak</strong>, biasanya fotonya buram atau nominal/tujuan transfer belum sesuai.<br><br>Buka lagi kode tagihanmu, baca catatan admin, lalu unggah ulang screenshot bukti bayar yang jelas. Kalau masih ditolak, tanya admin lewat LINE ya.'
    },
    {
        id: 'refund',
        title: 'Pembatalan & refund',
        desc: 'Aturan batal / refund',
        icon: 'rotate-ccw',
        keywords: ['refund', 'batal', 'pembatalan', 'uang', 'kembali', 'cancel', 'retur', 'penitipan', 'ganti'],
        answer: 'Kebijakan pembatalan, refund, dan penitipan diatur admin dan bisa dibaca lengkap di halaman <strong>QnA &amp; Kontak</strong>.'
    },
    {
        id: 'akun',
        title: 'Akun & pesanan',
        desc: 'Masuk, riwayat pesanan',
        icon: 'user-round',
        keywords: ['akun', 'masuk', 'login', 'daftar', 'riwayat', 'history', 'line', 'password', 'sandi', 'lupa password'],
        answer: 'Klik <strong>Masuk</strong> di menu untuk daftar/masuk (bisa juga dengan LINE). Setelah masuk, tombolnya berubah jadi <strong>Pesanan Saya</strong> dan semua tagihanmu terkumpul di sana.<br><br>Tidak mau pakai akun? Cek tagihan tetap bisa lewat menu <strong>Cek Tagihan</strong> dengan nama + kontak saat memesan.'
    },
    {
        id: 'admin',
        title: 'Tanya admin',
        desc: 'LINE @piciquw',
        icon: 'headset',
        keywords: ['admin', 'line', 'kontak', 'hubungi', 'cs', 'customer service', 'manusia', 'orang', 'wa', 'whatsapp', 'nomor'],
        answer: 'Admin PICIQUW aktif di <strong>LINE @piciquw</strong>. Klik <a href="https://line.me/ti/p/xB6NJvKz2t" target="_blank" rel="noopener noreferrer">di sini</a> untuk langsung membuka chat admin, atau klik tombol <strong>Tanya Admin</strong> di kanan bawah.'
    }
];

// Topik yang tampil di awal panel chat.
const CS_POPULAR_TOPICS = ['order', 'bayar', 'kirim', 'shopee'];

function csNormalize(text) {
    return String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function csTokens(text) {
    return csNormalize(text).split(' ').filter(word => word.length >= 3 && !CS_STOPWORDS.has(word));
}

// QnA yang dipublikasikan admin + kebijakan refund ikut dijadikan sumber jawaban.
function getCsKnowledge() {
    const entries = CS_KNOWLEDGE.map(item => ({ ...item, keywords: [...item.keywords] }));

    const policies = getActivePolicies();
    if (policies.length) {
        const refund = entries.find(item => item.id === 'refund');
        if (refund) {
            refund.answer += '<br><br><strong>Kebijakan dari admin:</strong><br>' + policies.slice(0, 3).map(policy =>
                '&bull; <strong>' + escapeHtml(policy.question) + '</strong><br>' + escapeHtml(policy.answer).replace(/\r?\n/g, '<br>')
            ).join('<br><br>');
        }
    }

    (state.qnaItems || [])
        .filter(item => item && item.is_published && String(item.question || '').trim() && String(item.answer || '').trim())
        .slice(0, 40)
        .forEach(item => {
            entries.push({
                id: 'qna-' + item.id,
                title: item.question,
                desc: '',
                icon: 'help-circle',
                keywords: csTokens(item.question),
                answer: item.answer
            });
        });

    return entries;
}

function csScore(entry, tokens, normalizedQuery) {
    const bag = new Set();
    (entry.keywords || []).forEach(keyword => csTokens(keyword).forEach(token => bag.add(token)));
    csTokens(entry.title).forEach(token => bag.add(token));

    // Kata yang ada di judul topik lebih kuat daripada yang hanya ada di kata kunci.
    const titleBag = new Set(csTokens(entry.title));

    let score = 0;
    tokens.forEach(token => {
        if (titleBag.has(token)) { score += 4; return; }
        if (bag.has(token)) { score += 3; return; }
        if (token.length >= 4) {
            for (const word of bag) {
                if (word.startsWith(token) || token.startsWith(word)) { score += 2; break; }
            }
        }
    });

    // Judul yang disebut utuh dapat bobot lebih besar.
    const title = csNormalize(entry.title);
    if (title.length >= 6 && normalizedQuery.includes(title)) score += 5;

    return score;
}

function csFindEntry(query) {
    const tokens = csTokens(query);
    if (!tokens.length) return null;

    const normalizedQuery = csNormalize(query);
    let best = null;
    let bestScore = 0;

    getCsKnowledge().forEach(entry => {
        const score = csScore(entry, tokens, normalizedQuery);
        if (score > bestScore) { bestScore = score; best = entry; }
    });

    return bestScore >= 3 ? best : null;
}

function renderCsTopics() {
    const box = document.getElementById('cs-topics');
    if (!box) return;

    const entries = getCsKnowledge();
    box.innerHTML = CS_POPULAR_TOPICS
        .map(id => entries.find(item => item.id === id))
        .filter(Boolean)
        .map(item => `
            <button type="button" class="cs-topic" data-cs-ask="${escapeHtml(item.id)}">
                <span class="cs-topic-icon"><i data-lucide="${escapeHtml(item.icon)}" class="w-3.5 h-3.5"></i></span>
                <span class="cs-topic-title">${escapeHtml(item.title)}</span>
                <span class="cs-topic-desc">${escapeHtml(item.desc)}</span>
            </button>
        `).join('');

    if (window.lucide) lucide.createIcons();
}

function csScrollToBottom() {
    const body = document.getElementById('cs-chat-body');
    if (body) body.scrollTop = body.scrollHeight;
}

function csAppendMessage(role, content) {
    const body = document.getElementById('cs-chat-body');
    if (!body) return;

    const wrapper = document.createElement('div');
    wrapper.className = `cs-msg ${role === 'user' ? 'cs-msg-user' : 'cs-msg-bot'}`;
    wrapper.innerHTML = role === 'user'
        ? `<div class="cs-bubble cs-bubble-user">${escapeHtml(content)}</div>`
        : `<span class="cs-avatar" aria-hidden="true"><img src="assets/logo-piciquw-256.jpg" alt="" width="30" height="30" loading="lazy"></span>`
            + `<div class="cs-bubble">${sanitizeQnaHtml(content)}</div>`;

    body.appendChild(wrapper);
    csScrollToBottom();
}

function csShowTyping() {
    const body = document.getElementById('cs-chat-body');
    if (!body) return null;

    const typing = document.createElement('div');
    typing.className = 'cs-msg cs-msg-bot cs-typing';
    typing.innerHTML = '<span class="cs-avatar" aria-hidden="true"><img src="assets/logo-piciquw-256.jpg" alt="" width="30" height="30" loading="lazy"></span>'
        + '<div class="cs-bubble"><span class="cs-dot-anim"></span><span class="cs-dot-anim"></span><span class="cs-dot-anim"></span></div>';
    body.appendChild(typing);
    csScrollToBottom();
    return typing;
}

function csRelatedTopics(id) {
    const map = {
        order: ['bayar', 'kirim'],
        bayar: ['cektagihan', 'denda'],
        cektagihan: ['bayar', 'bukti'],
        kirim: ['shopee', 'admin'],
        shopee: ['kirim', 'admin'],
        denda: ['bayar', 'admin'],
        bukti: ['bayar', 'admin'],
        refund: ['admin'],
        akun: ['cektagihan', 'admin'],
        admin: ['order']
    };
    return map[id] || ['order', 'bayar'];
}

function csSuggest(ids) {
    const body = document.getElementById('cs-chat-body');
    if (!body) return;

    const entries = getCsKnowledge();
    const items = ids.map(id => entries.find(item => item.id === id)).filter(Boolean);
    if (!items.length) return;

    const wrap = document.createElement('div');
    wrap.className = 'cs-suggest';
    // "Tanya admin" langsung membuka LINE admin, bukan jawaban teks lagi.
    wrap.innerHTML = items.map(item => item.id === 'admin'
        ? `<a class="cs-topic cs-topic-link" href="${CS_ADMIN_URL}" target="_blank" rel="noopener noreferrer"><span class="cs-topic-title">Tanya admin</span><i data-lucide="external-link" class="w-3.5 h-3.5"></i></a>`
        : `<button type="button" class="cs-topic" data-cs-ask="${escapeHtml(item.id)}"><span class="cs-topic-title">${escapeHtml(item.title)}</span></button>`
    ).join('');
    body.appendChild(wrap);
    if (window.lucide) lucide.createIcons();
    csScrollToBottom();
}

// Nomor urut supaya jawaban lama tidak muncul menimpa pertanyaan baru.
let csReplySeq = 0;

function askCsQuestion(question, entry) {
    if (!document.getElementById('cs-chat-body')) return;

    csAppendMessage('user', question);

    const seq = ++csReplySeq;
    const match = entry || csFindEntry(question);
    const typing = csShowTyping();

    window.setTimeout(() => {
        if (typing) typing.remove();
        if (seq !== csReplySeq) return;

        if (!match) {
            csAppendMessage('bot', 'Belum ketemu jawabannya nih 😅 Coba pilih topik di bawah, atau langsung <strong>tanya admin</strong> lewat LINE ya.');
            csSuggest(['order', 'bayar', 'kirim']);
            return;
        }

        csAppendMessage('bot', match.answer);
        csSuggest(csRelatedTopics(match.id));
    }, 380);
}

function askCsTopic(id) {
    const entry = getCsKnowledge().find(item => item.id === id);
    if (entry) askCsQuestion(entry.title, entry);
}

function handleCsBodyClick(event) {
    const button = event.target.closest('[data-cs-ask]');
    if (!button) return;
    askCsTopic(button.getAttribute('data-cs-ask'));
}

function handleCsSubmit(event) {
    event.preventDefault();
    const input = document.getElementById('cs-chat-input');
    if (!input) return;

    const question = input.value.trim();
    if (!question) return;

    input.value = '';
    askCsQuestion(question, null);
}

function openCsChat() {
    const panel = document.getElementById('cs-chat');
    if (!panel) return;

    panel.classList.remove('hidden');
    applyCsLauncherState(readCsHidden());
    renderCsTopics();

    const openButton = document.getElementById('cs-open-chat');
    if (openButton) openButton.setAttribute('aria-expanded', 'true');

    // Di desktop langsung siap mengetik; di HP tidak, supaya keyboard tidak
    // tiba-tiba menutupi panel.
    const input = document.getElementById('cs-chat-input');
    if (input && window.innerWidth >= 640) input.focus();
    csScrollToBottom();
}

function closeCsChat() {
    const panel = document.getElementById('cs-chat');
    if (!panel) return;

    panel.classList.add('hidden');
    applyCsLauncherState(readCsHidden());

    const openButton = document.getElementById('cs-open-chat');
    if (openButton) openButton.setAttribute('aria-expanded', 'false');
}

function readCsHidden() {
    try { return localStorage.getItem(CS_HIDDEN_KEY) === '1'; } catch (err) { return false; }
}

// Panel chat terbuka = tombol kanal disembunyikan sementara.
function applyCsLauncherState(hidden) {
    const chat = document.getElementById('cs-chat');
    const launcher = document.getElementById('cs-launcher');
    const showButton = document.getElementById('cs-show-btn');
    const chatOpen = Boolean(chat && !chat.classList.contains('hidden'));

    if (launcher) launcher.classList.toggle('hidden', hidden || chatOpen);
    if (showButton) showButton.classList.toggle('hidden', !hidden || chatOpen);
}

function hideCsLauncher() {
    try { localStorage.setItem(CS_HIDDEN_KEY, '1'); } catch (err) { /* mode privat */ }
    applyCsLauncherState(true);
}

function showCsLauncher() {
    try { localStorage.setItem(CS_HIDDEN_KEY, '0'); } catch (err) { /* mode privat */ }
    applyCsLauncherState(false);
}

function initCsWidget() {
    applyCsLauncherState(readCsHidden());
    renderCsTopics();

    const body = document.getElementById('cs-chat-body');
    if (body) body.addEventListener('click', handleCsBodyClick);

    const form = document.getElementById('cs-chat-form');
    if (form) form.addEventListener('submit', handleCsSubmit);

    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        const panel = document.getElementById('cs-chat');
        if (panel && !panel.classList.contains('hidden')) closeCsChat();
    });
}

function renderAccountUI() {
    const label = document.getElementById('nav-account-label');
    const nav = document.getElementById('nav-account');
    if (label) label.textContent = state.customer ? 'Pesanan Saya' : 'Masuk';
    if (nav) nav.classList.toggle('hidden', Boolean(state.user));

    // Tombol akun di header HP, menggantikan menu "Masuk" di navigasi bawah.
    const headerLabel = document.getElementById('header-account-label');
    const headerBtn = document.getElementById('header-account');
    if (headerLabel) headerLabel.textContent = state.customer ? 'Pesanan' : 'Masuk';
    if (headerBtn) headerBtn.classList.toggle('hidden', Boolean(state.user));
}

// og:image / og:url / canonical harus absolut supaya preview link di WhatsApp,
// LINE, X, dan Facebook menampilkan gambar. Diisi dari SITE_URL di js/config.js.
function applySiteMetadata() {
    const base = String(typeof SITE_URL === 'string' ? SITE_URL : '').trim().replace(/\/+$/, '');
    if (!base) return;

    const absolute = (value) => {
        const text = String(value || '').trim();
        if (!text) return '';
        if (/^https?:\/\//i.test(text)) return text;
        return `${base}/${text.replace(/^\.?\//, '')}`;
    };

    // Tag yang belum ada di HTML dibuat di sini, jadi index.html tidak perlu
    // menyimpan URL relatif yang salah saat domainnya belum diisi.
    const ensureMeta = (attribute, key) => {
        let el = document.querySelector(`meta[${attribute}="${key}"]`);
        if (!el) {
            el = document.createElement('meta');
            el.setAttribute(attribute, key);
            document.head.appendChild(el);
        }
        return el;
    };

    [['property', 'og:image'], ['name', 'twitter:image']].forEach(([attribute, key]) => {
        const el = ensureMeta(attribute, key);
        el.setAttribute('content', absolute(el.getAttribute('content')) || `${base}/assets/logo-piciquw-800.jpg`);
    });

    ensureMeta('property', 'og:url').setAttribute('content', `${base}/`);

    let canonical = document.querySelector('link[rel="canonical"]');
    if (!canonical) {
        canonical = document.createElement('link');
        canonical.rel = 'canonical';
        document.head.appendChild(canonical);
    }
    canonical.href = `${base}/`;
}

// Judul PICIQUW di beranda dipecah jadi per huruf supaya tiap huruf bisa
// mengalirkan gradasi & muncul bergantian (efek dari mock, lihat .brand-letter
// di css/style.css). Kalau JS gagal, teks "PICIQUW" tetap tampil apa adanya.
function splitHeroBrand() {
    const el = document.getElementById('hero-brand');
    if (!el || el.dataset.split === 'true') return;
    const text = (el.textContent || '').trim();
    if (!text) return;

    el.dataset.split = 'true';
    el.setAttribute('aria-label', text);
    el.textContent = '';

    [...text].forEach((char, index) => {
        const letter = document.createElement('span');
        letter.className = 'brand-letter';
        letter.setAttribute('aria-hidden', 'true');
        letter.style.setProperty('--i', index);
        letter.textContent = char;
        el.appendChild(letter);
    });
}

// Sorotan lembut mengikuti kursor di kartu "Pesanan selesai" (efek dari mock).
// Posisi kursor disimpan sebagai --mx/--my lalu dipakai ::after di css/style.css.
function bindHomeStatGlow() {
    const card = document.getElementById('home-stat-orders-card');
    if (!card || card.dataset.glow === 'true') return;
    card.dataset.glow = 'true';

    const moveGlow = event => {
        const rect = card.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        card.style.setProperty('--mx', `${((event.clientX - rect.left) / rect.width) * 100}%`);
        card.style.setProperty('--my', `${((event.clientY - rect.top) / rect.height) * 100}%`);
    };

    // pointermove untuk mouse, pointerdown supaya di HP sorotan muncul di titik sentuh.
    card.addEventListener('pointermove', moveGlow);
    card.addEventListener('pointerdown', moveGlow);
}

// Kalau login lewat provider (LINE) gagal di sisi Supabase, GoTrue mengembalikan
// pengunjung ke situs dengan ?error=... / #error=... di URL. Sebelumnya pesan itu
// diabaikan, jadi yang terlihat hanya tombol "Masuk" lagi dan login terasa berulang.
function readOAuthRedirectError() {
    const hash = new URLSearchParams(String(window.location.hash || '').replace(/^#/, ''));
    const query = new URLSearchParams(window.location.search || '');
    const pick = key => hash.get(key) || query.get(key) || '';

    const code = pick('error_code') || pick('error');
    if (!code) return '';

    const description = pick('error_description').replace(/\+/g, ' ').trim();
    return description || code;
}

// Bersihkan parameter error dari address bar supaya tidak menempel saat reload.
// Hash hanya dibuang kalau memang berisi error, bukan token sesi yang valid.
function clearOAuthErrorFromUrl() {
    if (!window.history || !window.history.replaceState) return;
    const url = new URL(window.location.href);
    ['error', 'error_code', 'error_description', 'error_uri'].forEach(key => url.searchParams.delete(key));
    if (/[#&]error(_code|_description)?=/.test(url.hash)) url.hash = '';
    window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
}

function showOAuthRedirectError() {
    const message = readOAuthRedirectError();
    if (!message) return;

    clearOAuthErrorFromUrl();
    openCustomerAuth('login');

    const errorBox = document.getElementById('customer-auth-error');
    if (errorBox) {
        errorBox.textContent = 'Login gagal: ' + message;
        errorBox.classList.remove('hidden');
    }
    showToast('Login gagal: ' + message, 'error');
}

async function initApp() {
    document.getElementById('year').textContent = new Date().getFullYear();
    splitHeroBrand();
    bindHomeStatGlow();
    applyMobileNavState(readMobileNavHidden());
    renderQnaPills();
    renderQnaSection();
    renderSocialContacts();
    initCsWidget();
    lucide.createIcons();

    applySiteMetadata();

    sb = window.supabase.createClient(normalizeSupabaseUrl(SUPABASE_URL), SUPABASE_ANON_KEY);
    await syncServerTime();

    const { data: { session } } = await sb.auth.getSession();
    await applyAuthSession(session?.user);
    showOAuthRedirectError();

    sb.auth.onAuthStateChange(async (event, session) => {
        await applyAuthSession(session?.user);
        // Datang dari link reset password di email -> langsung minta password baru.
        if (event === 'PASSWORD_RECOVERY') openPasswordResetModal();
        await fetchAllData();
        renderAll();
    });

    await fetchAllData();
    setupRealtimeSubscriptions();
    window.addEventListener('offline', () => setSyncStatus('offline'));
    window.addEventListener('online', () => setSyncStatus('connecting'));
    startCountdownTicker();
    startInvoicePolling();

    const params = new URLSearchParams(window.location.search);
    const kodeParam = params.get('kode');
    const pageParam = params.get('page');

    const produkParam = params.get('produk');

    if (produkParam) {
        // Deep link produk: produk sudah dimuat oleh fetchAllData() di atas.
        switchPage('market');
        openProductDetail(produkParam);
    } else if (kodeParam) {
        switchPage('billing');
        document.getElementById('customer-invoice-code').value = kodeParam.toUpperCase();
        await lookupInvoiceByCode(kodeParam.toUpperCase());
    } else if (pageParam === 'tracker' || pageParam === 'billing' || pageParam === 'help' || pageParam === 'market') {
        switchPage(pageParam);
    } else if (pageParam === 'qna') {
        switchPage('help');
    } else {
        switchPage('home');
    }
}

// Semua baris tagihan, diambil per halaman 1000 (batas bawaan PostgREST).
// Tanpa ini tagihan ke-1001 dan seterusnya hilang diam-diam dari dashboard admin
// maupun dari laporan Excel, tanpa pesan apa pun.
async function fetchAllInvoicesPaged() {
    const PAGE_SIZE = 1000;
    const rows = [];
    for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await sb
            .from('invoices')
            .select('*')
            .order('created_at', { ascending: false })
            .order('id', { ascending: true })   // tie-breaker agar urutan antar halaman stabil
            .range(from, from + PAGE_SIZE - 1);
        if (error) throw error;
        if (!data || data.length === 0) break;
        rows.push(...data);
        if (data.length < PAGE_SIZE) break;
    }
    return rows;
}

// Banner "gagal memuat data" di atas halaman. Sebelumnya kegagalan fetch hanya
// masuk console, sehingga pengunjung melihat daftar batch kosong tanpa penjelasan.
function showDataError(message) {
    const banner = document.getElementById('data-error-banner');
    if (!banner) return;
    if (!message) {
        banner.classList.add('hidden');
        banner.classList.remove('flex');
        return;
    }
    const text = document.getElementById('data-error-text');
    if (text) text.textContent = message;
    banner.classList.remove('hidden');
    banner.classList.add('flex');
}

// Data tambahan khusus admin: voucher, permintaan restock, dan daftar admin.
// Semuanya non-fatal supaya dashboard tetap jalan walau SQL-nya belum dijalankan.
async function fetchAdminExtras() {
    if (!sb || !state.user) return;

    const [vouchersRes, restockRes, adminsRes, auditRes, profilesRes] = await Promise.all([
        sb.from('vouchers').select('*').order('created_at', { ascending: false }),
        sb.from('restock_requests').select('*, products(name)').order('created_at', { ascending: false }).limit(50),
        sb.from('admins').select('email').order('created_at', { ascending: true }),
        sb.from('audit_log').select('*').order('created_at', { ascending: false }).limit(100),
        sb.from('profiles').select('*').order('created_at', { ascending: false }).limit(200)
    ]);

    if (vouchersRes.error) console.warn('Gagal memuat voucher:', vouchersRes.error.message);
    if (restockRes.error) console.warn('Gagal memuat permintaan restock:', restockRes.error.message);
    if (adminsRes.error) console.warn('Gagal memuat daftar admin:', adminsRes.error.message);
    if (auditRes.error) console.warn('Gagal memuat log aktivitas:', auditRes.error.message);

    if (auditRes.data) state.auditLog = auditRes.data;
    if (profilesRes.error) console.warn('Gagal memuat daftar pelanggan:', profilesRes.error.message);
    if (profilesRes.data) state.profiles = profilesRes.data;

    if (vouchersRes.data) state.vouchers = vouchersRes.data;
    if (restockRes.data) state.restockRequests = restockRes.data;
    if (adminsRes.data) state.adminEmails = adminsRes.data.map(row => (row.email || '').toLowerCase());

    // Statistik voucher: berapa tagihan Lunas yang benar-benar memakai tiap kode.
    try {
        const { data: statsRows, error: statsErr } = await sb.rpc('voucher_stats');
        if (statsErr) console.warn('Gagal memuat statistik voucher:', statsErr.message);
        else {
            state.voucherStats = {};
            (statsRows || []).forEach(row => { state.voucherStats[row.code] = row; });
        }
    } catch (statsErr) {
        console.warn('Gagal memuat statistik voucher:', statsErr?.message || statsErr);
    }
}

async function fetchAllData() {
    if (!sb) return;
    try {
        const [batchesRes, settingsRes, paymentRes, productsRes, variantsRes, sectionsRes, sectionItemsRes, qnaCatsRes, qnaItemsRes, homeRes] = await Promise.all([
            sb.from('batches').select('*'),
            sb.from('country_settings').select('*'),
            sb.from('payment_settings').select('*').eq('id', 'default').maybeSingle(),
            sb.from('products').select('*').order('created_at', { ascending: false }),
            sb.from('product_variants').select('*').order('display_order', { ascending: true }),
            sb.from('market_sections').select('*').order('display_order', { ascending: true }),
            sb.from('market_section_products').select('*'),
            sb.from('qna_categories').select('*').order('display_order', { ascending: true }),
            sb.from('qna_items').select('*').order('display_order', { ascending: true }),
            sb.from('home_settings').select('*').eq('id', 'default').maybeSingle()
        ]);

        // Produk marketplace dibuat non-fatal: kalau tabelnya belum ada / gagal dimuat,
        // batch & tagihan tetap jalan (marketplace cuma tampil kosong).
        if (productsRes.error) console.warn('Gagal memuat produk marketplace:', productsRes.error.message);
        if (variantsRes.error) console.warn('Gagal memuat varian produk:', variantsRes.error.message);
        if (sectionsRes.error) console.warn('Gagal memuat baris rekomendasi:', sectionsRes.error.message);
        if (sectionItemsRes.error) console.warn('Gagal memuat isi baris rekomendasi:', sectionItemsRes.error.message);
        if (qnaCatsRes.error) console.warn('Gagal memuat kategori QnA:', qnaCatsRes.error.message);
        if (qnaItemsRes.error) console.warn('Gagal memuat pertanyaan QnA:', qnaItemsRes.error.message);
        if (homeRes.error) console.warn('Gagal memuat pengaturan beranda:', homeRes.error.message);

        if (batchesRes.error || settingsRes.error || paymentRes.error) {
            throw batchesRes.error || settingsRes.error || paymentRes.error;
        }

        if (batchesRes.data) {
            state.batches = batchesRes.data.sort((a, b) =>
                a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
            );
        }
        if (settingsRes.data) {
            settingsRes.data.forEach(row => {
                state.comingSoonMap[row.country] = row.coming_soon;
                // Kurs boleh kosong (database lama): kalau kosong, pakai nilai di config.js.
                state.simOverrides[row.country] = {
                    kurs: row.kurs == null ? null : Number(row.kurs)
                };
            });
        }
        if (paymentRes.data) {
            state.paymentSettings = {
                qris_url: paymentRes.data.qris_url || '',
                payment_methods: Array.isArray(paymentRes.data.payment_methods) ? paymentRes.data.payment_methods : [],
                payment_note: paymentRes.data.payment_note || '',
                order_expiry_hours: Math.min(168, Math.max(1, Number(paymentRes.data.order_expiry_hours) || 24))
            };
        }

        if (productsRes.data) state.products = productsRes.data;
        if (variantsRes.data) state.productVariants = variantsRes.data;
        if (sectionsRes.data) state.marketSections = sectionsRes.data;
        if (sectionItemsRes.data) state.marketSectionItems = sectionItemsRes.data;
        if (homeRes.data) state.homeSettings = homeRes.data;
        if (qnaCatsRes.data) state.qnaCategories = qnaCatsRes.data;
        if (qnaItemsRes.data) state.qnaItems = qnaItemsRes.data;

        // Testimoni dibuat non-fatal: database lama (tanpa tabel reviews) tetap jalan.
        try {
            const reviewsRes = await sb.from('reviews').select('*').order('created_at', { ascending: false }).limit(200);
            if (reviewsRes.error) console.warn('Gagal memuat testimoni:', reviewsRes.error.message);
            else state.reviews = reviewsRes.data || [];
        } catch (reviewsErr) {
            console.warn('Gagal memuat testimoni:', reviewsErr?.message || reviewsErr);
        }

        // Banner pengumuman (non-fatal: tabel mungkin belum ada di database lama).
        try {
            const annRes = await sb.from('site_announcement').select('*').eq('id', 1).maybeSingle();
            if (!annRes.error) state.announcement = annRes.data || null;
        } catch (annErr) {
            console.warn('Gagal memuat pengumuman:', annErr?.message || annErr);
        }

        // Kebijakan pembatalan/refund (non-fatal: tabel mungkin belum ada).
        try {
            const policyRes = await sb.from('site_policies').select('*').order('sort_order', { ascending: true });
            if (!policyRes.error) state.policies = policyRes.data || [];
        } catch (policyErr) {
            console.warn('Gagal memuat kebijakan:', policyErr?.message || policyErr);
        }

        if (state.user) {
            state.invoices = await fetchAllInvoicesPaged();
            await fetchAdminExtras();
        }

        if (state.customer) {
            state.profile = await fetchMyProfile();
            if (state.profile?.full_name) state.customer.name = state.profile.full_name;
            state.myInvoices = await fetchMyInvoices();
            try {
                const wishRes = await sb.from('wishlists').select('product_id').eq('user_id', state.customer.id);
                if (!wishRes.error) state.wishlist = (wishRes.data || []).map(row => row.product_id);
            } catch (wishErr) {
                console.warn('Gagal memuat daftar simpanan:', wishErr?.message || wishErr);
            }
        } else {
            state.profile = null;
        }

        if (state.activeCustomerInvoice) {
            const codeToRefresh = state.activeCustomerInvoice.invoice_code;
            if (state.user) {
                const fresh = await sb.from('invoices').select('*').eq('invoice_code', codeToRefresh).maybeSingle();
                if (fresh.data) {
                    state.activeCustomerInvoice = fresh.data;
                    renderCustomerInvoiceResult();
                }
            } else {
                const { data: rpcData } = await sb.rpc('get_customer_invoice', { p_code: codeToRefresh });
                const freshRow = Array.isArray(rpcData) ? rpcData[0] : rpcData;
                if (freshRow) {
                    state.activeCustomerInvoice = freshRow;
                    renderCustomerInvoiceResult();
                }
            }
        }
        showDataError(null);
    } catch (err) {
        console.error('Fetch error:', err);
        showDataError('Gagal memuat data terbaru. Periksa koneksi internetmu, lalu coba lagi.');
    } finally {
        document.getElementById('loading-state').classList.add('hidden');
        renderAll();
    }
}

// Satu event realtime sering datang beruntun (mis. admin menyimpan 10 produk).
// Tanpa debounce, tiap event memicu fetch penuh ke database.
function debounce(fn, wait) {
    let timer = null;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), wait);
    };
}

const scheduleFetchAllData = debounce(() => fetchAllData(), 600);

function setupRealtimeSubscriptions() {
    if (!sb) {
        setSyncStatus('offline');
        return;
    }
    setSyncStatus('connecting');
    sb.channel('piciquw-all-realtime')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'batches' }, () => scheduleFetchAllData())
        .on('postgres_changes', { event: '*', schema: 'public', table: 'country_settings' }, () => scheduleFetchAllData())
        .on('postgres_changes', { event: '*', schema: 'public', table: 'invoices' }, () => scheduleFetchAllData())
        .on('postgres_changes', { event: '*', schema: 'public', table: 'payment_settings' }, () => scheduleFetchAllData())
        .on('postgres_changes', { event: '*', schema: 'public', table: 'products' }, () => scheduleFetchAllData())
        .on('postgres_changes', { event: '*', schema: 'public', table: 'product_variants' }, () => scheduleFetchAllData())
        .on('postgres_changes', { event: '*', schema: 'public', table: 'market_sections' }, () => scheduleFetchAllData())
        .on('postgres_changes', { event: '*', schema: 'public', table: 'market_section_products' }, () => scheduleFetchAllData())
        .subscribe((status) => {
            if (status === 'SUBSCRIBED') setSyncStatus('live');
            else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') setSyncStatus('offline');
            else setSyncStatus('connecting');
        });
}

// Status koneksi realtime di footer (sebelumnya hanya teks statis "Live Terhubung").
function setSyncStatus(status) {
    const dot = document.getElementById('sync-dot');
    const label = document.getElementById('sync-label');
    if (!dot || !label) return;

    const styles = {
        live:       { text: 'Live Terhubung', dot: 'bg-tosca-400' },
        connecting: { text: 'Menghubungkan…', dot: 'bg-amber-400 animate-pulse' },
        offline:    { text: 'Terputus — data mungkin belum terbaru', dot: 'bg-rose-500' }
    };
    const current = styles[status] || styles.connecting;
    label.textContent = current.text;
    dot.className = `w-2.5 h-2.5 rounded-full ${current.dot}`;
}

// ==================== QNA & SOCIAL CONTACTS RENDERING ====================
function setQnaCategory(categoryId) {
    state.qnaCategory = categoryId;
    state.openQnaIndex = -1;
    renderQnaPills();
    renderQnaSection();
}

function toggleQnaItem(idx) {
    state.openQnaIndex = state.openQnaIndex === idx ? -1 : idx;
    renderQnaSection();
}

// -------------------- QnA (dikelola admin) --------------------
// Sebelum SQL dijalankan, halaman tetap terisi dari data bawaan di js/content.js.
function getQnaCategoryList() {
    if (state.qnaCategories.length > 0) {
        return state.qnaCategories
            .map((row, index) => ({
                id: row.id,
                name: row.name,
                display_order: Number(row.display_order) || index + 1
            }))
            .sort((a, b) => a.display_order - b.display_order);
    }

    // Urutan ini meniru urutan pill sebelum QnA dipindah ke database.
    const fallbackOrder = ['Batch & Pengiriman', 'Tagihan & Denda', 'Shopee & Layanan'];

    return [...new Set(PICIQUW_QNA.map(item => item.category))]
        .sort((a, b) => {
            const indexA = fallbackOrder.indexOf(a);
            const indexB = fallbackOrder.indexOf(b);
            return (indexA === -1 ? 99 : indexA) - (indexB === -1 ? 99 : indexB);
        })
        .map((name, index) => ({ id: name, name, display_order: index + 1 }));
}

function getQnaItems(categoryId) {
    if (state.qnaCategories.length > 0) {
        return state.qnaItems
            .filter(item => item.category_id === categoryId && (item.is_published || Boolean(state.user)))
            .sort((a, b) => (Number(a.display_order) || 0) - (Number(b.display_order) || 0));
    }

    return PICIQUW_QNA
        .filter(item => item.category === categoryId)
        .map((item, index) => ({
            id: `${categoryId}-${index}`,
            question: item.question,
            answer: item.answer,
            is_published: true,
            display_order: index + 1
        }));
}

// Jawaban QnA berisi HTML terbatas. Hanya tag aman yang dipertahankan supaya admin
// tidak bisa menyisipkan <script> atau atribut seperti onerror.
const QNA_ALLOWED_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'BR', 'CODE', 'UL', 'OL', 'LI', 'A', 'P']);

function sanitizeQnaHtml(html) {
    const doc = new DOMParser().parseFromString(`<div id="qna-root">${html || ''}</div>`, 'text/html');
    const root = doc.getElementById('qna-root');
    if (!root) return '';

    // Tag berbahaya dibuang beserta isinya, bukan hanya dilepas tag-nya.
    root.querySelectorAll('script, style, iframe, object, embed, form, link, meta').forEach(el => el.remove());

    root.querySelectorAll('*').forEach(el => {
        if (!QNA_ALLOWED_TAGS.has(el.tagName)) {
            el.replaceWith(...el.childNodes);
            return;
        }

        [...el.attributes].forEach(attr => {
            const name = attr.name.toLowerCase();
            const safeHref = el.tagName === 'A' && name === 'href' && /^https?:\/\//i.test(attr.value);
            if (!safeHref) el.removeAttribute(attr.name);
        });

        if (el.tagName === 'A') {
            el.setAttribute('target', '_blank');
            el.setAttribute('rel', 'noopener noreferrer');
        }
    });

    return root.innerHTML;
}

function renderQnaPills() {
    const container = document.getElementById('qna-cat-pills');
    if (!container) return;

    const categories = getQnaCategoryList();
    if (!state.qnaCategory || !categories.some(category => category.id === state.qnaCategory)) {
        state.qnaCategory = categories[0] ? categories[0].id : '';
    }

    container.innerHTML = categories.map(category => {
        const active = category.id === state.qnaCategory;
        const style = active
            ? 'font-extrabold bg-lilac-500 text-white shadow-sm'
            : 'font-bold bg-slate-50 text-slate-600 hover:bg-lilac-50 border border-slate-200';

        return `<button type="button" data-qna-cat="${escapeHtml(category.id)}" class="qna-cat-pill px-3.5 py-1.5 rounded-xl text-xs ${style} transition">${escapeHtml(category.name)}</button>`;
    }).join('');

    const adminBar = document.getElementById('qna-admin-bar');
    if (adminBar) {
        adminBar.classList.toggle('hidden', !state.user);
        adminBar.classList.toggle('flex', Boolean(state.user));
    }
}

function renderQnaSection() {
    const container = document.getElementById('qna-accordion-list');
    if (!container) return;

    const filtered = getQnaItems(state.qnaCategory);

    if (filtered.length === 0) {
        container.innerHTML = '<p class="text-xs text-slate-400 font-medium text-center py-4">Belum ada pertanyaan di kategori ini.</p>';
        return;
    }

    container.innerHTML = filtered.map((item, idx) => {
        const isOpen = state.openQnaIndex === idx;
        return `
            <div class="rounded-2xl border-2 transition-all ${isOpen ? 'border-lilac-300 bg-lilac-50/40' : 'border-slate-100 bg-slate-50/60 hover:border-lilac-200'}">
                <button 
                    type="button" 
                    onclick="toggleQnaItem(${idx})"
                    aria-expanded="${isOpen}"
                    class="w-full p-3.5 sm:p-4 text-left flex items-center justify-between gap-3"
                >
                    <h3 class="font-display font-extrabold text-xs sm:text-sm text-slate-800 leading-snug">
                        ${escapeHtml(item.question)}
                    </h3>
                    <span class="w-7 h-7 rounded-xl bg-white border border-slate-200 text-slate-500 flex items-center justify-center shrink-0 transition-transform duration-200 ${isOpen ? 'rotate-180 text-lilac-600 border-lilac-300' : ''}">
                        <i data-lucide="chevron-down" class="w-4 h-4"></i>
                    </span>
                </button>
                ${isOpen ? `
                    <div class="px-3.5 sm:px-4 pb-3.5 sm:pb-4 pt-0 text-xs sm:text-sm text-slate-600 leading-relaxed border-t border-lilac-100/80">
                        <div class="pt-2.5">${sanitizeQnaHtml(item.answer)}</div>
                    </div>
                ` : ''}
            </div>
        `;
    }).join('');

    lucide.createIcons();
}

function renderSocialContacts() {
    const grid = document.getElementById('social-contacts-grid');
    const footerLinks = document.getElementById('footer-social-links');

    if (grid) {
        grid.innerHTML = PICIQUW_SOCIALS.map(soc => `
            <div class="p-4 rounded-2xl bg-white border-2 border-lilac-100 hover:border-tosca-300 shadow-xs transition flex flex-col justify-between gap-3 h-full">
                <div class="space-y-2">
                    <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-2.5 min-w-0">
                            <div class="w-9 h-9 rounded-xl ${soc.accentBg} flex items-center justify-center shrink-0">
                                ${soc.svgIcon}
                            </div>
                            <div class="min-w-0">
                                <h3 class="font-display font-black text-sm sm:text-base text-slate-800 leading-tight">${escapeHtml(soc.platform)}</h3>
                                <div class="text-xs font-extrabold text-lilac-700 truncate">${escapeHtml(soc.handle)}</div>
                            </div>
                        </div>
                        <span class="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[9px] font-extrabold uppercase tracking-wider shrink-0">
                            ${escapeHtml(soc.badge)}
                        </span>
                    </div>

                    <p class="text-xs text-slate-500 leading-relaxed">
                        ${escapeHtml(soc.desc)}
                    </p>
                </div>

                <div class="flex items-center gap-1.5 pt-0.5">
                    <a 
                        href="${escapeHtml(soc.url)}" 
                        target="_blank" 
                        rel="noopener noreferrer" 
                        class="flex-1 py-2 px-3 rounded-xl ${soc.btnBg} text-xs font-extrabold transition flex items-center justify-center gap-1.5 shadow-xs"
                    >
                        <span>Buka ${escapeHtml(soc.shortName)}</span>
                        <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
                    </a>
                    <button 
                        type="button" 
                        onclick="copyText('${escapeHtml(soc.copyValue)}', '${escapeHtml(soc.platform)} (${escapeHtml(soc.copyValue)}) disalin!')" 
                        title="Salin ${escapeHtml(soc.copyValue)}"
                        class="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 transition shrink-0"
                    >
                        <i data-lucide="copy" class="w-3.5 h-3.5"></i>
                    </button>
                </div>
            </div>
        `).join('');
    }

    if (footerLinks) {
        footerLinks.innerHTML = PICIQUW_SOCIALS.map(soc => `
            <a href="${escapeHtml(soc.url)}" target="_blank" rel="noopener noreferrer" class="hover:text-lilac-600 transition">
                ${escapeHtml(soc.shortName)}
            </a>
        `).join('<span>&bull;</span>');
    }
}

// ==================== LIVE COUNTDOWN & PENALTY ENGINE ====================
function getRemainingParts(deadlineMs, nowMs = serverNow()) {
    const diff = Math.max(0, deadlineMs - nowMs);
    const days = Math.floor(diff / DAY_IN_MS);
    const hours = Math.floor((diff % DAY_IN_MS) / (60 * 60 * 1000));
    const minutes = Math.floor((diff % (60 * 60 * 1000)) / (60 * 1000));
    const seconds = Math.floor((diff % (60 * 1000)) / 1000);
    return { diff, days, hours, minutes, seconds };
}

// ==================== AUTO-REFRESH TAGIHAN CUSTOMER ====================
// Customer umumnya tidak menerima event realtime (tabel invoices dibatasi RLS),
// jadi tagihan yang sedang dibuka dicek ulang berkala lewat RPC. Dengan begitu status Lunas
// dan link Shopee muncul sendiri setelah admin memverifikasi.
let invoicePollInterval = null;

function startInvoicePolling() {
    if (invoicePollInterval) clearInterval(invoicePollInterval);
    invoicePollInterval = setInterval(refreshActiveCustomerInvoice, 15000);
}

async function refreshActiveCustomerInvoice() {
    const inv = state.activeCustomerInvoice;
    if (!sb || !inv || state.user || state.currentPage !== 'billing' || document.hidden) return;

    const waitingForLink = inv.status === 'Lunas' && inv.delivery_option !== 'ditimbun' && !inv.shopee_link;
    if (inv.status === 'Lunas' && !waitingForLink) return;

    try {
        const { data, error } = await sb.rpc('get_customer_invoice', { p_code: inv.invoice_code });
        if (error) return;
        const fresh = Array.isArray(data) ? data[0] : data;
        if (!fresh || !state.activeCustomerInvoice || state.activeCustomerInvoice.invoice_code !== fresh.invoice_code) return;

        const watched = ['status', 'delivery_option', 'shopee_link', 'proof_url', 'proof_path', 'admin_note', 'amount', 'lunas_at'];
        const changed = watched.some(k => (fresh[k] ?? null) !== (inv[k] ?? null));
        if (!changed) return;

        state.activeCustomerInvoice = fresh;
        renderCustomerInvoiceResult();

        if (inv.status !== 'Lunas' && fresh.status === 'Lunas') {
            showToast('Pembayaranmu sudah dikonfirmasi Lunas! ✨');
        } else if (!inv.shopee_link && fresh.shopee_link) {
            showToast('Link checkout packing Shopee sudah tersedia!');
        }
    } catch (err) {
        console.error('Refresh tagihan error:', err);
    }
}

function startCountdownTicker() {
    if (countdownInterval) clearInterval(countdownInterval);
    countdownInterval = setInterval(() => {
        const nowMs = serverNow();

        const inv = state.activeCustomerInvoice;
        if (inv && inv.status !== 'Lunas') {
            const startMs = inv.created_at ? new Date(inv.created_at).getTime() : nowMs;
            const deadlineMs = startMs + GRACE_PERIOD_DAYS * DAY_IN_MS;
            const graceVisible = !document.getElementById('inv-grace-info-box').classList.contains('hidden');

            if (graceVisible) {
                if (nowMs >= deadlineMs) {
                    renderCustomerInvoiceResult();
                } else {
                    updateCustomerCountdownDOM(deadlineMs, nowMs);
                }
            }
        }

        // Hitung mundur batas bayar tiap pesanan marketplace di halaman Pesanan Saya.
        document.querySelectorAll('[data-order-expiry]').forEach(el => {
            const deadlineMs = Number(el.dataset.orderExpiry);
            if (!deadlineMs) return;

            el.textContent = formatOrderExpiryText(deadlineMs, nowMs);
            el.className = nowMs >= deadlineMs ? 'text-rose-600' : 'text-amber-600';
        });

        if (state.user) {
            document.querySelectorAll('[data-admin-cd-deadline]').forEach(el => {
                const dl = Number(el.dataset.adminCdDeadline);
                if (!dl) return;
                if (nowMs >= dl) {
                    renderAdminInvoices();
                } else {
                    const p = getRemainingParts(dl, nowMs);
                    el.textContent = `⏳ Sisa ${p.days}h ${String(p.hours).padStart(2, '0')}j ${String(p.minutes).padStart(2, '0')}m ${String(p.seconds).padStart(2, '0')}d`;
                }
            });
        }
    }, 1000);
}

function updateCustomerCountdownDOM(deadlineMs, nowMs = serverNow()) {
    const p = getRemainingParts(deadlineMs, nowMs);
    document.getElementById('cd-days').textContent = String(p.days).padStart(2, '0');
    document.getElementById('cd-hours').textContent = String(p.hours).padStart(2, '0');
    document.getElementById('cd-minutes').textContent = String(p.minutes).padStart(2, '0');
    document.getElementById('cd-seconds').textContent = String(p.seconds).padStart(2, '0');

    const badge = document.getElementById('inv-countdown-urgency-badge');
    const box = document.getElementById('inv-grace-info-box');
    if (p.diff <= DAY_IN_MS) {
        badge.textContent = '⚠️ Segera Bayar! < 24 Jam';
        badge.className = 'px-2.5 sm:px-3 py-1 rounded-full bg-amber-100 text-amber-800 text-[11px] font-extrabold animate-pulse';
        box.className = 'p-4 sm:p-5 rounded-3xl bg-gradient-to-br from-amber-50 via-orange-50/70 to-lilac-50/70 border-2 border-amber-300 space-y-3.5 sm:space-y-4';
    } else {
        badge.textContent = 'Aman • Denda Rp 0';
        badge.className = 'px-2.5 sm:px-3 py-1 rounded-full bg-tosca-100 text-tosca-800 text-[11px] font-extrabold';
        box.className = 'p-4 sm:p-5 rounded-3xl bg-gradient-to-br from-tosca-50 via-emerald-50/70 to-lilac-50/70 border-2 border-tosca-200 space-y-3.5 sm:space-y-4';
    }
}

function getOrderExpiryMs(inv) {
    const createdMs = inv?.created_at ? new Date(inv.created_at).getTime() : NaN;
    // Batas bayar mengikuti pengaturan admin (payment_settings.order_expiry_hours).
    const hours = Math.min(168, Math.max(1, Number(state.paymentSettings?.order_expiry_hours) || 24));
    return Number.isFinite(createdMs) ? createdMs + hours * 60 * 60 * 1000 : NaN;
}

function formatOrderExpiryText(deadlineMs, nowMs = serverNow()) {
    if (!Number.isFinite(deadlineMs)) return 'Bayar dalam 1x24 jam sejak pesanan dibuat.';

    const diff = deadlineMs - nowMs;
    if (diff <= 0) return 'Waktu pembayaran habis — pesanan akan dibatalkan otomatis.';

    const totalSeconds = Math.floor(diff / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    return `Sisa ${String(hours).padStart(2, '0')}j ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}d`;
}

function calculateInvoicePenalty(inv) {
    // Kode unik (puluhan rupiah) sudah termasuk di kolom amount, jadi dipisahkan dulu
    // supaya denda keterlambatan dihitung dari harga pesanan saja.
    const uniqueCode = Math.max(0, Math.round(Number(inv.unique_code || 0)));
    const baseAmount = Math.max(0, Number(inv.amount || 0) - uniqueCode);
    const startMs = inv.created_at ? new Date(inv.created_at).getTime() : serverNow();
    const graceMs = GRACE_PERIOD_DAYS * DAY_IN_MS;
    const deadlineMs = startMs + graceMs;
    const deadlineDate = new Date(deadlineMs);

    const isLunas = inv.status === 'Lunas';
    const endMs = (isLunas && inv.lunas_at)
        ? new Date(inv.lunas_at).getTime()
        : serverNow();

    const elapsedMs = Math.max(0, endMs - startMs);
    let lateDays = 0;

    if (elapsedMs > graceMs) {
        lateDays = Math.ceil((elapsedMs - graceMs) / DAY_IN_MS);
    }

    const penalty = lateDays * LATE_FEE_PER_DAY;
    const totalAmount = baseAmount + uniqueCode + penalty;

    return {
        baseAmount,
        uniqueCode,
        lateDays,
        penalty,
        totalAmount,
        startDate: new Date(startMs),
        deadlineMs,
        deadlineDate,
        lunasDate: (isLunas && inv.lunas_at) ? new Date(inv.lunas_at) : null,
        isOverdue: lateDays > 0
    };
}

// Page Switching
function setActiveNavPill(page) {
    // Batch Tracker, Cek Tagihan, dan Simulasi tidak punya menu sendiri lagi:
    // halaman itu dibuka dari Layanan, jadi pil "Layanan" yang disorot.
    const subPages = ['tracker', 'billing', 'simulasi'];
    const navKey = subPages.includes(page) ? 'layanan' : page;
    document.querySelectorAll('.nav-pill').forEach(btn => {
        const isActive = btn.dataset.nav === navKey;
        btn.className = isActive
            ? 'nav-pill justify-center whitespace-nowrap px-2.5 sm:px-4 py-2 rounded-full text-[11px] sm:text-sm font-extrabold transition flex items-center gap-1 sm:gap-1.5 bg-lilac-500 text-white shadow-sm'
            : 'nav-pill justify-center whitespace-nowrap px-2.5 sm:px-4 py-2 rounded-full text-[11px] sm:text-sm font-bold transition flex items-center gap-1 sm:gap-1.5 text-slate-600 hover:bg-lilac-50';
    });
    markBottomNavActive(page);
}

function switchPage(page, scrollTop = true) {
    state.currentPage = page;
    document.getElementById('page-home').classList.toggle('hidden', page !== 'home');
    document.getElementById('page-layanan').classList.toggle('hidden', page !== 'layanan');
    const simulationPage = document.getElementById('page-simulasi');
    if (simulationPage) simulationPage.classList.toggle('hidden', page !== 'simulasi');
    document.getElementById('page-tracker').classList.toggle('hidden', page !== 'tracker');
    document.getElementById('page-billing').classList.toggle('hidden', page !== 'billing');
    document.getElementById('page-market').classList.toggle('hidden', page !== 'market');
    document.getElementById('page-dashboard').classList.toggle('hidden', page !== 'dashboard');
    document.getElementById('page-help').classList.toggle('hidden', page !== 'help');
    const legalPage = document.getElementById('page-legal');
    if (legalPage) legalPage.classList.toggle('hidden', page !== 'legal');
    const ordersPage = document.getElementById('page-orders');
    if (ordersPage) ordersPage.classList.toggle('hidden', page !== 'orders');

    setActiveNavPill(page);

    if (scrollTop) {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    if (page === 'simulasi') {
        renderSimulationPage();
    }

    renderAll();
}

// ==================== KELOLA QnA (ADMIN) ====================
function openQnaManager() {
    if (!state.user) return;
    renderQnaManager();
    openModal('qna-manager-modal');
}

function renderQnaManager() {
    const list = document.getElementById('qna-manager-list');
    if (!list) return;

    const categories = getQnaCategoryList();

    if (categories.length === 0) {
        list.innerHTML = '<p class="text-xs text-slate-400 font-medium text-center py-4">Belum ada kategori. Tambahkan kategori dulu di atas.</p>';
        return;
    }

    list.innerHTML = categories.map((category, categoryIndex) => {
        const items = state.qnaItems
            .filter(item => item.category_id === category.id)
            .sort((a, b) => (Number(a.display_order) || 0) - (Number(b.display_order) || 0));

        const itemRows = items.length === 0
            ? '<p class="text-[11px] text-slate-400 font-medium">Belum ada pertanyaan.</p>'
            : items.map((item, itemIndex) => `
                <div class="flex items-center gap-1.5 p-2 rounded-xl bg-slate-50">
                    <div class="flex flex-col gap-0.5 shrink-0">
                        <button type="button" data-qna-item-move="up" data-qna-item-id="${escapeHtml(item.id)}" ${itemIndex === 0 ? 'disabled' : ''} class="w-5 h-5 rounded bg-white border border-slate-200 text-[9px] font-black text-slate-600 disabled:opacity-30">↑</button>
                        <button type="button" data-qna-item-move="down" data-qna-item-id="${escapeHtml(item.id)}" ${itemIndex === items.length - 1 ? 'disabled' : ''} class="w-5 h-5 rounded bg-white border border-slate-200 text-[9px] font-black text-slate-600 disabled:opacity-30">↓</button>
                    </div>
                    <p class="min-w-0 flex-1 text-[11px] font-bold text-slate-700 ${item.is_published ? '' : 'line-through opacity-60'}">${escapeHtml(item.question)}</p>
                    <button type="button" data-qna-item-edit="${escapeHtml(item.id)}" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-extrabold text-slate-600 shrink-0">Edit</button>
                    <button type="button" data-delete-type="qna_item" data-delete-id="${escapeHtml(item.id)}" data-delete-label="${escapeHtml(item.question)}" class="px-2 py-1 rounded-lg bg-rose-50 text-[10px] font-extrabold text-rose-600 shrink-0">Hapus</button>
                </div>`).join('');

        return `
            <div class="p-3 rounded-2xl border-2 border-slate-200">
                <div class="flex items-center gap-2 mb-2">
                    <div class="flex flex-col gap-1 shrink-0">
                        <button type="button" data-qna-cat-move="up" data-qna-cat-id="${escapeHtml(category.id)}" ${categoryIndex === 0 ? 'disabled' : ''} class="w-5 h-5 rounded bg-slate-100 text-[9px] font-black text-slate-600 disabled:opacity-30">↑</button>
                        <button type="button" data-qna-cat-move="down" data-qna-cat-id="${escapeHtml(category.id)}" ${categoryIndex === categories.length - 1 ? 'disabled' : ''} class="w-5 h-5 rounded bg-slate-100 text-[9px] font-black text-slate-600 disabled:opacity-30">↓</button>
                    </div>
                    <p class="min-w-0 flex-1 text-xs font-extrabold text-slate-800 truncate">${escapeHtml(category.name)}</p>
                    <span class="text-[10px] font-bold text-slate-400 shrink-0">${items.length} pertanyaan</span>
                    <button type="button" data-qna-cat-rename="${escapeHtml(category.id)}" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-extrabold text-slate-600 shrink-0">Ubah nama</button>
                    <button type="button" data-delete-type="qna_category" data-delete-id="${escapeHtml(category.id)}" data-delete-label="kategori ${escapeHtml(category.name)} beserta pertanyaannya" class="px-2 py-1 rounded-lg bg-rose-50 text-[10px] font-extrabold text-rose-600 shrink-0">Hapus</button>
                </div>
                <div class="space-y-1.5">${itemRows}</div>
            </div>`;
    }).join('');

    lucide.createIcons();
}

async function addQnaCategory() {
    if (!state.user || !sb) return;

    const input = document.getElementById('qna-new-category-input');
    const name = (input?.value || '').trim();
    if (!name) {
        showToast('Nama kategori wajib diisi.', 'error');
        return;
    }

    const nextOrder = getQnaCategoryList().reduce((max, category) => Math.max(max, Number(category.display_order) || 0), 0) + 1;
    const { error } = await sb.from('qna_categories').insert([{ name, display_order: nextOrder }]);

    if (error) {
        showToast(error.message?.toLowerCase().includes('duplicate') ? 'Kategori itu sudah ada.' : 'Gagal menambah kategori.', 'error');
        return;
    }

    if (input) input.value = '';
    await fetchAllData();
    renderQnaManager();
    renderQnaPills();
    renderQnaSection();
    showToast('Kategori ditambahkan.');
}

async function renameQnaCategory(categoryId) {
    if (!state.user || !sb) return;

    const category = getQnaCategoryList().find(row => row.id === categoryId);
    if (!category) return;

    const nextName = (prompt('Nama kategori baru:', category.name) || '').trim();
    if (!nextName || nextName === category.name) return;

    const { error } = await sb.from('qna_categories').update({ name: nextName }).eq('id', category.id);

    if (error) {
        showToast(error.message?.toLowerCase().includes('duplicate') ? 'Nama kategori itu sudah dipakai.' : 'Gagal mengganti nama kategori.', 'error');
        return;
    }

    await fetchAllData();
    renderQnaManager();
    renderQnaPills();
    renderQnaSection();
    showToast('Nama kategori diperbarui.');
}

// Menyisipkan tag format ke posisi kursor/teks yang diblok di kolom jawaban.
function qnaWrapSelection(before, after, placeholder) {
    const input = document.getElementById('qna-item-answer-input');
    if (!input) return;

    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const selected = input.value.slice(start, end) || placeholder || '';

    input.setRangeText(before + selected + after, start, end, 'end');
    input.focus();
    input.setSelectionRange(start + before.length, start + before.length + selected.length);
}

function qnaInsertList() {
    const input = document.getElementById('qna-item-answer-input');
    if (!input) return;

    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const selected = input.value.slice(start, end).trim();
    const lines = (selected || 'Poin pertama\nPoin kedua')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);

    const html = `<ul>${lines.map(line => `<li>${line}</li>`).join('')}</ul>`;

    input.setRangeText(html, start, end, 'end');
    input.focus();
    input.setSelectionRange(start + html.length, start + html.length);
}

function handleQnaFormat(tag) {
    if (tag === 'strong') return qnaWrapSelection('<strong>', '</strong>', 'teks tebal');
    if (tag === 'em') return qnaWrapSelection('<em>', '</em>', 'teks miring');
    if (tag === 'br') return qnaWrapSelection('<br>', '', '');
    if (tag === 'a') return qnaWrapSelection('<a href="https://">', '</a>', 'teks tautan');
    if (tag === 'ul') return qnaInsertList();
}

function openQnaItemEditor(itemId) {
    if (!state.user) return;

    const select = document.getElementById('qna-item-category-input');
    const categories = getQnaCategoryList();

    if (categories.length === 0) {
        showToast('Buat kategori QnA dulu.', 'error');
        return;
    }

    select.innerHTML = categories
        .map(category => `<option value="${escapeHtml(category.id)}">${escapeHtml(category.name)}</option>`)
        .join('');

    const item = itemId ? state.qnaItems.find(row => row.id === itemId) : null;

    document.getElementById('qna-item-heading').textContent = item ? 'Edit Pertanyaan' : 'Pertanyaan Baru';
    document.getElementById('qna-item-id-input').value = item ? item.id : '';
    select.value = item ? item.category_id : state.qnaCategory;
    document.getElementById('qna-item-question-input').value = item ? item.question : '';
    document.getElementById('qna-item-answer-input').value = item ? item.answer : '';
    document.getElementById('qna-item-published-input').checked = item ? Boolean(item.is_published) : true;

    openModal('qna-item-modal');
}

async function handleSaveQnaItem(e) {
    e.preventDefault();
    if (!state.user || !sb) return;

    const id = document.getElementById('qna-item-id-input').value;
    const saveBtn = document.getElementById('qna-item-save-btn');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';

    try {
        const categoryId = document.getElementById('qna-item-category-input').value;
        const payload = {
            category_id: categoryId,
            question: document.getElementById('qna-item-question-input').value.trim(),
            answer: document.getElementById('qna-item-answer-input').value.trim(),
            is_published: document.getElementById('qna-item-published-input').checked
        };

        if (!payload.question || !payload.answer) throw new Error('Pertanyaan dan jawaban wajib diisi.');

        if (id) {
            const { error } = await sb.from('qna_items').update(payload).eq('id', id);
            if (error) throw error;
        } else {
            const nextOrder = state.qnaItems
                .filter(item => item.category_id === categoryId)
                .reduce((max, item) => Math.max(max, Number(item.display_order) || 0), 0) + 1;

            const { error } = await sb.from('qna_items').insert([{ ...payload, display_order: nextOrder }]);
            if (error) throw error;
        }

        closeModal('qna-item-modal');
        await fetchAllData();
        renderQnaManager();
        renderQnaPills();
        renderQnaSection();
        showToast(id ? 'Pertanyaan diperbarui!' : 'Pertanyaan ditambahkan!');
    } catch (err) {
        console.error('Simpan QnA error:', err);
        showToast(err?.message || 'Gagal menyimpan pertanyaan.', 'error');
    } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Simpan';
    }
}

async function moveQnaCategory(categoryId, direction) {
    if (!state.user || !sb) return;

    const categories = getQnaCategoryList();
    const index = categories.findIndex(category => category.id === categoryId);
    const target = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= categories.length) return;

    [categories[index], categories[target]] = [categories[target], categories[index]];

    const results = await Promise.all(categories.map((category, position) =>
        sb.from('qna_categories').update({ display_order: position + 1 }).eq('id', category.id)
    ));

    if (results.some(result => result.error)) {
        showToast('Gagal mengubah urutan kategori.', 'error');
        return;
    }

    await fetchAllData();
    renderQnaManager();
    renderQnaPills();
    renderQnaSection();
}

async function moveQnaItem(itemId, direction) {
    if (!state.user || !sb) return;

    const item = state.qnaItems.find(row => row.id === itemId);
    if (!item) return;

    const siblings = state.qnaItems
        .filter(row => row.category_id === item.category_id)
        .sort((a, b) => (Number(a.display_order) || 0) - (Number(b.display_order) || 0));

    const index = siblings.findIndex(row => row.id === itemId);
    const target = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= siblings.length) return;

    [siblings[index], siblings[target]] = [siblings[target], siblings[index]];

    const results = await Promise.all(siblings.map((row, position) =>
        sb.from('qna_items').update({ display_order: position + 1 }).eq('id', row.id)
    ));

    if (results.some(result => result.error)) {
        showToast('Gagal mengubah urutan pertanyaan.', 'error');
        return;
    }

    await fetchAllData();
    renderQnaManager();
    renderQnaSection();
}

// ==================== REKAP BULANAN & GRAFIK OMZET ====================
// Hitung 6 bulan terakhir dari data tagihan yang sudah dimuat admin.
function formatCompactRupiah(value) {
    const number = Number(value) || 0;
    if (number >= 1000000000) return `Rp ${(number / 1000000000).toFixed(number % 1000000000 === 0 ? 0 : 1)}M`;
    if (number >= 1000000) return `Rp ${(number / 1000000).toFixed(number % 1000000 === 0 ? 0 : 1)}jt`;
    if (number >= 1000) return `Rp ${Math.round(number / 1000)}rb`;
    return formatRupiah(number);
}

function getMonthlyReport() {
    const now = new Date();
    const months = [];

    for (let i = 5; i >= 0; i--) {
        const start = new Date(now.getFullYear(), now.getMonth() - i, 1);
        months.push({
            key: `${start.getFullYear()}-${start.getMonth()}`,
            label: start.toLocaleDateString('id-ID', { month: 'short' }),
            year: start.getFullYear(),
            omzet: 0,
            pesanan: 0,
            lunas: 0,
            customer: new Set()
        });
    }

    const index = new Map(months.map(month => [month.key, month]));

    (state.invoices || []).forEach(inv => {
        const created = new Date(inv.created_at || 0);
        if (Number.isNaN(created.getTime())) return;

        const orderBucket = index.get(`${created.getFullYear()}-${created.getMonth()}`);
        if (orderBucket) {
            orderBucket.pesanan += 1;
            if (inv.user_id) orderBucket.customer.add(inv.user_id);
        }

        if (inv.status !== 'Lunas') return;
        const paid = new Date(inv.paid_at_server || inv.lunas_at || inv.created_at || 0);
        if (Number.isNaN(paid.getTime())) return;
        const paidBucket = index.get(`${paid.getFullYear()}-${paid.getMonth()}`);
        if (!paidBucket) return;
        paidBucket.lunas += 1;
        paidBucket.omzet += calculateInvoicePenalty(inv).totalAmount;
    });

    return months;
}

function renderMonthlyReport() {
    const chart = document.getElementById('dash-monthly-chart');
    const table = document.getElementById('dash-monthly-table');
    if (!chart) return;

    const months = getMonthlyReport();
    const peak = Math.max(...months.map(month => month.omzet), 1);
    const totalOmzet = months.reduce((sum, month) => sum + month.omzet, 0);
    const totalPesanan = months.reduce((sum, month) => sum + month.pesanan, 0);

    const totalEl = document.getElementById('dash-monthly-total');
    if (totalEl) totalEl.textContent = formatRupiah(totalOmzet);
    const avgEl = document.getElementById('dash-monthly-avg');
    if (avgEl) avgEl.textContent = totalPesanan > 0 ? formatRupiah(Math.round(totalOmzet / totalPesanan)) : 'Rp 0';
    const countEl = document.getElementById('dash-monthly-orders');
    if (countEl) countEl.textContent = String(totalPesanan);

    chart.innerHTML = months.map(month => {
        const height = month.omzet > 0 ? Math.max(6, Math.round((month.omzet / peak) * 100)) : 2;
        const isCurrent = month.key === months[months.length - 1].key;
        return `
            <div class="flex-1 flex flex-col items-center justify-end gap-1.5 h-full" title="${escapeHtml(month.label)} ${month.year}: ${escapeHtml(formatRupiah(month.omzet))} dari ${month.lunas} tagihan lunas">
                <span class="text-[9px] sm:text-[10px] font-extrabold text-slate-500 whitespace-nowrap">${month.omzet > 0 ? escapeHtml(formatCompactRupiah(month.omzet)) : ''}</span>
                <div class="w-full rounded-t-xl ${isCurrent ? 'bg-gradient-to-t from-lilac-500 to-tosca-400' : 'bg-gradient-to-t from-lilac-300 to-tosca-200'}" style="height: ${height}%"></div>
                <span class="text-[10px] font-extrabold ${isCurrent ? 'text-lilac-700' : 'text-slate-400'}">${escapeHtml(month.label)}</span>
            </div>`;
    }).join('');

    if (table) {
        table.innerHTML = months.slice().reverse().map(month => `
            <tr class="border-b border-slate-100 last:border-0">
                <td class="py-1.5 pr-2 font-bold text-slate-600 whitespace-nowrap">${escapeHtml(month.label)} ${month.year}</td>
                <td class="py-1.5 px-2 font-extrabold text-tosca-700 text-right whitespace-nowrap">${escapeHtml(formatRupiah(month.omzet))}</td>
                <td class="py-1.5 px-2 text-slate-500 text-right">${month.lunas}</td>
                <td class="py-1.5 pl-2 text-slate-500 text-right">${month.pesanan}</td>
            </tr>`).join('');
    }
}

// ==================== PEMERIKSAAN KESIAPAN DATABASE ====================
// Daftar ini mengikuti supabase/setup.sql. Kolom yang dicek adalah kolom yang
// dipakai langsung oleh js/app.js, jadi kalau ada yang hilang ketahuan lebih awal.
const DB_REQUIRED = [
    { table: 'admins',            columns: 'email' },
    { table: 'profiles',          columns: 'user_id, full_name, email' },
    { table: 'invoices',          columns: 'invoice_code, customer_name, amount, status, unique_code, proof_path' },
    { table: 'products',          columns: 'name, price, stock, image_url, image_urls, origin_country' },
    { table: 'product_variants',  columns: 'product_id, name, price, stock' },
    { table: 'restock_requests',  columns: 'product_id, contact, notified_at' },
    { table: 'order_items',       columns: null },
    { table: 'batches',           columns: null },
    { table: 'country_settings',  columns: null },
    { table: 'payment_settings',  columns: null },
    { table: 'vouchers',          columns: null },
    { table: 'reviews',           columns: null },
    { table: 'qna_categories',    columns: null },
    { table: 'qna_items',         columns: null },
    { table: 'market_sections',   columns: null },
    { table: 'audit_log',         columns: null },
    { table: 'push_subscriptions', columns: 'endpoint, p256dh, auth' }
];

async function checkDatabaseReadiness(options = {}) {
    if (!sb) return;
    state.dbCheckRunning = true;
    renderDbReadiness();

    const rows = [];
    for (const item of DB_REQUIRED) {
        const columns = item.columns || '*';
        // Sengaja query biasa (bukan head/count): HEAD request ke tabel yang belum
        // ada tetap dijawab 200 oleh PostgREST, sehingga kesiapan database palsu.
        const { error } = await sb.from(item.table).select(columns).limit(1);
        if (!error) {
            rows.push({ table: item.table, ok: true, note: '' });
            continue;
        }

        const message = error.message || '';

        // Tabel seperti invoices memang hanya boleh dibaca admin. Kalau pemeriksaan
        // dijalankan tanpa sesi admin, jangan dianggap "belum siap".
        if (/permission denied|row-level security/i.test(message)) {
            rows.push({ table: item.table, ok: null, note: 'Perlu sesi admin untuk diperiksa' });
            continue;
        }

        const missingTable = /could not find the table|does not exist|schema cache/i.test(message) && !/column/i.test(message);
        rows.push({
            table: item.table,
            ok: false,
            note: missingTable
                ? 'Tabel belum ada'
                : /column/i.test(message)
                    ? `Kolom ini belum ada (${columns === '*' ? '?' : columns}) — jalankan setup.sql`
                    : message.slice(0, 80)
        });
    }

    state.dbCheck = { rows, checkedAt: new Date().toISOString() };
    state.dbCheckRunning = false;
    renderDbReadiness();

    if (!options.silent) {
        const broken = rows.filter(row => row.ok === false).length;
        showToast(broken === 0
            ? 'Database siap: semua tabel & kolom yang dipakai situs sudah ada.'
            : `${broken} bagian database belum siap — lihat daftar di kartu Kesiapan Database.`,
            broken === 0 ? 'success' : 'error');
    }
}

function renderDbReadiness() {
    const box = document.getElementById('db-check-result');
    const badge = document.getElementById('db-check-badge');
    const button = document.getElementById('db-check-button');
    if (!box) return;

    if (button) {
        button.disabled = Boolean(state.dbCheckRunning);
        button.textContent = state.dbCheckRunning ? 'Memeriksa...' : 'Periksa Database';
    }

    if (!state.dbCheck) {
        if (badge) {
            badge.textContent = state.dbCheckRunning ? 'Memeriksa...' : 'Belum diperiksa';
            badge.className = 'px-3 py-1 rounded-full bg-slate-100 text-slate-500 border border-slate-200 text-[11px] font-extrabold shrink-0';
        }
        box.innerHTML = '<p class="text-xs text-slate-400 font-medium">Klik "Periksa Database" untuk memastikan tabel, kolom, dan aturan akses sudah sesuai dengan supabase/setup.sql.</p>';
        return;
    }

    const broken = state.dbCheck.rows.filter(row => row.ok === false);
    const skipped = state.dbCheck.rows.filter(row => row.ok === null);
    const ok = broken.length === 0;

    if (badge) {
        badge.textContent = ok ? 'Siap dipakai' : `${broken.length} belum siap`;
        badge.className = ok
            ? 'px-3 py-1 rounded-full bg-tosca-100 text-tosca-700 border border-tosca-200 text-[11px] font-extrabold shrink-0'
            : 'px-3 py-1 rounded-full bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-extrabold shrink-0';
    }

    box.innerHTML = ok
        ? `<p class="text-xs font-bold text-tosca-700">${state.dbCheck.rows.length - skipped.length} bagian database siap${skipped.length > 0 ? `, ${skipped.length} perlu sesi admin (${skipped.map(row => row.table).join(', ')})` : ''}. Diperiksa ${escapeHtml(formatTimestampOrRaw(state.dbCheck.checkedAt))}.</p>`
        : `<p class="text-xs text-slate-500 font-medium mb-2">Diperiksa ${escapeHtml(formatTimestampOrRaw(state.dbCheck.checkedAt))}. Jalankan <code class="px-1 rounded bg-slate-100">supabase/setup.sql</code> di SQL Editor Supabase untuk bagian di bawah:</p>
           <div class="flex flex-wrap gap-1.5">${broken.map(row => `<span class="px-2.5 py-1 rounded-lg bg-rose-50 border border-rose-200 text-[11px] font-extrabold text-rose-700" title="${escapeHtml(row.note)}">${escapeHtml(row.table)}</span>`).join('')}</div>
           <ul class="mt-2 space-y-0.5">${broken.slice(0, 6).map(row => `<li class="text-[11px] text-slate-500">• <strong>${escapeHtml(row.table)}</strong> — ${escapeHtml(row.note)}</li>`).join('')}</ul>`;
}

// ==================== PUSH NOTIFICATION (PWA) ====================
// Langganan disimpan di tabel push_subscriptions; pengirimannya lewat
// scripts/send-push.js (butuh VAPID_PRIVATE_KEY di .env).
function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const output = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
    return output;
}

async function initPushUi() {
    const status = document.getElementById('push-status');
    const enableBtn = document.getElementById('push-enable-btn');
    const disableBtn = document.getElementById('push-disable-btn');
    if (!status || !enableBtn) return;

    const unsupported = !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window);
    const configured = typeof VAPID_PUBLIC_KEY === 'string' && VAPID_PUBLIC_KEY.trim().length > 20;

    if (unsupported) {
        status.textContent = 'Perangkat/browser ini belum mendukung notifikasi push.';
        enableBtn.disabled = true;
        enableBtn.classList.add('opacity-50', 'cursor-not-allowed');
        return;
    }

    if (!configured) {
        status.textContent = 'Belum dikonfigurasi: isi VAPID_PUBLIC_KEY di js/config.js (lihat scripts/gen-vapid.js).';
        enableBtn.disabled = true;
        enableBtn.classList.add('opacity-50', 'cursor-not-allowed');
        return;
    }

    try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        const granted = Notification.permission === 'granted';

        if (sub && granted) {
            status.textContent = 'Aktif di perangkat ini. Notifikasi akan muncul walau situs sedang ditutup.';
            enableBtn.classList.add('hidden');
            disableBtn?.classList.remove('hidden');
        } else {
            status.textContent = Notification.permission === 'denied'
                ? 'Izin notifikasi diblokir browser. Ubah lewat setelan situs di browser, lalu muat ulang halaman.'
                : 'Aktifkan untuk menerima pemberitahuan tagihan baru, pembayaran masuk, dan permintaan restock.';
            enableBtn.classList.remove('hidden');
            disableBtn?.classList.add('hidden');
        }
    } catch (err) {
        console.warn('Push UI error:', err?.message || err);
        status.textContent = 'Gagal memeriksa status notifikasi di perangkat ini.';
    }
}

async function enablePushNotifications() {
    if (!sb) return;
    try {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
            showToast('Izin notifikasi tidak diberikan. Buka setelan situs di browser untuk mengizinkan.', 'error');
            return;
        }

        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY.trim())
        });

        const json = sub.toJSON();
        const payload = {
            endpoint: json.endpoint,
            p256dh: json.keys?.p256dh || '',
            auth: json.keys?.auth || '',
            role: state.user ? 'admin' : 'customer',
            label: (navigator.userAgent || '').slice(0, 90),
            user_id: state.user?.id || state.customer?.id || null
        };

        if (!payload.p256dh || !payload.auth) throw new Error('Kunci langganan push tidak lengkap.');

        const { error } = await sb.from('push_subscriptions').insert([payload]);
        // 23505 = endpoint sudah terdaftar (perangkat ini pernah aktif) — bukan masalah.
        if (error && error.code !== '23505') throw error;

        showToast('Notifikasi push aktif di perangkat ini 🔔');
        initPushUi();
    } catch (err) {
        console.error('Aktifkan push error:', err);
        showToast(err?.message || 'Gagal mengaktifkan notifikasi push.', 'error');
    }
}

async function disablePushNotifications() {
    try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (sub) await sub.unsubscribe();
        showToast('Notifikasi push dimatikan di perangkat ini.');
        initPushUi();
    } catch (err) {
        showToast('Gagal mematikan notifikasi.', 'error');
    }
}

// ==================== NOTIFIKASI RESTOCK KE CUSTOMER ====================
function getPendingRestock(productId) {
    return (state.restockRequests || []).filter(row => row.product_id === productId && !row.notified_at);
}

function openRestockNotify(productId) {
    const product = (state.products || []).find(p => p.id === productId);
    const rows = (state.restockRequests || []).filter(row => row.product_id === productId);
    const pending = rows.filter(row => !row.notified_at);

    const title = document.getElementById('restock-notify-title');
    if (title) title.textContent = product ? product.name : 'Permintaan restock';

    const body = document.getElementById('restock-notify-body');
    if (!body) return;

    if (rows.length === 0) {
        body.innerHTML = '<p class="text-xs text-slate-400 font-medium">Belum ada customer yang meminta dikabari untuk produk ini.</p>';
    } else {
        body.innerHTML = `
            <p class="text-xs text-slate-500 font-semibold">${pending.length} dari ${rows.length} permintaan belum dikabari. Hubungi mereka, lalu tandai supaya tidak muncul lagi.</p>
            <div class="space-y-1.5 max-h-72 overflow-y-auto pr-1">
                ${rows.map(row => `
                    <div class="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                        <div class="min-w-0 flex-1">
                            <p class="text-xs font-extrabold text-slate-700 truncate">${escapeHtml(row.contact)}</p>
                            <p class="text-[10px] text-slate-400">${escapeHtml(formatTimestampOrRaw(row.created_at))}${row.notified_at ? ' • sudah dikabari' : ''}</p>
                        </div>
                        <div class="flex items-center gap-1.5 shrink-0">
                            ${guessChatUrl(row.contact) ? `<a href="${escapeHtml(guessChatUrl(row.contact))}" target="_blank" rel="noopener" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-extrabold text-slate-600">Chat</a>` : ''}
                            <button type="button" data-copy="${escapeHtml(row.contact)}" data-copy-msg="Kontak disalin!" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-extrabold text-slate-600">Salin</button>
                            ${row.notified_at ? '' : `<button type="button" onclick="markRestockNotified(${Number(row.id)})" class="px-2 py-1 rounded-lg bg-tosca-100 border border-tosca-200 text-[10px] font-extrabold text-tosca-700">Tandai</button>`}
                        </div>
                    </div>`).join('')}
            </div>
            ${pending.length > 0 ? `<button type="button" onclick="markAllRestockNotified('${escapeHtml(productId)}')" class="w-full py-2.5 rounded-2xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-extrabold transition">Tandai semua sudah dikabari</button>` : ''}`;
    }

    openModal('restock-notify-modal');
}

async function markRestockNotified(requestId) {
    if (!sb || !state.user) return;
    const { error } = await sb.from('restock_requests')
        .update({ notified_at: new Date().toISOString() })
        .eq('id', requestId);

    if (error) {
        showToast('Gagal menandai permintaan restock.', 'error');
        return;
    }

    const row = (state.restockRequests || []).find(item => Number(item.id) === Number(requestId));
    if (row) row.notified_at = new Date().toISOString();
    if (row) openRestockNotify(row.product_id);
    renderDashboard();
}

async function markAllRestockNotified(productId) {
    if (!sb || !state.user) return;
    const pending = getPendingRestock(productId);
    if (pending.length === 0) return;

    const stamp = new Date().toISOString();
    const { error } = await sb.from('restock_requests')
        .update({ notified_at: stamp })
        .eq('product_id', productId)
        .is('notified_at', null);

    if (error) {
        showToast('Gagal menandai permintaan restock.', 'error');
        return;
    }

    pending.forEach(row => { row.notified_at = stamp; });
    openRestockNotify(productId);
    renderDashboard();
    showToast(`${pending.length} permintaan restock ditandai sudah dikabari.`);
}

// ==================== KARTU PESANAN UNTUK STORY / POSTINGAN ====================
// Menggambar kartu 1080x1350 langsung di canvas (tanpa library gambar) lalu
// diunduh sebagai PNG atau dibagikan lewat Web Share API bila tersedia.
function loadCanvasImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('gagal memuat gambar'));
        img.src = src;
    });
}

function drawRoundedRect(ctx, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
}

function wrapCanvasLines(ctx, text, maxWidth, maxLines) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const lines = [];
    let current = '';
    let consumed = 0;

    for (const word of words) {
        const candidate = current ? `${current} ${word}` : word;
        if (ctx.measureText(candidate).width <= maxWidth) {
            current = candidate;
            consumed += 1;
            continue;
        }
        if (current) lines.push(current);
        current = word;
        consumed += 1;
        if (lines.length === maxLines - 1) break;
    }

    if (current && lines.length < maxLines) lines.push(current);
    if (consumed < words.length && lines.length > 0) {
        lines[lines.length - 1] = `${lines[lines.length - 1].replace(/\s+\S*$/, '')}…`;
    }
    return lines;
}

function findInvoiceByCode(code) {
    const all = [state.activeCustomerInvoice, ...(state.myInvoices || []), ...(state.invoices || [])];
    return all.find(inv => inv && inv.invoice_code === code) || null;
}

async function buildInvoiceStoryBlob(inv) {
    const W = 1080;
    const H = 1350;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#9F67EC');
    bg.addColorStop(0.55, '#B07BF0');
    bg.addColorStop(1, '#43C7B8');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    ctx.fillStyle = 'rgba(255,255,255,0.10)';
    ctx.beginPath(); ctx.arc(110, 150, 190, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(980, 1190, 250, 0, Math.PI * 2); ctx.fill();

    const cardX = 72;
    const cardY = 190;
    const cardW = W - 144;
    const cardH = 980;

    ctx.save();
    ctx.shadowColor = 'rgba(15,23,42,0.28)';
    ctx.shadowBlur = 40;
    ctx.shadowOffsetY = 18;
    ctx.fillStyle = '#FFFFFF';
    drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 56);
    ctx.fill();
    ctx.restore();

    try {
        const logo = await loadCanvasImage('assets/logo-piciquw-256.jpg');
        ctx.save();
        drawRoundedRect(ctx, W / 2 - 60, cardY - 60, 120, 120, 34);
        ctx.clip();
        ctx.drawImage(logo, W / 2 - 60, cardY - 60, 120, 120);
        ctx.restore();
    } catch (err) {
        // Logo opsional; kartu tetap dibuat tanpa logo.
    }

    const left = cardX + 56;
    const right = cardX + cardW - 56;
    let cursor = cardY + 150;

    ctx.textAlign = 'left';
    ctx.fillStyle = '#6D35B8';
    ctx.font = '800 42px system-ui, Arial, sans-serif';
    ctx.fillText('KARTU PESANAN', left, cursor);

    cursor += 52;
    ctx.fillStyle = '#94A3B8';
    ctx.font = '600 28px system-ui, Arial, sans-serif';
    ctx.fillText('PICIQUW • Jastip & Ready Stock', left, cursor);

    const status = inv.status || 'Belum Bayar';
    ctx.font = '800 26px system-ui, Arial, sans-serif';
    const chipWidth = ctx.measureText(status).width + 56;
    cursor += 26;
    ctx.fillStyle = status === 'Lunas' ? '#D1FAE5' : status === 'Menunggu Verifikasi' ? '#FEF3C7' : '#FEE2E2';
    drawRoundedRect(ctx, left, cursor, chipWidth, 56, 28);
    ctx.fill();
    ctx.fillStyle = status === 'Lunas' ? '#047857' : status === 'Menunggu Verifikasi' ? '#B45309' : '#B91C1C';
    ctx.fillText(status, left + 28, cursor + 38);

    ctx.textAlign = 'right';
    ctx.fillStyle = '#64748B';
    ctx.font = '700 26px system-ui, Arial, sans-serif';
    ctx.fillText(formatTimestampOrRaw(inv.created_at), right, cursor + 38);
    ctx.textAlign = 'left';

    cursor += 108;
    ctx.fillStyle = '#0F172A';
    ctx.font = '900 62px system-ui, Arial, sans-serif';
    ctx.fillText(String(inv.invoice_code || '-').slice(0, 20), left, cursor);

    cursor += 46;
    ctx.fillStyle = '#475569';
    ctx.font = '600 32px system-ui, Arial, sans-serif';
    ctx.fillText(String(inv.customer_name || '-').slice(0, 34), left, cursor);

    cursor += 44;
    ctx.strokeStyle = '#E2E8F0';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(left, cursor);
    ctx.lineTo(right, cursor);
    ctx.stroke();

    cursor += 54;
    ctx.fillStyle = '#94A3B8';
    ctx.font = '800 24px system-ui, Arial, sans-serif';
    ctx.fillText('PESANAN', left, cursor);

    cursor += 44;
    ctx.fillStyle = '#1F2937';
    ctx.font = '600 30px system-ui, Arial, sans-serif';
    const itemLines = wrapCanvasLines(ctx, inv.items_desc || inv.batch_info || '-', cardW - 112, 5);
    itemLines.forEach(line => {
        ctx.fillText(line, left, cursor);
        cursor += 42;
    });

    const totalY = cardY + cardH - 196;
    ctx.fillStyle = '#94A3B8';
    ctx.font = '800 24px system-ui, Arial, sans-serif';
    ctx.fillText('TOTAL PEMBAYARAN', left, totalY);

    ctx.fillStyle = '#EA580C';
    ctx.font = '900 74px system-ui, Arial, sans-serif';
    ctx.fillText(formatRupiah(calculateInvoicePenalty(inv).totalAmount), left, totalY + 78);

    ctx.fillStyle = '#94A3B8';
    ctx.font = '600 24px system-ui, Arial, sans-serif';
    ctx.fillText(`Batch: ${String(inv.batch_info || 'PICIQUW').slice(0, 42)}`, left, cardY + cardH - 56);

    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,255,255,0.96)';
    ctx.font = '800 30px system-ui, Arial, sans-serif';
    ctx.fillText('Terima kasih sudah order di PICIQUW ✨', W / 2, cardY + cardH + 108);

    ctx.fillStyle = 'rgba(255,255,255,0.86)';
    ctx.font = '600 26px system-ui, Arial, sans-serif';
    ctx.fillText(String(getSiteBase()).replace(/^https?:\/\//, ''), W / 2, cardY + cardH + 156);

    return new Promise(resolve => canvas.toBlob(blob => resolve(blob), 'image/png'));
}

async function shareInvoiceCard(code) {
    const inv = (code ? findInvoiceByCode(code) : state.activeCustomerInvoice) || null;
    if (!inv) {
        showToast('Buka tagihan dulu untuk membuat kartu pesanan.', 'error');
        return;
    }

    try {
        showToast('Menyiapkan kartu pesanan...');
        const blob = await buildInvoiceStoryBlob(inv);
        if (!blob) throw new Error('canvas kosong');

        const fileName = `PICIQUW-${String(inv.invoice_code || 'pesanan').replace(/[^A-Za-z0-9-]/g, '')}.png`;
        const file = typeof File === 'function' ? new File([blob], fileName, { type: 'image/png' }) : null;

        if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: `Pesanan ${inv.invoice_code}`, text: 'Kartu pesanan PICIQUW' });
            return;
        }

        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        showToast('Kartu pesanan diunduh — siap diposting ke story!');
    } catch (err) {
        console.error('Buat kartu pesanan gagal:', err);
        showToast('Gagal membuat kartu pesanan.', 'error');
    }
}

// ==================== QR VERIFIKASI TAGIHAN ====================
function getInvoiceVerifyUrl(code) {
    return `${getSiteBase()}/index.html?verify=${encodeURIComponent(code)}`;
}

async function renderInvoiceQr(inv) {
    const img = document.getElementById('inv-verify-qr');
    if (!img || !inv || !window.PICIQUW_QR) return;

    try {
        img.src = await window.PICIQUW_QR.toDataUrl(getInvoiceVerifyUrl(inv.invoice_code), 320);
        img.classList.remove('hidden');
        const label = document.getElementById('inv-verify-code');
        if (label) label.textContent = inv.invoice_code;
    } catch (err) {
        console.warn('QR verifikasi gagal dibuat:', err?.message || err);
    }
}

function maskCustomerName(name) {
    const text = String(name || '').trim();
    if (!text) return '-';
    const words = text.split(/\s+/);
    const first = words[0];
    const maskedFirst = first.length <= 2 ? `${first[0] || ''}*` : `${first.slice(0, 2)}${'*'.repeat(Math.min(6, first.length - 2))}`;
    return [maskedFirst, ...words.slice(1).map(word => `${word[0] || ''}***`)].join(' ');
}

async function openInvoiceVerification(code) {
    const modal = document.getElementById('invoice-verify-modal');
    if (!modal) return;

    const statusEl = document.getElementById('verify-status');
    const detailEl = document.getElementById('verify-detail');
    const clean = String(code || '').trim().toUpperCase();

    openModal('invoice-verify-modal');

    if (!clean) {
        statusEl.textContent = 'Kode tagihan kosong.';
        statusEl.className = 'font-display font-black text-lg text-slate-800';
        if (detailEl) detailEl.innerHTML = '';
        return;
    }

    statusEl.textContent = 'Memeriksa tagihan...';
    statusEl.className = 'font-display font-black text-lg text-slate-500';
    if (detailEl) detailEl.innerHTML = '';

    try {
        const { data, error } = await sb.rpc('get_customer_invoice', { p_code: clean });
        if (error) {
            const message = error.message || '';
            statusEl.textContent = /terlalu banyak/i.test(message)
                ? message
                : /could not find the table|does not exist|schema cache|permission denied/i.test(message)
                    ? 'Verifikasi belum bisa dipakai: database Supabase belum siap (jalankan supabase/setup.sql).'
                    : 'Tagihan tidak ditemukan.';
            statusEl.className = 'font-display font-black text-lg text-rose-600';
            return;
        }

        const row = Array.isArray(data) ? data[0] : data;
        if (!row) {
            statusEl.textContent = 'Tagihan tidak ditemukan.';
            statusEl.className = 'font-display font-black text-lg text-rose-600';
            return;
        }

        const lunas = row.status === 'Lunas';
        statusEl.textContent = row.status || '-';
        statusEl.className = `font-display font-black text-lg ${lunas ? 'text-tosca-700' : row.status === 'Menunggu Verifikasi' ? 'text-amber-600' : 'text-rose-600'}`;

        if (detailEl) {
            detailEl.innerHTML = `
                <div class="flex items-center justify-between gap-2"><span class="text-slate-500">Kode tagihan</span><span class="font-black text-slate-800">${escapeHtml(row.invoice_code || clean)}</span></div>
                <div class="flex items-center justify-between gap-2"><span class="text-slate-500">Nama</span><span class="font-bold text-slate-800">${escapeHtml(maskCustomerName(row.customer_name))}</span></div>
                <div class="flex items-center justify-between gap-2"><span class="text-slate-500">Batch</span><span class="font-bold text-slate-800">${escapeHtml(row.batch_info || '-')}</span></div>
                <div class="flex items-center justify-between gap-2"><span class="text-slate-500">Nominal</span><span class="font-black text-slate-800">${formatRupiah(Number(row.amount) || 0)}</span></div>
                <div class="flex items-center justify-between gap-2"><span class="text-slate-500">Dibuat</span><span class="font-bold text-slate-700">${escapeHtml(formatTimestampOrRaw(row.created_at))}</span></div>
                ${row.lunas_at ? `<div class="flex items-center justify-between gap-2"><span class="text-slate-500">Lunas pada</span><span class="font-bold text-tosca-700">${escapeHtml(formatTimestampOrRaw(row.lunas_at))}</span></div>` : ''}`;
        }
    } catch (err) {
        statusEl.textContent = 'Gagal memeriksa tagihan.';
        statusEl.className = 'font-display font-black text-lg text-rose-600';
    }
}

// ==================== KALKULATOR HARGA ====================
// Harga barang diketik dalam mata uang negara asal, lalu dikonversi ke Rupiah
// memakai kurs perkiraan dari js/config.js (SIM_COUNTRY_RATES).
const SIM_MAX_DIGITS = 9;

function getSimulationState() {
    const sim = state.simulation;
    if (!sim || typeof sim !== 'object' || !('priceDigits' in sim)) {
        state.simulation = { country: 'KR', priceDigits: '', qty: 1 };
    }
    return state.simulation;
}

// Kurs bisa diubah admin lewat Pengaturan Negara (tabel country_settings).
// Nilai di database menang; kalau kosong, pakai SIM_COUNTRY_RATES di config.js.
function getSimulationRates(code) {
    const base = SIM_COUNTRY_RATES[code];
    if (!base) return null;
    const override = (state.simOverrides || {})[code] || {};
    const hasKurs = Number(override.kurs) > 0;
    return {
        ...base,
        kurs: hasKurs ? Number(override.kurs) : base.kurs,
        custom: hasKurs
    };
}

function getSimulationCountry() {
    const sim = getSimulationState();
    const code = SIM_COUNTRY_RATES[sim.country] ? sim.country : 'KR';
    return { code, ...getSimulationRates(code) };
}

function formatSimulationNumber(digits) {
    if (!digits) return '0';
    return Number(digits).toLocaleString('id-ID');
}

function renderSimulationPage() {
    const chips = document.getElementById('sim-countries');
    if (!chips) return;

    const sim = getSimulationState();

    chips.innerHTML = Object.entries(SIM_COUNTRY_RATES).map(([code, info]) => {
        const active = code === sim.country;
        return `
            <button type="button" onclick="setSimulationCountry('${code}')" aria-pressed="${active}"
                class="flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2 px-1.5 sm:pl-2 sm:pr-3.5 py-2 rounded-2xl sm:rounded-full border-2 transition ${active
                    ? 'border-lilac-400 bg-lilac-50'
                    : 'border-slate-200 bg-white hover:border-lilac-300 hover:bg-lilac-50/60'}">
                <img src="https://flagcdn.com/w40/${info.flag}.png" alt="" loading="lazy" class="w-6 h-6 rounded-full object-cover ring-2 shrink-0 ${active ? 'ring-lilac-300' : 'ring-slate-100'}">
                <span class="text-[11px] sm:text-xs font-extrabold leading-none ${active ? 'text-lilac-700' : 'text-slate-600'}">${escapeHtml(info.short || info.name)}</span>
            </button>`;
    }).join('');

    const info = getSimulationCountry();

    const input = document.getElementById('sim-price-input');
    if (input && document.activeElement !== input) {
        input.value = sim.priceDigits ? formatSimulationNumber(sim.priceDigits) : '';
    }

    const symbol = document.getElementById('sim-symbol');
    if (symbol) symbol.textContent = info.symbol;

    const kursEl = document.getElementById('sim-kurs');
    if (kursEl) kursEl.textContent = `Kurs yang kami pakai: ${info.symbol}1 = ${formatRupiah(info.kurs)}`;

    renderSimulationResult();
    if (window.lucide) lucide.createIcons();
}

// Input harga disimpan sebagai digit saja (tanpa titik), ditampilkan dengan
// pemisah ribuan gaya Indonesia.
function simulationTypePrice(raw) {
    const sim = getSimulationState();
    const digits = String(raw || '').replace(/\D/g, '').slice(0, SIM_MAX_DIGITS);
    sim.priceDigits = digits;

    const input = document.getElementById('sim-price-input');
    if (input) input.value = digits ? formatSimulationNumber(digits) : '';

    renderSimulationResult();
}

function setSimulationCountry(code) {
    const sim = getSimulationState();
    if (!SIM_COUNTRY_RATES[code]) return;
    sim.country = code;
    renderSimulationPage();
}

function changeSimulationQty(delta) {
    const sim = getSimulationState();
    sim.qty = Math.min(20, Math.max(1, (Number(sim.qty) || 1) + Number(delta)));
    renderSimulationResult();
}

function renderSimulationResult() {
    const receipt = document.getElementById('sim-receipt');
    if (!receipt) return;

    const sim = getSimulationState();
    const info = getSimulationCountry();
    const qty = Math.max(1, Number(sim.qty) || 1);
    const localPrice = Number(sim.priceDigits) || 0;
    const unitPrice = Math.round(localPrice * (Number(info.kurs) || 0));
    const total = unitPrice * qty;

    const line = (label, value, strong = false) => `
        <div class="flex items-baseline justify-between gap-3">
            <span class="text-slate-400">${label}</span>
            <span class="text-right ${strong ? 'font-extrabold text-slate-900' : 'font-bold text-slate-700'}">${value}</span>
        </div>`;

    receipt.innerHTML = [
        line('Dari', escapeHtml(info.name)),
        line('Harga satuan', `${info.symbol}${formatSimulationNumber(sim.priceDigits)}`),
        line('Setara dalam Rupiah', formatRupiah(unitPrice), true),
        line('Jumlah', `${qty} barang`),
        line('Kurs', `${info.symbol}1 = ${formatRupiah(info.kurs)}`)
    ].join('');

    const totalEl = document.getElementById('sim-total');
    if (totalEl) totalEl.textContent = formatRupiah(total);

    const qtyEl = document.getElementById('sim-qty');
    if (qtyEl) qtyEl.textContent = String(qty);
}

// ==================== DASHBOARD ADMIN ====================
function renderDashboard() {
    if (!state.user) return;

    const now = new Date();
    const sameMonth = (value) => {
        if (!value) return false;
        const date = new Date(value);
        return !Number.isNaN(date.getTime())
            && date.getMonth() === now.getMonth()
            && date.getFullYear() === now.getFullYear();
    };

    const revenue = state.invoices
        .filter(inv => inv.status === 'Lunas' && sameMonth(inv.paid_at_server || inv.lunas_at || inv.created_at))
        .reduce((sum, inv) => sum + calculateInvoicePenalty(inv).totalAmount, 0);

    const ordersThisMonth = state.invoices
        .filter(inv => (inv.batch_info || '') === 'Marketplace' && sameMonth(inv.created_at))
        .length;

    const setText = (id, value) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.textContent = value;
    };

    setText('dash-revenue', formatRupiah(revenue));
    setText('dash-orders', String(ordersThisMonth));
    setText('dash-pending', String(state.invoices.filter(inv => inv.status === 'Menunggu Verifikasi').length));
    setText('dash-lowstock', String(state.products.filter(p => p.is_active !== false && (Number(p.stock) || 0) < 3).length));

    renderMonthlyReport();
    renderDbReadiness();
    initPushUi();

    // Cek kesiapan database sekali per sesi admin, supaya tabel yang belum dibuat
    // langsung kelihatan di Dashboard (bukan baru ketahuan saat ada error).
    if (!state.dbCheck && !state.dbCheckRunning) checkDatabaseReadiness({ silent: true });

    // Produk terlaris (data sold_count dari pesanan marketplace)
    const topEl = document.getElementById('dash-top-products');
    if (topEl) {
        const top = [...state.products]
            .sort((a, b) => (Number(b.sold_count) || 0) - (Number(a.sold_count) || 0))
            .slice(0, 5);

        topEl.innerHTML = top.length === 0
            ? '<p class="text-xs text-slate-400 font-medium">Belum ada produk.</p>'
            : top.map(p => `
                <div class="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-50">
                    <span class="min-w-0 flex-1 text-xs font-bold text-slate-700 truncate">${escapeHtml(p.name)}</span>
                    <span class="text-[11px] font-extrabold text-orange-600 shrink-0">${Number(p.sold_count) || 0} terjual</span>
                    <span class="text-[11px] font-bold text-slate-400 shrink-0">stok ${Number(p.stock) || 0}</span>
                </div>`).join('');
    }

    // Permintaan restock
    const restockEl = document.getElementById('dash-restock-list');
    if (restockEl) {
        const requests = state.restockRequests || [];

        restockEl.innerHTML = requests.length === 0
            ? '<p class="text-xs text-slate-400 font-medium">Belum ada permintaan.</p>'
            : requests.slice(0, 6).map(row => {
                const productName = row.products?.name || 'Produk terhapus';
                return `
                    <div class="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-50">
                        <div class="min-w-0 flex-1">
                            <p class="text-xs font-bold text-slate-700 truncate">${escapeHtml(productName)}</p>
                            <p class="text-[10px] text-slate-400">${escapeHtml(formatTimestampOrRaw(row.created_at))}</p>
                        </div>
                        <div class="flex items-center gap-1.5 shrink-0 max-w-[50%]">
                            <button type="button" data-copy="${escapeHtml(row.contact)}" data-copy-msg="Kontak disalin!" class="text-[11px] font-extrabold text-orange-600 truncate">${escapeHtml(row.contact)}</button>
                            ${guessChatUrl(row.contact) ? `<a href="${escapeHtml(guessChatUrl(row.contact))}" target="_blank" rel="noopener" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-extrabold text-slate-600">Chat</a>` : ''}
                            ${row.notified_at ? '' : `<button type="button" onclick="openRestockNotify('${escapeHtml(row.product_id)}')" class="px-2 py-1 rounded-lg bg-tosca-100 border border-tosca-200 text-[10px] font-extrabold text-tosca-700">Kabari</button>`}
                        </div>
                    </div>`;
            }).join('');
    }

    // Voucher
    const voucherEl = document.getElementById('dash-voucher-list');
    if (voucherEl) {
        const vouchers = state.vouchers || [];

        voucherEl.innerHTML = vouchers.length === 0
            ? '<p class="text-xs text-slate-400 font-medium">Belum ada voucher.</p>'
            : vouchers.map(v => {
                const valueText = v.kind === 'percent' ? `${Number(v.value) || 0}%` : formatRupiah(v.value);
                const usage = v.max_uses ? `${v.used_count}/${v.max_uses} dipakai` : `${v.used_count}× dipakai`;
                const minText = Number(v.min_total) > 0 ? ` • min ${formatRupiah(v.min_total)}` : '';
                const stats = (state.voucherStats || {})[v.code];
                const statsText = stats
                    ? ` • lunas ${Number(stats.paid_uses) || 0}× (${formatRupiah(stats.total_discount)})`
                    : '';

                return `
                    <div class="flex items-center gap-2 p-2 rounded-xl ${v.is_active ? 'bg-slate-50' : 'bg-slate-100 opacity-70'}">
                        <div class="min-w-0 flex-1">
                            <p class="text-xs font-extrabold text-slate-800 truncate">${escapeHtml(v.code)} <span class="text-orange-600">${escapeHtml(valueText)}</span></p>
                            <p class="text-[10px] text-slate-400">${escapeHtml(usage + minText)}<span class="text-tosca-600 font-bold">${escapeHtml(statsText)}</span>${v.is_active ? '' : ' • nonaktif'}</p>
                        </div>
                        <button type="button" onclick="toggleVoucherActive('${escapeHtml(v.code)}')" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-extrabold text-slate-600 shrink-0">${v.is_active ? 'Matikan' : 'Aktifkan'}</button>
                        <button type="button" data-delete-type="voucher" data-delete-id="${escapeHtml(v.code)}" data-delete-label="voucher ${escapeHtml(v.code)}" class="px-2 py-1 rounded-lg bg-rose-50 text-[10px] font-extrabold text-rose-600 shrink-0">Hapus</button>
                    </div>`;
            }).join('');
    }

    // Daftar admin
    const adminEl = document.getElementById('dash-admin-list');
    if (adminEl) {
        const emails = state.adminEmails;
        const primary = emails[0] || '';

        adminEl.innerHTML = emails.map(email => `
            <div class="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-50">
                <span class="min-w-0 flex-1 text-xs font-bold text-slate-700 truncate">${escapeHtml(email)}</span>
                ${email === primary
                    ? '<span class="text-[10px] font-extrabold text-slate-400 shrink-0">utama</span>'
                    : `<button type="button" onclick="removeAdminEmail('${escapeHtml(email)}')" class="px-2 py-1 rounded-lg bg-rose-50 text-[10px] font-extrabold text-rose-600 shrink-0">Hapus</button>`}
            </div>`).join('');
    }

    renderCustomerList();
    loadOrderCronStatus();
    fillAnnouncementForm();

    lucide.createIcons();
}

function renderAll() {
    const navDashboard = document.getElementById('nav-dashboard');
    if (navDashboard) navDashboard.classList.toggle('hidden', !state.user);

    renderAdminControls();
    renderHomeAdminSummary();
    renderHomeStats();
    renderHomeCarousel();
    renderCountryTabs();
    renderBatches();
    renderAdminInvoices();
    renderMarketplace();
    syncWishlistButton();
    renderQnaPills();
    renderDashboard();
    renderAccountUI();
    syncBottomNav();
    updateNavLayout();
    renderOrdersPage();
    renderTestimonials();
    renderSiteAnnouncement();
    renderHelpPolicies();
    renderPolicyAdmin();
    renderAuditLog();
    lucide.createIcons();
}

function renderHomeAdminSummary() {
    const summaryBox = document.getElementById('home-admin-summary');
    if (!state.user) {
        summaryBox.classList.add('hidden');
        return;
    }
    summaryBox.classList.remove('hidden');
    const pendingCount = state.invoices.filter(i => i.status === 'Menunggu Verifikasi').length;
    document.getElementById('stat-pending-invoices').textContent = pendingCount;
    document.getElementById('stat-total-batches').textContent = state.batches.length;
}

// ==================== 2FA (AUTHENTICATOR) UNTUK ADMIN ====================
// Supabase Auth mendukung TOTP. Kalau admin sudah punya faktor terverifikasi,
// password saja tidak cukup: panel admin baru terbuka setelah kode 6 digit
// diverifikasi (level sesi naik dari aal1 ke aal2).
let adminMfaFactorId = '';
let adminMfaEnabled = false;
let adminMfaMode = 'challenge';   // 'challenge' saat login, 'enroll' saat memasang
let pendingAdminUser = null;

async function adminSessionNeedsMfa() {
    if (!sb) return false;
    try {
        const { data, error } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
        if (error || !data) return false;
        return data.nextLevel === 'aal2' && data.currentLevel !== 'aal2';
    } catch (err) {
        return false;
    }
}

async function getVerifiedTotpFactorId() {
    if (!sb) return '';
    try {
        const { data } = await sb.auth.mfa.listFactors();
        const verified = (data?.totp || []).find(factor => factor.status === 'verified');
        return verified?.id || '';
    } catch (err) {
        return '';
    }
}

// Tampilan kartu "Keamanan Admin" memakai nilai yang sudah tersimpan, jadi
// tidak memanggil jaringan setiap kali halaman dirender ulang.
function paintAdminMfaCard() {
    const badge = document.getElementById('admin-2fa-badge');
    if (!badge) return;

    const status = document.getElementById('admin-2fa-status');
    const enableBtn = document.getElementById('admin-2fa-enable');
    const disableBtn = document.getElementById('admin-2fa-disable');

    badge.textContent = adminMfaEnabled ? 'Aktif' : 'Belum aktif';
    badge.className = adminMfaEnabled
        ? 'px-3 py-1 rounded-full bg-tosca-100 text-tosca-700 border border-tosca-200 text-[11px] font-extrabold shrink-0'
        : 'px-3 py-1 rounded-full bg-amber-100 text-amber-700 border border-amber-200 text-[11px] font-extrabold shrink-0';

    if (status) {
        status.textContent = adminMfaEnabled
            ? 'Setiap login Admin Mode akan meminta kode 6 digit dari aplikasi authenticator.'
            : 'Aktifkan supaya orang yang tahu password admin tetap tidak bisa masuk tanpa kode dari HP-mu.';
    }
    if (enableBtn) enableBtn.classList.toggle('hidden', adminMfaEnabled);
    if (disableBtn) disableBtn.classList.toggle('hidden', !adminMfaEnabled);
}

async function refreshAdminMfaStatus() {
    if (!document.getElementById('admin-2fa-badge')) return;

    if (!sb || !state.user) {
        adminMfaEnabled = false;
        adminMfaFactorId = '';
        paintAdminMfaCard();
        return;
    }

    const factorId = await getVerifiedTotpFactorId();
    adminMfaFactorId = factorId;
    adminMfaEnabled = Boolean(factorId);
    paintAdminMfaCard();
}

function showAdminMfaError(message) {
    const box = document.getElementById('admin-mfa-error');
    if (!box) return;
    box.textContent = message;
    box.classList.remove('hidden');
}

function openAdminMfaChallenge() {
    if (!document.getElementById('admin-mfa-modal')) return;

    adminMfaMode = 'challenge';
    document.getElementById('admin-mfa-title').textContent = 'Verifikasi 2 Langkah';
    document.getElementById('admin-mfa-subtitle').textContent = 'Masukkan kode 6 digit dari aplikasi authenticator.';
    document.getElementById('admin-mfa-enroll-box').classList.add('hidden');
    document.getElementById('admin-mfa-submit').textContent = 'Verifikasi';
    document.getElementById('admin-mfa-code').value = '';
    document.getElementById('admin-mfa-error').classList.add('hidden');
    openModal('admin-mfa-modal');
    setTimeout(() => document.getElementById('admin-mfa-code')?.focus(), 120);
}

async function startAdminMfaEnroll() {
    if (!sb || !state.user) return;

    const btn = document.getElementById('admin-2fa-enable');
    if (btn) { btn.disabled = true; btn.textContent = 'Menyiapkan...'; }

    try {
        // Bersihkan faktor yang belum pernah diverifikasi supaya tidak menumpuk.
        const { data: list } = await sb.auth.mfa.listFactors();
        const unverified = (list?.all || []).filter(factor => factor.status === 'unverified');
        for (const factor of unverified) {
            await sb.auth.mfa.unenroll({ factorId: factor.id });
        }

        const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'PICIQUW Admin' });
        if (error) throw error;

        adminMfaFactorId = data.id;
        adminMfaMode = 'enroll';
        document.getElementById('admin-mfa-title').textContent = 'Aktifkan 2FA';
        document.getElementById('admin-mfa-subtitle').textContent = 'Scan QR, lalu masukkan kode 6 digit dari authenticator.';
        document.getElementById('admin-mfa-qr').src = data.totp.qr_code;
        document.getElementById('admin-mfa-secret').textContent = data.totp.secret;
        document.getElementById('admin-mfa-enroll-box').classList.remove('hidden');
        document.getElementById('admin-mfa-submit').textContent = 'Aktifkan 2FA';
        document.getElementById('admin-mfa-code').value = '';
        document.getElementById('admin-mfa-error').classList.add('hidden');
        openModal('admin-mfa-modal');
        setTimeout(() => document.getElementById('admin-mfa-code')?.focus(), 120);
    } catch (err) {
        console.error('Gagal menyiapkan 2FA:', err);
        showToast('Gagal menyiapkan 2FA: ' + (err?.message || 'coba lagi'), 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Aktifkan 2FA'; }
    }
}

async function submitAdminMfa(event) {
    if (event) event.preventDefault();
    if (!sb) return;

    const codeInput = document.getElementById('admin-mfa-code');
    const btn = document.getElementById('admin-mfa-submit');
    const code = (codeInput?.value || '').replace(/\D/g, '').slice(0, 6);

    document.getElementById('admin-mfa-error').classList.add('hidden');

    if (code.length !== 6) {
        showAdminMfaError('Kode harus 6 digit.');
        return;
    }

    if (btn) { btn.disabled = true; btn.textContent = 'Memeriksa...'; }

    try {
        const factorId = adminMfaMode === 'enroll' ? adminMfaFactorId : await getVerifiedTotpFactorId();
        if (!factorId) throw new Error('2FA belum terpasang di akun ini.');

        const { data: challenge, error: challengeError } = await sb.auth.mfa.challenge({ factorId });
        if (challengeError) throw challengeError;

        const { error: verifyError } = await sb.auth.mfa.verify({ factorId, challengeId: challenge.id, code });
        if (verifyError) throw verifyError;

        closeModal('admin-mfa-modal');

        if (adminMfaMode === 'enroll') {
            await refreshAdminMfaStatus();
            showToast('2FA aktif. Login admin berikutnya minta kode authenticator.');
            return;
        }

        // Verifikasi saat login: baru sekarang panel admin boleh terbuka.
        const { data: userData } = await sb.auth.getUser();
        state.user = pendingAdminUser || userData?.user || null;
        state.customer = null;
        pendingAdminUser = null;
        await fetchAllData();
        renderAll();
        await refreshAdminMfaStatus();
        showToast('Verifikasi berhasil. Selamat datang di Admin Mode.');
        switchPage('dashboard');
    } catch (err) {
        showAdminMfaError(/invalid|expired/i.test(String(err?.message || ''))
            ? 'Kode salah atau sudah kedaluwarsa. Coba kode terbaru dari authenticator.'
            : (err?.message || 'Verifikasi gagal. Coba lagi.'));
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = adminMfaMode === 'enroll' ? 'Aktifkan 2FA' : 'Verifikasi';
        }
    }
}

async function cancelAdminMfa() {
    closeModal('admin-mfa-modal');

    if (adminMfaMode === 'enroll') {
        // Faktor yang belum terverifikasi tidak perlu disimpan.
        if (adminMfaFactorId && sb) {
            try { await sb.auth.mfa.unenroll({ factorId: adminMfaFactorId }); } catch (err) { /* abaikan */ }
        }
        adminMfaFactorId = '';
        await refreshAdminMfaStatus();
        return;
    }

    // Mode verifikasi login: sesi parsial diputus supaya tidak setengah masuk.
    if (pendingAdminUser && sb) {
        pendingAdminUser = null;
        try { await sb.auth.signOut(); } catch (err) { /* abaikan */ }
        showToast('Verifikasi dibatalkan. Kamu belum masuk sebagai admin.', 'error');
    }
}

async function disableAdminMfa() {
    if (!sb || !state.user) return;
    const factorId = adminMfaFactorId || await getVerifiedTotpFactorId();
    if (!factorId) return;

    if (!window.confirm('Matikan 2FA? Panel admin hanya akan dilindungi password.')) return;

    try {
        const { error } = await sb.auth.mfa.unenroll({ factorId });
        if (error) throw error;
        showToast('2FA dimatikan.');
    } catch (err) {
        showToast('Gagal mematikan 2FA: ' + (err?.message || 'coba lagi'), 'error');
    }
    await refreshAdminMfaStatus();
}

function renderAdminControls() {
    const isAdmin = Boolean(state.user);
    paintAdminMfaCard();
    document.getElementById('admin-banner').classList.toggle('hidden', !isAdmin);
    document.getElementById('admin-controls').classList.toggle('hidden', !isAdmin);
    document.getElementById('admin-billing-panel').classList.toggle('hidden', !isAdmin);
    document.getElementById('footer-admin-btn').classList.toggle('hidden', isAdmin);

    if (isAdmin) {
        document.getElementById('admin-email-label').textContent = state.user.email || 'PICIQUW Owner';
        const currentCountryObj = COUNTRIES.find(c => c.code === state.selectedCountry);
        const isCS = state.comingSoonMap[state.selectedCountry];
        document.getElementById('admin-current-country-label').textContent = `${currentCountryObj.name} (${currentCountryObj.fullName})`;
        document.getElementById('toggle-coming-soon-text').textContent = isCS ? 'Aktifkan Negara Ini' : 'Set Coming Soon';
    }
}

// ==================== BATCH TRACKER LOGIC ====================
function renderCountryTabs() {
    const container = document.getElementById('country-tabs');
    container.innerHTML = COUNTRIES.map(c => {
        const isSelected = state.selectedCountry === c.code;
        const isComingSoon = state.comingSoonMap[c.code];
        const count = state.batches.filter(b => b.country === c.code).length;

        return `
            <button 
                onclick="selectCountry('${c.code}')"
                class="relative group p-4 sm:p-6 rounded-3xl text-left transition-all duration-200 border-2 ${
                    isSelected 
                    ? 'bg-gradient-to-br from-lilac-500 to-tosca-500 text-white border-transparent shadow-lg shadow-lilac-200/90 -translate-y-0.5' 
                    : 'bg-white/95 hover:bg-lilac-50/50 text-slate-800 border-lilac-100 hover:border-lilac-300 shadow-sm'
                }"
            >
                <div class="flex items-center justify-between gap-1.5 mb-2">
                    <div class="font-display font-black text-base sm:text-xl leading-snug flex items-center gap-1.5 sm:gap-2.5 min-w-0">
                        <span class="truncate">${c.name}</span>
                        ${c.flag}
                    </div>
                </div>
                <div class="flex items-center justify-between gap-1.5 mt-1">
                    <span class="text-xs sm:text-sm ${isSelected ? 'text-white/90' : 'text-slate-400'} font-semibold truncate">${c.fullName}</span>
                    ${isComingSoon 
                        ? `<span class="px-2 sm:px-3 py-0.5 sm:py-1 rounded-full text-[10px] sm:text-xs font-extrabold tracking-wide shrink-0 ${
                            isSelected ? 'bg-white/25 text-white' : 'bg-lilac-100 text-lilac-700'
                          }">Soon</span>`
                        : `<span class="px-2.5 sm:px-3 py-0.5 sm:py-1 rounded-full text-[10px] sm:text-xs font-extrabold shrink-0 ${
                            isSelected ? 'bg-white/25 text-white' : 'bg-tosca-50 text-tosca-700 border border-tosca-100'
                          }">${count} Batch</span>`
                    }
                </div>
            </button>
        `;
    }).join('');
}

function renderBatches() {
    const isAdmin = Boolean(state.user);
    const isCS = state.comingSoonMap[state.selectedCountry];
    const csView = document.getElementById('coming-soon-view');
    const filterBar = document.getElementById('filter-bar');
    const batchList = document.getElementById('batch-list');
    const emptyState = document.getElementById('empty-state');
    const countryObj = COUNTRIES.find(c => c.code === state.selectedCountry);

    if (isCS && !isAdmin) {
        csView.classList.remove('hidden');
        filterBar.classList.add('hidden');
        batchList.classList.add('hidden');
        emptyState.classList.add('hidden');

        document.getElementById('cs-flag').innerHTML = countryObj.flag;
        document.getElementById('cs-title').textContent = `${countryObj.name} (${countryObj.fullName}) Segera Hadir!`;
        return;
    }

    csView.classList.add('hidden');
    filterBar.classList.remove('hidden');
    batchList.classList.remove('hidden');

    const searchQuery = document.getElementById('search-input').value.toLowerCase().trim();
    const filtered = state.batches.filter(b => {
        const matchCountry = b.country === state.selectedCountry;
        const matchStatus = state.statusFilter === 'ALL' || b.status === state.statusFilter;
        const matchSearch = !searchQuery || 
            b.name.toLowerCase().includes(searchQuery) || 
            (b.note && b.note.toLowerCase().includes(searchQuery));
        return matchCountry && matchStatus && matchSearch;
    });

    if (filtered.length === 0) {
        batchList.innerHTML = '';
        emptyState.classList.remove('hidden');
        return;
    }

    emptyState.classList.add('hidden');

    const stepsMeta = [
        { num: 1, label: 'Pre-order', emoji: '🛍️', activeBg: 'bg-pink-500', activeText: 'text-pink-700', ring: 'ring-pink-200' },
        { num: 2, label: 'Shipping', emoji: '🚚', activeBg: 'bg-amber-500', activeText: 'text-amber-700', ring: 'ring-amber-200' },
        { num: 3, label: 'WH Luar', emoji: '🏢', activeBg: 'bg-lilac-500', activeText: 'text-lilac-700', ring: 'ring-lilac-200' },
        { num: 4, label: 'OTW INA', emoji: '✈️', activeBg: 'bg-tosca-500', activeText: 'text-tosca-700', ring: 'ring-tosca-200' },
        { num: 5, label: 'WH INA', emoji: '🏠', activeBg: 'bg-sky-500', activeText: 'text-sky-700', ring: 'ring-sky-200' },
        { num: 6, label: 'Pelunasan', emoji: '💳', activeBg: 'bg-orange-500', activeText: 'text-orange-700', ring: 'ring-orange-200' },
        { num: 7, label: 'Done', emoji: '🎉', activeBg: 'bg-emerald-500', activeText: 'text-emerald-700', ring: 'ring-emerald-200' }
    ];

    batchList.innerHTML = filtered.map(batch => {
        const currentStep = getStatusStep(batch.status);
        const badgeStyle = getStatusBadgeStyle(batch.status);
        const progressPercent = Math.round(((currentStep - 1) / (stepsMeta.length - 1)) * 100);
        const hasNote = Boolean(batch.note && batch.note.trim());

        return `
            <article class="clean-card rounded-3xl p-5 sm:p-8 h-full transition-all duration-200 hover:-translate-y-0.5 flex flex-col justify-between gap-5 sm:gap-6">
                <div class="flex-1 flex flex-col gap-5 sm:gap-6">
                    <div class="flex flex-wrap items-start justify-between gap-2.5 sm:gap-3">
                        <div class="space-y-1">
                            <div class="flex items-center gap-2 sm:gap-3">
                                ${countryObj.flag}
                                <h3 class="font-display font-black text-lg sm:text-2xl text-slate-800 tracking-tight">${escapeHtml(batch.name)}</h3>
                            </div>
                            <p class="text-[11px] sm:text-sm text-slate-400 font-medium flex items-center gap-1.5">
                                <i data-lucide="clock" class="w-3.5 h-3.5 sm:w-4 sm:h-4 text-lilac-400 shrink-0"></i>
                                <span>Diperbarui: ${escapeHtml(formatTimestampOrRaw(batch.updated_at_server || batch.updated_at, 'Baru saja'))}</span>
                            </p>
                        </div>

                        <span class="inline-flex items-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-1 sm:py-1.5 rounded-full text-xs sm:text-sm font-extrabold border ${badgeStyle.classes}">
                            <span class="w-2 h-2 sm:w-2.5 sm:h-2.5 rounded-full ${badgeStyle.dot}"></span>
                            <span>${escapeHtml(batch.status)}</span>
                        </span>
                    </div>


                    <!-- 7-Step Spacious Visual Tracker with Progress Line -->
                    <div class="bg-slate-50/95 p-4 sm:p-6 rounded-3xl border border-slate-200/80">
                        <div class="relative">
                            <div aria-hidden="true" class="hidden sm:block absolute top-[22px] left-[7%] right-[7%] h-1.5 bg-slate-200 rounded-full z-0">
                                <div class="h-full bg-gradient-to-r from-tosca-400 to-lilac-400 rounded-full transition-all duration-300" style="width: ${progressPercent}%;"></div>
                            </div>

                            <div class="relative z-10 grid grid-cols-4 sm:grid-cols-7 gap-y-3.5 gap-x-1.5 sm:gap-x-2">
                                ${stepsMeta.map(s => {
                                    const isCompleted = currentStep > s.num;
                                    const isCurrent = currentStep === s.num;
                                    let circleClass = 'bg-white border-2 border-slate-200 text-slate-400';
                                    let labelClass = 'text-slate-400 font-semibold';
                                    
                                    if (isCompleted) {
                                        circleClass = 'bg-tosca-500 text-white shadow-xs';
                                        labelClass = 'text-slate-700 font-bold';
                                    } else if (isCurrent) {
                                        circleClass = `${s.activeBg} text-white ring-4 ${s.ring} shadow-md scale-105`;
                                        labelClass = `${s.activeText} font-extrabold`;
                                    }

                                    return `
                                        <div class="flex flex-col items-center text-center gap-1.5 sm:gap-2">
                                            <div class="w-9 h-9 sm:w-11 sm:h-11 rounded-2xl flex items-center justify-center text-sm sm:text-lg font-bold transition-all ${circleClass}">
                                                ${isCompleted ? '<i data-lucide="check" class="w-4 h-4 sm:w-5 sm:h-5 stroke-[3]"></i>' : `<span>${s.emoji}</span>`}
                                            </div>
                                            <span class="text-[10px] sm:text-xs leading-tight tracking-tight ${labelClass}">
                                                ${s.label}
                                            </span>
                                        </div>
                                    `;
                                }).join('')}
                            </div>
                        </div>
                    </div>

                    <!-- Equal-Height Catatan Update Box -->
                    <div class="flex-1 min-h-[104px] sm:min-h-[116px] flex flex-col justify-start text-xs sm:text-base bg-lilac-50/80 border-2 border-lilac-200 rounded-2xl p-4 sm:p-5 leading-relaxed">
                        <span class="block text-[11px] sm:text-xs font-extrabold uppercase tracking-wider text-lilac-700 mb-1.5">Catatan Update:</span>
                        ${hasNote
                            ? `<p class="font-semibold text-slate-800 whitespace-pre-line">${escapeHtml(batch.note)}</p>`
                            : `<p class="font-medium text-slate-400 italic">Belum ada catatan tambahan dari admin ✨</p>`
                        }
                    </div>
                </div>

                ${isAdmin ? `
                    <div class="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
                        <div class="flex items-center gap-2">
                            <span class="text-xs font-bold text-slate-500">Status:</span>
                            <select 
                                onchange="quickUpdateStatus('${batch.id}', this.value)"
                                class="text-xs sm:text-sm font-extrabold px-3 sm:px-3.5 py-2 rounded-xl bg-lilac-50 border-2 border-lilac-200 text-lilac-700 outline-none cursor-pointer"
                            >
                                <option value="Pre-order (PO)" ${batch.status === 'Pre-order (PO)' ? 'selected' : ''}>🛍️ Pre-order (PO)</option>
                                <option value="Shipping" ${batch.status === 'Shipping' ? 'selected' : ''}>🚚 Shipping</option>
                                <option value="WH Luar" ${batch.status === 'WH Luar' ? 'selected' : ''}>🏢 WH Luar</option>
                                <option value="OTW INA" ${batch.status === 'OTW INA' ? 'selected' : ''}>✈️ OTW INA</option>
                                <option value="WH INA" ${batch.status === 'WH INA' ? 'selected' : ''}>🏠 WH INA</option>
                                <option value="Pelunasan" ${batch.status === 'Pelunasan' ? 'selected' : ''}>💳 Pelunasan</option>
                                <option value="Done" ${batch.status === 'Done' ? 'selected' : ''}>🎉 Done</option>
                            </select>
                        </div>
                        <div class="flex items-center gap-2">
                            <button onclick="openEditBatchModal('${batch.id}')" class="px-3.5 py-2 rounded-xl bg-tosca-50 hover:bg-tosca-100 text-tosca-700 text-xs font-bold transition flex items-center gap-1.5">
                                <i data-lucide="pencil" class="w-3.5 h-3.5"></i>
                                <span>Edit</span>
                            </button>
                            <button data-delete-type="batch" data-delete-id="${escapeHtml(batch.id)}" data-delete-label="${escapeHtml(batch.name)}" class="p-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-500 transition">
                                <i data-lucide="trash-2" class="w-4 h-4"></i>
                            </button>
                        </div>
                    </div>
                ` : ''}
            </article>
        `;
    }).join('');

    lucide.createIcons();
}

function getStatusStep(status) {
    if (status === 'Pre-order (PO)') return 1;
    if (status === 'Shipping') return 2;
    if (status === 'WH Luar') return 3;
    if (status === 'OTW INA') return 4;
    if (status === 'WH INA') return 5;
    if (status === 'Pelunasan') return 6;
    if (status === 'Done') return 7;
    return 1;
}

function getStatusBadgeStyle(status) {
    if (status === 'Pre-order (PO)') return { classes: 'bg-pink-50 text-pink-700 border-pink-200', dot: 'bg-pink-500' };
    if (status === 'Shipping') return { classes: 'bg-amber-50 text-amber-700 border-amber-200', dot: 'bg-amber-500' };
    if (status === 'WH Luar') return { classes: 'bg-lilac-100 text-lilac-700 border-lilac-200', dot: 'bg-lilac-500' };
    if (status === 'OTW INA') return { classes: 'bg-tosca-100 text-tosca-700 border-tosca-200', dot: 'bg-tosca-500 animate-pulse' };
    if (status === 'WH INA') return { classes: 'bg-sky-100 text-sky-700 border-sky-200', dot: 'bg-sky-500' };
    if (status === 'Pelunasan') return { classes: 'bg-orange-100 text-orange-700 border-orange-200', dot: 'bg-orange-500 animate-pulse' };
    return { classes: 'bg-emerald-100 text-emerald-700 border-emerald-200', dot: 'bg-emerald-500' };
}

function selectCountry(code) {
    state.selectedCountry = code;
    state.statusFilter = 'ALL';
    updateFilterPillsUI();
    renderAll();
}

function setStatusFilter(status) {
    state.statusFilter = status;
    updateFilterPillsUI();
    renderBatches();
}

// ==================== KALKULATOR ESTIMASI ONGKIR ====================
// Tarif ada di js/config.js (SHIPPING_ESTIMATE) dan hanya perkiraan: ongkir
// sebenarnya dihitung Shopee saat checkout link packing.
function clearSimulationProducts() {
    const sim = getSimulationState();
    sim.items = {};
    renderSimulationProducts();
    renderSimulationResult();
}

function updateFilterPillsUI() {
    document.querySelectorAll('.filter-pill').forEach(btn => {
        btn.className = btn.dataset.filter === state.statusFilter
            ? 'filter-pill px-3 sm:px-4 py-1.5 sm:py-2 rounded-xl text-[11px] sm:text-sm font-extrabold transition bg-lilac-500 text-white shadow-sm'
            : 'filter-pill px-3 sm:px-3.5 py-1.5 sm:py-2 rounded-xl text-[11px] sm:text-sm font-bold transition bg-slate-50 text-slate-600 hover:bg-lilac-50 border border-slate-200';
    });
}

// ==================== CUSTOMER BILLING & PAYMENT LOGIC (RPC SECURED) ====================
async function handleSearchInvoice(e) {
    e.preventDefault();
    const code = document.getElementById('customer-invoice-code').value.trim().toUpperCase();
    if (!code) return;
    await lookupInvoiceByCode(code);
}

async function lookupInvoiceByCode(code) {
    if (!sb) return;
    const btn = document.getElementById('search-invoice-btn');
    btn.disabled = true;
    btn.innerHTML = '<span>Mencari...</span>';

    document.getElementById('invoice-not-found').classList.add('hidden');
    document.getElementById('customer-invoice-result').classList.add('hidden');

    try {
        const { data, error } = await sb.rpc('get_customer_invoice', { p_code: code });
        const invoiceRow = Array.isArray(data) ? data[0] : data;

        if (error && /terlalu banyak/i.test(error.message || '')) {
            showToast('Terlalu banyak percobaan. Tunggu sebentar lalu coba lagi ya.', 'error');
        } else if (error || !invoiceRow) {
            state.activeCustomerInvoice = null;
            document.getElementById('invoice-not-found').classList.remove('hidden');
        } else {
            state.activeCustomerInvoice = invoiceRow;
            renderCustomerInvoiceResult();
        }
    } catch (err) {
        console.error(err);
        showToast('Gagal mencari kode tagihan.', 'error');
    } finally {
        btn.disabled = false;
        btn.innerHTML = '<i data-lucide="search" class="w-4 h-4"></i><span>Lihat Tagihan</span>';
        lucide.createIcons();
    }
}

// Bukti bayar baru disimpan di bucket privat; tampilannya harus lewat signed URL
// berumur pendek, bukan URL publik permanen.
async function getProofDisplayUrl(inv) {
    if (!inv) return '';

    if (inv.proof_path && sb) {
        const cached = state.proofSigned[inv.proof_path];
        if (cached && cached.expiresAt > Date.now() + 60000) return cached.url;

        try {
            const { data, error } = await sb.storage.from(PROOF_BUCKET).createSignedUrl(inv.proof_path, 3600);
            if (error || !data?.signedUrl) {
                console.warn('Gagal membuat link bukti bayar:', error?.message || 'tidak ada URL');
                return '';
            }

            state.proofSigned[inv.proof_path] = { url: data.signedUrl, expiresAt: Date.now() + 3600 * 1000 };
            return data.signedUrl;
        } catch (err) {
            console.warn('Gagal membuat link bukti bayar:', err?.message || err);
            return '';
        }
    }

    // Bukti lama (sebelum bucket privat) masih berupa URL publik.
    return safeHttpUrl(inv.proof_url);
}

async function openInvoiceProof(path, url, title) {
    let src = path ? await getProofDisplayUrl({ proof_path: path }) : '';
    if (!src) src = safeHttpUrl(url);
    if (!src) {
        showToast('Bukti bayar tidak bisa dibuka saat ini.', 'error');
        return;
    }
    openImageLightbox(src, title || 'Bukti Bayar');
}

async function renderCustomerInvoiceResult() {
    const inv = state.activeCustomerInvoice;
    if (!inv) return;

    const proofSrc = await getProofDisplayUrl(inv);
    const hasProof = Boolean(inv.proof_path || inv.proof_url);

    const calc = calculateInvoicePenalty(inv);
    const isVerified = inv.status === 'Lunas';

    document.getElementById('customer-invoice-result').classList.remove('hidden');
    document.getElementById('inv-res-code').textContent = inv.invoice_code;
    renderInvoiceQr(inv);
    document.getElementById('inv-res-customer').textContent = inv.customer_name || '-';
    document.getElementById('inv-res-batch').textContent = inv.batch_info || 'Pesanan PICIQUW';
    document.getElementById('inv-res-created').textContent = formatDisplayDateTime(calc.startDate);
    document.getElementById('inv-res-deadline').textContent = formatDisplayDateTime(calc.deadlineDate);
    document.getElementById('inv-res-items').textContent = inv.items_desc || '-';

    const noteBox = document.getElementById('inv-res-note-box');
    if (inv.admin_note) {
        noteBox.classList.remove('hidden');
        document.getElementById('inv-res-note').textContent = inv.admin_note;
    } else {
        noteBox.classList.add('hidden');
    }

    const graceBox = document.getElementById('inv-grace-info-box');
    const penaltyBox = document.getElementById('inv-penalty-box');

    if (calc.isOverdue) {
        graceBox.classList.add('hidden');
        penaltyBox.classList.remove('hidden');
        document.getElementById('inv-penalty-days-badge').textContent = `Terlambat ${calc.lateDays} Hari`;
        document.getElementById('inv-base-amount-text').textContent = formatRupiah(calc.baseAmount);
        document.getElementById('inv-penalty-calc-label').textContent = `${calc.lateDays} hari × ${formatRupiah(LATE_FEE_PER_DAY)}`;
        document.getElementById('inv-penalty-amount-text').textContent = `+ ${formatRupiah(calc.penalty)}`;

        const statusNoteEl = document.getElementById('inv-penalty-status-note');
        if (isVerified && calc.lunasDate) {
            statusNoteEl.innerHTML = `Perhitungan denda dihentikan pada <strong>${formatDisplayDateTime(calc.lunasDate)}</strong> saat pembayaran dikonfirmasi <strong>Lunas</strong> oleh admin.`;
        } else {
            statusNoteEl.innerHTML = `Denda <strong>Rp 2.000/hari</strong> terus dikalkulasikan secara otomatis sampai pembayaran dikonfirmasi <strong>Lunas</strong> oleh admin.`;
        }
    } else {
        penaltyBox.classList.add('hidden');
        if (!isVerified) {
            graceBox.classList.remove('hidden');
            document.getElementById('inv-grace-deadline-inline').textContent = formatDisplayDateTime(calc.deadlineDate);
            updateCustomerCountdownDOM(calc.deadlineMs);
        } else {
            graceBox.classList.add('hidden');
        }
    }

    const formattedTotalRp = formatRupiah(calc.totalAmount);
    document.getElementById('inv-res-amount').textContent = formattedTotalRp;

    const subAmountEl = document.getElementById('inv-res-amount-sub');
    if (calc.isOverdue) {
        subAmountEl.classList.remove('hidden');
        subAmountEl.textContent = calc.uniqueCode > 0
            ? `Tagihan awal ${formatRupiah(calc.baseAmount)} + kode unik ${formatRupiah(calc.uniqueCode)} + denda ${calc.lateDays} hari (${formatRupiah(calc.penalty)})`
            : `Tagihan awal ${formatRupiah(calc.baseAmount)} + denda ${calc.lateDays} hari (${formatRupiah(calc.penalty)})`;
    } else {
        subAmountEl.classList.add('hidden');
    }

    document.getElementById('copy-amount-btn').onclick = () => copyText(String(calc.totalAmount), `Total nominal ${formattedTotalRp} disalin!`);
    document.getElementById('inv-res-status-badge').innerHTML = getInvoiceStatusBadgeHtml(inv.status);

    // Kartu "Pembayaran": hanya opsi Bayar Lunas (tanpa DP).
    document.getElementById('inv-option-lunas-amount').textContent = formattedTotalRp;
    document.getElementById('inv-summary-subtotal').textContent = formatRupiah(calc.baseAmount);
    document.getElementById('inv-summary-unique').textContent = `+ ${formatRupiah(calc.uniqueCode)}`;
    document.getElementById('inv-summary-unique-row').classList.toggle('hidden', !(calc.uniqueCode > 0));
    document.getElementById('inv-unique-hint').classList.toggle('hidden', !(calc.uniqueCode > 0));
    document.getElementById('inv-summary-penalty').textContent = `+ ${formatRupiah(calc.penalty)}`;
    document.getElementById('inv-summary-penalty-row').classList.toggle('hidden', !(calc.penalty > 0));
    document.getElementById('inv-lunas-option').classList.toggle('hidden', isVerified);
    document.getElementById('inv-paid-note').classList.toggle('hidden', !isVerified);

    const qrisImg = document.getElementById('qris-image-el');
    const qrisPlaceholder = document.getElementById('qris-placeholder');
    const qrisActions = document.getElementById('qris-actions');

    // QRIS hanya untuk tagihan <= Rp 200.000; di atas itu cuma transfer bank yang muncul.
    const qrisAllowed = Number(calc.totalAmount || 0) <= QRIS_MAX_AMOUNT;
    document.getElementById('qris-method-card').classList.toggle('hidden', !qrisAllowed);
    document.getElementById('qris-limit-note').classList.toggle('hidden', qrisAllowed);
    document.getElementById('payment-methods-grid').className = qrisAllowed
        ? 'grid grid-cols-1 md:grid-cols-2 gap-5 sm:gap-6 items-stretch'
        : 'grid grid-cols-1 gap-5 sm:gap-6 items-stretch';
    document.getElementById('payment-methods-desc').textContent = qrisAllowed
        ? 'Silakan lakukan pembayaran sesuai nominal total tagihan (termasuk denda jika melewati 3 hari) melalui QRIS atau rekening di bawah ini.'
        : 'Silakan lakukan pembayaran sesuai nominal total tagihan (termasuk denda jika melewati 3 hari) melalui transfer bank / e-wallet di bawah ini.';

    if (state.paymentSettings.qris_url && qrisAllowed) {
        qrisImg.src = safeHttpUrl(state.paymentSettings.qris_url);
        qrisImg.classList.remove('hidden');
        qrisPlaceholder.classList.add('hidden');
        qrisActions.classList.remove('hidden');
        document.getElementById('qris-download-link').href = safeHttpUrl(state.paymentSettings.qris_url);
    } else {
        qrisImg.classList.add('hidden');
        qrisPlaceholder.classList.remove('hidden');
        qrisActions.classList.add('hidden');
    }

    const methodsList = document.getElementById('other-payments-list');
    const methods = state.paymentSettings.payment_methods || [];
    if (methods.length === 0) {
        const hasQris = Boolean(state.paymentSettings.qris_url) && qrisAllowed;
        methodsList.innerHTML = hasQris
            ? '<div class="flex-1 flex items-center justify-center text-xs text-slate-400 italic text-center p-4">Gunakan pembayaran QRIS di samping.</div>'
            : '<div class="flex-1 flex items-center justify-center text-xs text-rose-500 font-bold text-center p-4">Info rekening/QRIS belum tersedia. Jangan transfer dulu — hubungi admin PICIQUW lewat LINE untuk memastikan nomor tujuan.</div>';
    } else {
        methodsList.innerHTML = methods.map(m => `
            <div class="flex-1 p-3.5 sm:p-4 rounded-2xl bg-white border border-tosca-200/80 shadow-xs flex items-center justify-between gap-2.5 sm:gap-3">
                <div class="min-w-0">
                    <span class="text-xs font-extrabold text-lilac-700 uppercase block">${escapeHtml(m.label)}</span>
                    <span class="font-display font-black text-sm sm:text-base text-slate-800 tracking-normal sm:tracking-wide block break-all">${escapeHtml(m.number)}</span>
                    <span class="text-[11px] text-slate-500 font-semibold block truncate">a.n. ${escapeHtml(m.holder)}</span>
                </div>
                <button type="button" data-copy="${escapeHtml(m.number)}" data-copy-msg="${escapeHtml('Nomor ' + m.label + ' disalin!')}" class="px-3 sm:px-3.5 py-2 rounded-xl bg-tosca-50 hover:bg-tosca-100 border border-tosca-200 text-tosca-700 text-xs font-extrabold transition flex items-center gap-1.5 shrink-0">
                    <i data-lucide="copy" class="w-3.5 h-3.5"></i> Salin
                </button>
            </div>
        `).join('');
    }

    const rawPaymentNote = (state.paymentSettings.payment_note || '').trim() || 'Pastikan nominal transfer sesuai dengan total tagihan agar proses verifikasi lebih cepat ✨';
    const normalizedNoteText = rawPaymentNote.replace(/\s+(notes?\s*:)/gi, '\n$1');
    document.getElementById('payment-instruction-note').innerHTML = escapeHtml(normalizedNoteText)
        .split(/\r?\n/)
        .filter(line => line.trim() !== '')
        .map(line => {
            if (/^\s*notes?\s*:/i.test(line)) {
                return `<div class="mt-2 p-3 sm:p-3.5 rounded-2xl bg-rose-100 border-2 border-rose-300 text-rose-700 font-black text-sm sm:text-lg tracking-wide">${line}</div>`;
            }
            return `<div>${line}</div>`;
        })
        .join('');

    document.getElementById('proof-verified-box').classList.toggle('hidden', !isVerified);
    document.getElementById('upload-proof-form').classList.toggle('hidden', isVerified);
    document.getElementById('payment-methods-section').classList.toggle('hidden', isVerified);

    const isStockpile = inv.delivery_option === 'ditimbun';
    document.getElementById('proof-verified-msg').textContent = isStockpile
        ? 'Terima kasih sudah melakukan pembayaran. Sesuai pilihanmu, barang akan ditimbun (disimpan) dulu oleh admin ✨'
        : 'Terima kasih sudah melakukan pembayaran. Jangan lupa lanjutkan checkout packing Shopee di atas ya ✨';

    const shopeeBox = document.getElementById('shopee-packing-box');
    const shopeeReady = document.getElementById('shopee-link-ready');
    const shopeePending = document.getElementById('shopee-link-pending');

    // Ditimbun -> tidak ada link Shopee, tampilkan kotak info ditimbun.
    // CO Shopee (atau tagihan lama tanpa pilihan) -> kotak link Shopee.
    document.getElementById('stockpile-box').classList.toggle('hidden', !(isVerified && isStockpile));

    // Link Shopee tampil begitu customer mengirim bukti pembayaran (status "Menunggu
    // Verifikasi"), tanpa menunggu admin menandai Lunas. Untuk "Bukti Ditolak" link
    // tetap disembunyikan karena pembayarannya belum dianggap sah.
    const isPaymentSubmitted = isVerified || inv.status === 'Menunggu Verifikasi';

    if (isPaymentSubmitted && !isStockpile) {
        shopeeBox.classList.remove('hidden');
        const normalizedShopeeUrl = normalizeUrl(inv.shopee_link);
        if (normalizedShopeeUrl) {
            shopeeReady.classList.remove('hidden');
            shopeePending.classList.add('hidden');
            document.getElementById('shopee-link-display').textContent = normalizedShopeeUrl;
            document.getElementById('customer-shopee-btn').href = normalizedShopeeUrl;
            document.getElementById('copy-shopee-link-btn').onclick = () => copyText(normalizedShopeeUrl, 'Link checkout Shopee disalin!');
        } else {
            shopeeReady.classList.add('hidden');
            shopeePending.classList.remove('hidden');
        }
    } else {
        shopeeBox.classList.add('hidden');
    }

    if (isVerified && proofSrc) {
        const viewBtn = document.getElementById('view-verified-proof-btn');
        viewBtn.classList.remove('hidden');
        viewBtn.onclick = () => openImageLightbox(proofSrc, `Bukti Lunas — ${inv.invoice_code}`);
    } else if (isVerified) {
        document.getElementById('view-verified-proof-btn').classList.add('hidden');
    }

    const existingBox = document.getElementById('existing-proof-box');
    if (!isVerified && hasProof) {
        existingBox.classList.remove('hidden');
        if (proofSrc) document.getElementById('existing-proof-thumb').src = proofSrc;
        document.getElementById('existing-proof-time').textContent = `Diunggah pada: ${formatTimestampOrRaw(inv.paid_at_server || inv.paid_at, 'Baru saja')}`;
        document.getElementById('existing-proof-note').textContent = inv.proof_note ? `"${inv.proof_note}"` : '';
        document.getElementById('proof-file-label').textContent = 'Ganti gambar bukti pembayaran (jika perlu)';
    } else {
        existingBox.classList.add('hidden');
        document.getElementById('proof-file-label').textContent = 'Klik untuk pilih gambar bukti pembayaran';
    }

    // Reset isian form hanya saat kode tagihan berganti atau setelah bukti terkirim, supaya
    // file & catatan yang sedang diisi customer tidak hilang saat data di-refresh otomatis.
    if (state.formInvoiceKey !== inv.invoice_code) {
        state.formInvoiceKey = inv.invoice_code;
        state.selectedProofFile = null;
        document.getElementById('proof-file-input').value = '';
        document.getElementById('proof-preview-container').classList.add('hidden');
        document.getElementById('proof-sender-note').value = inv.proof_note || '';
        setDeliveryOptionRadio(inv.delivery_option || '');
    } else if (state.selectedProofFile) {
        document.getElementById('proof-file-label').textContent = `File dipilih: ${state.selectedProofFile.name}`;
    }

    renderInvoiceTimeline(inv);
    renderInvoiceExtras(inv);
    lucide.createIcons();
}

function getInvoiceStatusBadgeHtml(status) {
    if (status === 'Lunas') {
        return `<span class="inline-flex items-center gap-1.5 px-3.5 sm:px-4 py-1.5 rounded-full text-xs font-extrabold bg-tosca-100 text-tosca-700 border border-tosca-200"><span class="w-2 h-2 rounded-full bg-tosca-500"></span>✅ Lunas</span>`;
    }
    if (status === 'Menunggu Verifikasi') {
        return `<span class="inline-flex items-center gap-1.5 px-3.5 sm:px-4 py-1.5 rounded-full text-xs font-extrabold bg-lilac-100 text-lilac-700 border border-lilac-200"><span class="w-2 h-2 rounded-full bg-lilac-500 animate-pulse"></span>⏳ Menunggu Verifikasi</span>`;
    }
    if (status === 'Bukti Ditolak') {
        return `<span class="inline-flex items-center gap-1.5 px-3.5 sm:px-4 py-1.5 rounded-full text-xs font-extrabold bg-rose-100 text-rose-700 border border-rose-200"><span class="w-2 h-2 rounded-full bg-rose-500"></span>⚠️ Bukti Ditolak — Unggah Ulang</span>`;
    }
    return `<span class="inline-flex items-center gap-1.5 px-3.5 sm:px-4 py-1.5 rounded-full text-xs font-extrabold bg-amber-100 text-amber-800 border border-amber-200"><span class="w-2 h-2 rounded-full bg-amber-500"></span>💳 Belum Bayar</span>`;
}

function previewProofFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    state.selectedProofFile = file;

    const reader = new FileReader();
    reader.onload = (ev) => {
        document.getElementById('proof-preview-img').src = ev.target.result;
        document.getElementById('proof-preview-container').classList.remove('hidden');
        document.getElementById('proof-file-label').textContent = `File dipilih: ${file.name}`;
    };
    reader.readAsDataURL(file);
}

// Ambil path objek di dalam bucket dari URL publik Supabase Storage,
// mis. "https://xxx.supabase.co/storage/v1/object/public/piciquw-uploads/proofs/a.jpg"
// -> "proofs/a.jpg". Dipakai untuk menghapus file bukti lama.
function getStoragePathFromPublicUrl(url) {
    const safe = safeHttpUrl(url);
    if (!safe) return null;
    const marker = `/object/public/${STORAGE_BUCKET}/`;
    const index = safe.indexOf(marker);
    if (index === -1) return null;
    const path = safe.slice(index + marker.length).split('?')[0];
    return path ? decodeURIComponent(path) : null;
}

// Menghapus file di bucket berdasarkan URL publiknya. Dipakai saat foto produk
// diganti atau produknya dihapus, supaya file lama tidak menumpuk selamanya.
async function deleteStorageUrls(urls) {
    if (!sb) return;

    const paths = [...new Set((urls || []).map(getStoragePathFromPublicUrl).filter(Boolean))];
    if (paths.length === 0) return;

    const { error } = await sb.storage.from(STORAGE_BUCKET).remove(paths);
    if (error) console.warn('Gagal menghapus file storage lama:', error.message);
}

async function compressImageToBlob(file, maxWidth = 1000, quality = 0.8) {
    // Semua jalur gagal harus me-reject. Kalau tidak, tombol "Mengunggah Bukti..."
    // menggantung selamanya karena handleUploadPaymentProof menunggu promise ini.
    return new Promise((resolve, reject) => {
        const fail = (message) => reject(new Error(message));

        const reader = new FileReader();
        reader.onerror = () => fail('Gagal membaca file. Coba pilih gambar lain (JPG atau PNG).');
        reader.onabort = () => fail('Pembacaan file dibatalkan. Coba unggah ulang.');
        reader.onload = (event) => {
            const img = new Image();
            img.onerror = () => fail('Gambar tidak bisa dibuka. Format HEIC/HEIF atau file rusak tidak didukung — ubah ke JPG atau screenshot ulang bukti bayarmu.');
            img.onload = () => {
                try {
                    const canvas = document.createElement('canvas');
                    let width = img.width;
                    let height = img.height;
                    if (!width || !height) {
                        fail('Ukuran gambar tidak terbaca. Coba pilih gambar lain.');
                        return;
                    }
                    if (width > maxWidth) {
                        height = Math.round((height * maxWidth) / width);
                        width = maxWidth;
                    }
                    canvas.width = width;
                    canvas.height = height;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, width, height);
                    canvas.toBlob((blob) => {
                        if (blob) resolve(blob);
                        else fail('Gambar gagal dikompres. Coba screenshot ulang atau ubah ke JPG.');
                    }, 'image/jpeg', quality);
                } catch (err) {
                    console.error('Kompresi gambar error:', err);
                    fail('Gambar gagal diproses. Coba pilih gambar lain.');
                }
            };
            img.src = event.target.result;
        };
        reader.readAsDataURL(file);
    });
}

async function handleUploadPaymentProof(e) {
    e.preventDefault();
    const inv = state.activeCustomerInvoice;
    if (!inv || !sb) return;

    const deliveryOption = document.querySelector('input[name="delivery-option"]:checked')?.value;
    if (!deliveryOption) {
        document.getElementById('delivery-option-error').classList.remove('hidden');
        document.querySelector('input[name="delivery-option"]')?.closest('fieldset')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        showToast('Pilih dulu opsi barang: CO Shopee atau Ditimbun.', 'error');
        return;
    }

    if (!state.selectedProofFile) {
        showToast('Silakan pilih gambar bukti pembayaran terlebih dahulu.', 'error');
        return;
    }

    const btn = document.getElementById('submit-proof-btn');
    btn.disabled = true;
    btn.innerHTML = '<span>Mengunggah Bukti...</span>';

    try {
        const { error: optionErr } = await sb.rpc('set_customer_delivery_option', {
            p_code: inv.invoice_code,
            p_option: deliveryOption
        });
        if (optionErr) throw optionErr;

        const compressedBlob = await compressImageToBlob(state.selectedProofFile);

        // Sidik jari file (SHA-256) supaya admin bisa melihat kalau gambar bukti yang sama
        // dipakai di dua tagihan berbeda. Kegagalan hitung hash tidak menggagalkan unggahan.
        let proofHash = '';
        try {
            const digest = await crypto.subtle.digest('SHA-256', await compressedBlob.arrayBuffer());
            proofHash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
        } catch (hashErr) {
            console.warn('Gagal menghitung sidik jari bukti:', hashErr?.message || hashErr);
        }
        // Akhiran acak membuat URL bukti bayar tidak bisa ditebak dari kode tagihan + waktu
        const randomSuffix = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('');
        const filePath = `proofs/${inv.invoice_code}-${Date.now()}-${randomSuffix}.jpg`;
        // Bukti sebelumnya (kalau ada) dihapus SETELAH bukti baru tersimpan, supaya
        // evidence tidak hilang kalau unggahan baru ternyata gagal.
        const isLegacyProof = !inv.proof_path && Boolean(inv.proof_url);
        const previousProofPath = inv.proof_path || getStoragePathFromPublicUrl(inv.proof_url);

        const { error: uploadErr } = await sb.storage
            .from(PROOF_BUCKET)
            .upload(filePath, compressedBlob, { contentType: 'image/jpeg', upsert: false });

        if (uploadErr) throw uploadErr;

        const senderNote = document.getElementById('proof-sender-note').value.trim();

        // Yang dikirim ke server adalah path relatif di bucket privat, bukan URL publik.
        const { error: rpcErr } = await sb.rpc('submit_customer_payment_proof', {
            p_code: inv.invoice_code,
            p_proof_url: filePath,
            p_proof_note: senderNote,
            // Waktu bayar sekarang diisi jam server (kolom paid_at_server);
            // parameter ini dipertahankan hanya agar tanda tangan fungsi tidak berubah.
            p_paid_at: null,
            // Sidik jari dikirim bersama buktinya, jadi tidak bisa diubah orang lain
            // yang hanya tahu kode tagihan.
            p_hash: proofHash || null
        });

        if (rpcErr) throw rpcErr;

        // Hapus file bukti lama: best effort, kegagalan tidak boleh menggagalkan proses.
        if (previousProofPath && previousProofPath !== filePath) {
            const oldBucket = isLegacyProof ? STORAGE_BUCKET : PROOF_BUCKET;
            const { error: removeErr } = await sb.storage.from(oldBucket).remove([previousProofPath]);
            if (removeErr) console.warn('Bukti lama gagal dihapus:', removeErr.message);
        }

        showToast('Bukti pembayaran berhasil dikirim! Menunggu konfirmasi admin.');
        state.formInvoiceKey = null;
        await lookupInvoiceByCode(inv.invoice_code);
        if (state.user) await fetchAllData();
    } catch (err) {
        console.error('Upload proof error:', err);
        showToast(err?.message || 'Gagal mengunggah bukti pembayaran.', 'error');
    } finally {
        btn.disabled = false;
        btn.innerHTML = '<i data-lucide="send" class="w-4 h-4"></i><span>Kirim Bukti Pembayaran</span>';
        lucide.createIcons();
    }
}

// ==================== ADMIN INVOICE, EXPORT & PAYMENT SETTINGS ====================
function setAdminInvoiceFilter(filter) {
    state.adminInvoiceFilter = filter;
    document.querySelectorAll('.inv-filter-pill').forEach(btn => {
        btn.className = btn.dataset.invFilter === filter
            ? 'inv-filter-pill px-3 sm:px-3.5 py-1.5 rounded-xl text-[11px] sm:text-xs font-extrabold bg-lilac-500 text-white'
            : 'inv-filter-pill px-3 sm:px-3.5 py-1.5 rounded-xl text-[11px] sm:text-xs font-bold bg-slate-100 text-slate-600';
    });
    renderAdminInvoices();
}

function getFilteredAdminInvoices() {
    const query = (document.getElementById('admin-invoice-search')?.value || '').toLowerCase().trim();
    return state.invoices.filter(inv => {
        const matchStatus = state.adminInvoiceFilter === 'ALL'
            || (state.adminInvoiceFilter === 'BELUM_BUKTI'
                ? (!(inv.proof_path || inv.proof_url) && inv.status !== 'Lunas')
                : inv.status === state.adminInvoiceFilter);
        const matchSearch = !query ||
            inv.invoice_code.toLowerCase().includes(query) ||
            (inv.customer_name && inv.customer_name.toLowerCase().includes(query)) ||
            (inv.batch_info && inv.batch_info.toLowerCase().includes(query)) ||
            (inv.items_desc && inv.items_desc.toLowerCase().includes(query));
        return matchStatus && matchSearch;
    });
}

function renderAdminInvoices() {
    if (!state.user) return;
    const container = document.getElementById('admin-invoice-list');
    const filtered = getFilteredAdminInvoices();

    if (filtered.length === 0) {
        container.innerHTML = '<div class="col-span-full text-center py-8 text-xs text-slate-400 font-semibold">Belum ada data tagihan pada filter ini.</div>';
        return;
    }

    const visible = filtered.slice(0, state.adminInvoiceLimit);

    // Deteksi bukti bayar ganda: satu gambar dipakai untuk lebih dari satu tagihan.
    const hashCounts = new Map();
    state.invoices.forEach(row => {
        const hash = (row.proof_hash || '').trim();
        if (hash) hashCounts.set(hash, (hashCounts.get(hash) || 0) + 1);
    });

    container.innerHTML = visible.map(inv => {
        const shareUrl = `${window.location.origin}${window.location.pathname}?kode=${encodeURIComponent(inv.invoice_code)}`;
        const hasShopee = Boolean(inv.shopee_link && inv.shopee_link.trim());
        const isStockpile = inv.delivery_option === 'ditimbun';
        const needsLink = inv.delivery_option === 'co_shopee';
        const calc = calculateInvoicePenalty(inv);
        const isLunas = inv.status === 'Lunas';
        const p = (!isLunas && !calc.isOverdue) ? getRemainingParts(calc.deadlineMs) : null;

        return `
            <div class="p-4 sm:p-5 rounded-2xl bg-slate-50/90 border border-slate-200 flex flex-col justify-between gap-4">
                <div class="space-y-2.5">
                    <div class="flex flex-wrap items-start justify-between gap-2">
                        <div class="min-w-0">
                            <div class="flex items-center gap-2">
                                <span class="font-display font-black text-base text-lilac-700 tracking-wider">${escapeHtml(inv.invoice_code)}</span>
                                <button data-copy="${escapeHtml(inv.invoice_code)}" data-copy-msg="${escapeHtml('Kode ' + inv.invoice_code + ' disalin!')}" class="text-slate-400 hover:text-lilac-600" title="Salin Kode">
                                    <i data-lucide="copy" class="w-3.5 h-3.5"></i>
                                </button>
                                <button data-copy="${escapeHtml(shareUrl)}" data-copy-msg="Link langsung tagihan disalin!" class="text-slate-400 hover:text-tosca-600" title="Salin Link Langsung">
                                    <i data-lucide="link" class="w-3.5 h-3.5"></i>
                                </button>
                            </div>
                            <div class="text-sm font-extrabold text-slate-800 mt-0.5">${escapeHtml(inv.customer_name)}</div>
                            <div class="text-[11px] text-slate-400 font-semibold">${escapeHtml(inv.batch_info || 'Pesanan PICIQUW')} &bull; Input: ${formatDisplayDateTime(calc.startDate)}</div>
                            ${getCustomerEmailForUserId(inv.user_id) ? `<div class="text-[11px] font-bold text-lilac-600 flex items-center gap-1 mt-0.5"><i data-lucide="user-check" class="w-3 h-3"></i> Akun: ${escapeHtml(getCustomerEmailForUserId(inv.user_id))}</div>` : ''}
                            <div class="mt-1.5">${getDeliveryBadgeHtml(inv.delivery_option)}</div>
                        </div>
                        ${getInvoiceStatusBadgeHtml(inv.status)}
                        ${((inv.proof_hash || '').trim() && (hashCounts.get(inv.proof_hash) || 0) > 1)
                            ? '<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-rose-100 text-rose-700 border border-rose-200 text-[10px] font-extrabold" title="Gambar bukti ini juga dipakai di tagihan lain">⚠️ Bukti ganda</span>'
                            : ''}
                    </div>

                    <p class="text-xs text-slate-600 bg-white p-2.5 rounded-xl border border-slate-100 whitespace-pre-line">${escapeHtml(inv.items_desc)}</p>

                    <div class="p-3 rounded-xl bg-white border border-slate-200/80 space-y-1">
                        <div class="flex items-center justify-between gap-2">
                            <div class="min-w-0">
                                <span class="font-display font-black text-base text-tosca-700 block">${formatRupiah(calc.totalAmount)}</span>
                                ${calc.isOverdue ? `
                                    <span class="text-[11px] font-bold text-rose-600 block">
                                        Awal ${formatRupiah(calc.baseAmount)} + Denda ${calc.lateDays} hr (${formatRupiah(calc.penalty)})
                                    </span>
                                ` : (!isLunas && p ? `
                                    <span data-admin-cd-deadline="${calc.deadlineMs}" class="text-[11px] font-bold text-tosca-600 block">
                                        ⏳ Sisa ${p.days}h ${String(p.hours).padStart(2, '0')}j ${String(p.minutes).padStart(2, '0')}m ${String(p.seconds).padStart(2, '0')}d
                                    </span>
                                ` : `
                                    <span class="text-[11px] text-slate-400 block">Lunas tanpa denda</span>
                                `)}
                            </div>
                            ${(inv.proof_path || inv.proof_url) ? `
                                <button type="button" data-proof-path="${escapeHtml(inv.proof_path || '')}" data-proof-url="${escapeHtml(inv.proof_url || '')}" data-proof-title="${escapeHtml('Bukti Bayar — ' + inv.invoice_code)}" class="px-3 py-1.5 rounded-xl bg-lilac-100 hover:bg-lilac-200 text-lilac-700 text-xs font-extrabold flex items-center gap-1.5 shrink-0">
                                    <i data-lucide="image" class="w-3.5 h-3.5"></i> Bukti Bayar
                                </button>
                            ` : '<span class="text-[11px] text-slate-400 italic shrink-0">Belum ada bukti</span>'}
                        </div>
                    </div>

                    <div>
                        ${isStockpile ? `
                            <span class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-lilac-50 border border-lilac-200 text-[11px] font-bold text-lilac-700">
                                📦 Ditimbun — tidak perlu link Shopee
                            </span>
                        ` : hasShopee ? `
                            <div class="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-orange-50 border border-orange-200 text-[11px] text-orange-800">
                                <span class="font-bold truncate flex items-center gap-1.5 min-w-0">
                                    <i data-lucide="shopping-bag" class="w-3.5 h-3.5 text-orange-500 shrink-0"></i>
                                    <span class="truncate">Link Shopee: ${escapeHtml(inv.shopee_link)}</span>
                                </span>
                                <button type="button" onclick="copyInvoiceShopeeLink('${inv.id}')" class="text-orange-600 hover:text-orange-800 font-extrabold shrink-0">Salin</button>
                            </div>
                        ` : `
                            <span class="inline-flex items-center gap-1 text-[11px] text-slate-400">
                                <i data-lucide="shopping-bag" class="w-3 h-3"></i> ${needsLink ? '<strong class="text-orange-600">Customer pilih CO Shopee — link belum diisi</strong>' : 'Link Shopee packing belum diisi'}
                            </span>
                        `}
                    </div>

                    ${isLunas ? `<div class="flex items-center gap-2 text-[11px] font-bold text-slate-500">
                        <i data-lucide="package" class="w-3.5 h-3.5 text-tosca-600"></i> Pengiriman:
                        <select onchange="updateInvoiceShipping('${inv.id}', this.value)" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[11px] font-bold">
                            ${['', 'Dikemas', 'Dikirim', 'Selesai'].map(s => `<option value="${s}" ${(inv.shipping_status || '') === s ? 'selected' : ''}>${s || 'Belum diproses'}</option>`).join('')}
                        </select>
                        <label class="ml-auto px-2 py-1 rounded-lg bg-orange-50 border border-orange-200 text-orange-700 text-[10px] font-extrabold cursor-pointer shrink-0">
                            ${inv.packing_photo_url ? 'Ganti foto paket' : 'Upload foto paket'}
                            <input type="file" accept="image/*" class="hidden" onchange="uploadPackingPhoto('${inv.id}', this)">
                        </label>
                        ${inv.packing_photo_url ? `<button type="button" onclick="openImageLightbox('${escapeHtml(inv.packing_photo_url)}', 'Foto paket ${escapeHtml(inv.invoice_code)}')" class="p-1.5 rounded-lg bg-tosca-50 text-tosca-700 shrink-0" title="Lihat foto paket"><i data-lucide="image" class="w-3.5 h-3.5"></i></button>` : ''}
                    </div>` : ''}
                    ${inv.proof_note ? `<div class="text-[11px] text-slate-500 italic">Catatan pengirim: "${escapeHtml(inv.proof_note)}"</div>` : ''}
                    ${(inv.paid_at_server || inv.paid_at) ? `<div class="text-[11px] text-tosca-600 font-bold flex items-center gap-1">
                        <i data-lucide="clock" class="w-3 h-3"></i>
                        Dibayar: ${escapeHtml(inv.paid_at_server ? formatTimestampOrRaw(inv.paid_at_server) : inv.paid_at)}
                    </div>` : ''}
                </div>

                <div class="pt-3 border-t border-slate-200/70 flex flex-wrap items-center justify-between gap-2">
                    <div class="flex items-center gap-1.5">
                        ${inv.status !== 'Lunas' ? `
                            <button onclick="openConfirmLunasModal('${inv.id}')" class="px-3 py-1.5 rounded-xl bg-tosca-500 hover:bg-tosca-600 text-white text-xs font-extrabold transition">
                                ✅ Set Lunas
                            </button>
                        ` : ''}
                        <button onclick="openNotifyModal('${escapeHtml(inv.invoice_code)}')" class="px-3 py-1.5 rounded-xl bg-white border border-orange-200 hover:bg-orange-50 text-orange-700 text-xs font-extrabold transition">
                            Kabari
                        </button>
                        ${inv.status !== 'Lunas' ? `
                            <button onclick="remindInvoiceViaLine('${escapeHtml(inv.invoice_code)}')" class="px-3 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 text-emerald-700 text-xs font-extrabold transition" title="Buka LINE dengan pesan pengingat siap kirim">
                                Ingatkan LINE
                            </button>
                        ` : ''}
                        <button onclick="printInvoice('${escapeHtml(inv.invoice_code)}')" class="px-3 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-extrabold transition" title="Cetak nota / label paket">
                            Cetak
                        </button>
                        ${inv.status === 'Menunggu Verifikasi' ? `
                            <button onclick="quickUpdateInvoiceStatus('${inv.id}', 'Bukti Ditolak')" class="px-3 py-1.5 rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-700 text-xs font-bold transition">
                                Tolak
                            </button>
                        ` : ''}
                    </div>
                    <div class="flex items-center gap-1.5">
                        <button onclick="openEditInvoiceModal('${inv.id}')" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-bold">
                            Edit
                        </button>
                        <button data-delete-type="invoice" data-delete-id="${escapeHtml(inv.id)}" data-delete-label="${escapeHtml(inv.invoice_code)}" class="p-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-500">
                            <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
                        </button>
                    </div>
                </div>
            </div>
        `;
    }).join('') + renderLoadMoreHtml('admin-invoices', filtered.length, visible.length);

    lucide.createIcons();
}

function renderLoadMoreHtml(kind, total, shown) {
    if (total <= shown) return '';
    return `<div class="col-span-full text-center pt-1">
        <button type="button" data-load-more="${kind}" class="px-4 py-2.5 rounded-2xl bg-white border-2 border-slate-200 hover:bg-slate-50 text-slate-600 text-xs font-extrabold transition">
            Tampilkan ${Math.min(20, total - shown)} lainnya (${shown}/${total})
        </button>
    </div>`;
}

async function updateInvoiceShipping(id, value) {
    if (!state.user || !sb) return;
    const { error } = await sb.from('invoices').update({ shipping_status: value || '' }).eq('id', id);
    if (error) {
        showToast('Gagal menyimpan status pengiriman.', 'error');
        return;
    }
    const inv = state.invoices.find(i => i.id === id);
    if (inv) inv.shipping_status = value || '';
    showToast(value ? `Status pengiriman: ${value}` : 'Status pengiriman dikosongkan');
}

async function loadOrderCronStatus() {
    const badge = document.getElementById('order-cron-badge');
    if (!badge) return;
    if (!state.user || !sb) {
        badge.classList.add('hidden');
        return;
    }
    try {
        const { data, error } = await sb.rpc('order_cron_status');
        if (error) {
            badge.classList.add('hidden');
            return;
        }
        const aktif = data === true;
        badge.className = `px-3 py-2 rounded-2xl text-[11px] font-extrabold border ${aktif
            ? 'bg-tosca-50 text-tosca-700 border-tosca-200'
            : 'bg-amber-50 text-amber-700 border-amber-300'}`;
        badge.textContent = aktif ? '⏱️ Pembatalan otomatis aktif' : '⚠️ Jadwal pembatalan otomatis tidak aktif';
        badge.title = aktif
            ? 'pg_cron menjalankan expire_unpaid_orders() setiap jam.'
            : 'Aktifkan ekstensi pg_cron lalu jalankan ulang supabase/setup.sql supaya pesanan kedaluwarsa otomatis.';
    } catch (err) {
        badge.classList.add('hidden');
    }
}

// ==================== VOUCHER (ADMIN) ====================
function openVoucherModal() {
    if (!state.user) return;

    document.getElementById('voucher-code-input').value = '';
    document.getElementById('voucher-kind-input').value = 'amount';
    document.getElementById('voucher-value-input').value = '';
    document.getElementById('voucher-min-input').value = '0';
    document.getElementById('voucher-max-input').value = '';

    openModal('voucher-modal');
}

async function handleSaveVoucher(e) {
    e.preventDefault();
    if (!state.user || !sb) return;

    const code = document.getElementById('voucher-code-input').value.trim().toUpperCase();
    if (!code) {
        showToast('Kode voucher wajib diisi.', 'error');
        return;
    }

    const saveBtn = document.getElementById('voucher-save-btn');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';

    try {
        const maxUsesRaw = document.getElementById('voucher-max-input').value;
        const payload = {
            code,
            kind: document.getElementById('voucher-kind-input').value,
            value: Math.max(0, Number(document.getElementById('voucher-value-input').value) || 0),
            min_total: Math.max(0, Number(document.getElementById('voucher-min-input').value) || 0),
            max_uses: maxUsesRaw === '' ? null : Math.max(1, Math.floor(Number(maxUsesRaw) || 1)),
            is_active: true
        };

        const { error } = await sb.from('vouchers').upsert(payload);
        if (error) throw error;

        closeModal('voucher-modal');
        await fetchAllData();
        showToast('Voucher disimpan!');
    } catch (err) {
        console.error('Simpan voucher error:', err);
        showToast(err?.message || 'Gagal menyimpan voucher.', 'error');
    } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Simpan';
    }
}

async function toggleVoucherActive(code) {
    if (!state.user || !sb) return;

    const voucher = (state.vouchers || []).find(v => v.code === code);
    if (!voucher) return;

    const { error } = await sb.from('vouchers').update({ is_active: !voucher.is_active }).eq('code', code);
    if (error) {
        showToast('Gagal mengubah status voucher.', 'error');
        return;
    }

    await fetchAllData();
    showToast(voucher.is_active ? 'Voucher dimatikan.' : 'Voucher diaktifkan.');
}

// ==================== ADMIN LAINNYA ====================
async function addAdminEmail() {
    if (!state.user || !sb) return;

    const input = document.getElementById('dash-admin-email');
    const email = (input?.value || '').trim().toLowerCase();

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        showToast('Format email tidak valid.', 'error');
        return;
    }

    const { error } = await sb.from('admins').insert([{ email }]);
    if (error) {
        showToast(error.message?.toLowerCase().includes('duplicate') ? 'Email itu sudah menjadi admin.' : 'Gagal menambah admin.', 'error');
        return;
    }

    if (input) input.value = '';
    await fetchAllData();
    showToast('Admin ditambahkan.');
}

async function removeAdminEmail(email) {
    if (!state.user || !sb) return;

    const primary = state.adminEmails[0] || '';
    if (primary && String(email).toLowerCase() === primary) {
        showToast('Admin utama tidak bisa dihapus.', 'error');
        return;
    }

    const { error } = await sb.from('admins').delete().eq('email', email);
    if (error) {
        showToast('Gagal menghapus admin.', 'error');
        return;
    }

    await fetchAllData();
    showToast('Admin dihapus.');
}

// ==================== EXPORT PRODUK ====================
function exportProductsToExcel() {
    if (!state.user) return;

    if (state.products.length === 0) {
        showToast('Belum ada produk untuk diexport.', 'error');
        return;
    }

    const rows = state.products.map(p => ({
        'Nama Produk': p.name || '',
        'Kategori': p.category || '',
        'Harga': Number(p.price) || 0,
        'Stok': Number(p.stock) || 0,
        'Terjual': Number(p.sold_count) || 0,
        'Status': p.is_active === false ? 'Nonaktif' : (p.is_sold_out ? 'Sold Out' : 'Tersedia'),
        'Stok Ditampilkan': p.show_stock === false ? 'Tidak' : 'Ya',
        'Dibuat': formatTimestampOrRaw(p.created_at)
    }));

    const fileName = `PICIQUW-Produk-${new Date().toISOString().slice(0, 10)}`;

    if (typeof window.XLSX === 'undefined') {
        const headers = Object.keys(rows[0]);
        const escapeCell = (value) => `"${String(value).replace(/"/g, '""')}"`;
        const csv = [headers.join(','), ...rows.map(row => headers.map(header => escapeCell(row[header])).join(','))].join('\n');
        const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${fileName}.csv`;
        link.click();
        URL.revokeObjectURL(link.href);
        showToast('Library Excel belum siap, diunduh sebagai CSV.');
        return;
    }

    const ws = XLSX.utils.json_to_sheet(rows);
    ws['!cols'] = [{ wch: 38 }, { wch: 16 }, { wch: 12 }, { wch: 8 }, { wch: 10 }, { wch: 12 }, { wch: 16 }, { wch: 22 }];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Produk');
    XLSX.writeFile(wb, `${fileName}.xlsx`);
    showToast('Daftar produk berhasil diexport.');
}

// ==================== EXPORT EXCEL (.XLSX) & CSV (.CSV) ====================
function openExportModal() {
    if (!state.user) return;
    if (state.invoices.length === 0) {
        showToast('Belum ada data tagihan untuk diexport.', 'error');
        return;
    }
    const allCount = state.invoices.length;
    const filteredCount = getFilteredAdminInvoices().length;

    document.getElementById('export-all-count-label').textContent = `${allCount} data tagihan`;
    document.getElementById('export-filtered-count-label').textContent = `${filteredCount} data tagihan`;

    const allRadio = document.querySelector('input[name="export-scope"][value="ALL"]');
    if (allRadio) allRadio.checked = true;

    updateExportModalSummary();
    openModal('export-report-modal');
}

function getExportTargetInvoices() {
    const scope = document.querySelector('input[name="export-scope"]:checked')?.value || 'ALL';
    return scope === 'FILTERED' ? getFilteredAdminInvoices() : state.invoices;
}

function updateExportModalSummary() {
    const target = getExportTargetInvoices();
    let sumBase = 0;
    let sumPenalty = 0;
    let sumTotal = 0;

    target.forEach(inv => {
        const calc = calculateInvoicePenalty(inv);
        sumBase += calc.baseAmount;
        sumPenalty += calc.penalty;
        sumTotal += calc.totalAmount;
    });

    document.getElementById('export-sum-count').textContent = `${target.length} tagihan`;
    document.getElementById('export-sum-base').textContent = formatRupiah(sumBase);
    document.getElementById('export-sum-penalty').textContent = formatRupiah(sumPenalty);
    document.getElementById('export-sum-total').textContent = formatRupiah(sumTotal);
}

function buildExportDataset(invoices) {
    let sumBase = 0;
    let sumPenalty = 0;
    let sumTotal = 0;
    let sumLateDays = 0;

    const rows = invoices.map((inv, index) => {
        const calc = calculateInvoicePenalty(inv);
        sumBase += calc.baseAmount;
        sumPenalty += calc.penalty;
        sumTotal += calc.totalAmount;
        sumLateDays += calc.lateDays;

        return {
            'No': index + 1,
            'Kode Tagihan': inv.invoice_code || '',
            'Nama Customer': inv.customer_name || '',
            'Batch / Kategori': inv.batch_info || 'Pesanan PICIQUW',
            'Rincian Pesanan': (inv.items_desc || '').replace(/\r?\n/g, ' | '),
            'Status Pembayaran': inv.status || 'Belum Bayar',
            'Opsi Barang': getDeliveryLabel(inv.delivery_option),
            'Waktu Input Tagihan': formatDisplayDateTime(calc.startDate),
            'Batas Bebas Denda (3 Hari)': formatDisplayDateTime(calc.deadlineDate),
            'Waktu Lunas': calc.lunasDate ? formatDisplayDateTime(calc.lunasDate) : '-',
            'Keterlambatan (Hari)': calc.lateDays,
            'Tagihan Awal (Rp)': calc.baseAmount,
            'Denda Keterlambatan (Rp)': calc.penalty,
            'Total Tagihan (Rp)': calc.totalAmount,
            'Link Checkout Shopee': inv.shopee_link || '-',
            'Catatan Pengirim': inv.proof_note || '-',
            'Catatan Admin': inv.admin_note || '-',
            'Link Bukti Bayar': inv.proof_url || '-'
        };
    });

    rows.push({
        'No': '',
        'Kode Tagihan': 'TOTAL KESELURUHAN',
        'Nama Customer': `${invoices.length} Tagihan`,
        'Batch / Kategori': '',
        'Rincian Pesanan': '',
        'Status Pembayaran': '',
        'Opsi Barang': '',
        'Waktu Input Tagihan': '',
        'Batas Bebas Denda (3 Hari)': '',
        'Waktu Lunas': '',
        'Keterlambatan (Hari)': sumLateDays,
        'Tagihan Awal (Rp)': sumBase,
        'Denda Keterlambatan (Rp)': sumPenalty,
        'Total Tagihan (Rp)': sumTotal,
        'Link Checkout Shopee': '',
        'Catatan Pengirim': '',
        'Catatan Admin': '',
        'Link Bukti Bayar': ''
    });

    return { rows, sumBase, sumPenalty, sumTotal };
}

function getExportFilename(ext) {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    return `Laporan-Tagihan-PICIQUW-${yyyy}-${mm}-${dd}.${ext}`;
}

function exportInvoicesToExcel() {
    const target = getExportTargetInvoices();
    if (target.length === 0) {
        showToast('Tidak ada data tagihan pada cakupan yang dipilih.', 'error');
        return;
    }

    if (typeof window.XLSX === 'undefined') {
        showToast('Library Excel belum siap, dialihkan ke download CSV...');
        exportInvoicesToCSV();
        return;
    }

    const { rows, sumBase, sumPenalty, sumTotal } = buildExportDataset(target);
    const wb = XLSX.utils.book_new();

    const wsDetail = XLSX.utils.json_to_sheet(rows);
    wsDetail['!cols'] = [
        { wch: 5 },
        { wch: 16 },
        { wch: 24 },
        { wch: 22 },
        { wch: 40 },
        { wch: 22 },
        { wch: 22 },
        { wch: 24 },
        { wch: 22 },
        { wch: 20 },
        { wch: 18 },
        { wch: 22 },
        { wch: 20 },
        { wch: 32 },
        { wch: 25 },
        { wch: 25 },
        { wch: 32 }
    ];
    wsDetail['!cols'].splice(6, 0, { wch: 16 }); // lebar kolom "Opsi Barang"
    XLSX.utils.book_append_sheet(wb, wsDetail, 'Laporan Tagihan & Denda');

    const statuses = ['Lunas', 'Menunggu Verifikasi', 'Belum Bayar', 'Bukti Ditolak'];
    const recapRows = statuses.map(st => {
        const items = target.filter(i => i.status === st);
        let base = 0, pen = 0, tot = 0;
        items.forEach(i => {
            const c = calculateInvoicePenalty(i);
            base += c.baseAmount;
            pen += c.penalty;
            tot += c.totalAmount;
        });
        return {
            'Status Pembayaran': st,
            'Jumlah Tagihan': items.length,
            'Total Tagihan Awal (Rp)': base,
            'Total Denda (Rp)': pen,
            'Total Keseluruhan (Rp)': tot
        };
    });
    recapRows.push({
        'Status Pembayaran': 'TOTAL SEMUA STATUS',
        'Jumlah Tagihan': target.length,
        'Total Tagihan Awal (Rp)': sumBase,
        'Total Denda (Rp)': sumPenalty,
        'Total Keseluruhan (Rp)': sumTotal
    });

    const wsRecap = XLSX.utils.json_to_sheet(recapRows);
    wsRecap['!cols'] = [
        { wch: 24 },
        { wch: 18 },
        { wch: 24 },
        { wch: 20 },
        { wch: 24 }
    ];
    XLSX.utils.book_append_sheet(wb, wsRecap, 'Rekap Status');

    XLSX.writeFile(wb, getExportFilename('xlsx'));
    closeModal('export-report-modal');
    showToast(`Laporan Excel (${target.length} tagihan) berhasil diunduh!`);
}

function exportInvoicesToCSV() {
    const target = getExportTargetInvoices();
    if (target.length === 0) {
        showToast('Tidak ada data tagihan pada cakupan yang dipilih.', 'error');
        return;
    }

    const { rows } = buildExportDataset(target);
    const headers = Object.keys(rows[0]);

    const escapeCsvCell = (val) => {
        let str = val === null || val === undefined ? '' : String(val);
        // Cegah CSV/formula injection: teks yang diawali = + - @ (atau tab/CR) diberi awalan '
        // supaya Excel tidak menjalankannya sebagai formula. Tanda "-" tunggal (placeholder) dibiarkan.
        if (typeof val === 'string' && str !== '-' && /^[=+\-@\t\r]/.test(str)) str = "'" + str;
        if (/[",\r\n;]/.test(str)) {
            return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
    };

    const csvLines = [
        headers.map(escapeCsvCell).join(','),
        ...rows.map(row => headers.map(h => escapeCsvCell(row[h])).join(','))
    ];

    const csvContent = '\uFEFF' + csvLines.join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);

    const link = document.createElement('a');
    link.href = url;
    link.download = getExportFilename('csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    closeModal('export-report-modal');
    showToast(`Laporan CSV (${target.length} tagihan) berhasil diunduh!`);
}

function copyInvoiceShopeeLink(id) {
    const inv = state.invoices.find(i => i.id === id);
    if (!inv || !inv.shopee_link) return;
    copyText(normalizeUrl(inv.shopee_link), 'Link checkout Shopee disalin!');
}

function generateRandomInvoiceCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = 'PCQ-';
    // 8 karakter acak dari crypto (alfabet 32 karakter = 40 bit), format PCQ-XXXX-XXXX
    const randomValues = new Uint32Array(8);
    crypto.getRandomValues(randomValues);
    for (let i = 0; i < 8; i++) {
        if (i === 4) code += '-';
        code += chars.charAt(randomValues[i] % chars.length);
    }
    document.getElementById('inv-code-input').value = code;
}

function toLocalDatetimeInputValue(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Pencarian akun customer: cocokkan email atau nama panggilan (full_name).
function findCustomerProfile(query) {
    const key = String(query || '').trim().toLowerCase();
    if (!key) return null;

    const profiles = state.profiles || [];
    return profiles.find(p => (p.email || '').toLowerCase() === key)
        || profiles.find(p => (p.full_name || '').trim().toLowerCase() === key)
        || null;
}

function getCustomerProfilesMatching(query) {
    const key = String(query || '').trim().toLowerCase();
    const profiles = (state.profiles || []).filter(p => (p.email || '').trim() !== '');
    if (!key) return profiles.slice(0, 6);

    return profiles
        .filter(p => (p.email || '').toLowerCase().includes(key) || (p.full_name || '').toLowerCase().includes(key))
        .slice(0, 8);
}

function getCustomerEmailForUserId(userId) {
    if (!userId) return '';
    const profile = (state.profiles || []).find(p => p.user_id === userId);
    return profile ? (profile.email || '') : '';
}

function setInvoiceCustomerSelection(profile) {
    const uidInput = document.getElementById('inv-customer-user-id');
    const textInput = document.getElementById('inv-customer-email-input');
    const chip = document.getElementById('inv-customer-selected');
    const label = document.getElementById('inv-customer-selected-label');
    const box = document.getElementById('inv-customer-suggestions');

    if (!profile) {
        if (uidInput) uidInput.value = '';
        chip?.classList.add('hidden');
        chip?.classList.remove('flex');
        return;
    }

    if (uidInput) uidInput.value = profile.user_id || '';
    if (textInput) textInput.value = (profile.full_name || '').trim() || profile.email || '';
    if (label) {
        const name = (profile.full_name || '').trim() || 'Customer';
        label.textContent = `${name} — ${profile.email || 'tanpa email'}`;
    }
    chip?.classList.remove('hidden');
    chip?.classList.add('flex');
    box?.classList.add('hidden');
}

function clearInvoiceCustomerSelection() {
    state.invoiceCustomerCleared = true;
    setInvoiceCustomerSelection(null);
    const textInput = document.getElementById('inv-customer-email-input');
    if (textInput) {
        textInput.value = '';
        textInput.dataset.cleared = '1';
    }
}

function renderInvoiceCustomerSuggestions(query) {
    const box = document.getElementById('inv-customer-suggestions');
    if (!box) return;

    // Mengetik lagi berarti pilihan sebelumnya batal.
    state.invoiceCustomerCleared = false;
    const uidInput = document.getElementById('inv-customer-user-id');
    if (uidInput) uidInput.value = '';
    document.getElementById('inv-customer-selected')?.classList.add('hidden');

    const matches = getCustomerProfilesMatching(query);
    if (matches.length === 0) {
        box.classList.remove('hidden');
        box.innerHTML = '<div class="px-3 py-2.5 text-[11px] text-slate-400 font-semibold">Tidak ada akun yang cocok. Cek ejaan nama panggilan atau email customer.</div>';
        return;
    }

    box.classList.remove('hidden');
    box.innerHTML = matches.map(p => {
        const name = (p.full_name || '').trim() || 'Tanpa nama panggilan';
        return `<button type="button" onclick="pickInvoiceCustomer('${escapeHtml(p.user_id)}')" class="w-full text-left px-3 py-2 hover:bg-lilac-50 border-b border-slate-100 last:border-0">
            <span class="block text-xs font-extrabold text-slate-800 truncate">${escapeHtml(name)}</span>
            <span class="block text-[10px] text-slate-400 truncate">${escapeHtml(p.email || '')}</span>
        </button>`;
    }).join('');
}

function pickInvoiceCustomer(userId) {
    const profile = (state.profiles || []).find(p => p.user_id === userId);
    if (!profile) return;
    state.invoiceCustomerCleared = false;
    setInvoiceCustomerSelection(profile);
}

function renderInvoiceCustomerOptions(selectedUserId = '') {
    state.invoiceCustomerCleared = false;

    const uidInput = document.getElementById('inv-customer-user-id');
    const textInput = document.getElementById('inv-customer-email-input');
    const chip = document.getElementById('inv-customer-selected');
    const box = document.getElementById('inv-customer-suggestions');

    if (uidInput) uidInput.value = '';
    if (textInput) {
        textInput.value = '';
        delete textInput.dataset.cleared;
    }
    const label = document.getElementById('inv-customer-selected-label');
    if (label) label.textContent = '';
    chip?.classList.add('hidden');
    chip?.classList.remove('flex');
    box?.classList.add('hidden');

    const profile = selectedUserId ? (state.profiles || []).find(p => p.user_id === selectedUserId) : null;
    if (profile) setInvoiceCustomerSelection(profile);

    const note = document.getElementById('inv-customer-link-note');
    if (note) {
        const known = (state.profiles || []).filter(p => (p.email || '').trim() !== '').length;
        note.innerHTML = known > 0
            ? `Cari pakai <strong>nama panggilan</strong> atau email dari <strong>${known} akun customer</strong>. Tagihan langsung muncul di halaman <strong>Pesanan Saya</strong> mereka tanpa perlu menulis kode.`
            : 'Belum ada akun customer terdaftar. Kosongkan kolom ini untuk membuat tagihan tanpa akun.';
    }
}

function openInvoiceModal() {
    document.getElementById('invoice-modal-title').textContent = 'Buat Kode Tagihan Baru';
    document.getElementById('edit-invoice-id').value = '';
    generateRandomInvoiceCode();
    renderInvoiceCustomerOptions('');
    document.getElementById('inv-customer-input').value = '';
    const newContactInput = document.getElementById('inv-contact-input');
    if (newContactInput) newContactInput.value = '';
    document.getElementById('inv-batch-input').value = '';
    document.getElementById('inv-amount-input').value = '';
    document.getElementById('inv-status-input').value = 'Belum Bayar';
    document.getElementById('inv-created-at-input').value = toLocalDatetimeInputValue(new Date());
    document.getElementById('inv-items-input').value = '';
    document.getElementById('inv-shopee-link-input').value = '';
    document.getElementById('inv-note-input').value = '';
    document.getElementById('inv-tracking-input').value = '';
    document.getElementById('inv-delivery-option-input').value = '';
    toggleInvoiceShopeeLinkVisibility();
    openModal('invoice-modal');
}

function openEditInvoiceModal(id) {
    const inv = state.invoices.find(i => i.id === id);
    if (!inv) return;
    document.getElementById('invoice-modal-title').textContent = 'Edit Tagihan Customer';
    document.getElementById('edit-invoice-id').value = inv.id;
    document.getElementById('inv-code-input').value = inv.invoice_code;
    document.getElementById('inv-customer-input').value = inv.customer_name || '';
    const editContactInput = document.getElementById('inv-contact-input');
    if (editContactInput) editContactInput.value = inv.customer_contact || '';
    renderInvoiceCustomerOptions(inv.user_id || '');
    document.getElementById('inv-batch-input').value = inv.batch_info || '';
    document.getElementById('inv-amount-input').value = inv.amount || 0;
    document.getElementById('inv-status-input').value = inv.status || 'Belum Bayar';
    document.getElementById('inv-created-at-input').value = toLocalDatetimeInputValue(inv.created_at ? new Date(inv.created_at) : new Date());
    document.getElementById('inv-items-input').value = inv.items_desc || '';
    document.getElementById('inv-shopee-link-input').value = inv.shopee_link || '';
    document.getElementById('inv-note-input').value = inv.admin_note || '';
    document.getElementById('inv-tracking-input').value = inv.tracking_number || '';
    document.getElementById('inv-delivery-option-input').value = inv.delivery_option || '';
    toggleInvoiceShopeeLinkVisibility();
    openModal('invoice-modal');
}

async function handleSaveInvoice(e) {
    e.preventDefault();
    if (!state.user || !sb) return;

    const id = document.getElementById('edit-invoice-id').value;
    const existingInv = id ? state.invoices.find(i => i.id === id) : null;
    const rawShopee = document.getElementById('inv-shopee-link-input').value.trim();
    const createdInputVal = document.getElementById('inv-created-at-input').value;
    const createdAtIso = createdInputVal ? new Date(createdInputVal).toISOString() : new Date().toISOString();
    const newStatus = document.getElementById('inv-status-input').value;
    const deliveryOption = document.getElementById('inv-delivery-option-input').value || null;

    const payload = {
        invoice_code: document.getElementById('inv-code-input').value.trim().toUpperCase(),
        customer_name: document.getElementById('inv-customer-input').value.trim(),
        batch_info: document.getElementById('inv-batch-input').value.trim(),
        amount: Number(document.getElementById('inv-amount-input').value) || 0,
        status: newStatus,
        created_at: createdAtIso,
        items_desc: document.getElementById('inv-items-input').value.trim(),
        shopee_link: rawShopee ? normalizeUrl(rawShopee) : '',
        admin_note: document.getElementById('inv-note-input').value.trim(),
        tracking_number: document.getElementById('inv-tracking-input').value.trim(),
        customer_contact: (document.getElementById('inv-contact-input')?.value || '').trim(),
        delivery_option: deliveryOption
    };

    // Ditimbun = tidak ada link Shopee
    if (deliveryOption === 'ditimbun') payload.shopee_link = '';

    if (newStatus === 'Lunas') {
        const lunasTimestamp = (existingInv && existingInv.status === 'Lunas' && existingInv.lunas_at)
            ? existingInv.lunas_at
            : new Date(serverNow()).toISOString();
        const previewCalc = calculateInvoicePenalty({ ...payload, lunas_at: lunasTimestamp });
        payload.lunas_at = lunasTimestamp;
        payload.late_days = previewCalc.lateDays;
        payload.penalty_amount = previewCalc.penalty;
    } else {
        payload.lunas_at = null;
        payload.late_days = 0;
        payload.penalty_amount = 0;
    }

    // Hubungkan tagihan ke akun customer (nama panggilan atau email), supaya otomatis
    // muncul di halaman "Pesanan Saya" miliknya tanpa perlu mengetik kode tagihan.
    const selectedUserId = (document.getElementById('inv-customer-user-id')?.value || '').trim();
    const typedQuery = (document.getElementById('inv-customer-email-input')?.value || '').trim();

    let linkedProfile = null;
    if (selectedUserId) {
        linkedProfile = (state.profiles || []).find(p => p.user_id === selectedUserId) || null;
    } else if (typedQuery) {
        // Dicocokkan persis ke seluruh daftar profil (bukan hanya 8 saran teratas),
        // supaya nama yang sama-sama muncul di saran tetap terdeteksi ambigu.
        const candidates = (state.profiles || []).filter(p =>
            (p.email || '').toLowerCase() === typedQuery.toLowerCase()
            || (p.full_name || '').trim().toLowerCase() === typedQuery.toLowerCase()
        );

        if (candidates.length > 1) {
            showToast(`Ada ${candidates.length} akun bernama "${typedQuery}". Pilih salah satu dari daftar saran (pakai email) supaya tidak salah akun.`, 'error');
            return;
        }

        if (candidates.length === 0) {
            showToast(`Akun customer "${typedQuery}" tidak ditemukan. Cek nama panggilan/emailnya, atau kosongkan kolom akun.`, 'error');
            return;
        }

        linkedProfile = candidates[0];
    }

    if (linkedProfile) {
        payload.user_id = linkedProfile.user_id;
        if (!payload.customer_name && (linkedProfile.full_name || '').trim()) payload.customer_name = linkedProfile.full_name.trim();
    } else if (state.invoiceCustomerCleared) {
        payload.user_id = null;
    } else if (existingInv && existingInv.user_id) {
        // Edit tanpa mengubah kolom akun: jangan sampai tautannya hilang.
        payload.user_id = existingInv.user_id;
    } else {
        payload.user_id = null;
    }

    state.invoiceCustomerCleared = false;

    closeModal('invoice-modal');

    const { error } = id
        ? await sb.from('invoices').update(payload).eq('id', id)
        : await sb.from('invoices').insert([payload]);

    if (error) {
        console.error(error);
        showToast('Gagal menyimpan tagihan (pastikan kode unik & kolom SQL sudah dibuat).', 'error');
    } else {
        await fetchAllData();
        showToast(payload.user_id
            ? `Tagihan ${payload.invoice_code} tersimpan & sudah muncul di Pesanan Saya customer.`
            : `Tagihan ${payload.invoice_code} berhasil disimpan!`);
    }
}

function openConfirmLunasModal(id) {
    const inv = state.invoices.find(i => i.id === id);
    if (!inv) return;
    const calc = calculateInvoicePenalty(inv);

    document.getElementById('lunas-invoice-id').value = inv.id;
    document.getElementById('lunas-modal-subtitle').textContent = `${inv.invoice_code} • ${inv.customer_name}`;
    document.getElementById('lunas-base-amount').textContent = formatRupiah(calc.baseAmount);
    document.getElementById('lunas-penalty-label').textContent = `Denda Keterlambatan (${calc.lateDays} hari)`;
    document.getElementById('lunas-penalty-amount').textContent = calc.penalty > 0 ? `+ ${formatRupiah(calc.penalty)}` : 'Rp 0';
    document.getElementById('lunas-total-amount').textContent = formatRupiah(calc.totalAmount);
    document.getElementById('lunas-shopee-link-input').value = inv.shopee_link || '';
    document.getElementById('lunas-delivery-option-input').value = inv.delivery_option || '';
    toggleLunasShopeeVisibility();
    openModal('confirm-lunas-modal');
}

async function handleConfirmLunasSubmit(e) {
    e.preventDefault();
    if (!state.user || !sb) return;

    const id = document.getElementById('lunas-invoice-id').value;
    const inv = state.invoices.find(i => i.id === id);
    const lunasDeliveryOption = document.getElementById('lunas-delivery-option-input').value || null;
    const rawShopee = lunasDeliveryOption === 'ditimbun'
        ? ''
        : document.getElementById('lunas-shopee-link-input').value.trim();
    const nowIso = new Date(serverNow()).toISOString();

    const finalCalc = inv
        ? calculateInvoicePenalty({ ...inv, status: 'Lunas', lunas_at: nowIso })
        : { lateDays: 0, penalty: 0 };

    const payload = {
        status: 'Lunas',
        lunas_at: nowIso,
        late_days: finalCalc.lateDays,
        penalty_amount: finalCalc.penalty,
        delivery_option: lunasDeliveryOption,
        shopee_link: rawShopee ? normalizeUrl(rawShopee) : ''
    };

    closeModal('confirm-lunas-modal');

    const { error } = await sb.from('invoices').update(payload).eq('id', id);
    if (error) {
        console.error(error);
        showToast('Gagal mengonfirmasi Lunas.', 'error');
    } else {
        await fetchAllData();
        showToast(lunasDeliveryOption === 'ditimbun'
            ? 'Tagihan dikonfirmasi Lunas! Customer memilih ditimbun, tidak ada link Shopee.'
            : 'Tagihan dikonfirmasi Lunas! Perhitungan denda dihentikan & link Shopee siap.');
    }
}

async function quickUpdateInvoiceStatus(id, newStatus) {
    if (!state.user || !sb) return;
    const updateData = { status: newStatus };
    if (newStatus !== 'Lunas') {
        updateData.lunas_at = null;
        updateData.late_days = 0;
        updateData.penalty_amount = 0;
    }
    const { error } = await sb.from('invoices').update(updateData).eq('id', id);
    if (error) {
        showToast('Gagal memperbarui status tagihan.', 'error');
    } else {
        await fetchAllData();
        showToast(`Status tagihan diubah ke ${newStatus}`);
    }
}

// Payment Settings Modal
function openPaymentSettingsModal() {
    document.getElementById('admin-qris-url').value = state.paymentSettings.qris_url || '';
    document.getElementById('admin-payment-note').value = state.paymentSettings.payment_note || '';
    document.getElementById('admin-order-expiry-hours').value = state.paymentSettings.order_expiry_hours || 24;
    syncAdminQrisPreview();

    const listEl = document.getElementById('admin-payment-methods-list');
    listEl.innerHTML = '';
    const methods = state.paymentSettings.payment_methods || [];
    if (methods.length === 0) {
        addPaymentMethodRow();
    } else {
        methods.forEach(m => addPaymentMethodRow(m.label, m.number, m.holder));
    }
    openModal('payment-settings-modal');
}

function syncAdminQrisPreview() {
    const url = document.getElementById('admin-qris-url').value.trim();
    const img = document.getElementById('admin-qris-preview');
    if (url) {
        img.src = url;
        img.classList.remove('hidden');
    } else {
        img.classList.add('hidden');
    }
}

function addPaymentMethodRow(label = '', number = '', holder = '') {
    const listEl = document.getElementById('admin-payment-methods-list');
    const row = document.createElement('div');
    row.className = 'payment-method-row grid grid-cols-12 gap-2 items-center bg-slate-50 p-2.5 rounded-2xl border border-slate-200';
    row.innerHTML = `
        <input type="text" placeholder="Bank/Wallet" value="${escapeHtml(label)}" class="pm-label col-span-3 px-2.5 py-2 rounded-xl bg-white border border-slate-200 text-xs font-bold">
        <input type="text" placeholder="No. Rekening/HP" value="${escapeHtml(number)}" class="pm-number col-span-4 px-2.5 py-2 rounded-xl bg-white border border-slate-200 text-xs font-bold">
        <input type="text" placeholder="Atas Nama" value="${escapeHtml(holder)}" class="pm-holder col-span-4 px-2.5 py-2 rounded-xl bg-white border border-slate-200 text-xs font-medium">
        <button type="button" onclick="this.parentElement.remove()" class="col-span-1 p-1.5 text-rose-500 hover:bg-rose-50 rounded-lg flex justify-center">
            <i data-lucide="x" class="w-4 h-4"></i>
        </button>
    `;
    listEl.appendChild(row);
    lucide.createIcons();
}

async function handleUploadAdminQris(e) {
    const file = e.target.files?.[0];
    if (!file || !sb || !state.user) return;

    showToast('Mengunggah gambar QRIS...');
    try {
        const fileExt = file.name.split('.').pop() || 'png';
        const filePath = `qris/qris-piciquw-${Date.now()}.${fileExt}`;
        const { error } = await sb.storage.from(STORAGE_BUCKET).upload(filePath, file, { upsert: true });
        if (error) throw error;

        const { data: pubData } = sb.storage.from(STORAGE_BUCKET).getPublicUrl(filePath);
        document.getElementById('admin-qris-url').value = pubData.publicUrl;
        syncAdminQrisPreview();
        showToast('Gambar QRIS siap! Klik Simpan Pengaturan.');
    } catch (err) {
        console.error(err);
        showToast('Gagal upload gambar QRIS.', 'error');
    }
}

async function handleSavePaymentSettings(e) {
    e.preventDefault();
    if (!state.user || !sb) return;

    const methods = [];
    document.querySelectorAll('.payment-method-row').forEach(row => {
        const label = row.querySelector('.pm-label').value.trim();
        const number = row.querySelector('.pm-number').value.trim();
        const holder = row.querySelector('.pm-holder').value.trim();
        if (label && number) methods.push({ label, number, holder });
    });

    const payload = {
        id: 'default',
        qris_url: document.getElementById('admin-qris-url').value.trim(),
        payment_methods: methods,
        payment_note: document.getElementById('admin-payment-note').value.trim(),
        order_expiry_hours: Math.min(168, Math.max(1, Math.round(Number(document.getElementById('admin-order-expiry-hours').value) || 24)))
    };

    const { error } = await sb.from('payment_settings').upsert(payload);
    if (error) {
        console.error(error);
        showToast('Gagal menyimpan pengaturan pembayaran.', 'error');
    } else {
        closeModal('payment-settings-modal');
        await fetchAllData();
        showToast('Pengaturan QRIS & Rekening berhasil disimpan!');
    }
}

// ==================== ADMIN AUTH & BATCH CRUD ====================
// ==================== AKUN CUSTOMER ====================
function openCustomerAuth(mode = 'login') {
    setCustomerAuthMode(mode);
    const form = document.getElementById('customer-auth-form');
    if (form) form.reset();
    document.getElementById('customer-auth-error').classList.add('hidden');
    openModal('customer-auth-modal');
}

function setCustomerAuthMode(mode) {
    state.authMode = mode === 'register' ? 'register' : 'login';
    const isRegister = state.authMode === 'register';

    document.getElementById('customer-auth-title').textContent = isRegister ? 'Daftar Akun Customer' : 'Masuk Akun Customer';
    document.getElementById('customer-auth-subtitle').textContent = isRegister
        ? 'Gratis — pesananmu otomatis tersimpan'
        : 'Pantau semua pesananmu di satu tempat';
    document.getElementById('customer-name-wrap').classList.toggle('hidden', !isRegister);
    document.getElementById('customer-line-wrap').classList.toggle('hidden', !isRegister);
    // Nama panggilan boleh kosong asalkan ID LINE diisi (dicek saat submit).
    document.getElementById('customer-name-input').required = false;

    // Saat daftar, password diisi dua kali dan tautan lupa password disembunyikan.
    document.getElementById('customer-password-confirm-wrap').classList.toggle('hidden', !isRegister);
    document.getElementById('customer-forgot-btn').classList.toggle('hidden', isRegister);
    document.getElementById('customer-password-input').setAttribute('autocomplete', isRegister ? 'new-password' : 'current-password');
    document.getElementById('customer-auth-submit').textContent = isRegister ? 'Daftar Sekarang' : 'Masuk';
    document.getElementById('customer-auth-error').classList.add('hidden');

    const activeClass = 'flex-1 py-2 rounded-xl text-xs font-extrabold bg-white text-slate-800 shadow-sm transition';
    const idleClass = 'flex-1 py-2 rounded-xl text-xs font-bold text-slate-500 hover:text-slate-700 transition';
    document.getElementById('customer-tab-login').className = isRegister ? idleClass : activeClass;
    document.getElementById('customer-tab-register').className = isRegister ? activeClass : idleClass;
}

function authErrorMessage(error) {
    const msg = String(error?.message || '');
    const code = String(error?.code || '');
    if (code === 'invalid_credentials' || /invalid login credentials/i.test(msg)) return 'Email atau password salah.';
    if (code === 'email_not_confirmed' || /not confirmed/i.test(msg)) return 'Email belum dikonfirmasi. Buka link konfirmasi di inbox/spam kamu dulu ya.';
    if (code === 'user_already_exists' || /already registered|already been registered/i.test(msg)) return 'Email ini sudah terdaftar. Coba masuk saja.';
    if (code === 'weak_password' || /password should be at least/i.test(msg)) return 'Password minimal 6 karakter.';
    if (/rate limit|too many/i.test(msg)) return 'Terlalu banyak percobaan. Tunggu sebentar lalu coba lagi.';
    return msg || 'Gagal memproses akun. Coba lagi ya.';
}

function showCustomerAuthError(message) {
    const box = document.getElementById('customer-auth-error');
    if (!box) return;
    box.textContent = message;
    box.classList.remove('hidden');
}

async function handleCustomerAuth(e) {
    e.preventDefault();
    if (!sb) return;

    const isRegister = state.authMode === 'register';
    const name = document.getElementById('customer-name-input').value.trim();
    const lineId = (document.getElementById('customer-line-input')?.value || '').trim();
    const email = document.getElementById('customer-email-input').value.trim();
    const password = document.getElementById('customer-password-input').value;
    const passwordConfirm = document.getElementById('customer-password-confirm-input').value;
    const btn = document.getElementById('customer-auth-submit');

    btn.disabled = true;
    btn.textContent = isRegister ? 'Mendaftarkan...' : 'Memeriksa...';
    document.getElementById('customer-auth-error').classList.add('hidden');

    try {
        if (isRegister) {
            // ID LINE wajib diisi: dipakai admin untuk menghubungi customer dan
            // jadi nama panggilan kalau kolom nama panggilan dikosongkan
            // (tanda @ di depan dibuang).
            if (!lineId) throw new Error('ID LINE wajib diisi.');
            const nickname = name || lineId.replace(/^@+/, '').trim();
            if (!nickname) throw new Error('Isi nama panggilan atau ID LINE dulu ya.');
            if (password.length < 6) throw new Error('Password minimal 6 karakter.');
            if (password !== passwordConfirm) throw new Error('Password dan ulangi password tidak sama.');

            const { data, error } = await sb.auth.signUp({
                email,
                password,
                options: { data: { full_name: nickname, line_id: lineId } }
            });
            if (error) throw error;

            // Kalau Supabase meminta konfirmasi email, sesi belum dibuat.
            if (!data?.session) {
                closeModal('customer-auth-modal');
                setCustomerAuthMode('login');
                showToast('Akun dibuat! Cek inbox/spam untuk link konfirmasi, lalu masuk.');
                return;
            }
        } else {
            const { error } = await sb.auth.signInWithPassword({ email, password });
            if (error) throw error;
        }

        closeModal('customer-auth-modal');
        showToast(isRegister ? 'Akun berhasil dibuat. Selamat belanja! ✨' : 'Berhasil masuk. Selamat belanja! ✨');
    } catch (err) {
        showCustomerAuthError(err?.message && !err?.code ? err.message : authErrorMessage(err));
    } finally {
        btn.disabled = false;
        btn.textContent = state.authMode === 'register' ? 'Daftar Sekarang' : 'Masuk';
    }
}

async function logoutCustomer() {
    if (!sb) return;
    await sb.auth.signOut();
    state.myInvoices = [];
    showToast('Berhasil keluar dari akun customer.');
    switchPage('home');
}

function handleAccountClick() {
    if (state.customer) switchPage('orders');
    else openCustomerAuth('login');
}

// ==================== LUPA / GANTI PASSWORD ====================
async function handleForgotPassword() {
    if (!sb) return;

    const email = document.getElementById('customer-email-input')?.value.trim() || '';
    if (!email) {
        showCustomerAuthError('Isi email akunmu dulu, lalu klik "Lupa password?" lagi.');
        document.getElementById('customer-email-input')?.focus();
        return;
    }

    try {
        const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: `${getSiteBase()}/` });
        if (error) throw error;
        showToast('Link reset password sudah dikirim ke emailmu. Cek inbox/spam ya.');
    } catch (err) {
        console.error('Reset password error:', err);
        showCustomerAuthError(authErrorMessage(err));
    }
}

function showPasswordResetError(message) {
    const box = document.getElementById('reset-password-error');
    if (!box) return;
    box.textContent = message;
    box.classList.remove('hidden');
}

function openPasswordResetModal() {
    const form = document.getElementById('password-reset-form');
    if (form) form.reset();
    document.getElementById('reset-password-error')?.classList.add('hidden');
    openModal('password-reset-modal');
}

async function handlePasswordReset(e) {
    e.preventDefault();
    if (!sb) return;

    const password = document.getElementById('reset-password-input').value;
    const confirm = document.getElementById('reset-password-confirm').value;
    const btn = document.getElementById('reset-password-submit');

    if (password.length < 6) {
        showPasswordResetError('Password minimal 6 karakter.');
        return;
    }
    if (password !== confirm) {
        showPasswordResetError('Konfirmasi password belum sama.');
        return;
    }

    btn.disabled = true;
    btn.textContent = 'Menyimpan...';
    document.getElementById('reset-password-error').classList.add('hidden');

    try {
        const { error } = await sb.auth.updateUser({ password });
        if (error) throw error;
        closeModal('password-reset-modal');
        showToast('Password baru tersimpan. Kamu sudah masuk.');
    } catch (err) {
        console.error('Simpan password baru error:', err);
        showPasswordResetError(authErrorMessage(err));
    } finally {
        btn.disabled = false;
        btn.textContent = 'Simpan Password Baru';
    }
}

// ==================== LOG AKTIVITAS (ADMIN) ====================
function renderAuditLog() {
    const list = document.getElementById('audit-log-list');
    if (!list) return;

    if (!state.auditLog.length) {
        list.innerHTML = '<p class="text-xs text-slate-400 font-medium text-center py-6">Belum ada aktivitas tercatat.</p>';
        return;
    }

    const tableLabels = {
        products: 'Produk', product_variants: 'Varian produk', invoices: 'Tagihan',
        vouchers: 'Voucher', batches: 'Batch', qna_categories: 'Kategori QnA',
        qna_items: 'QnA', market_sections: 'Section', market_section_products: 'Isi section',
        admins: 'Admin'
    };
    const actionLabels = { insert: 'menambah', update: 'mengubah', delete: 'menghapus' };
    const actionColors = {
        insert: 'bg-tosca-50 text-tosca-700 border-tosca-200',
        update: 'bg-amber-50 text-amber-700 border-amber-200',
        delete: 'bg-rose-50 text-rose-700 border-rose-200'
    };

    list.innerHTML = state.auditLog.map(row => {
        const table = tableLabels[row.table_name] || row.table_name;
        const action = actionLabels[row.action] || row.action;
        const color = actionColors[row.action] || 'bg-slate-50 text-slate-600 border-slate-200';
        return `
            <div class="flex items-start gap-2.5 p-2.5 rounded-xl border border-slate-200 bg-white">
                <span class="px-2 py-0.5 rounded-lg border text-[10px] font-extrabold shrink-0 ${color}">${escapeHtml(action)}</span>
                <div class="min-w-0 flex-1">
                    <p class="text-[11px] font-bold text-slate-700 truncate">${escapeHtml(table)}${row.summary ? ` · ${escapeHtml(row.summary)}` : ''}</p>
                    <p class="text-[10px] text-slate-400 font-semibold truncate">${escapeHtml(row.actor_email || '-')} · ${formatTimestampOrRaw(row.created_at, '-')}</p>
                </div>
            </div>`;
    }).join('');
}

function openAuditLog() {
    if (!state.user) return;
    renderAuditLog();
    openModal('audit-log-modal');
}

// ==================== PESANAN SAYA (CUSTOMER) ====================
function renderOrdersPage() {
    const guestEl = document.getElementById('orders-guest');
    const accountEl = document.getElementById('orders-account');
    const listEl = document.getElementById('orders-list');
    const emptyEl = document.getElementById('orders-empty');
    if (!guestEl || !accountEl || !listEl || !emptyEl) return;

    const loggedIn = Boolean(state.customer);
    guestEl.classList.toggle('hidden', loggedIn);
    accountEl.classList.toggle('hidden', !loggedIn);
    document.getElementById('orders-profile')?.classList.toggle('hidden', !loggedIn);
    document.getElementById('orders-tools')?.classList.toggle('hidden', !loggedIn);

    if (!loggedIn) {
        listEl.innerHTML = '';
        listEl.classList.add('hidden');
        emptyEl.classList.add('hidden');
        return;
    }

    document.getElementById('orders-name').textContent = state.customer.name || 'Kak';
    document.getElementById('orders-email').textContent = state.customer.email || '';

    fillProfileForm();

    const query = (document.getElementById('orders-search')?.value || '').toLowerCase().trim();
    const rows = (state.myInvoices || []).filter(inv => {
        const matchStatus = state.orderFilter === 'ALL' || inv.status === state.orderFilter;
        const matchSearch = !query
            || (inv.invoice_code || '').toLowerCase().includes(query)
            || (inv.items_desc || '').toLowerCase().includes(query);
        return matchStatus && matchSearch;
    });

    const emptyTitle = emptyEl.querySelector('h3');
    if (emptyTitle) {
        emptyTitle.textContent = (state.orderFilter === 'ALL' && !query)
            ? 'Belum ada pesanan'
            : 'Tidak ada pesanan yang cocok';
    }

    listEl.classList.toggle('hidden', rows.length === 0);
    emptyEl.classList.toggle('hidden', rows.length > 0);

    const visibleRows = rows.slice(0, state.orderLimit);
    listEl.innerHTML = visibleRows.map(inv => {
        const calc = calculateInvoicePenalty(inv);
        const created = inv.created_at ? new Date(inv.created_at) : null;
        const canCancel = inv.status === 'Belum Bayar' || inv.status === 'Bukti Ditolak';
        const tracking = (inv.tracking_number || '').trim();
        const isOpen = inv.status === 'Belum Bayar' || inv.status === 'Menunggu Verifikasi' || inv.status === 'Bukti Ditolak';

        return `
            <article class="clean-card rounded-3xl p-4 sm:p-5 space-y-3">
                <div class="flex items-start justify-between gap-3">
                    <div class="min-w-0">
                        <p class="text-[11px] font-bold text-slate-400">${created ? formatDisplayDateTime(created) : '-'}</p>
                        <p class="font-display font-black text-sm sm:text-base text-lilac-700 tracking-wider">${escapeHtml(inv.invoice_code)}</p>
                    </div>
                    <span class="shrink-0">${getInvoiceStatusBadgeHtml(inv.status)}</span>
                </div>
                <p class="text-xs text-slate-600 whitespace-pre-line leading-relaxed">${escapeHtml(inv.items_desc || '-')}</p>
                ${tracking ? `<div class="flex items-center justify-between gap-2 text-[11px] text-slate-500"><span class="flex items-center gap-1.5 min-w-0"><i data-lucide="truck" class="w-3.5 h-3.5 shrink-0"></i> Resi: <span class="font-extrabold text-slate-700 truncate">${escapeHtml(tracking)}</span></span><a href="${escapeHtml(getCourierTrackingUrl(tracking))}" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-lg bg-tosca-50 border border-tosca-200 text-tosca-700 text-[10px] font-extrabold shrink-0">Lacak paket</a></div>` : ''}
                ${(inv.shipping_status || '').trim() ? `<div class="flex items-center gap-1.5 text-[11px] font-extrabold text-tosca-700"><i data-lucide="package-check" class="w-3.5 h-3.5"></i> ${escapeHtml(inv.shipping_status)}</div>` : ''}
                ${inv.status === 'Belum Bayar' ? `<p class="text-[11px] font-bold text-amber-600 leading-relaxed flex items-center gap-1.5"><i data-lucide="timer" class="w-3.5 h-3.5 shrink-0"></i><span data-order-expiry="${Number.isFinite(getOrderExpiryMs(inv)) ? getOrderExpiryMs(inv) : ''}">${escapeHtml(formatOrderExpiryText(getOrderExpiryMs(inv)))}</span></p>` : ''}
                <div class="flex items-center justify-between gap-3 pt-2 border-t border-slate-100">
                    <span class="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Total</span>
                    <span class="font-display font-black text-base text-slate-800">${formatRupiah(calc.totalAmount)}</span>
                </div>
                <div class="flex items-center gap-2">
                    <button type="button" data-open-invoice="${escapeHtml(inv.invoice_code)}" class="flex-1 py-2.5 rounded-2xl bg-gradient-to-r from-orange-500 to-rose-500 hover:from-orange-600 hover:to-rose-600 text-white text-xs font-extrabold transition">${isOpen ? 'Lihat &amp; Bayar' : 'Lihat Detail'}</button>
                    ${canCancel ? `<button type="button" data-cancel-invoice="${escapeHtml(inv.invoice_code)}" class="px-3.5 py-2.5 rounded-2xl bg-rose-50 border border-rose-200 hover:bg-rose-100 text-rose-600 text-xs font-extrabold shrink-0 transition">Batalkan</button>` : ''}
                    ${inv.status === 'Lunas' ? `<button type="button" onclick="openReviewModal('customer', '${escapeHtml(inv.invoice_code)}')" class="px-3.5 py-2.5 rounded-2xl bg-amber-50 border border-amber-200 hover:bg-amber-100 text-amber-700 text-xs font-extrabold shrink-0 transition">Ulasan</button>` : ''}
                </div>
            </article>`;
    }).join('') + renderLoadMoreHtml('orders', rows.length, visibleRows.length);
}

function fillProfileForm() {
    const profile = state.profile || {};
    const setValue = (id, value) => {
        const el = document.getElementById(id);
        if (!el || document.activeElement === el) return;
        el.value = value || '';
    };

    setValue('profile-name-input', profile.full_name || state.customer?.name || '');
    setValue('profile-contact-input', profile.contact || '');
    setValue('profile-address-input', profile.address || '');

    const channel = document.getElementById('profile-channel-input');
    if (channel && document.activeElement !== channel) channel.value = profile.contact_channel || 'line';
}

async function handleSaveProfile(e) {
    e.preventDefault();
    if (!sb || !state.customer) return;

    const btn = document.getElementById('profile-save-btn');
    const payload = {
        user_id: state.customer.id,
        email: state.customer.email || '',
        full_name: document.getElementById('profile-name-input').value.trim(),
        contact: document.getElementById('profile-contact-input').value.trim(),
        contact_channel: document.getElementById('profile-channel-input').value,
        address: document.getElementById('profile-address-input').value.trim(),
        updated_at: new Date().toISOString()
    };

    btn.disabled = true;
    btn.textContent = 'Menyimpan...';

    try {
        const { error } = await sb.from('profiles').upsert(payload, { onConflict: 'user_id' });
        if (error) throw error;

        state.profile = payload;
        if (payload.full_name) state.customer.name = payload.full_name;

        const note = document.getElementById('profile-save-note');
        if (note) {
            note.classList.remove('hidden');
            setTimeout(() => note.classList.add('hidden'), 2500);
        }

        renderOrdersPage();
        showToast('Profil tersimpan.');
    } catch (err) {
        console.error('Simpan profil error:', err);
        showToast(err?.message || 'Gagal menyimpan profil.', 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Simpan Profil';
    }
}

function setOrderFilter(filter) {
    state.orderFilter = filter;
    document.querySelectorAll('.order-filter-pill').forEach(btn => {
        btn.className = btn.dataset.orderFilter === filter
            ? 'order-filter-pill px-3 py-1.5 rounded-xl text-[11px] font-extrabold bg-orange-500 text-white'
            : 'order-filter-pill px-3 py-1.5 rounded-xl text-[11px] font-bold bg-slate-100 text-slate-600';
    });
    renderOrdersPage();
}

async function handleCancelOrder(code) {
    if (!sb || !state.customer) return;
    if (!window.confirm(`Batalkan pesanan ${code}? Stok akan dikembalikan ke marketplace.`)) return;

    try {
        const { error } = await sb.rpc('cancel_marketplace_order', { p_code: code });
        if (error) throw error;

        showToast('Pesanan dibatalkan dan stok sudah dikembalikan.');
        await fetchAllData();
        renderOrdersPage();
    } catch (err) {
        console.error('Batal pesanan error:', err);
        showToast(err?.message || 'Gagal membatalkan pesanan.', 'error');
    }
}

// Perkiraan link chat dari teks kontak bebas (dipakai tombol "Chat" admin).
function guessChatUrl(contact) {
    const raw = String(contact || '').trim();
    if (!raw) return '';
    if (raw.startsWith('@')) return `https://t.me/${raw.slice(1)}`;
    if (/^[+0-9][0-9\s-]{6,}$/.test(raw)) return `https://wa.me/${raw.replace(/[^0-9]/g, '')}`;
    return `https://line.me/ti/p/~${raw.replace(/^~/, '')}`;
}

// ==================== DAFTAR PELANGGAN (ADMIN) ====================
function renderCustomerList() {
    const list = document.getElementById('dash-customer-list');
    if (!list) return;

    const query = (document.getElementById('dash-customer-search')?.value || '').toLowerCase().trim();
    const profiles = (state.profiles || []).filter(p => !query
        || (p.full_name || '').toLowerCase().includes(query)
        || (p.email || '').toLowerCase().includes(query)
        || (p.contact || '').toLowerCase().includes(query));

    if (profiles.length === 0) {
        list.innerHTML = '<p class="text-xs text-slate-400 font-medium">Belum ada akun customer.</p>';
        return;
    }

    const visibleProfiles = profiles.slice(0, state.customerLimit);

    list.innerHTML = visibleProfiles.map(p => {
        const orders = state.invoices.filter(inv => inv.user_id === p.user_id);
        const paid = orders.filter(inv => inv.status === 'Lunas');
        const total = paid.reduce((sum, inv) => sum + calculateInvoicePenalty(inv).totalAmount, 0);
        const chatUrl = guessChatUrl(p.contact);

        return `
            <div class="flex items-center gap-2 p-2 rounded-xl bg-slate-50">
                <div class="min-w-0 flex-1">
                    <p class="text-xs font-extrabold text-slate-800 truncate">${escapeHtml(p.full_name || 'Tanpa nama')}</p>
                    <p class="text-[10px] text-slate-400 truncate">${escapeHtml(p.email || '-')}${p.contact ? ` • ${escapeHtml(p.contact)}` : ''}</p>
                    <p class="text-[10px] font-bold text-slate-500">${orders.length} pesanan • ${formatRupiah(total)} lunas</p>
                </div>
                ${chatUrl ? `<a href="${escapeHtml(chatUrl)}" target="_blank" rel="noopener" class="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-[10px] font-extrabold text-slate-600 shrink-0">Chat</a>` : ''}
            </div>`;
    }).join('') + (profiles.length > visibleProfiles.length
        ? `<button type="button" data-load-more="customers" class="w-full py-2 rounded-xl bg-white border border-slate-200 text-[11px] font-extrabold text-slate-600 hover:bg-slate-50 transition">Tampilkan lebih banyak (${visibleProfiles.length}/${profiles.length})</button>`
        : '');
}

// ==================== NOTIFIKASI LINE / TELEGRAM (ADMIN) ====================
function openNotifyModal(code) {
    if (!state.user) return;
    const inv = state.invoices.find(i => i.invoice_code === code);
    if (!inv) return;

    const link = `${getSiteBase()}/?kode=${encodeURIComponent(inv.invoice_code)}`;
    let body = '';

    if (inv.status === 'Lunas') {
        body = inv.delivery_option === 'ditimbun'
            ? 'Pembayaranmu sudah LUNAS dan barang akan ditimbun dulu sesuai pilihanmu. Terima kasih! ✨'
            : 'Pembayaranmu sudah LUNAS. Jangan lupa lanjutkan checkout packing Shopee lewat link tagihan di bawah ya 🛍️';
    } else if (inv.status === 'Menunggu Verifikasi') {
        body = 'Bukti pembayaranmu sudah kami terima dan sedang diverifikasi admin. Mohon tunggu sebentar ya 🙏';
    } else if (inv.status === 'Bukti Ditolak') {
        body = 'Bukti pembayaranmu belum bisa kami terima (buram / nominal tidak sesuai). Mohon unggah ulang bukti bayar lewat link tagihan di bawah ya.';
    } else if (inv.status === 'Dibatalkan') {
        body = 'Pesanan ini sudah dibatalkan dan stok sudah dikembalikan. Kalau ini bukan kamu, balas pesan ini ya.';
    } else {
        body = `Tagihanmu sebesar ${formatRupiah(calculateInvoicePenalty(inv).totalAmount)} masih menunggu pembayaran. Bebas denda 3 hari sejak tagihan dibuat, tapi pesanan otomatis dibatalkan setelah 1x24 jam.`;
    }

    document.getElementById('notify-subtitle').textContent = `${inv.invoice_code} • ${inv.customer_name || 'customer'}`;
    const expiryNote = inv.status === 'Belum Bayar'
        ? '\n\nCatatan: pesanan otomatis dibatalkan kalau belum dibayar dalam 1x24 jam.'
        : '';

    document.getElementById('notify-text').value =
        `Halo ${inv.customer_name || 'Kak'}! Ini update pesanan PICIQUW kamu.\n\nKode tagihan: ${inv.invoice_code}\n\n${body}${expiryNote}\n\nCek tagihan: ${link}`;
    openModal('notify-modal');
}

function shareNotifyTo(channel) {
    const text = (document.getElementById('notify-text')?.value || '').trim();
    if (!text) {
        showToast('Pesan masih kosong.', 'error');
        return;
    }

    const url = channel === 'telegram'
        ? `https://t.me/share/url?url=${encodeURIComponent(getSiteBase())}&text=${encodeURIComponent(text)}`
        : `https://line.me/R/msg/text/?${encodeURIComponent(text)}`;

    window.open(url, '_blank', 'noopener');
}

function fetchMyProfile() {
    if (!sb || !state.customer) return Promise.resolve(null);

    return sb.from('profiles').select('*').eq('user_id', state.customer.id).maybeSingle()
        .then(({ data, error }) => {
            if (error) {
                console.warn('Gagal memuat profil:', error.message);
                return null;
            }
            return data || null;
        })
        .catch(err => {
            console.warn('Gagal memuat profil:', err?.message || err);
            return null;
        });
}

function openMyInvoice(code) {
    const invoice = state.myInvoices.find(row => row.invoice_code === code);
    if (!invoice) return;

    state.activeCustomerInvoice = invoice;
    state.formInvoiceKey = null;   // isi form bukti bayar mengikuti tagihan yang dibuka
    document.getElementById('invoice-not-found').classList.add('hidden');
    switchPage('billing');
    renderCustomerInvoiceResult();
    document.getElementById('customer-invoice-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function openLoginModal() {
    document.getElementById('admin-password-input').value = '';
    document.getElementById('login-error').classList.add('hidden');
    openModal('login-modal');
    setTimeout(() => document.getElementById('admin-email-input').focus(), 100);
}

// Pesan error login. Kegagalan karena email/password (atau akun bukan admin) tetap dibuat umum
// supaya tidak membocorkan info akun; penyebab teknis (koneksi, kunci, konfirmasi email) dijelaskan.
function describeLoginError(error) {
    const generic = 'Email atau password salah!';
    let host = '(SUPABASE_URL tidak valid)';
    try { host = new URL(SUPABASE_URL).host; } catch (_) {}
    console.error('Login admin gagal | project:', host, '| kode:', error?.code || error?.status || '-', '|', error?.message || '(akun bukan admin)');

    if (!error) return generic;

    const msg = String(error.message || '');
    const code = String(error.code || '');
    if (code === 'email_not_confirmed' || /not confirmed/i.test(msg)) {
        return 'Email admin belum dikonfirmasi. Di Supabase buka Authentication > Users, lalu konfirmasi email itu (atau buat ulang user dengan "Auto Confirm User").';
    }
    if (error.status === 0 || /AuthRetryableFetchError|failed to fetch|networkerror|load failed/i.test(`${error.name} ${msg}`)) {
        return 'Tidak bisa terhubung ke Supabase. Periksa SUPABASE_URL di js/config.js dan koneksi internet.';
    }
    if (error.status === 404) {
        return 'Alamat Supabase tidak ditemukan (404). SUPABASE_URL di js/config.js harus berbentuk https://xxxx.supabase.co tanpa /rest/v1.';
    }
    if (error.status === 401 || /api key|apikey|jwt/i.test(msg)) {
        return 'Kunci Supabase tidak valid. Periksa SUPABASE_ANON_KEY di js/config.js (pakai Publishable key).';
    }
    if (error.status === 429 || code === 'over_request_rate_limit') {
        return 'Terlalu banyak percobaan login. Tunggu beberapa menit lalu coba lagi.';
    }
    return generic;
}

async function handleAdminLogin(e) {
    e.preventDefault();
    if (!sb) return;

    const email = document.getElementById('admin-email-input').value.trim();
    const password = document.getElementById('admin-password-input').value;
    const btn = document.getElementById('login-submit-btn');
    const errBox = document.getElementById('login-error');

    btn.disabled = true;
    btn.textContent = 'Memeriksa...';
    errBox.classList.add('hidden');

    const { data, error } = await sb.auth.signInWithPassword({ email, password });

    btn.disabled = false;
    btn.textContent = 'Masuk ke Admin Mode';

    // Cek keanggotaan admin langsung dari database (tabel admins).
    const adminUser = (!error && data?.user) ? await resolveAdmin(data.user) : null;

    if (error) {
        errBox.textContent = error.message === 'Invalid login credentials'
            ? 'Email atau password salah!'
            : `Gagal login: ${error.message}`;
        errBox.classList.remove('hidden');
    } else if (!adminUser) {
        // Password benar, tapi akun tidak lolos pemeriksaan admin. Penyebabnya
        // dibedakan supaya pemilik situs tidak bingung saat database belum siap.
        await sb.auth.signOut();
        const lookup = state.adminLookupError || '';
        errBox.textContent = /could not find the table|does not exist|schema cache/i.test(lookup)
            ? 'Password benar, tapi email ini bukan admin situs. Masuk pakai email owner (lihat OWNER_EMAIL di js/config.js), atau jalankan supabase/setup.sql lalu daftarkan emailmu di tabel admins.'
            : /permission denied|row-level security/i.test(lookup)
                ? 'Password benar, tapi tabel admins tidak bisa dibaca (aturan RLS). Jalankan ulang supabase/setup.sql supaya policy admin terpasang.'
                : 'Password benar, tapi email ini belum terdaftar di tabel admins.';
        errBox.classList.remove('hidden');
    } else if (await adminSessionNeedsMfa()) {
        // Password benar, tapi akun ini memakai 2FA: panel belum terbuka.
        pendingAdminUser = adminUser;
        closeModal('login-modal');
        openAdminMfaChallenge();
    } else {
        closeModal('login-modal');
        await fetchAllData();
        showToast('Selamat datang kembali, Kak! Admin Mode aktif.');
    }
}

async function logoutAdmin() {
    if (!sb) return;
    await sb.auth.signOut();
    state.invoices = [];
    showToast('Berhasil keluar dari Admin Mode.');
}

function openBatchModal() {
    document.getElementById('batch-modal-title').textContent = 'Tambah Batch Baru';
    document.getElementById('edit-batch-id').value = '';
    document.getElementById('batch-country').value = state.selectedCountry;
    const existingCount = state.batches.filter(b => b.country === state.selectedCountry).length;
    document.getElementById('batch-name').value = `Batch ${existingCount + 1}`;
    document.getElementById('batch-note').value = '';
    document.querySelector('input[name="batch-status"][value="Pre-order (PO)"]').checked = true;
    openModal('batch-modal');
}

function openEditBatchModal(id) {
    const batch = state.batches.find(b => b.id === id);
    if (!batch) return;
    document.getElementById('batch-modal-title').textContent = 'Edit Info Batch';
    document.getElementById('edit-batch-id').value = batch.id;
    document.getElementById('batch-country').value = batch.country;
    document.getElementById('batch-name').value = batch.name;
    document.getElementById('batch-note').value = batch.note || '';
    const radio = document.querySelector(`input[name="batch-status"][value="${batch.status}"]`);
    if (radio) radio.checked = true;
    openModal('batch-modal');
}

async function handleSaveBatch(e) {
    e.preventDefault();
    if (!state.user || !sb) return;

    const id = document.getElementById('edit-batch-id').value;
    const payload = {
        country: document.getElementById('batch-country').value,
        name: document.getElementById('batch-name').value.trim(),
        status: document.querySelector('input[name="batch-status"][value]:checked').value,
        note: document.getElementById('batch-note').value.trim()
        // updated_at_server diisi trigger database (jam server), bukan jam perangkat admin.
    };

    closeModal('batch-modal');

    const { error } = id
        ? await sb.from('batches').update(payload).eq('id', id)
        : await sb.from('batches').insert([payload]);

    if (error) {
        console.error(error);
        showToast('Gagal menyimpan data batch.', 'error');
    } else {
        state.selectedCountry = payload.country;
        await fetchAllData();
        showToast(`${payload.name} berhasil disimpan!`);
    }
}

async function quickUpdateStatus(id, newStatus) {
    if (!state.user || !sb) return;
    const { error } = await sb
        .from('batches')
        .update({ status: newStatus })   // updated_at_server diisi trigger database
        .eq('id', id);

    if (error) {
        showToast('Gagal mengubah status.', 'error');
    } else {
        await fetchAllData();
        showToast(`Status diubah ke ${newStatus}`);
    }
}

// Delete Modal
let deleteTarget = { type: null, id: null };
function openDeleteModal(type, id, label) {
    deleteTarget = { type, id };
    document.getElementById('delete-modal-desc').textContent = `Apakah kamu yakin ingin menghapus "${label}"?`;
    openModal('delete-modal');
}

document.getElementById('confirm-delete-btn').addEventListener('click', async () => {
    if (!state.user || !sb || !deleteTarget.id) return;
    const { type, id } = deleteTarget;
    deleteTarget = { type: null, id: null };
    closeModal('delete-modal');

    // Primary key tiap tabel berbeda (voucher memakai kode, bukan uuid).
    const tableMap = {
        invoice: { table: 'invoices', pk: 'id' },
        product: { table: 'products', pk: 'id' },
        market_section: { table: 'market_sections', pk: 'id' },
        voucher: { table: 'vouchers', pk: 'code' },
        qna_item: { table: 'qna_items', pk: 'id' },
        qna_category: { table: 'qna_categories', pk: 'id' },
        batch: { table: 'batches', pk: 'id' }
    };
    const target = tableMap[type] || tableMap.batch;
    const table = target.table;

    // Foto produk harus ikut dihapus dari storage, bukan hanya barisnya dari tabel.
    let storageUrls = [];
    if (type === 'product') {
        const { data: productRow } = await sb.from('products').select('image_url').eq('id', id).maybeSingle();
        storageUrls = [productRow?.image_url];
    }

    const { error } = await sb.from(table).delete().eq(target.pk, id);

    if (!error && storageUrls.length > 0) {
        await deleteStorageUrls(storageUrls);
    }
    if (!error && type === 'product') {
        state.cart = state.cart.filter(item => item.product_id !== id);
        saveCart();
    }
    if (error) {
        showToast('Gagal menghapus data.', 'error');
    } else {
        await fetchAllData();
        // Baris yang dihapus juga harus hilang dari daftar "Kelola Section" yang sedang terbuka.
        if (!document.getElementById('section-manager-modal')?.classList.contains('hidden')) {
            renderSectionManagerList();
        }
        if (!document.getElementById('qna-manager-modal')?.classList.contains('hidden')) {
            renderQnaManager();
            renderQnaPills();
            renderQnaSection();
        }
        showToast('Data berhasil dihapus.');
    }
});

// Country Settings
async function toggleCountryComingSoon(countryCode = state.selectedCountry) {
    if (!state.user || !sb) return;
    const nextVal = !state.comingSoonMap[countryCode];
    const { error } = await sb.from('country_settings').upsert({ country: countryCode, coming_soon: nextVal });

    if (error) {
        showToast('Gagal mengubah status negara.', 'error');
    } else {
        state.comingSoonMap[countryCode] = nextVal;
        renderAll();
        renderSettingsCountryList();
        showToast(`Status ${countryCode} diperbarui!`);
    }
}

function openSettingsModal() {
    renderSettingsCountryList();
    renderSettingsRateForm();
    openModal('settings-modal');
}

// --- Kurs kalkulator (disimpan di country_settings) ---
function getSettingsRateCountry() {
    return document.getElementById('settings-rate-country')?.value || 'KR';
}

function renderSettingsRateForm() {
    const select = document.getElementById('settings-rate-country');
    if (!select) return;

    if (!select.options.length) {
        select.innerHTML = Object.entries(SIM_COUNTRY_RATES)
            .map(([code, info]) => `<option value="${code}">${escapeHtml(info.name)}</option>`)
            .join('');
    }

    const code = SIM_COUNTRY_RATES[getSettingsRateCountry()] ? getSettingsRateCountry() : 'KR';
    const rates = getSimulationRates(code);

    const kursInput = document.getElementById('settings-rate-kurs');
    if (kursInput) kursInput.value = rates.kurs;

    const hint = document.getElementById('settings-rate-kurs-hint');
    if (hint) hint.textContent = `${rates.symbol}1 = ${formatRupiah(rates.kurs)}`;

    const status = document.getElementById('settings-rate-status');
    if (status) status.textContent = rates.custom ? 'Nilai khusus admin' : 'Nilai bawaan';
}

async function saveCountryRate(reset = false) {
    if (!state.user || !sb) {
        showToast('Masuk sebagai admin dulu untuk mengubah kurs.', 'error');
        return;
    }

    const code = SIM_COUNTRY_RATES[getSettingsRateCountry()] ? getSettingsRateCountry() : 'KR';
    const base = SIM_COUNTRY_RATES[code];

    let kurs = base.kurs;

    if (!reset) {
        kurs = Number(document.getElementById('settings-rate-kurs')?.value);
        if (!(kurs > 0)) return showToast('Kurs harus lebih dari 0.', 'error');
    }

    const { error } = await sb.from('country_settings').upsert({ country: code, kurs });

    if (error) {
        showToast('Gagal menyimpan kurs. Pastikan kolom kurs sudah ada di database.', 'error');
        return;
    }

    state.simOverrides[code] = { kurs };
    renderSettingsRateForm();
    if (!document.getElementById('page-simulasi')?.classList.contains('hidden')) renderSimulationPage();
    showToast(`Kurs ${base.name} disimpan: ${base.symbol}1 = ${formatRupiah(kurs)}`);
}

function renderSettingsCountryList() {
    const container = document.getElementById('settings-country-list');
    container.innerHTML = COUNTRIES.map(c => {
        const isCS = state.comingSoonMap[c.code];
        return `
            <div class="flex items-center justify-between p-3 rounded-2xl bg-slate-50 border border-slate-100">
                <div class="flex items-center gap-2.5 text-xs font-bold text-slate-700">
                    ${c.flag}
                    <span>${c.name} (${c.fullName})</span>
                </div>
                <button 
                    type="button"
                    onclick="toggleCountryComingSoon('${c.code}')"
                    class="px-3.5 py-1.5 rounded-xl text-xs font-extrabold transition ${
                        isCS ? 'bg-lilac-100 text-lilac-700 hover:bg-lilac-200' : 'bg-tosca-100 text-tosca-700 hover:bg-tosca-200'
                    }"
                >
                    ${isCS ? 'Coming Soon' : 'Aktif'}
                </button>
            </div>
        `;
    }).join('');
}

// Helpers
// ====== OPSI BARANG: CO SHOPEE / DITIMBUN ======
function getDeliveryLabel(option) {
    if (option === 'co_shopee') return 'CO Shopee';
    if (option === 'ditimbun') return 'Ditimbun';
    return 'Belum memilih';
}

function getDeliveryBadgeHtml(option) {
    if (option === 'co_shopee') {
        return `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-orange-100 text-orange-700 border border-orange-200">🛍️ CO Shopee</span>`;
    }
    if (option === 'ditimbun') {
        return `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-lilac-100 text-lilac-700 border border-lilac-200">📦 Ditimbun</span>`;
    }
    return `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-500 border border-slate-200">❔ Opsi barang belum dipilih</span>`;
}

function setDeliveryOptionRadio(value) {
    document.querySelectorAll('input[name="delivery-option"]').forEach(r => {
        r.checked = r.value === value;
    });
    const err = document.getElementById('delivery-option-error');
    if (err) err.classList.add('hidden');
}

function toggleInvoiceShopeeLinkVisibility() {
    const opt = document.getElementById('inv-delivery-option-input').value;
    document.getElementById('inv-shopee-link-wrap').classList.toggle('hidden', opt === 'ditimbun');
}

function toggleLunasShopeeVisibility() {
    const isStockpile = document.getElementById('lunas-delivery-option-input').value === 'ditimbun';
    document.getElementById('lunas-shopee-wrap').classList.toggle('hidden', isStockpile);
    document.getElementById('lunas-stockpile-note').classList.toggle('hidden', !isStockpile);
}

function normalizeUrl(url) {
    if (!url) return '';
    const trimmed = String(url).trim();
    if (!trimmed) return '';
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function formatRupiah(num) {
    return 'Rp ' + Number(num || 0).toLocaleString('id-ID');
}

function formatDisplayDateTime(dateObj) {
    if (!dateObj || isNaN(dateObj.getTime())) return '-';
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    return `${dateObj.getDate()} ${months[dateObj.getMonth()]} ${dateObj.getFullYear()}, ${String(dateObj.getHours()).padStart(2, '0')}:${String(dateObj.getMinutes()).padStart(2, '0')}`;
}

// Tampilkan waktu dari kolom timestamptz server. Kalau yang tersimpan masih teks lama
// (format "29 Nov 2026, 14:35"), tampilkan apa adanya supaya tidak jadi "Invalid Date".
function formatTimestampOrRaw(value, fallback = 'Baru saja') {
    if (!value) return fallback;
    const parsed = new Date(value);
    return isNaN(parsed.getTime()) ? String(value) : formatDisplayDateTime(parsed);
}

function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

// ==================== MARKETPLACE (READY STOCK) ====================
// Customer memesan produk -> RPC create_marketplace_order membuat tagihan PCQ-MKT-...,
// lalu pembayaran memakai alur Cek Tagihan yang sudah ada (QRIS/transfer + bukti bayar).
// Produk yang boleh dilihat (customer hanya melihat yang aktif; admin melihat semua).
function getMarketBaseProducts() {
    return state.user ? state.products : state.products.filter(p => p.is_active);
}

function getMarketCategories() {
    const categories = getMarketBaseProducts()
        .map(p => (p.category || '').trim())
        .filter(Boolean);
    return [...new Set(categories)].sort((a, b) => a.localeCompare(b, 'id'));
}

// Daftar semua foto produk: cover (image_url) + galeri (image_urls), tanpa duplikat.
function getProductImages(product) {
    if (!product) return [];
    const list = [product.image_url, ...(Array.isArray(product.image_urls) ? product.image_urls : [])];
    return [...new Set(list.map(safeHttpUrl).filter(Boolean))];
}

// Rentang harga untuk filter katalog. Angka dalam rupiah.
const MARKET_PRICE_RANGES = {
    'ALL': null,
    'under-100': { min: 0, max: 100000 },
    '100-300': { min: 100000, max: 300000 },
    '300-700': { min: 300000, max: 700000 },
    'over-700': { min: 700000, max: Infinity }
};

function getVisibleProducts() {
    const keyword = (state.marketSearch || '').trim().toLowerCase();
    let list = getMarketBaseProducts();

    // Filter "Disimpan": hanya produk yang ada di wishlist akun yang login.
    if (state.marketWishlistOnly) {
        const saved = new Set(state.wishlist || []);
        list = list.filter(p => saved.has(p.id));
    }

    if (state.marketCategory !== 'ALL') {
        list = list.filter(p => (p.category || '').trim() === state.marketCategory);
    }

    // Filter negara asal (kolom origin_country di tabel products).
    if (state.marketCountry !== 'ALL') {
        list = list.filter(p => (p.origin_country || '').trim() === state.marketCountry);
    }

    // Filter rentang harga produk.
    const range = MARKET_PRICE_RANGES[state.marketPriceRange];
    if (range) {
        list = list.filter(p => {
            const value = Number(p.price) || 0;
            return value >= range.min && value < range.max;
        });
    }

    if (keyword) {
        list = list.filter(p =>
            `${p.name || ''} ${p.category || ''} ${p.description || ''}`.toLowerCase().includes(keyword)
        );
    }

    const sorted = list.slice();
    switch (state.marketSort) {
        case 'price_asc':  sorted.sort((a, b) => Number(a.price) - Number(b.price)); break;
        case 'price_desc': sorted.sort((a, b) => Number(b.price) - Number(a.price)); break;
        case 'sold':       sorted.sort((a, b) => (Number(b.sold_count) || 0) - (Number(a.sold_count) || 0)); break;
        default:           sorted.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    }
    return sorted;
}

function handleMarketSearchInput(value) {
    state.marketSearch = value;
    renderMarketplace();
}

function handleMarketSortChange(value) {
    state.marketSort = value;
    renderMarketplace();
}

function setMarketCategory(category) {
    state.marketCategory = category;
    renderMarketplace();
}

function setMarketCountry(country) {
    state.marketCountry = country;
    renderMarketplace();
}

function handleMarketPriceFilterChange(value) {
    state.marketPriceRange = MARKET_PRICE_RANGES[value] === undefined ? 'ALL' : value;
    renderMarketplace();
}

// Chip negara asal, dibangun dari produk yang punya kolom origin_country.
function renderMarketCountries() {
    const wrap = document.getElementById('market-countries-wrap');
    const container = document.getElementById('market-countries');
    if (!wrap || !container) return;

    const countries = [...new Set(getMarketBaseProducts()
        .map(p => (p.origin_country || '').trim())
        .filter(Boolean))].sort((a, b) => a.localeCompare(b, 'id'));

    if (state.marketCountry !== 'ALL' && !countries.includes(state.marketCountry)) {
        state.marketCountry = 'ALL';
    }

    wrap.classList.toggle('hidden', countries.length === 0);
    if (countries.length === 0) return;

    const chips = [{ key: 'ALL', label: 'Semua negara' }, ...countries.map(c => ({ key: c, label: c }))];
    container.innerHTML = chips.map(chip => {
        const active = state.marketCountry === chip.key;
        const style = active
            ? 'bg-lilac-600 text-white border-lilac-600 shadow-sm'
            : 'bg-white text-slate-600 border-slate-200 hover:border-lilac-300 hover:bg-lilac-50';
        return `<button type="button" data-market-country="${escapeHtml(chip.key)}" class="${style} px-3.5 py-2 rounded-full border-2 text-[11px] font-extrabold transition whitespace-nowrap">${escapeHtml(chip.label)}</button>`;
    }).join('');
}

// Chip kategori dibangun dari data produk, jadi admin tidak perlu mengurus daftar kategori terpisah.
function renderMarketCategories() {
    const wrap = document.getElementById('market-categories-wrap');
    const container = document.getElementById('market-categories');
    if (!wrap || !container) return;

    const categories = getMarketCategories();
    if (state.marketCategory !== 'ALL' && !categories.includes(state.marketCategory)) {
        state.marketCategory = 'ALL';
    }

    const chips = [{ key: 'ALL', label: 'Semua' }, ...categories.map(c => ({ key: c, label: c }))];
    wrap.classList.toggle('hidden', chips.length <= 1);

    container.innerHTML = chips.map(chip => {
        const active = state.marketCategory === chip.key;
        const style = active
            ? 'bg-orange-500 text-white border-orange-500 shadow-sm'
            : 'bg-white text-slate-600 border-slate-200 hover:border-orange-300 hover:bg-orange-50';
        return `<button type="button" data-market-category="${escapeHtml(chip.key)}" class="${style} px-3.5 sm:px-4 py-2 rounded-full border-2 text-[11px] sm:text-sm font-extrabold transition whitespace-nowrap">${escapeHtml(chip.label)}</button>`;
    }).join('');
}

// Kartu ringkas untuk baris rekomendasi (dipakai customer & admin).
function marketCardHtml(product, compact = false) {
    const image = safeHttpUrl(product.image_url);
    const stock = Number(product.stock) || 0;
    const soldOut = Boolean(product.is_sold_out) || stock <= 0;
    const showStock = product.show_stock !== false;
    const sold = Number(product.sold_count) || 0;
    const price = Number(product.price) || 0;
    const originalPrice = Number(product.original_price) || 0;
    const hasDiscount = originalPrice > price && price > 0;
    const discountPercent = hasDiscount ? Math.max(1, Math.round((1 - price / originalPrice) * 100)) : 0;

    const media = image
        ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(product.name)}" loading="lazy" class="w-full ${compact ? 'h-32 sm:h-36' : 'h-40'} object-cover">`
        : `<div class="w-full ${compact ? 'h-32 sm:h-36' : 'h-40'} flex items-center justify-center text-lilac-300 bg-lilac-50"><i data-lucide="image-off" class="w-8 h-8"></i></div>`;

    const action = state.user
        ? `<button type="button" onclick="openProductModal('${product.id}')" class="text-[11px] font-extrabold text-slate-500 hover:text-slate-700 shrink-0">Edit</button>`
        : soldOut
            ? `<span class="text-[11px] font-extrabold text-rose-500 shrink-0">Sold Out</span>`
            : `<button type="button" onclick="openCheckoutModal('${product.id}')" class="text-[11px] font-extrabold text-orange-600 hover:text-orange-700 shrink-0">Beli</button>`;

    const wishlisted = (state.wishlist || []).includes(product.id);
    const heartButton = state.user
        ? ''
        : `<button type="button" onclick="toggleWishlist('${product.id}')" title="${wishlisted ? 'Hapus dari simpanan' : 'Simpan produk'}" class="shrink-0 p-1 rounded-lg ${wishlisted ? 'text-rose-500 bg-rose-50' : 'text-slate-300 hover:text-rose-500'} transition"><i data-lucide="heart" class="w-3.5 h-3.5"></i></button>`;

    return `
        <div class="snap-start shrink-0 w-36 sm:w-44 clean-card rounded-2xl overflow-hidden flex flex-col">
            <div class="relative bg-lilac-50">
                ${media}
                ${soldOut ? '<span class="absolute top-2 left-2 px-2 py-0.5 rounded-full bg-rose-600 text-white border border-rose-700 text-[10px] font-extrabold uppercase tracking-wide">Sold Out</span>' : ''}
                ${hasDiscount ? `<span class="absolute top-2 right-2 px-1.5 py-0.5 rounded-full bg-orange-600 text-white text-[9px] font-extrabold shadow-sm">-${discountPercent}%</span>` : ''}
            </div>
            <div class="p-2.5 flex-1 flex flex-col gap-1">
                <h3 class="font-bold text-[11px] sm:text-xs text-slate-800 leading-snug line-clamp-2">${escapeHtml(product.name)}</h3>
                <div class="mt-auto pt-1 flex items-center justify-between gap-1">
                    <div class="min-w-0">
                        <span class="font-display font-black text-xs sm:text-sm text-orange-600">${formatRupiah(product.price)}</span>
                        ${hasDiscount ? `<span class="block text-[9px] sm:text-[10px] text-slate-400 line-through leading-none">${formatRupiah(originalPrice)}</span>` : ''}
                    </div>
                    <div class="flex items-center gap-1 shrink-0">
                        ${heartButton}
                        ${action}
                    </div>
                </div>
                <span class="text-[10px] text-slate-400 font-semibold">${sold} terjual${showStock && !soldOut ? ` · Stok ${stock}` : ''}</span>
            </div>
        </div>`;
}

const SECTION_SORT_LABELS = {
    manual: 'Sesuai urutan saya',
    sold: 'Terjual terbanyak',
    price_asc: 'Harga termurah',
    newest: 'Produk terbaru'
};

let sectionDraft = null;

function getSectionsSorted() {
    return (state.marketSections || [])
        .slice()
        .sort((a, b) => (Number(a.display_order) || 0) - (Number(b.display_order) || 0));
}

function getSectionItems(sectionId) {
    return (state.marketSectionItems || [])
        .filter(item => item.section_id === sectionId)
        .sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0));
}

// Produk pada satu baris: hanya yang dipilih admin, urut sesuai sort_mode.
function getSectionProducts(section) {
    const byId = new Map(getMarketBaseProducts().map(p => [p.id, p]));
    const items = getSectionItems(section.id);
    const positions = new Map(items.map((item, index) => [item.product_id, index]));

    const selected = items.map(item => byId.get(item.product_id)).filter(Boolean);
    const mode = section.sort_mode || 'manual';

    if (mode === 'sold') {
        selected.sort((a, b) => (Number(b.sold_count) || 0) - (Number(a.sold_count) || 0));
    } else if (mode === 'price_asc') {
        selected.sort((a, b) => Number(a.price) - Number(b.price));
    } else if (mode === 'newest') {
        selected.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    } else {
        selected.sort((a, b) => (positions.get(a.id) ?? 0) - (positions.get(b.id) ?? 0));
    }

    return selected.slice(0, Math.max(1, Number(section.max_items) || 8));
}

// Semua baris aktif dirender berurutan; baris kosong otomatis tidak tampil.
function renderMarketFeatured() {
    const container = document.getElementById('market-featured');
    if (!container) return;

    container.innerHTML = getSectionsSorted()
        .filter(section => section.is_active)
        .map(section => {
            const products = getSectionProducts(section);
            if (products.length === 0) return '';

            return `
                <section>
                    <div class="flex items-end justify-between gap-3 mb-3">
                        <div class="min-w-0">
                            <h2 class="font-display font-black text-lg sm:text-2xl text-slate-800">${escapeHtml(section.title || '')}</h2>
                            ${section.subtitle ? `<p class="text-[11px] sm:text-sm text-slate-500 font-medium">${escapeHtml(section.subtitle)}</p>` : ''}
                        </div>
                        <button type="button" data-market-see-all class="text-xs sm:text-sm font-extrabold text-orange-600 hover:text-orange-700 shrink-0 transition">Lihat semua</button>
                    </div>
                    <div class="flex gap-3 sm:gap-4 overflow-x-auto pb-2 snap-x">
                        ${products.map(p => marketCardHtml(p, true)).join('')}
                    </div>
                </section>`;
        })
        .join('');

    lucide.createIcons();
}

// ---------- Admin: kelola baris rekomendasi ----------

function openSectionManagerModal() {
    if (!state.user) return;
    renderSectionManagerList();
    openModal('section-manager-modal');
}

function renderSectionManagerList() {
    const list = document.getElementById('section-manager-list');
    if (!list) return;

    const sections = getSectionsSorted();

    if (sections.length === 0) {
        list.innerHTML = `<p class="text-xs text-slate-400 font-medium text-center py-4">Belum ada baris. Klik "Tambah Section" untuk membuat baris pertama.</p>`;
        return;
    }

    list.innerHTML = sections.map((section, index) => {
        const count = getSectionItems(section.id).length;
        const meta = [
            `${count} produk`,
            SECTION_SORT_LABELS[section.sort_mode] || SECTION_SORT_LABELS.manual,
            section.is_active ? null : 'Disembunyikan',
            count === 0 ? 'tidak tampil (kosong)' : null
        ].filter(Boolean).join(' • ');

        return `
            <div class="flex items-center gap-2 p-2.5 rounded-2xl border-2 border-slate-200 bg-white">
                <div class="flex flex-col gap-1 shrink-0">
                    <button type="button" data-section-move="up" data-section-id="${escapeHtml(section.id)}" ${index === 0 ? 'disabled' : ''} class="w-6 h-6 rounded-lg bg-slate-100 text-slate-600 text-[11px] font-black disabled:opacity-30">↑</button>
                    <button type="button" data-section-move="down" data-section-id="${escapeHtml(section.id)}" ${index === sections.length - 1 ? 'disabled' : ''} class="w-6 h-6 rounded-lg bg-slate-100 text-slate-600 text-[11px] font-black disabled:opacity-30">↓</button>
                </div>
                <div class="min-w-0 flex-1">
                    <p class="font-extrabold text-xs sm:text-sm text-slate-800 truncate">${escapeHtml(section.title || '(tanpa judul)')}</p>
                    <p class="text-[10px] sm:text-[11px] text-slate-400 font-semibold truncate">${escapeHtml(meta)}</p>
                </div>
                <button type="button" data-section-edit="${escapeHtml(section.id)}" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-[11px] font-extrabold shrink-0">Edit</button>
                <button type="button" data-delete-type="market_section" data-delete-id="${escapeHtml(section.id)}" data-delete-label="${escapeHtml(section.title || 'baris ini')}" class="px-2.5 py-1.5 rounded-xl bg-rose-50 border border-rose-200 hover:bg-rose-100 text-rose-700 text-[11px] font-extrabold shrink-0">Hapus</button>
            </div>`;
    }).join('');

    lucide.createIcons();
}

async function moveSection(sectionId, direction) {
    if (!state.user || !sb) return;

    const sections = getSectionsSorted();
    const index = sections.findIndex(section => section.id === sectionId);
    const target = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= sections.length) return;

    [sections[index], sections[target]] = [sections[target], sections[index]];

    // Tulis ulang seluruh urutan (1..n) supaya tidak terjebak di display_order yang sama.
    const results = await Promise.all(sections.map((section, position) =>
        sb.from('market_sections').update({ display_order: position + 1 }).eq('id', section.id)
    ));

    if (results.some(result => result.error)) {
        showToast('Gagal mengubah urutan baris.', 'error');
        return;
    }

    await fetchAllData();
    renderSectionManagerList();
}

function openSectionEditorModal(sectionId) {
    if (!state.user) return;

    const section = sectionId ? getSectionsSorted().find(item => item.id === sectionId) : null;

    sectionDraft = {
        id: section ? section.id : null,
        items: section ? getSectionItems(section.id).map(item => item.product_id) : []
    };

    const heading = document.getElementById('section-editor-heading');
    if (heading) heading.textContent = section ? 'Edit Baris Rekomendasi' : 'Baris Rekomendasi Baru';

    document.getElementById('section-title-input').value = section ? (section.title || '') : '';
    document.getElementById('section-subtitle-input').value = section ? (section.subtitle || '') : '';
    document.getElementById('section-sort-input').value = section ? (section.sort_mode || 'manual') : 'manual';
    document.getElementById('section-max-input').value = section ? (Number(section.max_items) || 8) : 8;
    document.getElementById('section-active-input').checked = section ? Boolean(section.is_active) : true;
    document.getElementById('section-product-search').value = '';

    renderSectionEditorLists();
    openModal('section-editor-modal');
}

function closeSectionEditor() {
    sectionDraft = null;
    closeModal('section-editor-modal');
}

function renderSectionEditorLists() {
    if (!sectionDraft) return;

    const selectedList = document.getElementById('section-selected-list');
    const pickerList = document.getElementById('section-picker-list');
    if (!selectedList || !pickerList) return;

    const products = state.products || [];
    const byId = new Map(products.map(product => [product.id, product]));

    const selectedHtml = sectionDraft.items.map((productId, index) => {
        const product = byId.get(productId);
        if (!product) return '';

        return `
            <div class="flex items-center gap-2 p-2 rounded-xl bg-white border border-slate-200">
                <span class="text-[10px] font-black text-slate-400 w-3 shrink-0">${index + 1}</span>
                <span class="min-w-0 flex-1 text-[11px] font-bold text-slate-700 truncate">${escapeHtml(product.name)}</span>
                <button type="button" data-section-item-move="up" data-item-index="${index}" ${index === 0 ? 'disabled' : ''} class="w-6 h-6 rounded-lg bg-slate-100 text-[10px] font-black text-slate-600 disabled:opacity-30 shrink-0">↑</button>
                <button type="button" data-section-item-move="down" data-item-index="${index}" ${index === sectionDraft.items.length - 1 ? 'disabled' : ''} class="w-6 h-6 rounded-lg bg-slate-100 text-[10px] font-black text-slate-600 disabled:opacity-30 shrink-0">↓</button>
                <button type="button" data-section-item-remove="${index}" class="w-6 h-6 rounded-lg bg-rose-50 text-[11px] font-black text-rose-600 shrink-0">×</button>
            </div>`;
    }).join('');

    selectedList.innerHTML = selectedHtml || `<p class="text-[11px] text-slate-400 font-medium">Belum ada produk dipilih.</p>`;

    const keyword = (document.getElementById('section-product-search')?.value || '').trim().toLowerCase();
    const available = products.filter(product =>
        !sectionDraft.items.includes(product.id) &&
        (!keyword || (product.name || '').toLowerCase().includes(keyword))
    );

    if (available.length === 0) {
        pickerList.innerHTML = `<p class="text-[11px] text-slate-400 font-medium">${products.length === 0 ? 'Belum ada produk. Tambahkan produk dulu di panel admin.' : 'Tidak ada produk lain yang bisa ditambahkan.'}</p>`;
        return;
    }

    pickerList.innerHTML = available.map(product => `
        <button type="button" data-section-item-add="${escapeHtml(product.id)}" class="w-full flex items-center gap-2 p-2 rounded-xl bg-white border border-slate-200 hover:border-orange-300 hover:bg-orange-50 text-left transition">
            <span class="min-w-0 flex-1 text-[11px] font-bold text-slate-700 truncate">${escapeHtml(product.name)}</span>
            <span class="text-[10px] font-extrabold text-slate-400 shrink-0">${formatRupiah(product.price)}</span>
            <span class="text-sm font-black text-orange-500 shrink-0">+</span>
        </button>`).join('');
}

function addSectionItem(productId) {
    if (!sectionDraft || !productId) return;
    if (sectionDraft.items.includes(productId)) return;
    sectionDraft.items.push(productId);
    renderSectionEditorLists();
}

function removeSectionItem(index) {
    if (!sectionDraft || index < 0 || index >= sectionDraft.items.length) return;
    sectionDraft.items.splice(index, 1);
    renderSectionEditorLists();
}

function moveSectionItem(index, direction) {
    if (!sectionDraft) return;

    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= sectionDraft.items.length) return;

    [sectionDraft.items[index], sectionDraft.items[target]] = [sectionDraft.items[target], sectionDraft.items[index]];
    renderSectionEditorLists();
}

async function handleSaveSection(e) {
    e.preventDefault();
    if (!state.user || !sb) return;

    const title = document.getElementById('section-title-input').value.trim();
    if (!title) {
        showToast('Judul baris wajib diisi.', 'error');
        return;
    }

    const saveBtn = document.getElementById('section-save-btn');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';

    try {
        const payload = {
            title,
            subtitle: document.getElementById('section-subtitle-input').value.trim(),
            sort_mode: document.getElementById('section-sort-input').value,
            max_items: Math.min(48, Math.max(1, Math.floor(Number(document.getElementById('section-max-input').value) || 8))),
            is_active: document.getElementById('section-active-input').checked
        };

        let sectionId = sectionDraft ? sectionDraft.id : null;

        if (sectionId) {
            const { error } = await sb.from('market_sections').update(payload).eq('id', sectionId);
            if (error) throw error;
        } else {
            const nextOrder = getSectionsSorted().reduce((max, section) => Math.max(max, Number(section.display_order) || 0), 0) + 1;
            const { data, error } = await sb.from('market_sections')
                .insert([{ ...payload, display_order: nextOrder }])
                .select()
                .single();
            if (error) throw error;
            sectionId = data.id;
        }

        // Susunan produk ditulis ulang supaya posisi sesuai urutan di editor.
        const { error: clearError } = await sb.from('market_section_products').delete().eq('section_id', sectionId);
        if (clearError) throw clearError;

        const items = sectionDraft ? sectionDraft.items : [];
        if (items.length > 0) {
            const rows = items.map((productId, position) => ({ section_id: sectionId, product_id: productId, position }));
            const { error: insertError } = await sb.from('market_section_products').insert(rows);
            if (insertError) throw insertError;
        }

        sectionDraft = null;
        closeModal('section-editor-modal');
        await fetchAllData();
        renderSectionManagerList();
        showToast('Baris rekomendasi disimpan!');
    } catch (err) {
        console.error('Simpan baris rekomendasi error:', err);
        showToast(err?.message || 'Gagal menyimpan baris rekomendasi.', 'error');
    } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Simpan';
    }
}

// ==================== VARIAN PRODUK ====================
// Satu produk bisa punya beberapa varian (mis. per member) dengan harga & stok sendiri.
// Produk tanpa varian tetap memakai harga/stok di tabel products.
function getProductVariants(productId) {
    return state.productVariants
        .filter(v => v.product_id === productId && v.is_active !== false)
        .sort((a, b) => (Number(a.display_order) || 0) - (Number(b.display_order) || 0));
}

function getProductVariant(variantId) {
    return state.productVariants.find(v => v.id === variantId) || null;
}

function hasProductVariants(product) {
    return Boolean(product) && getProductVariants(product.id).length > 0;
}

function renderMarketplace() {
    const grid = document.getElementById('product-grid');
    const emptyState = document.getElementById('product-empty');
    const adminPanel = document.getElementById('market-admin-panel');
    if (!grid || !emptyState || !adminPanel) return;

    adminPanel.classList.toggle('hidden', !state.user);
    renderMarketCategories();
    renderMarketCountries();
    renderCartBadge();

    const products = getVisibleProducts();
    emptyState.classList.toggle('hidden', products.length > 0);
    renderMarketFeatured();

    const totalLabel = document.getElementById('market-total-label');
    if (totalLabel) totalLabel.textContent = `${products.length} produk lagi dibuka`;

    const emptyTitle = document.getElementById('product-empty-title');
    const emptyDesc = document.getElementById('product-empty-desc');
    if (emptyTitle && emptyDesc) {
        const isFiltered = state.marketCategory !== 'ALL' || state.marketCountry !== 'ALL' || state.marketPriceRange !== 'ALL' || Boolean((state.marketSearch || '').trim());
        emptyTitle.textContent = isFiltered
            ? 'Tidak ada produk yang cocok'
            : 'Belum ada produk ready stock';
        emptyDesc.textContent = isFiltered
            ? 'Coba longgarkan filter harga/negara, hapus kata kunci, atau kembali ke "Semua".'
            : 'Pantau terus halaman ini, atau cek update di LINE/X admin ya ✨';
    }

    grid.innerHTML = products.map(product => {
        const image = safeHttpUrl(product.image_url);
        const stock = Number(product.stock) || 0;
        const soldOut = Boolean(product.is_sold_out) || stock <= 0;
        const showStock = product.show_stock !== false;
        const nonaktif = !product.is_active;

        const media = image
            ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(product.name)}" loading="lazy" class="w-full h-44 sm:h-52 object-cover">`
            : `<div class="w-full h-44 sm:h-52 flex flex-col items-center justify-center gap-2 text-lilac-300 bg-lilac-50"><i data-lucide="image-off" class="w-9 h-9"></i><span class="text-[11px] font-bold">Tanpa foto</span></div>`;

        const category = (product.category || '').trim();
        const variants = getProductVariants(product.id);

        const badges = [
            category ? `<span class="px-2.5 py-1 rounded-full bg-white/90 text-slate-600 border border-slate-200 text-[11px] font-extrabold">${escapeHtml(category)}</span>` : '',
            variants.length > 0 ? `<span class="px-2.5 py-1 rounded-full bg-lilac-50 text-lilac-600 border border-lilac-200 text-[11px] font-extrabold">${variants.length} varian</span>` : '',
            soldOut
                ? '<span class="px-2.5 py-1 rounded-full bg-rose-600 text-white border border-rose-700 text-[11px] font-extrabold uppercase tracking-wide">Sold Out</span>'
                : (showStock
                    ? `<span class="px-2.5 py-1 rounded-full bg-tosca-100 text-tosca-600 border border-tosca-200 text-[11px] font-extrabold">Stok ${stock}</span>`
                    : ''),
            (showStock && !soldOut && stock === 1)
                ? '<span class="px-2.5 py-1 rounded-full bg-amber-100 text-amber-700 border border-amber-200 text-[11px] font-extrabold">Sisa 1</span>'
                : '',
            nonaktif ? '<span class="px-2.5 py-1 rounded-full bg-slate-200 text-slate-600 border border-slate-300 text-[11px] font-extrabold">Nonaktif</span>' : ''
        ].join('');

        const action = state.user
            ? `<div class="flex flex-wrap items-center gap-1.5">
                    <button type="button" onclick="openProductModal('${product.id}')" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-[11px] font-extrabold transition">Edit</button>
                    <button type="button" onclick="toggleProductSoldOut('${product.id}')" class="px-2.5 py-1.5 rounded-xl ${product.is_sold_out ? 'bg-rose-600 border border-rose-700 text-white' : 'bg-white border border-slate-200 hover:bg-slate-50 text-slate-700'} text-[11px] font-extrabold transition">${product.is_sold_out ? 'Batalkan Sold Out' : 'Tandai Sold Out'}</button>
                    <button type="button" onclick="toggleProductActive('${product.id}')" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-[11px] font-extrabold transition">${nonaktif ? 'Aktifkan' : 'Sembunyikan'}</button>
                    <button type="button" data-delete-type="product" data-delete-id="${escapeHtml(product.id)}" data-delete-label="${escapeHtml(product.name)}" class="px-2.5 py-1.5 rounded-xl bg-rose-50 border border-rose-200 hover:bg-rose-100 text-rose-700 text-[11px] font-extrabold transition">Hapus</button>
                </div>`
            : `<div class="flex items-center gap-2 w-full sm:w-auto">
                    <button type="button" onclick="addToCart('${product.id}')" ${soldOut ? 'disabled' : ''} class="flex-1 sm:flex-none px-3 py-2.5 rounded-2xl ${soldOut ? 'bg-slate-200 text-slate-400 cursor-not-allowed' : 'bg-white border-2 border-orange-200 hover:bg-orange-50 text-orange-700'} text-xs font-extrabold flex items-center justify-center gap-1.5 transition">
                        <i data-lucide="shopping-cart" class="w-3.5 h-3.5"></i>
                        <span>Keranjang</span>
                    </button>
                    <button type="button" onclick="openCheckoutModal('${product.id}')" ${soldOut ? 'disabled' : ''} class="flex-1 sm:flex-none px-3.5 py-2.5 rounded-2xl ${soldOut ? 'bg-slate-200 text-slate-400 cursor-not-allowed' : 'bg-gradient-to-r from-orange-500 to-rose-500 hover:from-orange-600 hover:to-rose-600 text-white shadow-sm'} text-xs font-extrabold flex items-center justify-center gap-1.5 transition">
                        <i data-lucide="${soldOut ? 'ban' : 'shopping-bag'}" class="w-3.5 h-3.5"></i>
                        <span>${soldOut ? 'Sold Out' : 'Beli'}</span>
                    </button>
                </div>`;

        return `
            <article class="clean-card rounded-3xl overflow-hidden flex flex-col ${nonaktif ? 'opacity-70 border-dashed' : ''}">
                <div class="relative bg-lilac-50 cursor-pointer" onclick="openProductDetail('${product.id}')">
                    ${media}
                    <div class="absolute top-2.5 left-2.5 flex flex-wrap gap-1.5">${badges}</div>
                </div>
                <div class="p-4 sm:p-5 flex-1 flex flex-col gap-2">
                    <h3 class="font-display font-black text-base sm:text-lg text-slate-800 leading-snug">${escapeHtml(product.name)}</h3>
                    ${product.description ? `<p class="text-xs sm:text-sm text-slate-500 leading-relaxed whitespace-pre-line">${escapeHtml(product.description)}</p>` : ''}
                    <div class="mt-auto pt-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
                        <span class="font-display font-black text-lg text-orange-600">${variants.length > 0 ? `<span class="block text-[10px] font-bold uppercase tracking-wider text-slate-400">Mulai dari</span>` : ''}${formatRupiah(product.price)}</span>
                        ${action}
                    </div>
                </div>
            </article>`;
    }).join('');

    lucide.createIcons();
}

// ==================== VARIAN PRODUK (ADMIN) ====================
// Baris varian di form produk. Disimpan ke tabel product_variants saat produk disimpan.
function renderProductVariantRows(variants) {
    const wrap = document.getElementById('product-variant-rows');
    if (!wrap) return;

    wrap.innerHTML = '';
    (variants || []).forEach(variant => addProductVariantRow(variant));
    updateProductVariantSummary();
}

function addProductVariantRow(variant) {
    const wrap = document.getElementById('product-variant-rows');
    if (!wrap) return;

    const row = document.createElement('div');
    row.className = 'flex items-center gap-1.5';
    row.dataset.variantId = variant?.id || '';
    row.innerHTML = `
        <input type="text" data-variant-name maxlength="80" placeholder="Nama varian (mis. JIYU SET)" value="${escapeHtml(variant?.name || '')}" class="flex-1 min-w-0 px-3 py-2 rounded-xl bg-white border border-orange-200 focus:border-orange-500 outline-none text-xs font-bold text-slate-800">
        <input type="number" data-variant-price min="0" step="500" placeholder="Harga" value="${variant ? Number(variant.price) : ''}" class="w-24 px-2.5 py-2 rounded-xl bg-white border border-orange-200 focus:border-orange-500 outline-none text-xs font-extrabold text-slate-800">
        <input type="number" data-variant-stock min="0" step="1" placeholder="Stok" value="${variant ? Number(variant.stock) : ''}" class="w-16 px-2.5 py-2 rounded-xl bg-white border border-orange-200 focus:border-orange-500 outline-none text-xs font-extrabold text-slate-800">
        <button type="button" data-variant-remove class="w-8 h-8 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-600 text-xs font-black shrink-0 transition">✕</button>`;

    wrap.appendChild(row);
    updateProductVariantSummary();
}

function updateProductVariantSummary() {
    const note = document.getElementById('product-variant-note');
    if (!note) return;

    const count = document.querySelectorAll('#product-variant-rows > div').length;
    note.textContent = count > 0
        ? `${count} varian. Harga produk = varian termurah, stok produk = total stok semua varian.`
        : 'Kosongkan kalau produk ini tidak punya varian.';
}

function collectProductVariantRows() {
    return Array.from(document.querySelectorAll('#product-variant-rows > div'))
        .map(row => ({
            id: row.dataset.variantId || null,
            name: (row.querySelector('[data-variant-name]')?.value || '').trim(),
            price: Math.max(0, Number(row.querySelector('[data-variant-price]')?.value) || 0),
            stock: Math.max(0, Math.floor(Number(row.querySelector('[data-variant-stock]')?.value) || 0))
        }))
        .filter(variant => variant.name !== '');
}

async function syncProductVariants(productId, draft) {
    const existing = state.productVariants.filter(v => v.product_id === productId);
    const keepIds = new Set(draft.filter(v => v.id).map(v => v.id));
    const removed = existing.filter(v => !keepIds.has(v.id)).map(v => v.id);

    if (removed.length > 0) {
        const { error } = await sb.from('product_variants').delete().in('id', removed);
        if (error) throw error;
    }

    for (let index = 0; index < draft.length; index += 1) {
        const variant = draft[index];
        const payload = {
            product_id: productId,
            name: variant.name,
            price: variant.price,
            stock: variant.stock,
            display_order: index + 1,
            is_active: true
        };

        const { error } = variant.id
            ? await sb.from('product_variants').update(payload).eq('id', variant.id)
            : await sb.from('product_variants').insert([payload]);

        if (error) throw error;
    }
}

function openProductModal(id) {
    if (!state.user) return;
    const product = id ? state.products.find(p => p.id === id) : null;

    state.productImageFiles = [];
    document.getElementById('product-modal-title').textContent = product ? 'Edit Produk' : 'Tambah Produk';
    document.getElementById('product-id-input').value = product ? product.id : '';
    document.getElementById('product-name-input').value = product ? product.name : '';
    document.getElementById('product-price-input').value = product ? Number(product.price) : '';
    const originalPriceInput = document.getElementById('product-original-price-input');
    if (originalPriceInput) originalPriceInput.value = product && Number(product.original_price) > 0 ? Number(product.original_price) : '';
    document.getElementById('product-stock-input').value = product ? Number(product.stock) : '';
    document.getElementById('product-category-input').value = product ? (product.category || '') : '';
    const originInput = document.getElementById('product-origin-input');
    if (originInput) originInput.value = product ? (product.origin_country || '') : '';
    document.getElementById('product-sold-input').value = product ? (Number(product.sold_count) || 0) : 0;
    document.getElementById('product-soldout-input').checked = product ? Boolean(product.is_sold_out) : false;
    document.getElementById('product-showstock-input').checked = product ? product.show_stock !== false : true;
    document.getElementById('product-desc-input').value = product ? (product.description || '') : '';
    document.getElementById('product-image-url-input').value = product ? (product.image_url || '') : '';
    document.getElementById('product-active-input').checked = product ? Boolean(product.is_active) : true;
    document.getElementById('product-images-input').value = '';
    renderProductImageFilesPreview();
    renderProductVariantRows(product ? state.productVariants.filter(v => v.product_id === product.id) : []);

    const existingWrap = document.getElementById('product-existing-thumbs');
    if (existingWrap) {
        const existingImages = product ? getProductImages(product) : [];
        existingWrap.innerHTML = existingImages
            .map(url => `<img src="${escapeHtml(url)}" alt="" class="w-full h-16 object-cover rounded-xl border border-slate-200">`)
            .join('');
        existingWrap.classList.toggle('hidden', existingImages.length === 0);
    }

    openModal('product-modal');
}

function handleProductImagesChange(e) {
    state.productImageFiles = Array.from(e.target.files || []).slice(0, 6);

    if (state.productImageFiles.length > 6) {
        showToast('Maksimal 6 foto per produk.', 'error');
    }

    renderProductImageFilesPreview();
}

function renderProductImageFilesPreview() {
    const wrap = document.getElementById('product-images-preview');
    if (!wrap) return;

    wrap.innerHTML = state.productImageFiles.map((file, index) => {
        const url = URL.createObjectURL(file);
        return `
            <div class="relative">
                <img src="${url}" alt="" class="w-full h-16 object-cover rounded-xl border border-slate-200">
                <span class="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-slate-900/70 text-white text-[9px] font-bold">${index === 0 ? 'Utama' : index + 1}</span>
            </div>`;
    }).join('');

    wrap.classList.toggle('hidden', state.productImageFiles.length === 0);
}

async function handleSaveProduct(e) {
    e.preventDefault();
    if (!state.user || !sb) return;

    const id = document.getElementById('product-id-input').value;
    const saveBtn = document.getElementById('product-save-btn');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';

    const existingProduct = id ? state.products.find(p => p.id === id) : null;

    try {
        let imageUrl = document.getElementById('product-image-url-input').value.trim();

        // Foto baru -> kompres lalu unggah semuanya ke folder products/ di bucket yang sama.
        const uploadedUrls = [];
        for (const file of state.productImageFiles) {
            const blob = await compressImageToBlob(file, 1200, 0.82);
            const suffix = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('');
            const path = `products/${Date.now()}-${suffix}.jpg`;
            const { error: uploadError } = await sb.storage
                .from(STORAGE_BUCKET)
                .upload(path, blob, { contentType: 'image/jpeg', upsert: false });
            if (uploadError) throw uploadError;
            uploadedUrls.push(sb.storage.from(STORAGE_BUCKET).getPublicUrl(path).data.publicUrl);
        }

        if (uploadedUrls.length > 0) {
            imageUrl = uploadedUrls[0];
        }

        const finalImages = uploadedUrls.length > 0
            ? uploadedUrls
            : getProductImages({ image_url: imageUrl, image_urls: existingProduct?.image_urls || [] });

        const payload = {
            name: document.getElementById('product-name-input').value.trim(),
            category: document.getElementById('product-category-input').value.trim(),
            origin_country: (document.getElementById('product-origin-input')?.value || '').trim(),
            description: document.getElementById('product-desc-input').value.trim(),
            price: Number(document.getElementById('product-price-input').value) || 0,
            original_price: Number(document.getElementById('product-original-price-input')?.value) || 0,
            stock: Math.max(0, Math.floor(Number(document.getElementById('product-stock-input').value) || 0)),
            sold_count: Math.max(0, Math.floor(Number(document.getElementById('product-sold-input').value) || 0)),
            is_sold_out: document.getElementById('product-soldout-input').checked,
            show_stock: document.getElementById('product-showstock-input').checked,
            image_url: imageUrl || null,
            image_urls: finalImages,
            is_active: document.getElementById('product-active-input').checked
        };

        const draftVariants = collectProductVariantRows();

        // Produk disimpan lebih dulu supaya varian baru punya product_id yang pasti.
        const { data: savedRow, error } = id
            ? await sb.from('products').update(payload).eq('id', id).select('id').single()
            : await sb.from('products').insert([payload]).select('id').single();

        if (error) throw error;

        const productId = savedRow?.id || id;
        if (productId) await syncProductVariants(productId, draftVariants);

        // Foto lama di storage ikut dibersihkan kalau sudah tidak dipakai lagi.
        if (existingProduct) {
            const keep = new Set([imageUrl, ...finalImages]);
            const stale = getProductImages(existingProduct).filter(url => !keep.has(url));
            if (stale.length > 0) await deleteStorageUrls(stale);
        }

        state.productImageFiles = [];
        closeModal('product-modal');
        await fetchAllData();
        showToast(id ? 'Produk diperbarui!' : 'Produk baru ditambahkan!');

        // Ada customer yang menunggu restock? Langsung tawarkan untuk mengabari.
        if (productId && getPendingRestock(productId).length > 0) openRestockNotify(productId);
    } catch (err) {
        console.error('Simpan produk error:', err);
        showToast(err?.message || 'Gagal menyimpan produk.', 'error');
    } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Simpan Produk';
    }
}

async function toggleProductActive(id) {
    if (!state.user || !sb) return;
    const product = state.products.find(p => p.id === id);
    if (!product) return;

    const { error } = await sb.from('products').update({ is_active: !product.is_active }).eq('id', id);
    if (error) {
        showToast('Gagal mengubah status produk.', 'error');
        return;
    }
    await fetchAllData();
    showToast(product.is_active ? 'Produk disembunyikan dari marketplace.' : 'Produk ditampilkan kembali.');
}

async function toggleProductSoldOut(id) {
    if (!state.user || !sb) return;

    const product = state.products.find(p => p.id === id);
    if (!product) return;

    // Stok 0 selalu sold out (dijaga juga oleh trigger database), jadi membatalkannya
    // hanya masuk akal setelah stok diisi ulang.
    if (product.is_sold_out && (Number(product.stock) || 0) <= 0) {
        showToast('Stok masih 0. Isi stok dulu supaya produk bisa tersedia lagi.', 'error');
        return;
    }

    const { error } = await sb.from('products').update({ is_sold_out: !product.is_sold_out }).eq('id', id);
    if (error) {
        showToast('Gagal mengubah status sold out.', 'error');
        return;
    }

    await fetchAllData();
    showToast(product.is_sold_out ? 'Produk kembali tersedia.' : 'Produk ditandai sold out.');
}

// ==================== DETAIL PRODUK ====================
function getDetailProduct() {
    return state.products.find(p => p.id === state.detailProductId) || null;
}

function openProductDetail(productId) {
    const product = state.products.find(p => p.id === productId);
    if (!product) return;

    state.detailProductId = productId;
    state.detailVariantId = null;   // mulai dari varian pertama yang masih ada stok
    renderProductDetail();
    openModal('product-detail-modal');
}

function setDetailImage(src) {
    const img = document.getElementById('detail-main-image');
    const placeholder = document.getElementById('detail-no-image');
    if (!img || !placeholder) return;

    if (src) {
        img.src = src;
        img.classList.remove('hidden');
        placeholder.classList.add('hidden');
    } else {
        img.src = '';
        img.classList.add('hidden');
        placeholder.classList.remove('hidden');
    }
}

function renderProductDetail() {
    const product = getDetailProduct();
    if (!product) return;

    const images = getProductImages(product);

    // Produk bervarian: harga & stok mengikuti varian yang dipilih.
    const variants = getProductVariants(product.id);
    const selectedVariant = variants.find(v => v.id === state.detailVariantId)
        || variants.find(v => (Number(v.stock) || 0) > 0)
        || variants[0]
        || null;
    if (selectedVariant) state.detailVariantId = selectedVariant.id;

    const unitPrice = selectedVariant ? (Number(selectedVariant.price) || 0) : (Number(product.price) || 0);
    const stock = selectedVariant ? (Number(selectedVariant.stock) || 0) : (Number(product.stock) || 0);
    const soldOut = selectedVariant
        ? stock <= 0
        : (Boolean(product.is_sold_out) || stock <= 0);
    const showStock = product.show_stock !== false;
    const category = (product.category || '').trim();

    setDetailImage(images[0] || '');

    const thumbsEl = document.getElementById('detail-thumbs');
    if (thumbsEl) {
        thumbsEl.innerHTML = images.length > 1
            ? images.map((url, index) => `<button type="button" onclick="setDetailImage('${escapeHtml(url)}')" class="shrink-0 w-14 h-14 rounded-xl overflow-hidden border-2 ${index === 0 ? 'border-orange-400' : 'border-transparent'} hover:border-orange-300 transition"><img src="${escapeHtml(url)}" alt="" class="w-full h-full object-cover"></button>`).join('')
            : '';
        thumbsEl.classList.toggle('hidden', images.length <= 1);
    }

    const soldOutBadge = document.getElementById('detail-soldout-badge');
    if (soldOutBadge) soldOutBadge.classList.toggle('hidden', !soldOut);

    const badgesEl = document.getElementById('detail-badges');
    if (badgesEl) {
        badgesEl.innerHTML = [
            category ? `<span class="px-2.5 py-1 rounded-full bg-slate-100 text-slate-600 border border-slate-200 text-[11px] font-extrabold">${escapeHtml(category)}</span>` : '',
            soldOut
                ? '<span class="px-2.5 py-1 rounded-full bg-rose-600 text-white text-[11px] font-extrabold uppercase">Sold Out</span>'
                : (showStock ? `<span class="px-2.5 py-1 rounded-full bg-tosca-100 text-tosca-600 border border-tosca-200 text-[11px] font-extrabold">Stok ${stock}</span>` : '')
        ].filter(Boolean).join('');
    }

    document.getElementById('detail-name').textContent = product.name || '';
    document.getElementById('detail-price').textContent = formatRupiah(unitPrice);
    renderDetailVariants(variants, selectedVariant, showStock);

    const descEl = document.getElementById('detail-desc');
    descEl.textContent = product.description || 'Tanpa deskripsi tambahan.';

    const metaParts = [`${Number(product.sold_count) || 0} terjual`];
    if (showStock && !soldOut) metaParts.push(`stok ${stock}`);
    document.getElementById('detail-meta').textContent = metaParts.join(' · ');

    const restockEl = document.getElementById('detail-restock');
    if (restockEl) restockEl.classList.toggle('hidden', !soldOut || Boolean(state.user));

    const buyBtn = document.getElementById('detail-buy-btn');
    const cartBtn = document.getElementById('detail-cart-btn');
    if (buyBtn) {
        buyBtn.disabled = soldOut;
        buyBtn.textContent = soldOut ? 'Sold Out' : 'Beli Sekarang';
        buyBtn.classList.toggle('opacity-40', soldOut);
        buyBtn.classList.toggle('cursor-not-allowed', soldOut);
    }
    if (cartBtn) {
        cartBtn.disabled = soldOut;
        cartBtn.classList.toggle('opacity-40', soldOut);
        cartBtn.classList.toggle('cursor-not-allowed', soldOut);
    }

    lucide.createIcons();
}

// Daftar pilihan varian di halaman detail produk (mirip pilihan varian marketplace).
function renderDetailVariants(variants, selectedVariant, showStock) {
    const wrap = document.getElementById('detail-variants');
    const list = document.getElementById('detail-variant-list');
    const countEl = document.getElementById('detail-variant-count');
    if (!wrap || !list) return;

    wrap.classList.toggle('hidden', variants.length === 0);
    if (countEl) countEl.textContent = variants.length > 0 ? `${variants.length} varian` : '';

    list.innerHTML = variants.map(variant => {
        const stock = Number(variant.stock) || 0;
        const selected = Boolean(selectedVariant) && variant.id === selectedVariant.id;
        const stockLabel = stock <= 0
            ? 'Habis'
            : (showStock ? (stock === 1 ? 'Sisa 1' : `Sisa ${stock}`) : 'Tersedia');

        return `
            <button type="button" data-variant-id="${escapeHtml(variant.id)}" class="w-full flex items-center gap-3 px-3.5 py-3 text-left transition ${selected ? 'bg-orange-50' : 'bg-white hover:bg-slate-50'} ${stock <= 0 ? 'opacity-55' : ''}">
                <span class="w-4 h-4 rounded-full border-2 ${selected ? 'border-orange-500' : 'border-slate-300'} flex items-center justify-center shrink-0">
                    ${selected ? '<span class="w-2 h-2 rounded-full bg-orange-500"></span>' : ''}
                </span>
                <span class="min-w-0 flex-1 text-xs font-bold text-slate-700 truncate">${escapeHtml(variant.name)}</span>
                <span class="text-right shrink-0">
                    <span class="block text-xs font-extrabold text-slate-800">${formatRupiah(variant.price)}</span>
                    <span class="block text-[11px] font-bold ${stock <= 0 ? 'text-rose-500' : 'text-tosca-600'}">${stockLabel}</span>
                </span>
            </button>`;
    }).join('');
}

function selectProductVariant(variantId) {
    if (!variantId || state.detailVariantId === variantId) return;
    state.detailVariantId = variantId;
    renderProductDetail();
}

function buyFromDetail() {
    const product = getDetailProduct();
    if (!product) return;
    closeModal('product-detail-modal');
    openCheckoutModal(product.id, state.detailVariantId);
}

function addToCartFromDetail() {
    const product = getDetailProduct();
    if (!product) return;
    addToCart(product.id, state.detailVariantId);
}

// Link produk bisa dibagikan (?page=market&produk=<id>) untuk jualan di LINE/X.
// Alamat dasar situs (SITE_URL, atau lokasi halaman saat ini kalau belum diisi).
function getSiteBase() {
    return String(typeof SITE_URL === 'string' ? SITE_URL : '').trim().replace(/\/+$/, '')
        || `${window.location.origin}${window.location.pathname.replace(/index\.html$/i, '').replace(/\/+$/, '')}`;
}

function getProductShareUrl(productId) {
    return `${getSiteBase()}/?page=market&produk=${encodeURIComponent(productId)}`;
}

function shareProduct() {
    const product = getDetailProduct();
    if (!product) return;
    copyText(getProductShareUrl(product.id), 'Link produk disalin — tinggal paste ke LINE/X!');
}

async function submitRestockRequest() {
    const product = getDetailProduct();
    if (!product || !sb) return;

    const input = document.getElementById('detail-restock-input');
    const contact = (input?.value || '').trim();
    if (!contact) {
        showToast('Isi LINE/WhatsApp kamu dulu ya.', 'error');
        input?.focus();
        return;
    }

    try {
        const { error } = await sb.rpc('request_restock', { p_product_id: product.id, p_contact: contact });
        if (error) throw error;
        if (input) input.value = '';
        showToast('Siap! Admin akan kabari kamu saat produk ini restock.');
    } catch (err) {
        console.error('Permintaan restock error:', err);
        showToast(err?.message || 'Gagal mengirim permintaan.', 'error');
    }
}

// ==================== KERANJANG ====================
const CART_STORAGE_KEY = 'piciquw_cart';

// Satu baris keranjang = produk + varian (produk tanpa varian: variant_id null).
function cartKey(productId, variantId) {
    return `${productId}::${variantId || ''}`;
}

function loadCart() {
    try {
        const raw = JSON.parse(localStorage.getItem(CART_STORAGE_KEY) || '[]');
        if (!Array.isArray(raw)) return [];
        return raw
            .filter(item => item && typeof item.product_id === 'string')
            .map(item => ({
                product_id: item.product_id,
                variant_id: (typeof item.variant_id === 'string' && item.variant_id) ? item.variant_id : null,
                qty: Math.min(10, Math.max(1, Math.floor(Number(item.qty) || 1)))
            }))
            .slice(0, 10);
    } catch (_) {
        return [];
    }
}

function saveCart() {
    try {
        localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(state.cart));
    } catch (_) {
        // Mode privat / storage penuh: keranjang tetap jalan di memori.
    }
    renderCartBadge();
}

// Hanya produk & varian yang masih ada dan aktif yang dihitung.
function getCartRows() {
    return state.cart
        .map(item => ({
            ...item,
            product: state.products.find(p => p.id === item.product_id),
            variant: item.variant_id ? getProductVariant(item.variant_id) : null
        }))
        .filter(row => row.product && row.product.is_active !== false)
        .filter(row => row.variant_id
            ? Boolean(row.variant) && row.variant.is_active !== false
            : !hasProductVariants(row.product));
}

function getCartRowPrice(row) {
    return Number(row.variant ? row.variant.price : row.product.price) || 0;
}

function getCartRowStock(row) {
    return Math.max(0, Number(row.variant ? row.variant.stock : row.product.stock) || 0);
}

function getCartRowLabel(row) {
    return row.variant ? `${row.product.name} — ${row.variant.name}` : row.product.name;
}

function pruneCart() {
    const rows = getCartRows();
    const clean = rows.map(row => ({
        product_id: row.product_id,
        variant_id: row.variant_id || null,
        qty: row.qty
    }));

    if (clean.length !== state.cart.length) {
        state.cart = clean;
        saveCart();
    }
}

function getCartTotal() {
    return getCartRows().reduce((sum, row) => sum + getCartRowPrice(row) * row.qty, 0);
}

function addToCart(productId, variantId = null) {
    if (state.user) return;

    if (!state.customer) {
        openCustomerAuth('login');
        showToast('Masuk atau daftar akun dulu, ya.', 'error');
        return;
    }

    const product = state.products.find(p => p.id === productId);
    if (!product) return;

    const variants = getProductVariants(productId);

    // Produk bervarian wajib dipilih variannya dulu di halaman detail.
    if (variants.length > 0 && !variantId) {
        openProductDetail(productId);
        showToast('Pilih varian dulu ya, lalu klik Keranjang lagi.');
        return;
    }

    const variant = variantId ? variants.find(v => v.id === variantId) : null;
    if (variantId && !variant) return;

    const stock = variant ? (Number(variant.stock) || 0) : (Number(product.stock) || 0);
    const soldOut = variant ? stock <= 0 : (product.is_sold_out || stock <= 0);

    if (soldOut) {
        showToast(variant ? `Varian "${variant.name}" sedang habis.` : 'Produk ini sedang sold out.', 'error');
        return;
    }

    const maxQty = Math.min(10, Math.max(1, stock));
    const key = cartKey(productId, variant ? variant.id : null);
    const existing = state.cart.find(item => cartKey(item.product_id, item.variant_id) === key);

    if (existing) {
        if (existing.qty >= maxQty) {
            showToast(`Jumlah di keranjang sudah mencapai batas stok (${maxQty}).`, 'error');
            return;
        }
        existing.qty += 1;
    } else {
        if (state.cart.length >= 10) {
            showToast('Keranjang maksimal 10 item per pesanan.', 'error');
            return;
        }
        state.cart.push({ product_id: productId, variant_id: variant ? variant.id : null, qty: 1 });
    }

    saveCart();
    showToast('Ditambahkan ke keranjang 🛒');
}

function changeCartQty(key, delta) {
    const row = state.cart.find(item => cartKey(item.product_id, item.variant_id) === key);
    if (!row) return;

    const cartRow = getCartRows().find(item => cartKey(item.product_id, item.variant_id) === key);
    const maxQty = Math.min(10, Math.max(1, cartRow ? getCartRowStock(cartRow) : 1));
    row.qty = Math.min(maxQty, Math.max(1, row.qty + delta));

    saveCart();
    renderCartModal();
}

function removeFromCart(key) {
    state.cart = state.cart.filter(item => cartKey(item.product_id, item.variant_id) !== key);
    saveCart();
    renderCartModal();
}

function renderCartBadge() {
    const badge = document.getElementById('market-cart-count');
    if (!badge) return;
    const count = state.cart.reduce((sum, item) => sum + item.qty, 0);
    const visible = count > 0 && !state.user && Boolean(state.customer);
    badge.textContent = String(count);
    badge.classList.toggle('hidden', !visible);
    badge.classList.toggle('flex', visible);
}

function openCartModal() {
    if (state.user) {
        showToast('Keranjang hanya untuk customer.', 'error');
        return;
    }
    if (!state.customer) {
        openCustomerAuth('login');
        showToast('Masuk atau daftar akun dulu untuk memesan.', 'error');
        return;
    }
    pruneCart();
    renderCartModal();
    openModal('cart-modal');
}

function renderCartModal() {
    const itemsEl = document.getElementById('cart-items');
    const emptyEl = document.getElementById('cart-empty');
    const totalEl = document.getElementById('cart-total');
    const checkoutBtn = document.getElementById('cart-checkout-btn');
    if (!itemsEl || !emptyEl || !totalEl) return;

    const rows = getCartRows();

    emptyEl.classList.toggle('hidden', rows.length > 0);
    itemsEl.classList.toggle('hidden', rows.length === 0);

    itemsEl.innerHTML = rows.map(row => {
        const { product, variant, qty } = row;
        const key = cartKey(row.product_id, row.variant_id);
        const maxQty = Math.min(10, Math.max(1, getCartRowStock(row)));
        const image = safeHttpUrl(product.image_url);

        return `
            <div class="flex items-center gap-2.5 p-2 rounded-2xl bg-white border border-slate-200">
                ${image
                    ? `<img src="${escapeHtml(image)}" alt="" class="w-12 h-12 rounded-xl object-cover bg-slate-100 shrink-0">`
                    : '<div class="w-12 h-12 rounded-xl bg-slate-100 shrink-0"></div>'}
                <div class="min-w-0 flex-1">
                    <p class="text-[11px] font-bold text-slate-800 truncate">${escapeHtml(product.name)}</p>
                    ${variant ? `<p class="text-[10px] font-bold text-slate-400 truncate">${escapeHtml(variant.name)}</p>` : ''}
                    <p class="text-[11px] font-extrabold text-orange-600">${formatRupiah(getCartRowPrice(row))}</p>
                </div>
                <div class="flex items-center gap-1 shrink-0">
                    <button type="button" onclick="changeCartQty('${key}', -1)" class="w-6 h-6 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-xs font-black">−</button>
                    <span class="w-6 text-center text-xs font-extrabold text-slate-700">${qty}</span>
                    <button type="button" onclick="changeCartQty('${key}', 1)" ${qty >= maxQty ? 'disabled' : ''} class="w-6 h-6 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-xs font-black disabled:opacity-30">+</button>
                </div>
                <button type="button" onclick="removeFromCart('${key}')" class="w-6 h-6 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-600 text-[11px] font-black shrink-0">✕</button>
            </div>`;
    }).join('');

    totalEl.textContent = formatRupiah(getCartTotal());
    if (checkoutBtn) checkoutBtn.disabled = rows.length === 0;
    lucide.createIcons();
}

function startCartCheckout() {
    if (!state.customer) {
        openCustomerAuth('login');
        showToast('Masuk atau daftar akun dulu untuk memesan.', 'error');
        return;
    }
    pruneCart();

    if (getCartRows().length === 0) {
        showToast('Keranjangmu masih kosong.', 'error');
        return;
    }

    state.checkoutMode = 'cart';
    state.checkoutProductId = null;
    resetVoucher();
    closeModal('cart-modal');
    prepareCheckoutModal();
    openModal('market-checkout-modal');
}

// Menyesuaikan isi modal checkout untuk mode satuan (Beli) atau keranjang.
function prepareCheckoutModal() {
    const isCart = state.checkoutMode === 'cart';

    // Nama pemesan otomatis diisi dari nama akun customer (masih bisa diubah).
    const nameInput = document.getElementById('checkout-name-input');
    if (nameInput && !nameInput.value.trim() && state.customer) {
        nameInput.value = state.customer.name || '';
    }

    // Kontak dari profil dipakai lagi supaya customer tidak mengetik ulang.
    const contactInput = document.getElementById('checkout-contact-input');
    if (contactInput && !contactInput.value.trim() && state.profile?.contact) {
        contactInput.value = state.profile.contact;
    }

    const singleEl = document.getElementById('checkout-single');
    const qtyWrapEl = document.getElementById('checkout-qty-wrap');
    const itemsEl = document.getElementById('checkout-items');

    if (singleEl) singleEl.classList.toggle('hidden', isCart);
    if (qtyWrapEl) qtyWrapEl.classList.toggle('hidden', isCart);

    if (itemsEl) {
        itemsEl.classList.toggle('hidden', !isCart);
        itemsEl.innerHTML = isCart
            ? getCartRows().map(row => `
                <div class="flex items-center justify-between gap-2 text-[11px]">
                    <span class="min-w-0 flex-1 text-slate-700 font-bold truncate">${escapeHtml(getCartRowLabel(row))} <span class="text-slate-400">×${row.qty}</span></span>
                    <span class="font-extrabold text-slate-800 shrink-0">${formatRupiah(getCartRowPrice(row) * row.qty)}</span>
                </div>`).join('')
            : '';
    }

    updateCheckoutTotal();
}

function openCheckoutModal(productId, variantId = null) {
    const product = state.products.find(p => p.id === productId);
    if (!product) return;

    if (!state.customer) {
        openCustomerAuth('login');
        showToast('Masuk atau daftar akun dulu untuk memesan.', 'error');
        return;
    }

    const variants = getProductVariants(productId);
    if (variants.length > 0 && !variantId) {
        openProductDetail(productId);
        showToast('Pilih varian dulu ya, lalu klik Beli Sekarang.');
        return;
    }

    const variant = variantId ? variants.find(v => v.id === variantId) : null;
    if (variantId && !variant) return;

    const stock = variant ? (Number(variant.stock) || 0) : (Number(product.stock) || 0);

    // Pengaman tambahan: tombol memang sudah disabled, tapi state bisa berubah (realtime).
    if (variant ? stock <= 0 : (product.is_sold_out || stock <= 0)) {
        showToast(variant ? `Varian "${variant.name}" sedang habis.` : 'Produk ini sedang sold out.', 'error');
        return;
    }

    state.checkoutProductId = productId;
    state.checkoutVariantId = variant ? variant.id : null;
    state.checkoutMode = 'single';
    resetVoucher();

    const image = safeHttpUrl(product.image_url);
    const imageEl = document.getElementById('checkout-image');
    if (image) {
        imageEl.src = image;
        imageEl.classList.remove('hidden');
    } else {
        imageEl.src = '';
        imageEl.classList.add('hidden');
    }

    document.getElementById('checkout-name').textContent = product.name;

    const variantEl = document.getElementById('checkout-variant');
    if (variantEl) {
        variantEl.textContent = variant ? `Varian: ${variant.name}` : '';
        variantEl.classList.toggle('hidden', !variant);
    }

    document.getElementById('checkout-price').textContent = formatRupiah(variant ? variant.price : product.price);
    const checkoutStockEl = document.getElementById('checkout-stock');
    if (checkoutStockEl) {
        checkoutStockEl.textContent = `Stok tersedia: ${stock}`;
        checkoutStockEl.classList.toggle('hidden', product.show_stock === false);
    }

    const qtyInput = document.getElementById('checkout-qty');
    qtyInput.max = String(Math.max(1, stock));
    qtyInput.value = '1';
    prepareCheckoutModal();
    openModal('market-checkout-modal');
}

// Subtotal sebelum voucher, dihitung dari isi keranjang atau qty pada mode satuan.
function getCheckoutSubtotal() {
    if (state.checkoutMode === 'cart') return getCartTotal();

    const product = state.products.find(p => p.id === state.checkoutProductId);
    if (!product) return 0;

    const variant = state.checkoutVariantId ? getProductVariant(state.checkoutVariantId) : null;
    const unitPrice = Number(variant ? variant.price : product.price) || 0;
    const maxQty = Math.max(1, Number(variant ? variant.stock : product.stock) || 1);
    const rawQty = Number(document.getElementById('checkout-qty')?.value) || 1;
    const qty = Math.min(Math.max(1, Math.floor(rawQty)), maxQty);
    return unitPrice * qty;
}

function updateCheckoutTotal() {
    const totalEl = document.getElementById('checkout-total');
    if (!totalEl) return;

    const subtotal = getCheckoutSubtotal();
    const discount = Math.min(subtotal, Math.max(0, Number(state.voucher.discount) || 0));

    const discountRow = document.getElementById('checkout-discount-row');
    const discountEl = document.getElementById('checkout-discount');
    if (discountEl) discountEl.textContent = `-${formatRupiah(discount)}`;
    if (discountRow) discountRow.classList.toggle('hidden', discount <= 0);

    totalEl.textContent = formatRupiah(subtotal - discount);
}

function resetVoucher() {
    state.voucher = { code: '', discount: 0 };

    const input = document.getElementById('checkout-voucher-input');
    if (input) input.value = '';

    const msg = document.getElementById('checkout-voucher-msg');
    if (msg) {
        msg.textContent = '';
        msg.classList.add('hidden');
    }

    updateCheckoutTotal();
}

// Potongan hanya untuk tampilan; server menghitung ulang saat pesanan dibuat.
async function applyVoucherCode() {
    if (!sb) return;

    const input = document.getElementById('checkout-voucher-input');
    const msg = document.getElementById('checkout-voucher-msg');
    const code = (input?.value || '').trim().toUpperCase();

    if (!code) {
        showToast('Isi kode voucher dulu.', 'error');
        return;
    }

    try {
        const { data, error } = await sb.rpc('check_voucher', { p_code: code, p_total: getCheckoutSubtotal() });
        if (error) throw error;

        const row = Array.isArray(data) ? data[0] : data;

        if (!row || row.valid !== true) {
            state.voucher = { code: '', discount: 0 };
            if (msg) {
                msg.textContent = row?.message || 'Kode voucher tidak valid.';
                msg.className = 'text-[11px] font-bold text-rose-600';
                msg.classList.remove('hidden');
            }
            updateCheckoutTotal();
            return;
        }

        state.voucher = { code, discount: Number(row.discount) || 0 };
        if (msg) {
            msg.textContent = `Voucher ${code} dipakai — hemat ${formatRupiah(state.voucher.discount)}`;
            msg.className = 'text-[11px] font-bold text-tosca-600';
            msg.classList.remove('hidden');
        }
        updateCheckoutTotal();
    } catch (err) {
        console.error('Cek voucher error:', err);
        showToast(err?.message || 'Gagal memeriksa voucher.', 'error');
    }
}

async function handleMarketOrder(e) {
    e.preventDefault();
    if (!sb) return;

    const isCart = state.checkoutMode === 'cart';
    const product = state.products.find(p => p.id === state.checkoutProductId);

    let items = [];
    if (isCart) {
        items = getCartRows().map(row => ({
            product_id: row.product_id,
            variant_id: row.variant_id || null,
            qty: row.qty
        }));
    } else if (product) {
        const qtyInput = document.getElementById('checkout-qty');
        const variant = state.checkoutVariantId ? getProductVariant(state.checkoutVariantId) : null;
        const maxQty = Math.max(1, Number(variant ? variant.stock : product.stock) || 1);
        const qty = Math.min(Math.max(1, Math.floor(Number(qtyInput.value) || 1)), maxQty);
        items = [{ product_id: product.id, variant_id: variant ? variant.id : null, qty }];
    }

    if (items.length === 0) {
        showToast('Tidak ada produk untuk dipesan.', 'error');
        return;
    }

    if (items.length > 10) {
        showToast('Maksimal 10 produk per pesanan.', 'error');
        return;
    }

    const submitBtn = document.getElementById('checkout-submit-btn');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Memproses...';

    try {
        const { data, error } = await sb.rpc('create_marketplace_order', {
            p_items: items,
            p_customer_name: document.getElementById('checkout-name-input').value.trim(),
            p_contact: document.getElementById('checkout-contact-input').value.trim(),
            p_note: document.getElementById('checkout-note-input').value.trim(),
            p_voucher_code: state.voucher.code || null
        });
        if (error) throw error;

        const invoiceCode = Array.isArray(data) ? data[0] : data;
        closeModal('market-checkout-modal');
        document.getElementById('market-checkout-modal').querySelector('form').reset();

        if (isCart) {
            state.cart = [];
            saveCart();
        }
        state.checkoutMode = 'single';
        state.checkoutProductId = null;
        state.checkoutVariantId = null;
        resetVoucher();

        await fetchAllData();
        showToast(`Pesanan dibuat! Kode tagihanmu: ${invoiceCode}`);

        // Langsung bawa customer ke tagihannya supaya bisa bayar tanpa menyalin kode.
        switchPage('billing');
        document.getElementById('customer-invoice-code').value = invoiceCode;
        await lookupInvoiceByCode(invoiceCode);
    } catch (err) {
        console.error('Buat pesanan error:', err);
        showToast(err?.message || 'Gagal membuat pesanan.', 'error');
    } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Buat Pesanan';
    }
}

// ====== KEAMANAN & WAKTU SERVER ======
// Hanya izinkan URL http(s) untuk src/href yang berasal dari database.
function safeHttpUrl(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    try {
        const u = new URL(raw, window.location.href);
        return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : '';
    } catch (e) {
        return '';
    }
}

// Jam server (selisih terhadap jam perangkat), supaya hitungan denda tidak bergantung pada jam HP customer.
function serverNow() {
    return Date.now() + (state.serverOffsetMs || 0);
}

async function syncServerTime() {
    if (!sb) return;
    try {
        const t0 = Date.now();
        const { data, error } = await sb.rpc('server_now');
        const t1 = Date.now();
        if (error || !data) return;
        const serverMs = new Date(data).getTime();
        if (Number.isNaN(serverMs)) return;
        state.serverOffsetMs = serverMs - Math.round((t0 + t1) / 2);
    } catch (e) {
        console.warn('Sinkron jam server gagal, memakai jam perangkat.', e);
    }
}

// Satu handler klik untuk tombol yang membawa data dari database lewat data-attribute,
// sehingga tidak ada lagi nilai dari database yang disisipkan ke dalam atribut onclick.
document.addEventListener('click', (e) => {
    const proofBtn = e.target.closest('[data-proof-path], [data-proof-url]');
    if (proofBtn) {
        openInvoiceProof(proofBtn.dataset.proofPath || '', proofBtn.dataset.proofUrl || '', proofBtn.dataset.proofTitle || 'Bukti Bayar');
        return;
    }

    const myInvoiceBtn = e.target.closest('[data-open-invoice]');
    if (myInvoiceBtn) {
        openMyInvoice(myInvoiceBtn.dataset.openInvoice);
        return;
    }

    const cancelOrderBtn = e.target.closest('[data-cancel-invoice]');
    if (cancelOrderBtn) {
        handleCancelOrder(cancelOrderBtn.dataset.cancelInvoice);
        return;
    }

    const loadMoreBtn = e.target.closest('[data-load-more]');
    if (loadMoreBtn) {
        const kind = loadMoreBtn.dataset.loadMore;
        if (kind === 'admin-invoices') {
            state.adminInvoiceLimit += 20;
            renderAdminInvoices();
        } else if (kind === 'customers') {
            state.customerLimit += 20;
            renderCustomerList();
        } else if (kind === 'orders') {
            state.orderLimit += 12;
            renderOrdersPage();
        }
        return;
    }

    const variantRemove = e.target.closest('[data-variant-remove]');
    if (variantRemove) {
        variantRemove.parentElement?.remove();
        updateProductVariantSummary();
        return;
    }

    // Pilihan varian hanya di halaman detail produk (baris varian admin memakai data-variant-id juga).
    const variantPick = e.target.closest('#detail-variant-list [data-variant-id]');
    if (variantPick) {
        selectProductVariant(variantPick.dataset.variantId);
        return;
    }

    const categoryChip = e.target.closest('[data-market-category]');
    if (categoryChip) {
        setMarketCategory(categoryChip.dataset.marketCategory);
        return;
    }

    const qnaPill = e.target.closest('[data-qna-cat]');
    if (qnaPill) {
        setQnaCategory(qnaPill.dataset.qnaCat);
        return;
    }

    const qnaCatMove = e.target.closest('[data-qna-cat-move]');
    if (qnaCatMove) {
        moveQnaCategory(qnaCatMove.dataset.qnaCatId, qnaCatMove.dataset.qnaCatMove);
        return;
    }

    const qnaItemMove = e.target.closest('[data-qna-item-move]');
    if (qnaItemMove) {
        moveQnaItem(qnaItemMove.dataset.qnaItemId, qnaItemMove.dataset.qnaItemMove);
        return;
    }

    const qnaItemEdit = e.target.closest('[data-qna-item-edit]');
    if (qnaItemEdit) {
        openQnaItemEditor(qnaItemEdit.dataset.qnaItemEdit);
        return;
    }

    const qnaCatRename = e.target.closest('[data-qna-cat-rename]');
    if (qnaCatRename) {
        renameQnaCategory(qnaCatRename.dataset.qnaCatRename);
        return;
    }

    const qnaFormat = e.target.closest('[data-qna-format]');
    if (qnaFormat) {
        handleQnaFormat(qnaFormat.dataset.qnaFormat);
        return;
    }

    const sectionEdit = e.target.closest('[data-section-edit]');
    if (sectionEdit) {
        openSectionEditorModal(sectionEdit.dataset.sectionEdit);
        return;
    }

    const sectionMove = e.target.closest('[data-section-move]');
    if (sectionMove) {
        moveSection(sectionMove.dataset.sectionId, sectionMove.dataset.sectionMove);
        return;
    }

    const sectionItemMove = e.target.closest('[data-section-item-move]');
    if (sectionItemMove) {
        moveSectionItem(Number(sectionItemMove.dataset.itemIndex), sectionItemMove.dataset.sectionItemMove);
        return;
    }

    const sectionItemRemove = e.target.closest('[data-section-item-remove]');
    if (sectionItemRemove) {
        removeSectionItem(Number(sectionItemRemove.dataset.sectionItemRemove));
        return;
    }

    const sectionItemAdd = e.target.closest('[data-section-item-add]');
    if (sectionItemAdd) {
        addSectionItem(sectionItemAdd.dataset.sectionItemAdd);
        return;
    }

    if (e.target.closest('[data-market-see-all]')) {
        setMarketCategory('ALL');
        document.getElementById('product-grid').scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
    }

    const el = e.target.closest('[data-copy], [data-lightbox], [data-delete-type]');
    if (!el) return;
    if (el.hasAttribute('data-copy')) {
        copyText(el.dataset.copy, el.dataset.copyMsg || 'Disalin!');
    } else if (el.hasAttribute('data-lightbox')) {
        openImageLightbox(el.dataset.lightbox, el.dataset.lightboxTitle || 'Preview Gambar');
    } else if (el.hasAttribute('data-delete-type')) {
        openDeleteModal(el.dataset.deleteType, el.dataset.deleteId, el.dataset.deleteLabel || '');
    }
});

async function copyText(text, successMsg = 'Disalin!') {
    const value = String(text ?? '');

    // Jalur 1: Clipboard API. Di WebView (browser dalam LINE/Instagram) API ini sering
    // tidak tersedia atau ditolak, sehingga dulu tombol Salin diam saja.
    if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
            await navigator.clipboard.writeText(value);
            showToast(successMsg);
            return;
        } catch (err) {
            console.warn('Clipboard API gagal, pakai fallback:', err);
        }
    }

    // Jalur 2: textarea + execCommand('copy') untuk browser lama / WebView.
    let copied = false;
    try {
        const area = document.createElement('textarea');
        area.value = value;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.top = '-1000px';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        area.setSelectionRange(0, value.length);
        copied = document.execCommand('copy');
        document.body.removeChild(area);
    } catch (err) {
        console.warn('Fallback copy gagal:', err);
        copied = false;
    }

    if (copied) {
        showToast(successMsg);
        return;
    }

    // Jalur 3: tidak bisa menyalin otomatis -> tampilkan teksnya agar bisa disalin manual.
    showToast(`Gagal menyalin otomatis. Salin manual: ${value}`, 'error');
}

function openModal(id) {
    const el = document.getElementById(id);
    el.classList.remove('hidden');
    el.classList.add('flex');
}

function closeModal(id) {
    const el = document.getElementById(id);
    el.classList.add('hidden');
    el.classList.remove('flex');
}

function openImageLightbox(src, title = 'Preview Gambar') {
    document.getElementById('lightbox-img').src = safeHttpUrl(src);
    document.getElementById('lightbox-title').textContent = title;
    openModal('lightbox-modal');
}

function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    const bg = type === 'error' ? 'bg-rose-600 text-white' : 'bg-slate-800 text-white';
    toast.className = `${bg} px-4 py-3.5 rounded-2xl shadow-xl text-xs font-bold flex items-center gap-2.5 pointer-events-auto transform transition-all duration-300 max-w-full`;
    toast.innerHTML = `<span class="shrink-0">${type === 'error' ? '⚠️' : '✨'}</span><span>${escapeHtml(message)}</span>`;
    container.appendChild(toast);
    setTimeout(() => {
        toast.classList.add('opacity-0', '-translate-y-2');
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}

// ==================== TESTIMONI / ULASAN ====================
function getProductNameById(productId) {
    if (!productId) return '';
    const product = (state.products || []).find(p => p.id === productId);
    return product ? product.name : '';
}

function reviewStarsHtml(rating) {
    const value = Math.max(1, Math.min(5, Number(rating) || 5));
    return `<span class="text-amber-500 tracking-tight" aria-label="${value} dari 5 bintang">${'★'.repeat(value)}<span class="text-slate-200">${'★'.repeat(5 - value)}</span></span>`;
}

// ==================== BERANDA: SOROTAN PRODUK, PENCAPAIAN & NAVIGASI BAWAH ====================
// Sorotan produk memakai gaya kartu bertumpuk (photocard): kartu depan bisa di-tap
// untuk buka detail, geser kiri/kanan atau klik titik untuk pindah kartu.
// Angka pencapaian diatur sekali di HOME_STATS (js/config.js).
const HOME_STACK_GRADIENTS = [
    ['#d9c6ff', '#a8e6d6'],
    ['#ffd1ec', '#cdb8ff'],
    ['#bdf0e3', '#b9c7ff'],
    ['#e6d3ff', '#9fe3d1'],
    ['#ffe3f1', '#c9b6fa'],
    ['#d7f0ff', '#e0d0ff']
];
const HOME_CAROUSEL_DELAY = 6000;

let homeStackProducts = [];
let homeStackIndex = 0;
let homeStackKey = '';
let homeStackTimer = null;
let homeStackReduced = false;

// Angka "pesanan selesai" & "testimoni pembeli" menghitung naik dari 0 saat
// bagian itu pertama kali terlihat (sekali per muat halaman, ±1,1 detik).
let homeStatsAnimated = false;
let homeStatsObserver = null;

function renderHomeStats() {
    const stats = getHomeSettingsStats();
    const reduced = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    setHomeCountTarget('home-stat-orders', stats.ordersDone, reduced);
    setHomeCountTarget('home-stat-testimonials', stats.testimonials, reduced);

    const ratingEl = document.getElementById('home-stat-rating');
    if (ratingEl) ratingEl.textContent = stats.rating.toFixed(1);
    const sinceEl = document.getElementById('home-stat-since');
    if (sinceEl) sinceEl.textContent = String(stats.since || '');

    if (!homeStatsAnimated && !homeStatsObserver) initHomeStatsCounter();
}

function setHomeCountTarget(id, value, reduced) {
    const el = document.getElementById(id);
    if (!el) return;
    const end = Math.max(0, Math.floor(Number(value) || 0));
    el.dataset.countTarget = String(end);
    // Sudah pernah dihitung (atau user minta gerakan dikurangi): langsung angka akhir.
    el.textContent = (homeStatsAnimated || reduced) ? end.toLocaleString('id-ID') : '0';
}

function initHomeStatsCounter() {
    const section = document.getElementById('home-stats');
    const reduced = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    const showFinal = () => {
        homeStatsAnimated = true;
        ['home-stat-orders', 'home-stat-testimonials'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.textContent = (Number(el.dataset.countTarget) || 0).toLocaleString('id-ID');
        });
    };

    if (!section || reduced || typeof IntersectionObserver !== 'function') {
        showFinal();
        return;
    }

    homeStatsObserver = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        homeStatsAnimated = true;
        if (homeStatsObserver) homeStatsObserver.disconnect();
        homeStatsObserver = null;
        animateHomeStats();
    }, { threshold: 0.35 });

    homeStatsObserver.observe(section);
}

function animateHomeStats() {
    const targets = ['home-stat-orders', 'home-stat-testimonials']
        .map(id => document.getElementById(id))
        .filter(Boolean);
    if (targets.length === 0) return;

    const duration = 1100;
    const start = performance.now();
    const step = now => {
        const progress = Math.min((now - start) / duration, 1);
        const eased = 1 - Math.pow(1 - progress, 3);
        targets.forEach(el => {
            const end = Number(el.dataset.countTarget) || 0;
            el.textContent = Math.round(end * eased).toLocaleString('id-ID');
        });
        if (progress < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
}

function renderHomeCarousel() {
    const section = document.getElementById('home-carousel');
    const stack = document.getElementById('home-stack');
    const seg = document.getElementById('home-seg');
    if (!section || !stack || !seg) return;

    // Urutan produk diatur admin (Pengaturan Beranda). Kalau admin belum memilih,
    // dipakai produk terlaris supaya beranda tidak kosong.
    const base = (typeof getMarketBaseProducts === 'function' ? getMarketBaseProducts() : []);
    const chosenIds = getHomeCarouselProductIds();
    let products;
    if (chosenIds.length > 0) {
        const byId = new Map(base.map(product => [product.id, product]));
        products = chosenIds.map(id => byId.get(id)).filter(Boolean);
    } else {
        products = base.slice().sort((a, b) => (Number(b.sold_count) || 0) - (Number(a.sold_count) || 0));
    }
    products = products.slice(0, 8);

    if (products.length === 0) {
        section.classList.add('hidden');
        stopHomeCarousel();
        return;
    }
    section.classList.remove('hidden');

    const key = products.map(product => product.id).join('|');
    if (key !== homeStackKey) {
        homeStackKey = key;
        homeStackIndex = 0;
        stack.innerHTML = products.map((product, index) => {
            const image = safeHttpUrl(product.image_url);
            const gradient = HOME_STACK_GRADIENTS[index % HOME_STACK_GRADIENTS.length];
            const background = image
                ? `background-image:url(&quot;${escapeHtml(image)}&quot;)`
                : `background-image:linear-gradient(150deg, ${gradient[0]}, ${gradient[1]})`;
            return `
                <button type="button" class="photo-card" data-product-id="${escapeHtml(product.id)}" aria-label="Buka ${escapeHtml(product.name)}">
                    <span class="photo-card-art" style="${background}">${escapeHtml(product.name || '')}</span>
                </button>`;
        }).join('');
        seg.innerHTML = products.map((product, index) => `
            <button type="button" data-home-dot="${index}" role="tab" aria-selected="false" aria-label="Produk ${index + 1}: ${escapeHtml(product.name || '')}"></button>`).join('');
        initHomeCarousel();
    }
    homeStackProducts = products;

    layoutHomeStack();
    startHomeCarousel();
}

// Coverflow: kartu tengah tegak paling depan, kartu lain miring & mundur ke
// samping (perspective diatur di css/style.css). Di layar sempit hanya tiga
// kartu yang tampil supaya tidak melebar keluar layar.
function layoutHomeStack(position = homeStackIndex) {
    const stack = document.getElementById('home-stack');
    if (!stack) return;
    const cards = [...stack.querySelectorAll('.photo-card')];
    const total = cards.length;
    if (total === 0) return;

    homeStackIndex = ((homeStackIndex % total) + total) % total;

    const narrow = stack.clientWidth > 0 && stack.clientWidth < 460;
    const spread = narrow ? 46 : 62;
    const maxDepth = narrow ? 1 : 2;

    cards.forEach((card, index) => {
        let offset = ((index - position) % total + total) % total;
        if (offset > total / 2) offset -= total;
        const depth = Math.abs(offset);
        const hidden = depth > maxDepth;

        card.style.transform = `translateX(${offset * spread}%) translateZ(${-depth * 100}px) rotateY(${-offset * 30}deg) scale(${1 - depth * 0.05})`;
        card.style.zIndex = String(Math.round(10 - depth));
        card.style.opacity = hidden ? '0' : String(Math.max(0, Math.min(1, 1 - Math.max(0, depth - 1) * 0.35)));
        card.style.filter = `brightness(${1 - Math.min(depth, 1) * 0.28})`;
        card.style.pointerEvents = hidden ? 'none' : 'auto';
        card.tabIndex = hidden ? -1 : 0;
        card.setAttribute('aria-hidden', hidden ? 'true' : 'false');
    });

    const shown = Math.round(((position % total) + total) % total);
    const product = homeStackProducts[shown];
    if (product) {
        const name = document.getElementById('home-cap-name');
        const price = document.getElementById('home-cap-price');
        const orders = document.getElementById('home-cap-orders');
        if (name) name.textContent = product.name || '';
        if (price) price.textContent = 'Mulai ' + formatRupiah(product.price);
        if (orders) {
            const sold = Number(product.sold_count) || 0;
            orders.textContent = sold > 0 ? `${sold.toLocaleString('id-ID')} pesanan` : 'Produk baru';
        }
    }

    document.querySelectorAll('#home-seg button').forEach((dot, index) => {
        const active = index === shown;
        dot.classList.toggle('is-active', active);
        dot.setAttribute('aria-selected', active ? 'true' : 'false');
    });
}

function stepHomeStack(direction = 1) {
    if (homeStackProducts.length < 2) return;
    homeStackIndex += direction;
    layoutHomeStack();
}

function startHomeCarousel() {
    stopHomeCarousel();
    if (homeStackReduced || homeStackProducts.length < 2 || document.hidden) return;
    homeStackTimer = setInterval(() => stepHomeStack(1), HOME_CAROUSEL_DELAY);
}

function stopHomeCarousel() {
    if (homeStackTimer) clearInterval(homeStackTimer);
    homeStackTimer = null;
}

// Dipanggil sekali saja: kartu dibuat ulang saat daftar produk berubah, tapi
// elemen #home-stack tetap sama sehingga listener tidak dobel.
function initHomeCarousel() {
    const stack = document.getElementById('home-stack');
    const seg = document.getElementById('home-seg');
    if (!stack || stack.dataset.ready === '1') return;
    stack.dataset.ready = '1';

    homeStackReduced = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    let startX = 0;
    let startY = 0;
    let pointerId = null;
    let dragging = false;
    let dragOffset = 0;
    let suppressClick = false;

    stack.addEventListener('pointerdown', event => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        startX = event.clientX;
        startY = event.clientY;
        pointerId = event.pointerId;
        dragging = false;
        dragOffset = 0;
        suppressClick = false;
        stopHomeCarousel();
    });

    stack.addEventListener('pointermove', event => {
        if (pointerId === null || event.pointerId !== pointerId) return;
        const dx = event.clientX - startX;
        const dy = event.clientY - startY;
        if (!dragging && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
            dragging = true;
            stack.classList.add('is-dragging');
            try { stack.setPointerCapture(pointerId); } catch (_) { /* browser lama */ }
        }
        if (!dragging) return;
        // 140px geseran = 1 kartu, sama seperti preview coverflow.
        dragOffset = -dx / 140;
        layoutHomeStack(homeStackIndex + dragOffset);
    });

    const endDrag = () => {
        stack.classList.remove('is-dragging');
        if (dragging) {
            homeStackIndex = Math.round(homeStackIndex + dragOffset);
            dragOffset = 0;
            dragging = false;
            // Geser tidak boleh ikut membuka detail produk.
            suppressClick = true;
            setTimeout(() => { suppressClick = false; }, 350);
            layoutHomeStack();
        }
        pointerId = null;
        startHomeCarousel();
    };

    stack.addEventListener('pointerup', endDrag);
    stack.addEventListener('pointercancel', endDrag);

    stack.addEventListener('click', event => {
        if (suppressClick) return;
        const card = event.target.closest('.photo-card');
        if (!card) return;
        const cards = [...stack.querySelectorAll('.photo-card')];
        const index = cards.indexOf(card);
        // Kartu samping: pilih dulu. Kartu depan: buka detail produk.
        if (index >= 0 && index !== homeStackIndex) {
            homeStackIndex = index;
            layoutHomeStack();
            startHomeCarousel();
            return;
        }
        const productId = card.dataset.productId;
        if (productId && typeof openProductDetail === 'function') openProductDetail(productId);
    });

    if (seg) {
        seg.addEventListener('click', event => {
            const dot = event.target.closest('button[data-home-dot]');
            if (!dot) return;
            homeStackIndex = Number(dot.dataset.homeDot) || 0;
            layoutHomeStack();
            startHomeCarousel();
        });
    }

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) stopHomeCarousel();
        else startHomeCarousel();
    });
}

// Navigasi bawah HP: tombol yang tampil dan tombol aktif mengikuti menu header
// (Dashboard hanya untuk admin, "Masuk" hilang setelah admin login).
function markBottomNavActive(page) {
    const subPages = ['tracker', 'billing', 'simulasi'];
    let navKey = subPages.includes(page) ? 'layanan' : page;
    if (navKey === 'orders') navKey = 'account';
    document.querySelectorAll('[data-bottom-nav]').forEach(item => {
        item.classList.toggle('is-active', item.dataset.bottomNav === navKey);
    });
}

function syncBottomNav() {
    const grid = document.getElementById('bottom-nav-grid');
    if (!grid) return;

    const dashboard = document.getElementById('bottom-nav-dashboard');
    if (dashboard) dashboard.classList.toggle('hidden', !state.user);

    // Jumlah kolom mengikuti tombol yang benar-benar tampil.
    const visible = [...grid.querySelectorAll('[data-bottom-nav]')].filter(item => !item.classList.contains('hidden'));
    grid.style.gridTemplateColumns = `repeat(${Math.max(visible.length, 1)}, minmax(0, 1fr))`;

    markBottomNavActive(state.currentPage);
}

// ---------- Admin: atur produk carousel & angka pencapaian beranda ----------
// Disimpan di tabel home_settings (satu baris, id = 'default'). Kalau barisnya
// belum ada / tabel belum dibuat, beranda memakai nilai bawaan js/config.js.
let homeSettingsDraft = null;

function getHomeSettingsStats() {
    const stored = state.homeSettings && typeof state.homeSettings.stats === 'object' && state.homeSettings.stats
        ? state.homeSettings.stats
        : {};
    const base = typeof HOME_STATS === 'object' && HOME_STATS ? HOME_STATS : {};
    const pick = (key, fallback) => {
        const value = stored[key];
        const number = Number(value);
        return value === null || value === undefined || value === '' || !Number.isFinite(number) ? fallback : number;
    };
    return {
        ordersDone: Math.max(0, Math.floor(pick('ordersDone', Number(base.ordersDone) || 0))),
        testimonials: Math.max(0, Math.floor(pick('testimonials', Number(base.testimonials) || 0))),
        rating: Math.min(5, Math.max(0, pick('rating', Number(base.rating) || 0))),
        since: Math.floor(pick('since', Number(base.since) || 0))
    };
}

function getHomeCarouselProductIds() {
    const list = state.homeSettings && Array.isArray(state.homeSettings.carousel_product_ids)
        ? state.homeSettings.carousel_product_ids
        : [];
    return list.map(id => String(id)).filter(Boolean);
}

function openHomeSettings() {
    if (!state.user) return;
    const stats = getHomeSettingsStats();
    homeSettingsDraft = { items: getHomeCarouselProductIds() };

    document.getElementById('home-stat-orders-input').value = stats.ordersDone;
    document.getElementById('home-stat-testimonials-input').value = stats.testimonials;
    document.getElementById('home-stat-rating-input').value = stats.rating.toFixed(1);
    document.getElementById('home-stat-since-input').value = stats.since;

    const search = document.getElementById('home-product-search');
    if (search) search.value = '';

    renderHomeSettingsLists();
    openModal('home-settings-modal');
}

function closeHomeSettings() {
    homeSettingsDraft = null;
    closeModal('home-settings-modal');
}

function renderHomeSettingsLists() {
    if (!homeSettingsDraft) return;
    const selectedList = document.getElementById('home-selected-list');
    const pickerList = document.getElementById('home-picker-list');
    if (!selectedList || !pickerList) return;

    const products = state.products || [];
    const byId = new Map(products.map(product => [product.id, product]));

    selectedList.innerHTML = homeSettingsDraft.items.map((productId, index) => {
        const product = byId.get(productId);
        return `
            <div class="flex items-center gap-2 p-2 rounded-xl bg-white border border-slate-200">
                <span class="text-[10px] font-black text-slate-400 w-3 shrink-0">${index + 1}</span>
                <span class="min-w-0 flex-1 text-[11px] font-bold text-slate-700 truncate">${escapeHtml(product ? product.name : 'Produk tidak ditemukan')}</span>
                <button type="button" onclick="moveHomeProduct(${index}, -1)" ${index === 0 ? 'disabled' : ''} class="w-6 h-6 rounded-lg bg-slate-100 text-[10px] font-black text-slate-600 disabled:opacity-30 shrink-0">↑</button>
                <button type="button" onclick="moveHomeProduct(${index}, 1)" ${index === homeSettingsDraft.items.length - 1 ? 'disabled' : ''} class="w-6 h-6 rounded-lg bg-slate-100 text-[10px] font-black text-slate-600 disabled:opacity-30 shrink-0">↓</button>
                <button type="button" onclick="removeHomeProduct(${index})" class="w-6 h-6 rounded-lg bg-rose-50 text-[11px] font-black text-rose-600 shrink-0">×</button>
            </div>`;
    }).join('') || '<p class="text-[11px] text-slate-500 font-medium">Belum ada produk dipilih. Kalau kosong, beranda otomatis memakai produk terlaris.</p>';

    const keyword = (document.getElementById('home-product-search')?.value || '').trim().toLowerCase();
    const available = products.filter(product =>
        !homeSettingsDraft.items.includes(product.id) &&
        (!keyword || (product.name || '').toLowerCase().includes(keyword))
    );

    if (available.length === 0) {
        pickerList.innerHTML = `<p class="text-[11px] text-slate-400 font-medium">${products.length === 0 ? 'Belum ada produk. Tambahkan produk dulu di halaman Marketplace.' : 'Tidak ada produk lain yang bisa ditambahkan.'}</p>`;
        return;
    }

    pickerList.innerHTML = available.slice(0, 30).map(product => `
        <button type="button" onclick="addHomeProduct('${escapeHtml(product.id)}')" class="w-full flex items-center gap-2 p-2 rounded-xl bg-white border border-slate-200 hover:border-lilac-300 hover:bg-lilac-50 text-left transition">
            <span class="min-w-0 flex-1 text-[11px] font-bold text-slate-700 truncate">${escapeHtml(product.name)}</span>
            <span class="text-[10px] font-extrabold text-slate-400 shrink-0">${formatRupiah(product.price)}</span>
            <span class="text-sm font-black text-lilac-500 shrink-0">+</span>
        </button>`).join('');
}

function addHomeProduct(productId) {
    if (!homeSettingsDraft || !productId) return;
    if (homeSettingsDraft.items.includes(productId)) return;
    if (homeSettingsDraft.items.length >= 8) {
        showToast('Maksimal 8 produk di carousel beranda.', 'error');
        return;
    }
    homeSettingsDraft.items.push(productId);
    renderHomeSettingsLists();
}

function removeHomeProduct(index) {
    if (!homeSettingsDraft || index < 0 || index >= homeSettingsDraft.items.length) return;
    homeSettingsDraft.items.splice(index, 1);
    renderHomeSettingsLists();
}

function moveHomeProduct(index, direction) {
    if (!homeSettingsDraft) return;
    const target = index + direction;
    if (target < 0 || target >= homeSettingsDraft.items.length) return;
    [homeSettingsDraft.items[index], homeSettingsDraft.items[target]] = [homeSettingsDraft.items[target], homeSettingsDraft.items[index]];
    renderHomeSettingsLists();
}

async function handleSaveHomeSettings(event) {
    event.preventDefault();
    if (!state.user || !sb || !homeSettingsDraft) return;

    const readNumber = (id, fallback) => {
        const raw = String(document.getElementById(id).value || '').replace(/\./g, '').replace(',', '.');
        const value = Number(raw);
        return Number.isFinite(value) ? value : fallback;
    };

    const stats = {
        ordersDone: Math.max(0, Math.floor(readNumber('home-stat-orders-input', 0))),
        testimonials: Math.max(0, Math.floor(readNumber('home-stat-testimonials-input', 0))),
        rating: Math.round(Math.min(5, Math.max(0, readNumber('home-stat-rating-input', 5))) * 10) / 10,
        since: Math.max(1900, Math.min(2100, Math.floor(readNumber('home-stat-since-input', 2023))))
    };

    const saveBtn = document.getElementById('home-settings-save-btn');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';

    try {
        const { error } = await sb.from('home_settings').upsert({
            id: 'default',
            carousel_product_ids: homeSettingsDraft.items,
            stats,
            updated_at: new Date().toISOString()
        }, { onConflict: 'id' });
        if (error) throw error;

        homeSettingsDraft = null;
        closeModal('home-settings-modal');
        await fetchAllData();
        renderHomeCarousel();
        renderHomeStats();
        showToast('Tampilan beranda disimpan!');
    } catch (err) {
        console.error('Simpan pengaturan beranda error:', err);
        const missingTable = String(err?.code || '') === '42P01' || /home_settings/i.test(String(err?.message || ''));
        showToast(
            missingTable
                ? 'Tabel home_settings belum ada. Jalankan supabase/setup.sql dulu.'
                : (err?.message || 'Gagal menyimpan pengaturan beranda.'),
            'error'
        );
    } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Simpan';
    }
}

function renderTestimonials() {
    const list = Array.isArray(state.reviews) ? state.reviews : [];

    // Beranda: hanya testimoni terbit dan yang ada isinya.
    const homeEl = document.getElementById('home-review-list');
    if (homeEl) {
        const published = list
            .filter(r => r.is_published !== false && (r.comment || '').trim() !== '')
            .slice(0, 6);

        document.getElementById('home-review-empty')?.classList.toggle('hidden', published.length > 0);
        homeEl.innerHTML = published.map(r => {
            const productName = getProductNameById(r.product_id);
            return `
                <div class="p-4 rounded-2xl bg-slate-50 border border-slate-200 flex flex-col gap-1.5">
                    <div class="flex items-center justify-between gap-2">
                        <span class="text-sm">${reviewStarsHtml(r.rating)}</span>
                        <span class="text-[10px] text-slate-400 font-semibold shrink-0">${escapeHtml(formatTimestampOrRaw(r.created_at, ''))}</span>
                    </div>
                    ${r.photo_url ? `<button type="button" onclick="openImageLightbox('${escapeHtml(r.photo_url)}', 'Foto testimoni — ${escapeHtml(r.reviewer_name || 'Pembeli')}')" class="block w-full"><img src="${escapeHtml(r.photo_url)}" alt="Foto testimoni ${escapeHtml(r.reviewer_name || 'pembeli')}" loading="lazy" class="w-full h-28 object-cover rounded-xl border border-slate-200"></button>` : ''}
                    <p class="text-xs sm:text-sm text-slate-700 leading-relaxed whitespace-pre-line flex-1">“${escapeHtml(r.comment)}”</p>
                    <div class="pt-1.5 border-t border-slate-200/70 flex items-center justify-between gap-2">
                        <span class="text-[11px] font-extrabold text-slate-700 truncate">${escapeHtml(r.reviewer_name || 'Pembeli PICIQUW')}</span>
                        ${productName ? `<span class="text-[10px] font-bold text-orange-600 truncate max-w-[45%]" title="${escapeHtml(productName)}">${escapeHtml(productName)}</span>` : ''}
                    </div>
                </div>`;
        }).join('');
    }

    // Dashboard admin: semua testimoni, termasuk yang masih draf.
    const adminEl = document.getElementById('dash-review-list');
    if (adminEl) {
        adminEl.innerHTML = list.length === 0
            ? '<p class="text-xs text-slate-400 font-medium">Belum ada testimoni. Klik "Tambah Testimoni" untuk memasukkan testimoni lama.</p>'
            : list.map(r => `
                <div class="flex items-start gap-2 p-2.5 rounded-xl ${r.is_published === false ? 'bg-slate-100' : 'bg-slate-50'}">
                    <div class="min-w-0 flex-1">
                        <p class="text-xs font-extrabold text-slate-800 truncate">${escapeHtml(r.reviewer_name || 'Pembeli')} <span class="text-[10px] font-bold text-slate-400">${reviewStarsHtml(r.rating)}</span></p>
                        <p class="text-[11px] text-slate-500 leading-snug line-clamp-2">${escapeHtml(r.comment)}</p>
                        <p class="text-[10px] text-slate-400 mt-0.5">${escapeHtml(r.source === 'admin' ? 'Ditambah admin' : 'Ulasan customer')}${r.is_published === false ? ' • draf' : ''}${r.photo_url ? ' • <span class="text-tosca-600 font-bold">📷 ada foto</span>' : ''}</p>
                    </div>
                    <div class="flex flex-col gap-1 shrink-0">
                        <button type="button" onclick="toggleReviewPublished('${escapeHtml(r.id)}', ${r.is_published === false})" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-extrabold text-slate-600">${r.is_published === false ? 'Terbitkan' : 'Sembunyikan'}</button>
                        <button type="button" onclick="deleteReview('${escapeHtml(r.id)}')" class="px-2 py-1 rounded-lg bg-rose-50 text-[10px] font-extrabold text-rose-600">Hapus</button>
                    </div>
                </div>`).join('');
    }
}

function openReviewModal(mode = 'customer', code = '') {
    const isAdmin = mode === 'admin';
    if (!document.getElementById('review-modal')) return;

    document.getElementById('review-mode-input').value = isAdmin ? 'admin' : 'customer';
    document.getElementById('review-code-input').value = code || '';
    document.getElementById('review-modal-title').textContent = isAdmin ? 'Tambah Testimoni' : 'Beri Ulasan';
    document.getElementById('review-modal-subtitle').textContent = isAdmin
        ? 'Masukkan testimoni lama atau dari chat customer supaya ikut tampil di beranda.'
        : (code ? `Ulasan untuk pesanan ${code}.` : 'Ceritakan pengalamanmu setelah pesanan lunas.');

    document.getElementById('review-admin-fields').classList.toggle('hidden', !isAdmin);
    const publishRow = document.getElementById('review-publish-row');
    publishRow.classList.toggle('hidden', !isAdmin);
    publishRow.classList.toggle('flex', isAdmin);
    document.getElementById('review-save-btn').textContent = isAdmin ? 'Simpan Testimoni' : 'Kirim Ulasan';

    const nameInput = document.getElementById('review-name-input');
    if (nameInput) nameInput.value = '';

    const productSelect = document.getElementById('review-product-input');
    if (productSelect) {
        productSelect.innerHTML = '<option value="">— Tidak terkait produk tertentu —</option>'
            + (state.products || []).map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
        productSelect.value = '';
    }

    document.getElementById('review-rating-input').value = '5';
    document.getElementById('review-comment-input').value = '';
    const publishInput = document.getElementById('review-publish-input');
    if (publishInput) publishInput.checked = true;

    state.reviewPhotoFile = null;
    const photoInput = document.getElementById('review-photo-input');
    if (photoInput) photoInput.value = '';
    document.getElementById('review-photo-preview-box')?.classList.add('hidden');

    openModal('review-modal');
    lucide.createIcons();
}

function previewReviewPhoto(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    state.reviewPhotoFile = file;

    const reader = new FileReader();
    reader.onload = (event) => {
        const img = document.getElementById('review-photo-preview');
        if (img) img.src = event.target.result;
        document.getElementById('review-photo-preview-box')?.classList.remove('hidden');
    };
    reader.readAsDataURL(file);
}

function clearReviewPhoto() {
    state.reviewPhotoFile = null;
    const input = document.getElementById('review-photo-input');
    if (input) input.value = '';
    document.getElementById('review-photo-preview-box')?.classList.add('hidden');
    document.getElementById('review-photo-preview')?.removeAttribute('src');
}

// Unggah foto testimoni ke bucket publik piciquw-reviews, lalu kembalikan URL publiknya.
async function uploadReviewPhoto(file) {
    if (!sb) throw new Error('Supabase belum siap. Muat ulang halaman lalu coba lagi.');

    const ownerId = state.customer?.id || state.user?.id;
    if (!ownerId) throw new Error('Masuk dulu ke akun untuk mengunggah foto.');

    const blob = await compressImageToBlob(file, 1200, 0.82);
    const random = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('');
    const path = `reviews/${ownerId}-${Date.now()}-${random}.jpg`;

    const { error } = await sb.storage
        .from(REVIEW_BUCKET)
        .upload(path, blob, { contentType: 'image/jpeg', upsert: false });

    if (error) {
        // Batas 10 foto/hari dijaga di database (fungsi register_review_upload).
        const raw = error.message || '';
        if (/row-level security|policy|permission|Batas 10/i.test(raw)) {
            throw new Error('Foto ulasan gagal diunggah: batas 10 foto per hari sudah tercapai, atau sesi kamu kedaluwarsa. Coba lagi besok atau simpan ulasan tanpa foto.');
        }
        throw error;
    }

    const { data } = sb.storage.from(REVIEW_BUCKET).getPublicUrl(path);
    return data?.publicUrl || null;
}

async function refreshReviews() {
    if (!sb) return;
    try {
        const { data, error } = await sb.from('reviews').select('*').order('created_at', { ascending: false }).limit(200);
        if (!error) state.reviews = data || [];
    } catch (err) {
        console.warn('Gagal memuat ulang testimoni:', err?.message || err);
    }
    renderTestimonials();
}

async function handleSaveReview(e) {
    e.preventDefault();
    if (!sb) return;

    const mode = document.getElementById('review-mode-input').value;
    const code = document.getElementById('review-code-input').value;
    const rating = Number(document.getElementById('review-rating-input').value) || 5;
    const comment = document.getElementById('review-comment-input').value.trim();

    if (!comment) {
        showToast('Tulis dulu testimoni/ulasannya.', 'error');
        return;
    }

    const btn = document.getElementById('review-save-btn');
    btn.disabled = true;
    btn.textContent = 'Menyimpan...';

    try {
        // Foto diunggah dulu; kalau gagal, ulasan tidak jadi dikirim setengah jalan.
        let photoUrl = null;
        if (state.reviewPhotoFile) {
            btn.textContent = 'Mengunggah foto...';
            photoUrl = await uploadReviewPhoto(state.reviewPhotoFile);
            btn.textContent = 'Menyimpan...';
        }

        if (mode === 'admin') {
            if (!state.user) throw new Error('Masuk sebagai admin dulu.');
            const name = document.getElementById('review-name-input').value.trim();
            if (!name) throw new Error('Nama pembeli wajib diisi.');

            const { error } = await sb.from('reviews').insert({
                product_id: document.getElementById('review-product-input').value || null,
                reviewer_name: name.slice(0, 60),
                rating,
                comment: comment.slice(0, 600),
                photo_url: photoUrl,
                is_published: document.getElementById('review-publish-input').checked,
                source: 'admin'
            });
            if (error) throw error;
            showToast('Testimoni tersimpan.');
        } else {
            if (!state.customer) throw new Error('Masuk ke akun customer dulu untuk mengirim ulasan.');
            if (!code) throw new Error('Kode pesanan tidak terbaca. Buka ulang halaman Pesanan Saya.');

            const { error } = await sb.rpc('submit_review', {
                p_code: code,
                p_rating: rating,
                p_comment: comment,
                p_photo_url: photoUrl
            });
            if (error) throw error;
            showToast('Ulasan terkirim. Terima kasih! ✨');
        }

        closeModal('review-modal');
        clearReviewPhoto();
        await refreshReviews();
    } catch (err) {
        showToast(err?.message || 'Gagal menyimpan testimoni.', 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = mode === 'admin' ? 'Simpan Testimoni' : 'Kirim Ulasan';
    }
}

async function toggleReviewPublished(id, next) {
    if (!state.user || !sb) return;
    const { error } = await sb.from('reviews').update({ is_published: Boolean(next) }).eq('id', id);
    if (error) {
        showToast('Gagal mengubah status testimoni.', 'error');
        return;
    }
    const row = (state.reviews || []).find(r => r.id === id);
    if (row) row.is_published = Boolean(next);
    renderTestimonials();
    showToast(next ? 'Testimoni ditampilkan di beranda.' : 'Testimoni disembunyikan (draf).');
}

async function deleteReview(id) {
    if (!state.user || !sb) return;
    if (!window.confirm('Hapus testimoni ini? Tindakan tidak bisa dibatalkan.')) return;
    const { error } = await sb.from('reviews').delete().eq('id', id);
    if (error) {
        showToast('Gagal menghapus testimoni.', 'error');
        return;
    }
    state.reviews = (state.reviews || []).filter(r => r.id !== id);
    renderTestimonials();
    showToast('Testimoni dihapus.');
}

// ==================== LINIMASA PESANAN & CETAK NOTA ====================
function renderInvoiceTimeline(inv) {
    const el = document.getElementById('inv-timeline');
    if (!el || !inv) return;

    const ship = (inv.shipping_status || '').trim();
    const tracking = (inv.tracking_number || '').trim();
    const cancelled = inv.status === 'Dibatalkan';

    const steps = cancelled
        ? [
            { label: 'Pesanan dibuat', done: true, at: inv.created_at },
            { label: 'Dibatalkan', done: true, at: inv.cancelled_at }
        ]
        : [
            { label: 'Pesanan dibuat', done: true, at: inv.created_at },
            { label: 'Pembayaran lunas', done: inv.status === 'Lunas', at: inv.lunas_at || inv.paid_at_server },
            { label: 'Dikemas', done: ['Dikemas', 'Dikirim', 'Selesai'].includes(ship), at: null },
            { label: 'Dikirim', done: ['Dikirim', 'Selesai'].includes(ship), at: null },
            { label: 'Selesai', done: ship === 'Selesai', at: null }
        ];

    el.classList.remove('hidden');
    el.innerHTML = `
        <div class="p-4 sm:p-5 rounded-2xl bg-white border border-slate-200 space-y-3">
            <div class="flex items-center justify-between gap-2">
                <span class="block text-xs font-extrabold uppercase tracking-wider text-slate-500">Status Pesanan</span>
                <button type="button" onclick="printInvoice('${escapeHtml(inv.invoice_code)}')" class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold flex items-center gap-1.5 transition">
                    <i data-lucide="printer" class="w-3.5 h-3.5"></i> Cetak Nota
                </button>
            </div>
            <div class="flex flex-wrap gap-1.5">
                ${steps.map((step, index) => `
                    <div class="flex-1 min-w-[92px] p-2.5 rounded-xl border ${step.done ? 'bg-tosca-50 border-tosca-200' : 'bg-slate-50 border-slate-200'}">
                        <div class="flex items-center gap-1.5">
                            <span class="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-extrabold ${step.done ? 'bg-tosca-500 text-white' : 'bg-slate-200 text-slate-500'}">${step.done ? '✓' : index + 1}</span>
                            <span class="text-[11px] font-extrabold ${step.done ? 'text-tosca-800' : 'text-slate-500'} leading-tight">${escapeHtml(step.label)}</span>
                        </div>
                        ${step.at ? `<p class="text-[10px] text-slate-400 mt-1 font-semibold">${escapeHtml(formatTimestampOrRaw(step.at, ''))}</p>` : ''}
                    </div>`).join('')}
            </div>
            ${tracking ? `<div class="flex items-center justify-between gap-2"><p class="text-[11px] font-bold text-slate-500 flex items-center gap-1.5 min-w-0"><i data-lucide="truck" class="w-3.5 h-3.5 shrink-0"></i> Resi: <span class="text-slate-800 truncate">${escapeHtml(tracking)}</span></p><a href="${escapeHtml(getCourierTrackingUrl(tracking))}" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-lg bg-tosca-50 border border-tosca-200 text-tosca-700 text-[10px] font-extrabold shrink-0">Lacak paket</a></div>` : ''}
            ${!cancelled && inv.status === 'Lunas' && !ship ? '<p class="text-[11px] text-slate-400 font-semibold">Pesanan sudah dibayar dan menunggu diproses admin.</p>' : ''}
        </div>`;
}

function findInvoiceForPrint(code) {
    const key = String(code || '').toUpperCase();
    const candidates = [];
    if (state.activeCustomerInvoice) candidates.push(state.activeCustomerInvoice);
    candidates.push(...(state.myInvoices || []), ...(state.invoices || []));
    return candidates.find(inv => (inv.invoice_code || '').toUpperCase() === key) || null;
}

function printInvoice(code) {
    const inv = findInvoiceForPrint(code);
    if (!inv) {
        showToast('Data tagihan tidak ditemukan untuk dicetak.', 'error');
        return;
    }

    const area = document.getElementById('print-area');
    if (!area) return;

    const calc = calculateInvoicePenalty(inv);
    const created = inv.created_at ? formatDisplayDateTime(new Date(inv.created_at)) : '-';

    area.innerHTML = `
        <div class="print-sheet">
            <div class="print-head">
                <div>
                    <h1>PICIQUW</h1>
                    <p>Nota / Label Paket</p>
                </div>
                <div class="print-code">${escapeHtml(inv.invoice_code)}</div>
            </div>
            <table class="print-table">
                <tr><th>Nama penerima</th><td>${escapeHtml(inv.customer_name || '-')}</td></tr>
                <tr><th>Kategori / batch</th><td>${escapeHtml(inv.batch_info || 'Pesanan PICIQUW')}</td></tr>
                <tr><th>Tanggal tagihan</th><td>${escapeHtml(created)}</td></tr>
                <tr><th>Status pembayaran</th><td>${escapeHtml(inv.status)}</td></tr>
                <tr><th>Status pengiriman</th><td>${escapeHtml(inv.shipping_status || 'Belum diproses')}</td></tr>
                <tr><th>Resi</th><td>${escapeHtml(inv.tracking_number || '-')}</td></tr>
                <tr><th>Opsi barang</th><td>${escapeHtml(getDeliveryLabel(inv.delivery_option))}</td></tr>
            </table>
            <div class="print-items">
                <h2>Isi pesanan</h2>
                <pre>${escapeHtml(inv.items_desc || '-')}</pre>
            </div>
            <table class="print-table print-total">
                <tr><td>Subtotal</td><td>${formatRupiah(calc.baseAmount)}</td></tr>
                ${calc.uniqueCode > 0 ? `<tr><td>Kode unik</td><td>${formatRupiah(calc.uniqueCode)}</td></tr>` : ''}
                ${calc.penalty > 0 ? `<tr><td>Denda ${calc.lateDays} hari</td><td>${formatRupiah(calc.penalty)}</td></tr>` : ''}
                <tr class="print-grand"><th>Total</th><th>${formatRupiah(calc.totalAmount)}</th></tr>
            </table>
            <p class="print-foot">Dicetak ${escapeHtml(formatDisplayDateTime(new Date()))} — PICIQUW</p>
        </div>`;

    area.classList.remove('hidden');
    document.body.classList.add('printing-invoice');

    const cleanup = () => {
        area.classList.add('hidden');
        area.innerHTML = '';
        document.body.classList.remove('printing-invoice');
        window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);

    setTimeout(() => {
        window.print();
        setTimeout(cleanup, 1500);
    }, 60);
}

// ==================== PENGINGAT TAGIHAN VIA LINE ====================
function buildInvoiceReminderText(inv) {
    const calc = calculateInvoicePenalty(inv);
    const shareUrl = `${window.location.origin}${window.location.pathname}?kode=${encodeURIComponent(inv.invoice_code)}`;
    const deadline = formatDisplayDateTime(calc.deadlineDate);

    return [
        `Halo ${inv.customer_name || 'Kak'}! 👋`,
        '',
        'Pengingat tagihan PICIQUW:',
        `• Kode: ${inv.invoice_code}`,
        `• Total: ${formatRupiah(calc.totalAmount)}`,
        `• Batas bayar tanpa denda: ${deadline}`,
        '',
        `Cek & upload bukti bayar di sini:\n${shareUrl}`,
        '',
        'Kalau sudah transfer, kirim screenshot buktinya biar langsung kami proses ✨'
    ].join('\n');
}

function remindInvoiceViaLine(code) {
    const inv = findInvoiceForPrint(code);
    if (!inv) {
        showToast('Data tagihan tidak ditemukan.', 'error');
        return;
    }

    const text = buildInvoiceReminderText(inv);
    const url = `https://line.me/R/msg/text/?${encodeURIComponent(text)}`;
    const win = window.open(url, '_blank', 'noopener');

    if (!win) {
        copyText(text, 'LINE tidak bisa dibuka otomatis — pesan pengingat sudah disalin, tempel di chat customer.');
        return;
    }

    showToast('LINE dibuka dengan pesan pengingat. Pilih chat customer lalu kirim.');
}

// ==================== BANNER PENGUMUMAN ====================
// Gambar banner boleh dari folder assets (contoh bawaan) atau URL https Supabase.
function safeBannerImage(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    if (/^assets\/[A-Za-z0-9._-]+\.(jpg|jpeg|png|webp)$/i.test(value)) return value;
    return safeHttpUrl(value);
}

function renderSiteAnnouncement() {
    const bar = document.getElementById('site-announcement');
    if (!bar) return;

    const ann = state.announcement || {};
    const message = (ann.message || '').trim();

    if (ann.is_active !== true || !message) {
        bar.classList.add('hidden');
        bar.innerHTML = '';
        return;
    }

    const link = safeHttpUrl(ann.link_url);
    const label = (ann.link_label || '').trim() || 'Selengkapnya';
    const image = safeBannerImage(ann.image_url);

    bar.classList.remove('hidden');

    // Banner bergambar: teks ditaruh di atas gambar dengan bayangan gelap di kiri.
    if (image) {
        bar.innerHTML = '<div class="relative w-full overflow-hidden">'
            + '<img src="' + escapeHtml(image) + '" alt="Banner PICIQUW" class="w-full object-cover">'
            + '<div class="absolute inset-0 bg-gradient-to-r from-slate-900/90 via-slate-900/50 to-transparent flex items-center px-4 sm:px-8">'
            + '<div class="max-w-[78%] sm:max-w-[46%] space-y-2 sm:space-y-3">'
            + '<p class="text-white font-display font-black text-sm sm:text-2xl leading-snug drop-shadow">' + escapeHtml(message) + '</p>'
            + (link ? '<a href="' + escapeHtml(link) + '" target="_blank" rel="noopener noreferrer" class="inline-flex px-3.5 py-2 rounded-xl bg-amber-400 hover:bg-amber-500 text-slate-900 text-[11px] sm:text-sm font-extrabold shadow-lg">' + escapeHtml(label) + '</a>' : '')
            + '</div></div></div>';
        return;
    }

    // Banner teks saja (kalau gambar belum diunggah).
    bar.innerHTML = '<div class="max-w-7xl mx-auto flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 sm:px-5 py-2.5">'
        + '<span class="flex items-start sm:items-center gap-2 min-w-0 text-xs sm:text-sm font-bold"><span class="shrink-0">📣</span><span class="min-w-0 break-words">' + escapeHtml(message) + '</span></span>'
        + (link ? '<a href="' + escapeHtml(link) + '" target="_blank" rel="noopener noreferrer" class="shrink-0 self-start sm:self-auto px-3 py-1.5 rounded-xl bg-white/20 hover:bg-white/30 text-[11px] font-extrabold">' + escapeHtml(label) + '</a>' : '')
        + '</div>';
}

async function handleUploadAnnouncementImage(e) {
    const file = e.target.files?.[0];
    if (!file || !sb || !state.user) return;

    showToast('Mengunggah gambar banner...');
    try {
        const blob = await compressImageToBlob(file, 1600, 0.82);
        const random = Array.from(crypto.getRandomValues(new Uint8Array(5)), b => b.toString(16).padStart(2, '0')).join('');
        const path = 'banners/banner-' + Date.now() + '-' + random + '.jpg';

        const { error } = await sb.storage.from(STORAGE_BUCKET).upload(path, blob, { contentType: 'image/jpeg', upsert: false });
        if (error) throw error;

        const { data: pub } = sb.storage.from(STORAGE_BUCKET).getPublicUrl(path);
        const url = pub?.publicUrl || '';
        if (!url) throw new Error('Link gambar tidak terbentuk.');

        const hidden = document.getElementById('announcement-image-url');
        if (hidden) hidden.value = url;

        const preview = document.getElementById('announcement-image-preview');
        if (preview) { preview.src = url; preview.classList.remove('hidden'); }

        showToast('Gambar banner siap. Klik Simpan Pengumuman untuk memakai.');
    } catch (err) {
        console.error(err);
        showToast(err?.message || 'Gagal mengunggah gambar banner.', 'error');
    } finally {
        e.target.value = '';
    }
}

function fillAnnouncementForm() {
    const messageEl = document.getElementById('announcement-message');
    if (!messageEl || !state.user || document.activeElement === messageEl) return;

    const ann = state.announcement || {};
    messageEl.value = ann.message || '';

    const hiddenImage = document.getElementById('announcement-image-url');
    if (hiddenImage) hiddenImage.value = ann.image_url || '';

    const preview = document.getElementById('announcement-image-preview');
    if (preview) {
        const src = safeBannerImage(ann.image_url);
        if (src) { preview.src = src; preview.classList.remove('hidden'); }
        else { preview.classList.add('hidden'); preview.removeAttribute('src'); }
    }

    const linkEl = document.getElementById('announcement-link');
    const labelEl = document.getElementById('announcement-link-label');
    const activeEl = document.getElementById('announcement-active');

    if (linkEl) linkEl.value = ann.link_url || '';
    if (labelEl) labelEl.value = ann.link_label || '';
    if (activeEl) activeEl.checked = ann.is_active === true;
}

async function handleSaveAnnouncement(e) {
    e.preventDefault();
    if (!state.user || !sb) return;

    const payload = {
        id: 1,
        message: document.getElementById('announcement-message').value.trim().slice(0, 200),
        link_url: document.getElementById('announcement-link').value.trim(),
        link_label: document.getElementById('announcement-link-label').value.trim().slice(0, 30),
        image_url: (document.getElementById('announcement-image-url').value || '').trim(),
        is_active: document.getElementById('announcement-active').checked,
        updated_at: new Date().toISOString()
    };

    const { error } = await sb.from('site_announcement').upsert(payload);
    if (error) {
        showToast('Gagal menyimpan pengumuman.', 'error');
        return;
    }

    state.announcement = payload;
    renderSiteAnnouncement();
    showToast(payload.is_active && payload.message ? 'Pengumuman tampil di situs.' : 'Pengumuman disimpan (nonaktif).');
}

// ==================== LACAK PAKET ====================
function getCourierTrackingUrl(tracking) {
    const awb = String(tracking || '').trim();
    if (!awb) return 'https://www.google.com/search?q=lacak+paket';

    const clean = awb.replace(/\s+/g, '').toUpperCase();
    if (/^JP\d{8,}/.test(clean)) return 'https://www.jet.co.id/track?awb=' + encodeURIComponent(clean);
    if (/^(CGK|JNE)/.test(clean)) return 'https://www.jne.co.id/tracking-package?awb=' + encodeURIComponent(clean);
    if (/^(00\d{8,}|SICEPAT)/.test(clean)) return 'https://www.sicepat.com/checkAwb?awb=' + encodeURIComponent(clean);
    if (/^1\d{10,}/.test(clean)) return 'https://anteraja.id/tracking?awb=' + encodeURIComponent(clean);
    return 'https://www.google.com/search?q=' + encodeURIComponent('lacak paket ' + clean);
}

// ==================== WISHLIST / SIMPAN PRODUK ====================
function isWishlisted(productId) {
    return (state.wishlist || []).includes(productId);
}

async function toggleWishlist(productId) {
    if (!sb) return;

    if (!state.customer) {
        showToast('Masuk akun dulu untuk menyimpan produk.', 'error');
        openCustomerAuth('login');
        return;
    }

    const saved = isWishlisted(productId);
    const { error } = saved
        ? await sb.from('wishlists').delete().eq('user_id', state.customer.id).eq('product_id', productId)
        : await sb.from('wishlists').insert([{ user_id: state.customer.id, product_id: productId }]);

    if (error) {
        showToast('Gagal mengubah daftar simpanan.', 'error');
        return;
    }

    state.wishlist = saved
        ? state.wishlist.filter(id => id !== productId)
        : [...state.wishlist, productId];

    renderMarketplace();
    showToast(saved ? 'Dihapus dari simpanan.' : 'Produk disimpan ❤');
}

function setWishlistOnly(enabled) {
    state.marketWishlistOnly = Boolean(enabled);

    if (state.marketWishlistOnly && !state.customer) {
        state.marketWishlistOnly = false;
        showToast('Masuk akun dulu untuk melihat produk yang disimpan.', 'error');
        openCustomerAuth('login');
        return;
    }

    syncWishlistButton();
    renderMarketplace();
}

function syncWishlistButton() {
    const btn = document.getElementById('market-wishlist-btn');
    if (!btn) return;

    const count = (state.wishlist || []).length;
    btn.className = state.marketWishlistOnly
        ? 'px-4 py-2.5 rounded-2xl bg-rose-500 text-white border-2 border-rose-500 text-xs font-extrabold flex items-center gap-1.5 transition shrink-0'
        : 'px-4 py-2.5 rounded-2xl bg-white border-2 border-rose-200 hover:bg-rose-50 text-rose-600 text-xs font-extrabold flex items-center gap-1.5 transition shrink-0';
    btn.innerHTML = '<i data-lucide="heart" class="w-4 h-4"></i> Disimpan (' + count + ')';
    if (window.lucide) lucide.createIcons();
}

// ==================== LOGIN LINE ====================
// LINE dipasang sebagai Custom OAuth/OIDC Provider di Supabase dengan
// identifier `custom:line`. Selama provider itu belum dibuat/diaktifkan di
// Dashboard, tombol ini menampilkan pesan bahwa login LINE belum tersedia.
async function loginWithLine() {
    if (!sb) return;

    const errorBox = document.getElementById('customer-auth-error');
    try {
        const { error } = await sb.auth.signInWithOAuth({
            provider: 'custom:line',
            options: {
                redirectTo: window.location.origin + window.location.pathname,
                scopes: 'profile'
            }
        });
        if (error) throw error;
    } catch (err) {
        const message = String(err?.message || err);
        if (errorBox) {
            errorBox.textContent = /provider|not enabled|unsupported/i.test(message)
                ? 'Login LINE belum diaktifkan admin (Supabase > Authentication > Providers > custom:line).'
                : 'Gagal membuka login LINE: ' + message;
            errorBox.classList.remove('hidden');
        }
        showToast('Login LINE belum tersedia.', 'error');
    }
}

// ==================== CARI TAGIHAN LAMA TANPA AKUN ====================
async function searchGuestInvoices(e) {
    if (e) e.preventDefault();
    if (!sb) return;

    const name = (document.getElementById('guest-invoice-name')?.value || '').trim();
    const contact = (document.getElementById('guest-invoice-contact')?.value || '').trim();
    const resultBox = document.getElementById('guest-invoice-results');
    const btn = document.getElementById('guest-invoice-search-btn');

    if (!name || !contact) {
        showToast('Isi nama panggilan dan kontak yang dipakai saat memesan.', 'error');
        return;
    }

    if (btn) { btn.disabled = true; btn.textContent = 'Mencari...'; }
    try {
        const { data, error } = await sb.rpc('find_guest_invoices', { p_name: name, p_contact: contact });
        if (error) throw error;

        state.guestInvoices = Array.isArray(data) ? data : (data ? [data] : []);
        if (!resultBox) return;

        resultBox.classList.remove('hidden');
        resultBox.innerHTML = state.guestInvoices.length === 0
            ? '<p class="text-xs text-slate-500 font-semibold">Tidak ada tagihan yang cocok. Pastikan nama dan kontak sama persis seperti saat memesan, atau hubungi admin lewat LINE.</p>'
            : state.guestInvoices.map(inv => '<div class="flex items-center justify-between gap-2 p-3 rounded-xl bg-slate-50 border border-slate-200">'
                + '<div class="min-w-0"><p class="font-display font-black text-sm text-lilac-700 tracking-wider">' + escapeHtml(inv.invoice_code) + '</p>'
                + '<p class="text-[11px] text-slate-500 font-semibold">' + escapeHtml(inv.batch_info || 'Pesanan PICIQUW') + ' • ' + formatRupiah(inv.amount) + ' • ' + escapeHtml(inv.status) + '</p></div>'
                + '<button type="button" onclick="openInvoiceByCode(\'' + escapeHtml(inv.invoice_code) + '\')" class="px-3 py-1.5 rounded-xl bg-lilac-500 hover:bg-lilac-600 text-white text-[11px] font-extrabold shrink-0">Buka</button>'
                + '</div>').join('');
    } catch (err) {
        if (resultBox) {
            resultBox.classList.remove('hidden');
            resultBox.innerHTML = '<p class="text-xs text-rose-600 font-bold">' + escapeHtml(err?.message || 'Gagal mencari tagihan.') + '</p>';
        }
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Cari Tagihan'; }
    }
}

function openInvoiceByCode(code) {
    switchPage('billing');
    const input = document.getElementById('customer-invoice-code');
    if (input) input.value = code;
    lookupInvoiceByCode(code);
}

// ==================== FOTO PAKET & KABAR TELEGRAM ====================
function renderInvoiceExtras(inv) {
    const packBox = document.getElementById('inv-packing-photo');
    if (packBox) {
        const photo = safeHttpUrl(inv.packing_photo_url);
        if (photo) {
            packBox.classList.remove('hidden');
            const img = document.getElementById('inv-packing-photo-img');
            if (img) img.src = photo;
            const btn = document.getElementById('inv-packing-photo-view');
            if (btn) btn.onclick = () => openImageLightbox(photo, 'Foto paket ' + inv.invoice_code);
        } else {
            packBox.classList.add('hidden');
        }
    }

    const tgBox = document.getElementById('inv-telegram-box');
    if (!tgBox || !inv.invoice_code) return;

    const command = '/start ' + inv.invoice_code;
    tgBox.classList.remove('hidden');

    const codeEl = document.getElementById('inv-telegram-command');
    if (codeEl) codeEl.textContent = command;

    const linkEl = document.getElementById('inv-telegram-link');
    if (linkEl) linkEl.href = 'https://t.me/piciquw_notif_bot?start=' + encodeURIComponent(inv.invoice_code);

    const copyBtn = document.getElementById('inv-telegram-copy');
    if (copyBtn) copyBtn.onclick = () => copyText(command, 'Perintah Telegram disalin — tempel di chat bot.');
}

async function uploadPackingPhoto(invoiceId, inputEl) {
    const file = inputEl?.files?.[0];
    if (!file || !sb || !state.user) return;

    const inv = (state.invoices || []).find(row => row.id === invoiceId);
    if (!inv) return;

    inputEl.disabled = true;
    showToast('Mengunggah foto paket...');

    try {
        const blob = await compressImageToBlob(file, 1100, 0.8);
        const random = Array.from(crypto.getRandomValues(new Uint8Array(5)), b => b.toString(16).padStart(2, '0')).join('');
        const path = 'packing/' + inv.invoice_code + '-' + Date.now() + '-' + random + '.jpg';

        const { error: uploadErr } = await sb.storage
            .from(STORAGE_BUCKET)
            .upload(path, blob, { contentType: 'image/jpeg', upsert: false });
        if (uploadErr) throw uploadErr;

        const { data: pub } = sb.storage.from(STORAGE_BUCKET).getPublicUrl(path);
        const url = pub?.publicUrl || '';

        const { error: updateErr } = await sb.from('invoices').update({ packing_photo_url: url }).eq('id', invoiceId);
        if (updateErr) throw updateErr;

        inv.packing_photo_url = url;
        renderAdminInvoices();
        showToast('Foto paket tersimpan — customer bisa melihatnya.');
    } catch (err) {
        console.error(err);
        showToast(err?.message || 'Gagal mengunggah foto paket.', 'error');
    } finally {
        inputEl.disabled = false;
        inputEl.value = '';
    }
}

// ==================== KEBIJAKAN PEMBATALAN, REFUND & PENITIPAN ====================
// Isinya diatur admin dari Dashboard. Halaman QnA & Kontak menampilkannya sebagai accordion.
function getActivePolicies() {
    return (state.policies || []).filter(p =>
        p && p.is_active !== false && String(p.question || '').trim() && String(p.answer || '').trim()
    );
}

function renderHelpPolicies() {
    const list = document.getElementById('help-policy-list');
    const empty = document.getElementById('help-policy-empty');
    if (!list) return;

    const items = getActivePolicies();
    if (!items.length) {
        list.innerHTML = '';
        if (empty) empty.classList.remove('hidden');
        return;
    }
    if (empty) empty.classList.add('hidden');

    list.innerHTML = items.map((policy, index) =>
        '<details class="p-3.5 rounded-2xl bg-slate-50 border border-slate-200"' + (index === 0 ? ' open' : '') + '>'
        + '<summary class="text-xs sm:text-sm font-extrabold text-slate-800 cursor-pointer">' + escapeHtml(policy.question) + '</summary>'
        + '<p class="text-xs sm:text-sm text-slate-600 leading-relaxed mt-2" style="white-space: pre-line">' + escapeHtml(policy.answer) + '</p>'
        + '</details>'
    ).join('');
}

function renderPolicyAdmin() {
    const list = document.getElementById('dash-policy-list');
    if (!list) return;

    // Jangan hapus ketikan admin saat data lain ter-refresh (realtime).
    if (document.activeElement && list.contains(document.activeElement)) return;

    if (!state.user) {
        list.innerHTML = '';
        return;
    }

    const items = state.policies || [];
    if (!items.length) {
        list.innerHTML = '<p class="text-[11px] text-slate-400 font-semibold py-2">Belum ada kebijakan. Tambahkan lewat form di bawah (atau jalankan setup.sql untuk mengisi contoh awal).</p>';
        return;
    }

    list.innerHTML = items.map(policy => {
        const id = Number(policy.id);
        return '<div class="p-3 rounded-2xl bg-slate-50 border border-slate-200 space-y-2">'
            + '<div class="flex items-center justify-between gap-2">'
            + '<span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Urutan ' + escapeHtml(String(policy.sort_order ?? 0)) + '</span>'
            + '<button type="button" onclick="deletePolicyItem(' + id + ')" class="text-[10px] font-extrabold text-rose-500 hover:text-rose-600 transition">Hapus</button>'
            + '</div>'
            + '<input type="text" id="policy-question-' + id + '" maxlength="120" value="' + escapeHtml(policy.question || '') + '" class="w-full px-3.5 py-2 rounded-xl bg-white border-2 border-slate-200 focus:border-lilac-500 outline-none text-xs font-bold text-slate-800">'
            + '<textarea id="policy-answer-' + id + '" rows="3" maxlength="800" class="w-full px-3.5 py-2 rounded-xl bg-white border-2 border-slate-200 focus:border-lilac-500 outline-none text-xs text-slate-700 leading-relaxed">' + escapeHtml(policy.answer || '') + '</textarea>'
            + '<div class="flex items-center justify-between gap-2">'
            + '<label class="flex items-center gap-2 text-[10px] font-bold text-slate-500"><input type="checkbox" id="policy-active-' + id + '" class="w-3.5 h-3.5 accent-lilac-500"' + (policy.is_active !== false ? ' checked' : '') + '> Tampilkan</label>'
            + '<button type="button" onclick="savePolicyItem(' + id + ')" class="px-3.5 py-2 rounded-xl bg-lilac-600 hover:bg-lilac-700 text-white text-[11px] font-extrabold transition">Simpan Perubahan</button>'
            + '</div>'
            + '</div>';
    }).join('');
}

async function savePolicyItem(id) {
    if (!sb || !state.user) return;

    const questionEl = document.getElementById('policy-question-' + id);
    const answerEl = document.getElementById('policy-answer-' + id);
    const activeEl = document.getElementById('policy-active-' + id);
    if (!questionEl || !answerEl) return;

    const question = questionEl.value.trim().slice(0, 120);
    const answer = answerEl.value.trim().slice(0, 800);
    if (!question || !answer) {
        showToast('Pertanyaan dan jawaban tidak boleh kosong.', 'error');
        return;
    }

    const payload = {
        question,
        answer,
        is_active: activeEl ? activeEl.checked : true,
        updated_at: new Date().toISOString()
    };

    const { error } = await sb.from('site_policies').update(payload).eq('id', id);
    if (error) {
        showToast(error.message || 'Gagal menyimpan kebijakan.', 'error');
        return;
    }

    const row = (state.policies || []).find(p => Number(p.id) === Number(id));
    if (row) Object.assign(row, payload);
    renderHelpPolicies();
    renderPolicyAdmin();
    showToast('Kebijakan diperbarui.');
}

async function addPolicyItem() {
    if (!sb || !state.user) return;

    const questionEl = document.getElementById('new-policy-question');
    const answerEl = document.getElementById('new-policy-answer');
    const question = (questionEl?.value || '').trim().slice(0, 120);
    const answer = (answerEl?.value || '').trim().slice(0, 800);
    if (!question || !answer) {
        showToast('Isi pertanyaan dan jawaban dulu.', 'error');
        return;
    }

    const sortOrder = (state.policies || []).reduce((max, p) => Math.max(max, Number(p.sort_order) || 0), 0) + 1;
    const { data, error } = await sb.from('site_policies').insert({ question, answer, sort_order: sortOrder }).select().single();
    if (error) {
        showToast(error.message || 'Gagal menambah kebijakan.', 'error');
        return;
    }

    state.policies = [...(state.policies || []), data];
    if (questionEl) questionEl.value = '';
    if (answerEl) answerEl.value = '';
    renderHelpPolicies();
    renderPolicyAdmin();
    showToast('Kebijakan baru ditambahkan.');
}

async function deletePolicyItem(id) {
    if (!sb || !state.user) return;
    if (!confirm('Hapus kebijakan ini?')) return;

    const { error } = await sb.from('site_policies').delete().eq('id', id);
    if (error) {
        showToast(error.message || 'Gagal menghapus kebijakan.', 'error');
        return;
    }

    state.policies = (state.policies || []).filter(p => Number(p.id) !== Number(id));
    renderHelpPolicies();
    renderPolicyAdmin();
    showToast('Kebijakan dihapus.');
}

// PWA: cache aset statis supaya situs tetap terbuka saat sinyal jelek.
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js').catch(err => {
            console.warn('Service worker gagal didaftarkan:', err?.message || err);
        });
    });
}

// Halaman produk hasil generate (scripts/gen-product-pages.js) membuka
// index.html?produk=<id>. Tunggu data produk siap, lalu buka detailnya.
window.addEventListener('load', () => {
    const params = new URLSearchParams(window.location.search);

    // QR verifikasi tagihan: index.html?verify=PCQ-...
    const verifyCode = params.get('verify');
    if (verifyCode) openInvoiceVerification(verifyCode);

    const productId = params.get('produk');
    if (!productId) return;

    let tries = 0;
    const timer = setInterval(() => {
        tries += 1;
        if ((state.products || []).some(product => product.id === productId)) {
            clearInterval(timer);
            switchPage('market');
            openProductDetail(productId);
        } else if (tries > 24) {
            clearInterval(timer);
        }
    }, 250);
});

window.addEventListener('DOMContentLoaded', initApp);
