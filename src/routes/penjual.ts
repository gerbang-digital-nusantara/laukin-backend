import { Router } from "express";
import bcrypt from "bcryptjs";
import { pool } from "../db";
import { requireAuth } from "../auth";
import { asyncHandler } from "../asyncHandler";

const router = Router();

// Status dianggap online jika masih mengirim lokasi dalam ambang ini (penjual
// mengirim tiap 3 detik). Diperlonggar ke 45 detik agar penjual TIDAK langsung
// dianggap offline saat sesaat pindah aplikasi / layar terkunci / sinyal
// tersendat — mereka baru offline kalau benar-benar berhenti mengirim.
const STALE_THRESHOLD = "45 seconds";

// Public endpoint: only non-sensitive fields for user-app map. Dengan
// ?publik=1, hanya kang lauk yang ditandai publik yang dikembalikan (dipakai
// user-app/pembeli). Tanpa parameter, semua dikembalikan (dipakai admin).
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const onlyPublik = req.query.publik ? "AND p.publik = true" : "";
    const result = await pool.query(
      `SELECT u.id, u.name, p.publik, p.info,
         CASE WHEN p.status = 'online' AND p.last_seen > now() - interval '${STALE_THRESHOLD}'
              THEN 'online' ELSE 'offline' END AS status,
         p.current_lat, p.current_lng, p.last_seen
       FROM users u JOIN penjual_profile p ON p.user_id = u.id
       WHERE u.role = 'penjual' ${onlyPublik}
       ORDER BY status DESC, u.name ASC`
    );
    res.json(result.rows);
  })
);

// Admin: tampilkan/sembunyikan kang lauk dari pembeli (user-app).
router.put(
  "/:id/publik",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const { publik } = req.body;
    if (typeof publik !== "boolean") return res.status(400).json({ error: "publik harus boolean" });
    const result = await pool.query(
      `UPDATE penjual_profile SET publik = $1
       WHERE user_id = (SELECT id FROM users WHERE id = $2 AND role = 'penjual')
       RETURNING publik`,
      [publik, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Akun tidak ditemukan" });
    res.json({ ok: true, publik });
  })
);

// Publik: menu/stok hari ini milik satu kang lauk — untuk ditampilkan ke pembeli
// (nama barang, harga, sisa). Hanya field non-sensitif; dipakai user-app saat
// pembeli mengetuk seorang kang lauk di peta.
router.get(
  "/:id/stok",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id tidak valid" });
    const result = await pool.query(
      `SELECT id, nama_barang, harga, stok_awal, stok_terjual, stok_akhir
       FROM stok WHERE penjual_id = $1 AND tanggal = CURRENT_DATE
       ORDER BY (stok_akhir > 0) DESC, nama_barang ASC`,
      [id]
    );
    res.json(result.rows);
  })
);

// Admin: daftar akun kang lauk lengkap dengan email (tidak dipublikasikan lewat GET / publik).
router.get(
  "/accounts",
  requireAuth("admin"),
  asyncHandler(async (_req, res) => {
    const result = await pool.query(
      `SELECT u.id, u.name, u.email, u.created_at, p.phone, p.publik, p.info,
         CASE WHEN p.status = 'online' AND p.last_seen > now() - interval '${STALE_THRESHOLD}'
              THEN 'online' ELSE 'offline' END AS status,
         p.last_seen
       FROM users u JOIN penjual_profile p ON p.user_id = u.id
       WHERE u.role = 'penjual'
       ORDER BY u.name ASC`
    );
    res.json(result.rows);
  })
);

// Admin: ringkasan harian PER kang lauk (omzet, transaksi, booking, stok) untuk
// tanggal tertentu (default hari ini). Dipakai halaman admin agar langsung
// terlihat siapa yang ada datanya tanpa memilih satu-satu.
router.get(
  "/ringkasan-harian",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const tanggal = typeof req.query.tanggal === "string" && req.query.tanggal ? req.query.tanggal : null;
    const result = await pool.query(
      `SELECT u.id, u.name,
         COALESCE(t.omzet, 0)::numeric AS omzet,
         COALESCE(t.item_terjual, 0)::int AS item_terjual,
         COALESCE(b.booking_count, 0)::int AS booking_count,
         COALESCE(b.booking_menunggu, 0)::int AS booking_menunggu,
         COALESCE(s.stok_items, 0)::int AS stok_items,
         COALESCE(s.stok_akhir_total, 0)::int AS stok_akhir_total
       FROM users u
       LEFT JOIN (
         SELECT penjual_id, SUM(jumlah * harga - potongan) AS omzet, SUM(jumlah) AS item_terjual
         FROM transaksi_kasir WHERE waktu::date = COALESCE($1::date, CURRENT_DATE) GROUP BY penjual_id
       ) t ON t.penjual_id = u.id
       LEFT JOIN (
         SELECT penjual_id, COUNT(*) AS booking_count,
                COUNT(*) FILTER (WHERE status = 'menunggu') AS booking_menunggu
         FROM booking WHERE created_at::date = COALESCE($1::date, CURRENT_DATE) GROUP BY penjual_id
       ) b ON b.penjual_id = u.id
       LEFT JOIN (
         SELECT penjual_id, COUNT(*) AS stok_items, SUM(stok_akhir) AS stok_akhir_total
         FROM stok WHERE tanggal = COALESCE($1::date, CURRENT_DATE) GROUP BY penjual_id
       ) s ON s.penjual_id = u.id
       WHERE u.role = 'penjual'
       ORDER BY u.name ASC`,
      [tanggal]
    );
    res.json(result.rows);
  })
);

// Admin: rename akun kang lauk agar jadi tanda yang lebih jelas.
router.put(
  "/:id/name",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const { name } = req.body;
    if (!name || typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "Nama tidak boleh kosong" });
    }
    const result = await pool.query(
      "UPDATE users SET name = $1 WHERE id = $2 AND role = 'penjual' RETURNING id, name",
      [name.trim(), req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Akun tidak ditemukan" });
    res.json(result.rows[0]);
  })
);

// Admin: ubah nomor HP/WhatsApp kang lauk (boleh dikosongkan untuk menghapus).
router.put(
  "/:id/phone",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const { phone } = req.body;
    const cleaned = typeof phone === "string" ? phone.trim() : "";
    if (cleaned && !/^[0-9+()\s-]{6,20}$/.test(cleaned)) {
      return res.status(400).json({ error: "Nomor HP tidak valid" });
    }
    const result = await pool.query(
      `UPDATE penjual_profile SET phone = $1
       WHERE user_id = (SELECT id FROM users WHERE id = $2 AND role = 'penjual')
       RETURNING user_id`,
      [cleaned || null, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Akun tidak ditemukan" });
    res.json({ ok: true, phone: cleaned || null });
  })
);

// Admin: ganti email akun kang lauk.
router.put(
  "/:id/email",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const { email } = req.body;
    if (!email || typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Email tidak valid" });
    }
    const normalized = email.trim().toLowerCase();
    const existing = await pool.query("SELECT id FROM users WHERE lower(email) = $1 AND id != $2", [
      normalized,
      req.params.id,
    ]);
    if (existing.rowCount) {
      return res.status(409).json({ error: "Email sudah dipakai akun lain" });
    }
    const result = await pool.query(
      "UPDATE users SET email = $1 WHERE id = $2 AND role = 'penjual' RETURNING id, email",
      [normalized, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Akun tidak ditemukan" });
    res.json(result.rows[0]);
  })
);

// Admin: reset password akun kang lauk.
router.post(
  "/:id/reset-password",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const { password } = req.body;
    if (!password || password.length < 6) {
      return res.status(400).json({ error: "Password minimal 6 karakter" });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      "UPDATE users SET password_hash = $1 WHERE id = $2 AND role = 'penjual' RETURNING id",
      [passwordHash, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Akun tidak ditemukan" });
    res.json({ ok: true });
  })
);

// Admin: reset rekap stok & kasir hari ini untuk satu kang lauk (histori hari
// sebelumnya tidak tersentuh). Transaksi kasir & SO ikut terhapus lewat cascade.
router.post(
  "/:id/reset-harian",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      "DELETE FROM stok WHERE penjual_id = $1 AND tanggal = CURRENT_DATE RETURNING id",
      [req.params.id]
    );
    res.json({ ok: true, deleted: result.rowCount });
  })
);

// Admin: hapus akun kang lauk beserta seluruh datanya (stok, transaksi,
// riwayat lokasi — cascade). Konfirmasi berlapis ada di sisi UI.
router.delete(
  "/:id",
  requireAuth("admin"),
  asyncHandler(async (req, res) => {
    const result = await pool.query("DELETE FROM users WHERE id = $1 AND role = 'penjual' RETURNING id", [
      req.params.id,
    ]);
    if (!result.rowCount) return res.status(404).json({ error: "Akun tidak ditemukan" });
    res.json({ ok: true });
  })
);

export default router;
