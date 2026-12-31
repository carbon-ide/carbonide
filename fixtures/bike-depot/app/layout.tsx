import type { ReactNode } from 'react'

export const metadata = { title: 'Bike depot' }

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
