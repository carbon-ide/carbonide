import { sql } from '@/lib/db'
import { getUser } from '@/lib/session'

export async function POST(request: Request) {
  const user = await getUser()
  if (!user) {
    return new Response(null, { status: 401 })
  }
  const { text } = (await request.json()) as { text: string }
  await sql`insert into shift_notes (staff_id, text) values (${user.id}, ${text})`
  return new Response(null, { status: 204 })
}
