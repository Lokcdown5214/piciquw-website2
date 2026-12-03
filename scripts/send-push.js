// Kirim notifikasi web push ke perangkat yang sudah berlangganan.
// Jalankan: bun run push -- --title "Pembayaran masuk" --body "PCQ-... sudah Lunas" [--url "/?page=dashboard"] [--role admin]
//
// Butuh di .env:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   (sudah dipakai skrip lain)
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY       (buat dengan: bun run push:keys)
import { readFileSync } from 'node:fs';
import * as webpushModule from 'web-push';

// web-push masih CommonJS; Bun kadang membungkusnya dalam `default`.
const webpush = webpushModule.sendNotification ? webpushModule : webpushModule.default;

const envPath = new URL('../.env', import.meta.url);
const env = {};
try {
    for (const line of readFileSync(envPath, 'utf8').split('\n')) {
        const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
        if (match) env[match[1]] = match[2].trim();
    }
} catch {
    console.error('File .env tidak ditemukan.');
    process.exit(1);
}

const args = process.argv.slice(2);
const readArg = (name, fallback = '') => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const title = readArg('title', 'PICIQUW');
const body = readArg('body', '');
const url = readArg('url', '/');
const role = readArg('role', '');

const supabaseUrl = (env.SUPABASE_URL || 'https://xljplqzbbvrvrsvruhvg.supabase.co').replace(/\/+$/, '');
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY || '';
const publicKey = env.VAPID_PUBLIC_KEY || '';
const privateKey = env.VAPID_PRIVATE_KEY || '';

if (!body) {
    console.error('Isi pesan wajib: --body "teks notifikasi"');
    process.exit(1);
}
if (!serviceKey || !publicKey || !privateKey) {
    console.error('SUPABASE_SERVICE_ROLE_KEY / VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY belum lengkap di .env.');
    process.exit(1);
}

webpush.setVapidDetails('mailto:jcehyungf@gmail.com', publicKey, privateKey);

const query = role ? `?role=eq.${encodeURIComponent(role)}` : '';
const response = await fetch(`${supabaseUrl}/rest/v1/push_subscriptions?select=id,endpoint,p256dh,auth${query ? '&' + query.slice(1) : ''}`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }
});

if (!response.ok) {
    console.error('Gagal mengambil daftar langganan:', response.status, await response.text());
    process.exit(1);
}

const subscriptions = await response.json();
if (subscriptions.length === 0) {
    console.log('Belum ada perangkat yang berlangganan notifikasi.');
    process.exit(0);
}

const payload = JSON.stringify({ title, body, url });
let sent = 0;
const stale = [];

for (const row of subscriptions) {
    try {
        await webpush.sendNotification({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, payload);
        sent += 1;
    } catch (error) {
        // 404/410 = langganan sudah tidak berlaku (aplikasi dihapus/browser reset).
        if (error?.statusCode === 404 || error?.statusCode === 410) stale.push(row.id);
        else console.warn('Gagal kirim ke satu perangkat:', error?.statusCode || error?.message);
    }
}

if (stale.length > 0) {
    const list = stale.map(id => `"${id}"`).join(',');
    await fetch(`${supabaseUrl}/rest/v1/push_subscriptions?id=in.(${list})`, {
        method: 'DELETE',
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }
    });
}

console.log(`Terkirim ke ${sent} perangkat. ${stale.length} langganan kedaluwarsa dibersihkan.`);
