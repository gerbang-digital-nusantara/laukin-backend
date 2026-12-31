import { Router } from "express";
import { pool } from "../db";
import { requireAuth, AuthedRequest } from "../auth";
import { asyncHandler } from "../asyncHandler";
import { broadcastStok } from "../realtime";

const router = Router();

async function getStokThreshold(): Promise<number> {
  const result = await pool.query("SELECT value FROM settings WHERE key = 'stok_menipis_threshold'");
  const n = Number(result.rows[0]?.value);
  return Number.isFinite(n) && n >= 0 ? n : 5;
}

// Admin mengirim stok (barang + harga jual) ke kang lauk tertentu. Kalau barang
// dengan nama sama sudah ada di tanggal itu, stoknya ditambahkan ke baris yang
// ada (bukan membuat duplikat yang membingungkan kasir).
router.post(
  "/",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjual_id, nama_barang, stok_awal, harga, tanggal } = req.body;
    if (!penjual_id || !nama_barang || typeof nama_barang !== "string" || !nama_barang.trim()) {
      return res.status(400).json({ error: "penjual_id dan nama_barang wajib diisi" });
    }
    if (!Number.isInteger(stok_awal) || stok_awal <= 0) {
      return res.status(400).json({ error: "stok_awal harus bilangan bulat positif" });
    }
    if (typeof harga !== "number" || !Number.isFinite(harga) || harga < 0) {
      return res.status(400).json({ error: "harga harus angka >= 0" });
    }
    const namaBersih = nama_barang.trim();

    const existing = await pool.query(
      `SELECT * FROM stok
       WHERE penjual_id = $1 AND tanggal = COALESCE($2, CURRENT_DATE) AND lower(nama_barang) = lower($3)`,
      [penjual_id, tanggal ?? null, namaBersih]
    );
    if (existing.rowCount) {
      const result = await pool.query(
        `UPDATE stok SET stok_awal = stok_awal + $1, stok_akhir = stok_akhir + $1, tambah = tambah + $1, harga = $2
         WHERE id = $3 RETURNING *`,
        [stok_awal, harga, existing.rows[0].id]
      );
      broadcastStok(Number(penjual_id));
      return res.status(200).json({ ...result.rows[0], merged: true });
    }

    const result = await pool.query(
      // Kategori & satuan ikut barang bernama sama yang terakhir dikirim.
      `INSERT INTO stok (penjual_id, tanggal, nama_barang, stok_awal, stok_terjual, stok_akhir, harga, kategori, satuan)
       SELECT $1, COALESCE($2, CURRENT_DATE), $3, $4, 0, $4, $5, l.kategori, COALESCE(l.satuan, 'Pcs')
       FROM (SELECT 1) x LEFT JOIN LATERAL (
         SELECT kategori, satuan FROM stok WHERE lower(nama_barang) = lower($3) ORDER BY id DESC LIMIT 1
       ) l ON true
       RETURNING *`,
      [penjual_id, tanggal ?? null, namaBersih, stok_awal, harga]
    );
    broadcastStok(Number(penjual_id));
    res.status(201).json(result.rows[0]);
  })
);

// Admin: PINDAH / TUKAR stok antar kang lauk. Kurangi di asal, tambah di tujuan,
// secara atomik. Stok & nilai (stok × harga) otomatis ikut menyesuaikan.
router.post(
  "/transfer",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { dari_penjual_id, ke_penjual_id, nama_barang, jumlah, tanggal, tanggal_dari, tanggal_ke } = req.body;
    if (!dari_penjual_id || !ke_penjual_id || !nama_barang || !Number.isInteger(jumlah) || jumlah <= 0) {
      return res.status(400).json({ error: "dari_penjual_id, ke_penjual_id, nama_barang, jumlah wajib diisi" });
    }
    // Tanggal asal & tujuan bisa berbeda. Kompat lama: kalau hanya `tanggal` dikirim,
    // dipakai untuk keduanya. null => CURRENT_DATE (di query).
    const tglDari = (tanggal_dari ?? tanggal) || null;
    const tglKe = (tanggal_ke ?? tanggal) || null;
    const isValidTgl = (v: any) => v == null || /^\d{4}-\d{2}-\d{2}$/.test(String(v));
    if (!isValidTgl(tglDari) || !isValidTgl(tglKe)) {
      return res.status(400).json({ error: "Format tanggal tidak valid (harus YYYY-MM-DD)" });
    }
    const sameSeller = Number(dari_penjual_id) === Number(ke_penjual_id);
    // Boleh kang lauk sama ASAL tanggalnya beda (mis. geser stok dari kemarin ke
    // hari ini). Yang dilarang: kang lauk sama DAN tanggal sama (no-op).
    if (sameSeller && tglDari === tglKe) {
      return res.status(400).json({ error: "Asal & tujuan sama persis (kang lauk & tanggal sama)" });
    }
    const nama = String(nama_barang).trim();
    if (!nama) return res.status(400).json({ error: "nama_barang tidak boleh kosong" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const srcRes = await client.query(
        `SELECT * FROM stok WHERE penjual_id = $1 AND tanggal = COALESCE($2, CURRENT_DATE) AND lower(nama_barang) = lower($3) FOR UPDATE`,
        [dari_penjual_id, tglDari, nama]
      );
      const src = srcRes.rows[0];
      if (!src) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Barang tidak ditemukan di kang lauk asal (tanggal itu)" });
      }
      if (src.stok_akhir < jumlah) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: `Sisa stok ${src.nama_barang} hanya ${src.stok_akhir}` });
      }
      // Cari baris tujuan (kunci) SEBELUM mengubah asal — untuk mendeteksi bila
      // asal & tujuan menunjuk baris yang sama persis (guard net-zero).
      const dstRes = await client.query(
        `SELECT * FROM stok WHERE penjual_id = $1 AND tanggal = COALESCE($2, CURRENT_DATE) AND lower(nama_barang) = lower($3) FOR UPDATE`,
        [ke_penjual_id, tglKe, nama]
      );
      const dst = dstRes.rows[0];
      if (dst && dst.id === src.id) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Asal & tujuan menunjuk stok yang sama" });
      }
      // Kurangi asal (awal & akhir agar invariant tetap: akhir = awal - terjual - hadiah).
      await client.query("UPDATE stok SET stok_awal = stok_awal - $1, stok_akhir = stok_akhir - $1, kurang = kurang + $1 WHERE id = $2", [
        jumlah,
        src.id,
      ]);
      // Tambah ke tujuan (gabung bila sudah ada barang bernama sama; harga tujuan
      // dipertahankan jika sudah ada, agar tidak menimpa harga jual tujuan).
      let dstTanggal: string;
      if (dst) {
        await client.query("UPDATE stok SET stok_awal = stok_awal + $1, stok_akhir = stok_akhir + $1, tambah = tambah + $1 WHERE id = $2", [
          jumlah,
          dst.id,
        ]);
        dstTanggal = dst.tanggal;
      } else {
        const ins = await client.query(
          `INSERT INTO stok (penjual_id, tanggal, nama_barang, stok_awal, stok_terjual, stok_akhir, harga, kategori, satuan, sumber)
           VALUES ($1, COALESCE($2, CURRENT_DATE), $3, $4, 0, $4, $5, $6, $7, (SELECT name FROM users WHERE id = $8)) RETURNING tanggal`,
          [ke_penjual_id, tglKe, src.nama_barang, jumlah, src.harga, src.kategori, src.satuan, dari_penjual_id]
        );
        dstTanggal = ins.rows[0].tanggal;
      }
      await client.query(
        `INSERT INTO transfer_log (tipe, dari_penjual_id, ke_penjual_id, keterangan, jumlah, nilai, admin_id, ref_tanggal, ref_tanggal_ke)
         VALUES ('stok', $1, $2, $3, $4, $5, $6, $7, $8)`,
        [dari_penjual_id, ke_penjual_id, src.nama_barang, jumlah, jumlah * Number(src.harga), req.user!.id, src.tanggal, dstTanggal]
      );
      await client.query("COMMIT");
      broadcastStok(Number(dari_penjual_id));
      broadcastStok(Number(ke_penjual_id));
      res.json({ ok: true, nama_barang: src.nama_barang, jumlah, harga: Number(src.harga) });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  })
);

// Admin: ATUR CEPAT stok satu barang (+/-). delta positif menambah, negatif
// mengurangi. Menjaga invariant (akhir = awal - terjual - hadiah).
router.post(
  "/adjust",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { stok_id, delta } = req.body;
    if (!Number.isInteger(stok_id) || !Number.isInteger(delta) || delta === 0) {
      return res.status(400).json({ error: "stok_id dan delta (bukan 0) wajib diisi" });
    }
    const s = await pool.query("SELECT * FROM stok WHERE id = $1", [stok_id]);
    const stok = s.rows[0];
    if (!stok) return res.status(404).json({ error: "Stok tidak ditemukan" });
    if (stok.stok_akhir + delta < 0) {
      return res.status(400).json({ error: `Tidak bisa dikurangi, sisa hanya ${stok.stok_akhir}` });
    }
    await pool.query(
      `UPDATE stok SET stok_awal = stok_awal + $1, stok_akhir = stok_akhir + $1,
              tambah = tambah + GREATEST($1::int, 0), kurang = kurang + GREATEST(-$1::int, 0)
       WHERE id = $2`,
      [delta, stok_id]
    );
    await pool.query(
      `INSERT INTO transfer_log (tipe, ke_penjual_id, keterangan, jumlah, nilai, admin_id, ref_id, ref_tanggal)
       VALUES ('adjust', $1, $2, $3, $4, $5, $6, $7)`,
      [stok.penjual_id, stok.nama_barang, delta, delta * Number(stok.harga), req.user!.id, stok.id, stok.tanggal]
    );
    broadcastStok(Number(stok.penjual_id));
    res.json({ ok: true });
  })
);

// Admin: riwayat transfer (stok, omzet, adjust) dengan nama kang lauk.
router.get(
  "/transfer-log",
  requireAuth("admin"),
  asyncHandler(async (_req, res) => {
    const r = await pool.query(
      `SELECT tl.*, ua.name AS dari_nama, ub.name AS ke_nama
       FROM transfer_log tl
       LEFT JOIN users ua ON ua.id = tl.dari_penjual_id
       LEFT JOIN users ub ON ub.id = tl.ke_penjual_id
       ORDER BY tl.created_at DESC LIMIT 100`
    );
    res.json(r.rows);
  })
);

// Admin: BALIKKAN (undo) satu transfer dari riwayat. Best-effort — kalau state
// sudah berubah (stok di tujuan sudah berkurang/terjual), akan menolak dengan
// pesan jelas agar tidak membuat data kacau.
router.post(
  "/transfer-log/:id/balikkan",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const logRes = await pool.query("SELECT * FROM transfer_log WHERE id = $1", [req.params.id]);
    const log = logRes.rows[0];
    if (!log) return res.status(404).json({ error: "Riwayat tidak ditemukan" });
    if (log.dibatalkan) return res.status(400).json({ error: "Sudah pernah dibatalkan" });

    const client = await pool.connect();
    const toBroadcast = new Set<number>();
    try {
      await client.query("BEGIN");
      if (log.tipe === "omzet") {
        if (!log.ref_id || !log.dari_penjual_id) throw new Error("Data tidak lengkap untuk dibalikkan");
        const r = await client.query("UPDATE transaksi_kasir SET penjual_id = $1 WHERE id = $2 RETURNING id", [
          log.dari_penjual_id,
          log.ref_id,
        ]);
        if (!r.rowCount) throw new Error("Transaksi sudah tidak ada");
      } else if (log.tipe === "adjust") {
        // ref_id = stok_id bila tersedia; untuk log lama tanpa ref_id, cari lewat
        // nama barang + kang lauk + tanggal.
        let stok: any;
        if (log.ref_id) {
          const s = await client.query("SELECT * FROM stok WHERE id = $1 FOR UPDATE", [log.ref_id]);
          stok = s.rows[0];
        } else if (log.ke_penjual_id && log.keterangan) {
          const s = await client.query(
            `SELECT * FROM stok WHERE penjual_id = $1 AND tanggal = COALESCE($2, CURRENT_DATE) AND lower(nama_barang) = lower($3) FOR UPDATE`,
            [log.ke_penjual_id, log.ref_tanggal, log.keterangan]
          );
          stok = s.rows[0];
        }
        if (!stok) throw new Error("Stok terkait sudah tidak ada / tak bisa ditemukan");
        if (stok.stok_akhir - log.jumlah < 0) throw new Error("Tidak bisa dibalikkan (sisa stok tidak cukup)");
        await client.query(
          `UPDATE stok SET stok_awal = stok_awal - $1, stok_akhir = stok_akhir - $1,
                  tambah = tambah + GREATEST(-$1::int, 0), kurang = kurang + GREATEST($1::int, 0)
           WHERE id = $2`,
          [log.jumlah, stok.id]
        );
        toBroadcast.add(Number(stok.penjual_id));
      } else if (log.tipe === "stok") {
        // Ambil kembali dari TUJUAN (tanggal tujuan = ref_tanggal_ke; log lama tanpa
        // kolom itu pakai ref_tanggal), lalu kembalikan ke ASAL (ref_tanggal).
        const srcRes = await client.query(
          `SELECT * FROM stok WHERE penjual_id = $1 AND tanggal = COALESCE($2, CURRENT_DATE) AND lower(nama_barang) = lower($3) FOR UPDATE`,
          [log.ke_penjual_id, log.ref_tanggal_ke ?? log.ref_tanggal, log.keterangan]
        );
        const src = srcRes.rows[0];
        if (!src) throw new Error("Barang di tujuan sudah tidak ada");
        if (src.stok_akhir < log.jumlah) throw new Error("Tidak bisa dibalikkan (stok di tujuan sudah berkurang)");
        await client.query("UPDATE stok SET stok_awal = stok_awal - $1, stok_akhir = stok_akhir - $1, kurang = kurang + $1 WHERE id = $2", [
          log.jumlah,
          src.id,
        ]);
        const dstRes = await client.query(
          `SELECT id FROM stok WHERE penjual_id = $1 AND tanggal = COALESCE($2, CURRENT_DATE) AND lower(nama_barang) = lower($3) FOR UPDATE`,
          [log.dari_penjual_id, log.ref_tanggal, log.keterangan]
        );
        if (dstRes.rowCount) {
          await client.query("UPDATE stok SET stok_awal = stok_awal + $1, stok_akhir = stok_akhir + $1, tambah = tambah + $1 WHERE id = $2", [
            log.jumlah,
            dstRes.rows[0].id,
          ]);
        } else {
          await client.query(
            `INSERT INTO stok (penjual_id, tanggal, nama_barang, stok_awal, stok_terjual, stok_akhir, harga)
             VALUES ($1, COALESCE($2, CURRENT_DATE), $3, $4, 0, $4, $5)`,
            [log.dari_penjual_id, log.ref_tanggal, log.keterangan, log.jumlah, src.harga]
          );
        }
        toBroadcast.add(Number(log.dari_penjual_id));
        toBroadcast.add(Number(log.ke_penjual_id));
      } else {
        throw new Error("Tipe transfer tidak dikenal");
      }
      await client.query("UPDATE transfer_log SET dibatalkan = true WHERE id = $1", [log.id]);
      await client.query("COMMIT");
      toBroadcast.forEach((id) => broadcastStok(id));
      res.json({ ok: true });
    } catch (err: any) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: err?.message || "Gagal membalikkan transfer" });
    } finally {
      client.release();
    }
  })
);

router.get(
  "/",
  requireAuth("penjual", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjualId, tanggal } = req.query;
    const targetPenjual = req.user!.role === "admin" ? penjualId : req.user!.id;
    // Penjual hanya melihat rekap hari ini secara default (reset harian) kecuali
    // eksplisit minta tanggal lain. Admin bebas lihat histori penuh lintas hari.
    const conditions: string[] = [];
    const values: any[] = [];
    if (targetPenjual) {
      values.push(targetPenjual);
      conditions.push(`penjual_id = $${values.length}`);
    }
    if ((req.user!.role === "penjual" && !tanggal) || tanggal === "today") {
      conditions.push(`tanggal = CURRENT_DATE`);
    } else if (tanggal) {
      values.push(tanggal);
      conditions.push(`tanggal = $${values.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    // tanggal dikirim sebagai teks "YYYY-MM-DD" (bukan objek Date yang
    // diserialisasi ke ISO UTC) supaya tidak bergeser sehari di server non-UTC.
    const result = await pool.query(
      `SELECT id, penjual_id, tanggal::text AS tanggal, nama_barang, stok_awal, stok_terjual, stok_hadiah, stok_akhir, harga, created_at
       FROM stok ${where} ORDER BY tanggal DESC, id DESC`,
      values
    );
    res.json(result.rows);
  })
);

// Admin: koreksi stok yang salah kirim (nama, jumlah awal, harga).
// stok_akhir ikut bergeser sebesar selisih stok_awal; tidak boleh membuat
// stok_akhir jadi negatif (barang yang sudah terjual tidak bisa ditarik).
router.put(
  "/:id",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { nama_barang, stok_awal, harga } = req.body;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query("SELECT * FROM stok WHERE id = $1 FOR UPDATE", [req.params.id]);
      const stok = existing.rows[0];
      if (!stok) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Stok tidak ditemukan" });
      }
      const newNama =
        typeof nama_barang === "string" && nama_barang.trim() ? nama_barang.trim() : stok.nama_barang;
      const newHarga = typeof harga === "number" && Number.isFinite(harga) && harga >= 0 ? harga : Number(stok.harga);
      let newAwal = stok.stok_awal;
      let newAkhir = stok.stok_akhir;
      if (stok_awal != null) {
        if (!Number.isInteger(stok_awal) || stok_awal <= 0) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "stok_awal harus bilangan bulat positif" });
        }
        const keluar = stok.stok_terjual + stok.stok_hadiah;
        if (stok_awal < keluar) {
          await client.query("ROLLBACK");
          return res
            .status(400)
            .json({ error: `Stok awal tidak boleh kurang dari yang sudah terjual dan jadi hadiah (${keluar})` });
        }
        newAkhir = stok.stok_akhir + (stok_awal - stok.stok_awal);
        newAwal = stok_awal;
      }
      const result = await client.query(
        "UPDATE stok SET nama_barang = $1, stok_awal = $2, stok_akhir = $3, harga = $4 WHERE id = $5 RETURNING *",
        [newNama, newAwal, newAkhir, newHarga, req.params.id]
      );
      await client.query("COMMIT");
      broadcastStok(stok.penjual_id);
      res.json(result.rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  })
);

// Admin: hapus entri stok. Transaksi kasir & SO yang menempel ikut terhapus
// (cascade) — konfirmasi ada di sisi UI.
router.delete(
  "/:id",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const result = await pool.query("DELETE FROM stok WHERE id = $1 RETURNING id, penjual_id", [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Stok tidak ditemukan" });
    broadcastStok(result.rows[0].penjual_id);
    res.json({ ok: true });
  })
);

// ---- Template kirim stok (admin) ----
// Bersihkan daftar item template: hanya nama non-kosong, harga angka >= 0.
function cleanTemplateItems(items: unknown): Array<{ nama_barang: string; harga: number }> {
  if (!Array.isArray(items)) return [];
  return items
    .filter((it: any) => it && typeof it.nama_barang === "string" && it.nama_barang.trim())
    .map((it: any) => ({
      nama_barang: it.nama_barang.trim(),
      harga: Number.isFinite(Number(it.harga)) && Number(it.harga) >= 0 ? Number(it.harga) : 0,
    }));
}

router.get(
  "/template",
  requireAuth("admin"),
  asyncHandler(async (_req, res) => {
    const result = await pool.query("SELECT id, nama, items, created_at FROM stok_template ORDER BY nama ASC");
    res.json(result.rows);
  })
);

router.post(
  "/template",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const { nama } = req.body;
    const items = cleanTemplateItems(req.body.items);
    if (!nama || typeof nama !== "string" || !nama.trim() || items.length === 0) {
      return res.status(400).json({ error: "nama template dan minimal 1 barang wajib diisi" });
    }
    const result = await pool.query(
      "INSERT INTO stok_template (nama, items) VALUES ($1, $2) RETURNING *",
      [nama.trim(), JSON.stringify(items)]
    );
    res.status(201).json(result.rows[0]);
  })
);

router.put(
  "/template/:id",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const { nama } = req.body;
    const items = cleanTemplateItems(req.body.items);
    if (!nama || typeof nama !== "string" || !nama.trim() || items.length === 0) {
      return res.status(400).json({ error: "nama template dan minimal 1 barang wajib diisi" });
    }
    const result = await pool.query(
      "UPDATE stok_template SET nama = $1, items = $2 WHERE id = $3 RETURNING *",
      [nama.trim(), JSON.stringify(items), req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Template tidak ditemukan" });
    res.json(result.rows[0]);
  })
);

router.delete(
  "/template/:id",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const result = await pool.query("DELETE FROM stok_template WHERE id = $1 RETURNING id", [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Template tidak ditemukan" });
    res.json({ ok: true });
  })
);

router.get(
  "/cek-otomatis",
  requireAuth("admin"),
  asyncHandler(async (_req, res) => {
    const threshold = await getStokThreshold();
    const result = await pool.query(
      `SELECT s.*, u.name AS penjual_nama
       FROM stok s
       JOIN users u ON u.id = s.penjual_id
       WHERE s.tanggal = CURRENT_DATE AND s.stok_akhir <= $1
       ORDER BY s.stok_akhir ASC`,
      [threshold]
    );
    res.json({ threshold, alerts: result.rows });
  })
);

export default router;
