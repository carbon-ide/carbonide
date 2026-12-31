'use server'

import { redirect } from 'next/navigation'
import { sql } from '@/lib/db'
import { getUser } from '@/lib/session'

export async function createBike(formData: FormData) {
  const user = await getUser()
  if (!user) {
    return
  }
  const name = String(formData.get('name') ?? '')
  const frame = String(formData.get('frame') ?? '')
  const [bike] = await sql<{ id: string }[]>`
    insert into bikes (name, frame) values (${name}, ${frame}) returning id
  `
  redirect(`/bikes/${bike.id}`)
}
