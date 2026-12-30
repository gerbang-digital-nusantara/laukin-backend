export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function totalRouteKm(points: Array<{ lat: number; lng: number }>): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
  }
  return total;
}

// Buang "lompatan" GPS palsu. Di area padat / dalam ruangan, GPS kadang melempar
// satu fix yang meleset jauh (ratusan meter–kilometer) lalu kembali normal —
// inilah yang membuat jejak rute jadi zig-zag panjang dan total km menggelembung
// padahal kang lauk hampir tidak bergerak. Sebuah titik dianggap glitch bila
// perpindahan dari titik bersih terakhir melebihi kecepatan yang masuk akal untuk
// kang lauk keliling (mis. loncat >500 m dengan laju > ~108 km/j). Titik seperti
// itu dilewati; titik normal berikutnya otomatis mengunci ulang jejak.
export function sanitizeTrack<T extends { lat: number; lng: number; timestamp?: string | Date }>(
  points: T[]
): T[] {
  if (points.length <= 2) return points;
  const MAX_SPEED_MPS = 30; // ~108 km/j
  const HARD_JUMP_METERS = 500;
  const clean: T[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const prev = clean[clean.length - 1];
    const cur = points[i];
    const meters = haversineKm(prev.lat, prev.lng, cur.lat, cur.lng) * 1000;
    const dt =
      prev.timestamp && cur.timestamp
        ? (new Date(cur.timestamp).getTime() - new Date(prev.timestamp).getTime()) / 1000
        : 0;
    // Loncatan jauh + laju tak masuk akal = glitch. Tanpa info waktu, buang
    // loncatan ekstrem tunggal (> HARD_JUMP_METERS).
    if (meters > HARD_JUMP_METERS && (dt <= 0 || meters / dt > MAX_SPEED_MPS)) continue;
    clean.push(cur);
  }
  return clean;
}
