import Link from 'next/link'
import { getRepairs } from '@/lib/repairs'

type Props = { searchParams: Promise<{ bike?: string }> }

export default async function RepairsPage({ searchParams }: Props) {
  const { bike } = await searchParams
  const repairs = await getRepairs(bike)
  return (
    <>
      <h1>Repairs</h1>
      <ul>
        {repairs.map((repair) => (
          <li key={repair.id}>
            <Link href={`/repairs/${repair.id}`}>{repair.problem}</Link>
          </li>
        ))}
      </ul>
    </>
  )
}
