'use server'

import { revalidatePath } from 'next/cache'
import { sql } from '@/lib/db'
import { getUser } from '@/lib/session'

/** Restarts the small computer on the bike. */
export async function restart(bikeId: string) {
  const user = await getUser()
  if (!user) {
    return { ok: false }
  }
  await sql`insert into restarts (bike_id, asked_by) values (${bikeId}, ${user.id})`
  return { ok: true }
}

export async function renameBike(formData: FormData) {
  const user = await getUser()
  if (!user) {
    return
  }
  const bikeId = String(formData.get('bikeId') ?? '')
  const name = String(formData.get('name') ?? '')
  await sql`update bikes set name = ${name} where id = ${bikeId}`
  revalidatePath(`/bikes/${bikeId}`)
}
