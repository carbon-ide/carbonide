// Bikes that are no longer in use.
import { getRetiredBikes } from '@/lib/bikes'

export default async function RetiredBikesPage() {
  const bikes = await getRetiredBikes()
  return (
    <>
      <h1>Retired bikes</h1>
      <ul>
        {bikes.map((bike) => (
          <li key={bike.id}>{bike.name}</li>
        ))}
      </ul>
    </>
  )
}
