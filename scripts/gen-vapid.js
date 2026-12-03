// Membuat pasangan kunci VAPID untuk notifikasi push.
// Jalankan: bun run push:keys
//
// Kunci PUBLIK dicetak ke layar (aman, memang harus ada di browser).
// Kunci PRIVAT ditulis langsung ke .env — tidak pernah ditampilkan di layar.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import * as webpushModule from 'web-push';

// web-push masih CommonJS; Bun kadang membungkusnya dalam `default`.
const webpush = webpushModule.generateVAPIDKeys ? webpushModule : webpushModule.default;

const envPath = new URL('../.env', import.meta.url);

// Pakai ulang kunci yang sudah ada supaya langganan lama tidak rusak.
if (existsSync(envPath)) {
    const current = readFileSync(envPath, 'utf8');
    const existingPublic = current.match(/^VAPID_PUBLIC_KEY=(.+)$/m);
    const existingPrivate = current.match(/^VAPID_PRIVATE_KEY=(.+)$/m);
    if (existingPublic && existingPrivate) {
        console.log('Kunci VAPID sudah ada di .env. Kunci publik:');
        console.log(existingPublic[1].trim());
        process.exit(0);
    }
}

const keys = webpush.generateVAPIDKeys();

const envBody = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
const cleaned = envBody
    .split('\n')
    .filter(line => !/^VAPID_(PUBLIC|PRIVATE)_KEY=/.test(line))
    .join('\n')
    .replace(/\n+$/, '');

writeFileSync(
    envPath,
    `${cleaned}${cleaned ? '\n' : ''}VAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}\n`,
    'utf8'
);

console.log('Kunci VAPID baru dibuat.');
console.log('1) .env sudah diisi VAPID_PUBLIC_KEY & VAPID_PRIVATE_KEY (jangan di-commit).');
console.log('2) Tempel kunci publik ini ke VAPID_PUBLIC_KEY di js/config.js:');
console.log(keys.publicKey);
