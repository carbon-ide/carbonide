// Everything in here is for signed-in staff only.
import type { ReactNode } from 'react'
import { redirect } from 'next/navigation'
import { Sidebar } from '@/components/Sidebar'
import { getUser } from '@/lib/session'

export default async function DepotLayout({ children }: { children: ReactNode }) {
  const user = await getUser()
  if (!user) {
    redirect('/login')
  }
  return (
    <div className="depot">
      <Sidebar />
      <main>{children}</main>
    </div>
  )
}
