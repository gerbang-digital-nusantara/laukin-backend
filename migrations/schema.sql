CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'penjual')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS penjual_profile (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline')),
  current_lat DOUBLE PRECISION,
  current_lng DOUBLE PRECISION,
  last_seen TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS stok (
  id SERIAL PRIMARY KEY,
  penjual_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tanggal DATE NOT NULL DEFAULT CURRENT_DATE,
  nama_barang TEXT NOT NULL,
  stok_awal INTEGER NOT NULL DEFAULT 0,
  stok_terjual INTEGER NOT NULL DEFAULT 0,
  stok_akhir INTEGER NOT NULL DEFAULT 0,
  harga NUMERIC(12, 2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE stok ADD COLUMN IF NOT EXISTS harga NUMERIC(12, 2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS transaksi_kasir (
  id SERIAL PRIMARY KEY,
  penjual_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stok_id INTEGER NOT NULL REFERENCES stok(id) ON DELETE CASCADE,
  jumlah INTEGER NOT NULL,
  harga NUMERIC(12, 2) NOT NULL,
  waktu TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stock_opname (
  id SERIAL PRIMARY KEY,
  stok_id INTEGER NOT NULL REFERENCES stok(id) ON DELETE CASCADE,
  stok_fisik INTEGER NOT NULL,
  selisih INTEGER NOT NULL,
  catatan TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rute (
  id SERIAL PRIMARY KEY,
  nama TEXT NOT NULL,
  dibuat_oleh_admin_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  waypoints JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rute_assignment (
  id SERIAL PRIMARY KEY,
  rute_id INTEGER NOT NULL REFERENCES rute(id) ON DELETE CASCADE,
  penjual_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tanggal DATE NOT NULL DEFAULT CURRENT_DATE
);

-- Tipe rute: "berjualan" (jejak keliling, banyak titik) atau "pengiriman"
-- (titik tujuan antar, dibuka sebagai navigasi Google Maps oleh kang lauk).
ALTER TABLE rute ADD COLUMN IF NOT EXISTS tipe TEXT NOT NULL DEFAULT 'berjualan';

-- "Pin cepat/dadakan": rute pengiriman 1 titik yang dikirim admin langsung dari
-- peta. Ditandai quick=true agar tidak memenuhi daftar "Rute Tersimpan".
ALTER TABLE rute ADD COLUMN IF NOT EXISTS quick BOOLEAN NOT NULL DEFAULT false;

-- Penugasan bisa ditandai prioritas (tampil di atas + notif kuat) & diberi
-- catatan (mis. "Antar ke Bu Ani, bayar di tempat").
ALTER TABLE rute_assignment ADD COLUMN IF NOT EXISTS prioritas BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE rute_assignment ADD COLUMN IF NOT EXISTS catatan TEXT;

-- Apakah kang lauk ini tampil ke pembeli (user-app). Default true (tampil).
-- Admin bisa mematikan agar akun trial / khusus pengiriman tidak terbaca pembeli
-- sebagai kang lauk yang berjualan.
ALTER TABLE penjual_profile ADD COLUMN IF NOT EXISTS publik BOOLEAN NOT NULL DEFAULT true;

-- Info/status singkat yang diset kang lauk (mis. "Sedang Jum'atan Dulu"),
-- ditampilkan ke admin & pembeli sebagai label. Diisi kang lauk saat berjualan.
ALTER TABLE penjual_profile ADD COLUMN IF NOT EXISTS info TEXT;

-- Pesanan booking dari pembeli (user-app). Stok TIDAK dipotong saat booking
-- dibuat — hanya saat kang lauk menekan "Pesanan sudah disiapkan" (setelah
-- memverifikasi pembayaran di alat QRIS). items = snapshot [{stok_id, nama_barang,
-- jumlah, harga}] agar riwayat tetap benar walau stok berubah kemudian.
CREATE TABLE IF NOT EXISTS booking (
  id SERIAL PRIMARY KEY,
  penjual_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  items JSONB NOT NULL,
  total NUMERIC(12, 2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'menunggu' CHECK (status IN ('menunggu', 'disiapkan', 'batal')),
  catatan_pembeli TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  prepared_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_booking_penjual_time ON booking (penjual_id, created_at);

-- Data pembeli pada booking (nama & telepon wajib diisi saat pesan).
ALTER TABLE booking ADD COLUMN IF NOT EXISTS nama_pembeli TEXT;
ALTER TABLE booking ADD COLUMN IF NOT EXISTS telepon_pembeli TEXT;

-- Riwayat/log transfer antar kang lauk (stok, omzet/penjualan, atur cepat) —
-- agar admin punya jejak jelas siapa memindah apa ke siapa & kapan.
CREATE TABLE IF NOT EXISTS transfer_log (
  id SERIAL PRIMARY KEY,
  tipe TEXT NOT NULL,                    -- 'stok' | 'omzet' | 'adjust'
  dari_penjual_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ke_penjual_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  keterangan TEXT,
  jumlah INTEGER,
  nilai NUMERIC(12, 2),
  admin_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_transfer_log_time ON transfer_log (created_at);
-- Referensi untuk membalikkan (undo) transfer: ref_id = transaksi_id (omzet) atau
-- stok_id (adjust); ref_tanggal = tanggal stok (untuk membalikkan pindah stok).
ALTER TABLE transfer_log ADD COLUMN IF NOT EXISTS ref_id INTEGER;
ALTER TABLE transfer_log ADD COLUMN IF NOT EXISTS ref_tanggal DATE;
ALTER TABLE transfer_log ADD COLUMN IF NOT EXISTS dibatalkan BOOLEAN NOT NULL DEFAULT false;
-- Tanggal TUJUAN untuk pindah stok lintas tanggal (ref_tanggal = tanggal asal).
-- Log lama bernilai NULL → undo memakai ref_tanggal (perilaku satu-tanggal lama).
ALTER TABLE transfer_log ADD COLUMN IF NOT EXISTS ref_tanggal_ke DATE;

-- Token perangkat (FCM) per user untuk push notification yang tetap masuk walau
-- aplikasi ditutup. Satu user bisa punya beberapa perangkat.
CREATE TABLE IF NOT EXISTS device_tokens (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_device_tokens_user ON device_tokens (user_id);

-- Template kirim stok: kumpulan barang (nama + harga) yang sering dikirim admin,
-- agar tidak perlu mengetik ulang tiap hari — cukup pilih template lalu isi
-- jumlahnya. items = [{nama_barang, harga}]. Global (bisa dipakai untuk penjual
-- mana pun).
CREATE TABLE IF NOT EXISTS stok_template (
  id SERIAL PRIMARY KEY,
  nama TEXT NOT NULL,
  items JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lokasi_history (
  id SERIAL PRIMARY KEY,
  penjual_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  "timestamp" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_lokasi_history_penjual_time ON lokasi_history (penjual_id, "timestamp");
CREATE INDEX IF NOT EXISTS idx_stok_penjual_tanggal ON stok (penjual_id, tanggal);
CREATE INDEX IF NOT EXISTS idx_transaksi_penjual_waktu ON transaksi_kasir (penjual_id, waktu);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO settings (key, value) VALUES ('radius_dekat_km', '3')
ON CONFLICT (key) DO NOTHING;

INSERT INTO settings (key, value) VALUES ('stok_menipis_threshold', '5')
ON CONFLICT (key) DO NOTHING;

-- Lokasi transaksi kasir: distempel dari posisi terakhir kang lauk
-- (current_lat/current_lng) saat transaksi dibuat, supaya admin bisa melihat DI
-- TITIK MANA saja penjualan terjadi sepanjang rute (rute yang "ada pembelian").
-- NULL untuk transaksi lama atau saat lokasi kang lauk belum diketahui.
ALTER TABLE transaksi_kasir ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE transaksi_kasir ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;

-- Kunci unik per tekanan tombol "Bayar" (dibuat aplikasi, sama untuk semua baris
-- satu keranjang). Bila jawaban server putus di jalan dan kang lauk menekan Bayar
-- lagi, kunci yang sama dikenali sehingga penjualan tidak tercatat dua kali.
-- Penjualan dari booking memakai 'booking:<id>'. NULL untuk transaksi lama dan
-- aplikasi versi lama.
ALTER TABLE transaksi_kasir ADD COLUMN IF NOT EXISTS kunci TEXT;

-- "Mangkal": berapa lama kang lauk DIAM di satu titik (mis. mangkal di depan
-- sekolah 25 menit). Dihitung otomatis dari aliran lokasi: saat kang lauk
-- bertahan dalam radius kecil (<= 40 m) selama >= 3 menit, satu baris dibuat lalu
-- terus diperbarui (selesai + durasi) sampai ia bergerak menjauh. Ditampilkan di
-- halaman Rute & Kilometer admin bersama jejak rute & titik penjualan.
CREATE TABLE IF NOT EXISTS mangkal (
  id SERIAL PRIMARY KEY,
  penjual_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  mulai TIMESTAMPTZ NOT NULL DEFAULT now(),
  selesai TIMESTAMPTZ,
  durasi_detik INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_mangkal_penjual_mulai ON mangkal (penjual_id, mulai);

-- ============================================================================
-- KARTU LOYALTI (stempel). Aturannya (syarat belanja, batas, masa berlaku, daftar
-- tempat, dst) disimpan sebagai JSON di settings key 'loyalti' dan diatur admin.
-- ============================================================================

-- Pembeli yang punya kartu. `kode` = bagian rahasia pada link kartunya, sengaja
-- bukan nomor HP supaya kartu tidak bisa dibuka orang yang sekadar tahu nomornya.
CREATE TABLE IF NOT EXISTS loyalti_member (
  id SERIAL PRIMARY KEY,
  kode TEXT UNIQUE NOT NULL,
  nama TEXT NOT NULL,
  telepon TEXT UNIQUE NOT NULL,          -- sudah dirapikan: 628xxxx
  catatan TEXT,
  aktif BOOLEAN NOT NULL DEFAULT true,
  didaftarkan_oleh INTEGER REFERENCES users(id) ON DELETE SET NULL, -- NULL = daftar sendiri
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS loyalti_hadiah (
  id SERIAL PRIMARY KEY,
  nama TEXT NOT NULL,
  stempel INTEGER NOT NULL CHECK (stempel > 0),
  nilai NUMERIC(12, 2) NOT NULL DEFAULT 0, -- biaya hadiah bagi Lauk.in, untuk laporan
  aktif BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Buku besar stempel. Saldo kartu = SUM(stempel) baris yang tidak dibatalkan;
-- tidak ada angka saldo tersimpan terpisah, jadi tidak mungkin berbeda dari riwayat.
CREATE TABLE IF NOT EXISTS loyalti_mutasi (
  id SERIAL PRIMARY KEY,
  member_id INTEGER NOT NULL REFERENCES loyalti_member(id) ON DELETE CASCADE,
  tipe TEXT NOT NULL CHECK (tipe IN ('beli', 'tukar', 'bonus', 'koreksi', 'hangus')),
  stempel INTEGER NOT NULL,              -- tukar & hangus bernilai minus
  nominal NUMERIC(12, 2) NOT NULL DEFAULT 0, -- nilai belanja (tipe 'beli')
  biaya NUMERIC(12, 2) NOT NULL DEFAULT 0,   -- biaya hadiah (tipe 'tukar')
  tempat TEXT,
  keterangan TEXT,                       -- barang yang dibeli / nama hadiah / alasan
  kunci TEXT,                            -- = transaksi_kasir.kunci bila dari Kasir
  aturan JSONB,                          -- aturan saat stempel diberikan
  hadiah_id INTEGER REFERENCES loyalti_hadiah(id) ON DELETE SET NULL,
  penjual_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  oleh_id INTEGER REFERENCES users(id) ON DELETE SET NULL, -- NULL = pembeli sendiri
  dibatalkan BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_loyalti_mutasi_member ON loyalti_mutasi (member_id, created_at);
CREATE INDEX IF NOT EXISTS idx_loyalti_mutasi_waktu ON loyalti_mutasi (created_at);
-- Satu transaksi hanya bisa menghasilkan stempel satu kali, untuk satu kartu.
CREATE UNIQUE INDEX IF NOT EXISTS uq_loyalti_mutasi_kunci ON loyalti_mutasi (kunci)
  WHERE kunci IS NOT NULL AND NOT dibatalkan;
CREATE INDEX IF NOT EXISTS idx_transaksi_kunci ON transaksi_kasir (kunci) WHERE kunci IS NOT NULL;

-- Hadiah berupa barang. sumber: 'bebas' = tidak memotong stok apa pun, 'jualan' =
-- memotong stok jualan kang lauk hari itu, 'khusus' = memotong loyalti_stok.
ALTER TABLE loyalti_hadiah ADD COLUMN IF NOT EXISTS sumber TEXT NOT NULL DEFAULT 'bebas'
  CHECK (sumber IN ('bebas', 'jualan', 'khusus'));
ALTER TABLE loyalti_hadiah ADD COLUMN IF NOT EXISTS barang TEXT; -- dicocokkan dengan stok.nama_barang
ALTER TABLE loyalti_hadiah ADD COLUMN IF NOT EXISTS jumlah INTEGER NOT NULL DEFAULT 1 CHECK (jumlah > 0);
-- Yang diterima pembeli, untuk kartu member; nama hadiah bisa hanya nama acara.
ALTER TABLE loyalti_hadiah ADD COLUMN IF NOT EXISTS dapat TEXT;

-- Barang yang keluar sebagai hadiah, terpisah dari yang terjual:
-- stok_akhir = stok_awal - stok_terjual - stok_hadiah.
ALTER TABLE stok ADD COLUMN IF NOT EXISTS stok_hadiah INTEGER NOT NULL DEFAULT 0;

-- Stok khusus hadiah yang dibawa tiap kang lauk. Tidak dijual di Kasir, tidak tampil
-- di menu pembeli, dan tidak direset harian.
CREATE TABLE IF NOT EXISTS loyalti_stok (
  id SERIAL PRIMARY KEY,
  penjual_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  barang TEXT NOT NULL,
  sisa INTEGER NOT NULL DEFAULT 0 CHECK (sisa >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_loyalti_stok ON loyalti_stok (penjual_id, lower(barang));

-- Stok mana yang dipotong sebuah penukaran, supaya pembatalan mengembalikannya.
ALTER TABLE loyalti_mutasi ADD COLUMN IF NOT EXISTS stok_id INTEGER REFERENCES stok(id) ON DELETE SET NULL;
ALTER TABLE loyalti_mutasi ADD COLUMN IF NOT EXISTS stok_khusus_id INTEGER REFERENCES loyalti_stok(id) ON DELETE SET NULL;
ALTER TABLE loyalti_mutasi ADD COLUMN IF NOT EXISTS jumlah_barang INTEGER NOT NULL DEFAULT 0;
-- Gambar hadiah untuk kartu member. Tabel sendiri supaya daftar hadiah tetap ringan;
-- versi = sidik jari isinya, dipakai di alamat gambar agar bisa disimpan lama di HP.
CREATE TABLE IF NOT EXISTS loyalti_gambar (
  hadiah_id INTEGER PRIMARY KEY REFERENCES loyalti_hadiah(id) ON DELETE CASCADE,
  jenis TEXT NOT NULL,
  isi BYTEA NOT NULL,
  versi TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_loyalti_mutasi_stok ON loyalti_mutasi (stok_id) WHERE stok_id IS NOT NULL;

-- ============================================================================
-- STOK OPNAME sebagai TABEL (spreadsheet). SO jadi satu baris "terkini" per
-- barang (per stok_id): admin mengisi penambahan/pengurangan fisik yang belum
-- tercatat sistem, stok akhir fisik, dan "Diambil dari" (sumber: Hub / kang lauk
-- / lokasi). Kolom sistem (awal, terjual, harga) tetap dari Kasir. Selisih =
-- fisik - (sisa sistem + penambahan - pengurangan).
-- ============================================================================
ALTER TABLE stock_opname ADD COLUMN IF NOT EXISTS penambahan INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stock_opname ADD COLUMN IF NOT EXISTS pengurangan INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stock_opname ADD COLUMN IF NOT EXISTS sumber TEXT;
-- Jadikan SO satu baris terkini per stok: buang baris lama duplikat (simpan id
-- terbesar = terbaru) lalu pasang indeks unik agar penyimpanan tabel bersifat upsert.
DELETE FROM stock_opname so USING stock_opname so2 WHERE so.stok_id = so2.stok_id AND so.id < so2.id;
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_opname_stok ON stock_opname (stok_id);

-- ============================================================================
-- TABEL STOK FLEKSIBEL. stok_awal tetap berarti TOTAL barang yang diterima, supaya
-- stok_akhir = stok_awal - stok_terjual - stok_hadiah tetap berlaku di mana-mana.
-- Rinciannya: stok awal di tabel = stok_awal - tambah + kurang.
-- ============================================================================
ALTER TABLE stok ADD COLUMN IF NOT EXISTS kategori TEXT;
ALTER TABLE stok ADD COLUMN IF NOT EXISTS satuan TEXT NOT NULL DEFAULT 'Pcs';
ALTER TABLE stok ADD COLUMN IF NOT EXISTS sumber TEXT; -- diambil dari: Hub / kang lauk / site
ALTER TABLE stok ADD COLUMN IF NOT EXISTS tambah INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stok ADD COLUMN IF NOT EXISTS kurang INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stok ADD COLUMN IF NOT EXISTS catatan TEXT;

-- Kang lauk jaga di site mana pada tanggal tertentu. Diisi admin; dicap ke setiap
-- transaksi saat dibuat, jadi pindah site di tengah hari tidak mengubah yang lama.
CREATE TABLE IF NOT EXISTS penjual_site (
  penjual_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tanggal DATE NOT NULL,
  site TEXT NOT NULL,
  PRIMARY KEY (penjual_id, tanggal)
);
ALTER TABLE transaksi_kasir ADD COLUMN IF NOT EXISTS site TEXT;

-- Diskon, produk gratis, dan catatan untuk satu keranjang Kasir. Hanya dibuat bila
-- ada isinya. gratis = [{nama, jumlah, stok_id}]; stok_id null = tidak memotong stok.
CREATE TABLE IF NOT EXISTS kasir_nota (
  id SERIAL PRIMARY KEY,
  penjual_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  diskon_persen INTEGER NOT NULL DEFAULT 0,
  potongan_harga NUMERIC(12, 2) NOT NULL DEFAULT 0,
  gratis JSONB NOT NULL DEFAULT '[]',
  catatan TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE transaksi_kasir ADD COLUMN IF NOT EXISTS nota_id INTEGER REFERENCES kasir_nota(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_transaksi_nota ON transaksi_kasir (nota_id) WHERE nota_id IS NOT NULL;
-- Bagian diskon + potongan keranjang untuk baris ini (rupiah).
-- Uang yang diterima = jumlah * harga - potongan.
ALTER TABLE transaksi_kasir ADD COLUMN IF NOT EXISTS potongan NUMERIC(12, 2) NOT NULL DEFAULT 0;

-- Diskon & catatan khusus satu barang di keranjang. Rupiahnya sudah termasuk di `potongan`.
ALTER TABLE transaksi_kasir ADD COLUMN IF NOT EXISTS diskon_barang INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transaksi_kasir ADD COLUMN IF NOT EXISTS catatan_barang TEXT;
