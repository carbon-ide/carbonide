import { describe, expect, it } from 'vitest'
import { MAX_ZOOM, MIN_ZOOM, createViewKeeper, shownPart, viewOf } from './mapView'

const START = { x: 40, y: -20, zoom: 0.8 }
const SIZE = { width: 1000, height: 700 }

describe('the view of the map', () => {
  it('still has everything it showed when the center gets smaller, in the same middle', () => {
    const keep = createViewKeeper()
    expect(keep(START, SIZE)).toBeNull()
    const before = shownPart(START, SIZE)
    const size = { width: 860, height: 480 }
    const after = shownPart(keep(START, size)!, size)
    expect(after.x).toBeLessThanOrEqual(before.x + 0.001)
    expect(after.y).toBeLessThanOrEqual(before.y + 0.001)
    expect(after.x + after.width).toBeGreaterThanOrEqual(before.x + before.width - 0.001)
    expect(after.y + after.height).toBeGreaterThanOrEqual(before.y + before.height - 0.001)
    expect(after.x + after.width / 2).toBeCloseTo(before.x + before.width / 2)
    expect(after.y + after.height / 2).toBeCloseTo(before.y + before.height / 2)
  })

  it('does not drift while an edge is dragged, and comes back with the old size', () => {
    const keep = createViewKeeper()
    keep(START, SIZE)
    let view = START
    for (const width of [900, 700, 420, 640, 980, 1000]) {
      view = keep(view, { ...SIZE, width }) ?? view
    }
    expect(view.x).toBeCloseTo(START.x)
    expect(view.y).toBeCloseTo(START.y)
    expect(view.zoom).toBeCloseTo(START.zoom)
  })

  it('starts from what the user moved it to', () => {
    const keep = createViewKeeper()
    keep(START, SIZE)
    keep(START, { ...SIZE, width: 500 })
    const moved = { x: 300, y: 100, zoom: 1 }
    const part = shownPart(moved, { ...SIZE, width: 500 })
    expect(keep(moved, { ...SIZE, width: 600 })).toEqual(viewOf(part, { ...SIZE, width: 600 }))
  })

  it('ignores a map that is not on screen, and stays inside the zoom of the map', () => {
    const keep = createViewKeeper()
    keep(START, SIZE)
    expect(keep(START, { width: 0, height: 0 })).toBeNull()
    expect(keep(START, SIZE)).toBeNull()
    expect(viewOf({ x: 0, y: 0, width: 10, height: 10 }, SIZE).zoom).toBe(MAX_ZOOM)
    expect(viewOf({ x: 0, y: 0, width: 90_000, height: 10 }, SIZE).zoom).toBe(MIN_ZOOM)
  })
})
