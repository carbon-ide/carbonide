// All bikes, by station or by state.
import Link from 'next/link'
import { getBikes } from '@/lib/bikes'

type Props = { searchParams: Promise<{ station?: string; state?: string }> }

export default async function BikesPage({ searchParams }: Props) {
  const { station, state } = await searchParams
  const bikes = await getBikes(station, state)
  return (
    <>
      <h1>Bikes</h1>
      <Link href="/bikes?state=broken">Only broken bikes</Link>
      <Link href="/bikes/new">Add bike</Link>
      <ul>
        {bikes.map((bike) => (
          <li key={bike.id}>
            <Link href={`/bikes/${bike.id}`}>{bike.name}</Link>
          </li>
        ))}
      </ul>
    </>
  )
}
