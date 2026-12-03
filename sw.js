// Service worker PICIQUW: simpan aset statis supaya situs tetap terbuka saat sinyal jelek.
// Halaman HTML tetap diambil dari jaringan lebih dulu, jadi perubahan konten tidak tertahan cache.
const CACHE_NAME = 'piciquw-v13';
const PRECACHE = [
    './',
    './index.html',
    './404.html',
    './css/tailwind.css',
    './css/style.css',
    './js/app.js',
    './js/content.js',
    './js/logo.js',
    './assets/logo-piciquw-256.jpg',
    './assets/logo-piciquw-800.jpg'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(PRECACHE).catch(() => undefined))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    // Supabase, font, dan CDN lain jangan di-cache: datanya harus selalu segar.
    if (url.origin !== self.location.origin) return;

    // Dokumen HTML: jaringan dulu, cache hanya saat offline.
    if (request.mode === 'navigate' || (request.headers.get('accept') || '').includes('text/html')) {
        event.respondWith(
            fetch(request)
                .then((response) => {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => undefined);
                    return response;
                })
                .catch(() => caches.match(request).then((cached) => cached || caches.match('./index.html')))
        );
        return;
    }

    // Aset statis: cache dulu, perbarui di belakang layar.
    event.respondWith(
        caches.match(request).then((cached) => {
            if (cached) return cached;
            return fetch(request).then((response) => {
                if (response.ok) {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => undefined);
                }
                return response;
            });
        })
    );
});
