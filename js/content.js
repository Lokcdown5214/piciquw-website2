// ====== KONFIGURASI CONTACT PERSON & SOSMED PICIQUW (LINE & X SAJA) ======
const PICIQUW_SOCIALS = [
    {
        platform: 'LINE Admin',
        shortName: 'LINE',
        handle: '@piciquw',
        copyValue: '@piciquw',
        url: 'https://line.me/ti/p/xB6NJvKz2t',
        desc: 'Konfirmasi kendala tagihan, bukti transfer, & pertanyaan mendesak.',
        badge: 'Contact Person',
        accentBg: 'bg-emerald-100 text-[#06C755]',
        btnBg: 'bg-[#06C755] hover:bg-[#05b34c] text-white',
        svgIcon: `<svg viewBox="0 0 24 24" class="w-5 h-5 fill-current" aria-hidden="true"><path d="M19.365 9.863c.349 0 .63.285.63.631 0 .345-.281.63-.63.63H17.61v1.125h1.755c.349 0 .63.283.63.63 0 .344-.281.629-.63.629h-2.386c-.345 0-.627-.285-.627-.629V8.108c0-.345.282-.63.63-.63h2.386c.346 0 .627.285.627.63 0 .349-.281.63-.63.63H17.61v1.125h1.755zm-3.855 3.016c0 .27-.174.51-.432.596-.064.021-.133.031-.199.031-.211 0-.391-.09-.51-.25l-2.443-3.317v2.94c0 .344-.279.629-.631.629-.346 0-.626-.285-.626-.629V8.108c0-.27.173-.51.43-.595.06-.023.136-.033.194-.033.195 0 .375.104.495.254l2.462 3.33V8.108c0-.345.282-.63.63-.63.345 0 .63.285.63.63v4.771zm-5.741 0c0 .344-.282.629-.631.629-.345 0-.627-.285-.627-.629V8.108c0-.345.282-.63.63-.63.346 0 .628.285.628.63v4.771zm-2.466.629H4.917c-.345 0-.63-.285-.63-.629V8.108c0-.345.285-.63.63-.63.348 0 .63.285.63.63v4.141h1.756c.348 0 .629.283.629.63 0 .344-.282.629-.629.629M24 10.314C24 4.943 18.615.572 12 .572S0 4.943 0 10.314c0 4.811 4.27 8.842 10.035 9.608.391.082.923.258 1.058.59.12.301.079.766.038 1.08l-.164 1.02c-.045.301-.24 1.186 1.049.645 1.291-.539 6.916-4.078 9.436-6.975C23.176 14.393 24 12.458 24 10.314"/></svg>`
    },
    {
        platform: 'X (Twitter)',
        shortName: 'X',
        handle: '@gopiciquw',
        copyValue: '@gopiciquw',
        url: 'https://x.com/gopiciquw',
        desc: 'Live update perjalanan batch, slot PO cepat, & pengumuman pelunasan.',
        badge: 'Live Info & PO',
        accentBg: 'bg-slate-200 text-slate-900',
        btnBg: 'bg-slate-900 hover:bg-slate-800 text-white',
        svgIcon: `<svg viewBox="0 0 24 24" class="w-4 h-4 fill-current" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>`
    }
];

const PICIQUW_QNA = [
    {
        category: 'Shopee & Layanan',
        question: 'Apa bedanya opsi "CO Shopee" dan "Ditimbun" saat pembayaran?',
        answer: '<strong>CO Shopee:</strong> begitu bukti pembayaran kamu kirim, link checkout packing Shopee langsung muncul di halaman Cek Tagihan (tidak perlu menunggu tagihan dinyatakan lunas) untuk pengiriman barang ke rumah.<br><strong>Ditimbun:</strong> barang disimpan dulu oleh admin, jadi tidak ada link checkout Shopee yang diberikan.<br>Opsi dipilih saat mengirim bukti pembayaran. Jika ingin mengubahnya sebelum dinyatakan lunas, kirim ulang bukti bayar dengan opsi yang baru.'
    },
    {
        category: 'Batch & Pengiriman',
        question: 'Bagaimana cara mengecek posisi paket batch pesanan saya?',
        answer: 'Buka menu <strong>Batch Tracker</strong> di bagian atas halaman, lalu pilih negara asal pesanan kamu (<strong>Batch KR, CH, JP, atau THAI</strong>). Kamu bisa langsung melihat tahapan terkini batch pesananmu beserta catatan update dari admin.'
    },
    {
        category: 'Batch & Pengiriman',
        question: 'Apa arti dari 7 tahapan status di Batch Tracker?',
        answer: '1. <strong>Pre-order (PO):</strong> Pesanan sedang diproses/dibeli.<br>2. <strong>Shipping:</strong> Barang dikirim dari seller ke gudang negara asal.<br>3. <strong>WH Luar:</strong> Paket sudah tiba dan dikonsolidasi di gudang negara asal.<br>4. <strong>OTW INA:</strong> Paket sedang dalam perjalanan menuju Indonesia.<br>5. <strong>WH INA:</strong> Paket sudah mendarat di gudang Indonesia & sedang disortir.<br>6. <strong>Pelunasan:</strong> Tagihan pelunasan sudah diterbitkan untuk dibayar.<br>7. <strong>Done:</strong> Pesanan sudah selesai & dikirim ke alamatmu.'
    },
    {
        category: 'Tagihan & Denda',
        question: 'Bagaimana cara cek tagihan dan melakukan pembayaran?',
        answer: 'Masuk ke menu <strong>Cek Tagihan</strong>, masukkan kode tagihan unik yang diberikan admin (contoh: <code>PCQ-7K4M-X9QA</code>), lalu klik <strong>Lihat Tagihan</strong>. Lakukan transfer sesuai nominal total yang tertera melalui <strong>QRIS</strong> atau rekening bank/e-wallet yang tersedia, kemudian unggah screenshot bukti bayar pada formulir di bagian bawah halaman tersebut.'
    },
    {
        category: 'Tagihan & Denda',
        question: 'Berapa lama batas waktu pembayaran sebelum terkena denda?',
        answer: 'Setiap tagihan memiliki masa <strong>bebas denda selama 3 hari (72 jam)</strong> sejak tagihan dibuat (kamu bisa melihat hitung mundur waktunya secara langsung di halaman tagihan). Jika melewati batas 3 hari dan belum dikonfirmasi lunas oleh admin, dikenakan denda keterlambatan <strong>Rp 2.000 / hari</strong> yang otomatis berhenti saat status diubah menjadi <strong>Lunas</strong>.'
    },
    {
        category: 'Tagihan & Denda',
        question: 'Kenapa status tagihan saya berubah menjadi "Bukti Ditolak"?',
        answer: 'Status ini muncul jika foto bukti transfer buram, terpotong, atau nominal/tujuan transfer belum sesuai. Kamu cukup membuka kembali kode tagihanmu, membaca catatan admin (jika ada), lalu mengunggah ulang screenshot bukti pembayaran yang jelas.'
    },
    {
        category: 'Shopee & Layanan',
        question: 'Kapan dan di mana saya bisa mendapatkan link checkout packing Shopee?',
        answer: 'Jika kamu memilih opsi <strong>CO Shopee</strong> saat mengirim bukti bayar, kotak berwarna oranye bertuliskan <strong>Link Checkout Packing Shopee</strong> langsung muncul di halaman Cek Tagihanmu begitu bukti pembayaran terkirim — tidak perlu menunggu tagihan berubah menjadi Lunas. Kalau link belum diisi admin, kotak itu akan menampilkan pesan untuk mengecek kembali nanti, dan link muncul otomatis tanpa perlu refresh. Silakan klik tombol berwarna oranye untuk checkout biaya packing & ongkir lokal ke rumahmu.'
    },
    {
        category: 'Shopee & Layanan',
        question: 'Apakah saya bisa mengganti alamat tujuan pengiriman?',
        answer: 'Bisa! Karena pengiriman lokal ke rumah menggunakan checkout Shopee setelah tagihan lunas, kamu cukup memastikan alamat penerima di akun Shopee kamu sudah benar sebelum melakukan checkout link packing. Jika ada permintaan khusus, silakan hubungi <strong>LINE Admin PICIQUW</strong>.'
    }
];
// =========================================================================

const COUNTRIES = [
    { code: 'KR', name: 'Batch KR', fullName: 'Korea', flag: '<img src="https://flagcdn.com/w40/kr.png" alt="KR" class="w-5 h-3.5 sm:w-7 sm:h-5 object-cover rounded shadow-sm inline-block shrink-0">' },
    { code: 'CH', name: 'Batch CH', fullName: 'China', flag: '<img src="https://flagcdn.com/w40/cn.png" alt="CN" class="w-5 h-3.5 sm:w-7 sm:h-5 object-cover rounded shadow-sm inline-block shrink-0">' },
    { code: 'JP', name: 'Batch JP', fullName: 'Jepang', flag: '<img src="https://flagcdn.com/w40/jp.png" alt="JP" class="w-5 h-3.5 sm:w-7 sm:h-5 object-cover rounded shadow-sm inline-block shrink-0">' },
    { code: 'THAI', name: 'Batch THAI', fullName: 'Thailand', flag: '<img src="https://flagcdn.com/w40/th.png" alt="TH" class="w-5 h-3.5 sm:w-7 sm:h-5 object-cover rounded shadow-sm inline-block shrink-0">' }
];
