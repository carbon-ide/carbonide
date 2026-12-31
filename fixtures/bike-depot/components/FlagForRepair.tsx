// Starts a repair for a bike and opens it.
import { redirect } from 'next/navigation'
import { sql } from '@/lib/db'
import { getUser } from '@/lib/session'

export function FlagForRepair({ bikeId }: { bikeId: string }) {
  async function startRepair(formData: FormData) {
    'use server'
    const user = await getUser()
    if (!user) {
      return
    }
    const problem = String(formData.get('problem') ?? '')
    const [repair] = await sql<{ id: string }[]>`
      insert into repairs (bike_id, problem) values (${bikeId}, ${problem}) returning id
    `
    redirect(`/repairs/${repair.id}`)
  }

  return (
    <form action={startRepair}>
      <input name="problem" aria-label="What is wrong?" required />
      <button type="submit">Send to repair</button>
    </form>
  )
}
