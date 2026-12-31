import type { PoolClient } from "pg";

// Site tempat kang lauk jaga hari ini, untuk dicap ke transaksi. NULL bila belum diisi.
export async function siteHariIni(db: Pick<PoolClient, "query">, penjualId: number): Promise<string | null> {
  const r = await db.query("SELECT site FROM penjual_site WHERE penjual_id = $1 AND tanggal = CURRENT_DATE", [penjualId]);
  return r.rows[0]?.site ?? null;
}
