// Where the bike was seen last.
import { memo } from 'react'
import type { Position } from '@/lib/tracker'

export const PositionCard = memo(function PositionCard({ position }: { position: Position | null }) {
  if (!position) {
    return <p>This bike has not sent its position.</p>
  }
  return (
    <p>
      {position.street}, at {position.seenAt}
    </p>
  )
})
