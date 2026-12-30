/**
 * The fonts that the user can choose. Only these names reach the CSS. The first one is part of the app, and the others
 * are offered when the computer has them.
 */
export const CODE_FONTS = [
  'Spline Sans Mono',
  'Cascadia Code',
  'Consolas',
  'Courier New',
  'DejaVu Sans Mono',
  'Fira Code',
  'Geist Mono',
  'Hack',
  'IBM Plex Mono',
  'JetBrains Mono',
  'Liberation Mono',
  'Menlo',
  'Monaco',
  'SF Mono',
  'Source Code Pro',
  'Ubuntu Mono'
] as const
export type CodeFont = (typeof CODE_FONTS)[number]

/** The sizes of ordinary text in pixels. The rest of the window grows with it. */
export const TEXT_SIZES = [10, 11, 12, 13, 14, 15, 16, 18, 20] as const
export type TextSize = (typeof TEXT_SIZES)[number]

export type AppearanceSettings = { font: CodeFont; textSize: TextSize }

export const DEFAULT_APPEARANCE: AppearanceSettings = { font: 'Spline Sans Mono', textSize: 12 }

/** Keeps the fields that are valid. */
export function parseAppearance(value: unknown): Partial<AppearanceSettings> {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<AppearanceSettings>
  return {
    ...(raw.font && CODE_FONTS.includes(raw.font) ? { font: raw.font } : {}),
    ...(raw.textSize && TEXT_SIZES.includes(raw.textSize) ? { textSize: raw.textSize } : {})
  }
}

export function zoomOf(textSize: TextSize): number {
  return textSize / DEFAULT_APPEARANCE.textSize
}

/** The value of the CSS font. The font of the app stands in for one that was removed from the computer. */
export function fontStack(font: CodeFont): string {
  const own = DEFAULT_APPEARANCE.font
  const names = CODE_FONTS.includes(font) && font !== own ? [font, own] : [own]
  return [...names.map((name) => `"${name}"`), 'monospace'].join(', ')
}
