// One dock, and the bike that stands in it.
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getDock } from '@/lib/stations'

type Props = { params: Promise<{ stationId: string; dockId: string }> }

export default async function DockPage({ params }: Props) {
  const { stationId, dockId } = await params
  const dock = await getDock(stationId, dockId)
  if (!dock) {
    notFound()
  }
  return (
    <>
      <h1>{dock.name}</h1>
      {dock.bikeId ? <Link href={`/bikes/${dock.bikeId}`}>Open bike</Link> : <p>This dock is free.</p>}
    </>
  )
}
