import Link from 'next/link'
import { EmptyCard } from '@/components/cards'
import { getRides } from '@/lib/bikes'

type Props = { params: Promise<{ bikeId: string }> }

export default async function RidesPage({ params }: Props) {
  const { bikeId } = await params
  const rides = await getRides(bikeId)
  return (
    <>
      <h1>Rides</h1>
      <Link href={`/bikes/${bikeId}`}>Back to the bike</Link>
      {rides.length === 0 ? <EmptyCard text="Nobody has used this bike yet." /> : null}
      <ul>
        {rides.map((ride) => (
          <li key={ride.id}>
            <Link href={`/riders/${ride.riderId}`}>{ride.riderName}</Link>
          </li>
        ))}
      </ul>
    </>
  )
}
