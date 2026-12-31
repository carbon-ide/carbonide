import Link from 'next/link'
import type { Station } from '@/lib/stations'

export function StationTable({ stations }: { stations: Station[] }) {
  return (
    <table>
      <tbody>
        {stations.map((station) => (
          <Link key={station.id} href={`/stations/${station.id}`} legacyBehavior>
            <tr>
              <td>{station.name}</td>
              <td>{station.freeDocks}</td>
            </tr>
          </Link>
        ))}
      </tbody>
    </table>
  )
}
