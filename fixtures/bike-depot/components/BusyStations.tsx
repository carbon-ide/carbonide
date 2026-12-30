import Link from 'next/link'
import type { BusyStation } from '@/lib/reports'

export function BusyStations({ stations }: { stations: BusyStation[] }) {
  return (
    <ol>
      {stations.map((station) => (
        <li key={station.id}>
          <Link href={`/stations/${station.id}`}>{station.name}</Link>
        </li>
      ))}
    </ol>
  )
}
