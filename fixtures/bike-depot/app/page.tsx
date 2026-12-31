// Sends you to the stations, or to the sign-in page.
import { redirect } from 'next/navigation'
import { getUser } from '@/lib/session'

export default async function StartPage() {
  const user = await getUser()
  if (user) {
    redirect('/stations')
  }
  redirect('/login')
}
