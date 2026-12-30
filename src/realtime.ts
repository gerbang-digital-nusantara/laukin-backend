import type { Server, Socket } from "socket.io";
import { pool } from "./db";
import { verifyToken } from "./auth";

// Referensi ke instance Socket.IO agar route HTTP bisa broadcast perubahan
// (mis. stok berkurang saat kasir mencatat transaksi) secara realtime ke semua
// klien: kang lauk, admin, dan pembeli yang sedang melihat menu penjual itu.
let io: Server | null = null;

export function setIo(server: Server) {
  io = server;
}

// Ruang berisi semua HP kang lauk yang identitasnya dikenal. Mereka hanya dikirimi
// kabar MILIK SENDIRI (ruang `penjual:<id>`); dulu setiap HP ikut menerima &
// mengolah lokasi, stok, dan penjualan semua kang lauk lain.
// Yang tidak beridentitas (pembeli, admin, APK versi lama) tetap menerima semuanya.
const RUANG_KANG_LAUK = "kanglauk";
const ruangPenjual = (penjualId: number) => `penjual:${penjualId}`;

export function kenaliSocket(socket: Socket) {
  const token = socket.handshake.auth?.token;
  const user = typeof token === "string" ? verifyToken(token) : null;
  if (user?.role === "penjual") socket.join([RUANG_KANG_LAUK, ruangPenjual(user.id)]);
}

// Kabar yang hanya berguna untuk pembeli & admin.
function siarkan(event: string, payload: unknown) {
  io?.except(RUANG_KANG_LAUK).emit(event, payload);
}

// Kabar yang juga perlu sampai ke kang lauk pemiliknya.
function siarkanMilik(penjualId: number, event: string, payload: unknown) {
  siarkan(event, payload);
  io?.to(ruangPenjual(penjualId)).emit(event, payload);
}

// Broadcast stok hari ini milik satu penjual. Selalu query ulang dari DB supaya
// nilai yang dikirim konsisten (tidak drift akibat patch parsial di klien).
export async function broadcastStok(penjualId: number) {
  if (!io) return;
  try {
    const result = await pool.query(
      `SELECT id, nama_barang, harga, stok_awal, stok_terjual, stok_hadiah, stok_akhir
       FROM stok WHERE penjual_id = $1 AND tanggal = CURRENT_DATE
       ORDER BY nama_barang ASC`,
      [penjualId]
    );
    siarkanMilik(penjualId, "stok:update", { penjualId, items: result.rows });
  } catch (err) {
    console.error("broadcastStok error:", err);
  }
}

// Broadcast posisi penjual ke semua klien (peta admin & pembeli). Dipakai oleh
// jalur HTTP POST /tracking/lokasi — penting untuk aplikasi Android yang mengirim
// lokasi lewat HTTP di background (bukan via socket).
export function emitPenjualUpdate(payload: { id: number; name: string; lat: number; lng: number }) {
  siarkan("penjual:update", payload);
}

export function emitPenjualOffline(id: number) {
  siarkan("penjual:offline", { id });
}

// Sinyal transaksi baru — dipakai admin untuk feed aktivitas live.
export function emitTransaksi(payload: {
  penjualId: number;
  penjualName?: string;
  items: Array<{ nama_barang: string; jumlah: number; harga: number }>;
  total: number;
}) {
  siarkan("kasir:baru", payload);
}

// Booking baru masuk untuk seorang kang lauk — memicu badge merah + notifikasi
// di app kang lauk, dan feed di admin. SENGAJA tanpa isi booking: siaran ini juga
// sampai ke halaman publik, sedangkan booking memuat nama & telepon pembeli.
// Penerima memuat detailnya sendiri lewat GET /booking (butuh login).
export function emitBookingBaru(penjualId: number) {
  siarkanMilik(penjualId, "booking:baru", { penjualId });
}

// Status booking berubah (disiapkan/batal) — semua klien terkait refresh daftar.
export function emitBookingUpdate(penjualId: number) {
  siarkanMilik(penjualId, "booking:update", { penjualId });
}

// Rute ditugaskan admin ke kang lauk — memicu notifikasi di app kang lauk.
export function emitRuteAssigned(payload: {
  penjualId: number;
  ruteNama: string;
  tipe: string;
  prioritas?: boolean;
  catatan?: string | null;
}) {
  siarkanMilik(payload.penjualId, "rute:assigned", payload);
}
