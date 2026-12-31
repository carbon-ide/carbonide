'use server'

import { startSession } from '@/lib/session'

export async function signIn(formData: FormData) {
  const staffNumber = String(formData.get('staffNumber') ?? '')
  const pin = String(formData.get('pin') ?? '')
  return { ok: await startSession(staffNumber, pin) }
}
