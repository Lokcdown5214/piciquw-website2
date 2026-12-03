// Service worker PICIQUW: simpan aset statis supaya situs tetap terbuka saat sinyal jelek.
// Halaman HTML tetap diambil dari jaringan lebih dulu, jadi perubahan konten tidak tertahan cache.
const CACHE_NAME = 'piciquw-v25';
const PRECACHE = [
    './',
    './index.html',
    './404.html',
    './css/tailwind.css',
    './css/style.css',
    './js/app.js',
    './js/vendor/qrcode.bundle.js',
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

// Notifikasi push dari scripts/send-push.js (payload: { title, body, url }).
self.addEventListener('push', (event) => {
    let payload = { title: 'PICIQUW', body: '', url: './' };
    try {
        if (event.data) payload = { ...payload, ...event.data.json() };
    } catch (err) {
        if (event.data) payload.body = event.data.text();
    }

    event.waitUntil(self.registration.showNotification(payload.title || 'PICIQUW', {
        body: payload.body || '',
        icon: './assets/logo-piciquw-256.jpg',
        badge: './assets/logo-piciquw-256.jpg',
        data: { url: payload.url || './' },
        vibrate: [80, 40, 80]
    }));
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    let target = './';
    try {
        target = new URL(event.notification.data?.url || './', self.location.origin).href;
    } catch (err) {
        target = self.location.origin + '/index.html';
    }

    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
            for (const client of list) {
                if (client.url === target && 'focus' in client) return client.focus();
            }
            return self.clients.openWindow ? self.clients.openWindow(target) : undefined;
        })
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
