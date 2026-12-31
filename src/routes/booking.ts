import { Router } from "express";
import { pool } from "../db";
import { requireAuth, AuthedRequest } from "../auth";
import { asyncHandler } from "../asyncHandler";
import { siteHariIni } from "../site";
import { broadcastStok, emitBookingBaru, emitBookingUpdate, emitTransaksi } from "../realtime";
import { sendPushToUsers, getAdminIds } from "../push";
import { kunciBooking, stempelBooking } from "../loyalti";

const router = Router();

interface OrderItem {
  stok_id: number;
  nama_barang: string;
  jumlah: number;
  harga: number;
}

// PUBLIK — pembeli (user-app) membuat pesanan booking ke seorang kang lauk. Stok
// BELUM dipotong di sini; hanya dipesan. Kang lauk memverifikasi pembayaran di
// alat QRIS lalu menekan "Pesanan sudah disiapkan" yang memotong stok. Harga &
// nama diambil dari DB (bukan input klien) supaya tidak bisa dimanipulasi.
router.post(
  "/",
  asyncHandler(async (req, res) => {
    const { penjual_id, items, catatan_pembeli, nama_pembeli, telepon_pembeli } = req.body;
    const list: Array<{ stok_id: number; jumlah: number }> = Array.isArray(items) ? items : [];
    if (
      !penjual_id ||
      list.length === 0 ||
      list.some((it) => !Number.isInteger(it?.stok_id) || !Number.isInteger(it?.jumlah) || it.jumlah <= 0)
    ) {
      return res.status(400).json({ error: "penjual_id dan minimal 1 item (stok_id, jumlah) wajib diisi" });
    }
    const nama = typeof nama_pembeli === "string" ? nama_pembeli.trim().slice(0, 60) : "";
    const telepon = typeof telepon_pembeli === "string" ? telepon_pembeli.trim().slice(0, 25) : "";
    if (!nama || !telepon) {
      return res.status(400).json({ error: "Nama & nomor telepon pembeli wajib diisi" });
    }

    const ids = list.map((it) => it.stok_id);
    const stokRes = await pool.query(
      `SELECT id, nama_barang, harga, stok_akhir FROM stok
       WHERE penjual_id = $1 AND tanggal = CURRENT_DATE AND id = ANY($2::int[])`,
      [penjual_id, ids]
    );
    const stokMap = new Map(stokRes.rows.map((s: any) => [s.id, s]));

    const orderItems: OrderItem[] = [];
    let total = 0;
    for (const it of list) {
      const s = stokMap.get(it.stok_id);
      if (!s) return res.status(400).json({ error: "Sebagian barang sudah tidak tersedia. Muat ulang menu." });
      if (s.stok_akhir < it.jumlah) {
        return res.status(400).json({ error: `Stok ${s.nama_barang} tinggal ${s.stok_akhir}.` });
      }
      const harga = Number(s.harga);
      orderItems.push({ stok_id: it.stok_id, nama_barang: s.nama_barang, jumlah: it.jumlah, harga });
      total += harga * it.jumlah;
    }

    const catatan = typeof catatan_pembeli === "string" ? catatan_pembeli.trim().slice(0, 120) : "";
    const result = await pool.query(
      `INSERT INTO booking (penjual_id, items, total, status, catatan_pembeli, nama_pembeli, telepon_pembeli)
       VALUES ($1, $2, $3, 'menunggu', $4, $5, $6) RETURNING *`,
      [penjual_id, JSON.stringify(orderItems), total, catatan || null, nama, telepon]
    );
    const booking = result.rows[0];
    emitBookingBaru(Number(penjual_id));

    // Push HP (FCM) — tetap masuk walau app ditutup. Fire-and-forget.
    sendPushToUsers(
      [Number(penjual_id)],
      "Pesanan booking baru",
      "Ada pembeli memesan. Cek pembayaran di alat QRIS Anda.",
      { type: "booking" }
    );
    getAdminIds()
      .then((admins) => {
        if (admins.length) {
          sendPushToUsers(admins, "Booking baru", "Ada pesanan booking baru dari kang lauk.", { type: "booking" });
        }
      })
      .catch(() => {});

    // QR efektif kang lauk ini (QR sendiri kalau ada, kalau tidak QR global) —
    // dikirim langsung supaya pembeli bisa membayar tanpa request tambahan.
    const qrRes = await pool.query(
      `SELECT value FROM settings WHERE key IN ($1, 'qr_pembayaran')
       ORDER BY (key = $1) DESC LIMIT 1`,
      [`qr_pembayaran_${Number(penjual_id)}`]
    );
    res.status(201).json({ booking, qr: qrRes.rows[0]?.value ?? null });
  })
);

// Daftar booking. Penjual: miliknya, default hari ini. Admin: bisa filter
// penjualId & tanggal (riwayat harian tersimpan).
router.get(
  "/",
  requireAuth("penjual", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { penjualId, tanggal, status } = req.query;
    const target = req.user!.role === "admin" ? penjualId : req.user!.id;
    const conditions: string[] = [];
    const values: any[] = [];
    if (target) {
      values.push(target);
      conditions.push(`b.penjual_id = $${values.length}`);
    }
    if ((req.user!.role === "penjual" && !tanggal) || tanggal === "today") {
      conditions.push(`b.created_at::date = CURRENT_DATE`);
    } else if (tanggal) {
      values.push(tanggal);
      conditions.push(`b.created_at::date = $${values.length}`);
    }
    if (status) {
      values.push(status);
      conditions.push(`b.status = $${values.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await pool.query(
      `SELECT b.id, b.penjual_id, b.items, b.total, b.status, b.catatan_pembeli,
              b.nama_pembeli, b.telepon_pembeli, b.created_at, b.prepared_at, u.name AS penjual_nama
       FROM booking b JOIN users u ON u.id = b.penjual_id
       ${where} ORDER BY b.created_at DESC LIMIT 300`,
      values
    );
    res.json(result.rows);
  })
);

// Kang lauk menandai pesanan SUDAH DISIAPKAN → memotong stok secara atomik dan
// mencatatnya sebagai transaksi kasir (masuk omzet/rekap), lalu status jadi
// 'disiapkan'. Ini titik satu-satunya stok berkurang dari booking.
router.post(
  "/:id/siapkan",
  requireAuth("penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const bRes = await client.query("SELECT * FROM booking WHERE id = $1 FOR UPDATE", [req.params.id]);
      const booking = bRes.rows[0];
      if (!booking) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Booking tidak ditemukan" });
      }
      if (booking.penjual_id !== req.user!.id) {
        await client.query("ROLLBACK");
        return res.status(403).json({ error: "Bukan pesanan Anda" });
      }
      if (booking.status !== "menunggu") {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Pesanan sudah diproses" });
      }
      // Posisi kang lauk saat menyiapkan pesanan → distempel ke transaksi kasir,
      // agar penjualan booking juga muncul sebagai titik di peta rute admin.
      const locRes = await client.query(
        "SELECT current_lat, current_lng FROM penjual_profile WHERE user_id = $1",
        [req.user!.id]
      );
      const curLat = locRes.rows[0]?.current_lat ?? null;
      const curLng = locRes.rows[0]?.current_lng ?? null;
      const site = await siteHariIni(client, req.user!.id);
      const items = booking.items as OrderItem[];
      const trxList: Array<{ nama_barang: string; jumlah: number; harga: number }> = [];
      for (const it of items) {
        const sRes = await client.query("SELECT * FROM stok WHERE id = $1 AND penjual_id = $2 FOR UPDATE", [
          it.stok_id,
          req.user!.id,
        ]);
        const stok = sRes.rows[0];
        if (!stok) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: `Barang ${it.nama_barang} sudah tidak ada. Batalkan pesanan.` });
        }
        if (stok.stok_akhir < it.jumlah) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: `Stok ${stok.nama_barang} tinggal ${stok.stok_akhir}, tidak cukup.` });
        }
        await client.query(
          `UPDATE stok SET stok_terjual = stok_terjual + $1, stok_akhir = stok_akhir - $1 WHERE id = $2`,
          [it.jumlah, it.stok_id]
        );
        await client.query(
          "INSERT INTO transaksi_kasir (penjual_id, stok_id, jumlah, harga, lat, lng, kunci, site) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
          [req.user!.id, it.stok_id, it.jumlah, stok.harga, curLat, curLng, kunciBooking(booking.id), site]
        );
        trxList.push({ nama_barang: stok.nama_barang, jumlah: it.jumlah, harga: Number(stok.harga) });
      }
      await client.query("UPDATE booking SET status = 'disiapkan', prepared_at = now() WHERE id = $1", [booking.id]);
      await client.query("COMMIT");
      broadcastStok(req.user!.id);
      emitBookingUpdate(req.user!.id);
      stempelBooking(booking, req.user!.id);
      emitTransaksi({
        penjualId: req.user!.id,
        penjualName: req.user!.name,
        items: trxList,
        total: trxList.reduce((s, t) => s + t.jumlah * t.harga, 0),
      });
      res.json({ ok: true });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  })
);

// Kang lauk membatalkan pesanan yang belum disiapkan (mis. pembeli tidak jadi
// bayar). Tidak menyentuh stok.
router.post(
  "/:id/batal",
  requireAuth("penjual"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const result = await pool.query(
      "UPDATE booking SET status = 'batal' WHERE id = $1 AND penjual_id = $2 AND status = 'menunggu' RETURNING id",
      [req.params.id, req.user!.id]
    );
    if (!result.rowCount) return res.status(400).json({ error: "Pesanan tidak bisa dibatalkan" });
    emitBookingUpdate(req.user!.id);
    res.json({ ok: true });
  })
);

export default router;
