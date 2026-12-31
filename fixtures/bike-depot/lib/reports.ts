import { sql } from '@/lib/db'

export type BusyStation = { id: string; name: string }

/** Rides of the last seven days, over all bikes, oldest day first. */
export async function getRidesPerDay(): Promise<number[]> {
  const days = await sql<{ rides: number }[]>`select rides from rides_per_day order by day desc limit 7`
  return days.map((day) => day.rides).reverse()
}

export async function getBusyStations() {
  return sql<BusyStation[]>`select id, name from station_overview order by rides desc limit 5`
}
