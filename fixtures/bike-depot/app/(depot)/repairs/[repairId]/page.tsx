// What is wrong with a bike, and who works on it.
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getRepair } from '@/lib/repairs'

type Props = { params: Promise<{ repairId: string }> }

export default async function RepairPage({ params }: Props) {
  const { repairId } = await params
  const repair = await getRepair(repairId)
  if (!repair) {
    notFound()
  }
  return (
    <>
      <h1>{repair.problem}</h1>
      <p>{repair.mechanic ?? 'Nobody works on this yet.'}</p>
      <Link href={`/bikes/${repair.bikeId}`}>Open bike</Link>
    </>
  )
}
