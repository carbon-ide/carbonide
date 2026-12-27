import { useReactFlow, type Viewport } from '@xyflow/react'
import { useEffect, type RefObject } from 'react'

export const MIN_ZOOM = 0.2
export const MAX_ZOOM = 2
/** The pixels that stay free around the whole map. */
export const FIT_SPACE = 32

type Size = { width: number; height: number }
/** A part of the map, in the units of the map. */
type Part = { x: number; y: number; width: number; height: number }

export function shownPart(view: Viewport, size: Size): Part {
  return {
    x: -view.x / view.zoom,
    y: -view.y / view.zoom,
    width: size.width / view.zoom,
    height: size.height / view.zoom
  }
}

/** The view that has all of `part` in the middle, as large as it fits. */
export function viewOf(part: Part, size: Size): Viewport {
  const fits = Math.min(size.width / part.width, size.height / part.height)
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, fits))
  return {
    x: size.width / 2 - (part.x + part.width / 2) * zoom,
    y: size.height / 2 - (part.y + part.height / 2) * zoom,
    zoom
  }
}

function sameView(a: Viewport, b: Viewport): boolean {
  return Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01 && Math.abs(a.zoom - b.zoom) < 0.0001
}

/**
 * Remembers what the map showed before its first change of size. Later changes start from the same part, so the view does
 * not drift while an edge is dragged and comes back when the old size does. Moving the map starts anew.
 */
export function createViewKeeper(): (view: Viewport, size: Size) => Viewport | null {
  let last: Size | null = null
  let kept: { part: Part; view: Viewport } | null = null
  return (view, size) => {
    // A map that is not on screen has no size.
    if (size.width === 0 || size.height === 0) {
      return null
    }
    const before = last
    last = size
    if (!before || (before.width === size.width && before.height === size.height)) {
      return null
    }
    const part = kept && sameView(kept.view, view) ? kept.part : shownPart(view, before)
    const next = viewOf(part, size)
    kept = { part, view: next }
    return next
  }
}

/** Keeps the same part of the map on screen when its element changes size. */
export function useKeepView(element: RefObject<HTMLElement | null>): void {
  const { getViewport, setViewport } = useReactFlow()
  useEffect(() => {
    const target = element.current
    if (!target || typeof ResizeObserver === 'undefined') {
      return
    }
    const keep = createViewKeeper()
    const observer = new ResizeObserver(() => {
      const next = keep(getViewport(), { width: target.clientWidth, height: target.clientHeight })
      if (next) {
        void setViewport(next)
      }
    })
    observer.observe(target)
    return () => observer.disconnect()
  }, [element, getViewport, setViewport])
}
