import { describe, expect, it } from 'vitest'
import { DEFAULT_APPEARANCE, fontStack, parseAppearance, zoomOf } from './appearance'
import {
  BUILT_IN_THEMES,
  CARBONIDE_DARK,
  CARBONIDE_LIGHT,
  contrast,
  parseThemeFile,
  ratioText,
  setThemeColor,
  THEME_COLORS,
  weakPairs,
  writeThemeFile
} from './themes'

describe('contrast warnings', () => {
  it('has none for the built-in themes', () => {
    expect(BUILT_IN_THEMES.flatMap(({ colors }) => weakPairs(colors))).toEqual([])
  })

  it('names the text, its background and the ratio, the worst first', () => {
    const { colors } = CARBONIDE_LIGHT
    const weak = weakPairs({ ...colors, 'text.muted': '#c0c8d8', 'button.text': colors.button })
    expect(weak[0]).toEqual({ front: 'button.text', back: 'button', ratio: 1 })
    expect(new Set(weak.slice(1).map(({ front }) => front))).toEqual(new Set(['text.muted']))
    expect(weak.map(({ ratio }) => ratio)).toEqual(weak.map(({ ratio }) => ratio).sort((a, b) => a - b))
  })

  it('never rounds a contrast that is too low up to 4.5', () => {
    expect(ratioText(contrast('#777777', '#ffffff'))).toBe('4.4 to 1')
    expect(ratioText(4.5)).toBe('4.5 to 1')
  })
})

describe('setThemeColor', () => {
  it('changes only that value, and keeps the order and unknown entries', () => {
    const text = '{\n  "author": "me",\n  "code": {"keyword": "#111111"},\n  "colors": {"text": "#222", "glow": 1}\n}\n'
    expect(setThemeColor(text, 'text', '#abcdef')).toBe(text.replace('#222', '#ABCDEF'))
    expect(setThemeColor(text, 'function', '#abcdef')).toBe(
      text.replace('"#111111"', '"#111111", "function": "#ABCDEF"')
    )
    const added = setThemeColor(text, 'removed', '#abcdef')
    expect(JSON.parse(added)).toEqual({ ...JSON.parse(text), changes: { removed: '#ABCDEF' } })
  })
})

describe('writeThemeFile', () => {
  it('writes a file that reads back as the same theme', () => {
    const theme = {
      name: 'Kelp',
      type: 'dark',
      extends: 'carbonide-dark',
      colors: CARBONIDE_DARK.colors,
      terminal: { ansiRed: '#ff0000' },
      source: 'vscode'
    } as const
    const text = writeThemeFile(theme)
    expect(parseThemeFile(text, 'kelp.json')).toEqual({ ok: true, theme, notes: [] })
    expect(THEME_COLORS.every((name) => text.includes(`"${name}"`))).toBe(true)
  })
})

describe('appearance', () => {
  it('keeps only fonts and sizes from the lists', () => {
    expect(parseAppearance({ font: 'Menlo', textSize: 14 })).toEqual({ font: 'Menlo', textSize: 14 })
    expect(parseAppearance({ font: 'url(x)', textSize: 13.5 })).toEqual({})
    expect(parseAppearance(null)).toEqual({})
  })

  it('falls back to the font of the app, and scales from the usual size', () => {
    expect(fontStack('Menlo')).toBe('"Menlo", "Spline Sans Mono", monospace')
    expect(fontStack(DEFAULT_APPEARANCE.font)).toBe('"Spline Sans Mono", monospace')
    expect(zoomOf(DEFAULT_APPEARANCE.textSize)).toBe(1)
  })
})
