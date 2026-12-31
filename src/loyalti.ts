import crypto from "crypto";
import type { PoolClient } from "pg";
import { pool } from "./db";

// Inti kartu loyalti: aturan, perhitungan stempel, dan semua perubahan saldo.
// Dipakai rute /loyalti, juga Kasir (pembatalan) dan booking (stempel otomatis).

export interface Aturan {
  aktif: boolean;
  nama_program: string;
  // transaksi = sekali belanja; kelipatan = tiap Rp X; barang = tiap N barang.
  cara: "transaksi" | "kelipatan" | "barang";
  stempel: number; // jumlah stempel tiap kali syarat terpenuhi
  min_belanja: number; // berlaku untuk semua cara; 0 = tanpa minimal
  kelipatan: number;
  per_barang: number;
  barang: string[]; // kosong = semua barang dihitung
  hari_ganda: number[]; // 0 = Minggu ... 6 = Sabtu
  pengali: number;
  maks_per_transaksi: number; // 0 = tanpa batas
  maks_per_hari: number; // per pembeli; 0 = tanpa batas
  bonus_daftar: number;
  hangus_hari: number; // hangus bila tidak belanja selama N hari; 0 = tidak pernah
  hangus_sejak: string | null; // kapan aturan hangus mulai berlaku (diisi server)
  lama_hari: number; // laporan "lama tidak kembali"
  booking_otomatis: boolean;
  penjual_boleh_tukar: boolean;
  penjual_boleh_manual: boolean;
  tempat: string[];
  syarat: string;
  pesan_stempel: string; // kata-kata WA "yeay dapat stempel" ke pembeli; kosong = tidak kirim
  url_kartu: string;
}

export const ATURAN_AWAL: Aturan = {
  aktif: false,
  nama_program: "Kartu Lauk",
  cara: "transaksi",
  stempel: 1,
  min_belanja: 0,
  kelipatan: 0,
  per_barang: 1,
  barang: [],
  hari_ganda: [],
  pengali: 2,
  maks_per_transaksi: 0,
  maks_per_hari: 0,
  bonus_daftar: 0,
  hangus_hari: 0,
  hangus_sejak: null,
  lama_hari: 30,
  booking_otomatis: true,
  penjual_boleh_tukar: true,
  penjual_boleh_manual: false,
  tempat: ["Gerobak", "Pluto", "Pasar Minggu", "WhatsApp", "Shopee"],
  syarat: "",
  pesan_stempel:
    "Yeay {nama}! 🎉 Sekarang kamu punya {stempel} stempel di {program}.\nCek kartu & hadiahmu di sini:\n{link}",
  // Alamat web pembeli untuk QR; admin tetap bisa menggantinya di menu Member.
  url_kartu: (process.env.URL_KARTU || "https://laukin-publik.web.app").replace(/\/+$/, ""),
};

export class GalatLoyalti extends Error {
  constructor(public status: number, message: string, public data: Record<string, unknown> = {}) {
    super(message);
  }
}

type Db = Pick<PoolClient, "query">;

export async function ambilAturan(db: Db = pool): Promise<Aturan> {
  const r = await db.query("SELECT value FROM settings WHERE key = 'loyalti'");
  if (!r.rows[0]) return ATURAN_AWAL;
  return { ...ATURAN_AWAL, ...JSON.parse(r.rows[0].value) };
}

function angka(v: unknown, nama: string, min: number, maks: number): number {
  const n = Number(v);
  if (v === "" || v === null || !Number.isInteger(n) || n < min || n > maks) {
    throw new GalatLoyalti(400, `${nama} harus bilangan bulat ${min}–${maks.toLocaleString("id-ID")}`);
  }
  return n;
}

function daftarTeks(v: unknown, maks: number): string[] {
  if (!Array.isArray(v)) return [];
  const hasil = new Map<string, string>();
  for (const x of v) {
    const t = typeof x === "string" ? x.trim().slice(0, 80) : "";
    if (t && !hasil.has(t.toLowerCase())) hasil.set(t.toLowerCase(), t);
  }
  return [...hasil.values()].slice(0, maks);
}

// Isi yang tidak dikirim tetap memakai nilai lama.
export function rapikanAturan(lama: Aturan, kiriman: Partial<Aturan>): Aturan {
  const a = { ...lama, ...kiriman };
  if (!["transaksi", "kelipatan", "barang"].includes(a.cara)) throw new GalatLoyalti(400, "Cara hitung tidak dikenal");
  const url = String(a.url_kartu ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(url)) {
    throw new GalatLoyalti(400, "Alamat halaman kartu harus diawali http:// atau https://");
  }
  const hasil: Aturan = {
    aktif: a.aktif === true,
    nama_program: String(a.nama_program ?? "").trim().slice(0, 40) || ATURAN_AWAL.nama_program,
    cara: a.cara,
    stempel: angka(a.stempel, "Jumlah stempel", 1, 100),
    min_belanja: angka(a.min_belanja, "Minimal belanja", 0, 100_000_000),
    kelipatan: angka(a.kelipatan, "Kelipatan belanja", a.cara === "kelipatan" ? 1 : 0, 100_000_000),
    per_barang: angka(a.per_barang, "Jumlah barang", 1, 1000),
    barang: daftarTeks(a.barang, 200),
    hari_ganda: Array.isArray(a.hari_ganda)
      ? [...new Set(a.hari_ganda.map(Number))].filter((h) => Number.isInteger(h) && h >= 0 && h <= 6).sort()
      : [],
    pengali: angka(a.pengali, "Pengali stempel", 2, 10),
    maks_per_transaksi: angka(a.maks_per_transaksi, "Batas per transaksi", 0, 1000),
    maks_per_hari: angka(a.maks_per_hari, "Batas per hari", 0, 1000),
    bonus_daftar: angka(a.bonus_daftar, "Bonus pendaftaran", 0, 100),
    hangus_hari: angka(a.hangus_hari, "Masa berlaku", 0, 3650),
    hangus_sejak: lama.hangus_sejak,
    lama_hari: angka(a.lama_hari, "Batas lama tidak kembali", 1, 3650),
    booking_otomatis: a.booking_otomatis === true,
    penjual_boleh_tukar: a.penjual_boleh_tukar === true,
    penjual_boleh_manual: a.penjual_boleh_manual === true,
    tempat: daftarTeks(a.tempat, 30),
    syarat: String(a.syarat ?? "").trim().slice(0, 1000),
    pesan_stempel: String(a.pesan_stempel ?? "").slice(0, 1000),
    url_kartu: url,
  };
  // Hitungan hangus dimulai lagi setiap aturannya diubah atau program dinyalakan,
  // supaya kartu lama tidak langsung kosong begitu admin menekan Simpan.
  if (hasil.hangus_hari !== lama.hangus_hari || (hasil.aktif && !lama.aktif)) {
    hasil.hangus_sejak = hasil.hangus_hari > 0 ? new Date().toISOString() : null;
  }
  return hasil;
}

const rp = (n: number) => `Rp${n.toLocaleString("id-ID")}`;
const NAMA_HARI = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];

// Aturan dalam kalimat biasa — satu sumber untuk kartu pembeli, Kasir, dan admin.
export function jelaskanAturan(a: Aturan): string[] {
  const k: string[] = [];
  const min = a.min_belanja > 0 ? ` (minimal belanja ${rp(a.min_belanja)})` : "";
  if (a.cara === "transaksi") {
    k.push(
      a.min_belanja > 0
        ? `${a.stempel} stempel setiap belanja minimal ${rp(a.min_belanja)}`
        : `${a.stempel} stempel setiap kali belanja`
    );
  } else if (a.cara === "kelipatan") {
    k.push(`${a.stempel} stempel setiap kelipatan ${rp(a.kelipatan)}${min}`);
  } else {
    k.push(`${a.stempel} stempel setiap ${a.per_barang === 1 ? "" : `${a.per_barang} `}barang${min}`);
  }
  if (a.barang.length) k.push(`Hanya untuk: ${a.barang.join(", ")}`);
  if (a.hari_ganda.length) k.push(`Stempel ${a.pengali}x lipat setiap ${a.hari_ganda.map((h) => NAMA_HARI[h]).join(", ")}`);
  if (a.maks_per_transaksi) k.push(`Paling banyak ${a.maks_per_transaksi} stempel sekali belanja`);
  if (a.maks_per_hari) k.push(`Paling banyak ${a.maks_per_hari} stempel sehari`);
  if (a.bonus_daftar) k.push(`Bonus ${a.bonus_daftar} stempel saat mendaftar`);
  if (a.hangus_hari) k.push(`Stempel hangus bila tidak belanja selama ${a.hangus_hari} hari`);
  return k;
}

export interface Barang {
  nama_barang: string;
  jumlah: number;
  harga: number;
  potongan?: number; // diskon/potongan Kasir untuk baris ini
}

export interface Belanja {
  nominal: number; // seluruh belanja
  nominalSah: number; // hanya barang yang ikut dihitung
  jumlahSah: number;
}

const samakan = (s: string) => s.trim().toLowerCase();

export function hitungBelanja(a: Aturan, barang: Barang[]): Belanja {
  const ikut = new Set(a.barang.map(samakan));
  const sah = ikut.size ? barang.filter((b) => ikut.has(samakan(b.nama_barang))) : barang;
  const total = (l: Barang[]) => l.reduce((s, b) => s + b.jumlah * b.harga - (b.potongan ?? 0), 0);
  return { nominal: total(barang), nominalSah: total(sah), jumlahSah: sah.reduce((s, b) => s + b.jumlah, 0) };
}

// Hari dalam WIB, tak tergantung zona waktu server.
const hariWib = (t: Date) => new Date(t.getTime() + 7 * 3600_000).getUTCDay();

export function hitungStempel(a: Aturan, b: Belanja, waktu = new Date()): number {
  if (b.jumlahSah <= 0 && b.nominalSah <= 0) return 0;
  if (b.nominalSah < a.min_belanja) return 0;
  let n =
    a.cara === "transaksi"
      ? a.stempel
      : a.cara === "kelipatan"
      ? Math.floor(b.nominalSah / a.kelipatan) * a.stempel
      : Math.floor(b.jumlahSah / a.per_barang) * a.stempel;
  if (a.hari_ganda.includes(hariWib(waktu))) n *= a.pengali;
  return a.maks_per_transaksi ? Math.min(n, a.maks_per_transaksi) : n;
}

// "0812-3456", "+62 812", "812..." → "62812...". null bila bukan nomor HP wajar.
export function rapikanTelepon(v: unknown): string | null {
  let d = typeof v === "string" ? v.replace(/\D/g, "") : "";
  if (d.startsWith("0")) d = "62" + d.slice(1);
  else if (d.startsWith("8")) d = "62" + d;
  if (d.startsWith("620")) d = "62" + d.slice(3);
  return /^62\d{8,12}$/.test(d) || /^(?!62)[1-9]\d{9,14}$/.test(d) ? d : null;
}

// 6281234567890 → 0812••••890
export function samarkanTelepon(t: string): string {
  const lokal = t.startsWith("62") ? "0" + t.slice(2) : t;
  return `${lokal.slice(0, 4)}••••${lokal.slice(-3)}`;
}

const HURUF = "abcdefghijkmnpqrstuvwxyz23456789"; // 32 huruf, tanpa l/o/0/1
export const buatKode = () => [...crypto.randomBytes(16)].map((b) => HURUF[b % 32]).join("");

export interface Member {
  id: number;
  kode: string;
  nama: string;
  telepon: string;
  catatan: string | null;
  aktif: boolean;
  created_at: Date;
}

export async function saldoMember(db: Db, memberId: number): Promise<number> {
  const r = await db.query(
    "SELECT COALESCE(SUM(stempel), 0)::int AS saldo FROM loyalti_mutasi WHERE member_id = $1 AND NOT dibatalkan",
    [memberId]
  );
  return r.rows[0].saldo;
}

// Semua perubahan saldo lewat sini: baris member dikunci supaya dua HP yang
// menukar/menstempel kartu yang sama bergiliran, dan stempel yang sudah lewat masa
// berlakunya dihanguskan lebih dulu.
export async function denganMember<T>(
  memberId: number,
  fn: (client: PoolClient, member: Member, aturan: Aturan) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const aturan = await ambilAturan(client);
    const r = await client.query("SELECT * FROM loyalti_member WHERE id = $1 FOR UPDATE", [memberId]);
    if (!r.rows[0]) throw new GalatLoyalti(404, "Member tidak ditemukan");
    await hanguskan(client, memberId, aturan);
    const hasil = await fn(client, r.rows[0], aturan);
    await client.query("COMMIT");
    return hasil;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// Masa berlaku dihitung dari stempel terakhir yang masuk.
const KARTU_KEDALUWARSA = `
  SELECT member_id, SUM(stempel)::int AS saldo
  FROM loyalti_mutasi WHERE NOT dibatalkan
  GROUP BY member_id
  HAVING SUM(stempel) > 0
     AND GREATEST(MAX(created_at) FILTER (WHERE stempel > 0), $1::timestamptz) < now() - make_interval(days => $2::int)`;

async function hanguskan(client: PoolClient, memberId: number, a: Aturan) {
  if (!a.aktif || !a.hangus_hari || !a.hangus_sejak) return;
  await client.query(
    `INSERT INTO loyalti_mutasi (member_id, tipe, stempel, keterangan)
     SELECT member_id, 'hangus', -saldo, $4 FROM (${KARTU_KEDALUWARSA}) k WHERE member_id = $3`,
    [a.hangus_sejak, a.hangus_hari, memberId, `Tidak ada belanja selama ${a.hangus_hari} hari`]
  );
}

// Untuk daftar & laporan admin: rapikan semua kartu yang kedaluwarsa dulu.
export async function hanguskanSemua() {
  const a = await ambilAturan();
  if (!a.aktif || !a.hangus_hari || !a.hangus_sejak) return;
  const r = await pool.query(KARTU_KEDALUWARSA, [a.hangus_sejak, a.hangus_hari]);
  for (const k of r.rows) await denganMember(k.member_id, async () => {});
}

export interface CatatanBelanja {
  kunci: string;
  belanja: Belanja;
  keterangan: string | null;
  tempat: string | null;
  penjualId: number | null;
  olehId: number | null;
}

export interface HasilStempel {
  mutasi_id: number;
  stempel: number;
  saldo: number;
  ulang: boolean;
}

// Kunci yang sama = kiriman yang sama. Untuk member yang sama dijawab seperti
// berhasil (jawaban pertama mungkin hilang di jalan), untuk member lain ditolak.
async function cariKunci(client: PoolClient, member: Member, tipe: string, kunci: string) {
  const r = await client.query(
    `SELECT m.id, m.tipe, m.member_id, m.stempel, b.nama FROM loyalti_mutasi m
     JOIN loyalti_member b ON b.id = m.member_id WHERE m.kunci = $1 AND NOT m.dibatalkan`,
    [kunci]
  );
  const lama = r.rows[0];
  if (!lama) return null;
  if (lama.member_id !== member.id || lama.tipe !== tipe) {
    throw new GalatLoyalti(409, `Stempel transaksi ini sudah diberikan ke ${lama.nama}`, { sudah_dipakai: true });
  }
  return { mutasi_id: lama.id as number, stempel: lama.stempel as number, ulang: true };
}

export async function catatBelanja(
  client: PoolClient,
  member: Member,
  a: Aturan,
  c: CatatanBelanja
): Promise<HasilStempel> {
  const lama = await cariKunci(client, member, "beli", c.kunci);
  if (lama) return { ...lama, saldo: await saldoMember(client, member.id) };
  if (!member.aktif) throw new GalatLoyalti(400, "Kartu ini sedang dinonaktifkan admin");

  let stempel = hitungStempel(a, c.belanja);
  if (a.maks_per_hari && stempel > 0) {
    const r = await client.query(
      `SELECT COALESCE(SUM(stempel), 0)::int AS n FROM loyalti_mutasi
       WHERE member_id = $1 AND tipe = 'beli' AND NOT dibatalkan AND created_at::date = CURRENT_DATE`,
      [member.id]
    );
    stempel = Math.max(0, Math.min(stempel, a.maks_per_hari - r.rows[0].n));
  }
  const tempat = c.tempat && a.tempat.find((t) => samakan(t) === samakan(c.tempat!));
  // Belanja yang belum memenuhi syarat tetap dicatat (0 stempel) agar admin
  // melihat pembeli ini masih datang.
  const r = await client.query(
    `INSERT INTO loyalti_mutasi (member_id, tipe, stempel, nominal, tempat, keterangan, kunci, aturan, penjual_id, oleh_id)
     VALUES ($1, 'beli', $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      member.id, stempel, c.belanja.nominal, tempat || c.tempat, c.keterangan?.slice(0, 300) || null,
      c.kunci, JSON.stringify(a), c.penjualId, c.olehId,
    ]
  );
  return { mutasi_id: r.rows[0].id, stempel, saldo: await saldoMember(client, member.id), ulang: false };
}

export const SUMBER_HADIAH = ["bebas", "jualan", "khusus"] as const;

// Memotong stok untuk satu hadiah. Syarat sisa ada di UPDATE-nya sendiri, jadi dua
// penukaran (atau penukaran dan penjualan) yang bersamaan tidak bisa membuat minus.
async function potongStokHadiah(
  client: PoolClient,
  h: { sumber: string; barang: string; jumlah: number },
  penjualId: number | null
): Promise<{ stokId: number | null; khususId: number | null; jumlah: number }> {
  if (h.sumber === "bebas") return { stokId: null, khususId: null, jumlah: 0 };
  if (!penjualId) throw new GalatLoyalti(400, "Pilih dulu hadiah ini diambil dari stok kang lauk siapa");
  const jualan = h.sumber === "jualan";
  const r = await client.query(
    jualan
      ? `UPDATE stok SET stok_hadiah = stok_hadiah + $3, stok_akhir = stok_akhir - $3
         WHERE stok_akhir >= $3 AND id = (
           SELECT id FROM stok WHERE penjual_id = $1 AND tanggal = CURRENT_DATE AND lower(trim(nama_barang)) = lower($2)
           ORDER BY stok_akhir DESC, id LIMIT 1)
         RETURNING id`
      : `UPDATE loyalti_stok SET sisa = sisa - $3
         WHERE penjual_id = $1 AND lower(barang) = lower($2) AND sisa >= $3 RETURNING id`,
    [penjualId, h.barang, h.jumlah]
  );
  if (!r.rows[0]) {
    throw new GalatLoyalti(
      400,
      jualan ? `Stok jualan ${h.barang} hari ini tidak cukup` : `Stok khusus hadiah ${h.barang} tidak cukup`
    );
  }
  return { stokId: jualan ? r.rows[0].id : null, khususId: jualan ? null : r.rows[0].id, jumlah: h.jumlah };
}

// Penukaran dibatalkan: barangnya kembali ke stok asalnya.
export async function kembalikanStokHadiah(
  client: PoolClient,
  m: { stok_id: number | null; stok_khusus_id: number | null; jumlah_barang: number }
) {
  if (m.stok_id) {
    await client.query("UPDATE stok SET stok_hadiah = stok_hadiah - $1, stok_akhir = stok_akhir + $1 WHERE id = $2", [
      m.jumlah_barang,
      m.stok_id,
    ]);
  }
  if (m.stok_khusus_id) {
    await client.query("UPDATE loyalti_stok SET sisa = sisa + $1 WHERE id = $2", [m.jumlah_barang, m.stok_khusus_id]);
  }
}

// stokPenjualId: stok siapa yang dipakai bila admin yang menukarkan.
export async function tukarHadiah(
  client: PoolClient,
  member: Member,
  t: { hadiahId: number; kunci: string; tempat: string | null; penjualId: number | null; stokPenjualId: number | null; olehId: number }
) {
  const lama = await cariKunci(client, member, "tukar", t.kunci);
  if (lama) return { ...lama, saldo: await saldoMember(client, member.id) };
  if (!member.aktif) throw new GalatLoyalti(400, "Kartu ini sedang dinonaktifkan admin");
  const h = (await client.query("SELECT * FROM loyalti_hadiah WHERE id = $1 AND aktif", [t.hadiahId])).rows[0];
  if (!h) throw new GalatLoyalti(404, "Hadiah ini sudah tidak tersedia");
  const saldo = await saldoMember(client, member.id);
  if (saldo < h.stempel) throw new GalatLoyalti(400, `Stempel belum cukup: baru ${saldo} dari ${h.stempel}`);
  const penjualId = t.penjualId ?? (h.sumber === "bebas" ? null : t.stokPenjualId);
  const stok = await potongStokHadiah(client, h, penjualId);
  const r = await client.query(
    `INSERT INTO loyalti_mutasi (member_id, tipe, stempel, biaya, tempat, keterangan, kunci, hadiah_id, penjual_id, oleh_id,
                                 stok_id, stok_khusus_id, jumlah_barang)
     VALUES ($1, 'tukar', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [
      member.id, -h.stempel, h.nilai, t.tempat, h.nama, t.kunci, h.id, penjualId, t.olehId,
      stok.stokId, stok.khususId, stok.jumlah,
    ]
  );
  return { mutasi_id: r.rows[0].id as number, stempel: -h.stempel, saldo: saldo - h.stempel, ulang: false };
}

// Isi keranjang Kasir menurut kuncinya. Baris dikunci (FOR SHARE) supaya tidak
// dibatalkan tepat saat stempelnya sedang diberikan.
export async function barangTransaksi(
  db: Db,
  kunci: string,
  saring: { penjualId?: number; kunciBaris?: boolean } = {}
): Promise<{ barang: Barang[]; penjualId: number; hariIni: boolean; umurJam: number } | null> {
  const r = await db.query(
    `SELECT t.penjual_id, t.jumlah, t.harga, t.potongan, s.nama_barang,
            (t.waktu::date = CURRENT_DATE) AS hari_ini,
            (EXTRACT(EPOCH FROM now() - t.waktu) / 3600)::float8 AS umur_jam
     FROM transaksi_kasir t JOIN stok s ON s.id = t.stok_id
     WHERE t.kunci = $1 AND ($2::int IS NULL OR t.penjual_id = $2)
     ORDER BY t.id ${saring.kunciBaris ? "FOR SHARE OF t" : ""}`,
    [kunci, saring.penjualId ?? null]
  );
  if (!r.rows.length) return null;
  return {
    barang: r.rows.map((b) => ({ nama_barang: b.nama_barang, jumlah: b.jumlah, harga: Number(b.harga), potongan: Number(b.potongan) })),
    penjualId: r.rows[0].penjual_id,
    hariIni: r.rows[0].hari_ini,
    umurJam: r.rows[0].umur_jam,
  };
}

export const sebutBarang = (b: Barang[]) => b.map((x) => `${x.nama_barang} ×${x.jumlah}`).join(", ");

// Dipanggil Kasir setelah satu baris transaksi dibatalkan, di dalam transaksi DB
// yang sama. Stempel dihitung ulang dari barang yang tersisa memakai aturan SAAT
// stempel itu diberikan, dan tidak pernah bertambah.
export async function sesuaikanSetelahBatal(client: PoolClient, kunci: string) {
  const r = await client.query(
    "SELECT * FROM loyalti_mutasi WHERE kunci = $1 AND tipe = 'beli' AND NOT dibatalkan FOR UPDATE",
    [kunci]
  );
  const m = r.rows[0];
  if (!m) return;
  const sisa = await barangTransaksi(client, kunci);
  if (!sisa) {
    await client.query("UPDATE loyalti_mutasi SET dibatalkan = true WHERE id = $1", [m.id]);
    return;
  }
  const aturan: Aturan = { ...ATURAN_AWAL, ...m.aturan };
  const belanja = hitungBelanja(aturan, sisa.barang);
  await client.query("UPDATE loyalti_mutasi SET stempel = $1, nominal = $2, keterangan = $3 WHERE id = $4", [
    Math.min(m.stempel, hitungStempel(aturan, belanja, new Date(m.created_at))),
    belanja.nominal,
    sebutBarang(sisa.barang).slice(0, 300),
    m.id,
  ]);
}

// Booking dari halaman pembeli: bila nomor teleponnya milik member, stempel masuk
// sendiri saat pesanan disiapkan. Kegagalan di sini tidak boleh mengganggu booking.
export async function stempelBooking(booking: { id: number; telepon_pembeli: string | null }, penjualId: number) {
  try {
    const aturan = await ambilAturan();
    const telepon = rapikanTelepon(booking.telepon_pembeli);
    if (!aturan.aktif || !aturan.booking_otomatis || !telepon) return;
    const r = await pool.query("SELECT id FROM loyalti_member WHERE telepon = $1 AND aktif", [telepon]);
    if (!r.rows[0]) return;
    const kunci = kunciBooking(booking.id);
    await denganMember(r.rows[0].id, async (client, member, a) => {
      const trx = await barangTransaksi(client, kunci, { penjualId, kunciBaris: true });
      if (!trx) return;
      await catatBelanja(client, member, a, {
        kunci,
        belanja: hitungBelanja(a, trx.barang),
        keterangan: sebutBarang(trx.barang),
        tempat: "Booking aplikasi",
        penjualId,
        olehId: penjualId,
      });
    });
  } catch (err) {
    console.error("stempelBooking error:", err);
  }
}

export const kunciBooking = (id: number) => `booking:${id}`;
