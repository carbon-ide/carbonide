// Answers for staff who cannot sign in.
import Link from 'next/link'

export default function HelpPage() {
  return (
    <main>
      <h1>Help</h1>
      <a href="#lost-card">I lost my staff card</a>
      <p>Your staff number is on the front of your card.</p>
      <h2 id="lost-card">Lost cards</h2>
      <p>Ask the front desk for a new one.</p>
      <a href="https://status.example.com">System status</a>
      <Link href="/login">Back to signing in</Link>
    </main>
  )
}
