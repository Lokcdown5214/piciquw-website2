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

// Daftar admin lainnya ada di tabel `admins` di database dan dibaca lewat RLS.

// Domain publik situs, TANPA garis miring di akhir. Dipakai untuk og:image absolut
// (preview link di WhatsApp/LINE) dan untuk membuat sitemap.xml.
// Kosongkan kalau domainnya belum ada — situs tetap jalan normal.
const SITE_URL = "https://lokcdown5214.github.io/piciquw-website2";

// Tarif estimasi ongkir untuk kalkulator di halaman Layanan (Rupiah).
// Angka ini HANYA perkiraan internal, bukan penawaran resmi — ongkir asli
// dihitung Shopee saat checkout link packing. Silakan sesuaikan base (ongkir
// dasar) dan perKg (tambahan per kilogram) sesuai tarif admin.
const SHIPPING_ESTIMATE = {
    KR:   { base: 30000, perKg: 85000 },
    CH:   { base: 28000, perKg: 75000 },
    JP:   { base: 32000, perKg: 95000 },
    THAI: { base: 27000, perKg: 70000 }
};

// Konfigurasi Denda Keterlambatan
const GRACE_PERIOD_DAYS = 3;
const LATE_FEE_PER_DAY = 2000;
const DAY_IN_MS = 24 * 60 * 60 * 1000;
// ==================================================
// Catatan: pemuat logo & watermark sekarang ada di js/logo.js
