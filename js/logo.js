// ====== PEMUAT LOGO & WATERMARK YANG TAHAN GANGGUAN JARINGAN ======
// Dimuat di <head> supaya fungsi-fungsi ini sudah ada sebelum gambar logo mulai dimuat.
//
// Penyebab bug lama: kalau gambar logo gagal dimuat SEKALI saja (jaringan putus sesaat / server lambat),
// kode lama langsung mencoba nama file lain, lalu menghapus <img> dari halaman. Logo dan watermark memakai
// file yang sama, jadi keduanya hilang sampai halaman di-refresh.
//
// Sekarang: (1) file utama dicoba ulang beberapa kali, (2) baru mencoba nama file cadangan,
// (3) elemen <img> TIDAK PERNAH dihapus, (4) dicoba lagi otomatis saat koneksi kembali / tab dibuka lagi.

const LOGO_RETRY_DELAYS = [500, 1500];                 // jeda coba ulang file utama (ms)
const LOGO_RECOVERY_DELAYS = [8000, 20000, 45000];     // jeda mengulang dari awal bila semua gagal (ms)
const LOGO_ALTERNATE_FILES = [                         // nama file lama sebagai cadangan terakhir
    'Logo Piciquw_2.jpg',
    'Logo_Piciquw.jpg',
    'Logo Piciquw.jpg',
    'logo-piciquw.jpg',
    'logo-piciquw.png',
    'logo.png'
];

function logoCacheBust(url) {
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'r=' + Date.now();
}

function logoNeedsRestart(imgEl) {
    // Gambar sudah selesai diproses browser tetapi hasilnya kosong = gagal dimuat
    return imgEl.complete && imgEl.naturalWidth === 0;
}

// Dipanggil otomatis oleh onerror pada <img data-logo>
function handleLogoFallback(imgEl) {
    if (!imgEl) return;

    if (!imgEl.dataset.logoPrimary) {
        imgEl.dataset.logoPrimary = imgEl.getAttribute('src') || '';
        imgEl.dataset.logoStep = '0';   // 0 = file utama, n = file cadangan ke-n
        imgEl.dataset.logoTry = '0';    // jumlah coba ulang file utama
    }
    imgEl.dataset.logoState = 'error';  // sembunyikan ikon gambar rusak selama mencoba ulang

    const step = Number(imgEl.dataset.logoStep);
    const tries = Number(imgEl.dataset.logoTry);

    // 1) File utama: coba ulang dulu, kegagalan jaringan biasanya hanya sesaat
    if (step === 0 && tries < LOGO_RETRY_DELAYS.length) {
        imgEl.dataset.logoTry = String(tries + 1);
        setTimeout(() => { imgEl.src = logoCacheBust(imgEl.dataset.logoPrimary); }, LOGO_RETRY_DELAYS[tries]);
        return;
    }

    // 2) Coba nama file cadangan satu per satu
    if (step < LOGO_ALTERNATE_FILES.length) {
        imgEl.dataset.logoStep = String(step + 1);
        imgEl.src = LOGO_ALTERNATE_FILES[step];
        return;
    }

    // 3) Semua gagal: tampilkan huruf "P" sementara, lalu coba lagi dari awal nanti
    imgEl.dataset.logoState = 'failed';
    scheduleLogoRecovery(imgEl);
}

// Dipanggil otomatis oleh onload pada <img data-logo>
function handleLogoLoaded(imgEl) {
    imgEl.removeAttribute('data-logo-state');
}

function restartLogo(imgEl) {
    if (!imgEl || !logoNeedsRestart(imgEl)) return;
    imgEl.dataset.logoStep = '0';
    imgEl.dataset.logoTry = '0';
    imgEl.src = logoCacheBust(imgEl.dataset.logoPrimary || imgEl.getAttribute('src'));
}

function scheduleLogoRecovery(imgEl) {
    const n = Number(imgEl.dataset.logoRecoveries || 0);
    if (n >= LOGO_RECOVERY_DELAYS.length) return;
    imgEl.dataset.logoRecoveries = String(n + 1);
    setTimeout(() => restartLogo(imgEl), LOGO_RECOVERY_DELAYS[n]);
}

function restartFailedLogos() {
    document.querySelectorAll('img[data-logo]').forEach(restartLogo);
}

// Koneksi kembali, tab dibuka lagi, atau halaman dipulihkan dari cache browser -> coba lagi logo yang gagal
window.addEventListener('online', restartFailedLogos);
window.addEventListener('pageshow', restartFailedLogos);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) restartFailedLogos();
});

// Jaga-jaga: gambar yang sudah gagal sebelum handler sempat berjalan
window.addEventListener('load', () => {
    document.querySelectorAll('img[data-logo]').forEach(img => {
        if (logoNeedsRestart(img) && !img.dataset.logoState) handleLogoFallback(img);
    });
});
