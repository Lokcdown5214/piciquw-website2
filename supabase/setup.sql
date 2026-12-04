-- =====================================================================
--  PICIQUW — SETUP SUPABASE
--  Dibuat berdasarkan kode website (js/app.js + js/config.js).
--
--  CATATAN VERSI FILE INI
--  Ini salinan skema yang sudah berjalan di Supabase, dengan 2 perubahan:
--   1. submit_customer_payment_proof(): pola validasi proof_url tidak lagi
--      mengunci ke domain "*.supabase.co", jadi tetap jalan kalau project
--      Supabase memakai custom domain. Bagian yang wajib tetap sama:
--      "/storage/v1/object/public/piciquw-uploads/proofs/<file>".
--   2. Admin sekarang boleh MEMBACA public.invoice_lookup_misses lewat
--      dashboard/website (sebelumnya hanya bisa dilihat via SQL Editor).
--      Anon tetap tidak punya akses sama sekali.
--   3. get_customer_invoice() mengirim link Shopee begitu customer mengirim bukti
--      bayar (status "Menunggu Verifikasi"), bukan hanya setelah Lunas. Opsi
--      Ditimbun dan status "Bukti Ditolak" tetap tidak menampilkan link.
--   4. Waktu bayar (invoices.paid_at_server) dan waktu update batch
--      (batches.updated_at_server) diisi jam DATABASE, bukan jam perangkat
--      customer/admin. Kolom teks lama tetap disimpan untuk data historis.
--   5. Unggahan bukti bayar dibatasi: maks 20 file/jam per IP (dicek di policy
--      storage, jadi tetap berlaku walau upload dilakukan langsung ke API) dan
--      maks 3 kali per tagihan per 24 jam (dicek di RPC).
--   6. Saat customer unggah ulang bukti bayar, file bukti LAMA dihapus (oleh
--      website, setelah bukti baru tersimpan). Policy delete hanya mengizinkan
--      file yang diunggah dari jaringan yang sama dan bukan bukti tagihan Lunas.
--   7. Marketplace: tabel products (ready stock, foto, stok) dikelola admin, dan
--      create_marketplace_order() membuat tagihan PCQ-MKT-... untuk customer,
--      menghitung harga/stok di server. Tagihan itu lanjut ke alur bayar biasa.
--  Jalankan ulang file ini kalau perubahan di atas mau dipakai di Supabase.
--
--  CARA PAKAI
--  1. Buat akun admin:  Authentication > Users > Add user > Create new user
--       Email    : jcehyungf@gmail.com   (harus sama dengan ADMIN_EMAIL di js/config.js
--                                          DAN dengan fungsi is_admin() di bawah)
--       Password : bebas (kuat)
--       Centang "Auto Confirm User"
--  2. Matikan pendaftaran akun baru (supaya orang lain tidak bisa membuat akun):
--       Authentication > Sign In / Providers > matikan "Allow new users to sign up"
--  3. Salin SELURUH isi file ini ke  SQL Editor > New query > Run.
--
--  AMAN DIJALANKAN BERULANG KALI:
--   - Tabel yang sudah ada TIDAK dihapus dan datanya tidak diubah.
--   - Policy (aturan akses) lama pada tabel-tabel PICIQUW dihapus lalu diganti dengan
--     yang di bawah ini, supaya tidak ada aturan lama yang membuka data tagihan.
--     Supabase mungkin menampilkan peringatan "destructive operation": itu normal, pilih Run.
--
--  RINGKAS HAK AKSES
--   - Pengunjung (anon): hanya bisa MEMBACA batch, status negara, dan info pembayaran.
--   - Tagihan (invoices): TIDAK bisa dibaca langsung oleh pengunjung. Customer hanya bisa
--     lewat fungsi get_customer_invoice(kode) yang butuh kode tagihan yang benar.
--   - Admin (email di is_admin()): bisa membaca & mengubah semuanya, termasuk
--     daftar percobaan kode tagihan yang gagal (invoice_lookup_misses).
-- =====================================================================


-- ---------------------------------------------------------------------
-- 0. PENANDA ADMIN
--    Ganti email di bawah ini kalau email admin berubah (dan ubah juga ADMIN_EMAIL di js/config.js).
-- ---------------------------------------------------------------------
-- Daftar admin (bisa lebih dari satu orang). Dibuat sebelum is_admin() karena
-- fungsi itu membaca tabel ini.
create table if not exists public.admins (
    email      text primary key,
    created_at timestamptz not null default now()
);
insert into public.admins (email) values ('jcehyungf@gmail.com') on conflict (email) do nothing;

-- security definer supaya pembacaan tabel admins tidak memicu rekursi policy.
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(auth.jwt() ->> 'role', '') = 'authenticated'
     and exists (
         select 1 from public.admins a
          where lower(a.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
     );
$$;


-- ---------------------------------------------------------------------
-- 1. TABEL
-- ---------------------------------------------------------------------

-- 1a. Batch tracker
create table if not exists public.batches (
    id          uuid primary key default gen_random_uuid(),
    country     text not null check (country in ('KR', 'CH', 'JP', 'THAI')),
    name        text not null,
    status      text not null default 'Pre-order (PO)'
                check (status in ('Pre-order (PO)', 'Shipping', 'WH Luar', 'OTW INA', 'WH INA', 'Pelunasan', 'Done')),
    note        text not null default '',
    updated_at  text,                                   -- teks, mis. "29 Nov 2026, 14:35" (diisi oleh website)
    created_at  timestamptz not null default now()
);

-- 1b. Status negara (Aktif / Coming Soon)
create table if not exists public.country_settings (
    country      text primary key check (country in ('KR', 'CH', 'JP', 'THAI')),
    coming_soon  boolean not null default false
);

-- 1b-2. Kurs kalkulator harga yang bisa diubah admin dari website.
-- NULL = pakai nilai bawaan di js/config.js (SIM_COUNTRY_RATES).
alter table public.country_settings add column if not exists kurs numeric;

-- 1c. Pengaturan pembayaran (QRIS, rekening, catatan) — satu baris dengan id = 'default'
create table if not exists public.payment_settings (
    id               text primary key,
    qris_url         text not null default '',
    payment_methods  jsonb not null default '[]'::jsonb,   -- [{label, number, holder}, ...]
    payment_note     text not null default '',
    order_expiry_hours integer not null default 24         -- batas bayar pesanan marketplace (jam)
);

alter table public.payment_settings add column if not exists order_expiry_hours integer not null default 24;
alter table public.payment_settings drop constraint if exists payment_settings_order_expiry_hours_check;
alter table public.payment_settings add constraint payment_settings_order_expiry_hours_check
    check (order_expiry_hours between 1 and 168);

-- 1d. Tagihan customer
create table if not exists public.invoices (
    id               uuid primary key default gen_random_uuid(),
    invoice_code     text not null unique,
    customer_name    text not null default '',
    batch_info       text not null default '',
    amount           numeric not null default 0 check (amount >= 0),
    status           text not null default 'Belum Bayar'
                     check (status in ('Belum Bayar', 'Menunggu Verifikasi', 'Lunas', 'Bukti Ditolak')),
    created_at       timestamptz not null default now(),    -- acuan masa bebas denda 3 hari
    items_desc       text not null default '',
    admin_note       text not null default '',
    shopee_link      text not null default '',
    delivery_option  text check (delivery_option in ('co_shopee', 'ditimbun')),   -- NULL = belum dipilih
    lunas_at         timestamptz,
    late_days        integer not null default 0,
    penalty_amount   numeric not null default 0,
    proof_url        text,                                  -- bukti lama (bucket publik)
    proof_path       text,                                  -- bukti baru (bucket privat piciquw-proofs)
    proof_note       text,
    paid_at          text,                                  -- teks, mis. "29 Nov 2026, 14:35"
    discount_amount  numeric not null default 0,            -- potongan voucher
    voucher_code     text not null default '',
    unique_code      integer not null default 0,            -- kode unik 1-99 rupiah untuk pencocokan mutasi bank
    user_id          uuid references auth.users (id) on delete set null   -- akun customer pemilik pesanan
);

-- Kalau tabel invoices/batches sudah ada dari versi lama, pastikan kolom-kolomnya lengkap
alter table public.invoices add column if not exists batch_info       text not null default '';
alter table public.invoices add column if not exists items_desc       text not null default '';
alter table public.invoices add column if not exists admin_note       text not null default '';
alter table public.invoices add column if not exists shopee_link      text not null default '';
alter table public.invoices add column if not exists delivery_option  text;
alter table public.invoices add column if not exists lunas_at         timestamptz;
alter table public.invoices add column if not exists late_days        integer not null default 0;
alter table public.invoices add column if not exists penalty_amount   numeric not null default 0;
alter table public.invoices add column if not exists proof_url        text;
alter table public.invoices add column if not exists proof_path       text;
alter table public.invoices add column if not exists proof_note       text;
alter table public.invoices add column if not exists paid_at          text;
alter table public.invoices add column if not exists discount_amount  numeric not null default 0;
alter table public.invoices add column if not exists voucher_code     text not null default '';
alter table public.invoices add column if not exists unique_code      integer not null default 0;
alter table public.invoices add column if not exists user_id          uuid references auth.users (id) on delete set null;

-- Kode unik hanya puluhan rupiah (0 = belum/tidak dipakai), supaya tidak memberatkan customer.
alter table public.invoices drop constraint if exists invoices_unique_code_check;
alter table public.invoices add constraint invoices_unique_code_check
    check (unique_code >= 0 and unique_code <= 99);

-- Kode unik harus benar-benar unik di antara tagihan yang masih menunggu pembayaran,
-- supaya admin bisa mencocokkan mutasi bank tanpa kebingungan. Tagihan lama (0) diabaikan.
do $$
begin
    create unique index if not exists invoices_unique_code_unpaid_idx
        on public.invoices (unique_code)
        where unique_code > 0 and status in ('Belum Bayar', 'Menunggu Verifikasi');
exception when unique_violation then
    raise notice 'Index kode unik dilewati: masih ada kode unik ganda pada tagihan terbuka.';
end;
$$;

-- Status pengiriman pesanan setelah lunas (dikosongkan kalau belum diproses).
alter table public.invoices add column if not exists shipping_status text not null default '';
alter table public.invoices drop constraint if exists invoices_shipping_status_check;
alter table public.invoices add constraint invoices_shipping_status_check
    check (shipping_status in ('', 'Dikemas', 'Dikirim', 'Selesai'));
create index if not exists invoices_user_idx on public.invoices (user_id, created_at desc);
alter table public.invoices add column if not exists cancelled_at     timestamptz;
alter table public.invoices add column if not exists tracking_number  text not null default '';

-- Status baru "Dibatalkan" untuk pesanan marketplace yang tidak dibayar.
alter table public.invoices drop constraint if exists invoices_status_check;
alter table public.invoices add constraint invoices_status_check
    check (status in ('Belum Bayar', 'Menunggu Verifikasi', 'Lunas', 'Bukti Ditolak', 'Dibatalkan'));
alter table public.batches  add column if not exists note             text not null default '';
alter table public.batches  add column if not exists updated_at       text;

-- Waktu yang diisi SERVER (bukan jam perangkat admin/customer). Ini yang dipakai website.
alter table public.invoices add column if not exists paid_at_server    timestamptz;
alter table public.batches  add column if not exists updated_at_server timestamptz;

-- 1e. Catatan percobaan kode tagihan yang salah (untuk membatasi tebak-tebakan kode)
create table if not exists public.invoice_lookup_misses (
    id          bigint generated always as identity primary key,
    client_key  text not null,
    created_at  timestamptz not null default now()
);
create index if not exists invoice_lookup_misses_key_time_idx
    on public.invoice_lookup_misses (client_key, created_at desc);

-- 1f. Catatan unggahan bukti bayar (dipakai untuk membatasi spam upload)
create table if not exists public.proof_uploads (
    id           bigint generated always as identity primary key,
    invoice_code text,                                      -- NULL untuk upload langsung ke storage
    client_key   text not null default 'unknown',
    created_at   timestamptz not null default now()
);
alter table public.proof_uploads add column if not exists object_name text;   -- "proofs/<file>.jpg";
create index if not exists proof_uploads_key_time_idx
    on public.proof_uploads (client_key, created_at desc);
create index if not exists proof_uploads_invoice_time_idx
    on public.proof_uploads (invoice_code, created_at desc);
create index if not exists proof_uploads_object_idx
    on public.proof_uploads (object_name);

-- 1h. Produk marketplace (ready stock) — dikelola admin, dilihat semua pengunjung
create table if not exists public.products (
    id                 uuid primary key default gen_random_uuid(),
    name               text not null,
    category           text not null default '',
    description        text not null default '',
    price              numeric not null default 0 check (price >= 0),
    stock              integer not null default 0 check (stock >= 0),
    image_url          text,
    image_urls         text[] not null default '{}'::text[],  -- galeri foto (foto pertama = cover)
    is_active          boolean not null default true,
    sold_count         integer not null default 0 check (sold_count >= 0),
    is_sold_out        boolean not null default false,   -- admin menandai barang habis
    show_stock         boolean not null default true,    -- boleh tampilkan jumlah stok ke customer
    created_at         timestamptz not null default now(),
    updated_at_server  timestamptz not null default now()
);
alter table public.products add column if not exists category          text not null default '';
alter table public.products add column if not exists description       text not null default '';
alter table public.products add column if not exists price             numeric not null default 0;
alter table public.products add column if not exists stock             integer not null default 0;
alter table public.products add column if not exists image_url         text;
alter table public.products add column if not exists image_urls        text[] not null default '{}'::text[];
alter table public.products add column if not exists is_active         boolean not null default true;
alter table public.products add column if not exists sold_count        integer not null default 0;
alter table public.products add column if not exists is_sold_out       boolean not null default false;
alter table public.products add column if not exists show_stock        boolean not null default true;
alter table public.products add column if not exists updated_at_server timestamptz not null default now();

-- 1h-2. Varian produk (mis. per member). Satu produk bisa punya banyak varian,
--       masing-masing dengan harga & stok sendiri.
create table if not exists public.product_variants (
    id            uuid primary key default gen_random_uuid(),
    product_id    uuid not null references public.products (id) on delete cascade,
    name          text not null,
    price         numeric not null default 0 check (price >= 0),
    stock         integer not null default 0 check (stock >= 0),
    is_active     boolean not null default true,
    display_order integer not null default 1,
    created_at    timestamptz not null default now()
);
create index if not exists product_variants_product_idx
    on public.product_variants (product_id, display_order);

-- 1i. Catatan pembuatan pesanan marketplace (untuk membatasi spam pesanan)
create table if not exists public.order_requests (
    id           bigint generated always as identity primary key,
    client_key   text not null default 'unknown',
    invoice_code text,
    created_at   timestamptz not null default now()
);
create index if not exists order_requests_key_time_idx
    on public.order_requests (client_key, created_at desc);

-- 1j. Baris rekomendasi marketplace (jumlah baris bebas, diatur admin)
create table if not exists public.market_sections (
    id            uuid primary key default gen_random_uuid(),
    title         text not null default '',
    subtitle      text not null default '',
    sort_mode     text not null default 'manual'
                  check (sort_mode in ('manual', 'sold', 'price_asc', 'newest')),
    max_items     integer not null default 8 check (max_items between 1 and 48),
    display_order integer not null default 1,
    is_active     boolean not null default true,
    created_at    timestamptz not null default now()
);

-- Produk mana masuk baris mana (satu produk boleh ada di beberapa baris)
create table if not exists public.market_section_products (
    section_id uuid not null references public.market_sections (id) on delete cascade,
    product_id uuid not null references public.products (id) on delete cascade,
    position   integer not null default 0,
    primary key (section_id, product_id)
);

create index if not exists market_section_products_section_idx
    on public.market_section_products (section_id, position);

-- 1j-2. Pengaturan tampilan beranda (satu baris dengan id = 'default')
-- carousel_product_ids = urutan id produk yang tampil di kartu beranda
-- stats = angka kartu pencapaian: {"ordersDone":6000,"testimonials":4500,"rating":5,"since":2023}
-- Baris kosong = beranda memakai nilai bawaan di js/config.js (HOME_STATS).
create table if not exists public.home_settings (
    id                   text primary key,
    carousel_product_ids jsonb not null default '[]'::jsonb,
    stats                jsonb not null default '{}'::jsonb,
    updated_at           timestamptz not null default now()
);

-- 1k. Voucher / kode potongan harga (dipakai saat checkout marketplace)
create table if not exists public.vouchers (
    code        text primary key,                                  -- disimpan huruf besar
    kind        text not null default 'amount' check (kind in ('amount', 'percent')),
    value       numeric not null default 0 check (value >= 0),      -- rupiah atau persen
    min_total   numeric not null default 0 check (min_total >= 0),
    max_uses    integer,                                            -- NULL = tanpa batas
    used_count  integer not null default 0,
    is_active   boolean not null default true,
    expires_at  timestamptz,
    created_at  timestamptz not null default now()
);

-- 1l. Permintaan "kabari saya kalau restock" dari pembeli
create table if not exists public.restock_requests (
    id          bigint generated always as identity primary key,
    product_id  uuid not null references public.products (id) on delete cascade,
    contact     text not null,
    client_key  text not null default '',
    created_at  timestamptz not null default now()
);
create index if not exists restock_requests_product_idx
    on public.restock_requests (product_id, created_at desc);

-- 1m. QnA yang bisa dikelola admin (halaman QnA & Kontak)
create table if not exists public.qna_categories (
    id            uuid primary key default gen_random_uuid(),
    name          text not null unique,
    display_order integer not null default 1
);

create table if not exists public.qna_items (
    id            uuid primary key default gen_random_uuid(),
    category_id   uuid not null references public.qna_categories (id) on delete cascade,
    question      text not null,
    answer        text not null default '',
    display_order integer not null default 1,
    is_published  boolean not null default true,
    created_at    timestamptz not null default now()
);

create index if not exists qna_items_category_idx
    on public.qna_items (category_id, display_order);

-- 1n. Log aktivitas admin: siapa mengubah apa dan kapan (diisi trigger database).
create table if not exists public.audit_log (
    id          bigint generated always as identity primary key,
    actor_email text not null default '',
    table_name  text not null default '',
    action      text not null default '',
    row_id      text not null default '',
    summary     text not null default '',
    created_at  timestamptz not null default now()
);
create index if not exists audit_log_created_idx
    on public.audit_log (created_at desc);

-- 1o. Profil customer (nama, kontak LINE/Telegram, alamat default).
--     Dibuat otomatis oleh trigger saat akun baru mendaftar.
create table if not exists public.profiles (
    user_id         uuid primary key references auth.users (id) on delete cascade,
    email           text not null default '',
    full_name       text not null default '',
    contact         text not null default '',        -- LINE ID / username Telegram / nomor WA
    contact_channel text not null default 'line' check (contact_channel in ('line', 'telegram', 'wa')),
    address         text not null default '',
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now()
);

-- 1p. Item pesanan marketplace (dipakai untuk mengembalikan stok saat pesanan dibatalkan).
create table if not exists public.order_items (
    id           bigint generated always as identity primary key,
    invoice_code text not null,
    product_id   uuid references public.products (id) on delete set null,
    variant_id   uuid references public.product_variants (id) on delete set null,
    item_name    text not null default '',
    unit_price   numeric not null default 0,
    qty          integer not null default 1 check (qty > 0),
    created_at   timestamptz not null default now()
);
create index if not exists order_items_invoice_idx
    on public.order_items (invoice_code);

-- Isi awal mengikuti QnA yang sebelumnya ditulis di js/content.js (hanya kalau kosong).
do $$
declare
    v_cat uuid;
begin
    if not exists (select 1 from public.qna_categories) then
    insert into public.qna_categories (name, display_order)
    values ('Batch & Pengiriman', 1) returning id into v_cat;
    insert into public.qna_items (category_id, question, answer, display_order) values
        (v_cat, 'Bagaimana cara mengecek posisi paket batch pesanan saya?',
         $q$Buka menu <strong>Batch Tracker</strong> di bagian atas halaman, lalu pilih negara asal pesanan kamu (<strong>Batch KR, CH, JP, atau THAI</strong>). Kamu bisa langsung melihat tahapan terkini batch pesananmu beserta catatan update dari admin.$q$, 1),
        (v_cat, 'Apa arti dari 7 tahapan status di Batch Tracker?',
         $q$1. <strong>Pre-order (PO):</strong> Pesanan sedang diproses/dibeli.<br>2. <strong>Shipping:</strong> Barang dikirim dari seller ke gudang negara asal.<br>3. <strong>WH Luar:</strong> Paket sudah tiba dan dikonsolidasi di gudang negara asal.<br>4. <strong>OTW INA:</strong> Paket sedang dalam perjalanan menuju Indonesia.<br>5. <strong>WH INA:</strong> Paket sudah mendarat di gudang Indonesia & sedang disortir.<br>6. <strong>Pelunasan:</strong> Tagihan pelunasan sudah diterbitkan untuk dibayar.<br>7. <strong>Done:</strong> Pesanan sudah selesai & dikirim ke alamatmu.$q$, 2);

    insert into public.qna_categories (name, display_order)
    values ('Tagihan & Denda', 2) returning id into v_cat;
    insert into public.qna_items (category_id, question, answer, display_order) values
        (v_cat, 'Bagaimana cara cek tagihan dan melakukan pembayaran?',
         $q$Masuk ke menu <strong>Cek Tagihan</strong>, masukkan kode tagihan unik yang diberikan admin (contoh: <code>PCQ-7K4M-X9QA</code>), lalu klik <strong>Lihat Tagihan</strong>. Lakukan transfer sesuai nominal total yang tertera melalui <strong>QRIS</strong> atau rekening bank/e-wallet yang tersedia, kemudian unggah screenshot bukti bayar pada formulir di bagian bawah halaman tersebut.$q$, 1),
        (v_cat, 'Berapa lama batas waktu pembayaran sebelum terkena denda?',
         $q$Setiap tagihan memiliki masa <strong>bebas denda selama 3 hari (72 jam)</strong> sejak tagihan dibuat (kamu bisa melihat hitung mundur waktunya secara langsung di halaman tagihan). Jika melewati batas 3 hari dan belum dikonfirmasi lunas oleh admin, dikenakan denda keterlambatan <strong>Rp 2.000 / hari</strong> yang otomatis berhenti saat status diubah menjadi <strong>Lunas</strong>.$q$, 2),
        (v_cat, 'Kenapa status tagihan saya berubah menjadi "Bukti Ditolak"?',
         $q$Status ini muncul jika foto bukti transfer buram, terpotong, atau nominal/tujuan transfer belum sesuai. Kamu cukup membuka kembali kode tagihanmu, membaca catatan admin (jika ada), lalu mengunggah ulang screenshot bukti pembayaran yang jelas.$q$, 3);

    insert into public.qna_categories (name, display_order)
    values ('Shopee & Layanan', 3) returning id into v_cat;
    insert into public.qna_items (category_id, question, answer, display_order) values
        (v_cat, 'Apa bedanya opsi "CO Shopee" dan "Ditimbun" saat pembayaran?',
         $q$<strong>CO Shopee:</strong> begitu bukti pembayaran kamu kirim, link checkout packing Shopee langsung muncul di halaman Cek Tagihan (tidak perlu menunggu tagihan dinyatakan lunas) untuk pengiriman barang ke rumah.<br><strong>Ditimbun:</strong> barang disimpan dulu oleh admin, jadi tidak ada link checkout Shopee yang diberikan.<br>Opsi dipilih saat mengirim bukti pembayaran. Jika ingin mengubahnya sebelum dinyatakan lunas, kirim ulang bukti bayar dengan opsi yang baru.$q$, 1),
        (v_cat, 'Kapan dan di mana saya bisa mendapatkan link checkout packing Shopee?',
         $q$Jika kamu memilih opsi <strong>CO Shopee</strong> saat mengirim bukti bayar, kotak berwarna oranye bertuliskan <strong>Link Checkout Packing Shopee</strong> langsung muncul di halaman Cek Tagihanmu begitu bukti pembayaran terkirim — tidak perlu menunggu tagihan berubah menjadi Lunas. Kalau link belum diisi admin, kotak itu akan menampilkan pesan untuk mengecek kembali nanti, dan link muncul otomatis tanpa perlu refresh.$q$, 2),
        (v_cat, 'Apakah saya bisa mengganti alamat tujuan pengiriman?',
         $q$Bisa! Karena pengiriman lokal ke rumah menggunakan checkout Shopee, kamu cukup memastikan alamat penerima di akun Shopee kamu sudah benar sebelum melakukan checkout link packing. Jika ada permintaan khusus, silakan hubungi <strong>LINE Admin PICIQUW</strong>.$q$, 3);
    end if;
end;
$$;

-- Isi awal dua baris (hanya kalau belum ada baris sama sekali)
insert into public.market_sections (title, subtitle, sort_mode, max_items, display_order)
select * from (values
    ('PO paling laris', 'Lagi diserbu buyer lain', 'sold', 8, 1),
    ('Harga tergokil, murce parah', 'Dompet aman, hati senang', 'price_asc', 8, 2)
) as v (title, subtitle, sort_mode, max_items, display_order)
where not exists (select 1 from public.market_sections);

-- Kode tagihan selalu disimpan HURUF BESAR tanpa spasi di ujung
create or replace function public.normalize_invoice_code()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    new.invoice_code := upper(btrim(new.invoice_code));
    return new;
end;
$$;

drop trigger if exists trg_normalize_invoice_code on public.invoices;
create trigger trg_normalize_invoice_code
    before insert or update of invoice_code on public.invoices
    for each row execute function public.normalize_invoice_code();

-- updated_at_server selalu diisi jam database setiap kali baris dibuat/diubah,
-- jadi website tidak perlu (dan tidak boleh) mengirim jam dari perangkat admin.
create or replace function public.set_updated_at_server()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    new.updated_at_server := now();
    return new;
end;
$$;

drop trigger if exists trg_batch_updated_at_server on public.batches;
create trigger trg_batch_updated_at_server
    before insert or update on public.batches
    for each row execute function public.set_updated_at_server();

drop trigger if exists trg_products_updated_at_server on public.products;
create trigger trg_products_updated_at_server
    before insert or update on public.products
    for each row execute function public.set_updated_at_server();

-- Sold out otomatis dari stok: stok 0 -> is_sold_out true, sehingga statusnya
-- ikut tersimpan di database (bukan hanya di tampilan). Kalau stok diisi ulang
-- dari 0, status kembali tersedia kecuali admin sendiri sedang mengubah flag itu.
create or replace function public.sync_product_sold_out()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    if new.stock <= 0 then
        new.is_sold_out := true;
    elsif tg_op = 'UPDATE' and old.stock <= 0 and new.is_sold_out = old.is_sold_out then
        new.is_sold_out := false;
    end if;
    return new;
end;
$$;

drop trigger if exists trg_products_sold_out on public.products;
create trigger trg_products_sold_out
    before insert or update on public.products
    for each row execute function public.sync_product_sold_out();

-- Rapikan data lama yang stoknya sudah 0 tapi belum ditandai sold out.
update public.products set is_sold_out = true where stock <= 0 and not is_sold_out;

-- Kalau produk punya varian, harga & stok produk mengikuti variannya:
-- harga = varian aktif termurah, stok = total stok varian aktif. Dengan begitu
-- badge stok / sold out di kartu produk tetap akurat tanpa logika tambahan.
create or replace function public.sync_product_variant_totals()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
    v_pids  uuid[];
    v_pid   uuid;
    v_count integer;
    v_price numeric;
    v_stock integer;
begin
    -- DELETE tidak punya NEW; kalau varian dipindah produk, hitung ulang keduanya.
    if tg_op = 'DELETE' then
        v_pids := array[old.product_id];
    elsif tg_op = 'UPDATE' and old.product_id <> new.product_id then
        v_pids := array[old.product_id, new.product_id];
    else
        v_pids := array[new.product_id];
    end if;

    foreach v_pid in array v_pids loop
        select count(*), min(v.price), coalesce(sum(v.stock), 0)
          into v_count, v_price, v_stock
          from public.product_variants v
         where v.product_id = v_pid
           and v.is_active;

        if v_count > 0 then
            update public.products p
               set price = v_price,
                   stock = v_stock
             where p.id = v_pid;
        end if;
    end loop;

    return null;
end;
$$;

drop trigger if exists trg_variants_sync_product on public.product_variants;
create trigger trg_variants_sync_product
    after insert or update or delete on public.product_variants
    for each row execute function public.sync_product_variant_totals();

drop function if exists public.set_batch_updated_at_server();

-- 1f. Isi kolom waktu server untuk data lama (best effort dari teks lama
--     berformat "29 Nov 2026, 14:35"). Baris yang gagal di-parse dibiarkan kosong.
alter table public.batches disable trigger trg_batch_updated_at_server;
do $$
declare
    r record;
begin
    for r in
        select id, paid_at from public.invoices
         where paid_at is not null and btrim(paid_at) <> '' and paid_at_server is null
    loop
        begin
            update public.invoices
               set paid_at_server = to_timestamp(r.paid_at, 'DD Mon YYYY, HH24:MI')
             where id = r.id;
        exception when others then null;
        end;
    end loop;

    for r in
        select id, updated_at from public.batches
         where updated_at is not null and btrim(updated_at) <> '' and updated_at_server is null
    loop
        begin
            update public.batches
               set updated_at_server = to_timestamp(r.updated_at, 'DD Mon YYYY, HH24:MI')
             where id = r.id;
        exception when others then null;
        end;
    end loop;
end;
$$;
alter table public.batches enable trigger trg_batch_updated_at_server;


-- ---------------------------------------------------------------------
-- 2. DATA AWAL (tidak menimpa data yang sudah ada)
-- ---------------------------------------------------------------------
insert into public.country_settings (country, coming_soon) values
    ('KR', false), ('CH', false), ('JP', true), ('THAI', true)
on conflict (country) do nothing;

insert into public.payment_settings (id, qris_url, payment_methods, payment_note) values
    ('default', '', '[]'::jsonb, 'Pastikan nominal transfer sesuai dengan total tagihan agar proses verifikasi lebih cepat ✨')
on conflict (id) do nothing;


-- ---------------------------------------------------------------------
-- 3. AKSES DATA (Row Level Security)
-- ---------------------------------------------------------------------

-- Hapus semua policy lama pada tabel PICIQUW (dan policy storage bucket piciquw-uploads)
do $$
declare
    r record;
begin
    for r in
        select policyname, tablename from pg_policies
         where schemaname = 'public'
           and tablename in ('batches', 'country_settings', 'payment_settings', 'invoices', 'invoice_lookup_misses', 'proof_uploads', 'products', 'product_variants', 'order_requests', 'market_sections', 'market_section_products', 'home_settings', 'vouchers', 'restock_requests', 'qna_categories', 'qna_items', 'audit_log', 'profiles', 'order_items')
    loop
        execute format('drop policy %I on public.%I', r.policyname, r.tablename);
    end loop;

    for r in
        select policyname from pg_policies
         where schemaname = 'storage' and tablename = 'objects'
           and (coalesce(qual, '') ilike '%piciquw-uploads%' or coalesce(with_check, '') ilike '%piciquw-uploads%'
                or coalesce(qual, '') ilike '%piciquw-proofs%' or coalesce(with_check, '') ilike '%piciquw-proofs%')
    loop
        execute format('drop policy %I on storage.objects', r.policyname);
    end loop;
end;
$$;

alter table public.batches                enable row level security;
alter table public.country_settings       enable row level security;
alter table public.payment_settings       enable row level security;
alter table public.invoices               enable row level security;
alter table public.invoice_lookup_misses  enable row level security;   -- hanya admin yang bisa membaca (lihat policy di bawah)
alter table public.proof_uploads          enable row level security;   -- tanpa policy: hanya lewat fungsi
alter table public.products               enable row level security;
alter table public.product_variants       enable row level security;
alter table public.order_requests         enable row level security;   -- tanpa policy: hanya lewat fungsi
alter table public.market_sections        enable row level security;
alter table public.market_section_products enable row level security;
alter table public.home_settings        enable row level security;
alter table public.vouchers               enable row level security;   -- tanpa policy: hanya lewat fungsi
alter table public.restock_requests       enable row level security;
alter table public.admins                 enable row level security;
alter table public.qna_categories         enable row level security;
alter table public.qna_items              enable row level security;
alter table public.audit_log              enable row level security;   -- tanpa policy insert: hanya trigger
alter table public.profiles               enable row level security;
alter table public.order_items            enable row level security;   -- hanya admin


-- Batch, status negara, info pembayaran: semua orang boleh melihat, hanya admin yang boleh mengubah
create policy "batches_baca_publik"          on public.batches          for select to anon, authenticated using (true);
create policy "country_settings_baca_publik" on public.country_settings for select to anon, authenticated using (true);
create policy "payment_settings_baca_publik" on public.payment_settings for select to anon, authenticated using (true);

create policy "batches_admin_ubah" on public.batches
    for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "country_settings_admin_ubah" on public.country_settings
    for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "payment_settings_admin_ubah" on public.payment_settings
    for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));

-- Tagihan: HANYA admin. Customer memakai fungsi get_customer_invoice() di bawah.
create policy "invoices_admin_semua" on public.invoices
    for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));

-- Customer hanya bisa membaca tagihan miliknya sendiri (halaman "Pesanan Saya").
-- Menulis/mengubah tagihan tetap hanya lewat admin atau fungsi RPC di bawah.
create policy "invoices_baca_sendiri" on public.invoices
    for select to authenticated
    using (user_id is not null and user_id = auth.uid());

-- Percobaan kode tagihan yang gagal: admin boleh melihat, anon sama sekali tidak.
create policy "invoice_lookup_misses_admin_baca" on public.invoice_lookup_misses
    for select to authenticated using ((select public.is_admin()));

-- Produk marketplace: semua orang boleh melihat yang aktif, admin mengelola semuanya.
create policy "products_baca_publik" on public.products
    for select to anon, authenticated
    using (is_active or (select public.is_admin()));
create policy "products_admin_semua" on public.products
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

-- Varian produk: pengunjung hanya melihat varian aktif dari produk yang tampil,
-- admin mengelola semuanya.
create policy "product_variants_baca_publik" on public.product_variants
    for select to anon, authenticated
    using (
        (select public.is_admin())
        or (
            is_active
            and exists (
                select 1 from public.products p
                 where p.id = product_id and p.is_active
            )
        )
    );
create policy "product_variants_admin_semua" on public.product_variants
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

create policy "market_sections_baca_publik" on public.market_sections
    for select to anon, authenticated using (true);
create policy "market_sections_admin_ubah" on public.market_sections
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

create policy "market_section_products_baca_publik" on public.market_section_products
    for select to anon, authenticated using (true);
create policy "market_section_products_admin_ubah" on public.market_section_products
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

-- Pengaturan beranda: semua orang boleh membaca, hanya admin yang mengubah.
create policy "home_settings_baca_publik" on public.home_settings
    for select to anon, authenticated using (true);
create policy "home_settings_admin_ubah" on public.home_settings
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

create policy "vouchers_admin_semua" on public.vouchers
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

create policy "restock_requests_admin_semua" on public.restock_requests
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

-- Admin boleh membaca barisnya sendiri (dipakai website untuk tahu dia admin),
-- dan admin aktif boleh mengelola daftar admin lainnya.
create policy "admins_baca_sendiri" on public.admins
    for select to authenticated
    using (lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')) or (select public.is_admin()));
create policy "admins_admin_ubah" on public.admins
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

-- QnA: semua orang membaca kategori & pertanyaan terbit; admin mengelola semuanya.
create policy "qna_categories_baca_publik" on public.qna_categories
    for select to anon, authenticated using (true);
create policy "qna_categories_admin_ubah" on public.qna_categories
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

create policy "qna_items_baca_publik" on public.qna_items
    for select to anon, authenticated
    using (is_published or (select public.is_admin()));
create policy "qna_items_admin_ubah" on public.qna_items
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

-- Log aktivitas hanya bisa dibaca admin; penulisannya lewat trigger (security definer).
create policy "audit_log_admin_baca" on public.audit_log
    for select to authenticated using ((select public.is_admin()));

-- Profil: customer hanya bisa melihat & mengubah profilnya sendiri, admin melihat semua.
create policy "profiles_baca_sendiri" on public.profiles
    for select to authenticated
    using (user_id = auth.uid() or (select public.is_admin()));
create policy "profiles_tambah_sendiri" on public.profiles
    for insert to authenticated with check (user_id = auth.uid());
create policy "profiles_admin_semua" on public.profiles
    for select to authenticated
    using (public.is_admin());

create policy "profiles_ubah_sendiri" on public.profiles
    for update to authenticated
    using (user_id = auth.uid() or (select public.is_admin()))
    with check (user_id = auth.uid() or (select public.is_admin()));

create policy "order_items_admin_semua" on public.order_items
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));


-- Hak dasar tabel (Supabase terbaru tidak selalu memberi hak otomatis)
grant usage on schema public to anon, authenticated;

grant select on public.batches, public.country_settings, public.payment_settings to anon, authenticated;
grant insert, update, delete on public.batches, public.country_settings, public.payment_settings to authenticated;

revoke all on public.invoices from anon;
grant select, insert, update, delete on public.invoices to authenticated;

revoke all on public.invoice_lookup_misses from anon, authenticated;
grant select on public.invoice_lookup_misses to authenticated;   -- tetap dibatasi policy admin di atas

revoke all on public.proof_uploads from anon, authenticated;
revoke all on public.order_requests from anon, authenticated;

grant select on public.products to anon, authenticated;
grant insert, update, delete on public.products to authenticated;

grant select on public.product_variants to anon, authenticated;
grant insert, update, delete on public.product_variants to authenticated;   -- dibatasi policy admin

grant select on public.market_sections to anon, authenticated;
grant insert, update, delete on public.market_sections to authenticated;
grant select on public.market_section_products to anon, authenticated;
grant insert, update, delete on public.market_section_products to authenticated;

grant select on public.home_settings to anon, authenticated;
grant insert, update, delete on public.home_settings to authenticated;

revoke all on public.vouchers from anon, authenticated;
grant select, insert, update, delete on public.vouchers to authenticated;   -- dibatasi policy admin
revoke all on public.restock_requests from anon, authenticated;
grant select, delete on public.restock_requests to authenticated;            -- dibatasi policy admin
grant select, insert, delete on public.admins to authenticated;             -- dibatasi policy admin

grant select on public.qna_categories, public.qna_items to anon, authenticated;
grant insert, update, delete on public.qna_categories, public.qna_items to authenticated;

revoke all on public.audit_log from anon, authenticated;
grant select on public.audit_log to authenticated;   -- dibatasi policy admin di atas

revoke all on public.profiles from anon;
grant select, insert, update on public.profiles to authenticated;   -- dibatasi policy di atas
revoke all on public.order_items from anon, authenticated;
grant select, insert, update, delete on public.order_items to authenticated;   -- dibatasi policy admin

grant execute on function public.is_admin() to anon, authenticated;

-- Skrip lokal (backup & pengingat Telegram) memakai service_role, jadi butuh hak baca.
-- service_role tetap melewati RLS, tapi tanpa grant ini PostgREST menolak dengan 42501.
grant usage on schema public to service_role;
grant select on all tables in schema public to service_role;


-- ---------------------------------------------------------------------
-- 4. FUNGSI UNTUK CUSTOMER (dipanggil website lewat sb.rpc)
-- ---------------------------------------------------------------------

-- 4a. Pengenal pengunjung untuk pembatasan percobaan (IP dari header proxy; Cloudflare didahulukan)
create or replace function public.request_client_key()
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
    h jsonb;
    v text;
begin
    begin
        h := current_setting('request.headers', true)::jsonb;
    exception when others then
        h := null;
    end;
    v := coalesce(
        nullif(btrim(h ->> 'cf-connecting-ip'), ''),
        nullif(btrim(h ->> 'x-real-ip'), ''),
        nullif(btrim(split_part(coalesce(h ->> 'x-forwarded-for', ''), ',', 1)), ''),
        'unknown'
    );
    return left(v, 64);
end;
$$;

-- 4g. Batas unggah bukti bayar per jaringan: maks 20 file per jam per IP.
--     Dipanggil dari policy storage (bukan dari website), jadi tetap berlaku
--     walau ada yang mengunggah langsung ke API storage tanpa lewat halaman.
drop function if exists public.register_proof_upload();

create or replace function public.register_proof_upload(p_name text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_key text := public.request_client_key();
    v_count integer;
begin
    -- Admin tidak dibatasi, supaya unggah QRIS/berkas admin tidak ikut terhitung.
    if public.is_admin() then
        return true;
    end if;

    select count(*) into v_count
      from public.proof_uploads u
     where u.client_key = v_key
       and u.created_at > now() - interval '1 hour';

    if v_count >= 20 then
        raise exception 'Terlalu banyak unggahan bukti dari jaringan ini. Coba lagi beberapa saat lagi.'
            using errcode = 'P0001';
    end if;

    -- Batas harian, supaya storage tidak bisa diisi terus-menerus dari satu jaringan.
    select count(*) into v_count
      from public.proof_uploads u
     where u.client_key = v_key
       and u.created_at > now() - interval '1 day';

    if v_count >= 60 then
        raise exception 'Batas unggahan bukti harian dari jaringan ini sudah tercapai. Coba lagi besok atau hubungi admin lewat LINE.'
            using errcode = 'P0001';
    end if;

    insert into public.proof_uploads (client_key, object_name) values (v_key, p_name);
    delete from public.proof_uploads d where d.created_at < now() - interval '7 days';
    return true;
end;
$$;

-- 4h. Izin menghapus file bukti LAMA: hanya untuk file yang diunggah dari jaringan yang
--     sama (tercatat di proof_uploads) dan bukan bukti yang menempel pada tagihan Lunas.
create or replace function public.can_delete_proof(p_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
    v_key text := public.request_client_key();
begin
    if public.is_admin() then
        return true;
    end if;

    if exists (
        select 1 from public.invoices i
         where i.status = 'Lunas'
           and (i.proof_path = p_name or i.proof_url like '%/' || p_name)
    ) then
        return false;
    end if;

    return exists (
        select 1 from public.proof_uploads u
         where u.object_name = p_name
           and u.client_key = v_key
           and u.created_at > now() - interval '3 days'
    );
end;
$$;

-- 4i. Customer memesan produk marketplace -> dibuat tagihan baru (status Belum Bayar).
--     Harga & stok dihitung di server dari tabel products, bukan dari data yang dikirim
--     browser. Stok dikurangi di dalam transaksi yang sama (baris produk dikunci).
drop function if exists public.create_marketplace_order(jsonb, text, text, text);
drop function if exists public.create_marketplace_order(jsonb, text, text, text, text);

create or replace function public.create_marketplace_order(
    p_items         jsonb,          -- [{"product_id": "<uuid>", "qty": 2}]
    p_customer_name text,
    p_contact       text,
    p_note          text,
    p_voucher_code  text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_key        text := public.request_client_key();
    v_recent     integer;
    v_item       jsonb;
    v_item_count integer := 0;
    v_product    public.products;
    v_variant    public.product_variants;
    v_variant_id uuid;
    v_price      numeric;
    v_item_name  text;
    v_ordered    jsonb := '[]'::jsonb;
    v_qty        integer;
    v_total      numeric := 0;
    v_desc       text := '';
    v_name       text := left(btrim(coalesce(p_customer_name, '')), 80);
    v_contact    text := left(btrim(coalesce(p_contact, '')), 80);
    v_note       text := left(btrim(coalesce(p_note, '')), 200);
    v_user       uuid := auth.uid();   -- akun customer yang sedang login
    v_voucher    public.vouchers;
    v_voucher_code text := upper(left(btrim(coalesce(p_voucher_code, '')), 32));
    v_discount   numeric := 0;
    v_unique     integer := 0;
    v_code       text;
    v_try        integer := 0;
    v_seed       integer := floor(random() * 99)::integer;
begin
    if v_name = '' then
        raise exception 'Nama pemesan wajib diisi.' using errcode = 'P0001';
    end if;

    if v_contact = '' then
        raise exception 'Kontak LINE/WhatsApp wajib diisi supaya admin bisa menghubungimu.' using errcode = 'P0001';
    end if;

    -- Pesanan harus terikat ke akun customer supaya bisa dipantau di halaman Pesanan Saya.
    if v_user is null then
        raise exception 'Masuk atau daftar akun customer dulu supaya pesananmu bisa dipantau.' using errcode = 'P0001';
    end if;

    -- Maks 5 pesanan per IP per jam, supaya tidak ada yang membanjiri tabel tagihan.
    select count(*) into v_recent
      from public.order_requests r
     where r.client_key = v_key
       and r.created_at > now() - interval '1 hour';

    if v_recent >= 5 then
        raise exception 'Terlalu banyak pesanan dari jaringan ini. Coba lagi beberapa saat lagi.'
            using errcode = 'P0001';
    end if;

    if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
        raise exception 'Keranjang pesanan kosong.' using errcode = 'P0001';
    end if;

    for v_item in select * from jsonb_array_elements(p_items) loop
        v_item_count := v_item_count + 1;
        if v_item_count > 10 then
            raise exception 'Maksimal 10 jenis produk per pesanan.' using errcode = 'P0001';
        end if;

        if (v_item ->> 'product_id') !~ '^[0-9a-fA-F-]{36}$' then
            raise exception 'Data pesanan tidak valid.' using errcode = 'P0001';
        end if;

        v_qty := greatest(1, least(99, coalesce((v_item ->> 'qty')::integer, 1)));
        v_variant_id := null;

        select * into v_product
          from public.products p
         where p.id = (v_item ->> 'product_id')::uuid
           and p.is_active
         for update;

        if not found then
            raise exception 'Ada produk yang sudah tidak tersedia. Muat ulang halaman lalu coba lagi.'
                using errcode = 'P0001';
        end if;

        if v_product.is_sold_out then
            raise exception 'Stok "%" sudah habis (sold out).', v_product.name
                using errcode = 'P0001';
        end if;

        if coalesce(btrim(v_item ->> 'variant_id'), '') <> '' then
            if (v_item ->> 'variant_id') !~ '^[0-9a-fA-F-]{36}$' then
                raise exception 'Data varian tidak valid.' using errcode = 'P0001';
            end if;

            select * into v_variant
              from public.product_variants v
             where v.id = (v_item ->> 'variant_id')::uuid
               and v.product_id = v_product.id
               and v.is_active
             for update;

            if not found then
                raise exception 'Varian "%" sudah tidak tersedia. Muat ulang halaman lalu coba lagi.', v_product.name
                    using errcode = 'P0001';
            end if;

            if v_variant.stock < v_qty then
                raise exception 'Stok varian "%" tinggal % buah.', v_variant.name, v_variant.stock
                    using errcode = 'P0001';
            end if;

            -- Stok varian berkurang; trigger trg_variants_sync_product otomatis
            -- menjumlahkan ulang stok & harga produk induknya.
            update public.product_variants v
               set stock = v.stock - v_qty
             where v.id = v_variant.id;

            v_variant_id := v_variant.id;
            v_price      := v_variant.price;
            v_item_name  := v_product.name || ' — ' || v_variant.name;
        else
            -- Produk bervarian wajib dipesan dengan varian yang jelas, supaya
            -- stok yang dikurangi tidak salah varian.
            if exists (
                select 1 from public.product_variants v
                 where v.product_id = v_product.id and v.is_active
            ) then
                raise exception 'Pilih varian "%" dulu sebelum memesan.', v_product.name
                    using errcode = 'P0001';
            end if;

            if v_product.stock < v_qty then
                raise exception 'Stok "%" tinggal % buah.', v_product.name, v_product.stock
                    using errcode = 'P0001';
            end if;

            update public.products p
               set stock = p.stock - v_qty
             where p.id = v_product.id;

            v_variant_id := null;   -- penting: jangan bawa varian dari item sebelumnya
            v_price     := v_product.price;
            v_item_name := v_product.name;
        end if;

        update public.products p
           set sold_count = p.sold_count + v_qty      -- "terjual" naik otomatis di baris rekomendasi
         where p.id = v_product.id;

        v_total := v_total + (v_price * v_qty);
        v_desc := v_desc || case when v_desc = '' then '' else E'\n' end
                  || v_item_name || ' x' || v_qty;

        -- Disimpan terstruktur supaya stok bisa dikembalikan saat pesanan dibatalkan.
        v_ordered := v_ordered || jsonb_build_object(
            'product_id', v_product.id,
            'variant_id', v_variant_id,
            'item_name',  v_item_name,
            'unit_price', v_price,
            'qty',        v_qty
        );
    end loop;

    v_desc := v_desc || E'\nKontak: ' || v_contact;
    if v_note <> '' then
        v_desc := v_desc || E'\nCatatan pembeli: ' || v_note;
    end if;

    -- Voucher dihitung dari total di server, bukan dari angka yang dikirim browser.
    if v_voucher_code <> '' then
        select * into v_voucher from public.vouchers v where v.code = v_voucher_code for update;

        if not found or v_voucher.is_active is not true then
            raise exception 'Kode voucher tidak valid atau sudah tidak aktif.' using errcode = 'P0001';
        end if;

        if v_voucher.expires_at is not null and v_voucher.expires_at < now() then
            raise exception 'Kode voucher sudah kedaluwarsa.' using errcode = 'P0001';
        end if;

        if v_voucher.max_uses is not null and v_voucher.used_count >= v_voucher.max_uses then
            raise exception 'Kuota voucher ini sudah habis dipakai.' using errcode = 'P0001';
        end if;

        if v_total < coalesce(v_voucher.min_total, 0) then
            raise exception 'Voucher ini butuh pembelian minimal Rp %.', to_char(v_voucher.min_total, 'FM999G999G999')
                using errcode = 'P0001';
        end if;

        v_discount := case when v_voucher.kind = 'percent'
                           then round(v_total * v_voucher.value / 100.0)
                           else v_voucher.value end;
        v_discount := least(v_total, greatest(0, v_discount));
        v_total := v_total - v_discount;

        update public.vouchers v set used_count = v.used_count + 1 where v.code = v_voucher.code;
        v_desc := v_desc || E'\nVoucher ' || v_voucher.code || ': -Rp ' || v_discount;
    end if;

    -- Kode tagihan unik untuk pesanan marketplace: PCQ-MKT-XXXX-XXXX
    loop
        v_try := v_try + 1;
        v_code := 'PCQ-MKT-' || upper(substr(md5(random()::text), 1, 4)) || '-' || upper(substr(md5(random()::text), 9, 4));
        exit when not exists (select 1 from public.invoices i where i.invoice_code = v_code);
        if v_try >= 5 then
            raise exception 'Gagal membuat kode tagihan. Coba lagi.' using errcode = 'P0001';
        end if;
    end loop;

    -- Kode unik 1-99 rupiah supaya admin bisa mencocokkan mutasi bank tanpa mengecek
    -- tagihan satu per satu. Advisory lock + unique index parsial mencegah dua pesanan
    -- bersamaan mendapat kode yang sama.
    perform pg_advisory_xact_lock(hashtext('piciquw_unique_code'));
    for v_try in 1..99 loop
        v_unique := 1 + ((v_seed + v_try - 1) % 99);
        exit when not exists (
            select 1 from public.invoices i
             where i.unique_code = v_unique
               and i.status in ('Belum Bayar', 'Menunggu Verifikasi')
        );
    end loop;
    v_total := v_total + v_unique;

    insert into public.invoices (invoice_code, customer_name, batch_info, amount, status, items_desc, discount_amount, voucher_code, unique_code, user_id, customer_contact)
    values (v_code, v_name, 'Marketplace', v_total, 'Belum Bayar', v_desc, v_discount, case when v_discount > 0 then v_voucher_code else '' end, v_unique, v_user, v_contact);

    insert into public.order_items (invoice_code, product_id, variant_id, item_name, unit_price, qty)
    select v_code,
           nullif(x ->> 'product_id', '')::uuid,
           nullif(x ->> 'variant_id', '')::uuid,
           coalesce(x ->> 'item_name', ''),
           coalesce((x ->> 'unit_price')::numeric, 0),
           coalesce((x ->> 'qty')::integer, 1)
      from jsonb_array_elements(v_ordered) x;

    insert into public.order_requests (client_key, invoice_code) values (v_key, v_code);
    delete from public.order_requests d where d.created_at < now() - interval '7 days';

    return v_code;
end;
$$;

-- 4i-1a. Kembalikan stok & kuota voucher untuk sebuah pesanan marketplace.
--        Dipakai saat customer membatalkan pesanan atau saat kedaluwarsa otomatis.
create or replace function public.restore_order_stock(p_code text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_item public.order_items;
    v_voucher text;
begin
    for v_item in
        select * from public.order_items oi where oi.invoice_code = p_code
    loop
        if v_item.variant_id is not null then
            update public.product_variants v
               set stock = v.stock + v_item.qty
             where v.id = v_item.variant_id;
        elsif v_item.product_id is not null then
            update public.products p
               set stock = p.stock + v_item.qty
             where p.id = v_item.product_id;
        end if;

        if v_item.product_id is not null then
            update public.products p
               set sold_count = greatest(0, p.sold_count - v_item.qty)
             where p.id = v_item.product_id;
        end if;
    end loop;

    select i.voucher_code into v_voucher
      from public.invoices i
     where i.invoice_code = p_code;

    if coalesce(v_voucher, '') <> '' then
        update public.vouchers v
           set used_count = greatest(0, v.used_count - 1)
         where v.code = v_voucher;
    end if;
end;
$$;

-- 4i-1b. Customer membatalkan pesanannya sendiri selama belum dibayar.
create or replace function public.cancel_marketplace_order(p_code text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_code text := upper(btrim(coalesce(p_code, '')));
    v_inv  public.invoices;
begin
    if auth.uid() is null then
        raise exception 'Masuk ke akun customer dulu untuk membatalkan pesanan.' using errcode = 'P0001';
    end if;

    select * into v_inv from public.invoices i where i.invoice_code = v_code for update;

    if not found then
        raise exception 'Pesanan tidak ditemukan.' using errcode = 'P0001';
    end if;

    if v_inv.user_id is distinct from auth.uid() then
        raise exception 'Pesanan ini bukan milik akunmu.' using errcode = 'P0001';
    end if;

    if v_inv.status not in ('Belum Bayar', 'Bukti Ditolak') then
        raise exception 'Pesanan berstatus "%" tidak bisa dibatalkan. Hubungi admin kalau perlu bantuan.', v_inv.status
            using errcode = 'P0001';
    end if;

    perform public.restore_order_stock(v_code);

    update public.invoices i
       set status = 'Dibatalkan',
           cancelled_at = now(),
           lunas_at = null,
           late_days = 0,
           penalty_amount = 0
     where i.id = v_inv.id;

    -- Jejak audit: customer membatalkan pesanannya sendiri.
    insert into public.audit_log (actor_email, table_name, action, row_id, summary)
    values (coalesce((select p.email from public.profiles p where p.user_id = auth.uid()), 'customer'),
            'invoices', 'update', v_code, 'Customer membatalkan pesanannya');
end;
$$;

-- 4i-1c. Batalkan otomatis pesanan marketplace yang tidak dibayar setelah N jam.
--        Default mengikuti payment_settings.order_expiry_hours (awal 24 jam), supaya
--        admin bisa mempercepat pengembalian stok kalau perlu.
create or replace function public.expire_unpaid_orders(p_hours integer default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_inv   public.invoices;
    v_count integer := 0;
    v_hours integer := greatest(1, coalesce(p_hours,
                 (select ps.order_expiry_hours from public.payment_settings ps where ps.id = 'default'),
                 24));
begin
    -- Pemanggilan dari cron berjalan tanpa JWT (auth.uid() null) dan tetap diizinkan.
    if auth.uid() is not null and not public.is_admin() then
        raise exception 'Hanya admin yang boleh menjalankan pembersihan pesanan.' using errcode = 'P0001';
    end if;

    for v_inv in
        select * from public.invoices i
         where i.batch_info = 'Marketplace'
           and i.status = 'Belum Bayar'
           and i.created_at < now() - make_interval(hours => v_hours)
         for update
    loop
        perform public.restore_order_stock(v_inv.invoice_code);

        update public.invoices i
           set status = 'Dibatalkan',
               cancelled_at = now(),
               late_days = 0,
               penalty_amount = 0
         where i.id = v_inv.id;

        -- Jejak audit: pembatalan otomatis oleh sistem.
        insert into public.audit_log (actor_email, table_name, action, row_id, summary)
        values ('sistem', 'invoices', 'update', v_inv.invoice_code, 'Kedaluwarsa otomatis (belum dibayar)');

        v_count := v_count + 1;
    end loop;

    return v_count;
end;
$$;

-- 4i-1c-2. Semua tagihan baru yang belum dibayar otomatis mendapat kode unik 1-99,
--          termasuk tagihan manual buatan admin, supaya pencocokan mutasi bank konsisten.
create or replace function public.assign_invoice_unique_code()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_seed integer := floor(random() * 99)::integer;
    v_try  integer := 0;
    v_code integer := 0;
begin
    if coalesce(new.unique_code, 0) > 0 or new.status not in ('Belum Bayar', 'Menunggu Verifikasi') then
        return new;
    end if;

    perform pg_advisory_xact_lock(hashtext('piciquw_unique_code'));

    for v_try in 1..99 loop
        v_code := 1 + ((v_seed + v_try - 1) % 99);
        exit when not exists (
            select 1 from public.invoices i
             where i.unique_code = v_code
               and i.status in ('Belum Bayar', 'Menunggu Verifikasi')
        );
    end loop;

    new.unique_code := v_code;
    new.amount := coalesce(new.amount, 0) + v_code;
    return new;
end;
$$;

drop trigger if exists trg_invoice_unique_code on public.invoices;
create trigger trg_invoice_unique_code
    before insert on public.invoices
    for each row execute function public.assign_invoice_unique_code();

-- 4i-1c-2b. RPC lama untuk tagihan manual (opsional, dipakai kalau admin butuh
--           membuat tagihan tanpa membuka form). Versi baru menerima email akun
--           customer supaya tagihan langsung muncul di halaman "Pesanan Saya".
drop function if exists public.create_manual_invoice(text, text, text, numeric, text, boolean);

create or replace function public.create_manual_invoice(
    p_customer_name  text,
    p_batch_info     text,
    p_items_desc     text,
    p_amount         numeric,
    p_admin_note     text default '',
    p_unique_code    boolean default true,
    p_customer_email text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_name   text := left(btrim(coalesce(p_customer_name, '')), 80);
    v_batch  text := left(btrim(coalesce(p_batch_info, '')), 80);
    v_desc   text := left(btrim(coalesce(p_items_desc, '')), 500);
    v_note   text := left(btrim(coalesce(p_admin_note, '')), 300);
    v_amount numeric := greatest(0, round(coalesce(p_amount, 0)));
    v_unique integer := 0;
    v_user   uuid;
    v_seed   integer := floor(random() * 99)::integer;
    v_try    integer := 0;
    v_code   text;
begin
    if not public.is_admin() then
        raise exception 'Hanya admin yang boleh membuat tagihan manual.' using errcode = 'P0001';
    end if;

    if v_name = '' then
        raise exception 'Nama customer wajib diisi.' using errcode = 'P0001';
    end if;

    if v_amount <= 0 then
        raise exception 'Nominal tagihan harus lebih dari 0.' using errcode = 'P0001';
    end if;

    loop
        v_try := v_try + 1;
        v_code := 'PCQ-MAN-' || upper(substr(md5(random()::text), 1, 4)) || '-' || upper(substr(md5(random()::text), 9, 4));
        exit when not exists (select 1 from public.invoices i where i.invoice_code = v_code);
        if v_try >= 5 then
            raise exception 'Gagal membuat kode tagihan. Coba lagi.' using errcode = 'P0001';
        end if;
    end loop;

    -- Kalau email customer diisi, tagihan diikat ke akun tersebut.
    if coalesce(btrim(p_customer_email), '') <> '' then
        select p.user_id into v_user
          from public.profiles p
         where lower(p.email) = lower(btrim(p_customer_email))
         limit 1;

        if v_user is null then
            raise exception 'Akun customer dengan email % tidak ditemukan.', btrim(p_customer_email)
                using errcode = 'P0001';
        end if;
    end if;

    if p_unique_code then
        perform pg_advisory_xact_lock(hashtext('piciquw_unique_code'));
        for v_try in 1..99 loop
            v_unique := 1 + ((v_seed + v_try - 1) % 99);
            exit when not exists (
                select 1 from public.invoices i
                 where i.unique_code = v_unique
                   and i.status in ('Belum Bayar', 'Menunggu Verifikasi')
            );
        end loop;
        v_amount := v_amount + v_unique;
    end if;

    insert into public.invoices (invoice_code, customer_name, batch_info, amount, status, items_desc, admin_note, unique_code, user_id)
    values (v_code, v_name, coalesce(nullif(v_batch, ''), 'Manual'), v_amount, 'Belum Bayar', v_desc, v_note, v_unique, v_user);

    insert into public.audit_log (actor_email, table_name, action, row_id, summary)
    values (coalesce(auth.jwt() ->> 'email', 'admin'), 'invoices', 'insert', v_code, 'Tagihan manual dibuat');

    return v_code;
end;
$$;

revoke all on function public.create_manual_invoice(text, text, text, numeric, text, boolean, text) from public, anon;
grant execute on function public.create_manual_invoice(text, text, text, numeric, text, boolean, text) to authenticated;

-- 4i-1c-3. Apakah jadwal pembatalan otomatis (pg_cron) aktif? Dipakai badge dashboard admin.
create or replace function public.order_cron_status()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_ok boolean := false;
begin
    if not public.is_admin() then
        raise exception 'Hanya admin yang boleh memeriksa status jadwal.' using errcode = 'P0001';
    end if;

    if to_regclass('cron.job') is not null then
        execute 'select exists (select 1 from cron.job where jobname = $1)' into v_ok using 'piciquw-expire-orders';
    end if;

    return v_ok;
end;
$$;

revoke all on function public.order_cron_status() from public, anon;
grant execute on function public.order_cron_status() to authenticated;

-- 4i-1d. Profil otomatis untuk setiap akun customer baru + isi data akun lama.
create or replace function public.handle_new_customer()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    insert into public.profiles (user_id, email, full_name)
    values (new.id, coalesce(new.email, ''), coalesce(new.raw_user_meta_data ->> 'full_name', ''))
    on conflict (user_id) do nothing;
    return new;
end;
$$;

-- Email & pemilik profil dikunci: hanya trigger yang boleh mengisinya, supaya customer
-- tidak bisa memalsukan email di daftar pelanggan admin.
create or replace function public.lock_profile_identity()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    if tg_op = 'INSERT' then
        new.email := coalesce((select u.email from auth.users u where u.id = new.user_id), '');
        return new;
    end if;

    new.user_id := old.user_id;
    new.email := old.email;
    new.created_at := old.created_at;
    new.updated_at := now();
    return new;
end;
$$;

drop trigger if exists trg_lock_profile_identity on public.profiles;
create trigger trg_lock_profile_identity
    before insert or update on public.profiles
    for each row execute function public.lock_profile_identity();

drop trigger if exists trg_new_customer_profile on auth.users;
create trigger trg_new_customer_profile
    after insert on auth.users
    for each row execute function public.handle_new_customer();

insert into public.profiles (user_id, email, full_name)
select u.id, coalesce(u.email, ''), coalesce(u.raw_user_meta_data ->> 'full_name', '')
  from auth.users u
on conflict (user_id) do nothing;

revoke all on function public.restore_order_stock(text) from public, anon, authenticated;
revoke all on function public.cancel_marketplace_order(text) from public;
revoke all on function public.expire_unpaid_orders(integer) from public;
revoke all on function public.handle_new_customer() from public, anon, authenticated;

grant execute on function public.cancel_marketplace_order(text) to authenticated;
grant execute on function public.expire_unpaid_orders(integer) to authenticated;   -- dibatasi is_admin di dalam fungsi

-- 4i-2. Cek voucher tanpa memakainya (untuk pratinjau potongan di halaman checkout).
--       Angka total dari browser hanya untuk tampilan; server menghitung ulang saat pesanan dibuat.
create or replace function public.check_voucher(p_code text, p_total numeric)
returns table (valid boolean, discount numeric, message text)
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_code   text := upper(left(btrim(coalesce(p_code, '')), 32));
    v_total  numeric := greatest(0, coalesce(p_total, 0));
    v_row    public.vouchers;
begin
    select * into v_row from public.vouchers v where v.code = v_code;

    if not found or v_row.is_active is not true then
        return query select false, 0::numeric, 'Kode voucher tidak ditemukan atau tidak aktif.';
        return;
    end if;

    if v_row.expires_at is not null and v_row.expires_at < now() then
        return query select false, 0::numeric, 'Kode voucher sudah kedaluwarsa.';
        return;
    end if;

    if v_row.max_uses is not null and v_row.used_count >= v_row.max_uses then
        return query select false, 0::numeric, 'Kuota voucher ini sudah habis.';
        return;
    end if;

    if v_total < coalesce(v_row.min_total, 0) then
        return query select false, 0::numeric,
            'Voucher ini butuh pembelian minimal Rp ' || to_char(v_row.min_total, 'FM999G999G999') || '.';
        return;
    end if;

    return query select true,
        least(v_total, greatest(0, case when v_row.kind = 'percent'
                                        then round(v_total * v_row.value / 100.0)
                                        else v_row.value end)),
        'Voucher berhasil diterapkan.';
end;
$$;

-- 4i-3. Pembeli minta dikabari saat produk habis kembali restock.
--       Dibatasi 3 permintaan per IP per jam supaya tidak jadi sarana spam.
create or replace function public.request_restock(p_product_id uuid, p_contact text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_key     text := public.request_client_key();
    v_contact text := left(btrim(coalesce(p_contact, '')), 80);
    v_recent  integer;
begin
    if v_contact = '' then
        raise exception 'Isi LINE/WhatsApp dulu supaya admin bisa mengabarimu.' using errcode = 'P0001';
    end if;

    if not exists (select 1 from public.products p where p.id = p_product_id) then
        raise exception 'Produk tidak ditemukan.' using errcode = 'P0001';
    end if;

    select count(*) into v_recent
      from public.restock_requests r
     where r.client_key = v_key
       and r.created_at > now() - interval '1 hour';

    if v_recent >= 3 then
        raise exception 'Sudah ada beberapa permintaan dari jaringan ini. Coba lagi nanti ya.' using errcode = 'P0001';
    end if;

    insert into public.restock_requests (product_id, contact, client_key)
    values (p_product_id, v_contact, v_key);
end;
$$;

-- 4b. Tolak kalau pengunjung ini sudah terlalu sering salah memasukkan kode (15x dalam 10 menit)
create or replace function public.check_lookup_throttle()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_misses integer;
begin
    select count(*) into v_misses
      from public.invoice_lookup_misses m
     where m.client_key = public.request_client_key()
       and m.created_at > now() - interval '10 minutes';

    if v_misses >= 8 then
        raise exception 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' using errcode = 'P0001';
    end if;
end;
$$;

-- 4c. Cari tagihan berdasarkan kode. Link Shopee ikut dikirim begitu customer mengirim bukti
--     pembayaran (status Menunggu Verifikasi atau Lunas) dan opsinya bukan Ditimbun, supaya
--     customer tidak perlu menunggu admin menandai Lunas untuk checkout packing.
-- Tipe kolom paid_at berubah dari text ke timestamptz, jadi versi lama di-drop dulu.
drop function if exists public.get_customer_invoice(text);

drop function if exists public.get_customer_invoice(text);

create or replace function public.get_customer_invoice(p_code text)
returns table (
    invoice_code     text,
    customer_name    text,
    batch_info       text,
    amount           numeric,
    status           text,
    created_at       timestamptz,
    lunas_at         timestamptz,
    items_desc       text,
    admin_note       text,
    delivery_option  text,
    shopee_link      text,
    proof_url        text,
    proof_path       text,
    proof_note       text,
    tracking_number  text,
    paid_at          timestamptz,
    unique_code      integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_code text := upper(btrim(coalesce(p_code, '')));
begin
    if v_code = '' or length(v_code) > 64 then
        return;
    end if;

    perform public.check_lookup_throttle();

    return query
        select i.invoice_code, i.customer_name, i.batch_info, i.amount, i.status,
               i.created_at, i.lunas_at, i.items_desc, i.admin_note, i.delivery_option,
               case when i.status in ('Menunggu Verifikasi', 'Lunas')
                     and i.delivery_option is distinct from 'ditimbun'
                    then i.shopee_link else '' end,
               i.proof_url, i.proof_path, i.proof_note, i.tracking_number, i.paid_at_server,
               i.unique_code
          from public.invoices i
         where upper(btrim(i.invoice_code)) = v_code
         limit 1;

    if not found then
        insert into public.invoice_lookup_misses (client_key) values (public.request_client_key());
        delete from public.invoice_lookup_misses d where d.created_at < now() - interval '1 day';
    end if;
end;
$$;

-- 4d. Customer memilih opsi barang: CO Shopee / Ditimbun (hanya selama belum Lunas)
create or replace function public.set_customer_delivery_option(p_code text, p_option text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_code text := upper(btrim(coalesce(p_code, '')));
begin
    perform public.check_lookup_throttle();

    if p_option is null or p_option not in ('co_shopee', 'ditimbun') then
        raise exception 'Opsi barang tidak valid.' using errcode = 'P0001';
    end if;

    update public.invoices i
       set delivery_option = p_option
     where upper(btrim(i.invoice_code)) = v_code
       and i.status <> 'Lunas';

    if not found then
        raise exception 'Tagihan tidak ditemukan atau sudah lunas.' using errcode = 'P0001';
    end if;
end;
$$;

-- 4e. Customer mengirim bukti bayar -> status jadi "Menunggu Verifikasi"
--     Bukti baru dikirim sebagai path di bucket privat piciquw-proofs (proofs/<file>.jpg).
--     URL publik lama (bucket piciquw-uploads) masih diterima untuk kompatibilitas.
--     p_paid_at DIABAIKAN: waktu bayar diisi jam database (paid_at_server), bukan jam HP.
-- Versi lama (tanpa sidik jari) dihapus supaya hanya ada satu jalur unggah bukti.
drop function if exists public.submit_customer_payment_proof(text, text, text, text);

create or replace function public.submit_customer_payment_proof(
    p_code        text,
    p_proof_url   text,
    p_proof_note  text,
    p_paid_at     text,
    p_hash        text default null   -- SHA-256 file bukti (opsional, untuk deteksi bukti ganda)
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_code text := upper(btrim(coalesce(p_code, '')));
    v_path text;
    v_url  text;
    v_hash text := lower(btrim(coalesce(p_hash, '')));
    v_uploads integer;
begin
    perform public.check_lookup_throttle();

    -- Sidik jari bukti hanya boleh diisi lewat fungsi ini, bersamaan dengan unggahan
    -- buktinya. Dengan begitu orang yang hanya tahu kode tagihan tidak bisa mengubahnya.
    if v_hash <> '' and v_hash !~ '^[a-f0-9]{64}$' then
        raise exception 'Sidik jari bukti bayar tidak valid.' using errcode = 'P0001';
    end if;

    -- Maks 3 kali unggah bukti per tagihan per 24 jam.
    select count(*) into v_uploads
      from public.proof_uploads u
     where u.invoice_code = v_code
       and u.created_at > now() - interval '24 hours';

    if v_uploads >= 3 then
        raise exception 'Batas unggah bukti untuk tagihan ini sudah tercapai (maks 3x per 24 jam). Hubungi admin lewat LINE.'
            using errcode = 'P0001';
    end if;

    -- Bukti baru dikirim sebagai path di bucket privat (proofs/<file>.jpg).
    -- Bentuk URL publik lama tetap diterima supaya halaman yang masih ter-cache tidak rusak.
    if p_proof_url ~ '^proofs/[A-Za-z0-9._-]{1,140}\.jpg$' then
        v_path := p_proof_url;
    elsif p_proof_url ~ '^https://[^[:space:]/]+/storage/v1/object/public/piciquw-uploads/proofs/[^[:space:]]+$' then
        v_url := left(p_proof_url, 500);
    else
        raise exception 'Alamat bukti pembayaran tidak valid.' using errcode = 'P0001';
    end if;

    update public.invoices i
       set proof_path = v_path,
           proof_url  = v_url,
           proof_note = left(btrim(coalesce(p_proof_note, '')), 300),
           paid_at_server = now(),                 -- jam server, bukan jam HP customer
           proof_hash = case when v_hash <> '' then v_hash else i.proof_hash end,
           status     = 'Menunggu Verifikasi'
     where upper(btrim(i.invoice_code)) = v_code
       and i.status <> 'Lunas';

    if not found then
        raise exception 'Tagihan tidak ditemukan atau sudah lunas.' using errcode = 'P0001';
    end if;

    insert into public.proof_uploads (invoice_code, client_key)
    values (v_code, public.request_client_key());
end;
$$;

-- 4f. Jam server (supaya hitungan denda tidak bergantung pada jam HP customer)
create or replace function public.server_now()
returns timestamptz
language sql
volatile
set search_path = ''
as $$
    select clock_timestamp();
$$;

-- Hanya fungsi untuk website yang boleh dipanggil dari luar; fungsi bantu hanya dipakai di dalam database
revoke all on function public.register_proof_upload(text)                          from public;
revoke all on function public.can_delete_proof(text)                               from public;
revoke all on function public.create_marketplace_order(jsonb, text, text, text, text) from public;
revoke all on function public.request_client_key()                                  from public, anon, authenticated;
revoke all on function public.check_lookup_throttle()                               from public, anon, authenticated;
revoke all on function public.get_customer_invoice(text)                            from public;
revoke all on function public.set_customer_delivery_option(text, text)              from public;
revoke all on function public.submit_customer_payment_proof(text, text, text, text, text) from public;
revoke all on function public.server_now()                                          from public;

grant execute on function public.register_proof_upload(text)                         to anon, authenticated;
grant execute on function public.can_delete_proof(text)                              to anon, authenticated;
grant execute on function public.create_marketplace_order(jsonb, text, text, text, text) to anon, authenticated;
grant execute on function public.get_customer_invoice(text)                            to anon, authenticated;
grant execute on function public.set_customer_delivery_option(text, text)              to anon, authenticated;
grant execute on function public.submit_customer_payment_proof(text, text, text, text, text) to anon, authenticated;
grant execute on function public.server_now()                                          to anon, authenticated;


-- ---------------------------------------------------------------------
-- 5. STORAGE
--    - "piciquw-uploads" (publik): foto produk & gambar QRIS.
--    - "piciquw-proofs" (privat): bukti bayar customer. Tidak punya URL publik
--      permanen; dibuka lewat signed URL sementara (1 jam) dari website.
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('piciquw-uploads', 'piciquw-uploads', true, 5242880,
        array['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
on conflict (id) do update
    set public = true,
        file_size_limit = 5242880,
        allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('piciquw-proofs', 'piciquw-proofs', false, 5242880,
        array['image/jpeg'])
on conflict (id) do update
    set public = false,
        file_size_limit = 5242880,
        allowed_mime_types = array['image/jpeg'];

-- Apakah file ini tercatat sebagai bukti bayar sebuah tagihan?
create or replace function public.is_invoice_proof(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select exists (select 1 from public.invoices i where i.proof_path = p_name);
$$;

revoke all on function public.is_invoice_proof(text) from public;
grant execute on function public.is_invoice_proof(text) to anon, authenticated;

-- ==================== 10. KEBIJAKAN PEMBATALAN, REFUND & PENITIPAN (BISA DIEDIT ADMIN) ====================
-- Teks yang tampil di halaman QnA & Kontak. Admin bisa mengubah pertanyaan/jawaban,
-- menyembunyikan sementara, menambah kebijakan baru, atau menghapusnya dari Dashboard.
create table if not exists public.site_policies (
    id          serial primary key,
    sort_order  integer not null default 0,
    question    text not null,
    answer      text not null,
    is_active   boolean not null default true,
    updated_at  timestamptz not null default now()
);

alter table public.site_policies enable row level security;

drop policy if exists "site_policies_baca_publik" on public.site_policies;
create policy "site_policies_baca_publik" on public.site_policies
    for select to anon, authenticated using (true);

drop policy if exists "site_policies_admin_ubah" on public.site_policies;
create policy "site_policies_admin_ubah" on public.site_policies
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

-- Isi awal dari teks kebijakan yang sudah ada (hanya kalau tabelnya masih kosong).
insert into public.site_policies (sort_order, question, answer)
select v.sort_order, v.question, v.answer
  from (values
        (1, 'Kapan pesanan bisa dibatalkan?',
            'Pesanan marketplace bisa dibatalkan sendiri lewat halaman Pesanan Saya selama statusnya masih Belum Bayar atau Bukti Ditolak. Setelah bukti bayar dikirim dan diverifikasi, pembatalan hanya bisa lewat admin (LINE). Pesanan yang tidak dibayar dalam batas waktu akan dibatalkan otomatis dan stoknya dikembalikan.'),
        (2, 'Bagaimana kalau barang rusak atau tidak sesuai?',
            'Hubungi LINE Admin maksimal 2 x 24 jam setelah paket diterima, sertakan foto/video unboxing dan kode tagihan. Barang wajib dalam kondisi belum dipakai dan kemasan lengkap.'),
        (3, 'Bagaimana proses refund-nya?',
            'Setelah klaim disetujui, refund dikembalikan ke rekening/e-wallet pengirim dalam 3–7 hari kerja. Biaya pengiriman dan kode unik tidak dikembalikan, kecuali kesalahan dari pihak PICIQUW. Semua refund dicatat pada log admin.'),
        (4, 'Apa itu opsi Ditimbun?',
            'Barang yang sudah lunas disimpan admin lebih dulu dan digabung dengan pengiriman berikutnya. Barang ditimbun tidak dikenakan biaya simpan untuk 30 hari pertama; setelah itu admin bisa meminta biaya penitipan. Barang titipan dapat dikirim kapan saja dengan menghubungi LINE.')
       ) as v(sort_order, question, answer)
 where not exists (select 1 from public.site_policies);

-- Customer: hanya boleh MENGUNGGAH file .jpg ke folder proofs/ pada bucket privat.
create policy "piciquw_unggah_bukti_bayar" on storage.objects
    for insert to anon, authenticated
    with check (
        bucket_id = 'piciquw-proofs'
        and (storage.foldername(name))[1] = 'proofs'
        and name ~* '\.jpg$'
        and (select public.register_proof_upload(name))   -- batasi spam upload per IP
    );

-- Membaca bukti: admin, atau pemegang path file yang memang terpasang di sebuah
-- tagihan (dibutuhkan untuk membuat signed URL). Bukan akses publik permanen.
create policy "piciquw_baca_bukti" on storage.objects
    for select to anon, authenticated
    using (
        bucket_id = 'piciquw-proofs'
        and ((select public.is_admin()) or (select public.is_invoice_proof(name)))
    );

-- Customer boleh menghapus file bukti LAMANYA sendiri setelah unggah ulang.
-- File bukti pada tagihan yang sudah Lunas tidak bisa dihapus dari sisi customer.
create policy "piciquw_hapus_bukti_lama" on storage.objects
    for delete to anon, authenticated
    using (
        bucket_id = 'piciquw-proofs'
        and (select public.can_delete_proof(name))
    );

-- Admin: boleh semuanya di bucket ini (termasuk unggah QRIS di folder qris/)
create policy "piciquw_admin_baca" on storage.objects
    for select to authenticated using (bucket_id = 'piciquw-uploads' and (select public.is_admin()));
create policy "piciquw_admin_unggah" on storage.objects
    for insert to authenticated with check (bucket_id = 'piciquw-uploads' and (select public.is_admin()));
create policy "piciquw_admin_ubah" on storage.objects
    for update to authenticated
    using (bucket_id = 'piciquw-uploads' and (select public.is_admin()))
    with check (bucket_id = 'piciquw-uploads' and (select public.is_admin()));
create policy "piciquw_admin_hapus" on storage.objects
    for delete to authenticated using (bucket_id = 'piciquw-uploads' and (select public.is_admin()));


-- ---------------------------------------------------------------------
-- 6. REALTIME (update batch & tagihan langsung muncul tanpa refresh)
--    Catatan: anon tidak punya izin baca invoices, jadi event realtime invoices
--    hanya sampai ke admin. Customer tetap ter-update lewat polling
--    get_customer_invoice() setiap 15 detik di js/app.js.
-- ---------------------------------------------------------------------
do $$
declare
    t text;
begin
    if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
        foreach t in array array['batches', 'country_settings', 'payment_settings', 'invoices', 'products', 'product_variants', 'market_sections', 'market_section_products', 'home_settings', 'vouchers', 'qna_categories', 'qna_items'] loop
            if not exists (
                select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
            ) then
                execute format('alter publication supabase_realtime add table public.%I', t);
            end if;
        end loop;
    end if;
end;
$$;

-- ---------------------------------------------------------------------
-- 7. AUDIT LOG ADMIN (trigger, supaya tidak bisa dipalsukan dari browser)
--    Setiap perubahan pada tabel penting dicatat: siapa (email login), tabel,
--    aksi, id baris, dan ringkasan. Log lama (> 180 hari) dibersihkan otomatis.
-- ---------------------------------------------------------------------
create or replace function public.log_audit_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_actor text := coalesce(auth.jwt() ->> 'email', '');
    v_row   jsonb;
begin
    -- Aksi tanpa login (mis. unggah bukti tamu) tidak dicatat di log admin.
    if v_actor = '' then
        return null;
    end if;

    v_row := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;

    insert into public.audit_log (actor_email, table_name, action, row_id, summary)
    values (
        v_actor,
        tg_table_name,
        lower(tg_op),
        coalesce(v_row ->> 'id', ''),
        left(coalesce(
            v_row ->> 'name', v_row ->> 'invoice_code', v_row ->> 'code',
            v_row ->> 'title', v_row ->> 'question', v_row ->> 'email', ''
        ), 200)
    );

    delete from public.audit_log d where d.created_at < now() - interval '180 days';
    return null;
end;
$$;

do $$
declare
    t text;
begin
    foreach t in array array['products', 'product_variants', 'invoices', 'vouchers', 'batches',
                             'qna_categories', 'qna_items', 'market_sections',
                             'market_section_products', 'admins'] loop
        execute format('drop trigger if exists trg_audit on public.%I', t);
        execute format('create trigger trg_audit after insert or update or delete on public.%I
                        for each row execute function public.log_audit_change()', t);
    end loop;
end;
$$;

-- Jadwalkan pembatalan otomatis pesanan yang tidak dibayar (kalau pg_cron aktif).
do $$
begin
    if exists (select 1 from pg_extension where extname = 'pg_cron') then
        if exists (select 1 from cron.job where jobname = 'piciquw-expire-orders') then
            perform cron.unschedule('piciquw-expire-orders');
        end if;
        perform cron.schedule('piciquw-expire-orders', '17 * * * *', 'select public.expire_unpaid_orders();');
    end if;
end;
$$;

select 'Setup PICIQUW selesai' as hasil;

-- ---------------------------------------------------------------------
-- 7. IZIN FUNGSI BARU (ditulis di akhir karena fungsinya didefinisikan di bagian 4)
-- ---------------------------------------------------------------------
grant execute on function public.check_voucher(text, numeric) to anon, authenticated;
grant execute on function public.request_restock(uuid, text) to anon, authenticated;


-- =====================================================================
-- 8. TESTIMONI, HARGA DISKON, & BUKTI BAYAR GANDA
-- =====================================================================

-- 8a. Harga sebelum diskon (0 = tidak ada diskon). Dipakai untuk harga coret di kartu produk.
alter table public.products add column if not exists original_price numeric not null default 0;

-- 8b. Sidik jari (SHA-256) file bukti bayar. Kalau gambar yang sama dipakai di dua
--     tagihan berbeda, admin melihat tanda "bukti duplikat".
alter table public.invoices add column if not exists proof_hash text not null default '';
create index if not exists invoices_proof_hash_idx on public.invoices (proof_hash)
    where proof_hash <> '';

-- 8c. Testimoni / ulasan produk. Satu baris bisa berasal dari customer (terikat ke
--     kode tagihan) atau diisi manual oleh admin untuk testimoni lama yang belum masuk.
create table if not exists public.reviews (
    id            uuid primary key default gen_random_uuid(),
    product_id    uuid references public.products (id) on delete set null,
    -- Disimpan sebagai id (bukan kode tagihan): baris ulasan bisa dibaca publik, sedangkan
    -- kode tagihan adalah "kunci" untuk membuka detail & bukti bayar customer.
    invoice_id    uuid references public.invoices (id) on delete cascade,   -- NULL untuk testimoni manual admin
    user_id       uuid references auth.users (id) on delete set null,
    reviewer_name text not null default '',
    rating        smallint not null default 5 check (rating between 1 and 5),
    comment       text not null default '',
    photo_url     text,
    is_published  boolean not null default true,
    source        text not null default 'customer' check (source in ('customer', 'admin')),
    created_at    timestamptz not null default now()
);

-- Satu tagihan hanya boleh diulas sekali (testimoni manual tanpa tagihan tidak dibatasi).
create unique index if not exists reviews_invoice_unique_idx
    on public.reviews (invoice_id) where invoice_id is not null;
create index if not exists reviews_created_idx on public.reviews (created_at desc);
create index if not exists reviews_product_idx on public.reviews (product_id);

alter table public.reviews enable row level security;

drop policy if exists "reviews_baca_publik" on public.reviews;
create policy "reviews_baca_publik" on public.reviews
    for select to anon, authenticated
    using (is_published or (select public.is_admin()));

drop policy if exists "reviews_admin_semua" on public.reviews;
create policy "reviews_admin_semua" on public.reviews
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

grant select on public.reviews to anon, authenticated;
grant insert, update, delete on public.reviews to authenticated;   -- dibatasi policy admin

-- 8c-2. Bucket foto testimoni (publik, hanya gambar JPG hasil kompresi website).
--       Terpisah dari bucket bukti bayar supaya foto ulasan boleh tampil di beranda.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('piciquw-reviews', 'piciquw-reviews', true, 5242880, array['image/jpeg'])
on conflict (id) do update
    set public = true,
        file_size_limit = 5242880,
        allowed_mime_types = array['image/jpeg'];

-- 8c-3. Batas unggah foto ulasan: maksimal 10 foto per akun per 24 jam, supaya
--        kuota storage tidak bisa diisi dari satu akun. Admin tidak dibatasi.
create table if not exists public.review_uploads (
    id          bigserial primary key,
    user_id     uuid not null references auth.users (id) on delete cascade,
    object_name text not null default '',
    created_at  timestamptz not null default now()
);
alter table public.review_uploads enable row level security;
revoke all on public.review_uploads from anon, authenticated;

create or replace function public.register_review_upload(p_name text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_uid   uuid := auth.uid();
    v_count integer;
begin
    if v_uid is null then
        raise exception 'Masuk dulu ke akun untuk mengunggah foto ulasan.' using errcode = 'P0001';
    end if;

    if not public.is_admin() then
        select count(*) into v_count
          from public.review_uploads u
         where u.user_id = v_uid
           and u.created_at > now() - interval '1 day';

        if v_count >= 10 then
            raise exception 'Batas 10 foto ulasan per hari sudah tercapai. Coba lagi besok ya.'
                using errcode = 'P0001';
        end if;
    end if;

    insert into public.review_uploads (user_id, object_name)
    values (v_uid, left(coalesce(p_name, ''), 200));

    -- Bersihkan catatan lama supaya tabel tetap kecil.
    delete from public.review_uploads d where d.created_at < now() - interval '30 days';
    return true;
end;
$$;

revoke all on function public.register_review_upload(text) from public, anon;
grant execute on function public.register_review_upload(text) to authenticated;

drop policy if exists "piciquw_ulasan_unggah" on storage.objects;
create policy "piciquw_ulasan_unggah" on storage.objects
    for insert to authenticated
    with check (
        bucket_id = 'piciquw-reviews'
        and (storage.foldername(name))[1] = 'reviews'
        and name ~* '\.jpg$'
        and (select public.register_review_upload(name))
    );

drop policy if exists "piciquw_ulasan_baca" on storage.objects;
create policy "piciquw_ulasan_baca" on storage.objects
    for select to anon, authenticated
    using (bucket_id = 'piciquw-reviews');

drop policy if exists "piciquw_ulasan_hapus" on storage.objects;
create policy "piciquw_ulasan_hapus" on storage.objects
    for delete to authenticated
    using (bucket_id = 'piciquw-reviews' and ((select public.is_admin()) or owner = auth.uid()));

-- 8d. Customer mengirim ulasan untuk pesanannya sendiri (harus sudah Lunas).
create or replace function public.submit_review(
    p_code      text,
    p_rating    integer,
    p_comment   text,
    p_photo_url text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_uid   uuid := auth.uid();
    v_code  text := upper(btrim(coalesce(p_code, '')));
    v_inv   public.invoices;
    v_name  text;
    v_pid   uuid;
    v_photo text := btrim(coalesce(p_photo_url, ''));
begin
    -- Foto hanya diterima kalau benar-benar file di bucket testimoni.
    if v_photo <> '' and v_photo !~ '^https://[^[:space:]]+/storage/v1/object/public/piciquw-reviews/reviews/[A-Za-z0-9._-]{1,140}\.jpg$' then
        v_photo := '';
    end if;

    if v_uid is null then
        raise exception 'Masuk ke akun customer dulu untuk mengirim ulasan.' using errcode = 'P0001';
    end if;

    select * into v_inv
      from public.invoices i
     where upper(btrim(i.invoice_code)) = v_code
     limit 1;

    if not found then
        raise exception 'Pesanan tidak ditemukan.' using errcode = 'P0001';
    end if;

    if v_inv.user_id is distinct from v_uid then
        raise exception 'Pesanan ini bukan milik akunmu.' using errcode = 'P0001';
    end if;

    if v_inv.status <> 'Lunas' then
        raise exception 'Ulasan bisa dikirim setelah pembayaran dikonfirmasi Lunas.' using errcode = 'P0001';
    end if;

    if exists (select 1 from public.reviews r where r.invoice_id = v_inv.id) then
        raise exception 'Ulasan untuk pesanan ini sudah dikirim. Terima kasih!' using errcode = 'P0001';
    end if;

    select coalesce(nullif(btrim(p.full_name), ''), v_inv.customer_name)
      into v_name
      from public.profiles p
     where p.user_id = v_uid;
    v_name := coalesce(v_name, v_inv.customer_name, 'Pembeli PICIQUW');

    select oi.product_id into v_pid
      from public.order_items oi
     where oi.invoice_code = v_code
       and oi.product_id is not null
     limit 1;

    insert into public.reviews (product_id, invoice_id, user_id, reviewer_name, rating, comment, photo_url, is_published, source)
    values (v_pid, v_inv.id, v_uid, left(v_name, 60),
            greatest(1, least(5, coalesce(p_rating, 5))),
            left(btrim(coalesce(p_comment, '')), 600),
            nullif(v_photo, ''),
            true, 'customer');
end;
$$;

revoke all on function public.submit_review(text, integer, text, text) from public, anon;
grant execute on function public.submit_review(text, integer, text, text) to authenticated;

-- 8e. Simpan sidik jari bukti bayar (dihitung di browser) supaya bukti ganda bisa dideteksi.
create or replace function public.set_invoice_proof_hash(p_code text, p_hash text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_code text := upper(btrim(coalesce(p_code, '')));
    v_hash text := lower(btrim(coalesce(p_hash, '')));
begin
    if v_hash <> '' and v_hash !~ '^[a-f0-9]{64}$' then
        raise exception 'Sidik jari bukti bayar tidak valid.' using errcode = 'P0001';
    end if;

    perform public.check_lookup_throttle();

    update public.invoices i
       set proof_hash = v_hash
     where upper(btrim(i.invoice_code)) = v_code
       and i.status <> 'Lunas';
end;
$$;

-- Sidik jari bukti sekarang diisi lewat submit_customer_payment_proof(p_hash),
-- jadi fungsi lama ini ditutup untuk semua pengunjung (tidak dipakai lagi).
revoke all on function public.set_invoice_proof_hash(text, text) from public, anon, authenticated;

-- 8f. Statistik voucher: berapa kali benar-benar dipakai (tagihan Lunas) dan total potongannya.
create or replace function public.voucher_stats()
returns table (code text, paid_uses bigint, total_discount numeric)
language plpgsql
security definer
set search_path = ''
as $$
begin
    if not public.is_admin() then
        raise exception 'Hanya admin yang boleh melihat statistik voucher.' using errcode = 'P0001';
    end if;

    return query
        select i.voucher_code as code,
               count(*)::bigint as paid_uses,
               coalesce(sum(i.discount_amount), 0) as total_discount
          from public.invoices i
         where i.status = 'Lunas'
           and coalesce(i.voucher_code, '') <> ''
         group by i.voucher_code;
end;
$$;

revoke all on function public.voucher_stats() from public, anon;
grant execute on function public.voucher_stats() to authenticated;

-- 8g. Testimoni ikut realtime, supaya ulasan baru langsung muncul di beranda.
do $$
begin
    if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
       and not exists (
           select 1 from pg_publication_tables
            where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'reviews'
       ) then
        alter publication supabase_realtime add table public.reviews;
    end if;
end;
$$;

-- Skrip lokal tetap butuh hak baca untuk tabel baru.
grant select on public.reviews to service_role;


-- =====================================================================
-- 9. FITUR CUSTOMER TAMBAHAN
--    - Kontak + foto bukti pengemasan pada tagihan
--    - Langganan kabar status via Telegram (diisi scripts/telegram-bot.js)
--    - Wishlist / simpan produk
--    - Banner pengumuman yang diatur admin
--    - Pencarian tagihan lama tanpa akun (nama + kontak harus cocok)
-- =====================================================================

alter table public.invoices add column if not exists customer_contact  text not null default '';
alter table public.invoices add column if not exists packing_photo_url text;
create index if not exists invoices_contact_idx on public.invoices (lower(customer_contact));

-- 9b. Langganan kabar via Telegram. Baris ditulis oleh skrip bot (service role),
--     bukan dari browser, supaya chat_id tidak bisa dipalsukan.
create table if not exists public.telegram_links (
    chat_id      text primary key,
    user_id      uuid references auth.users (id) on delete set null,
    username     text not null default '',
    scope        text not null default 'all',     -- 'all' = semua pesanan akun, atau kode tagihan tertentu
    is_active    boolean not null default true,
    created_at   timestamptz not null default now(),
    last_seen_at timestamptz not null default now()
);
create index if not exists telegram_links_user_idx on public.telegram_links (user_id);

alter table public.telegram_links enable row level security;
drop policy if exists "telegram_links_admin_baca" on public.telegram_links;
create policy "telegram_links_admin_baca" on public.telegram_links
    for select to authenticated using ((select public.is_admin()));
grant select on public.telegram_links to authenticated, service_role;

-- 9c. Wishlist customer (simpan produk)
create table if not exists public.wishlists (
    user_id    uuid not null references auth.users (id) on delete cascade,
    product_id uuid not null references public.products (id) on delete cascade,
    created_at timestamptz not null default now(),
    primary key (user_id, product_id)
);
create index if not exists wishlists_user_idx on public.wishlists (user_id, created_at desc);

alter table public.wishlists enable row level security;
drop policy if exists "wishlists_baca_sendiri" on public.wishlists;
create policy "wishlists_baca_sendiri" on public.wishlists
    for select to authenticated
    using (user_id = auth.uid() or (select public.is_admin()));
drop policy if exists "wishlists_tambah_sendiri" on public.wishlists;
create policy "wishlists_tambah_sendiri" on public.wishlists
    for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "wishlists_hapus_sendiri" on public.wishlists;
create policy "wishlists_hapus_sendiri" on public.wishlists
    for delete to authenticated
    using (user_id = auth.uid() or (select public.is_admin()));

grant select, insert, delete on public.wishlists to authenticated;
grant select on public.wishlists to service_role;

-- 9d. Banner pengumuman (satu baris, diatur admin).
create table if not exists public.site_announcement (
    id         integer primary key default 1 check (id = 1),
    message    text not null default '',
    link_url   text not null default '',
    link_label text not null default '',
    image_url  text not null default '',        -- gambar banner (boleh kosong = banner teks saja)
    is_active  boolean not null default false,
    updated_at timestamptz not null default now()
);
insert into public.site_announcement (id) values (1) on conflict (id) do nothing;

-- Contoh banner bergambar (nonaktif) supaya admin bisa lihat dulu sebelum dipakai.
update public.site_announcement s
   set image_url  = 'assets/banner-contoh.jpg',
       message    = 'Belanja ready stock PICIQUW — barang batch KR, CH, JP & THAI siap dikirim!',
       link_url   = '',
       link_label = '',
       is_active  = false
 where s.id = 1 and s.message = '' and s.image_url = '';

alter table public.site_announcement enable row level security;
drop policy if exists "site_announcement_baca_publik" on public.site_announcement;
create policy "site_announcement_baca_publik" on public.site_announcement
    for select to anon, authenticated
    using (is_active or (select public.is_admin()));
drop policy if exists "site_announcement_admin_ubah" on public.site_announcement;
create policy "site_announcement_admin_ubah" on public.site_announcement
    for all to authenticated
    using ((select public.is_admin())) with check ((select public.is_admin()));

grant select on public.site_announcement to anon, authenticated;
grant insert, update on public.site_announcement to authenticated;   -- dibatasi policy admin
grant select on public.site_announcement to service_role;

-- 9e. Cari tagihan lama tanpa akun: nama DAN kontak harus cocok persis.
--     Dibatasi 8 percobaan salah per 10 menit per IP (lewat check_lookup_throttle).
create or replace function public.find_guest_invoices(p_contact text, p_name text)
returns table (
    invoice_code text,
    status       text,
    amount       numeric,
    created_at   timestamptz,
    batch_info   text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_name    text := lower(btrim(coalesce(p_name, '')));
    v_contact text := lower(btrim(coalesce(p_contact, '')));
    v_found   integer := 0;
begin
    if v_name = '' or v_contact = '' then
        raise exception 'Nama dan kontak (LINE/WhatsApp) wajib diisi.' using errcode = 'P0001';
    end if;

    perform public.check_lookup_throttle();

    return query
        select i.invoice_code, i.status, i.amount, i.created_at, i.batch_info
          from public.invoices i
         where lower(btrim(i.customer_name)) = v_name
           and lower(btrim(i.customer_contact)) = v_contact
         order by i.created_at desc
         limit 10;

    get diagnostics v_found = row_count;

    if v_found = 0 then
        insert into public.invoice_lookup_misses (client_key) values (public.request_client_key());
        delete from public.invoice_lookup_misses d where d.created_at < now() - interval '1 day';
    end if;
end;
$$;

revoke all on function public.find_guest_invoices(text, text) from public;
grant execute on function public.find_guest_invoices(text, text) to anon, authenticated;

-- 9f. Simpan kontak pemesan pada pesanan marketplace (dipakai pencarian tagihan lama).
--     create_marketplace_order() didefinisikan di bagian 4, jadi ditimpa dengan versi
--     yang juga mengisi kolom customer_contact.
create or replace function public.set_invoice_customer_contact()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    -- Marketplace: kontak sudah ditulis langsung oleh create_marketplace_order().
    new.customer_contact := left(btrim(coalesce(new.customer_contact, '')), 80);
    return new;
end;
$$;

drop trigger if exists trg_invoice_customer_contact on public.invoices;
create trigger trg_invoice_customer_contact
    before insert or update of customer_contact on public.invoices
    for each row execute function public.set_invoice_customer_contact();

-- 9g. Banner & wishlist ikut realtime.
do $$
declare
    t text;
begin
    if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
        foreach t in array array['site_announcement', 'wishlists'] loop
            if not exists (
                select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
            ) then
                execute format('alter publication supabase_realtime add table public.%I', t);
            end if;
        end loop;
    end if;
end;
$$;
grant execute on function public.create_marketplace_order(jsonb, text, text, text, text) to anon;

-- ==================== 20. NEGARA ASAL PRODUK, NOTIFIKASI RESTOCK & PUSH ====================
-- Blok ini aman dijalankan berulang (idempotent), termasuk di database yang sudah lama dipakai.

-- Negara asal produk: dipakai filter "Negara asal" di katalog marketplace.
alter table public.products add column if not exists origin_country text not null default '';
create index if not exists products_origin_country_idx on public.products (origin_country);

-- Kapan customer sudah dikabari bahwa stok kembali tersedia.
alter table public.restock_requests add column if not exists notified_at timestamptz;
create index if not exists restock_requests_pending_idx
    on public.restock_requests (product_id) where notified_at is null;

-- Langganan web push (PWA). Disimpan per perangkat, dikirim lewat scripts/send-push.js.
create table if not exists public.push_subscriptions (
    id           uuid primary key default gen_random_uuid(),
    endpoint     text not null unique,
    p256dh       text not null,
    auth         text not null,
    role         text not null default 'customer' check (role in ('customer', 'admin')),
    label        text not null default '',
    user_id      uuid,
    created_at   timestamptz not null default now(),
    last_seen_at timestamptz not null default now()
);

alter table public.push_subscriptions enable row level security;

-- Pengunjung boleh MENDAFTAR perangkat, tapi tidak boleh membaca daftar langganan
-- (endpoint push bersifat rahasia). Hanya admin yang bisa membaca & menghapus.
revoke all on public.push_subscriptions from anon, authenticated;
grant insert on public.push_subscriptions to anon, authenticated;
grant select, delete on public.push_subscriptions to authenticated;

drop policy if exists "push_subscriptions_daftar" on public.push_subscriptions;
create policy "push_subscriptions_daftar" on public.push_subscriptions
    for insert to anon, authenticated with check (true);

drop policy if exists "push_subscriptions_admin_baca" on public.push_subscriptions;
create policy "push_subscriptions_admin_baca" on public.push_subscriptions
    for select to authenticated using ((select public.is_admin()));

drop policy if exists "push_subscriptions_admin_hapus" on public.push_subscriptions;
create policy "push_subscriptions_admin_hapus" on public.push_subscriptions
    for delete to authenticated using ((select public.is_admin()));
