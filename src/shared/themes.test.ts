/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BUILT_IN_THEMES,
  CARBONIDE_DARK,
  CARBONIDE_LIGHT,
  MONOCHROME_DARK,
  colorVariable,
  contrast,
  DEFAULT_THEME_SETTINGS,
  isHexColor,
  parseThemeFile,
  parseThemeSettings,
  resolveTheme,
  terminalColors,
  TERMINAL_COLORS,
  textOn,
  THEME_COLORS,
  type ThemeFile
} from './themes'

const KELP = {
  name: 'Kelp',
  type: 'dark',
  extends: 'carbonide-dark',
  colors: { 'app.background': '#0E1B1C', text: '#E2EFEA' },
  code: { keyword: '#F2A6C0' },
  changes: { added: '#1F4A3B' }
}

function parsed(value: unknown): ThemeFile {
  const result = parseThemeFile(JSON.stringify(value), 'kelp.json')
  if (!result.ok) {
    throw new Error(result.error)
  }
  return result.theme
}

function errorOf(value: unknown): string {
  const result = parseThemeFile(typeof value === 'string' ? value : JSON.stringify(value), 'kelp.json')
  return result.ok ? 'no error' : result.error
}

describe('built-in themes', () => {
  it('have a hex color for every name', () => {
    for (const theme of BUILT_IN_THEMES) {
      expect(Object.keys(theme.colors).sort(), theme.id).toEqual([...THEME_COLORS].sort())
      expect(Object.values(theme.colors).every(isHexColor), theme.id).toBe(true)
    }
  })

  it('are theme files without unknown names, and have every color themselves', () => {
    const folder = join(import.meta.dirname, 'bundled-themes')
    const ids = readdirSync(folder).map((name) => name.replace(/\.json$/, ''))
    expect(ids.sort()).toEqual(BUILT_IN_THEMES.map(({ id }) => id).sort())
    for (const id of ids) {
      const result = parseThemeFile(readFileSync(join(folder, `${id}.json`), 'utf8'), `${id}.json`)
      expect(result, id).toMatchObject({ ok: true, notes: [] })
      expect(Object.keys(result.ok ? result.theme.colors : {}).sort(), id).toEqual([...THEME_COLORS].sort())
    }
  })

  it('cannot be replaced by another file', () => {
    const other = parsed({ ...KELP, extends: 'kelp' })
    expect(resolveTheme('carbonide-dark', () => other)).toEqual({ ok: true, theme: CARBONIDE_DARK })
  })

  it('names the CSS variables', () => {
    expect(colorVariable('text.muted')).toBe('--color-text-muted')
    expect(colorVariable('needsYou')).toBe('--color-needs-you')
    expect(new Set(THEME_COLORS.map(colorVariable)).size).toBe(THEME_COLORS.length)
  })
})

describe('textOn', () => {
  it('measures the contrast as WCAG does', () => {
    expect(contrast('#000', '#ffffff')).toBeCloseTo(21)
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2)
  })

  it('keeps a readable color, and otherwise finds one for any fill', () => {
    expect(textOn('#ebbe72', '#11161f')).toBe('#11161f')
    for (let gray = 0; gray < 256; gray += 1) {
      const fill = `#${gray.toString(16).padStart(2, '0').repeat(3)}`
      expect(contrast(textOn(fill, fill), fill), fill).toBeGreaterThanOrEqual(4.5)
    }
  })
})

describe('parseThemeFile', () => {
  it('reads a theme, with short colors written out', () => {
    expect(parsed({ ...KELP, colors: { text: '#Abc' } })).toEqual({
      name: 'Kelp',
      type: 'dark',
      extends: 'carbonide-dark',
      colors: { text: '#aabbcc', keyword: '#f2a6c0', added: '#1f4a3b' }
    })
    expect(parsed({ name: 'Day', type: 'light' }).extends).toBe('carbonide-light')
    expect(parsed({ name: 'Night', type: 'dark' }).extends).toBe('carbonide-dark')
  })

  it.each([
    'red',
    'rgb(1, 2, 3)',
    'var(--x)',
    'url(https://example.com/x.png)',
    '#fff; background: url(//example.com)',
    '#ffffff}body{display:none',
    '#ffffff\n',
    ' #ffffff',
    '#ffff',
    '#ffffffff',
    '#ggg',
    '',
    7,
    null,
    ['#ffffff'],
    { value: '#ffffff' }
  ])('refuses %j as a color, and names the file and the value', (value) => {
    const error = errorOf({ ...KELP, colors: { text: value } })
    expect(error).toMatch(/^kelp\.json: "text" must be a hex color such as "#1F4A3B", not /)
    expect(error).not.toMatch(/\n/)
  })

  it('says in plain words what else is wrong', () => {
    expect(errorOf('{ "name": "Kelp",\n nope }')).toMatch(/^kelp\.json: this is not valid JSON/)
    expect(errorOf('')).toMatch(/not valid JSON/)
    expect(errorOf([])).toMatch(/must be a JSON object/)
    expect(errorOf({ ...KELP, name: '' })).toMatch(/"name" must be a text/)
    expect(errorOf({ ...KELP, name: 'a\nb' })).toMatch(/"name" must be a text/)
    expect(errorOf({ ...KELP, type: 'blue' })).toBe('kelp.json: "type" must be "light" or "dark", not "blue".')
    expect(errorOf({ ...KELP, extends: 3 })).toMatch(/"extends" must be the name of a theme, not 3/)
    expect(errorOf({ ...KELP, code: 'red' })).toMatch(/"code" must be an object/)
    expect(errorOf({ ...KELP, name: 'x'.repeat(5000) }).length).toBeLessThan(200)
  })

  it('ignores names that are not colors, and never takes them over', () => {
    const text = '{"name":"K","type":"dark","css":"body{}","colors":{"__proto__":"#fff","keyword":"#fff","txt":"x"}}'
    const result = parseThemeFile(text, 'kelp.json')
    expect(result).toMatchObject({ ok: true, theme: { colors: {} } })
    expect(result.ok && Object.keys(result.theme)).toEqual(['name', 'type', 'extends', 'colors'])
    expect(result.ok && Object.keys(result.theme.colors)).toEqual([])
    expect(result.ok && result.notes).toHaveLength(3)
    expect(result.ok && result.notes[2]).toBe('kelp.json: "txt" in "colors" is not a color of Carbonide, so it is ignored.')
  })

  it('names a section that it does not know, but not other data', () => {
    const file = { ...KELP, $schema: 'x', author: 'me', tags: ['sea'], colours: { text: '#ffffff' } }
    expect(parseThemeFile(JSON.stringify(file), 'kelp.json')).toMatchObject({
      ok: true,
      notes: ['kelp.json: "colours" is not a section of a theme, so it is ignored.']
    })
  })
})

describe('resolveTheme', () => {
  const resolve = (files: Record<string, unknown>, id: string): ReturnType<typeof resolveTheme> =>
    resolveTheme(id, (name) => (Object.hasOwn(files, name) ? parsed(files[name]) : undefined))

  it('takes the colors that are left out from the theme that it extends', () => {
    expect(resolve({ kelp: KELP }, 'kelp')).toEqual({
      ok: true,
      theme: {
        id: 'kelp',
        name: 'Kelp',
        type: 'dark',
        colors: {
          ...CARBONIDE_DARK.colors,
          'app.background': '#0e1b1c',
          text: '#e2efea',
          keyword: '#f2a6c0',
          added: '#1f4a3b'
        }
      }
    })
  })

  it('takes them through several files, and the nearest one wins', () => {
    const files = {
      kelp: KELP,
      deep: { name: 'Deep', type: 'dark', extends: 'kelp', colors: { text: '#ffffff' } }
    }
    expect(resolve(files, 'deep')).toMatchObject({
      theme: { colors: { text: '#ffffff', keyword: '#f2a6c0', border: CARBONIDE_DARK.colors.border } }
    })
  })

  it('uses the Carbonide theme of the type without "extends"', () => {
    expect(resolve({ day: { name: 'Day', type: 'light' } }, 'day')).toMatchObject({
      theme: { colors: CARBONIDE_LIGHT.colors }
    })
  })

  it('refuses a missing base and a circle', () => {
    expect(resolve({ kelp: { ...KELP, extends: 'gone' } }, 'kelp')).toEqual({
      ok: false,
      reason: '"extends" names "gone", but there is no working theme with that name.',
      culprit: 'kelp'
    })
    const circle = { a: { ...KELP, extends: 'b' }, b: { ...KELP, extends: 'a' } }
    expect(resolve(circle, 'a')).toMatchObject({ ok: false, reason: expect.stringContaining('leads back to "a"') })
    expect(resolve({ a: { ...KELP, extends: 'a' } }, 'a').ok).toBe(false)
    // The file that is wrong can be a base of the one that is asked for.
    const deep = { deep: { ...KELP, extends: 'kelp' }, kelp: { ...KELP, extends: 'gone' } }
    expect(resolve(deep, 'deep')).toMatchObject({ ok: false, culprit: 'kelp' })
    expect(resolve({ ...circle, c: { ...KELP, extends: 'a' } }, 'c')).toMatchObject({ ok: false, culprit: 'a' })
  })
})

describe('terminalColors', () => {
  it('has 16 hex colors for every built-in theme, taken from its other colors', () => {
    for (const theme of BUILT_IN_THEMES) {
      const colors = terminalColors(theme)
      expect(Object.keys(colors), theme.id).toEqual([...TERMINAL_COLORS])
      expect(Object.values(colors).every(isHexColor), theme.id).toBe(true)
      expect(colors).toMatchObject({ ansiRed: theme.colors.danger, ansiGreen: theme.colors.string })
      expect(contrast(colors.ansiWhite, '#000000')).toBeGreaterThan(contrast(colors.ansiBlack, '#000000'))
    }
  })

  it('takes what a theme file sets, also through "extends", and works out the rest from its own colors', () => {
    const files: Record<string, unknown> = {
      kelp: { ...KELP, terminal: { ansiRed: '#F00', ansiBlue: '#0000ff' } },
      deep: { name: 'Deep', type: 'dark', extends: 'kelp', colors: { danger: '#ff8800' }, terminal: { ansiBlue: '#1111ff' } }
    }
    const result = resolveTheme('deep', (name) => (files[name] ? parsed(files[name]) : undefined))
    expect(result.ok && result.theme.terminal).toEqual({ ansiRed: '#ff0000', ansiBlue: '#1111ff' })
    expect(result.ok && terminalColors(result.theme)).toMatchObject({
      ansiRed: '#ff0000',
      ansiBlue: '#1111ff',
      ansiMagenta: '#f2a6c0'
    })
    expect(terminalColors({ ...CARBONIDE_DARK, terminal: { ansiRed: 'url(x)' } }).ansiRed).toBe(CARBONIDE_DARK.colors.danger)
  })

  it('come from the built-in theme at the end too, under the ones that the file sets', () => {
    const file = parsed({ name: 'Ash', type: 'dark', extends: 'monochrome-dark', terminal: { ansiBlue: '#1111ff' } })
    const result = resolveTheme('ash', (name) => (name === 'ash' ? file : undefined))
    expect(result.ok && result.theme.terminal).toEqual({ ...MONOCHROME_DARK.terminal, ansiBlue: '#1111ff' })
  })

  it('names a wrong terminal color and ignores an unknown one', () => {
    expect(errorOf({ ...KELP, terminal: { ansiRed: 'red' } })).toMatch(/"ansiRed" must be a hex color/)
    expect(parseThemeFile(JSON.stringify({ ...KELP, terminal: { red: '#ff0000' } }), 'kelp.json')).toMatchObject({
      ok: true,
      notes: ['kelp.json: "red" in "terminal" is not a color of Carbonide, so it is ignored.']
    })
  })
})

describe('parseThemeSettings', () => {
  it('keeps the valid parts, and nothing of the name that older versions saved', () => {
    expect(parseThemeSettings({ mode: 'dark', light: 'docs', dark: 'kelp', more: 1 })).toEqual({
      mode: 'dark',
      light: 'docs',
      dark: 'kelp'
    })
    expect(parseThemeSettings({ mode: 'blue', light: 3, dark: 'a\nb' })).toEqual({})
    expect(parseThemeSettings('graphite')).toEqual({})
    expect(parseThemeSettings(null)).toEqual({})
    expect(DEFAULT_THEME_SETTINGS).toEqual({ mode: 'system', light: 'monochrome-light', dark: 'monochrome-dark' })
  })
})
