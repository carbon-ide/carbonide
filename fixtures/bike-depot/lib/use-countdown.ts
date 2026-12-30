'use client'

import { useEffect, useState } from 'react'

/** Counts down to zero. It stands still until `restart` is called. */
export function useCountdown(seconds: number) {
  const [secondsLeft, setSecondsLeft] = useState(0)

  useEffect(() => {
    if (secondsLeft === 0) {
      return
    }
    const timer = setTimeout(() => setSecondsLeft(secondsLeft - 1), 1000)
    return () => clearTimeout(timer)
  }, [secondsLeft])

  return { secondsLeft, restart: () => setSecondsLeft(seconds) }
}
