'use client'

import { useRouter } from 'next/navigation'
import { createBike } from '@/app/(depot)/bikes/new/actions'
import { leaveForm } from '@/lib/leave-form'

export function NewBikeForm() {
  const router = useRouter()

  function cancel() {
    leaveForm(router, document.referrer.startsWith(`${location.origin}/bikes?`) ? document.referrer : '/bikes')
  }

  return (
    <form action={createBike}>
      <input name="name" aria-label="Name" required />
      <input name="frame" aria-label="Frame number" required />
      <button type="submit">Save bike</button>
      <button type="button" onClick={cancel}>
        Cancel
      </button>
    </form>
  )
}
