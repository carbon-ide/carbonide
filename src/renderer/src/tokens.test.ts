/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { BUILT_IN_THEMES, colorVariable, THEME_COLORS, type Theme, type ThemeColor } from '../../shared/themes'

const rendererDir = dirname(fileURLToPath(import.meta.url))
const read = (path: string): string => readFileSync(join(rendererDir, path), 'utf8')
const withoutComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '')
const tokensCss = withoutComments(read('tokens.css'))
const stylesCss = withoutComments(read('styles.css'))

/** Every file that the window is made of. */
const sources = [
  '../index.html',
  ...readdirSync(rendererDir, { recursive: true, encoding: 'utf8' }).filter(
    (path) => /\.(css|tsx?|svg)$/.test(path) && !/\.(test|fixtures?)\.tsx?$/.test(path)
  )
]

type Rule = { selector: string; values: Map<string, string> }

const rules: Rule[] = [...stylesCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector = '', body = '']) => ({
  selector: selector.trim(),
  values: new Map(
    [...body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map(([, name = '', value = '']) => [name, value.trim()])
  )
}))

function luminance(hex: string): number {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((start) => {
    const part = Number.parseInt(hex.slice(start, start + 2), 16) / 255
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(theme: Theme, front: ThemeColor, back: ThemeColor): number {
  const [light = 0, dark = 0] = [theme.colors[front], theme.colors[back]].map(luminance).sort((a, b) => b - a)
  return (light + 0.05) / (dark + 0.05)
}

const byVariable = new Map(THEME_COLORS.map((name) => [`var(${colorVariable(name)})`, name]))

/** The places where text of a color stands on a background that another rule sets. */
const SURFACES: ThemeColor[] = [
  'app.background',
  'panel.background',
  'map.background',
  'raised.background',
  'card.background'
]
const PAIRS: Array<[ThemeColor, ThemeColor]> = [
  ...(['text', 'text.muted', 'keyword', 'string', 'function', 'danger', 'needsYou'] as const).flatMap((front) =>
    SURFACES.map((back): [ThemeColor, ThemeColor] => [front, back])
  ),
  ['text', 'added'],
  ['text', 'removed'],
  ['text', 'border'],
  ['button.text', 'button']
]

describe('colors of the renderer', () => {
  it('finds the files', () => {
    expect(sources.length).toBeGreaterThan(50)
    expect(sources.every((path) => statSync(join(rendererDir, path)).isFile())).toBe(true)
  })

  it.each(sources)('has no fixed color in %s', (path) => {
    const text = withoutComments(read(path))
    // A hex color, a color function, or a named color as the value of a property.
    expect(text).not.toMatch(/(?<![\w&/])#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b/i)
    expect(text).not.toMatch(/\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/i)
    expect(text).not.toMatch(/(?:color|background|fill|stroke|border)["']?\s*[:=]\s*\{?["']?(?:white|black|gr[ae]y|red)\b/i)
  })

  it('uses only names that a theme has', () => {
    const known = new Set(THEME_COLORS.map(colorVariable))
    const used = sources.flatMap((path) => read(path).match(/--color-[a-z-]*[a-z]/g) ?? [])
    expect(used.length).toBeGreaterThan(100)
    expect([...new Set(used)].filter((name) => !known.has(name))).toEqual([])
    expect(stylesCss).not.toMatch(/--color-[a-z-]+\s*:/)
  })

  it('declares every other variable that it uses', () => {
    const declared = new Set((tokensCss + stylesCss).match(/--[a-z-]+(?=\s*:)/g))
    const used = (stylesCss.match(/(?<=var\()--[a-z-]+/g) ?? []).filter((name) => !name.startsWith('--color-'))
    expect(used.filter((name) => !declared.has(name))).toEqual([])
  })
})

describe.each(BUILT_IN_THEMES.map((theme) => [theme.name, theme] as const))('contrast of %s', (_name, theme) => {
  it('is at least 4.5 to 1 for text on every surface', () => {
    const weak = PAIRS.map(([front, back]) => [front, back, contrast(theme, front, back)] as const)
      .filter(([, , ratio]) => ratio < 4.5)
      .map(([front, back, ratio]) => `${front} on ${back}: ${ratio.toFixed(2)}`)
    expect(weak).toEqual([])
  })

  it('is at least 4.5 to 1 in every rule that sets both colors', () => {
    const pairs = rules.flatMap(({ selector, values }) => {
      const front = byVariable.get(values.get('color') ?? '')
      const back = byVariable.get(values.get('background') ?? '')
      return front && back ? [{ selector, ratio: contrast(theme, front, back) }] : []
    })
    expect(pairs.length).toBeGreaterThan(15)
    expect(pairs.filter(({ ratio }) => ratio < 4.5)).toEqual([])
  })
})

describe('font', () => {
  it('is Spline Sans Mono everywhere, from files of the app', () => {
    expect(tokensCss).toContain('--font-ui: "Spline Sans Mono", monospace;')
    const families = rules.flatMap(({ values }) => values.get('font-family') ?? [])
    expect(new Set(families)).toEqual(new Set(["'Spline Sans Mono'", 'var(--font-ui)']))
    const files = [...stylesCss.matchAll(/url\('([^']+)'\)/g)].map(([, path = '']) => path)
    expect(files).toHaveLength(6)
    for (const file of files) {
      expect(readFileSync(join(rendererDir, file)).subarray(0, 4).toString('latin1'), file).toBe('wOF2')
    }
  })

  it('ships with its license', () => {
    // Vite copies the public folder into the build as it is.
    const license = read('../public/licenses/SplineSansMono-OFL.txt')
    expect(license).toContain('The Spline Sans Mono Project Authors')
    expect(license).toContain('SIL OPEN FONT LICENSE Version 1.1')
  })
})

describe('first paint', () => {
  it('leaves the color to the window until the theme is set', () => {
    const page = read('../index.html')
    expect(page).not.toMatch(/background\s*:|color-scheme/)
    const main = read('main.tsx')
    expect(main.indexOf('startTheme(')).toBeGreaterThan(-1)
    expect(main.indexOf('startTheme(')).toBeLessThan(main.indexOf('createRoot(root)'))
  })
})
