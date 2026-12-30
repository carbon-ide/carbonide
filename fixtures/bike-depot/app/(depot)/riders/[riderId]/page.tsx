import { notFound } from 'next/navigation'
import { OpenBikeButton } from '@/components/OpenBikeButton'
import { getRider } from '@/lib/riders'

type Props = { params: Promise<{ riderId: string }> }

export default async function RiderPage({ params }: Props) {
  const { riderId } = await params
  const rider = await getRider(riderId)
  if (!rider) {
    notFound()
  }
  return (
    <>
      <h1>{rider.name}</h1>
      {rider.bikeId ? <OpenBikeButton bikeId={rider.bikeId} /> : <p>Not on a bike right now.</p>}
    </>
  )
}
