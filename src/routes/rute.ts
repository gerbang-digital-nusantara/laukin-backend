import { Router } from "express";
import { pool } from "../db";
import { requireAuth, AuthedRequest } from "../auth";
import { asyncHandler } from "../asyncHandler";
import { emitRuteAssigned } from "../realtime";
import { sendPushToUsers } from "../push";

const router = Router();

function normalizeTipe(tipe: unknown): "berjualan" | "pengiriman" {
  return tipe === "pengiriman" ? "pengiriman" : "berjualan";
}

// Rute pengiriman boleh 1 titik tujuan; rute berjualan minimal 2 titik.
function validWaypoints(waypoints: unknown, min: number): waypoints is Array<{ lat: number; lng: number }> {
  return (
    Array.isArray(waypoints) &&
    waypoints.length >= min &&
    waypoints.every((w) => typeof w?.lat === "number" && typeof w?.lng === "number")
  );
}

router.post(
  "/",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { nama, waypoints, tipe } = req.body;
    const t = normalizeTipe(tipe);
    const minTitik = t === "pengiriman" ? 1 : 2;
    if (!nama || typeof nama !== "string" || !nama.trim() || !validWaypoints(waypoints, minTitik)) {
      return res.status(400).json({ error: `nama dan minimal ${minTitik} titik (lat/lng) wajib diisi` });
    }
    const result = await pool.query(
      "INSERT INTO rute (nama, dibuat_oleh_admin_id, waypoints, tipe) VALUES ($1, $2, $3, $4) RETURNING *",
      [nama.trim(), req.user!.id, JSON.stringify(waypoints), t]
    );
    res.status(201).json(result.rows[0]);
  })
);

router.get(
  "/",
  requireAuth(),
  asyncHandler(async (_req, res) => {
    // Sembunyikan pin cepat (quick) dari daftar "Rute Tersimpan" builder.
    const result = await pool.query("SELECT * FROM rute WHERE quick = false ORDER BY created_at DESC");
    res.json(result.rows);
  })
);

// Admin: PIN CEPAT — kirim 1 titik tujuan langsung ke seorang kang lauk dari peta
// (rute pengiriman dadakan). Bisa ditandai prioritas + catatan. Memicu notifikasi
// realtime ke kang lauk; muncul di "Rute Saya" (prioritas di atas), tidak
// menghapus rute lama.
router.post(
  "/quick-pin",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjual_id, lat, lng, prioritas, catatan } = req.body;
    if (!penjual_id || typeof lat !== "number" || typeof lng !== "number") {
      return res.status(400).json({ error: "penjual_id, lat, lng wajib diisi" });
    }
    const note = typeof catatan === "string" ? catatan.trim().slice(0, 120) : "";
    const nama = note ? note.slice(0, 50) : "Pin Antar";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ruteRes = await client.query(
        "INSERT INTO rute (nama, dibuat_oleh_admin_id, waypoints, tipe, quick) VALUES ($1, $2, $3, 'pengiriman', true) RETURNING id, nama",
        [nama, req.user!.id, JSON.stringify([{ lat, lng }])]
      );
      const rute = ruteRes.rows[0];
      const asg = await client.query(
        "INSERT INTO rute_assignment (rute_id, penjual_id, tanggal, prioritas, catatan) VALUES ($1, $2, CURRENT_DATE, $3, $4) RETURNING id",
        [rute.id, penjual_id, !!prioritas, note || null]
      );
      await client.query("COMMIT");
      emitRuteAssigned({
        penjualId: Number(penjual_id),
        ruteNama: rute.nama,
        tipe: "pengiriman",
        prioritas: !!prioritas,
        catatan: note || null,
      });
      sendPushToUsers(
        [Number(penjual_id)],
        prioritas ? "📍 PIN PENTING!" : "Rute pengiriman baru",
        note || rute.nama,
        { type: "rute" }
      );
      res.status(201).json({ ok: true, assignmentId: asg.rows[0].id, ruteId: rute.id });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  })
);

// Admin: perbarui rute yang sudah ada (nama dan/atau titik-titiknya).
router.put(
  "/:id",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { nama, waypoints, tipe } = req.body;
    const t = normalizeTipe(tipe);
    const minTitik = t === "pengiriman" ? 1 : 2;
    if (!nama || typeof nama !== "string" || !nama.trim() || !validWaypoints(waypoints, minTitik)) {
      return res.status(400).json({ error: `nama dan minimal ${minTitik} titik (lat/lng) wajib diisi` });
    }
    const result = await pool.query(
      "UPDATE rute SET nama = $1, waypoints = $2, tipe = $3 WHERE id = $4 RETURNING *",
      [nama.trim(), JSON.stringify(waypoints), t, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Rute tidak ditemukan" });
    res.json(result.rows[0]);
  })
);

// Admin: hapus rute beserta penugasannya (cascade).
router.delete(
  "/:id",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const result = await pool.query("DELETE FROM rute WHERE id = $1 RETURNING id", [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Rute tidak ditemukan" });
    res.json({ ok: true });
  })
);

// Admin: daftar penugasan (default hari ini) lengkap dengan nama rute & penjual.
router.get(
  "/assignments",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const { tanggal } = req.query;
    const values: any[] = [];
    let where = "WHERE ra.tanggal = CURRENT_DATE";
    if (tanggal) {
      values.push(tanggal);
      where = "WHERE ra.tanggal = $1";
    }
    const result = await pool.query(
      `SELECT ra.id, ra.tanggal::text AS tanggal, ra.rute_id, ra.penjual_id, ra.prioritas, ra.catatan,
              r.nama AS rute_nama, r.tipe, u.name AS penjual_nama
       FROM rute_assignment ra
       JOIN rute r ON r.id = ra.rute_id
       JOIN users u ON u.id = ra.penjual_id
       ${where} ORDER BY ra.prioritas DESC, ra.id DESC`,
      values
    );
    res.json(result.rows);
  })
);

// Admin: batalkan satu penugasan.
router.delete(
  "/assignments/:id",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    // Cek dulu apakah penugasan ini pin cepat (rute quick) untuk dibersihkan.
    const info = await pool.query(
      "SELECT ra.rute_id, r.quick FROM rute_assignment ra JOIN rute r ON r.id = ra.rute_id WHERE ra.id = $1",
      [req.params.id]
    );
    const result = await pool.query("DELETE FROM rute_assignment WHERE id = $1 RETURNING id", [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Penugasan tidak ditemukan" });
    // Pin cepat (quick) bersifat sekali pakai — hapus rutenya juga agar tidak
    // menumpuk di database.
    if (info.rows[0]?.quick) {
      await pool.query("DELETE FROM rute WHERE id = $1", [info.rows[0].rute_id]);
    }
    res.json({ ok: true });
  })
);

router.post(
  "/:id/assign",
  requireAuth("admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjual_id, tanggal } = req.body;
    if (!penjual_id) return res.status(400).json({ error: "penjual_id wajib diisi" });
    // Cegah penugasan ganda: rute sama, penjual sama, tanggal sama.
    const dup = await pool.query(
      "SELECT id FROM rute_assignment WHERE rute_id = $1 AND penjual_id = $2 AND tanggal = COALESCE($3, CURRENT_DATE)",
      [req.params.id, penjual_id, tanggal ?? null]
    );
    if (dup.rowCount) {
      return res.status(409).json({ error: "Rute ini sudah ditugaskan ke penjual tersebut untuk tanggal itu" });
    }
    const result = await pool.query(
      "INSERT INTO rute_assignment (rute_id, penjual_id, tanggal) VALUES ($1, $2, COALESCE($3, CURRENT_DATE)) RETURNING *",
      [req.params.id, penjual_id, tanggal ?? null]
    );
    // Beri tahu kang lauk secara realtime bahwa ada rute baru untuknya.
    const ruteInfo = await pool.query("SELECT nama, tipe FROM rute WHERE id = $1", [req.params.id]);
    if (ruteInfo.rows[0]) {
      const t = ruteInfo.rows[0].tipe ?? "berjualan";
      emitRuteAssigned({ penjualId: Number(penjual_id), ruteNama: ruteInfo.rows[0].nama, tipe: t });
      sendPushToUsers(
        [Number(penjual_id)],
        t === "pengiriman" ? "Rute pengiriman baru" : "Rute baru",
        ruteInfo.rows[0].nama,
        { type: "rute" }
      );
    }
    res.status(201).json(result.rows[0]);
  })
);

router.get(
  "/mine",
  requireAuth("penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const result = await pool.query(
      `SELECT r.*, ra.tanggal::text AS assigned_tanggal, ra.prioritas, ra.catatan
       FROM rute_assignment ra JOIN rute r ON r.id = ra.rute_id
       WHERE ra.penjual_id = $1
       ORDER BY ra.prioritas DESC, ra.tanggal DESC, ra.id DESC LIMIT 60`,
      [req.user!.id]
    );
    res.json(result.rows);
  })
);

export default router;
