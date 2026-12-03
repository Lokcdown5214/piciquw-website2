// Membuat halaman statis per produk supaya bisa diindeks Google.
// Jalankan: bun run pages   (setelah produk di Supabase siap)
//
// Hasil: produk/<slug>-<id>.html (satu halaman per produk aktif) + produk/index.html.
// Tiap halaman punya judul, deskripsi, gambar, JSON-LD Product, dan tombol yang
// membuka detail produk di situs (index.html?produk=<id>).
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, existsSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const configSource = readFileSync(new URL('js/config.js', root), 'utf8');

const readConst = (name) => {
    const match = configSource.match(new RegExp(`const\\s+${name}\\s*=\\s*["']([^"']*)["']`));
    return match ? match[1].trim() : '';
};

// Bisa ditimpa lewat environment variable (dipakai untuk uji lokal).
const supabaseUrl = (process.env.SUPABASE_URL || readConst('SUPABASE_URL')).replace(/\/+$/, '');
const anonKey = process.env.SUPABASE_ANON_KEY || readConst('SUPABASE_ANON_KEY');
const siteUrl = readConst('SITE_URL').replace(/\/+$/, '');

if (!supabaseUrl || !anonKey) {
    console.error('SUPABASE_URL / SUPABASE_ANON_KEY tidak ditemukan di js/config.js.');
    process.exit(1);
}

const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const escapeJson = (value) => JSON.stringify(value).replace(/</g, '\\u003c');

const slugify = (text) => String(text || 'produk')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60) || 'produk';

const formatRupiah = (value) => `Rp ${(Number(value) || 0).toLocaleString('id-ID')}`;

const response = await fetch(
    `${supabaseUrl}/rest/v1/products?select=id,name,category,description,price,stock,image_url,image_urls,sold_count,is_active,is_sold_out,origin_country&is_active=eq.true&order=created_at.desc`,
    { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` } }
);

if (!response.ok) {
    const detail = await response.text();
    console.error('Gagal mengambil produk dari Supabase:', response.status);
    console.error(detail.slice(0, 300));
    if (/does not exist|schema cache|42P01|PGRST205/i.test(detail)) {
        console.error('Tabel public.products belum ada. Jalankan supabase/setup.sql dulu, lalu ulangi.');
    }
    process.exit(1);
}

const products = await response.json();
const outputDir = new URL('produk/', root);
mkdirSync(outputDir, { recursive: true });

// Bersihkan halaman lama supaya produk yang dihapus/nonaktif tidak tertinggal.
for (const file of existsSync(outputDir) ? readdirSync(outputDir) : []) {
    if (file.endsWith('.html')) rmSync(new URL(file, outputDir));
}

const card = (product) => {
    const href = `./${slugify(product.name)}-${String(product.id).slice(0, 8)}.html`;
    const image = product.image_url || (Array.isArray(product.image_urls) ? product.image_urls[0] : '');
    return `      <a class="card" href="${escapeHtml(href)}">
        ${image ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(product.name)}" loading="lazy" decoding="async">` : '<div class="noimg">Tanpa foto</div>'}
        <div class="card-body">
          <h2>${escapeHtml(product.name)}</h2>
          <p class="price">${escapeHtml(formatRupiah(product.price))}</p>
          ${product.origin_country ? `<p class="meta">${escapeHtml(product.origin_country)}${product.category ? ` • ${escapeHtml(product.category)}` : ''}</p>` : product.category ? `<p class="meta">${escapeHtml(product.category)}</p>` : ''}
        </div>
      </a>`;
};

const layout = ({ title, description, canonical, image, body, jsonLd }) => `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="canonical" href="${escapeHtml(canonical)}">
  <meta property="og:type" content="product">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  ${image ? `<meta property="og:image" content="${escapeHtml(image)}">` : ''}
  <meta name="twitter:card" content="summary_large_image">
  <meta name="theme-color" content="#9F67EC">
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #FAF7FF; color: #1F2937; }
    header { padding: 18px 20px; background: linear-gradient(135deg, #9F67EC, #43C7B8); color: #fff; }
    header a { color: #fff; text-decoration: none; font-weight: 800; letter-spacing: .04em; }
    main { max-width: 880px; margin: 0 auto; padding: 20px; }
    .product { display: grid; gap: 18px; background: #fff; border: 1px solid #F3E8FF; border-radius: 24px; padding: 18px; }
    @media (min-width: 720px) { .product { grid-template-columns: 300px 1fr; } }
    .product img { width: 100%; border-radius: 18px; object-fit: cover; }
    h1 { font-size: 1.5rem; margin: 0 0 8px; }
    .price { font-size: 1.35rem; font-weight: 900; color: #EA580C; margin: 0 0 10px; }
    .meta { color: #6B7280; font-size: .85rem; margin: 0 0 4px; }
    .cta { display: inline-block; margin-top: 16px; padding: 12px 20px; border-radius: 16px; background: linear-gradient(135deg, #F97316, #F43F5E); color: #fff; font-weight: 800; text-decoration: none; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 14px; margin-top: 18px; }
    .card { background: #fff; border: 1px solid #F3E8FF; border-radius: 18px; overflow: hidden; text-decoration: none; color: inherit; display: block; }
    .card img, .noimg { width: 100%; height: 150px; object-fit: cover; background: #F5F3FF; }
    .noimg { display: flex; align-items: center; justify-content: center; color: #C4B5FD; font-size: .8rem; }
    .card-body { padding: 10px 12px; }
    .card h2 { font-size: .9rem; margin: 0 0 4px; }
    footer { text-align: center; padding: 24px; color: #9CA3AF; font-size: .8rem; }
  </style>
  ${jsonLd ? `<script type="application/ld+json">${jsonLd}</script>` : ''}
</head>
<body>
  <header><a href="../index.html">PICIQUW</a></header>
  <main>${body}</main>
  <footer>PICIQUW — jasa titip &amp; ready stock Korea, Japan, Thailand.</footer>
</body>
</html>
`;

for (const product of products) {
    const image = product.image_url || (Array.isArray(product.image_urls) ? product.image_urls[0] : '');
    const fileName = `${slugify(product.name)}-${String(product.id).slice(0, 8)}.html`;
    const canonical = siteUrl ? `${siteUrl}/produk/${fileName}` : fileName;
    const soldOut = product.is_sold_out || (Number(product.stock) || 0) <= 0;
    const description = (product.description || '').replace(/\s+/g, ' ').trim().slice(0, 155)
        || `${product.name} ready stock di PICIQUW. Harga ${formatRupiah(product.price)}.`;
    const availability = soldOut ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock';

    const jsonLd = escapeJson({
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: product.name,
        description,
        image: image ? [image] : undefined,
        category: product.category || undefined,
        brand: { '@type': 'Brand', name: 'PICIQUW' },
        offers: {
            '@type': 'Offer',
            price: Number(product.price) || 0,
            priceCurrency: 'IDR',
            availability,
            url: canonical
        }
    });

    const body = `
    <article class="product">
      ${image ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(product.name)}" loading="eager" decoding="async">` : '<div class="noimg">Tanpa foto</div>'}
      <div>
        <h1>${escapeHtml(product.name)}</h1>
        <p class="price">${escapeHtml(formatRupiah(product.price))}</p>
        ${product.category ? `<p class="meta">Kategori: ${escapeHtml(product.category)}</p>` : ''}
        ${product.origin_country ? `<p class="meta">Negara asal: ${escapeHtml(product.origin_country)}</p>` : ''}
        <p class="meta">${soldOut ? 'Stok habis — bisa minta dikabari saat restock.' : `Ready stock${Number(product.show_stock) === 0 ? '' : ` (${Number(product.stock) || 0} tersedia)`}.`}</p>
        ${product.description ? `<p>${escapeHtml(product.description).replace(/\n/g, '<br>')}</p>` : ''}
        <a class="cta" href="../index.html?produk=${encodeURIComponent(product.id)}">Lihat &amp; pesan di PICIQUW</a>
      </div>
    </article>`;

    writeFileSync(new URL(fileName, outputDir), layout({
        title: `${product.name} — PICIQUW`,
        description,
        canonical,
        image,
        body,
        jsonLd
    }), 'utf8');
}

const listBody = `
  <h1>Semua produk ready stock</h1>
  <p class="meta">${products.length} produk aktif. Halaman ini diperbarui otomatis dari data toko.</p>
  <div class="grid">
${products.map(card).join('\n')}
  </div>`;

writeFileSync(new URL('index.html', outputDir), layout({
    title: 'Produk Ready Stock — PICIQUW',
    description: 'Daftar produk ready stock PICIQUW: album, photocard, dan merch dari Korea, Japan, dan Thailand.',
    canonical: siteUrl ? `${siteUrl}/produk/` : 'produk/',
    image: products[0]?.image_url || '',
    body: listBody,
    jsonLd: ''
}), 'utf8');

console.log(`${products.length} halaman produk dibuat di produk/ (plus produk/index.html).`);
if (siteUrl) console.log('Jalankan juga: bun run sitemap');
