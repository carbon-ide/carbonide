// Name and state of a bike, and the way to its home station.
import Link from 'next/link'
import { ArrowLeft } from 'lucide-react'
import type { Bike } from '@/lib/bikes'

export function BikeHeader({ bike }: { bike: Bike }) {
  return (
    <header>
      <Link href="/bikes" aria-label="All bikes">
        <ArrowLeft size={16} />
      </Link>
      <h1>{bike.name}</h1>
      <p>{bike.state}</p>
      <Link href={`/stations/${bike.stationId}`}>Home station</Link>
    </header>
  )
}
