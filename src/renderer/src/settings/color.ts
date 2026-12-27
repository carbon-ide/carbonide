import { longHex } from '../../../shared/themes'

/** Hue from 0 to 360, saturation and brightness from 0 to 1. */
export type Hsv = { h: number; s: number; v: number }

export function hsvToHex({ h, s, v }: Hsv): string {
  const part = (offset: number): string => {
    const at = (offset + h / 60) % 6
    const value = v - v * s * Math.max(0, Math.min(at, 4 - at, 1))
    return Math.round(value * 255)
      .toString(16)
      .padStart(2, '0')
  }
  return `#${part(5)}${part(3)}${part(1)}`
}

export function hexToHsv(hex: string): Hsv {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map(
    (start) => Number.parseInt(longHex(hex).slice(start, start + 2), 16) / 255
  )
  const v = Math.max(red, green, blue)
  const range = v - Math.min(red, green, blue)
  if (range === 0) {
    return { h: 0, s: 0, v }
  }
  const sector =
    v === red ? (green - blue) / range : v === green ? 2 + (blue - red) / range : 4 + (red - green) / range
  return { h: (sector * 60 + 360) % 360, s: range / v, v }
}
