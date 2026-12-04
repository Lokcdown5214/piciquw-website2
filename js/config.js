// ====== KONFIGURASI SUPABASE & ADMIN PICIQUW ======
const SUPABASE_URL = "https://xljplqzbbvrvrsvruhvg.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_K4zkLYLPzIrilJbc0UjqUg_s02vKbvG";
const STORAGE_BUCKET = "piciquw-uploads";
// Bukti bayar disimpan di bucket privat (tidak ada URL publik permanen).
const PROOF_BUCKET = "piciquw-proofs";
// Email owner situs. Dipakai sebagai cadangan supaya pemilik tetap bisa masuk
// Admin Mode walau tabel `admins` di database belum dibuat (setup.sql belum
// dijalankan). Setelah tabel itu ada, daftar admin dari database yang dipakai;
// email ini tetap dianggap admin agar pemilik tidak bisa terkunci sendiri.
const OWNER_EMAIL = "jcehyungf@gmail.com";

// Kunci PUBLIK untuk notifikasi push (VAPID). Kunci privat pasangannya ada di
// .env (VAPID_PRIVATE_KEY) dan hanya dipakai scripts/send-push.js.
// Buat/ ganti pasangan kunci dengan: bun run push:keys
const VAPID_PUBLIC_KEY = "BB_arAfVpjW1db96els2jVa_sPEPFIt-iE3aaoRGmySo1mtF3UiYbWHJasi3vJ5M3IGK3ESOvYw_J-CbZ2mlcu0";

// Daftar admin lainnya ada di tabel `admins` di database dan dibaca lewat RLS.

// Domain publik situs, TANPA garis miring di akhir. Dipakai untuk og:image absolut
// (preview link di WhatsApp/LINE) dan untuk membuat sitemap.xml.
// Kosongkan kalau domainnya belum ada — situs tetap jalan normal.
const SITE_URL = "https://lokcdown5214.github.io/piciquw-website2";

// Tarif estimasi ongkir untuk kalkulator di halaman Layanan (Rupiah).
// Angka ini HANYA perkiraan internal, bukan penawaran resmi — ongkir asli
// dihitung Shopee saat checkout link packing. Silakan sesuaikan base (ongkir
// dasar) dan perKg (tambahan per kilogram) sesuai tarif admin.
// etaDays = perkiraan total hari dari PO dibuka sampai paket di tangan customer.
// Dipakai untuk label "estimasi tiba" di pelacakan batch dan simulasi total.
const SHIPPING_ESTIMATE = {
    KR:   { base: 30000, perKg: 85000, etaDays: 21 },
    CH:   { base: 28000, perKg: 75000, etaDays: 25 },
    JP:   { base: 32000, perKg: 95000, etaDays: 18 },
    THAI: { base: 27000, perKg: 70000, etaDays: 14 }
};

// Data untuk halaman Kalkulator Harga (konversi harga barang).
// kurs = perkiraan nilai 1 mata uang lokal dalam Rupiah. Admin bisa mengubahnya
//        lewat Pengaturan Negara (tabel country_settings); nilai ini cadangan.
// short = label pendek untuk pilihan negara di kalkulator.
const SIM_COUNTRY_RATES = {
    KR:   { name: 'Korea',    short: 'KR',   flag: 'kr', symbol: '₩', currencyName: 'Won',  kurs: 11 },
    CH:   { name: 'China',    short: 'CH',   flag: 'cn', symbol: '¥', currencyName: 'Yuan', kurs: 2300 },
    JP:   { name: 'Jepang',   short: 'JP',   flag: 'jp', symbol: '¥', currencyName: 'Yen',  kurs: 105 },
    THAI: { name: 'Thailand', short: 'THAI', flag: 'th', symbol: '฿', currencyName: 'Baht', kurs: 460 }
};

// Angka pencapaian yang tampil di beranda (bagian kartu statistik).
// Ubah di sini kalau angkanya berubah; tidak perlu menyentuh index.html.
const HOME_STATS = {
    ordersDone: 6000,   // pesanan selesai
    testimonials: 4500, // jumlah testimoni pembeli
    rating: 5.0,        // rating Shopee
    since: 2023         // berdiri sejak
};

// Konfigurasi Denda Keterlambatan
const GRACE_PERIOD_DAYS = 3;
const LATE_FEE_PER_DAY = 2000;
const DAY_IN_MS = 24 * 60 * 60 * 1000;
// ==================================================
// Catatan: pemuat logo & watermark sekarang ada di js/logo.js
