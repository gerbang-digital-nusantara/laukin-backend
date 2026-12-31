import { Router } from "express";
import { pool } from "../db";
import { requireAuth, AuthedRequest } from "../auth";
import { asyncHandler } from "../asyncHandler";
import { totalRouteKm, sanitizeTrack, haversineKm } from "../haversine";
import { recordLocation, closeDwell } from "../locationStore";
import { emitPenjualUpdate } from "../realtime";
import { registerToken } from "../push";

const router = Router();

// Simpan token perangkat (FCM) untuk push notification. Semua peran boleh.
router.post(
  "/device-token",
  requireAuth("penjual", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { token } = req.body;
    if (!token || typeof token !== "string") return res.status(400).json({ error: "token wajib diisi" });
    await registerToken(req.user!.id, token);
    res.json({ ok: true });
  })
);

router.post(
  "/lokasi",
  requireAuth("penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { lat, lng } = req.body;
    if (typeof lat !== "number" || typeof lng !== "number") {
      return res.status(400).json({ error: "lat dan lng wajib diisi (angka)" });
    }
    await recordLocation(req.user!.id, lat, lng);
    // Broadcast live ke peta admin/pembeli (jalur ini dipakai aplikasi Android
    // saat mengirim lokasi di background lewat HTTP).
    emitPenjualUpdate({ id: req.user!.id, name: req.user!.name, lat, lng });
    res.status(201).json({ ok: true });
  })
);

router.post(
  "/status",
  requireAuth("penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { status } = req.body;
    if (!["online", "offline"].includes(status)) return res.status(400).json({ error: "status tidak valid" });
    await pool.query("UPDATE penjual_profile SET status = $1, last_seen = now() WHERE user_id = $2", [
      status,
      req.user!.id,
    ]);
    // Tutup mangkal yang sedang berjalan supaya durasinya final saat berhenti.
    if (status === "offline") await closeDwell(req.user!.id).catch(() => {});
    res.json({ ok: true });
  })
);

// Info/status singkat kang lauk (mis. "Sedang Jum'atan Dulu") — tampil ke admin
// & pembeli sebagai label. Kang lauk mengatur miliknya sendiri.
router.get(
  "/info",
  requireAuth("penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const r = await pool.query("SELECT info FROM penjual_profile WHERE user_id = $1", [req.user!.id]);
    res.json({ info: r.rows[0]?.info ?? null });
  })
);

router.put(
  "/info",
  requireAuth("penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const cleaned = typeof req.body.info === "string" ? req.body.info.trim().slice(0, 100) : "";
    await pool.query("UPDATE penjual_profile SET info = $1 WHERE user_id = $2", [cleaned || null, req.user!.id]);
    res.json({ ok: true, info: cleaned || null });
  })
);

router.get(
  "/history/:penjualId",
  requireAuth("admin", "penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjualId } = req.params;
    // Penjual hanya boleh melihat riwayat lokasinya sendiri.
    if (req.user!.role === "penjual" && Number(penjualId) !== req.user!.id) {
      return res.status(403).json({ error: "Hanya boleh melihat riwayat sendiri" });
    }
    const tgl = req.query.tanggal ? String(req.query.tanggal) : null;
    // Satu params array ($1 = penjualId, $2 = tanggal bila ada) dipakai ketiga
    // query supaya filter tanggalnya konsisten.
    const values: any[] = [penjualId];
    if (tgl) values.push(tgl);
    const historyFilter = tgl ? `"timestamp"::date = $2` : `"timestamp"::date = CURRENT_DATE`;
    const mangkalFilter = tgl ? `mulai::date = $2` : `mulai::date = CURRENT_DATE`;
    const salesFilter = tgl ? `t.waktu::date = $2` : `t.waktu::date = CURRENT_DATE`;

    const result = await pool.query(
      `SELECT lat, lng, "timestamp" FROM lokasi_history WHERE penjual_id = $1 AND ${historyFilter} ORDER BY "timestamp" ASC`,
      values
    );
    // Bersihkan glitch GPS dulu supaya jejak & total km tidak menggelembung.
    const points = sanitizeTrack(result.rows);
    const totalKm = totalRouteKm(points);

    // Titik "mangkal" — berapa lama kang lauk diam di tiap tempat.
    const stopsRes = await pool.query(
      `SELECT lat, lng, mulai, selesai, durasi_detik FROM mangkal
       WHERE penjual_id = $1 AND ${mangkalFilter} ORDER BY mulai ASC`,
      values
    );

    // Titik penjualan — transaksi kasir yang punya lokasi, per keranjang (satu
    // keranjang di-INSERT bersamaan → `waktu` sama).
    const salesRes = await pool.query(
      `SELECT t.waktu, t.lat, t.lng,
              COALESCE(SUM(t.jumlah * t.harga - t.potongan), 0)::numeric AS total,
              COALESCE(SUM(t.jumlah), 0)::int AS qty,
              json_agg(json_build_object('nama_barang', s.nama_barang, 'jumlah', t.jumlah, 'harga', t.harga)
                       ORDER BY s.nama_barang) AS items
       FROM transaksi_kasir t JOIN stok s ON s.id = t.stok_id
       WHERE t.penjual_id = $1 AND ${salesFilter} AND t.lat IS NOT NULL AND t.lng IS NOT NULL
       GROUP BY t.waktu, t.lat, t.lng
       ORDER BY t.waktu ASC`,
      values
    );

    // Beberapa pembelian di lokasi yang berdekatan (mis. saat kang lauk mangkal di
    // satu tempat lalu melayani beberapa pembeli) digabung jadi SATU titik. Radius
    // kecil = dianggap tempat yang sama. Tiap titik menyimpan daftar pembeliannya.
    const SALE_CLUSTER_M = 40;
    const saleClusters: Array<{
      lat: number;
      lng: number;
      total: number;
      qty: number;
      pembelian: Array<{ waktu: any; total: number; qty: number; items: any }>;
    }> = [];
    for (const r of salesRes.rows) {
      const lat = Number(r.lat);
      const lng = Number(r.lng);
      const total = Number(r.total);
      const cart = { waktu: r.waktu, total, qty: r.qty, items: r.items };
      let cl = saleClusters.find((k) => haversineKm(k.lat, k.lng, lat, lng) * 1000 <= SALE_CLUSTER_M);
      if (!cl) {
        cl = { lat, lng, total: 0, qty: 0, pembelian: [] };
        saleClusters.push(cl);
      }
      cl.total += total;
      cl.qty += r.qty;
      cl.pembelian.push(cart);
    }

    res.json({
      points,
      totalKm: Number(totalKm.toFixed(2)),
      stops: stopsRes.rows.map((r) => ({
        lat: r.lat,
        lng: r.lng,
        mulai: r.mulai,
        selesai: r.selesai,
        durasiDetik: r.durasi_detik,
      })),
      sales: saleClusters.map((c) => ({
        lat: c.lat,
        lng: c.lng,
        total: c.total,
        qty: c.qty,
        waktuMulai: c.pembelian[0].waktu,
        waktuAkhir: c.pembelian[c.pembelian.length - 1].waktu,
        pembelian: c.pembelian,
      })),
    });
  })
);

export default router;
