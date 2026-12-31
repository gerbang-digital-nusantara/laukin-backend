import type { PoolClient } from "pg";

// Diskon, produk gratis, dan catatan pada satu keranjang Kasir.

export interface Gratis {
  nama: string;
  jumlah: number;
  stok_id: number | null; // null = tidak diambil dari stok
}

export interface Nota {
  diskonPersen: number;
  potonganHarga: number;
  gratis: Gratis[];
  catatan: string | null;
}

export class GalatNota extends Error {}

function bacaDiskon(b: any): { diskonPersen: number; potonganHarga: number } {
  const diskonPersen = b.diskon_persen ?? 0;
  const potonganHarga = b.potongan_harga ?? 0;
  if (!Number.isInteger(diskonPersen) || diskonPersen < 0 || diskonPersen > 100) {
    throw new GalatNota("Diskon harus bilangan bulat 0–100 persen");
  }
  if (!Number.isInteger(potonganHarga) || potonganHarga < 0) {
    throw new GalatNota("Potongan harga harus bilangan bulat >= 0");
  }
  return { diskonPersen, potonganHarga };
}

// Diskon & catatan khusus satu barang (bagian dari items[]).
export function bacaUbahanBarang(item: any) {
  const catatan = typeof item.catatan === "string" ? item.catatan.trim().slice(0, 200) || null : null;
  return { ...bacaDiskon(item), catatan };
}

// Aplikasi versi lama tidak mengirim apa pun di sini → nota kosong.
export function bacaNota(body: any): Nota {
  const { diskonPersen, potonganHarga } = bacaDiskon(body);
  const daftar = body.gratis ?? [];
  if (!Array.isArray(daftar) || daftar.length > 20) throw new GalatNota("Daftar produk gratis tidak valid");
  const gratis = daftar.map((g: any): Gratis => {
    const nama = typeof g?.nama === "string" ? g.nama.trim().slice(0, 120) : "";
    const stokId = g?.stok_id ?? null;
    if (!nama || !Number.isInteger(g.jumlah) || g.jumlah <= 0 || (stokId !== null && !Number.isInteger(stokId))) {
      throw new GalatNota("Produk gratis harus punya nama dan jumlah (bulat positif)");
    }
    return { nama, jumlah: g.jumlah, stok_id: stokId };
  });
  const catatan = typeof body.catatan === "string" ? body.catatan.trim().slice(0, 500) || null : null;
  return { diskonPersen, potonganHarga, gratis, catatan };
}

export const notaKosong = (n: Nota) =>
  !n.diskonPersen && !n.potonganHarga && n.gratis.length === 0 && !n.catatan;

export function totalPotongan(n: Pick<Nota, "diskonPersen" | "potonganHarga">, subtotal: number): number {
  return Math.round((subtotal * n.diskonPersen) / 100) + n.potonganHarga;
}

// Bagi potongan ke tiap baris sebanding nilainya. Jumlah hasilnya selalu tepat sama
// dengan `potongan`, dan tidak ada baris yang jadi minus. Dibagi dalam rupiah bulat, kecuali ada harga
// yang memakai sen.
export function bagiPotongan(nilai: number[], potongan: number): number[] {
  const satuan = nilai.every(Number.isInteger) ? 1 : 100;
  const bulat = nilai.map((n) => Math.round(n * satuan));
  const total = bulat.reduce((s, n) => s + n, 0);
  if (total <= 0) return nilai.map(() => 0);
  const pot = Math.round(potongan * satuan);
  let kumulatif = 0;
  let sudah = 0;
  return bulat.map((n) => {
    kumulatif += n;
    const sampaiSini = Math.floor((pot * kumulatif) / total);
    const bagian = sampaiSini - sudah;
    sudah = sampaiSini;
    return bagian / satuan;
  });
}

// Potong stok untuk produk gratis. Masuk stok_hadiah, bukan stok_terjual, supaya
// jumlah terjual tetap cocok dengan omzet.
export async function potongGratis(client: PoolClient, penjualId: number, gratis: Gratis[]) {
  for (const g of gratis) {
    if (g.stok_id === null) continue;
    const r = await client.query("SELECT * FROM stok WHERE id = $1 AND penjual_id = $2 FOR UPDATE", [g.stok_id, penjualId]);
    const stok = r.rows[0];
    if (!stok) throw new GalatNota(`Stok untuk produk gratis ${g.nama} tidak ditemukan`);
    if (stok.stok_akhir < g.jumlah) {
      throw new GalatNota(`Stok ${stok.nama_barang} tidak cukup untuk produk gratis (sisa ${stok.stok_akhir})`);
    }
    await client.query("UPDATE stok SET stok_hadiah = stok_hadiah + $1, stok_akhir = stok_akhir - $1 WHERE id = $2", [
      g.jumlah,
      g.stok_id,
    ]);
    g.nama = stok.nama_barang;
  }
}

// Setelah satu baris transaksi dibatalkan: bila itu baris terakhir keranjangnya,
// produk gratisnya ikut kembali ke stok. Mengembalikan pemilik nota, atau null.
export async function batalkanNotaKosong(client: PoolClient, notaId: number): Promise<number | null> {
  const nota = (await client.query("SELECT * FROM kasir_nota WHERE id = $1 FOR UPDATE", [notaId])).rows[0];
  if (!nota) return null;
  const sisa = await client.query("SELECT 1 FROM transaksi_kasir WHERE nota_id = $1 LIMIT 1", [notaId]);
  if (sisa.rowCount) return null;
  for (const g of nota.gratis as Gratis[]) {
    if (g.stok_id === null) continue;
    await client.query(
      `UPDATE stok SET stok_hadiah = GREATEST(stok_hadiah - $1, 0),
                       stok_akhir = stok_awal - stok_terjual - GREATEST(stok_hadiah - $1, 0)
       WHERE id = $2`,
      [g.jumlah, g.stok_id]
    );
  }
  await client.query("DELETE FROM kasir_nota WHERE id = $1", [notaId]);
  return nota.penjual_id;
}
