#!/usr/bin/env bun
/**
 * Backup data PICIQUW dari Supabase ke folder lokal `backups/`.
 *
 * CARA PAKAI
 *   SUPABASE_SERVICE_ROLE_KEY=sb_secret_xxx bun run backup
 *
 *   Key diambil HANYA dari environment variable, tidak pernah ditulis ke file
 *   dan tidak pernah dicetak. Ambil nilainya di:
 *   Supabase -> Project Settings -> API Keys -> Secret keys (service_role).
 *   Key ini melewati Row Level Security, jadi JANGAN disimpan di js/config.js,
 *   jangan di-commit, dan jangan dikirim lewat chat.
 *
 * HASIL
 *   backups/2026-11-30_183500/invoices.json   (data lengkap)
 *   backups/2026-11-30_183500/invoices.csv    (untuk Excel)
 *   backups/2026-11-30_183500/_manifest.json  (jumlah baris per tabel)
 *   Folder `backups/` sudah di-.gitignore supaya data tagihan customer tidak
 *   ikut masuk repository.
 *
 * MENJADWALKAN (Windows, tiap hari jam 21:00)
 *   Simpan key di User environment variable:
 *     setx SUPABASE_SERVICE_ROLE_KEY "sb_secret_xxx"
 *   Lalu daftarkan tugas:
 *     schtasks /create /tn "PICIQUW Backup" /tr "bun run backup" /sc daily /st 21:00
 *   (jalankan dari folder proyek, atau ganti /tr dengan path lengkap + BUN).
 *
 *   Di hosting/cron Linux: `0 21 * * * cd /path/website && bun run backup`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const TABLES = ["batches", "country_settings", "payment_settings", "invoices", "invoice_lookup_misses"];
const PAGE_SIZE = 1000;

const baseUrl = (process.env.SUPABASE_URL || "https://xljplqzbbvrvrsvruhvg.supabase.co").replace(/\/+$/, "");
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

if (!serviceKey) {
  console.error(
    "SUPABASE_SERVICE_ROLE_KEY belum diset.\n" +
      "Jalankan seperti ini (key tidak disimpan di file mana pun):\n" +
      "  SUPABASE_SERVICE_ROLE_KEY=sb_secret_xxx bun run backup\n" +
      "Key diambil di Supabase -> Project Settings -> API Keys -> Secret keys."
  );
  process.exit(1);
}

async function fetchTable(table) {
  const rows = [];
  let from = 0;
  for (;;) {
    const res = await fetch(`${baseUrl}/rest/v1/${table}?select=*`, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Range: `${from}-${from + PAGE_SIZE - 1}`,
        "Range-Unit": "items"
      }
    });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      throw new Error(`tabel "${table}" gagal (HTTP ${res.status}): ${body}`);
    }
    const page = await res.json();
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return rows;
}

function toCsv(rows) {
  if (!rows.length) return "";
  const columns = [];
  for (const row of rows) for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);

  const cell = (value) => {
    if (value === null || value === undefined) return "";
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };

  return [columns.join(","), ...rows.map((row) => columns.map((c) => cell(row[c])).join(","))].join("\r\n") + "\r\n";
}

const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(
  now.getMinutes()
)}${pad(now.getSeconds())}`;
const outDir = join(process.cwd(), "backups", stamp);
mkdirSync(outDir, { recursive: true });

const manifest = { dibuat: new Date().toISOString(), sumber: baseUrl, tabel: {}, gagal: {} };
let failed = 0;

for (const table of TABLES) {
  try {
    const rows = await fetchTable(table);
    writeFileSync(join(outDir, `${table}.json`), JSON.stringify(rows, null, 2));
    writeFileSync(join(outDir, `${table}.csv`), toCsv(rows));
    manifest.tabel[table] = rows.length;
    console.log(`  ok    ${table.padEnd(22)} ${rows.length} baris`);
  } catch (err) {
    failed++;
    manifest.gagal[table] = String(err.message || err);
    console.error(`  GAGAL ${table.padEnd(22)} ${err.message || err}`);
  }
}

writeFileSync(join(outDir, "_manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`\nFolder backup: ${outDir}`);

if (failed) {
  console.error(`${failed} tabel gagal di-backup. Backup TIDAK lengkap — periksa pesan di atas.`);
  process.exit(1);
}
console.log("Backup selesai dan lengkap.");
