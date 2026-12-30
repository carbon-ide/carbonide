'use client'

import { useTransition } from 'react'
import { renameBike, restart } from '@/app/(depot)/bikes/[bikeId]/actions'
import type { Bike } from '@/lib/bikes'
import { useCountdown } from '@/lib/use-countdown'

export function BikeActions({ bike }: { bike: Bike }) {
  const [busy, startTransition] = useTransition()
  const countdown = useCountdown(30)

  function restartComputer() {
    startTransition(async () => {
      const result = await restart(bike.id)
      if (result.ok) {
        countdown.restart()
      }
    })
  }

  return (
    <section>
      <button onClick={restartComputer} disabled={busy || countdown.secondsLeft > 0}>
        Restart computer
      </button>
      <form action={renameBike}>
        <input type="hidden" name="bikeId" value={bike.id} />
        <input name="name" aria-label="Name" defaultValue={bike.name} required />
        <button type="submit">Rename</button>
      </form>
    </section>
  )
}
