'use server'

import { redirect } from 'next/navigation'
import { sql } from '@/lib/db'

export async function createBike(formData: FormData) {
  const name = String(formData.get('name') ?? '')
  const frame = String(formData.get('frame') ?? '')
  const [bike] = await sql<{ id: string }[]>`
    insert into bikes (name, frame) values (${name}, ${frame}) returning id
  `
  redirect(`/bikes/${bike.id}`)
}
