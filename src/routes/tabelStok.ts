import { Router } from "express";
import type { PoolClient } from "pg";
import { pool } from "../db";
import { requireAuth, AuthedRequest } from "../auth";
import { asyncHandler } from "../asyncHandler";
import { broadcastStok } from "../realtime";
import { ambilAturan } from "../loyalti";
import { simpanSo } from "./kasir";

// Dipasang di /stok SEBELUM routes/stok, karena di sana ada PUT & DELETE "/:id".
const router = Router();

class GalatTabel extends Error {}

const TANGGAL = /^\d{4}-\d{2}-\d{2}$/;
const teks = (v: unknown, maks: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, maks) : null);

// ---- Site jaga ----

router.get(
  "/site",
  requireAuth("admin", "penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const tanggal = TANGGAL.test(String(req.query.tanggal)) ? req.query.tanggal : null;
    const penjualId = req.user!.role === "penjual" ? req.user!.id : null;
    const jaga = await pool.query(
      `SELECT penjual_id, site FROM penjual_site
       WHERE tanggal = COALESCE($1::date, CURRENT_DATE) AND ($2::int IS NULL OR penjual_id = $2)`,
      [tanggal, penjualId]
    );
    if (penjualId) return res.json({ jaga: jaga.rows, daftar: [] });
    // Pilihan = daftar tempat di pengaturan Member + site yang pernah dipakai.
    const pernah = await pool.query("SELECT DISTINCT site FROM penjual_site ORDER BY site");
    const daftar = new Map<string, string>();
    for (const s of [...(await ambilAturan()).tempat, ...pernah.rows.map((r) => r.site as string)]) {
      if (!daftar.has(s.toLowerCase())) daftar.set(s.toLowerCase(), s);
    }
    res.json({ jaga: jaga.rows, daftar: [...daftar.values()] });
  })
);

router.put(
  "/site",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const { penjual_id, tanggal } = req.body;
    const site = teks(req.body.site, 80);
    if (!Number.isInteger(penjual_id) || !TANGGAL.test(String(tanggal))) {
      return res.status(400).json({ error: "penjual_id dan tanggal wajib diisi" });
    }
    if (!site) {
      await pool.query("DELETE FROM penjual_site WHERE penjual_id = $1 AND tanggal = $2", [penjual_id, tanggal]);
      return res.json({ site: null });
    }
    const penjual = await pool.query("SELECT 1 FROM users WHERE id = $1 AND role = 'penjual'", [penjual_id]);
    if (!penjual.rowCount) return res.status(404).json({ error: "Kang lauk tidak ditemukan" });
    await pool.query(
      `INSERT INTO penjual_site (penjual_id, tanggal, site) VALUES ($1, $2, $3)
       ON CONFLICT (penjual_id, tanggal) DO UPDATE SET site = EXCLUDED.site`,
      [penjual_id, tanggal, site]
    );
    // Penjualan hari itu yang belum punya site ikut diisi (admin telat mengisi).
    await pool.query(
      "UPDATE transaksi_kasir SET site = $3 WHERE penjual_id = $1 AND waktu::date = $2 AND site IS NULL",
      [penjual_id, tanggal, site]
    );
    res.json({ site });
  })
);

// ---- Tabel stok ----

// Penambahan/pengurangan dari Stok Opname versi lama belum masuk stok sistem.
// Di sini ikut ditampilkan, dan baru masuk stok saat barisnya disimpan.
router.get(
  "/tabel",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const penjualId = Number(req.query.penjualId);
    const tanggal = String(req.query.tanggal);
    if (!Number.isInteger(penjualId) || !TANGGAL.test(tanggal)) {
      return res.status(400).json({ error: "penjualId dan tanggal wajib diisi" });
    }
    const baris = await pool.query(
      `SELECT s.id, s.nama_barang, s.kategori, s.satuan, s.harga::float8 AS harga,
              s.stok_awal - s.tambah + s.kurang AS awal,
              s.tambah + COALESCE(so.penambahan, 0) AS tambah,
              s.kurang + COALESCE(so.pengurangan, 0) AS kurang,
              COALESCE(s.sumber, so.sumber) AS sumber,
              s.stok_terjual AS terjual, s.stok_hadiah AS hadiah,
              so.stok_fisik AS fisik, COALESCE(so.catatan, s.catatan) AS catatan
       FROM stok s LEFT JOIN stock_opname so ON so.stok_id = s.id
       WHERE s.penjual_id = $1 AND s.tanggal = $2
       ORDER BY s.nama_barang, s.id`,
      [penjualId, tanggal]
    );
    const kategori = await pool.query("SELECT DISTINCT kategori FROM stok WHERE kategori IS NOT NULL ORDER BY kategori");
    res.json({ baris: baris.rows, kategori: kategori.rows.map((r) => r.kategori) });
  })
);

async function simpanBaris(client: PoolClient, penjualId: number, tanggal: string, b: any) {
  const nama = teks(b?.nama_barang, 120);
  if (!nama) throw new GalatTabel("Nama barang wajib diisi");
  const bulat = (v: unknown, label: string) => {
    if (!Number.isInteger(v) || (v as number) < 0) throw new GalatTabel(`${nama}: ${label} harus bilangan bulat >= 0`);
    return v as number;
  };
  const awal = bulat(b.awal, "stok awal");
  const tambah = bulat(b.tambah, "penambahan");
  const kurang = bulat(b.kurang, "pengurangan");
  const fisik = b.fisik == null ? null : bulat(b.fisik, "stok akhir");
  const harga = b.harga;
  if (typeof harga !== "number" || !Number.isFinite(harga) || harga < 0) throw new GalatTabel(`${nama}: harga harus angka >= 0`);
  // Dikirim sebagai SELISIH: Kasir bisa saja menjual saat admin masih mengisi tabel.
  const ubahTerjual = b.ubah_terjual ?? 0;
  if (!Number.isInteger(ubahTerjual)) throw new GalatTabel(`${nama}: stok terjual harus bilangan bulat`);

  let lama = { id: null as number | null, nama_barang: "", stok_terjual: 0, stok_hadiah: 0 };
  if (b.id != null) {
    const r = await client.query("SELECT * FROM stok WHERE id = $1 AND penjual_id = $2 AND tanggal = $3 FOR UPDATE", [
      b.id,
      penjualId,
      tanggal,
    ]);
    if (!r.rows[0]) throw new GalatTabel(`${nama}: baris sudah tidak ada. Muat ulang tabel.`);
    lama = r.rows[0];
  }
  if (nama.toLowerCase() !== lama.nama_barang.toLowerCase()) {
    const kembar = await client.query(
      "SELECT 1 FROM stok WHERE penjual_id = $1 AND tanggal = $2 AND lower(nama_barang) = lower($3) AND id IS DISTINCT FROM $4::int",
      [penjualId, tanggal, nama, lama.id]
    );
    if (kembar.rowCount) throw new GalatTabel(`${nama} sudah ada di tabel ini`);
  }
  const terjual = lama.stok_terjual + ubahTerjual;
  const total = awal + tambah - kurang;
  const akhir = total - terjual - lama.stok_hadiah;
  if (terjual < 0) throw new GalatTabel(`${nama}: stok terjual tidak boleh minus`);
  if (akhir < 0) {
    throw new GalatTabel(`${nama}: total stok ${total} kurang dari yang sudah keluar (${terjual + lama.stok_hadiah})`);
  }
  const catatan = teks(b.catatan, 300);
  const nilai = [
    nama, teks(b.kategori, 60), teks(b.satuan, 20) ?? "Pcs", teks(b.sumber, 120), harga,
    total, tambah, kurang, terjual, akhir, catatan,
  ];
  const r = lama.id
    ? await client.query(
        `UPDATE stok SET nama_barang = $1, kategori = $2, satuan = $3, sumber = $4, harga = $5, stok_awal = $6,
                tambah = $7, kurang = $8, stok_terjual = $9, stok_akhir = $10, catatan = $11
         WHERE id = $12 RETURNING id, stok_akhir`,
        [...nilai, lama.id]
      )
    : await client.query(
        `INSERT INTO stok (nama_barang, kategori, satuan, sumber, harga, stok_awal, tambah, kurang, stok_terjual,
                           stok_akhir, catatan, penjual_id, tanggal)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id, stok_akhir`,
        [...nilai, penjualId, tanggal]
      );
  if (fisik === null) await client.query("DELETE FROM stock_opname WHERE stok_id = $1", [r.rows[0].id]);
  else await simpanSo(client, r.rows[0], fisik, 0, 0, nilai[3] as string | null, catatan);
}

// Semua baris tersimpan, atau tidak sama sekali. Baris tanpa `id` = barang baru.
router.post(
  "/tabel",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const { penjual_id, tanggal, baris } = req.body;
    if (!Number.isInteger(penjual_id) || !TANGGAL.test(String(tanggal))) {
      return res.status(400).json({ error: "penjual_id dan tanggal wajib diisi" });
    }
    if (!Array.isArray(baris) || baris.length === 0 || baris.length > 500) {
      return res.status(400).json({ error: "baris wajib diisi (maksimal 500)" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const b of baris) await simpanBaris(client, penjual_id, tanggal, b);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      if (err instanceof GalatTabel) return res.status(400).json({ error: err.message });
      throw err;
    } finally {
      client.release();
    }
    broadcastStok(penjual_id);
    res.json({ ok: true });
  })
);

export default router;
