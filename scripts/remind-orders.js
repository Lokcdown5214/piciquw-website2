#!/usr/bin/env bun
/**
 * Kirim pengingat Telegram untuk pesanan marketplace yang hampir kedaluwarsa.
 *
 * CARA PAKAI
 *   SUPABASE_SERVICE_ROLE_KEY=sb_secret_xxx \
 *   TELEGRAM_BOT_TOKEN=123456:ABC... \
 *   TELEGRAM_CHAT_ID=123456789 \
 *   bun run remind
 *
 *   Key & token diambil HANYA dari environment variable, tidak pernah ditulis ke file.
 *   Service role key: Supabase -> Project Settings -> API Keys -> Secret keys.
 *   Bot token & chat id: buat bot lewat @BotFather, lalu kirim pesan ke bot itu
 *   sekali supaya chat id-nya bisa dilihat lewat getUpdates.
 *
 * Opsi:
 *   --hours=6     kirim pengingat untuk pesanan yang sisa waktunya <= 6 jam (default 6)
 *   --dry-run     tampilkan pesan tanpa mengirim
 *
 * PENJADWALAN (Windows, tiap jam)
 *   bun run remind:install
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const hoursArg = args.find((a) => a.startsWith("--hours="));
const remindWithinHours = Math.max(1, Number(hoursArg ? hoursArg.split("=")[1] : 6) || 6);

const baseUrl = (process.env.SUPABASE_URL || "https://xljplqzbbvrvrsvruhvg.supabase.co").replace(/\/+$/, "");
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
const chatId = process.env.TELEGRAM_CHAT_ID || "";

if (!serviceKey) {
  console.error("SUPABASE_SERVICE_ROLE_KEY belum diset (jangan disimpan di file proyek).");
  process.exit(1);
}
if (!dryRun && (!botToken || !chatId)) {
  console.error("TELEGRAM_BOT_TOKEN dan TELEGRAM_CHAT_ID belum diset. Tambahkan --dry-run untuk mencoba tanpa kirim.");
  process.exit(1);
}

const stateFile = join(process.cwd(), "backups", "_reminder-state.json");

/** @returns {Record<string, string>} invoice_code -> waktu kirim terakhir (ISO) */
function loadState() {
  try {
    if (!existsSync(stateFile)) return {};
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}

function saveState(state) {
  try {
    writeFileSync(stateFile, JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn("Gagal menyimpan state pengingat:", err.message || err);
  }
}

function rupiah(value) {
  return "Rp " + Number(value || 0).toLocaleString("id-ID");
}

async function fetchExpiringOrders(expiryHours) {
  const now = Date.now();
  // Pesanan dibuat antara (sekarang - expiry) dan (sekarang - expiry + jendela pengingat).
  const oldest = new Date(now - expiryHours * 3600 * 1000).toISOString();
  const newest = new Date(now - (expiryHours - remindWithinHours) * 3600 * 1000).toISOString();

  // select=* supaya skrip tetap jalan walau kolom baru (unique_code) belum ada di database.
  const url =
    `${baseUrl}/rest/v1/invoices?select=*` +
    `&status=eq.Belum%20Bayar&batch_info=eq.Marketplace` +
    `&created_at=gte.${encodeURIComponent(oldest)}&created_at=lte.${encodeURIComponent(newest)}` +
    `&order=created_at.asc&limit=50`;

  const res = await fetch(url, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    throw new Error(`gagal mengambil tagihan (HTTP ${res.status}): ${body}`);
  }
  return res.json();
}

async function sendTelegram(text) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok !== true) {
    throw new Error(`Telegram menolak pesan: ${data.description || res.status}`);
  }
}

const settingsRes = await fetch(
  `${baseUrl}/rest/v1/payment_settings?select=order_expiry_hours&id=eq.default`,
  { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
);
const settingsRows = settingsRes.ok ? await settingsRes.json() : [];
const expiryHours = Math.min(168, Math.max(1, Number(settingsRows?.[0]?.order_expiry_hours) || 24));

const orders = await fetchExpiringOrders(expiryHours);
const state = loadState();
const sent = [];

for (const inv of orders) {
  const createdMs = new Date(inv.created_at).getTime();
  const expiresMs = createdMs + expiryHours * 3600 * 1000;
  const minutesLeft = Math.max(0, Math.round((expiresMs - Date.now()) / 60000));
  const key = inv.invoice_code;

  const last = state[key] ? new Date(state[key]).getTime() : 0;
  if (last && Date.now() - last < 12 * 3600 * 1000) continue; // sudah diingatkan hari ini

  const text =
    `<b>Pengingat pembayaran PICIQUW</b>\n` +
    `Kode: <code>${key}</code>\n` +
    `Nama: ${inv.customer_name || "-"}\n` +
    `Total: <b>${rupiah(inv.amount)}</b>${inv.unique_code ? ` (termasuk kode unik ${inv.unique_code})` : ""}\n` +
    `Sisa waktu: ± ${minutesLeft} menit lagi\n\n` +
    `Selesaikan pembayaran sebelum pesanan dibatalkan otomatis ya.`;

  if (dryRun) {
    console.log(`[dry-run] ${key} — sisa ${minutesLeft} menit\n${text}\n`);
    continue;
  }

  try {
    await sendTelegram(text);
    state[key] = new Date().toISOString();
    sent.push(key);
    console.log(`  terkirim ${key} (sisa ${minutesLeft} menit)`);
  } catch (err) {
    console.error(`  GAGAL ${key}: ${err.message || err}`);
  }
}

if (!dryRun && sent.length) saveState(state);
console.log(`\nSelesai. ${orders.length} pesanan dalam jendela pengingat, ${sent.length} pesan terkirim.`);
