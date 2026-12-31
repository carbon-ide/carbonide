import { sql } from '@/lib/db'

export type Notice = { id: string; text: string; address: string }

export async function getNotices() {
  return sql<Notice[]>`select id, text, address from notices where shown`
}
