import { sql } from '@/lib/db'

export type Bike = {
  id: string
  name: string
  frame: string
  state: string
  stationId: string
  ridesPerDay: number[]
}

export type Ride = { id: string; riderId: string; riderName: string }

export async function getBikes(station?: string, state?: string) {
  return sql<Bike[]>`
    select * from bike_overview
    where (${station ?? null}::text is null or "stationId" = ${station ?? null})
    and (${state ?? null}::text is null or state = ${state ?? null})
  `
}

/** Name, state and rides of one bike. */
export async function getBike(bikeId: string): Promise<Bike | null> {
  const [bike] = await sql<Bike[]>`select * from bike_overview where id = ${bikeId}`
  return bike ?? null
}

export async function getRetiredBikes() {
  return sql<Bike[]>`select * from bike_overview where state = 'retired'`
}

export async function getRides(bikeId: string) {
  return sql<Ride[]>`select * from ride_overview where "bikeId" = ${bikeId}`
}
