import { sql } from '@/lib/db'

export type Station = { id: string; name: string; freeDocks: number }
export type Dock = { id: string; name: string; bikeId: string | null }

export async function getStations() {
  return sql<Station[]>`select * from station_overview order by name`
}

export async function getStation(stationId: string): Promise<Station | null> {
  const [station] = await sql<Station[]>`select * from station_overview where id = ${stationId}`
  return station ?? null
}

export async function getDocks(stationId: string) {
  return sql<Dock[]>`select * from dock_overview where "stationId" = ${stationId}`
}

export async function getDock(stationId: string, dockId: string): Promise<Dock | null> {
  const [dock] = await sql<Dock[]>`
    select * from dock_overview where "stationId" = ${stationId} and id = ${dockId}
  `
  return dock ?? null
}
