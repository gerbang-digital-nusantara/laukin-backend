import { createHash } from "crypto";
import { Router, Request, Response } from "express";
import { pool } from "../db";
import { requireAuth, AuthedRequest } from "../auth";
import { asyncHandler } from "../asyncHandler";
import { broadcastStok } from "../realtime";
import {
  ambilAturan,
  barangTransaksi,
  buatKode,
  catatBelanja,
  denganMember,
  GalatLoyalti,
  hanguskanSemua,
  hitungBelanja,
  hitungStempel,
  jelaskanAturan,
  kembalikanStokHadiah,
  rapikanAturan,
  rapikanTelepon,
  saldoMember,
  samarkanTelepon,
  sebutBarang,
  SUMBER_HADIAH,
  tukarHadiah,
} from "../loyalti";
import type { Aturan, HasilStempel } from "../loyalti";

const router = Router();

// GalatLoyalti = penolakan yang pesannya memang untuk pengguna.
const tangani = (fn: (req: AuthedRequest, res: Response) => Promise<unknown>) =>
  asyncHandler(async (req, res) => {
    try {
      await fn(req as AuthedRequest, res);
    } catch (err) {
      if (!(err instanceof GalatLoyalti)) throw err;
      res.status(err.status).json({ ...err.data, error: err.message });
    }
  });

const teks = (v: unknown, maks: number) => (typeof v === "string" ? v.trim().slice(0, maks) : "");

function wajibKunci(v: unknown): string {
  if (typeof v !== "string" || !v || v.length > 64) throw new GalatLoyalti(400, "kunci wajib diisi");
  return v;
}

function wajibId(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 2147483647) throw new GalatLoyalti(400, "id tidak valid");
  return n;
}

function pastikanAktif(a: Aturan) {
  if (!a.aktif) throw new GalatLoyalti(403, "Program kartu sedang tidak aktif");
}

async function daftarHadiah(semua = false) {
  const r = await pool.query(
    `SELECT h.id, h.nama, h.stempel, h.nilai::float8 AS nilai, h.aktif, h.sumber, h.barang, h.jumlah, h.dapat,
            '/loyalti/hadiah/' || h.id || '/gambar?v=' || g.versi AS gambar
     FROM loyalti_hadiah h LEFT JOIN loyalti_gambar g ON g.hadiah_id = h.id
     ${semua ? "" : "WHERE h.aktif"} ORDER BY h.stempel, h.id`
  );
  return r.rows;
}

// `dapat` = yang diterima pembeli; kalau admin tidak menulisnya, disusun dari produknya.
const hadiahPublik = async () =>
  (await daftarHadiah()).map(({ id, nama, stempel, dapat, barang, jumlah, gambar }) => ({
    id,
    nama,
    stempel,
    dapat: dapat ?? (barang ? `Gratis ${jumlah > 1 ? `${jumlah} ` : ""}${barang}` : null),
    gambar,
  }));

// ---------------------------------------------------------------- PEMBELI (publik)

// Formulir pendaftaran terbuka untuk umum, jadi dibatasi per alamat IP. Entri
// TERAKHIR X-Forwarded-For ditulis oleh proxy kita sendiri (tidak bisa dipalsukan).
const JENDELA_MS = 10 * 60 * 1000;
const MAKS_DAFTAR = 30;
const pendaftar = new Map<string, number[]>();
function batasiPendaftaran(req: Request) {
  const ip = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()!.trim() || req.ip || "?";
  const kini = Date.now();
  if (pendaftar.size > 5000) {
    for (const [k, w] of pendaftar) if (kini - w[w.length - 1] > JENDELA_MS) pendaftar.delete(k);
  }
  const waktu = (pendaftar.get(ip) ?? []).filter((t) => kini - t < JENDELA_MS);
  if (waktu.length >= MAKS_DAFTAR) throw new GalatLoyalti(429, "Terlalu banyak pendaftaran. Coba lagi beberapa menit lagi.");
  pendaftar.set(ip, [...waktu, kini]);
}

async function daftarkan(a: Aturan, namaMentah: unknown, teleponMentah: unknown, olehId: number | null) {
  const nama = teks(namaMentah, 60);
  const telepon = rapikanTelepon(teleponMentah);
  if (!nama) throw new GalatLoyalti(400, "Nama wajib diisi");
  if (!telepon) throw new GalatLoyalti(400, "Nomor WhatsApp tidak valid. Contoh: 081234567890");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `INSERT INTO loyalti_member (kode, nama, telepon, didaftarkan_oleh) VALUES ($1, $2, $3, $4)
       ON CONFLICT (telepon) DO NOTHING RETURNING *`,
      [buatKode(), nama, telepon, olehId]
    );
    const member = r.rows[0];
    if (!member) throw new GalatLoyalti(409, "Nomor ini sudah punya kartu", { sudah_terdaftar: true });
    if (a.bonus_daftar) {
      await client.query(
        "INSERT INTO loyalti_mutasi (member_id, tipe, stempel, keterangan, oleh_id) VALUES ($1, 'bonus', $2, 'Bonus pendaftaran', $3)",
        [member.id, a.bonus_daftar, olehId]
      );
    }
    await client.query("COMMIT");
    return { id: member.id as number, kode: member.kode as string, nama, telepon, saldo: a.bonus_daftar };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

router.get(
  "/info",
  tangani(async (_req, res) => {
    const a = await ambilAturan();
    if (!a.aktif) return res.json({ aktif: false });
    res.json({
      aktif: true,
      nama_program: a.nama_program,
      aturan: jelaskanAturan(a),
      syarat: a.syarat,
      hadiah: await hadiahPublik(),
    });
  })
);

router.get(
  "/hadiah/:id/gambar",
  tangani(async (req, res) => {
    const r = await pool.query("SELECT jenis, isi, versi FROM loyalti_gambar WHERE hadiah_id = $1", [wajibId(req.params.id)]);
    const g = r.rows[0];
    if (!g) throw new GalatLoyalti(404, "Gambar tidak ditemukan");
    res.set({
      "Content-Type": g.jenis,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": req.query.v === g.versi ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.send(Buffer.from(g.isi));
  })
);

router.post(
  "/daftar",
  tangani(async (req, res) => {
    const a = await ambilAturan();
    pastikanAktif(a);
    batasiPendaftaran(req);
    const m = await daftarkan(a, req.body.nama, req.body.telepon, null);
    res.status(201).json({ kode: m.kode });
  })
);

router.get(
  "/kartu/:kode",
  tangani(async (req, res) => {
    const c = await pool.query("SELECT id FROM loyalti_member WHERE kode = $1", [req.params.kode]);
    if (!c.rows[0]) throw new GalatLoyalti(404, "Kartu tidak ditemukan");
    const isi = await denganMember(c.rows[0].id, async (client, m, a) => {
      const riwayat = await client.query(
        `SELECT id, tipe, stempel, nominal::float8 AS nominal, tempat, keterangan, created_at FROM loyalti_mutasi
         WHERE member_id = $1 AND NOT dibatalkan ORDER BY id DESC LIMIT 30`,
        [m.id]
      );
      const akhir = await client.query(
        `SELECT GREATEST(MAX(created_at), $2::timestamptz) + make_interval(days => $3::int) AS t FROM loyalti_mutasi
         WHERE member_id = $1 AND NOT dibatalkan AND stempel > 0`,
        [m.id, a.hangus_sejak, a.hangus_hari]
      );
      const saldo = await saldoMember(client, m.id);
      return {
        nama: m.nama,
        telepon: samarkanTelepon(m.telepon),
        aktif: m.aktif,
        program_aktif: a.aktif,
        nama_program: a.nama_program,
        aturan: jelaskanAturan(a),
        syarat: a.syarat,
        saldo: Math.max(0, saldo),
        hangus_pada: a.aktif && a.hangus_hari && a.hangus_sejak && saldo > 0 ? akhir.rows[0].t : null,
        riwayat: riwayat.rows,
      };
    });
    res.json({ ...isi, hadiah: await hadiahPublik() });
  })
);

const UMUR_STRUK_JAM = 24;

async function strukUntukPembeli(kunci: string) {
  const trx = await barangTransaksi(pool, kunci);
  if (!trx) throw new GalatLoyalti(404, "Struk ini tidak ditemukan atau sudah dibatalkan");
  if (trx.umurJam > UMUR_STRUK_JAM) throw new GalatLoyalti(410, "QR struk ini sudah kedaluwarsa");
  return trx;
}

// Pembeli memindai QR di struk kang lauk: berapa stempel yang menunggunya?
router.get(
  "/klaim/:kunci",
  tangani(async (req, res) => {
    const a = await ambilAturan();
    pastikanAktif(a);
    const trx = await strukUntukPembeli(wajibKunci(req.params.kunci));
    const pakai = await pool.query("SELECT 1 FROM loyalti_mutasi WHERE kunci = $1 AND NOT dibatalkan", [req.params.kunci]);
    res.json({ stempel: hitungStempel(a, hitungBelanja(a, trx.barang)), sudah_diambil: !!pakai.rowCount });
  })
);

// Dengan `kode` (kartu di HP ini) atau `telepon` (kartunya ada di HP lain).
// Jalur telepon sengaja tidak mengembalikan kode/isi kartu.
router.post(
  "/klaim",
  tangani(async (req, res) => {
    const aturan = await ambilAturan();
    pastikanAktif(aturan);
    const kunci = wajibKunci(req.body.kunci);
    await strukUntukPembeli(kunci);
    const lewatKode = typeof req.body.kode === "string";
    const c = await pool.query(
      `SELECT id FROM loyalti_member WHERE ${lewatKode ? "kode" : "telepon"} = $1`,
      [lewatKode ? req.body.kode : rapikanTelepon(req.body.telepon)]
    );
    if (!c.rows[0]) throw new GalatLoyalti(404, "Kartu tidak ditemukan");
    try {
      // Tempat dititipkan di QR oleh HP kang lauk; hanya yang ada di daftar admin.
      const tempat = aturan.tempat.find((t) => t === req.body.tempat) ?? null;
      const h = await stempelKasir(c.rows[0].id, kunci, null, tempat);
      res.json(lewatKode ? h : { stempel: h.stempel, ulang: h.ulang });
    } catch (err) {
      // Jangan sebut nama pemilik kartu lain ke orang umum.
      if (err instanceof GalatLoyalti && err.data.sudah_dipakai) {
        throw new GalatLoyalti(409, "Stempel dari struk ini sudah diambil", { sudah_dipakai: true });
      }
      throw err;
    }
  })
);

// ------------------------------------------------------------- KANG LAUK & ADMIN

async function stempelKasir(
  memberId: number,
  kunci: string,
  kang: { id: number } | null,
  tempat: string | null
): Promise<HasilStempel> {
  try {
    return await denganMember(memberId, async (client, member, a) => {
      pastikanAktif(a);
      const trx = await barangTransaksi(client, kunci, { penjualId: kang?.id, kunciBaris: true });
      if (!trx) throw new GalatLoyalti(404, "Transaksi tidak ditemukan atau sudah dibatalkan");
      if (kang && !trx.hariIni) throw new GalatLoyalti(400, "Stempel hanya bisa diberikan pada hari yang sama");
      return catatBelanja(client, member, a, {
        kunci,
        belanja: hitungBelanja(a, trx.barang),
        keterangan: sebutBarang(trx.barang),
        tempat,
        penjualId: trx.penjualId,
        olehId: kang?.id ?? null,
      });
    });
  } catch (err) {
    throw bentrokKunci(err);
  }
}

// Dua kartu berebut transaksi yang sama persis bersamaan → yang kalah ditolak
// oleh indeks unik.
function bentrokKunci(err: unknown) {
  const e = err as { code?: string; constraint?: string };
  return e?.code === "23505" && e.constraint === "uq_loyalti_mutasi_kunci"
    ? new GalatLoyalti(409, "Transaksi ini sudah dipakai kartu lain", { sudah_dipakai: true })
    : err;
}

// Kang lauk hanya boleh membatalkan stempel & penukaran pada jualannya sendiri hari
// ini, termasuk yang dipindai langsung oleh pembeli.
const milikSendiriHariIni = (p: string) =>
  `(m.penjual_id = ${p} AND m.tipe IN ('beli', 'tukar') AND m.created_at::date = CURRENT_DATE)`;

const duaPeran = requireAuth("penjual", "admin");
const admin = requireAuth("admin");

router.get(
  "/aturan",
  duaPeran,
  tangani(async (req, res) => {
    const a = await ambilAturan();
    res.json({ ...a, penjelasan: jelaskanAturan(a), hadiah: await daftarHadiah(req.user!.role === "admin") });
  })
);

router.put(
  "/aturan",
  admin,
  tangani(async (req, res) => {
    const a = rapikanAturan(await ambilAturan(), req.body ?? {});
    if (a.aktif && (await daftarHadiah()).length === 0) {
      throw new GalatLoyalti(400, "Tambahkan minimal satu hadiah dulu sebelum program dinyalakan");
    }
    await pool.query(
      "INSERT INTO settings (key, value) VALUES ('loyalti', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
      [JSON.stringify(a)]
    );
    res.json({ ...a, penjelasan: jelaskanAturan(a), hadiah: await daftarHadiah(true) });
  })
);

// Saran nama untuk pilihan "barang yang dihitung".
router.get(
  "/nama-barang",
  admin,
  tangani(async (_req, res) => {
    const r = await pool.query(
      `SELECT MIN(nama_barang) AS nama FROM stok GROUP BY lower(trim(nama_barang)) ORDER BY MAX(tanggal) DESC, 1 LIMIT 200`
    );
    res.json(r.rows.map((x) => x.nama));
  })
);

function isiHadiah(b: any) {
  const nama = teks(b?.nama, 80);
  const stempel = Number(b?.stempel);
  const nilai = Number(b?.nilai ?? 0);
  if (!nama) throw new GalatLoyalti(400, "Nama hadiah wajib diisi");
  if (!Number.isInteger(stempel) || stempel < 1 || stempel > 1000) {
    throw new GalatLoyalti(400, "Jumlah stempel hadiah harus 1–1.000");
  }
  if (!Number.isFinite(nilai) || nilai < 0 || nilai > 1e9) throw new GalatLoyalti(400, "Nilai hadiah tidak valid");
  const dapat = teks(b?.dapat, 120) || null;
  const sumber = SUMBER_HADIAH.find((s) => s === (b?.sumber ?? "bebas"));
  if (!sumber) throw new GalatLoyalti(400, "Sumber hadiah tidak valid");
  if (sumber === "bebas") return [nama, stempel, nilai, b?.aktif !== false, sumber, null, 1, dapat];
  const barang = teks(b?.barang, 80);
  const jumlah = Number(b?.jumlah ?? 1);
  if (!barang) throw new GalatLoyalti(400, "Pilih produk yang dijadikan hadiah");
  if (!Number.isInteger(jumlah) || jumlah < 1 || jumlah > 1000) {
    throw new GalatLoyalti(400, "Jumlah produk per hadiah harus 1–1.000");
  }
  return [nama, stempel, nilai, b?.aktif !== false, sumber, barang, jumlah, dapat];
}

// Nginx di depan server menolak kiriman di atas 1 MB, dan data URL sepertiga lebih
// besar dari gambarnya. Web mengecilkan gambar sebelum mengirim.
const MAKS_GAMBAR = 600 * 1024;

// undefined = gambar lama tidak diubah, null = dihapus.
function isiGambar(v: unknown): { jenis: string; isi: Buffer; versi: string } | null | undefined {
  if (v === undefined || v === null) return v;
  const cocok = typeof v === "string" ? /^data:image\/[a-z]+;base64,([A-Za-z0-9+/]+=*)$/.exec(v) : null;
  if (!cocok) throw new GalatLoyalti(400, "Gambar tidak valid");
  const isi = Buffer.from(cocok[1], "base64");
  if (isi.length > MAKS_GAMBAR) throw new GalatLoyalti(400, "Gambar terlalu besar, maksimal 600 KB");
  // Jenisnya ditentukan dari isi berkas, bukan dari pengakuan pengirim.
  const jenis = isi.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
    ? "image/jpeg"
    : isi.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    ? "image/png"
    : isi.toString("latin1", 0, 4) === "RIFF" && isi.toString("latin1", 8, 12) === "WEBP"
    ? "image/webp"
    : null;
  if (!jenis) throw new GalatLoyalti(400, "Gambar harus JPG, PNG, atau WebP");
  return { jenis, isi, versi: createHash("sha256").update(isi).digest("hex").slice(0, 12) };
}

async function simpanHadiah(id: number | null, b: any) {
  const kolom = isiHadiah(b);
  const gambar = isiGambar(b?.gambar);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r =
      id === null
        ? await client.query(
            `INSERT INTO loyalti_hadiah (nama, stempel, nilai, aktif, sumber, barang, jumlah, dapat)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
            kolom
          )
        : await client.query(
            `UPDATE loyalti_hadiah SET nama = $1, stempel = $2, nilai = $3, aktif = $4, sumber = $5, barang = $6, jumlah = $7,
                    dapat = $8
             WHERE id = $9 RETURNING id`,
            [...kolom, id]
          );
    if (!r.rows[0]) throw new GalatLoyalti(404, "Hadiah tidak ditemukan");
    if (gambar) {
      await client.query(
        `INSERT INTO loyalti_gambar (hadiah_id, jenis, isi, versi) VALUES ($1, $2, $3, $4)
         ON CONFLICT (hadiah_id) DO UPDATE SET jenis = EXCLUDED.jenis, isi = EXCLUDED.isi, versi = EXCLUDED.versi`,
        [r.rows[0].id, gambar.jenis, gambar.isi, gambar.versi]
      );
    } else if (gambar === null) {
      await client.query("DELETE FROM loyalti_gambar WHERE hadiah_id = $1", [r.rows[0].id]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// Sisa barang untuk tiap hadiah yang memotong stok, per kang lauk, dan isi stok
// khusus hadiah. Kang lauk hanya melihat miliknya.
async function stokHadiah(penjualId: number | null) {
  const [hadiah, khusus] = await Promise.all([
    pool.query(
      `SELECT h.id AS hadiah_id, u.id AS penjual_id, u.name AS penjual,
              COALESCE(CASE h.sumber
                WHEN 'jualan' THEN (SELECT MAX(s.stok_akhir) FROM stok s WHERE s.penjual_id = u.id
                  AND s.tanggal = CURRENT_DATE AND lower(trim(s.nama_barang)) = lower(h.barang))
                ELSE (SELECT k.sisa FROM loyalti_stok k WHERE k.penjual_id = u.id AND lower(k.barang) = lower(h.barang))
              END, 0)::int AS sisa
       FROM loyalti_hadiah h CROSS JOIN users u
       WHERE h.sumber <> 'bebas' AND u.role = 'penjual' AND ($1::int IS NULL OR u.id = $1)
       ORDER BY u.name, h.id`,
      [penjualId]
    ),
    pool.query(
      `SELECT k.penjual_id, u.name AS penjual, k.barang, k.sisa FROM loyalti_stok k JOIN users u ON u.id = k.penjual_id
       WHERE k.sisa > 0 AND ($1::int IS NULL OR u.id = $1) ORDER BY u.name, k.barang`,
      [penjualId]
    ),
  ]);
  return { hadiah: hadiah.rows, khusus: khusus.rows };
}

router.get(
  "/stok-hadiah",
  duaPeran,
  tangani(async (req, res) => {
    res.json(await stokHadiah(req.user!.role === "admin" ? null : req.user!.id));
  })
);

// Admin mengisi (ubah > 0) atau mengurangi (ubah < 0) stok khusus hadiah seorang kang
// lauk. Dengan `jualan`, barangnya dipindah dari/ke stok jualannya hari ini.
router.post(
  "/stok-hadiah",
  admin,
  tangani(async (req, res) => {
    const penjualId = wajibId(req.body.penjual_id);
    const barang = teks(req.body.barang, 80);
    const ubah = Number(req.body.ubah);
    const jualan = req.body.jualan === true;
    if (!barang) throw new GalatLoyalti(400, "Pilih produknya dulu");
    if (!Number.isInteger(ubah) || ubah === 0 || Math.abs(ubah) > 10000) {
      throw new GalatLoyalti(400, "Jumlah harus bilangan bulat, minimal 1");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ada = await client.query("SELECT 1 FROM users WHERE id = $1 AND role = 'penjual'", [penjualId]);
      if (!ada.rowCount) throw new GalatLoyalti(404, "Kang lauk tidak ditemukan");
      if (jualan) {
        const r = await client.query(
          `UPDATE stok SET stok_awal = stok_awal - $3, stok_akhir = stok_akhir - $3
           WHERE stok_akhir >= $3 AND id = (
             SELECT id FROM stok WHERE penjual_id = $1 AND tanggal = CURRENT_DATE AND lower(trim(nama_barang)) = lower($2)
             ORDER BY stok_akhir DESC, id LIMIT 1)`,
          [penjualId, barang, ubah]
        );
        if (!r.rowCount) {
          throw new GalatLoyalti(
            400,
            ubah > 0 ? `Stok jualan ${barang} hari ini tidak cukup` : `${barang} tidak ada di stok jualan hari ini`
          );
        }
      }
      if (ubah > 0) {
        await client.query(
          `INSERT INTO loyalti_stok (penjual_id, barang, sisa) VALUES ($1, $2, $3)
           ON CONFLICT (penjual_id, lower(barang)) DO UPDATE SET sisa = loyalti_stok.sisa + EXCLUDED.sisa`,
          [penjualId, barang, ubah]
        );
      } else {
        const r = await client.query(
          "UPDATE loyalti_stok SET sisa = sisa + $3 WHERE penjual_id = $1 AND lower(barang) = lower($2) AND sisa + $3 >= 0",
          [penjualId, barang, ubah]
        );
        if (!r.rowCount) throw new GalatLoyalti(400, `Stok khusus hadiah ${barang} tidak sebanyak itu`);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    if (jualan) broadcastStok(penjualId);
    res.json(await stokHadiah(null));
  })
);

router.post(
  "/hadiah",
  admin,
  tangani(async (req, res) => {
    await simpanHadiah(null, req.body);
    res.status(201).json(await daftarHadiah(true));
  })
);

router.put(
  "/hadiah/:id",
  admin,
  tangani(async (req, res) => {
    await simpanHadiah(wajibId(req.params.id), req.body);
    res.json(await daftarHadiah(true));
  })
);

router.delete(
  "/hadiah/:id",
  admin,
  tangani(async (req, res) => {
    await pool.query("DELETE FROM loyalti_hadiah WHERE id = $1", [wajibId(req.params.id)]);
    res.json(await daftarHadiah(true));
  })
);

// Kang lauk mencari per nama/nomor (nomornya disamarkan, paling banyak 8 hasil);
// admin mendapat semuanya lengkap dengan ringkasan belanja.
router.get(
  "/member",
  duaPeran,
  tangani(async (req, res) => {
    if (req.user!.role === "admin") {
      await hanguskanSemua();
      const r = await pool.query(
        `SELECT b.id, b.kode, b.nama, b.telepon, b.catatan, b.aktif, b.created_at,
                COALESCE(SUM(m.stempel), 0)::int AS saldo,
                COUNT(m.id) FILTER (WHERE m.tipe = 'beli')::int AS belanja,
                COALESCE(SUM(m.nominal) FILTER (WHERE m.tipe = 'beli'), 0)::float8 AS total,
                COUNT(m.id) FILTER (WHERE m.tipe = 'tukar')::int AS hadiah,
                MAX(m.created_at) FILTER (WHERE m.tipe = 'beli') AS terakhir
         FROM loyalti_member b LEFT JOIN loyalti_mutasi m ON m.member_id = b.id AND NOT m.dibatalkan
         GROUP BY b.id ORDER BY GREATEST(b.created_at, MAX(m.created_at)) DESC LIMIT 5000`
      );
      return res.json(r.rows);
    }
    const q = teks(req.query.q, 60);
    const angkaQ = q.replace(/\D/g, "");
    const digit = angkaQ.replace(/^(0|62)/, "");
    const berupaNomor = /^[\d\s+()-]+$/.test(q);
    const kolom = `b.id, b.nama, b.telepon, b.aktif,
              (SELECT COALESCE(SUM(stempel), 0)::int FROM loyalti_mutasi WHERE member_id = b.id AND NOT dibatalkan) AS saldo`;
    const kirim = (baris: { telepon: string }[]) =>
      res.json(baris.map((m) => ({ ...m, telepon: samarkanTelepon(m.telepon) })));
    // Tanpa kata kunci: yang terakhir mendaftar atau belanja, untuk halaman Member.
    if (!q) {
      const baru = await pool.query(
        `SELECT ${kolom} FROM loyalti_member b WHERE b.aktif
         ORDER BY GREATEST(b.created_at, (SELECT MAX(created_at) FROM loyalti_mutasi WHERE member_id = b.id AND NOT dibatalkan)) DESC
         LIMIT 20`
      );
      return kirim(baru.rows);
    }
    if (berupaNomor ? angkaQ.length < 4 || digit.length < 3 : q.length < 3) return res.json([]);
    const r = await pool.query(
      `SELECT ${kolom}
       FROM loyalti_member b
       WHERE CASE WHEN $1 THEN position($2 in b.telepon) > 0 ELSE position(lower($3) in lower(b.nama)) > 0 END
       ORDER BY b.aktif DESC, b.nama LIMIT 8`,
      [berupaNomor, digit, q]
    );
    kirim(r.rows);
  })
);

router.post(
  "/member",
  duaPeran,
  tangani(async (req, res) => {
    const a = await ambilAturan();
    if (req.user!.role === "penjual") pastikanAktif(a);
    const m = await daftarkan(a, req.body.nama, req.body.telepon, req.user!.id);
    res.status(201).json({ ...m, link: `${a.url_kartu}/kartu/${m.kode}` });
  })
);

router.get(
  "/member/:id",
  duaPeran,
  tangani(async (req, res) => {
    const adm = req.user!.role === "admin";
    const isi = await denganMember(wajibId(req.params.id), async (client, m, a) => {
      const riwayat = await client.query(
        `SELECT m.id, m.tipe, m.stempel, m.nominal::float8 AS nominal, m.tempat, m.keterangan, m.dibatalkan, m.created_at,
                p.name AS penjual, o.name AS oleh,
                (NOT m.dibatalkan AND m.tipe <> 'hangus' AND ($2 OR ${milikSendiriHariIni("$4")})) AS bisa_batal
         FROM loyalti_mutasi m LEFT JOIN users p ON p.id = m.penjual_id LEFT JOIN users o ON o.id = m.oleh_id
         WHERE m.member_id = $1 AND ($2 OR NOT m.dibatalkan) ORDER BY m.id DESC LIMIT $3`,
        [m.id, adm, adm ? 200 : 10, req.user!.id]
      );
      const dasar = { id: m.id, nama: m.nama, aktif: m.aktif, saldo: await saldoMember(client, m.id), riwayat: riwayat.rows };
      return adm
        ? { ...dasar, telepon: m.telepon, catatan: m.catatan, created_at: m.created_at, link: `${a.url_kartu}/kartu/${m.kode}` }
        : { ...dasar, telepon: samarkanTelepon(m.telepon) };
    });
    res.json(isi);
  })
);

// Pembeli lupa link kartunya. Daftar & detail kang lauk tetap menyamarkan nomor;
// nomor lengkap dan link hanya keluar saat kang lauk memang mau mengirimnya.
router.get(
  "/member/:id/link",
  duaPeran,
  tangani(async (req, res) => {
    const a = await ambilAturan();
    const r = await pool.query("SELECT nama, telepon, kode FROM loyalti_member WHERE id = $1", [wajibId(req.params.id)]);
    const m = r.rows[0];
    if (!m) throw new GalatLoyalti(404, "Member tidak ditemukan");
    res.json({ nama: m.nama, telepon: m.telepon, link: `${a.url_kartu}/kartu/${m.kode}` });
  })
);

router.put(
  "/member/:id",
  admin,
  tangani(async (req, res) => {
    const nama = teks(req.body.nama, 60);
    const telepon = rapikanTelepon(req.body.telepon);
    if (!nama) throw new GalatLoyalti(400, "Nama wajib diisi");
    if (!telepon) throw new GalatLoyalti(400, "Nomor WhatsApp tidak valid. Contoh: 081234567890");
    try {
      const r = await pool.query(
        "UPDATE loyalti_member SET nama = $1, telepon = $2, catatan = $3, aktif = $4 WHERE id = $5",
        [nama, telepon, teks(req.body.catatan, 300) || null, req.body.aktif !== false, wajibId(req.params.id)]
      );
      if (!r.rowCount) throw new GalatLoyalti(404, "Member tidak ditemukan");
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new GalatLoyalti(409, "Nomor ini dipakai member lain");
      throw err;
    }
    res.json({ ok: true });
  })
);

router.delete(
  "/member/:id",
  admin,
  tangani(async (req, res) => {
    const r = await pool.query("DELETE FROM loyalti_member WHERE id = $1", [wajibId(req.params.id)]);
    if (!r.rowCount) throw new GalatLoyalti(404, "Member tidak ditemukan");
    res.json({ ok: true });
  })
);

// Keadaan stempel satu transaksi Kasir (dipakai dialog "Beri Stempel", yang
// memantau sampai pembeli selesai memindai).
router.get(
  "/transaksi/:kunci",
  requireAuth("penjual"),
  tangani(async (req, res) => {
    const kunci = wajibKunci(req.params.kunci);
    const a = await ambilAturan();
    const trx = await barangTransaksi(pool, kunci, { penjualId: req.user!.id });
    if (!trx) throw new GalatLoyalti(404, "Transaksi tidak ditemukan atau sudah dibatalkan");
    const r = await pool.query(
      `SELECT m.id AS mutasi_id, m.member_id, m.stempel, b.nama, b.telepon, b.kode,
              (SELECT COALESCE(SUM(stempel), 0)::int FROM loyalti_mutasi WHERE member_id = b.id AND NOT dibatalkan) AS saldo
       FROM loyalti_mutasi m JOIN loyalti_member b ON b.id = m.member_id WHERE m.kunci = $1 AND NOT m.dibatalkan`,
      [kunci]
    );
    const d = r.rows[0];
    // telepon & link disertakan agar kang lauk bisa kirim ucapan + link ke WhatsApp pembeli.
    const diberikan = d
      ? {
          mutasi_id: d.mutasi_id,
          member_id: d.member_id,
          stempel: d.stempel,
          nama: d.nama,
          saldo: d.saldo,
          telepon: d.telepon,
          link: `${a.url_kartu}/kartu/${d.kode}`,
        }
      : null;
    const belanja = hitungBelanja(a, trx.barang);
    res.json({ nominal: belanja.nominal, stempel: hitungStempel(a, belanja), diberikan });
  })
);

router.post(
  "/stempel",
  requireAuth("penjual"),
  tangani(async (req, res) => {
    res.json(
      await stempelKasir(wajibId(req.body.member_id), wajibKunci(req.body.kunci), req.user!, teks(req.body.tempat, 80) || null)
    );
  })
);

// Belanja yang tidak lewat Kasir (Shopee, WhatsApp, lapak tanpa stok di sistem).
// Tidak menambah omzet Kasir — hanya riwayat & stempel member.
router.post(
  "/manual",
  duaPeran,
  tangani(async (req, res) => {
    const u = req.user!;
    const nominal = Number(req.body.nominal);
    const jumlah = Number(req.body.jumlah_barang ?? 1);
    if (!Number.isInteger(nominal) || nominal < 1 || nominal > 100_000_000) {
      throw new GalatLoyalti(400, "Nilai belanja harus angka lebih dari 0");
    }
    if (!Number.isInteger(jumlah) || jumlah < 1 || jumlah > 1000) throw new GalatLoyalti(400, "Jumlah barang tidak valid");
    const kunci = wajibKunci(req.body.kunci);
    const hasil = await denganMember(wajibId(req.body.member_id), async (client, member, a) => {
      if (u.role === "penjual") {
        pastikanAktif(a);
        if (!a.penjual_boleh_manual) throw new GalatLoyalti(403, "Pencatatan tanpa Kasir hanya bisa dilakukan admin");
      }
      return catatBelanja(client, member, a, {
        kunci,
        belanja: { nominal, nominalSah: nominal, jumlahSah: jumlah },
        keterangan: teks(req.body.keterangan, 300) || null,
        tempat: teks(req.body.tempat, 80) || null,
        penjualId: u.role === "penjual" ? u.id : null,
        olehId: u.id,
      });
    }).catch((err) => {
      throw bentrokKunci(err);
    });
    res.json(hasil);
  })
);

router.post(
  "/tukar",
  duaPeran,
  tangani(async (req, res) => {
    const u = req.user!;
    const kunci = wajibKunci(req.body.kunci);
    const hadiahId = wajibId(req.body.hadiah_id);
    const dari = u.role === "admin" && req.body.stok_penjual_id != null ? wajibId(req.body.stok_penjual_id) : null;
    const hasil = await denganMember(wajibId(req.body.member_id), async (client, member, a) => {
      if (u.role === "penjual") {
        pastikanAktif(a);
        if (!a.penjual_boleh_tukar) throw new GalatLoyalti(403, "Penukaran hadiah hanya bisa dilakukan admin");
      }
      return tukarHadiah(client, member, {
        hadiahId,
        kunci,
        tempat: teks(req.body.tempat, 80) || null,
        penjualId: u.role === "penjual" ? u.id : null,
        stokPenjualId: dari,
        olehId: u.id,
      });
    }).catch((err) => {
      throw bentrokKunci(err);
    });
    const pemilikStok = dari ?? (u.role === "penjual" ? u.id : null);
    if (pemilikStok) broadcastStok(pemilikStok);
    res.json(hasil);
  })
);

router.post(
  "/koreksi",
  admin,
  tangani(async (req, res) => {
    const stempel = Number(req.body.stempel);
    const alasan = teks(req.body.keterangan, 200);
    if (!Number.isInteger(stempel) || stempel === 0 || Math.abs(stempel) > 1000) {
      throw new GalatLoyalti(400, "Jumlah koreksi harus bilangan bulat, boleh minus, bukan 0");
    }
    if (!alasan) throw new GalatLoyalti(400, "Alasan koreksi wajib diisi");
    const kunci = wajibKunci(req.body.kunci);
    const saldo = await denganMember(wajibId(req.body.member_id), async (client, m) => {
      await client.query(
        `INSERT INTO loyalti_mutasi (member_id, tipe, stempel, keterangan, kunci, oleh_id) VALUES ($1, 'koreksi', $2, $3, $4, $5)
         ON CONFLICT (kunci) WHERE kunci IS NOT NULL AND NOT dibatalkan DO NOTHING`,
        [m.id, stempel, alasan, kunci, req.user!.id]
      );
      return saldoMember(client, m.id);
    });
    res.json({ saldo });
  })
);

// Salah pilih member, atau hadiah tidak jadi diambil.
router.post(
  "/mutasi/:id/batalkan",
  duaPeran,
  tangani(async (req, res) => {
    const u = req.user!;
    const id = wajibId(req.params.id);
    const c = await pool.query("SELECT member_id FROM loyalti_mutasi WHERE id = $1", [id]);
    if (!c.rows[0]) throw new GalatLoyalti(404, "Catatan tidak ditemukan");
    const { saldo, pemilikStok } = await denganMember(c.rows[0].member_id, async (client, m) => {
      const r = await client.query(
        `UPDATE loyalti_mutasi m SET dibatalkan = true
         WHERE id = $1 AND NOT dibatalkan AND tipe <> 'hangus' AND ($2 OR ${milikSendiriHariIni("$3")})
         RETURNING stok_id, stok_khusus_id, jumlah_barang, penjual_id`,
        [id, u.role === "admin", u.id]
      );
      const batal = r.rows[0];
      if (!batal) throw new GalatLoyalti(400, "Catatan ini tidak bisa dibatalkan");
      await kembalikanStokHadiah(client, batal);
      return { saldo: await saldoMember(client, m.id), pemilikStok: batal.stok_id ? (batal.penjual_id as number) : null };
    });
    if (pemilikStok) broadcastStok(pemilikStok);
    res.json({ saldo });
  })
);

// ------------------------------------------------------------------------- LAPORAN

router.get(
  "/ringkasan",
  admin,
  tangani(async (req, res) => {
    const hari = Math.min(3650, Math.max(1, Math.floor(Number(req.query.hari)) || 30));
    await hanguskanSemua();
    const a = await ambilAturan();
    // "30 hari" = hari ini dan 29 hari sebelumnya.
    const sejak = "created_at::date > CURRENT_DATE - $1::int";
    const [umum, member, tempat] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) FILTER (WHERE tipe = 'beli')::int AS belanja,
                COALESCE(SUM(nominal) FILTER (WHERE tipe = 'beli'), 0)::float8 AS nominal,
                COUNT(DISTINCT member_id) FILTER (WHERE tipe = 'beli')::int AS pembeli,
                COALESCE(SUM(stempel) FILTER (WHERE tipe = 'beli'), 0)::int AS stempel,
                COUNT(*) FILTER (WHERE tipe = 'tukar')::int AS hadiah,
                COALESCE(SUM(biaya) FILTER (WHERE tipe = 'tukar'), 0)::float8 AS biaya
         FROM loyalti_mutasi WHERE NOT dibatalkan AND ${sejak}`,
        [hari]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE b.${sejak})::int AS baru,
                COUNT(*) FILTER (WHERE COALESCE(t.terakhir, b.created_at) < now() - make_interval(days => $2::int))::int AS lama
         FROM loyalti_member b LEFT JOIN (
           SELECT member_id, MAX(created_at) AS terakhir FROM loyalti_mutasi
           WHERE tipe = 'beli' AND NOT dibatalkan GROUP BY member_id
         ) t ON t.member_id = b.id WHERE b.aktif`,
        [hari, a.lama_hari]
      ),
      pool.query(
        `SELECT COALESCE(tempat, 'Tidak diisi') AS tempat, COUNT(*)::int AS belanja, SUM(nominal)::float8 AS nominal
         FROM loyalti_mutasi WHERE tipe = 'beli' AND NOT dibatalkan AND ${sejak}
         GROUP BY 1 ORDER BY nominal DESC`,
        [hari]
      ),
    ]);
    res.json({ hari, lama_hari: a.lama_hari, ...umum.rows[0], member: member.rows[0], tempat: tempat.rows });
  })
);

router.get(
  "/aktivitas",
  admin,
  tangani(async (_req, res) => {
    const r = await pool.query(
      `SELECT m.id, m.member_id, b.nama, m.tipe, m.stempel, m.nominal::float8 AS nominal, m.tempat, m.keterangan,
              m.dibatalkan, m.created_at, p.name AS penjual, o.name AS oleh
       FROM loyalti_mutasi m JOIN loyalti_member b ON b.id = m.member_id
       LEFT JOIN users p ON p.id = m.penjual_id LEFT JOIN users o ON o.id = m.oleh_id
       ORDER BY m.id DESC LIMIT 150`
    );
    res.json(r.rows);
  })
);

export default router;
