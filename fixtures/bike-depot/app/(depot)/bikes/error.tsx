'use client'

export default function BikesError({ reset }: { reset: () => void }) {
  return (
    <>
      <p>The bikes could not be loaded.</p>
      <button onClick={reset}>Try again</button>
    </>
  )
}
