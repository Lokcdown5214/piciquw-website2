// ====== KONFIGURASI SUPABASE & ADMIN PICIQUW ======
const SUPABASE_URL = "https://xljplqzbbvrvrsvruhvg.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_K4zkLYLPzIrilJbc0UjqUg_s02vKbvG";
const STORAGE_BUCKET = "piciquw-uploads";
// Bukti bayar disimpan di bucket privat (tidak ada URL publik permanen).
const PROOF_BUCKET = "piciquw-proofs";
// Daftar admin (email) sengaja TIDAK ditulis di sini. Datanya ada di tabel
// `admins` di database dan dibaca lewat RLS, supaya tidak terekspos di file publik.

// Domain publik situs, TANPA garis miring di akhir. Dipakai untuk og:image absolut
// (preview link di WhatsApp/LINE) dan untuk membuat sitemap.xml.
// Kosongkan kalau domainnya belum ada — situs tetap jalan normal.
const SITE_URL = "https://lokcdown5214.github.io/piciquw-website2";

// Konfigurasi Denda Keterlambatan
const GRACE_PERIOD_DAYS = 3;
const LATE_FEE_PER_DAY = 2000;
const DAY_IN_MS = 24 * 60 * 60 * 1000;
// ==================================================
// Catatan: pemuat logo & watermark sekarang ada di js/logo.js
