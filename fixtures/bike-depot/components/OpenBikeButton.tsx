'use client'

import { useRouter } from 'next/navigation'

export function OpenBikeButton({ bikeId }: { bikeId: string }) {
  const router = useRouter()
  return <button onClick={() => router.push(`/bikes/${bikeId}`)}>Show current bike</button>
}
