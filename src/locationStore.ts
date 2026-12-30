import { pool } from "./db";
import { haversineKm } from "./haversine";

// GPS yang diam di tempat tetap "bergoyang" beberapa meter (jitter). Kalau semua
// titik disimpan, riwayat membengkak dan total kilometer ikut menggelembung
// padahal penjual tidak bergerak. Titik baru hanya dicatat ke riwayat bila
// bergeser >= MIN_MOVE_METERS dari titik riwayat terakhir; posisi live tetap
// selalu diperbarui supaya peta admin/pembeli tidak tersendat.
const MIN_MOVE_METERS = 10;

const lastRecorded = new Map<number, { lat: number; lng: number }>();

// ---------------------------------------------------------------------------
// Deteksi "mangkal" — berapa lama kang lauk DIAM di satu titik.
//
// recordLocation dipanggil terus-menerus selama kang lauk berjualan (web tiap
// ~3 dtk lewat socket, native tiap ~10 dtk lewat HTTP — bahkan saat diam, karena
// ada heartbeat). Jadi di sinilah tempat paling tepat mengukur lama diam tanpa
// perlu perangkat mengirim data tambahan.
//
// Cara kerja: simpan "jangkar" (titik tempat kang lauk tiba) di memori. Selama
// laporan lokasi berikutnya masih dalam DWELL_RADIUS_M dari jangkar, ia dianggap
// masih di tempat yang sama. Begitu diam >= MIN_DWELL_SEC, satu baris `mangkal`
// dibuat dan diperbarui berkala (durasi/selesai) sampai ia bergerak menjauh —
// saat itu baris ditutup pada waktu terakhir ia terlihat, lalu jangkar baru
// dipasang.
// ---------------------------------------------------------------------------
const DWELL_RADIUS_M = 40; // masih dianggap "tempat yang sama"
const MIN_DWELL_SEC = 180; // baru dicatat sebagai mangkal bila diam >= 3 menit
const PERSIST_EVERY_MS = 30000; // seberapa sering baris mangkal berjalan diperbarui
// Bila tak ada laporan lokasi lebih lama dari ini, kang lauk dianggap "hilang"
// (app ditutup / sinyal putus / berganti hari). Dwell lama TIDAK disambung
// supaya tidak muncul mangkal palsu berjam-jam saat ia kembali ke titik yang
// sama. Dibuat 3 menit — cukup longgar agar putus sinyal singkat di latar
// belakang (native kadang jeda >1 menit) TIDAK me-reset hitungan mangkal saat
// kang lauk sebenarnya masih diam di tempat, tapi tetap memutus bila app benar-
// benar lama tertutup. Berhenti eksplisit (tekan Stop) tetap menutup dwell.
const MAX_GAP_MS = 180000;
// GPS kadang melempar satu fix yang meleset jauh lalu kembali normal. Jangan
// langsung menutup mangkal hanya karena satu fix di luar radius; perlu beberapa
// fix berturut-turut agar glitch tunggal tidak memecah satu mangkal jadi banyak.
const OUT_STRIKES_NEEDED = 2;

interface Anchor {
  lat: number;
  lng: number;
  startedAt: number; // epoch ms saat tiba di titik ini
  lastSeen: number; // epoch ms laporan terakhir DI titik ini (dalam radius)
  rowId: number | null; // id baris mangkal (null bila belum lewat ambang menit)
  lastPersist: number; // epoch ms penulisan DB terakhir untuk baris berjalan
  outStrikes: number; // berapa fix berturut-turut di luar radius (anti-glitch)
}

const anchors = new Map<number, Anchor>();

// Serialisasi per-user. updateDwell menunggu query DB (await); tanpa penjaga ini
// dua laporan lokasi yang datang beruntun untuk user yang sama (mis. socket web
// + HTTP native, atau burst saat reconnect) bisa meng-INSERT baris mangkal
// ganda. Bila sedang diproses, tick ini dilewati — tick berikutnya (~3-10 dtk
// lagi) yang menangani.
const dwellBusy = new Set<number>();
// User yang sudah dicoba dipulihkan dari DB setelah restart (sekali per user).
const dwellSeeded = new Set<number>();

function newAnchor(lat: number, lng: number, now: number): Anchor {
  return { lat, lng, startedAt: now, lastSeen: now, rowId: null, lastPersist: 0, outStrikes: 0 };
}

// Setelah server restart/redeploy, Map `anchors` kosong. Kalau kang lauk sedang
// mangkal saat itu, sesinya bisa terpecah jadi dua baris. Sekali per user, coba
// sambung lagi baris mangkal yang BARU SAJA aktif (selesai < MAX_GAP lalu) dan
// masih di dekat titik sekarang — supaya redeploy di tengah mangkal tetap jadi
// satu baris utuh.
async function tryResumeDwell(userId: number, lat: number, lng: number, now: number): Promise<void> {
  const r = await pool.query(
    `SELECT id, lat, lng, mulai, selesai FROM mangkal
     WHERE penjual_id = $1 AND selesai IS NOT NULL
     ORDER BY selesai DESC LIMIT 1`,
    [userId]
  );
  const row = r.rows[0];
  if (!row) return;
  const gapMs = now - new Date(row.selesai).getTime();
  const near = haversineKm(row.lat, row.lng, lat, lng) * 1000 <= DWELL_RADIUS_M;
  if (gapMs >= 0 && gapMs <= MAX_GAP_MS && near) {
    anchors.set(userId, {
      lat: row.lat,
      lng: row.lng,
      startedAt: new Date(row.mulai).getTime(),
      lastSeen: new Date(row.selesai).getTime(),
      rowId: row.id,
      lastPersist: now,
      outStrikes: 0,
    });
  }
}

async function closeRow(rowId: number, endMs: number, startedAt: number): Promise<void> {
  const durasi = Math.floor((endMs - startedAt) / 1000);
  await pool.query(`UPDATE mangkal SET selesai = $1, durasi_detik = $2 WHERE id = $3`, [
    new Date(endMs),
    Math.max(0, durasi),
    rowId,
  ]);
}

async function updateDwell(userId: number, lat: number, lng: number): Promise<void> {
  if (dwellBusy.has(userId)) return;
  dwellBusy.add(userId);
  try {
    const now = Date.now();
    // Pemulihan sekali per user setelah restart (lihat tryResumeDwell).
    if (!anchors.has(userId) && !dwellSeeded.has(userId)) {
      dwellSeeded.add(userId);
      await tryResumeDwell(userId, lat, lng, now);
    }
    const a = anchors.get(userId);

    // Sesi terputus terlalu lama → tutup dwell lama pada waktu terakhir terlihat
    // dan mulai jangkar baru. Ini yang mencegah mangkal palsu berjam-jam saat
    // kang lauk kembali ke titik yang sama setelah app lama tertutup.
    if (a && now - a.lastSeen > MAX_GAP_MS) {
      if (a.rowId != null) await closeRow(a.rowId, a.lastSeen, a.startedAt);
      anchors.set(userId, newAnchor(lat, lng, now));
      return;
    }

    if (a && haversineKm(a.lat, a.lng, lat, lng) * 1000 <= DWELL_RADIUS_M) {
      // Masih di tempat yang sama.
      a.outStrikes = 0;
      a.lastSeen = now;
      const durasi = Math.floor((now - a.startedAt) / 1000);
      if (durasi >= MIN_DWELL_SEC) {
        if (a.rowId == null) {
          const r = await pool.query(
            `INSERT INTO mangkal (penjual_id, lat, lng, mulai, selesai, durasi_detik)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [userId, a.lat, a.lng, new Date(a.startedAt), new Date(now), durasi]
          );
          a.rowId = r.rows[0].id;
          a.lastPersist = now;
        } else if (now - a.lastPersist >= PERSIST_EVERY_MS) {
          await closeRow(a.rowId, now, a.startedAt);
          a.lastPersist = now;
        }
      }
      return;
    }

    // Di luar radius. Bisa jadi hanya glitch GPS tunggal — tahan sampai beberapa
    // fix berturut-turut membenarkan bahwa kang lauk benar-benar pindah.
    if (a) {
      a.outStrikes += 1;
      if (a.outStrikes < OUT_STRIKES_NEEDED) return;
      if (a.rowId != null) await closeRow(a.rowId, a.lastSeen, a.startedAt);
    }
    anchors.set(userId, newAnchor(lat, lng, now));
  } finally {
    dwellBusy.delete(userId);
  }
}

// Tutup mangkal yang sedang berjalan — dipanggil saat kang lauk berhenti /
// offline supaya durasinya tidak "menggantung" sampai laporan berikutnya.
export async function closeDwell(userId: number): Promise<void> {
  const a = anchors.get(userId);
  if (a && a.rowId != null) await closeRow(a.rowId, a.lastSeen, a.startedAt);
  anchors.delete(userId);
}

export async function recordLocation(userId: number, lat: number, lng: number): Promise<void> {
  await pool.query(
    `UPDATE penjual_profile SET current_lat = $1, current_lng = $2, status = 'online', last_seen = now()
     WHERE user_id = $3`,
    [lat, lng, userId]
  );

  // Deteksi mangkal jalan dari SETIAP laporan lokasi (termasuk heartbeat saat
  // diam), independen dari filter jarak riwayat di bawah. Kegagalannya tidak
  // boleh menjatuhkan pencatatan lokasi.
  await updateDwell(userId, lat, lng).catch((err) => console.error("updateDwell error:", err));

  let last = lastRecorded.get(userId);
  if (!last) {
    // Setelah server restart cache kosong — ambil titik terakhir hari ini dari DB
    // sekali saja supaya filter jarak tetap bekerja.
    const result = await pool.query(
      `SELECT lat, lng FROM lokasi_history
       WHERE penjual_id = $1 AND "timestamp"::date = CURRENT_DATE
       ORDER BY "timestamp" DESC LIMIT 1`,
      [userId]
    );
    last = result.rows[0] ?? undefined;
    if (last) lastRecorded.set(userId, last);
  }

  if (last && haversineKm(last.lat, last.lng, lat, lng) * 1000 < MIN_MOVE_METERS) {
    return;
  }

  await pool.query("INSERT INTO lokasi_history (penjual_id, lat, lng) VALUES ($1, $2, $3)", [userId, lat, lng]);
  lastRecorded.set(userId, { lat, lng });
}
