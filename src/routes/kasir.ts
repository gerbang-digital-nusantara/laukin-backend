import { Router } from "express";
import { pool } from "../db";
import { requireAuth, AuthedRequest } from "../auth";
import { asyncHandler } from "../asyncHandler";
import { broadcastStok, emitTransaksi } from "../realtime";
import { sesuaikanSetelahBatal } from "../loyalti";
import { siteHariIni } from "../site";
import { GalatNota, bacaNota, bacaUbahanBarang, bagiPotongan, batalkanNotaKosong, notaKosong, potongGratis, totalPotongan } from "../nota";
import type { Nota } from "../nota";

const router = Router();

// Menerima satu atau beberapa barang sekaligus dalam satu transaksi (keranjang),
// diproses atomik: kalau salah satu item gagal (stok kurang dsb), semuanya batal.
router.post(
  "/transaksi",
  requireAuth("penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const items: Array<{ stok_id: number; jumlah: number }> = Array.isArray(req.body.items)
      ? req.body.items
      : req.body.stok_id
      ? [{ stok_id: req.body.stok_id, jumlah: req.body.jumlah }]
      : [];

    if (
      items.length === 0 ||
      items.some((it) => !Number.isInteger(it.stok_id) || !Number.isInteger(it.jumlah) || it.jumlah <= 0)
    ) {
      return res.status(400).json({ error: "Minimal satu barang dengan stok_id dan jumlah (bulat positif) wajib diisi" });
    }

    // Opsional: aplikasi versi lama tidak mengirimnya.
    const kunci =
      typeof req.body.kunci === "string" && req.body.kunci.length > 0 && req.body.kunci.length <= 64
        ? req.body.kunci
        : null;

    let nota: Nota;
    let ubahan: ReturnType<typeof bacaUbahanBarang>[];
    try {
      nota = bacaNota(req.body);
      ubahan = items.map(bacaUbahanBarang);
    } catch (err) {
      if (err instanceof GalatNota) return res.status(400).json({ error: err.message });
      throw err;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (kunci) {
        // Antrekan kiriman berkunci sama (percobaan pertama bisa saja MASIH
        // diproses saat yang kedua tiba), lalu cek apakah sudah pernah tercatat.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`kasir:${req.user!.id}:${kunci}`]);
        const lama = await client.query(
          `SELECT t.*, s.nama_barang FROM transaksi_kasir t JOIN stok s ON s.id = t.stok_id
           WHERE t.penjual_id = $1 AND t.kunci = $2 AND t.waktu > now() - interval '1 day'
           ORDER BY t.id`,
          [req.user!.id, kunci]
        );
        if (lama.rowCount) {
          const stokLama = await client.query("SELECT * FROM stok WHERE id = ANY($1::int[])", [
            lama.rows.map((t) => t.stok_id),
          ]);
          await client.query("COMMIT");
          return res.json({ transaksi: lama.rows, stok: stokLama.rows, ulang: true });
        }
      }
      // Posisi terakhir kang lauk saat menekan transaksi → distempel ke tiap baris
      // supaya admin bisa melihat di titik mana saja penjualan terjadi (rute yang
      // "ada pembelian"). NULL kalau tracking belum pernah mengirim lokasi.
      const locRes = await client.query(
        "SELECT current_lat, current_lng FROM penjual_profile WHERE user_id = $1",
        [req.user!.id]
      );
      const curLat = locRes.rows[0]?.current_lat ?? null;
      const curLng = locRes.rows[0]?.current_lng ?? null;
      const site = await siteHariIni(client, req.user!.id);
      const transaksiList: any[] = [];
      const stokList = [];
      for (const [i, item] of items.entries()) {
        const stokResult = await client.query(
          "SELECT * FROM stok WHERE id = $1 AND penjual_id = $2 FOR UPDATE",
          [item.stok_id, req.user!.id]
        );
        const stok = stokResult.rows[0];
        if (!stok) {
          await client.query("ROLLBACK");
          return res.status(404).json({ error: `Stok tidak ditemukan (id ${item.stok_id})` });
        }
        if (stok.stok_akhir < item.jumlah) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: `Stok ${stok.nama_barang} tidak cukup (sisa ${stok.stok_akhir})` });
        }
        // Harga selalu diambil dari data stok yang dikirim admin, bukan dari input
        // klien, supaya kasir tidak bisa mengubah harga jual barang.
        const u = ubahan[i];
        const potonganBarang = totalPotongan(u, item.jumlah * Number(stok.harga));
        if (potonganBarang > item.jumlah * Number(stok.harga)) {
          throw new GalatNota(`Potongan ${stok.nama_barang} melebihi harganya`);
        }
        const transaksi = await client.query(
          "INSERT INTO transaksi_kasir (penjual_id, stok_id, jumlah, harga, lat, lng, kunci, site, potongan, diskon_barang, catatan_barang) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *",
          [req.user!.id, item.stok_id, item.jumlah, stok.harga, curLat, curLng, kunci, site, potonganBarang, u.diskonPersen, u.catatan]
        );
        const updatedStok = await client.query(
          `UPDATE stok SET stok_terjual = stok_terjual + $1, stok_akhir = stok_akhir - $1
           WHERE id = $2 RETURNING *`,
          [item.jumlah, item.stok_id]
        );
        transaksiList.push({ ...transaksi.rows[0], nama_barang: stok.nama_barang });
        stokList.push(updatedStok.rows[0]);
      }
      if (!notaKosong(nota)) {
        // Diskon keranjang dihitung dari harga setelah diskon per barang.
        const nilai = transaksiList.map((t) => t.jumlah * Number(t.harga) - Number(t.potongan));
        const subtotal = nilai.reduce((s, n) => s + n, 0);
        const potongan = totalPotongan(nota, subtotal);
        if (potongan > subtotal) throw new GalatNota("Diskon dan potongan melebihi total belanja");
        await potongGratis(client, req.user!.id, nota.gratis);
        const notaRes = await client.query(
          `INSERT INTO kasir_nota (penjual_id, diskon_persen, potongan_harga, gratis, catatan)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [req.user!.id, nota.diskonPersen, nota.potonganHarga, JSON.stringify(nota.gratis), nota.catatan]
        );
        const bagian = bagiPotongan(nilai, potongan);
        for (const [i, t] of transaksiList.entries()) {
          t.nota_id = notaRes.rows[0].id;
          t.potongan = Number(t.potongan) + bagian[i];
          await client.query("UPDATE transaksi_kasir SET nota_id = $1, potongan = $2 WHERE id = $3", [t.nota_id, t.potongan, t.id]);
        }
      }
      await client.query("COMMIT");
      // Broadcast realtime: stok berkurang untuk semua yang memantau (kang lauk
      // sendiri, admin, pembeli yang membuka menu). emitTransaksi = feed admin.
      broadcastStok(req.user!.id);
      emitTransaksi({
        penjualId: req.user!.id,
        penjualName: req.user!.name,
        items: transaksiList.map((t) => ({ nama_barang: t.nama_barang, jumlah: t.jumlah, harga: Number(t.harga) })),
        total: transaksiList.reduce((s, t) => s + t.jumlah * Number(t.harga) - Number(t.potongan), 0),
      });
      res.status(201).json({ transaksi: transaksiList, stok: stokList });
    } catch (err) {
      await client.query("ROLLBACK");
      if (err instanceof GalatNota) return res.status(400).json({ error: err.message });
      throw err;
    } finally {
      client.release();
    }
  })
);

// Batalkan (void) transaksi: stok dikembalikan secara atomik. Penjual hanya bisa
// membatalkan transaksinya sendiri di hari yang sama; admin bisa kapan saja.
router.delete(
  "/transaksi/:id",
  requireAuth("penjual", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const trxResult = await client.query("SELECT * FROM transaksi_kasir WHERE id = $1 FOR UPDATE", [
        req.params.id,
      ]);
      const trx = trxResult.rows[0];
      if (!trx) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Transaksi tidak ditemukan" });
      }
      if (req.user!.role === "penjual") {
        if (trx.penjual_id !== req.user!.id) {
          await client.query("ROLLBACK");
          return res.status(403).json({ error: "Bukan transaksi Anda" });
        }
        const sameDay = await client.query("SELECT (waktu::date = CURRENT_DATE) AS ok FROM transaksi_kasir WHERE id = $1", [trx.id]);
        if (!sameDay.rows[0]?.ok) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "Transaksi hari sebelumnya hanya bisa dibatalkan admin" });
        }
      }
      await client.query(
        `UPDATE stok SET stok_terjual = GREATEST(stok_terjual - $1, 0),
                         stok_akhir = stok_awal - GREATEST(stok_terjual - $1, 0) - stok_hadiah
         WHERE id = $2`,
        [trx.jumlah, trx.stok_id]
      );
      await client.query("DELETE FROM transaksi_kasir WHERE id = $1", [trx.id]);
      const pemilikNota = trx.nota_id ? await batalkanNotaKosong(client, trx.nota_id) : null;
      if (trx.kunci) await sesuaikanSetelahBatal(client, trx.kunci);
      await client.query("COMMIT");
      broadcastStok(trx.penjual_id);
      if (pemilikNota && pemilikNota !== trx.penjual_id) broadcastStok(pemilikNota);
      res.json({ ok: true });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  })
);

router.get(
  "/transaksi",
  requireAuth("penjual", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjualId, tanggal } = req.query;
    const targetPenjual = req.user!.role === "admin" ? penjualId : req.user!.id;
    const conditions: string[] = [];
    const values: any[] = [];
    if (targetPenjual) {
      values.push(targetPenjual);
      conditions.push(`t.penjual_id = $${values.length}`);
    }
    // "today" memakai CURRENT_DATE database — konsisten dengan tanggal stok
    // harian, bebas dari selisih timezone antara klien dan server.
    if (tanggal === "today") {
      conditions.push(`t.waktu::date = CURRENT_DATE`);
    } else if (tanggal) {
      values.push(tanggal);
      conditions.push(`t.waktu::date = $${values.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await pool.query(
      `SELECT t.*, s.nama_barang, n.diskon_persen, n.potongan_harga, n.gratis, n.catatan
       FROM transaksi_kasir t JOIN stok s ON s.id = t.stok_id
       LEFT JOIN kasir_nota n ON n.id = t.nota_id
       ${where} ORDER BY t.waktu DESC LIMIT 200`,
      values
    );
    res.json(result.rows);
  })
);

// Aktivitas penjualan hari ini (semua kang lauk), dikelompokkan per transaksi
// keranjang. Karena satu keranjang di-INSERT dalam satu transaksi DB, semua
// barisnya punya `waktu` (now()) yang sama — jadi grup by (penjual, waktu) tepat
// memisahkan tiap transaksi. Dipakai admin untuk mengisi feed "Aktivitas
// Penjualan" saat halaman dibuka (bukan hanya yang datang live setelahnya).
router.get(
  "/aktivitas",
  requireAuth("admin"),
  asyncHandler(async (_req, res) => {
    const result = await pool.query(
      `SELECT t.penjual_id,
              u.name AS penjual_nama,
              t.waktu,
              COALESCE(SUM(t.jumlah * t.harga - t.potongan), 0)::numeric AS total,
              json_agg(json_build_object('nama_barang', s.nama_barang, 'jumlah', t.jumlah, 'harga', t.harga)
                       ORDER BY s.nama_barang) AS items
       FROM transaksi_kasir t
       JOIN stok s ON s.id = t.stok_id
       JOIN users u ON u.id = t.penjual_id
       WHERE t.waktu::date = CURRENT_DATE
       GROUP BY t.penjual_id, u.name, t.waktu
       ORDER BY t.waktu DESC
       LIMIT 20`
    );
    res.json(result.rows);
  })
);

// Ringkasan penjualan hari ini (untuk kartu statistik penjual/admin).
router.get(
  "/ringkasan",
  requireAuth("penjual", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjualId } = req.query;
    const targetPenjual = req.user!.role === "admin" ? penjualId : req.user!.id;
    if (!targetPenjual) return res.status(400).json({ error: "penjualId wajib diisi" });
    const result = await pool.query(
      `SELECT COUNT(*)::int AS transaksi,
              COALESCE(SUM(jumlah), 0)::int AS item_terjual,
              COALESCE(SUM(jumlah * harga - potongan), 0)::numeric AS omzet
       FROM transaksi_kasir WHERE penjual_id = $1 AND waktu::date = CURRENT_DATE`,
      [targetPenjual]
    );
    res.json(result.rows[0]);
  })
);

// Omzet per hari dihitung penuh di SQL — tidak terpengaruh limit daftar
// transaksi, jadi rekap lintas hari selalu akurat.
router.get(
  "/omzet-harian",
  requireAuth("admin", "penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjualId } = req.query;
    const targetPenjual = req.user!.role === "admin" ? penjualId : req.user!.id;
    if (!targetPenjual) return res.status(400).json({ error: "penjualId wajib diisi" });
    const result = await pool.query(
      `SELECT waktu::date::text AS tanggal,
              COUNT(*)::int AS transaksi,
              COALESCE(SUM(jumlah), 0)::int AS item_terjual,
              COALESCE(SUM(jumlah * harga - potongan), 0)::numeric AS omzet
       FROM transaksi_kasir WHERE penjual_id = $1
       GROUP BY waktu::date ORDER BY waktu::date DESC`,
      [targetPenjual]
    );
    res.json(result.rows);
  })
);

// Admin: penjualan satu hari per site jaga dan kang lauk.
router.get(
  "/omzet-site",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const tanggal = typeof req.query.tanggal === "string" && req.query.tanggal ? req.query.tanggal : null;
    const result = await pool.query(
      `SELECT t.site, u.name AS penjual_nama,
              COUNT(DISTINCT t.waktu)::int AS transaksi,
              SUM(t.jumlah)::int AS item_terjual,
              SUM(t.jumlah * t.harga - t.potongan)::numeric AS omzet
       FROM transaksi_kasir t JOIN users u ON u.id = t.penjual_id
       WHERE t.waktu::date = COALESCE($1::date, CURRENT_DATE)
       GROUP BY t.site, u.id, u.name
       ORDER BY t.site NULLS LAST, omzet DESC`,
      [tanggal]
    );
    res.json(result.rows);
  })
);

// SO boleh diisi penjual (untuk stoknya sendiri) maupun admin — sesuai alur
// akhir hari: penjual menghitung fisik, sistem menyimpan selisihnya.
// Angka bulat >= 0, atau 0 bila bukan. Dipakai untuk penambahan/pengurangan SO.
function intTakNegatif(v: unknown): number {
  return Number.isInteger(v) && (v as number) >= 0 ? (v as number) : 0;
}

// Simpan satu baris SO (upsert per stok). Satu barang = satu baris SO terkini.
// Selisih = fisik - seharusnya, dengan seharusnya = sisa sistem (stok_akhir) +
// penambahan - pengurangan (perubahan fisik yang belum tercatat sistem).
export async function simpanSo(
  q: { query: (text: string, values: any[]) => Promise<{ rows: any[] }> },
  stok: { id: number; stok_akhir: number },
  fisik: number,
  penambahan: number,
  pengurangan: number,
  sumber: string | null,
  catatan: string | null
) {
  const seharusnya = stok.stok_akhir + penambahan - pengurangan;
  const selisih = fisik - seharusnya;
  const result = await q.query(
    `INSERT INTO stock_opname (stok_id, stok_fisik, selisih, catatan, penambahan, pengurangan, sumber)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (stok_id) DO UPDATE SET
       stok_fisik = EXCLUDED.stok_fisik, selisih = EXCLUDED.selisih, catatan = EXCLUDED.catatan,
       penambahan = EXCLUDED.penambahan, pengurangan = EXCLUDED.pengurangan, sumber = EXCLUDED.sumber,
       created_at = now()
     RETURNING *`,
    [stok.id, fisik, selisih, catatan, penambahan, pengurangan, sumber]
  );
  return result.rows[0];
}

router.post(
  "/so",
  requireAuth("admin", "penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { stok_id, stok_fisik, catatan } = req.body;
    if (!stok_id || stok_fisik == null || !Number.isInteger(stok_fisik) || stok_fisik < 0) {
      return res.status(400).json({ error: "stok_id dan stok_fisik (bulat, >= 0) wajib diisi" });
    }
    const stokResult = await pool.query("SELECT * FROM stok WHERE id = $1", [stok_id]);
    const stok = stokResult.rows[0];
    if (!stok) return res.status(404).json({ error: "Stok tidak ditemukan" });
    if (req.user!.role === "penjual" && stok.penjual_id !== req.user!.id) {
      return res.status(403).json({ error: "Bukan stok Anda" });
    }
    const sumber =
      typeof req.body.sumber === "string" && req.body.sumber.trim() ? req.body.sumber.trim().slice(0, 120) : null;
    const row = await simpanSo(
      pool,
      stok,
      stok_fisik,
      intTakNegatif(req.body.penambahan),
      intTakNegatif(req.body.pengurangan),
      sumber,
      catatan ?? null
    );
    res.status(201).json({ ...row, nama_barang: stok.nama_barang });
  })
);

// Tabel Stok Opname (spreadsheet) untuk satu kang lauk + tanggal: baris stok hari
// itu + SO terkini (kalau ada). Kolom sistem dipakai apa adanya oleh UI.
router.get(
  "/so/sheet",
  requireAuth("admin", "penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjualId, tanggal } = req.query;
    const targetPenjual = req.user!.role === "admin" ? penjualId : req.user!.id;
    if (!targetPenjual) return res.status(400).json({ error: "penjualId wajib diisi" });
    const values: any[] = [targetPenjual];
    let tglCond = "s.tanggal = CURRENT_DATE";
    if (tanggal && tanggal !== "today") {
      values.push(tanggal);
      tglCond = `s.tanggal = $${values.length}`;
    }
    const result = await pool.query(
      `SELECT s.id AS stok_id, s.nama_barang, s.stok_awal, s.stok_terjual, s.stok_hadiah,
              s.stok_akhir, s.harga,
              so.stok_fisik, so.penambahan, so.pengurangan, so.sumber, so.catatan, so.selisih
       FROM stok s
       LEFT JOIN stock_opname so ON so.stok_id = s.id
       WHERE s.penjual_id = $1 AND ${tglCond}
       ORDER BY s.nama_barang ASC`,
      values
    );
    res.json(result.rows);
  })
);

// Simpan seluruh tabel SO sekaligus (admin). Tiap baris di-upsert per stok.
router.post(
  "/so/sheet",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const baris = req.body?.baris;
    if (!Array.isArray(baris) || baris.length === 0) {
      return res.status(400).json({ error: "baris wajib diisi" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const b of baris) {
        const stokId = Number(b?.stok_id);
        if (!Number.isInteger(stokId)) continue;
        const sRes = await client.query("SELECT id, stok_akhir FROM stok WHERE id = $1 FOR UPDATE", [stokId]);
        const stok = sRes.rows[0];
        if (!stok) continue;
        const fisik = Number.isInteger(b.stok_fisik) && b.stok_fisik >= 0 ? b.stok_fisik : stok.stok_akhir;
        const sumber = typeof b.sumber === "string" && b.sumber.trim() ? b.sumber.trim().slice(0, 120) : null;
        const catatan = typeof b.catatan === "string" && b.catatan.trim() ? b.catatan.trim() : null;
        await simpanSo(client, stok, fisik, intTakNegatif(b.penambahan), intTakNegatif(b.pengurangan), sumber, catatan);
      }
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  })
);

router.get(
  "/so",
  requireAuth("admin", "penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjualId } = req.query;
    const targetPenjual = req.user!.role === "admin" ? penjualId : req.user!.id;
    const values: any[] = [];
    let where = "";
    if (targetPenjual) {
      values.push(targetPenjual);
      where = "WHERE s.penjual_id = $1";
    }
    const result = await pool.query(
      `SELECT so.*, s.nama_barang, s.penjual_id
       FROM stock_opname so JOIN stok s ON s.id = so.stok_id
       ${where} ORDER BY so.created_at DESC LIMIT 200`,
      values
    );
    res.json(result.rows);
  })
);

// Admin: PINDAH OMZET/PENJUALAN — pindahkan satu transaksi dari kang lauk asal
// ke kang lauk lain (omzet & jumlah transaksi ikut pindah). Stok tidak diubah
// (gunakan Pindah/Atur Stok bila stoknya juga perlu disesuaikan).
router.post(
  "/pindah-omzet",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { transaksi_id, ke_penjual_id, jumlah, tanggal } = req.body;
    if (!transaksi_id || !ke_penjual_id) {
      return res.status(400).json({ error: "transaksi_id & ke_penjual_id wajib diisi" });
    }
    // Tanggal target (opsional): kalau diisi, penjualan dicatat pada tanggal itu
    // untuk kang lauk tujuan (jam tetap). Kalau kosong, pakai tanggal asli.
    const tgl = tanggal ? String(tanggal) : null;
    const t = await pool.query(
      "SELECT t.*, s.nama_barang FROM transaksi_kasir t JOIN stok s ON s.id = t.stok_id WHERE t.id = $1",
      [transaksi_id]
    );
    const trx = t.rows[0];
    if (!trx) return res.status(404).json({ error: "Transaksi tidak ditemukan" });
    if (Number(trx.penjual_id) === Number(ke_penjual_id)) {
      return res.status(400).json({ error: "Kang lauk tujuan sama dengan asal" });
    }
    // Boleh pindah sebagian (mis. dari ×2 hanya 1). Default = seluruhnya.
    const moveQty = Number.isInteger(jumlah) && jumlah > 0 ? Math.min(jumlah, trx.jumlah) : trx.jumlah;
    const dari = trx.penjual_id;
    // Potongan harga ikut terbagi sesuai jumlah yang dipindah.
    const potonganPindah = Math.min(Math.round((Number(trx.potongan) * moveQty) / trx.jumlah), Number(trx.potongan));

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let refId: number;
      if (moveQty >= trx.jumlah) {
        // Pindah seluruh transaksi (opsional geser tanggalnya).
        await client.query(
          `UPDATE transaksi_kasir
             SET penjual_id = $1,
                 waktu = CASE WHEN $2::date IS NULL THEN waktu ELSE ($2::date + waktu::time) END
           WHERE id = $3`,
          [ke_penjual_id, tgl, transaksi_id]
        );
        refId = trx.id;
      } else {
        // Split: sisa tetap di asal, bagian yang dipindah jadi baris baru milik tujuan.
        await client.query("UPDATE transaksi_kasir SET jumlah = jumlah - $1, potongan = potongan - $3 WHERE id = $2", [moveQty, transaksi_id, potonganPindah]);
        // Bawa serta lokasi transaksi asal supaya bagian yang dipindah tetap muncul
        // sebagai titik penjualan di peta rute kang lauk tujuan (konsisten dengan
        // cabang pindah-penuh yang mempertahankan lat/lng). `kunci` ikut dibawa agar
        // stempel pembelinya tetap dihitung dari seluruh belanja.
        const ins = await client.query(
          `INSERT INTO transaksi_kasir (penjual_id, stok_id, jumlah, harga, lat, lng, waktu, kunci, potongan, nota_id, site, diskon_barang, catatan_barang)
           VALUES ($1, $2, $3, $4, $5, $6,
             CASE WHEN $7::date IS NULL THEN $8::timestamptz ELSE ($7::date + $8::timestamptz::time) END, $9, $10, $11, $12, $13, $14)
           RETURNING id`,
          [ke_penjual_id, trx.stok_id, moveQty, trx.harga, trx.lat ?? null, trx.lng ?? null, tgl, trx.waktu, trx.kunci, potonganPindah, trx.nota_id, trx.site, trx.diskon_barang, trx.catatan_barang]
        );
        refId = ins.rows[0].id;
      }
      await client.query(
        `INSERT INTO transfer_log (tipe, dari_penjual_id, ke_penjual_id, keterangan, jumlah, nilai, admin_id, ref_id, ref_tanggal)
         VALUES ('omzet', $1, $2, $3, $4, $5, $6, $7, COALESCE($8::date, $9::timestamptz::date))`,
        [dari, ke_penjual_id, `${trx.nama_barang} ×${moveQty}`, moveQty, moveQty * Number(trx.harga) - (moveQty >= trx.jumlah ? Number(trx.potongan) : potonganPindah), req.user!.id, refId, tgl, trx.waktu]
      );
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  })
);

export default router;
