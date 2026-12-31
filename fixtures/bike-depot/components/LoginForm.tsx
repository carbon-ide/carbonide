'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { signIn } from '@/app/login/actions'

export function LoginForm() {
  const router = useRouter()
  const [failed, setFailed] = useState(false)

  async function submit(formData: FormData) {
    const result = await signIn(formData)
    if (!result.ok) {
      setFailed(true)
      return
    }
    // The sign-in page should not come back with the back button.
    router.replace('/stations')
  }

  return (
    <form action={submit}>
      <input name="staffNumber" aria-label="Staff number" required />
      <input name="pin" type="password" aria-label="PIN" required />
      {failed ? <p role="alert">This number and PIN do not match.</p> : null}
      <button type="submit">Sign in</button>
    </form>
  )
}
