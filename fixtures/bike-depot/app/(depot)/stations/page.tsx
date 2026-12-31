// Every station, with its free docks.
import { Notices } from '@/components/Notices'
import { StationTable } from '@/components/StationTable'
import { getStations } from '@/lib/stations'

export default async function StationsPage() {
  const stations = await getStations()
  return (
    <>
      <h1>Stations</h1>
      <Notices />
      <StationTable stations={stations} />
    </>
  )
}
