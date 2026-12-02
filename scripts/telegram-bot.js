#!/usr/bin/env bun
/**
 * Bot Telegram PICIQUW — kabar status pesanan untuk customer.
 *
 *   bun run bot            (jalan terus, cek tiap 45 detik)
 *   bun run bot --once     (sekali jalan, enak untuk uji coba)
 *
 * Yang dilakukan:
 *  1. Membaca pesan masuk (long polling getUpdates). Customer mengirim
 *     "/start KODE-TAGIHAN" ke bot, lalu chat-nya disimpan di tabel telegram_links.
 *  2. Memeriksa perubahan status pembayaran, status pengiriman, dan resi.
 *     Perubahan dikirim ke chat customer yang sudah mendaftar.
 *
 * Butuh: SUPABASE_SERVICE_ROLE_KEY, TELEGRAM_BOT_TOKEN (di .env).
 * State perbandingan disimpan di backups/_telegram-state.json (tidak ikut git).
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const baseUrl = (process.env.SUPABASE_URL || "https://xljplqzbbvrvrsvruhvg.supabase.co").replace(/\/+$/, "");
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const botToken = process.env.TELEGRAM_BOT_TOKEN || "";

const args = process.argv.slice(2);
const once = args.includes("--once");
const intervalMs = Math.max(10, Number(args.find((a) => a.startsWith("--interval="))?.split("=")[1] || 45)) * 1000;

if (!serviceKey || !botToken) {
    console.error("SUPABASE_SERVICE_ROLE_KEY dan TELEGRAM_BOT_TOKEN harus terisi di .env.");
    process.exit(1);
}

const adminHeaders = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
const STATE_PATH = join(process.cwd(), "backups", "_telegram-state.json");

function loadState() {
    try {
        return JSON.parse(readFileSync(STATE_PATH, "utf8"));
    } catch {
        return { offset: 0, snapshots: {} };
    }
}

function saveState(state) {
    mkdirSync(dirname(STATE_PATH), { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

async function api(method, payload) {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload || {})
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) console.warn(`Telegram ${method} gagal:`, data.description || res.status);
    return data;
}

async function db(path, options = {}) {
    const res = await fetch(`${baseUrl}/rest/v1/${path}`, {
        ...options,
        headers: {
            ...adminHeaders,
            "Content-Type": "application/json",
            Prefer: "return=representation",
            ...(options.headers || {})
        }
    });
    if (!res.ok) {
        const body = (await res.text()).slice(0, 300);
        throw new Error(`database (HTTP ${res.status}): ${body}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : [];
}

function rupiah(value) {
    return "Rp " + new Intl.NumberFormat("id-ID").format(Math.round(Number(value) || 0));
}

function statusLine(inv) {
    const bits = [`Status bayar: <b>${inv.status}</b>`];
    if (inv.shipping_status) bits.push(`Pengiriman: <b>${inv.shipping_status}</b>`);
    if (inv.tracking_number) bits.push(`Resi: <code>${inv.tracking_number}</code>`);
    return bits.join("\n");
}

async function handleUpdates(state) {
    const res = await api("getUpdates", { offset: state.offset, timeout: 0, allowed_updates: ["message"] });
    for (const update of res.result || []) {
        state.offset = update.update_id + 1;
        const message = update.message;
        if (!message || !message.text) continue;

        const chatId = String(message.chat.id);
        const username = message.from?.username || message.from?.first_name || "";
        const text = message.text.trim();
        const command = text.split(/\s+/)[0].toLowerCase();
        const code = (text.split(/\s+/)[1] || "").toUpperCase();

        if (command === "/start") {
            if (!code) {
                await api("sendMessage", {
                    chat_id: chatId,
                    parse_mode: "HTML",
                    text: "Halo! Kirim <code>/start KODE-TAGIHAN</code> untuk dapat kabar otomatis soal pesananmu.\n\nContoh: <code>/start PCQ-MKT-AB12-CD34</code>"
                });
                continue;
            }

            try {
                const rows = await db(`invoices?select=invoice_code,customer_name,status,amount,user_id&invoice_code=eq.${encodeURIComponent(code)}&limit=1`);
                const inv = rows[0];
                if (!inv) {
                    await api("sendMessage", { chat_id: chatId, text: `Kode ${code} tidak ditemukan. Cek lagi ya.` });
                    continue;
                }

                await db("telegram_links?on_conflict=chat_id", {
                    method: "POST",
                    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
                    body: JSON.stringify([{
                        chat_id: chatId,
                        user_id: inv.user_id || null,
                        username: String(username).slice(0, 60),
                        scope: code,
                        is_active: true,
                        last_seen_at: new Date().toISOString()
                    }])
                });

                await api("sendMessage", {
                    chat_id: chatId,
                    parse_mode: "HTML",
                    text: `Siap! Kabar untuk pesanan <b>${inv.invoice_code}</b> akan dikirim ke chat ini.\n\n${statusLine(inv)}\nTotal: <b>${rupiah(inv.amount)}</b>\n\nKirim <code>/stop</code> kalau tidak ingin dikabari lagi.`
                });
            } catch (err) {
                console.warn("Gagal memproses /start:", err.message);
                await api("sendMessage", { chat_id: chatId, text: "Maaf, sedang ada gangguan. Coba lagi beberapa saat." });
            }
            continue;
        }

        if (command === "/stop") {
            try {
                await db(`telegram_links?chat_id=eq.${encodeURIComponent(chatId)}`, {
                    method: "PATCH",
                    body: JSON.stringify({ is_active: false })
                });
                await api("sendMessage", { chat_id: chatId, text: "Oke, kabar otomatis dimatikan. Kirim /start KODE-TAGIHAN kalau berubah pikiran." });
            } catch (err) {
                console.warn("Gagal /stop:", err.message);
            }
            continue;
        }

        await api("sendMessage", {
            chat_id: chatId,
            parse_mode: "HTML",
            text: "Perintah yang dikenal: <code>/start KODE-TAGIHAN</code> dan <code>/stop</code>."
        });
    }
    return state;
}

async function notifyChanges(state) {
    const links = await db("telegram_links?select=chat_id,scope,user_id&is_active=eq.true&limit=500");
    if (links.length === 0) return;

    const scopes = [...new Set(links.map((l) => l.scope).filter((s) => s && s !== "all"))];
    const userIds = [...new Set(links.map((l) => l.user_id).filter(Boolean))];

    const filters = [];
    if (scopes.length) filters.push(`invoice_code.in.(${scopes.map((s) => encodeURIComponent(s)).join(",")})`);
    if (userIds.length) filters.push(`user_id.in.(${userIds.join(",")})`);

    const invoices = await db(
        `invoices?select=invoice_code,customer_name,status,shipping_status,tracking_number,amount,user_id&or=(${filters.join(",")})&limit=500`
    );

    const byCode = new Map(invoices.map((inv) => [inv.invoice_code, inv]));

    for (const link of links) {
        const targets = link.scope && link.scope !== "all"
            ? [byCode.get(link.scope)].filter(Boolean)
            : invoices.filter((inv) => inv.user_id && inv.user_id === link.user_id);

        for (const inv of targets) {
            const key = `${link.chat_id}:${inv.invoice_code}`;
            const signature = [inv.status, inv.shipping_status || "", inv.tracking_number || ""].join("|");
            if (state.snapshots[key] === signature) continue;

            // Pertama kali melihat tagihan ini: simpan saja, jangan kirim notifikasi.
            if (!state.snapshots[key]) {
                state.snapshots[key] = signature;
                continue;
            }

            const text = `🔔 <b>Update pesanan ${inv.invoice_code}</b>\n\n${statusLine(inv)}\nTotal: <b>${rupiah(inv.amount)}</b>`;
            await api("sendMessage", { chat_id: link.chat_id, text, parse_mode: "HTML", disable_web_page_preview: true });
            state.snapshots[key] = signature;
        }
    }
}

let state = loadState();
console.log(`Bot PICIQUW siap. Mode: ${once ? "sekali jalan" : `tiap ${intervalMs / 1000} detik`}.`);

do {
    try {
        state = await handleUpdates(state);
        await notifyChanges(state);
        saveState(state);
    } catch (err) {
        console.warn("Siklus bot gagal:", err.message);
    }

    if (once) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
} while (true);
