// Membuat sitemap.xml dari SITE_URL di js/config.js.
// Jalankan: bun scripts/gen-sitemap.js   (atau: bun run sitemap)
// Sitemap baru berguna setelah SITE_URL diisi domain asli (tanpa garis miring di akhir).
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';

const configPath = new URL('../js/config.js', import.meta.url);
const configSource = readFileSync(configPath, 'utf8');
const match = configSource.match(/const\s+SITE_URL\s*=\s*["']([^"']*)["']/);
const siteUrl = (match ? match[1] : '').trim().replace(/\/+$/, '');

if (!siteUrl) {
    console.error('SITE_URL di js/config.js masih kosong. Isi dulu dengan domain situs, contoh:');
    console.error('  const SITE_URL = "https://piciquw.com";');
    process.exit(1);
}

const today = new Date().toISOString().slice(0, 10);
const pages = [
    { path: '/', priority: '1.0' },
    { path: '/?page=market', priority: '0.9' },
    { path: '/?page=tracker', priority: '0.8' },
    { path: '/?page=billing', priority: '0.8' },
    { path: '/?page=help', priority: '0.6' }
];

// Halaman produk hasil `bun run pages` ikut dimasukkan supaya cepat terindeks.
const productDir = new URL('../produk/', import.meta.url);
if (existsSync(productDir)) {
    const files = readdirSync(productDir).filter(file => file.endsWith('.html') && file !== 'index.html');
    pages.push({ path: '/produk/', priority: '0.9' });
    files.sort().forEach(file => pages.push({ path: `/produk/${file}`, priority: '0.8' }));
}

const body = pages.map(page => `  <url>
    <loc>${siteUrl}${page.path}</loc>
    <lastmod>${today}</lastmod>
    <priority>${page.priority}</priority>
  </url>`).join('\n');

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${body}
</urlset>
`;

writeFileSync(new URL('../sitemap.xml', import.meta.url), xml, 'utf8');
console.log(`sitemap.xml dibuat untuk ${siteUrl} (${pages.length} halaman).`);
