import { initializeApp, cert } from "firebase-admin/app";
import { getMessaging, Messaging } from "firebase-admin/messaging";
import { pool } from "./db";

// Firebase Cloud Messaging (FCM) untuk notifikasi HP yang tetap masuk walau
// aplikasi ditutup total. Kredensial diambil dari env FIREBASE_SERVICE_ACCOUNT
// (isi JSON service account, satu baris). Bila tidak diset, push otomatis
// NONAKTIF (no-op) — sisa aplikasi tetap jalan normal.
let messaging: Messaging | null = null;

try {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw && raw.trim()) {
    // Terima JSON mentah ATAU base64 (base64 lebih mudah ditaruh di .env karena
    // tak ada tanda kutip/spasi yang perlu di-escape).
    let json = raw.trim();
    if (!json.startsWith("{")) json = Buffer.from(json, "base64").toString("utf8");
    const cred = JSON.parse(json);
    initializeApp({ credential: cert(cred) });
    messaging = getMessaging();
    console.log("FCM push aktif.");
  } else {
    console.log("FIREBASE_SERVICE_ACCOUNT tidak diset — push HP (FCM) nonaktif.");
  }
} catch (err) {
  console.error("Init FCM gagal (push nonaktif):", err);
}

export function isPushEnabled(): boolean {
  return messaging != null;
}

// Simpan/segarkan token perangkat milik seorang user.
export async function registerToken(userId: number, token: string): Promise<void> {
  await pool.query(
    `INSERT INTO device_tokens (token, user_id) VALUES ($1, $2)
     ON CONFLICT (token) DO UPDATE SET user_id = $2, updated_at = now()`,
    [token, userId]
  );
}

// Kirim notifikasi push ke semua perangkat milik daftar user. Token yang sudah
// tidak valid otomatis dibersihkan. Aman dipanggil walau push nonaktif.
export async function sendPushToUsers(
  userIds: number[],
  title: string,
  body: string,
  data?: Record<string, string>
): Promise<void> {
  if (!messaging || userIds.length === 0) return;
  try {
    const res = await pool.query(
      "SELECT token FROM device_tokens WHERE user_id = ANY($1::int[])",
      [userIds]
    );
    const tokens: string[] = res.rows.map((r) => r.token);
    if (tokens.length === 0) return;

    const resp = await messaging.sendEachForMulticast({
      tokens,
      notification: { title, body },
      data: data ?? {},
      android: { priority: "high", notification: { sound: "default", channelId: "laukin" } },
    });

    // Bersihkan token yang sudah tidak terdaftar (uninstall / kedaluwarsa).
    const dead: string[] = [];
    resp.responses.forEach((r, i) => {
      const code = r.error?.code;
      if (!r.success && (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token")) {
        dead.push(tokens[i]);
      }
    });
    if (dead.length) {
      await pool.query("DELETE FROM device_tokens WHERE token = ANY($1::text[])", [dead]);
    }
  } catch (err) {
    console.error("sendPushToUsers error:", err);
  }
}

// Ambil semua user id admin (untuk push booking baru ke admin).
export async function getAdminIds(): Promise<number[]> {
  const res = await pool.query("SELECT id FROM users WHERE role = 'admin'");
  return res.rows.map((r) => r.id);
}
