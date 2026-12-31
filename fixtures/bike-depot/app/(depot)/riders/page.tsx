// People with a bike pass.
import Link from 'next/link'
import { getRiders } from '@/lib/riders'

export default async function RidersPage() {
  const riders = await getRiders()
  return (
    <>
      <h1>Riders</h1>
      <ul>
        {riders.map((rider) => (
          <li key={rider.id}>
            <Link href={`/riders/${rider.id}`}>{rider.name}</Link>
          </li>
        ))}
      </ul>
    </>
  )
}
