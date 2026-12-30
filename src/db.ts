import { Pool } from "pg";
import dotenv from "dotenv";

dotenv.config();

const connectionString = process.env.DATABASE_URL;
const needsSsl = connectionString?.includes("sslmode=require") || process.env.PGSSL === "true";

export const pool = new Pool({
  connectionString,
  // Provider Postgres terkelola (Neon, Supabase, dll) umumnya di belakang proxy
  // dengan sertifikat yang tidak selalu ter-verifikasi rantainya oleh Node —
  // rejectUnauthorized: false umum dipakai untuk koneksi semacam ini.
  ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
});

// Semua tanggal di aplikasi ini bermakna waktu Indonesia (WIB). Postgres terkelola
// (Neon) default-nya sesi UTC, sehingga `CURRENT_DATE` dan `kolom::date` bisa
// meleset satu hari untuk aktivitas dini hari (00:00–07:00 WIB) — misal penjualan
// & mangkal pagi hari masuk ke tanggal kemarin. Set zona waktu sesi ke Asia/Jakarta
// di tiap koneksi baru supaya "hari ini" konsisten dengan tanggal lokal yang dipakai
// klien (format.ts todayLocalISO) di SELURUH laporan: omzet harian, stok, rute,
// dan titik mangkal/penjualan.
pool.on("connect", (client) => {
  client.query("SET TIME ZONE 'Asia/Jakarta'").catch((err) => console.error("set timezone error:", err));
});
