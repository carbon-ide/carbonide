// Sign in with your staff number.
import { LoginForm } from '@/components/LoginForm'

export default function LoginPage() {
  return (
    <main>
      <h1>Bike depot</h1>
      <LoginForm />
      <a href="/help">Help with signing in</a>
    </main>
  )
}
