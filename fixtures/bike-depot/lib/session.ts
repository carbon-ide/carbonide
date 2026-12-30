// Who is signed in. The cookie holds the id of a row in the sessions table.
import { cookies } from 'next/headers'
import { sql } from '@/lib/db'

export type User = { id: string; name: string }

export async function getUser(): Promise<User | null> {
  const session = (await cookies()).get('depot-session')
  if (!session) {
    return null
  }
  const [user] = await sql<User[]>`
    select staff.id, staff.name from sessions join staff on staff.id = sessions.staff_id
    where sessions.id = ${session.value}
  `
  return user ?? null
}

export async function startSession(staffNumber: string, pin: string): Promise<boolean> {
  const [session] = await sql<{ id: string }[]>`
    insert into sessions (staff_id)
    select id from staff where number = ${staffNumber} and pin_hash = crypt(${pin}, pin_hash)
    returning id
  `
  if (!session) {
    return false
  }
  const store = await cookies()
  store.set('depot-session', session.id, { httpOnly: true, secure: true, sameSite: 'lax' })
  return true
}
