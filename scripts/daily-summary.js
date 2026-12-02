#!/usr/bin/env bun
/**
 * Ringkasan harian PICIQUW ke bot Telegram.
 *
 *   SUPABASE_SERVICE_ROLE_KEY=... TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... \
 *     bun run summary
 *
 * Isinya:
 *  - Omzet hari ini (tagihan Lunas hari ini) + jumlah pesanan marketplace masuk hari ini
 *  - Tagihan yang masih menunggu pembayaran / verifikasi
 *  - Barang yang paling ditunggu customer (tabel restock_requests) -> petunjuk restock
 *
 * Opsi:
 *   --dry-run        tampilkan pesan tanpa mengirim
 *   --hours=24       rentang laporan (default 24 jam terakhir)
 */

const baseUrl = (process.env.SUPABASE_URL || 'https://xljplqzbbvrvrsvruhvg.supabase.co').replace(/\/+$/, '');
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const botToken = process.env.TELEGRAM_BOT_TOKEN || '';
const chatId = process.env.TELEGRAM_CHAT_ID || '';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const hoursArg = args.find((a) => a.startsWith('--hours='));
const hours = Math.max(1, Math.min(168, Number(hoursArg ? hoursArg.split('=')[1] : 24) || 24));

if (!serviceKey) {
    console.error('SUPABASE_SERVICE_ROLE_KEY belum diset (jangan disimpan di file proyek).');
    process.exit(1);
}

if (!dryRun && (!botToken || !chatId)) {
    console.error('TELEGRAM_BOT_TOKEN dan TELEGRAM_CHAT_ID belum diset. Tambahkan --dry-run untuk mencoba tanpa kirim.');
    process.exit(1);
}

const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };

async function rest(path) {
    const res = await fetch(`${baseUrl}/rest/v1/${path}`, { headers });
    if (!res.ok) {
        const body = (await res.text()).slice(0, 300);
        throw new Error(`gagal mengambil data (HTTP ${res.status}): ${body}`);
    }
    return res.json();
}

function rupiah(value) {
    return 'Rp ' + new Intl.NumberFormat('id-ID').format(Math.round(Number(value) || 0));
}

function escapeHtml(text) {
    return String(text == null ? '' : text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();

// Tiap bagian dibuat toleran: kalau satu tabel belum ada di database, sisanya tetap dilaporkan.
async function safeRest(path, fallback) {
    try {
        return await rest(path);
    } catch (err) {
        console.warn(`Lewati ${path.split('?')[0]}: ${err.message}`);
        return fallback;
    }
}

const [invoices, products, restock] = await Promise.all([
    safeRest(`invoices?select=invoice_code,status,amount,paid_at_server,lunas_at,created_at,batch_info&order=created_at.desc&limit=1000`, null),
    safeRest(`products?select=id,name,stock,is_sold_out,is_active`, []),
    safeRest(`restock_requests?select=product_id,contact,created_at&order=created_at.desc&limit=500`, [])
]);

if (!Array.isArray(invoices)) {
    console.error('Gagal membaca tabel invoices. Pastikan SUPABASE_SERVICE_ROLE_KEY benar dan supabase/setup.sql sudah dijalankan.');
    process.exit(1);
}

const productById = new Map((products || []).map((p) => [p.id, p]));
const all = invoices || [];

const paidToday = all.filter((inv) => {
    const stamp = inv.paid_at_server || inv.lunas_at;
    if (inv.status !== 'Lunas' || !stamp) return false;
    const time = new Date(stamp).getTime();
    return Number.isFinite(time) && time >= new Date(since).getTime();
});

const newOrders = all.filter((inv) => inv.batch_info === 'Marketplace' && new Date(inv.created_at).getTime() >= new Date(since).getTime());

const unpaid = all.filter((inv) => inv.status === 'Belum Bayar');
const waiting = all.filter((inv) => inv.status === 'Menunggu Verifikasi');

const revenue = paidToday.reduce((sum, inv) => sum + (Number(inv.amount) || 0), 0);

// Restock: hitung berapa orang menunggu tiap produk (maks 8 produk teratas).
const waitingByProduct = new Map();
for (const row of restock || []) {
    if (!row.product_id) continue;
    const entry = waitingByProduct.get(row.product_id) || { count: 0, lastContact: '' };
    entry.count += 1;
    if (!entry.lastContact) entry.lastContact = row.contact || '';
    waitingByProduct.set(row.product_id, entry);
}

const topRestock = [...waitingByProduct.entries()]
    .map(([productId, entry]) => ({
        name: productById.get(productId)?.name || 'Produk (sudah dihapus)',
        stock: Number(productById.get(productId)?.stock) || 0,
        count: entry.count
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

const lowStock = (products || [])
    .filter((p) => p.is_active && !p.is_sold_out && Number(p.stock) >= 0 && Number(p.stock) < 3)
    .sort((a, b) => Number(a.stock) - Number(b.stock))
    .slice(0, 8);

const lines = [];
lines.push(`📊 <b>Ringkasan PICIQUW</b> (${hours} jam terakhir)`);
lines.push('');
lines.push(`✅ Omzet lunas: <b>${rupiah(revenue)}</b> dari ${paidToday.length} tagihan`);
lines.push(`🛍️ Pesanan marketplace baru: <b>${newOrders.length}</b>`);
lines.push(`💳 Belum bayar: <b>${unpaid.length}</b> • ⏳ Menunggu verifikasi: <b>${waiting.length}</b>`);

if (lowStock.length > 0) {
    lines.push('');
    lines.push('📦 <b>Stok menipis (&lt;3):</b>');
    for (const p of lowStock) lines.push(`• ${escapeHtml(p.name)} — sisa ${p.stock}`);
}

if (topRestock.length > 0) {
    lines.push('');
    lines.push('🔔 <b>Paling ditunggu customer (minta dikabari saat restock):</b>');
    for (const r of topRestock) lines.push(`• ${escapeHtml(r.name)} — ${r.count} orang${r.stock <= 0 ? ' (habis)' : ''}`);
} else {
    lines.push('');
    lines.push('🔔 Belum ada permintaan restock.');
}

if (unpaid.length > 0) {
    lines.push('');
    lines.push('⏰ <b>Tagihan belum dibayar (terbaru):</b>');
    for (const inv of unpaid.slice(0, 5)) {
        lines.push(`• ${escapeHtml(inv.invoice_code)} — ${rupiah(inv.amount)}`);
    }
    if (unpaid.length > 5) lines.push(`… dan ${unpaid.length - 5} lainnya`);
}

const text = lines.join('\n');

if (dryRun) {
    console.log(text.replace(/<[^>]+>/g, ''));
    process.exit(0);
}

const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true })
});

if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    console.error(`Gagal mengirim ringkasan (HTTP ${res.status}): ${body}`);
    process.exit(1);
}

console.log('Ringkasan harian terkirim ke Telegram.');
