import { sql } from '@/lib/db'

export type Repair = { id: string; bikeId: string; problem: string; mechanic: string | null }

export async function getRepairs(bikeId?: string) {
  return sql<Repair[]>`
    select * from repair_overview where ${bikeId ?? null}::text is null or "bikeId" = ${bikeId ?? null}
  `
}

export async function getRepair(repairId: string): Promise<Repair | null> {
  const [repair] = await sql<Repair[]>`select * from repair_overview where id = ${repairId}`
  return repair ?? null
}
