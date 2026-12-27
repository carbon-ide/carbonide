import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react'
import type { Panel } from '../../../shared/panels'
import type { Panels } from './panels'

const KEY_STEP = 16
/** How far below its smallest size a panel has to be dragged before it closes. */
export const CLOSE_DISTANCE = 60
/** A press that moves less than this is a click, so a double-click does not change the size. */
const DRAG_THRESHOLD = 3

/** The edge between a panel and the center. It can be dragged, moved with the arrow keys, and reset with a double-click. */
export function PanelEdge({
  panel,
  label,
  controls,
  panels
}: {
  panel: Panel
  label: string
  /** The id of the panel. */
  controls: string
  panels: Panels
}): ReactElement {
  const { size, min, max } = panels.shown[panel]
  const horizontal = panel === 'bottom'
  const press = useRef<{ at: number; size: number; moved: boolean; root: string | null } | null>(null)
  /** Where the label stands along the edge. */
  const [place, setPlace] = useState(0)
  const drag = panels.drag?.panel === panel ? panels.drag : null

  const cancel = (): void => {
    const dragged = press.current?.moved
    press.current = null
    if (dragged) {
      panels.cancelDrag()
    }
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const start = press.current
    if (!start) {
      return
    }
    if (start.root !== panels.root) {
      // Another project opened while the button was held down. Its panels need a press of their own.
      press.current = null
      return
    }
    const moved = (horizontal ? event.clientY : event.clientX) - start.at
    if (!start.moved && Math.abs(moved) < DRAG_THRESHOLD) {
      return
    }
    start.moved = true
    // Only the left panel grows when its edge moves to the right.
    const wanted = start.size + (panel === 'left' ? moved : -moved)
    const box = event.currentTarget.getBoundingClientRect()
    setPlace(horizontal ? event.clientX - box.left : event.clientY - box.top)
    panels.dragTo({
      panel,
      size: Math.round(Math.min(max, Math.max(min, wanted))),
      closing: wanted < min - CLOSE_DISTANCE
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && press.current?.moved) {
      // Escape would also stop the turn of the agent.
      event.preventDefault()
      event.stopPropagation()
      cancel()
      return
    }
    const [grow, shrink] = horizontal
      ? ['ArrowUp', 'ArrowDown']
      : panel === 'left'
        ? ['ArrowRight', 'ArrowLeft']
        : ['ArrowLeft', 'ArrowRight']
    const next =
      event.key === grow
        ? size + KEY_STEP
        : event.key === shrink
          ? size - KEY_STEP
          : event.key === 'Home'
            ? min
            : event.key === 'End'
              ? max
              : null
    if (event.key === 'Enter') {
      event.preventDefault()
      panels.reset(panel)
    } else if (next !== null) {
      event.preventDefault()
      panels.resize(panel, Math.min(max, Math.max(min, next)))
    }
  }

  return (
    <div
      className={[
        'panel-edge',
        horizontal ? 'panel-edge--horizontal' : 'panel-edge--vertical',
        drag ? 'panel-edge--dragged' : ''
      ]
        .filter(Boolean)
        .join(' ')}
      role="separator"
      aria-label={label}
      aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      aria-controls={controls}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={size}
      aria-valuetext={`${size} pixels`}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onDoubleClick={() => panels.reset(panel)}
      onPointerDown={(event) => {
        if (event.button !== 0) {
          return
        }
        event.currentTarget.setPointerCapture?.(event.pointerId)
        press.current = { at: horizontal ? event.clientY : event.clientX, size, moved: false, root: panels.root }
      }}
      onPointerMove={onPointerMove}
      onPointerUp={() => {
        const dragged = press.current?.moved
        press.current = null
        if (dragged) {
          panels.drop()
        }
      }}
      onPointerCancel={cancel}
      // It also ends after a normal release, when there is nothing left to cancel.
      onLostPointerCapture={cancel}
    >
      {drag ? (
        <span className="panel-edge__size" style={horizontal ? { left: place } : { top: place }} aria-hidden="true">
          {drag.closing ? 'Close' : `${drag.size} px`}
        </span>
      ) : null}
    </div>
  )
}
