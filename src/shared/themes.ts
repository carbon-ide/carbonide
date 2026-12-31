import type { CodeFont } from './appearance'
import { setJsonText } from './json-text'

/** The sections of a theme file, with the names of the colors in each. No other name reaches the window. */
export const THEME_SECTIONS = {
  colors: [
    'app.background',
    'panel.background',
    'map.background',
    'map.grid',
    'map.wire',
    'raised.background',
    'card.background',
    'border',
    'text',
    'text.muted',
    'button',
    'button.text',
    'danger',
    'needsYou'
  ],
  code: ['keyword', 'string', 'function'],
  changes: ['added', 'removed']
} as const

/**
 * The 16 colors that programs in the terminal choose from, for the section `terminal` of a theme file. VS Code has the
 * same names, as `terminal.ansiRed`. No theme needs them: `terminalColors` takes the missing ones from the other colors.
 */
export const TERMINAL_COLORS = [
  'ansiBlack',
  'ansiRed',
  'ansiGreen',
  'ansiYellow',
  'ansiBlue',
  'ansiMagenta',
  'ansiCyan',
  'ansiWhite',
  'ansiBrightBlack',
  'ansiBrightRed',
  'ansiBrightGreen',
  'ansiBrightYellow',
  'ansiBrightBlue',
  'ansiBrightMagenta',
  'ansiBrightCyan',
  'ansiBrightWhite'
] as const

export type TerminalColor = (typeof TERMINAL_COLORS)[number]
export type TerminalColors = Record<TerminalColor, string>

export type ThemeSection = keyof typeof THEME_SECTIONS

export type ThemeColor = (typeof THEME_SECTIONS)[ThemeSection][number]
export type ThemeColors = Record<ThemeColor, string>
export type ThemeType = 'light' | 'dark'

export const THEME_COLORS: readonly ThemeColor[] = Object.values(THEME_SECTIONS).flat()

/** The value of `"source"` in a file that Carbonide made from a VS Code theme. */
export const VS_CODE_SOURCE = 'vscode'

export type Theme = {
  /** The name of the file without `.json`, or the id of a built-in theme. */
  id: string
  name: string
  type: ThemeType
  colors: ThemeColors
  /** Only the terminal colors that a theme file sets. */
  terminal?: Partial<TerminalColors>
  /** Set when the theme was made from a VS Code theme. */
  source?: typeof VS_CODE_SOURCE
}

/** What a theme file says, before the colors that it leaves out are filled in. */
export type ThemeFile = {
  name: string
  type: ThemeType
  extends: string
  colors: Partial<ThemeColors>
  terminal?: Partial<TerminalColors>
  source?: typeof VS_CODE_SOURCE
}

export type ThemeState = {
  /** The theme that the window shows now. */
  active: Theme
  themes: Theme[]
  /** What is wrong with the theme files or with the choice, in plain words. */
  problems: string[]
  font: CodeFont
}

export const THEME_MODES = ['system', 'light', 'dark'] as const
export type ThemeMode = (typeof THEME_MODES)[number]

export type ThemeSettings = {
  mode: ThemeMode
  /** The id of the theme that is shown in light mode. */
  light: string
  /** The id of the theme that is shown in dark mode. */
  dark: string
}

export type ThemeApi = {
  /** Answers at once, so the first paint already has the right colors. */
  current: () => ThemeState
  onUpdated: (listener: (state: ThemeState) => void) => () => void
  /** Says that files in the themes folder may have changed, also when no color did. */
  onFilesChanged: (listener: () => void) => () => void
  /** Says whether the window holds text that is not saved, so that quitting asks first. */
  setUnsaved: (unsaved: boolean) => void
  /** Makes a copy of the theme that is chosen now. */
  create: () => Promise<ThemeMade>
  read: (id: string) => Promise<ThemeText>
  /** Saves the whole text. `base` is the text it was written from. A file that says something else is not replaced. */
  save: (id: string, text: string, base: string) => Promise<ThemeSaved>
  /** Saves a copy where the user chooses. */
  share: (id: string) => Promise<ThemeShared>
  openFolder: () => Promise<{ ok: true } | ThemeFailure>
  /** The themes of the VS Code extensions on this computer. They are read only for this call. */
  listVsCode: () => Promise<VsCodeTheme[]>
  /** Adds a theme of that list, or a file that the user chooses when there is no key. */
  addVsCode: (key?: string) => Promise<ThemeImported>
}

export type ThemeFailure = { ok: false; error: string }
export type ThemeMade = { ok: true; id: string } | ThemeFailure
export type ThemeText = { ok: true; text: string; path: string } | ThemeFailure
/** `current` is the text that is in the file now, when it is not the expected one. */
export type ThemeSaved = ThemeText | (ThemeFailure & { current: string })
/** `path` is null when the user chose no place. */
export type ThemeShared = { ok: true; path: string | null } | ThemeFailure

/** `key` stands for the file. The window never names a path. */
export type VsCodeTheme = { key: string; name: string; type: ThemeType; extension: string }

export type ThemeImport = {
  id: string
  name: string
  type: ThemeType
  /** How many of the colors of Carbonide the VS Code theme has. */
  matched: number
  /** The parts that could not be read, in plain words. */
  notes: string[]
}
/** `theme` is null when the user chose no file. */
export type ThemeImported = { ok: true; theme: ThemeImport | null } | ThemeFailure

/*
 * The look of carbonide.dev: grays only, and pure black or white for what is active. The grays are the variables of the
 * website. Only the signals have a hue, because the website has no errors and nothing that waits for an answer.
 * `keyword` and `function` are gray too, so the terminal gets its own blue, magenta and cyan.
 */
export const MONOCHROME_LIGHT: Theme = {
  id: 'monochrome-light',
  name: 'Monochrome Light',
  type: 'light',
  colors: {
    'app.background': '#fafafa',
    'panel.background': '#ffffff',
    'map.background': '#fafafa',
    'map.grid': '#dadada',
    'map.wire': '#b0b0b0',
    'raised.background': '#ececec',
    'card.background': '#ffffff',
    border: '#dadada',
    text: '#111111',
    'text.muted': '#5c5c5c',
    button: '#111111',
    'button.text': '#fafafa',
    keyword: '#4a4a4a',
    string: '#2f6b45',
    function: '#000000',
    danger: '#a33a3a',
    needsYou: '#7d5a12',
    added: '#dcefe1',
    removed: '#f7e0e0'
  },
  terminal: {
    ansiBlue: '#345d92',
    ansiMagenta: '#7d4488',
    ansiCyan: '#1f6a6e',
    ansiBrightBlue: '#274a78',
    ansiBrightMagenta: '#653470',
    ansiBrightCyan: '#17565a'
  }
}

export const MONOCHROME_DARK: Theme = {
  id: 'monochrome-dark',
  name: 'Monochrome Dark',
  type: 'dark',
  colors: {
    'app.background': '#0a0a0a',
    'panel.background': '#0d0d0d',
    'map.background': '#0a0a0a',
    'map.grid': '#2a2a2a',
    'map.wire': '#4a4a4a',
    'raised.background': '#1c1c1c',
    'card.background': '#0d0d0d',
    border: '#2a2a2a',
    text: '#ededed',
    'text.muted': '#9a9a9a',
    button: '#ededed',
    'button.text': '#0a0a0a',
    keyword: '#bdbdbd',
    string: '#9fc5a8',
    function: '#ffffff',
    danger: '#e39a9a',
    needsYou: '#d9b877',
    added: '#16241a',
    removed: '#2c1818'
  },
  terminal: {
    ansiBlue: '#93b1d6',
    ansiMagenta: '#c5a3cf',
    ansiCyan: '#8fc3c3',
    ansiBrightBlue: '#b4cbe6',
    ansiBrightMagenta: '#dabfe2',
    ansiBrightCyan: '#b0d9d9'
  }
}

export const CARBONIDE_LIGHT: Theme = {
  id: 'carbonide-light',
  name: 'Carbonide Light',
  type: 'light',
  colors: {
    'app.background': '#e4e9f4',
    'panel.background': '#fbfcff',
    'map.background': '#f3f6fc',
    'map.grid': '#c9d3e7',
    'map.wire': '#8796b5',
    'raised.background': '#e9eef9',
    'card.background': '#ffffff',
    border: '#cbd3e4',
    text: '#1c2438',
    'text.muted': '#5b667e',
    button: '#1b2437',
    'button.text': '#feffff',
    keyword: '#8b2fa8',
    string: '#0a7350',
    function: '#1a4fc4',
    danger: '#a62b35',
    needsYou: '#96590a',
    added: '#cdecdf',
    removed: '#fadcdc'
  }
}

export const CARBONIDE_DARK: Theme = {
  id: 'carbonide-dark',
  name: 'Carbonide Dark',
  type: 'dark',
  colors: {
    'app.background': '#10141c',
    'panel.background': '#191e29',
    'map.background': '#141924',
    'map.grid': '#2a3243',
    'map.wire': '#5c6a85',
    'raised.background': '#252d3c',
    'card.background': '#1e2431',
    border: '#343e52',
    text: '#dfe5f3',
    'text.muted': '#98a4bc',
    button: '#8fb4fe',
    'button.text': '#11161f',
    keyword: '#d5a3ea',
    string: '#86d5aa',
    function: '#8fb4ff',
    danger: '#f49ca6',
    needsYou: '#ebbe72',
    added: '#1d3c31',
    removed: '#46272f'
  }
}

const GRAPHITE: Theme = {
  id: 'graphite',
  name: 'Graphite',
  type: 'dark',
  colors: {
    'app.background': '#101114',
    'panel.background': '#181a1e',
    'map.background': '#0e0f12',
    'map.grid': '#2c2f37',
    'map.wire': '#6e7686',
    'raised.background': '#2b2e36',
    'card.background': '#202228',
    border: '#3a3e48',
    text: '#e2e4ea',
    'text.muted': '#949aa8',
    button: '#f4f5f7',
    'button.text': '#121316',
    keyword: '#b98fe2',
    string: '#6eb082',
    function: '#6aa5df',
    danger: '#e27676',
    needsYou: '#d6a448',
    added: '#1e3527',
    removed: '#442024'
  }
}

const DOCS: Theme = {
  id: 'docs',
  name: 'Docs',
  type: 'light',
  colors: {
    'app.background': '#f6f7fa',
    'panel.background': '#ffffff',
    'map.background': '#f1f2f6',
    'map.grid': '#d8dbe4',
    'map.wire': '#949aaa',
    'raised.background': '#e8e9ee',
    'card.background': '#ffffff',
    border: '#d8dbe4',
    text: '#1c1e26',
    'text.muted': '#5c6272',
    button: '#121316',
    'button.text': '#ffffff',
    keyword: '#7b3fa0',
    string: '#1c6e43',
    function: '#2a5fb8',
    danger: '#b0323c',
    needsYou: '#875608',
    added: '#d3efdf',
    removed: '#f9dcde'
  }
}

export const BUILT_IN_THEMES: readonly Theme[] = [
  MONOCHROME_LIGHT,
  MONOCHROME_DARK,
  CARBONIDE_LIGHT,
  CARBONIDE_DARK,
  GRAPHITE,
  DOCS
]

export const DEFAULT_THEME_SETTINGS: ThemeSettings = {
  mode: 'system',
  light: MONOCHROME_LIGHT.id,
  dark: MONOCHROME_DARK.id
}

/** The theme that is shown when none was chosen, or when the chosen one does not work. */
export function defaultTheme(type: ThemeType): Theme {
  return type === 'light' ? MONOCHROME_LIGHT : MONOCHROME_DARK
}

/** The theme that fills in what a file without `extends` leaves out. Another one would recolor the files people have. */
export function baseTheme(type: ThemeType): Theme {
  return type === 'light' ? CARBONIDE_LIGHT : CARBONIDE_DARK
}

export function isBuiltInTheme(id: string): boolean {
  // Windows and macOS do not tell the case of file names apart.
  return BUILT_IN_THEMES.some((theme) => theme.id === id.toLowerCase())
}

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

/** Only `#rgb` and `#rrggbb` are colors here, so a value can never carry any other CSS. */
export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX.test(value)
}

export function longHex(value: string): string {
  const digits = value.slice(1).toLowerCase()
  return `#${digits.length === 3 ? [...digits].map((digit) => digit + digit).join('') : digits}`
}

export const MAX_NAME_LENGTH = 100

/** Whether a text can be the name or the id of a theme. Other ids are not saved as a choice. */
export function isPlainName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_NAME_LENGTH &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
  )
}

/** The CSS variable of a color. `text.muted` is `--color-text-muted`, and `needsYou` is `--color-needs-you`. */
export function colorVariable(name: ThemeColor): string {
  return `--color-${name.replace('.', '-').replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
}

/** The colors that are text on the panels, and also the background of a badge, a button or a search match. */
export const FILL_COLORS = ['danger', 'needsYou', 'string'] as const satisfies readonly ThemeColor[]

/** The CSS variable of the text on a fill. For `needsYou` it is `--on-needs-you`. */
export function fillTextVariable(name: (typeof FILL_COLORS)[number]): string {
  return colorVariable(name).replace('--color-', '--on-')
}

function luminance(color: string): number {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((start) => {
    const part = Number.parseInt(longHex(color).slice(start, start + 2), 16) / 255
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

/** The contrast of two hex colors as WCAG defines it, from 1 to 21. */
export function contrast(one: string, other: string): number {
  const [light = 0, dark = 0] = [one, other].map(luminance).sort((a, b) => b - a)
  return (light + 0.05) / (dark + 0.05)
}

/** Text with less contrast than this is hard to read. */
export const READABLE_CONTRAST = 4.5

const SURFACES = [
  'app.background',
  'panel.background',
  'map.background',
  'raised.background',
  'card.background'
] as const satisfies readonly ThemeColor[]

/** The places where text of the first color stands on the second one. */
export const TEXT_PAIRS: ReadonlyArray<readonly [ThemeColor, ThemeColor]> = [
  ...(['text', 'text.muted', 'keyword', 'string', 'function', 'danger', 'needsYou'] as const).flatMap((front) =>
    SURFACES.map((back) => [front, back] as const)
  ),
  ['text', 'added'],
  ['text', 'removed'],
  ['text', 'border'],
  ['button.text', 'button']
]

export type WeakPair = { front: ThemeColor; back: ThemeColor; ratio: number }

/** The text that is hard to read on its background, the worst first. */
export function weakPairs(colors: ThemeColors): WeakPair[] {
  return TEXT_PAIRS.map(([front, back]) => ({ front, back, ratio: contrast(colors[front], colors[back]) }))
    .filter(({ ratio }) => ratio < READABLE_CONTRAST)
    .sort((one, other) => one.ratio - other.ratio)
}

/** Rounded down, so a contrast that is just too low never reads as 4.5. */
export function ratioText(ratio: number): string {
  return `${(Math.floor(ratio * 10) / 10).toFixed(1)} to 1`
}

/** The text color for a fill: `preferred` when it can be read there, otherwise black or white. */
export function textOn(fill: string, preferred: string): string {
  if (contrast(preferred, fill) >= READABLE_CONTRAST) {
    return preferred
  }
  return contrast('#000000', fill) > contrast('#ffffff', fill) ? '#000000' : '#ffffff'
}

/** `share` of the first color and the rest of the second. */
function mix(one: string, other: string, share: number): string {
  const [a, b] = [longHex(one), longHex(other)]
  const parts = [1, 3, 5].map((start) => {
    const [from, to] = [a, b].map((color) => Number.parseInt(color.slice(start, start + 2), 16)) as [number, number]
    return Math.round(from * share + to * (1 - share))
      .toString(16)
      .padStart(2, '0')
  })
  return `#${parts.join('')}`
}

/** All 16 colors of the terminal: the ones that the theme sets, and for the rest the ones that fit its other colors. */
export function terminalColors({ type, colors, terminal = {} }: Theme): TerminalColors {
  const light = type === 'light'
  const { text, border } = colors
  const muted = colors['text.muted']
  const bright = (color: string): string => mix(color, text, 0.75)
  const cyan = mix(colors.function, colors.string, 0.5)
  const own: TerminalColors = {
    // Black is the darkest and white the lightest of the grays, in a light theme too.
    ansiBlack: light ? text : border,
    ansiRed: colors.danger,
    ansiGreen: colors.string,
    ansiYellow: colors.needsYou,
    ansiBlue: colors.function,
    ansiMagenta: colors.keyword,
    ansiCyan: cyan,
    ansiWhite: light ? border : mix(text, muted, 0.6),
    ansiBrightBlack: muted,
    ansiBrightRed: bright(colors.danger),
    ansiBrightGreen: bright(colors.string),
    ansiBrightYellow: bright(colors.needsYou),
    ansiBrightBlue: bright(colors.function),
    ansiBrightMagenta: bright(colors.keyword),
    ansiBrightCyan: bright(cyan),
    ansiBrightWhite: light ? colors['card.background'] : text
  }
  return Object.fromEntries(
    TERMINAL_COLORS.map((name) => {
      const set = terminal[name]
      return [name, isHexColor(set) ? set : own[name]]
    })
  ) as TerminalColors
}

/** Keeps the valid parts. The single name that older versions saved has none, so it becomes the default. */
export function parseThemeSettings(value: unknown): Partial<ThemeSettings> {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<ThemeSettings>
  return {
    ...(raw.mode && THEME_MODES.includes(raw.mode) ? { mode: raw.mode } : {}),
    ...(isPlainName(raw.light) ? { light: raw.light } : {}),
    ...(isPlainName(raw.dark) ? { dark: raw.dark } : {})
  }
}

/** A wrong value as it is shown in a message, without line breaks and not longer than a line. */
export function shown(value: unknown): string {
  let json: string | undefined
  try {
    json = JSON.stringify(value)
  } catch {
    // `JSON.parse` reads thousands of nested brackets, but writing them again overflows the stack.
    return 'a value that is nested too deeply'
  }
  const text = (json ?? 'nothing').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '\uFFFD')
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type ThemeParse = { ok: true; theme: ThemeFile; notes: string[] } | { ok: false; error: string }

const MAX_NOTES = 5

/** Reads the text of a theme file. `fileName` is only for the messages. */
export function parseThemeFile(text: string, fileName: string): ThemeParse {
  const wrong = (reason: string): ThemeParse => ({ ok: false, error: `${fileName}: ${reason}` })
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    const line = error instanceof Error ? /line (\d+)/.exec(error.message)?.[1] : undefined
    return wrong(`this is not valid JSON${line ? `, see line ${line}` : ''}.`)
  }
  if (!isRecord(raw)) {
    return wrong('a theme must be a JSON object in { }.')
  }
  if (!isPlainName(raw.name)) {
    return wrong(`"name" must be a text of 1 to ${MAX_NAME_LENGTH} characters, not ${shown(raw.name)}.`)
  }
  const { type } = raw
  if (type !== 'light' && type !== 'dark') {
    return wrong(`"type" must be "light" or "dark", not ${shown(type)}.`)
  }
  if (raw.extends !== undefined && !isPlainName(raw.extends)) {
    return wrong(`"extends" must be the name of a theme, not ${shown(raw.extends)}.`)
  }

  const colors: Partial<ThemeColors> = {}
  const terminal: Partial<TerminalColors> = {}
  const sections: Record<ThemeSection | 'terminal', readonly string[]> = { ...THEME_SECTIONS, terminal: TERMINAL_COLORS }
  const unknown: string[] = []
  for (const section of Object.keys(sections) as Array<keyof typeof sections>) {
    const values = raw[section]
    if (values === undefined) {
      continue
    }
    if (!isRecord(values)) {
      return wrong(`"${section}" must be an object in { }, not ${shown(values)}.`)
    }
    const names = sections[section]
    for (const [name, value] of Object.entries(values)) {
      if (!names.includes(name)) {
        unknown.push(`${fileName}: ${shown(name)} in "${section}" is not a color of Carbonide, so it is ignored.`)
        continue
      }
      if (!isHexColor(value)) {
        return wrong(`"${name}" must be a hex color such as "#1F4A3B", not ${shown(value)}.`)
      }
      if (section === 'terminal') {
        terminal[name as TerminalColor] = longHex(value)
      } else {
        colors[name as ThemeColor] = longHex(value)
      }
    }
  }
  // Plain values such as "$schema" or "author" are fine. An object is most likely a section with a wrong name.
  for (const [name, value] of Object.entries(raw)) {
    if (isRecord(value) && !Object.hasOwn(sections, name)) {
      unknown.push(`${fileName}: ${shown(name)} is not a section of a theme, so it is ignored.`)
    }
  }
  const more = unknown.length - MAX_NOTES
  return {
    ok: true,
    theme: {
      name: raw.name.trim(),
      type,
      extends: raw.extends ?? baseTheme(type).id,
      colors,
      ...(Object.keys(terminal).length > 0 ? { terminal } : {}),
      ...sourceOf(raw)
    },
    notes: more > 0 ? [...unknown.slice(0, MAX_NOTES), `${fileName}: ${more} more names are ignored.`] : unknown
  }
}

function sourceOf(from: { source?: unknown }): { source?: typeof VS_CODE_SOURCE } {
  return from.source === VS_CODE_SOURCE ? { source: VS_CODE_SOURCE } : {}
}

export function sectionOf(name: ThemeColor): ThemeSection {
  const sections = Object.keys(THEME_SECTIONS) as ThemeSection[]
  return sections.find((section) => (THEME_SECTIONS[section] as readonly string[]).includes(name)) ?? 'colors'
}

/** Changes one color in the text of a theme file. The order, the spaces and unknown entries stay. */
export function setThemeColor(text: string, name: ThemeColor, value: string): string {
  return setJsonText(text, [sectionOf(name), name], value.toUpperCase())
}

/** The text of a new theme file. */
export function writeThemeFile(theme: ThemeFile): string {
  const { name, type, extends: base, colors, terminal } = theme
  const ansi = TERMINAL_COLORS.flatMap((key) => (terminal?.[key] ? [[key, terminal[key].toUpperCase()]] : []))
  const sections = (Object.keys(THEME_SECTIONS) as ThemeSection[]).map((section) => {
    const names: readonly ThemeColor[] = THEME_SECTIONS[section]
    return [section, Object.fromEntries(names.flatMap((key) => (colors[key] ? [[key, colors[key].toUpperCase()]] : [])))]
  })
  const file = {
    name,
    type,
    extends: base,
    ...sourceOf(theme),
    ...Object.fromEntries(sections),
    ...(ansi.length > 0 ? { terminal: Object.fromEntries(ansi) } : {})
  }
  return `${JSON.stringify(file, null, 2)}\n`
}

/**
 * Fills in what a file leaves out from the theme that it extends. `find` gives another file by its id.
 * On failure `culprit` is the id of the file whose own `extends` is wrong, which can be a base of this one.
 */
export function resolveTheme(
  id: string,
  find: (id: string) => ThemeFile | undefined
): { ok: true; theme: Theme } | { ok: false; reason: string; culprit: string } {
  const file = find(id)
  if (!file) {
    return { ok: false, reason: 'the theme was not found.', culprit: id }
  }
  const layers = [file.colors]
  let { terminal } = file
  const seen = new Set([id])
  let child = id
  let parent = file.extends
  for (;;) {
    const builtIn = BUILT_IN_THEMES.find((theme) => theme.id === parent)
    if (builtIn) {
      layers.push(builtIn.colors)
      terminal = builtIn.terminal ? { ...builtIn.terminal, ...terminal } : terminal
      break
    }
    if (seen.has(parent)) {
      // `parent` is in the circle, while `id` may only lead into it.
      return {
        ok: false,
        reason: `"extends" leads back to ${shown(parent)}, so the theme has no base.`,
        culprit: parent
      }
    }
    seen.add(parent)
    const next = find(parent)
    if (!next) {
      return {
        ok: false,
        reason: `"extends" names ${shown(parent)}, but there is no working theme with that name.`,
        culprit: child
      }
    }
    layers.push(next.colors)
    terminal = next.terminal ? { ...next.terminal, ...terminal } : terminal
    child = parent
    parent = next.extends
  }
  const colors = Object.assign({}, ...layers.reverse()) as ThemeColors
  return {
    ok: true,
    theme: { id, name: file.name, type: file.type, colors, ...(terminal ? { terminal } : {}), ...sourceOf(file) }
  }
}
