import Link from 'next/link'

export function BikeTabs({ bikeId }: { bikeId: string }) {
  return (
    <nav aria-label="Bike">
      <Link href={`/bikes/${bikeId}/rides`}>Rides</Link>
      <Link href={`/repairs?bike=${bikeId}`}>Repairs of this bike</Link>
    </nav>
  )
}
