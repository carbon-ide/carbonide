import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getDocks, getStation } from '@/lib/stations'

type Props = { params: Promise<{ stationId: string }> }

export default async function StationPage({ params }: Props) {
  const { stationId } = await params
  const station = await getStation(stationId)
  if (!station) {
    notFound()
  }
  const docks = await getDocks(stationId)
  return (
    <>
      <h1>{station.name}</h1>
      <Link href={`/bikes?station=${stationId}`}>Bikes at this station</Link>
      <ul>
        {docks.map((dock) => (
          <li key={dock.id}>
            <Link href={`/stations/${stationId}/docks/${dock.id}`}>{dock.name}</Link>
          </li>
        ))}
      </ul>
    </>
  )
}
