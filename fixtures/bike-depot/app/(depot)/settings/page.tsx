import Link from 'next/link'

export default function SettingsPage() {
  return (
    <>
      <h1>Settings</h1>
      <p>Your name and PIN are managed by the office.</p>
      <Link href="/help">Help</Link>
    </>
  )
}
