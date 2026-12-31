'use client'

export default function LoginError({ reset }: { reset: () => void }) {
  return (
    <main>
      <p>Signing in does not work right now.</p>
      <button onClick={reset}>Try again</button>
    </main>
  )
}
