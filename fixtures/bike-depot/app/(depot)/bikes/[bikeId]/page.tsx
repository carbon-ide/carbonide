// One bike: where it is, how much it is used, and what you can do with it.
import { notFound } from 'next/navigation'
import { BikeHeader } from '@/components/bike'
import { BikeActions } from '@/components/BikeActions'
import { BikeTabs } from '@/components/BikeTabs'
import { FactCard } from '@/components/cards'
import { FlagForRepair } from '@/components/FlagForRepair'
import { PositionCard } from '@/components/PositionCard'
import { RideChart } from '@/components/RideChart'
import { getBike } from '@/lib/bikes'
import { getPosition } from '@/lib/tracker'

type Props = { params: Promise<{ bikeId: string }> }

export default async function BikePage({ params }: Props) {
  const { bikeId } = await params
  const bike = await getBike(bikeId)
  if (!bike) {
    notFound()
  }
  const position = await getPosition(bikeId)
  return (
    <>
      <BikeHeader bike={bike} />
      <BikeTabs bikeId={bikeId} />
      <FactCard title="Frame number" value={bike.frame} />
      <PositionCard position={position} />
      <RideChart days={bike.ridesPerDay} />
      <BikeActions bike={bike} />
      <FlagForRepair bikeId={bikeId} />
    </>
  )
}
