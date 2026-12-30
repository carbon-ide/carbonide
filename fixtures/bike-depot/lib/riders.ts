import { sql } from '@/lib/db'

export type Rider = { id: string; name: string; bikeId: string | null }

export async function getRiders() {
  return sql<Rider[]>`select * from rider_overview order by name`
}

export async function getRider(riderId: string): Promise<Rider | null> {
  const [rider] = await sql<Rider[]>`select * from rider_overview where id = ${riderId}`
  return rider ?? null
}
