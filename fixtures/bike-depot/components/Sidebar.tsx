import Link from 'next/link'
import { Settings } from 'lucide-react'

const dailyLinks = [
  { href: '/stations', label: 'Stations' },
  { href: '/bikes', label: 'Bikes' },
  { href: '/repairs', label: 'Repairs' }
]

export function Sidebar() {
  return (
    <nav aria-label="Main">
      <h2>Every day</h2>
      {dailyLinks.map((item) => (
        <Link key={item.href} href={item.href}>
          {item.label}
        </Link>
      ))}
      <h2>Office</h2>
      <Link href="/riders">Riders</Link>
      <Link href="/reports">Reports</Link>
      <Link href="/settings" aria-label="Settings">
        <Settings size={16} />
      </Link>
    </nav>
  )
}
