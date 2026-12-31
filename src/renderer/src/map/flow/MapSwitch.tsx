import { useEffect, useId, useRef, type ReactElement, type RefObject } from 'react'
import type { MapView } from './view'

const NO_PAGES = 'No pages were found in this project'
const OPTIONS: Array<{ id: MapView; label: string }> = [
  { id: 'flow', label: 'Flow' },
  { id: 'files', label: 'Files' }
]

/**
 * Each view has its own copy of the switch in its bar. The copy of the view that comes on screen takes the keyboard from
 * the one that goes away.
 */
export function MapSwitch({
  view,
  shown,
  hasPages,
  takesFocus,
  onChange
}: {
  view: MapView
  /** Whether the bar with this copy is on screen. */
  shown: boolean
  hasPages: boolean
  /** Shared by both copies. True after a choice, until the other copy has the keyboard. */
  takesFocus: RefObject<boolean>
  onChange: (view: MapView) => void
}): ReactElement {
  const name = useId()
  const group = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (shown && takesFocus.current) {
      takesFocus.current = false
      group.current?.querySelector<HTMLInputElement>('input:checked')?.focus()
    }
  }, [shown, takesFocus])
  return (
    <div className="segmented" role="radiogroup" aria-label="View of the map" ref={group}>
      {OPTIONS.map(({ id, label }) => {
        const isOff = id === 'flow' && !hasPages
        return (
          <label key={id} title={isOff ? NO_PAGES : undefined}>
            <input
              type="radio"
              name={name}
              checked={view === id}
              disabled={isOff}
              onChange={() => {
                takesFocus.current = true
                onChange(id)
              }}
            />
            <span>
              {label}
              {isOff ? <span className="ui-visually-hidden">. {NO_PAGES}</span> : null}
            </span>
          </label>
        )
      })}
    </div>
  )
}
