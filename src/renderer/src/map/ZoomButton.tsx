import { useViewport } from '@xyflow/react'
import type { ReactElement } from 'react'
import { Button } from '../ui'

/** On its own, because the zoom changes all the time while the map moves. */
export function ZoomButton({ onFit }: { onFit: () => void }): ReactElement {
  const percent = `${Math.round(useViewport().zoom * 100)}%`
  return (
    <Button
      kind="ghost"
      size="small"
      className="map-zoom"
      aria-label={`Zoom ${percent}. Show the whole map`}
      title="Show the whole map"
      onClick={onFit}
    >
      {percent}
    </Button>
  )
}
