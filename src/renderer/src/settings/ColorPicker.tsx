import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react'
import { isHexColor, longHex } from '../../../shared/themes'
import { Field, noteDialogClosed } from '../ui'
import { hexToHsv, hsvToHex, type Hsv } from './color'

const percent = (part: number): number => Math.round(part * 100)
const within = (value: number): number => Math.min(1, Math.max(0, value))

const HUES = `linear-gradient(to right, ${[0, 60, 120, 180, 240, 300, 360]
  .map((h) => hsvToHex({ h, s: 1, v: 1 }))
  .join(', ')})`
const DARK = `linear-gradient(to top, ${hsvToHex({ h: 0, s: 0, v: 0 })}, transparent)`

/** Changes one color. Every step is given on at once, so the whole window shows it. */
export function ColorPicker({
  name,
  value,
  reads,
  onChange,
  onClose
}: {
  name: string
  value: string
  /** Whether text in or on this color can be read. Null when no text has to do with it. */
  reads: { well: boolean; text: string } | null
  onChange: (value: string) => void
  onClose: () => void
}): ReactElement {
  const root = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLDivElement>(null)
  const [hsv, setHsv] = useState(() => hexToHsv(value))
  const [typed, setTyped] = useState<string | null>(null)
  // Gray has no hue, and rounding moves the others a little. So the own values stay until another color comes in.
  const shown = hsvToHex(hsv) === longHex(value) ? hsv : hexToHsv(value)

  const latestClose = useRef(onClose)
  latestClose.current = onClose
  useEffect(() => {
    area.current?.focus()
    root.current?.scrollIntoView?.({ block: 'nearest' })
    const onPress = (event: globalThis.PointerEvent): void => {
      if (!root.current?.contains(event.target as Node)) {
        latestClose.current()
      }
    }
    // A press on a part that cannot take the focus moves it out of the picker, and Escape still closes that. The key
    // must not get to the window, where it would stop the turn of the agent.
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented && !root.current?.closest('[hidden]')) {
        event.preventDefault()
        noteDialogClosed()
        latestClose.current()
      }
    }
    document.addEventListener('pointerdown', onPress)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPress)
      document.removeEventListener('keydown', onKey)
    }
  }, [])

  const change = (part: Partial<Hsv>): void => {
    const next = { ...shown, ...part }
    setHsv(next)
    setTyped(null)
    onChange(hsvToHex(next))
  }

  const onPoint = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.type === 'pointerdown') {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } else if (!(event.buttons & 1)) {
      return
    }
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect()
    if (width > 0 && height > 0) {
      change({ s: within((event.clientX - left) / width), v: within(1 - (event.clientY - top) / height) })
    }
  }

  const onAreaKey = (event: KeyboardEvent): void => {
    const step = event.shiftKey ? 0.1 : 0.01
    const steps: Record<string, Partial<Hsv>> = {
      ArrowLeft: { s: within(shown.s - step) },
      ArrowRight: { s: within(shown.s + step) },
      ArrowUp: { v: within(shown.v + step) },
      ArrowDown: { v: within(shown.v - step) }
    }
    const next = steps[event.key]
    if (next) {
      event.preventDefault()
      change(next)
    }
  }

  return (
    <div ref={root} className="color-picker" role="dialog" aria-label={`Color of ${name}`}>
      <div
        ref={area}
        className="color-picker__area"
        role="slider"
        tabIndex={0}
        aria-label="Saturation and brightness"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent(shown.s)}
        aria-valuetext={`Saturation ${percent(shown.s)}%, brightness ${percent(shown.v)}%`}
        style={{
          backgroundImage: `${DARK}, linear-gradient(to right, ${hsvToHex({ h: 0, s: 0, v: 1 })}, ${hsvToHex({ h: shown.h, s: 1, v: 1 })})`
        }}
        onKeyDown={onAreaKey}
        onPointerDown={onPoint}
        onPointerMove={onPoint}
      >
        <span
          className="color-picker__point"
          style={{ left: `${shown.s * 100}%`, top: `${(1 - shown.v) * 100}%`, background: longHex(value) }}
        />
      </div>
      <input
        className="color-picker__hue"
        type="range"
        aria-label="Hue"
        min={0}
        max={360}
        value={Math.round(shown.h)}
        style={{ backgroundImage: HUES }}
        onChange={(event) => change({ h: Number(event.target.value) })}
      />
      <div className="color-picker__foot">
        <Field
          label="Hex color"
          spellCheck={false}
          autoComplete="off"
          value={typed ?? longHex(value).toUpperCase()}
          onChange={(event) => {
            const text = event.target.value
            const hex = `#${text.trim().replace(/^#/, '')}`
            setTyped(text)
            if (isHexColor(hex)) {
              setHsv(hexToHsv(hex))
              onChange(longHex(hex))
            }
          }}
          onBlur={() => setTyped(null)}
        />
        {reads ? (
          <span className={reads.well ? 'color-picker__reads' : 'color-picker__reads color-picker__reads--weak'} role="status">
            {reads.text}
          </span>
        ) : null}
      </div>
    </div>
  )
}
