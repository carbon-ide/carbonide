// How busy the depot is.
import { BusyStations } from '@/components/BusyStations'
import { RideChart } from '@/components/RideChart'
import { ShiftNote } from '@/components/ShiftNote'
import { getBusyStations, getRidesPerDay } from '@/lib/reports'

export default async function ReportsPage() {
  const days = await getRidesPerDay()
  const stations = await getBusyStations()
  return (
    <>
      <h1>Reports</h1>
      <RideChart days={days} />
      <BusyStations stations={stations} />
      <ShiftNote />
    </>
  )
}
