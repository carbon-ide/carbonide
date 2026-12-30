import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readContainedFile } from '../host/contained-file'
import { jsonValue, parseJsonText } from '../shared/json-text'
import {
  contrast,
  defaultTheme,
  longHex,
  MAX_NAME_LENGTH,
  THEME_COLORS,
  VS_CODE_SOURCE,
  type ThemeColor,
  type ThemeColors,
  type ThemeFailure,
  type ThemeFile,
  type ThemeType,
  type VsCodeTheme
} from '../shared/themes'

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_INCLUDES = 8
const MAX_NOTES = 5

/** The colors of VS Code that stand for one of Carbonide. The first one that a theme has is taken. */
const COLOR_NAMES: Partial<Record<ThemeColor, readonly string[]>> = {
  'app.background': ['titleBar.activeBackground', 'activityBar.background', 'sideBar.background'],
  'panel.background': ['editor.background'],
  'map.background': ['sideBar.background', 'panel.background', 'editor.background'],
  'map.grid': [
    'editorIndentGuide.background1',
    'editorIndentGuide.background',
    'editorRuler.foreground',
    'tree.indentGuidesStroke'
  ],
  'map.wire': [
    'editorLineNumber.foreground',
    'editorIndentGuide.activeBackground1',
    'editorIndentGuide.activeBackground'
  ],
  'raised.background': [
    'list.hoverBackground',
    'list.inactiveSelectionBackground',
    'editor.lineHighlightBackground',
    'tab.inactiveBackground'
  ],
  'card.background': ['editorWidget.background', 'dropdown.background', 'input.background', 'editor.background'],
  border: [
    'panel.border',
    'sideBar.border',
    'editorGroup.border',
    'widget.border',
    'input.border',
    'contrastBorder',
    'tab.border'
  ],
  text: ['editor.foreground', 'foreground'],
  'text.muted': [
    'descriptionForeground',
    'sideBar.foreground',
    'tab.inactiveForeground',
    'editorLineNumber.activeForeground'
  ],
  button: ['button.background', 'focusBorder'],
  'button.text': ['button.foreground'],
  danger: ['errorForeground', 'editorError.foreground', 'list.errorForeground', 'terminal.ansiRed'],
  needsYou: [
    'editorWarning.foreground',
    'list.warningForeground',
    'gitDecoration.modifiedResourceForeground',
    'terminal.ansiYellow'
  ],
  added: ['diffEditor.insertedLineBackground', 'diffEditor.insertedTextBackground'],
  removed: ['diffEditor.removedLineBackground', 'diffEditor.removedTextBackground']
}

/** The scopes of code that stand for a color, for what `colors` of a VS Code theme does not have. */
const SCOPES: Partial<Record<ThemeColor, readonly string[]>> = {
  'text.muted': ['comment'],
  keyword: ['keyword.control', 'keyword', 'storage.type', 'storage'],
  string: ['string.quoted.double', 'string'],
  function: ['entity.name.function', 'support.function', 'meta.function-call']
}

type TokenRule = { scopes: string[]; color: string }
/** What a theme file and its includes say. Rules without a scope have an empty list. */
type Layers = { colors: Map<string, string>; rules: TokenRule[]; type: string | undefined; name: string | undefined }

export type VsCodeSource = {
  /** Nothing outside this folder is read. */
  root: string
  path: string
  name?: string
  type?: ThemeType
}

export type Converted = { ok: true; theme: ThemeFile; matched: number; notes: string[] } | ThemeFailure

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plain(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim() : ''
  return text.slice(0, MAX_NAME_LENGTH) || undefined
}

/** Whether a path is in a folder by its name alone, so a path on another computer is never even opened. */
function isInside(root: string, path: string): boolean {
  const way = relative(root, path)
  return way !== '' && way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way)
}

/** The JSON of a file, or why there is none. */
function readJson(root: string, path: string): { ok: true; value: unknown } | ThemeFailure {
  const name = plain(basename(path)) ?? 'The file'
  if (!isInside(root, path)) {
    return { ok: false, error: `${name} is outside the folder of the theme, so it was not read.` }
  }
  const file = readContainedFile(root, path, { maxBytes: MAX_FILE_BYTES })
  if (file.status !== 'ok') {
    const reasons = {
      missing: 'was not found',
      'too-large': `is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`,
      unreadable: 'cannot be read, or it leads out of the folder of the theme'
    }
    return { ok: false, error: `${name} ${reasons[file.status]}.` }
  }
  try {
    return { ok: true, value: jsonValue(parseJsonText(file.text)) }
  } catch (error) {
    return { ok: false, error: `${name}: ${error instanceof Error ? error.message : 'this is not valid JSON'}.` }
  }
}

function tokenRules(value: unknown): TokenRule[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.flatMap((rule: unknown) => {
    const settings = isRecord(rule) && isRecord(rule.settings) ? rule.settings : {}
    if (!isRecord(rule) || typeof settings.foreground !== 'string') {
      return []
    }
    const names = Array.isArray(rule.scope) ? rule.scope : rule.scope === undefined ? [] : [rule.scope]
    const scopes = names
      .filter((name): name is string => typeof name === 'string')
      .flatMap((name) => name.split(',').map((part) => part.trim()))
      // A scope with a space counts only inside another one, so it does not stand for all of the code.
      .filter((name) => name && !/\s/.test(name))
    return names.length > 0 && scopes.length === 0 ? [] : [{ scopes, color: settings.foreground }]
  })
}

function readLayers(source: VsCodeSource): { ok: true; layers: Layers; notes: string[] } | ThemeFailure {
  const layers: Layers = { colors: new Map(), rules: [], type: undefined, name: undefined }
  const notes: string[] = []
  const seen = new Set<string>()

  /** Reads what a file includes before the file itself, so its own values win. */
  const read = (path: string): ThemeFailure | null => {
    if (seen.has(path)) {
      return { ok: false, error: `${plain(basename(path))} includes itself.` }
    }
    if (seen.size > MAX_INCLUDES) {
      return { ok: false, error: `More than ${MAX_INCLUDES} included files are not read.` }
    }
    seen.add(path)
    const json = readJson(source.root, path)
    if (!json.ok) {
      return json
    }
    const { value } = json
    if (!isRecord(value)) {
      return { ok: false, error: `${plain(basename(path))} is not a VS Code theme.` }
    }
    if (typeof value.include === 'string') {
      const failed = read(resolve(dirname(path), value.include))
      if (failed) {
        notes.push(failed.error)
      }
    }
    for (const [name, color] of Object.entries(isRecord(value.colors) ? value.colors : {})) {
      if (typeof color === 'string') {
        layers.colors.set(name, color)
      }
    }
    if (typeof value.tokenColors === 'string') {
      const file = resolve(dirname(path), value.tokenColors)
      if (extname(file).toLowerCase() === '.json') {
        const tokens = readJson(source.root, file)
        if (tokens.ok) {
          layers.rules.push(...tokenRules(isRecord(tokens.value) ? tokens.value.tokenColors : tokens.value))
        } else {
          notes.push(tokens.error)
        }
      } else {
        notes.push(`${plain(basename(file)) ?? 'A file'} has another format than JSON, so its colors were not read.`)
      }
    } else {
      layers.rules.push(...tokenRules(value.tokenColors))
    }
    layers.type = typeof value.type === 'string' ? value.type : layers.type
    layers.name = plain(value.name) ?? layers.name
    return null
  }

  return read(source.path) ?? { ok: true, layers, notes }
}

type Rgba = { hex: string; alpha: number }

function readColor(value: string | undefined): Rgba | null {
  const digits = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value?.trim() ?? '')?.[1]
  if (!digits) {
    return null
  }
  const long = digits.length < 6 ? [...digits].map((digit) => digit + digit).join('') : digits
  const alpha = long.length === 8 ? Number.parseInt(long.slice(6), 16) / 255 : 1
  // What cannot be seen says nothing about the color.
  return alpha === 0 ? null : { hex: longHex(`#${long.slice(0, 6)}`), alpha }
}

/** The solid color that a see-through one looks like on a background. */
function solid({ hex, alpha }: Rgba, background: string): string {
  const parts = [1, 3, 5].map((start) => {
    const [front = 0, back = 0] = [hex, background].map((color) => Number.parseInt(color.slice(start, start + 2), 16))
    return Math.round(front * alpha + back * (1 - alpha))
      .toString(16)
      .padStart(2, '0')
  })
  return `#${parts.join('')}`
}

/** The color of a scope: the longest name that covers it wins, and the later rule when two are as long. */
function scopeColor(rules: TokenRule[], scope: string): Rgba | null {
  let best: { length: number; color: Rgba } | null = null
  for (const { scopes, color } of rules) {
    const read = readColor(color)
    for (const name of read ? scopes : []) {
      if (read && (scope === name || scope.startsWith(`${name}.`)) && name.length >= (best?.length ?? 0)) {
        best = { length: name.length, color: read }
      }
    }
  }
  return best?.color ?? null
}

function firstOf<T>(names: readonly string[] | undefined, find: (name: string) => T | null): T | null {
  for (const name of names ?? []) {
    const found = find(name)
    if (found) {
      return found
    }
  }
  return null
}

function typeOf(source: VsCodeSource, { type, colors }: Layers): ThemeType {
  if (source.type) {
    return source.type
  }
  if (type) {
    return /light/i.test(type) ? 'light' : 'dark'
  }
  const background = readColor(colors.get('editor.background'))?.hex
  return background && contrast(background, '#000000') > contrast(background, '#ffffff') ? 'light' : 'dark'
}

/** Makes a theme of Carbonide from a theme file of VS Code. Only JSON files inside `root` are read. */
export function convertVsCodeTheme(source: VsCodeSource): Converted {
  const read = readLayers(source)
  if (!read.ok) {
    return read
  }
  const { layers, notes } = read
  const type = typeOf(source, layers)
  const base = defaultTheme(type)
  const editor = readColor(layers.colors.get('editor.background'))
  const background = editor ? solid(editor, base.colors['panel.background']) : base.colors['panel.background']
  // The background is solid already, so it is not laid over itself again.
  const named = (name: string): Rgba | null =>
    editor && name === 'editor.background' ? { hex: background, alpha: 1 } : readColor(layers.colors.get(name))
  const plainText = layers.rules.filter(({ scopes }) => scopes.length === 0).at(-1)?.color

  const colors: Partial<ThemeColors> = {}
  for (const name of THEME_COLORS) {
    const found =
      firstOf(COLOR_NAMES[name], named) ??
      firstOf(SCOPES[name], (scope) => scopeColor(layers.rules, scope)) ??
      (name === 'text' ? readColor(plainText) : null)
    if (found) {
      colors[name] = solid(found, background)
    }
  }
  const matched = Object.keys(colors).length
  if (matched === 0) {
    return {
      ok: false,
      error: [`${plain(basename(source.path)) ?? 'The file'} has no colors of a VS Code theme.`, ...notes].join(' ')
    }
  }
  const fileName = basename(source.path, extname(source.path)).replace(/-color-theme$/i, '')
  const name = plain(source.name) ?? layers.name ?? plain(fileName) ?? 'VS Code theme'
  return {
    ok: true,
    theme: { name, type, extends: base.id, colors, source: VS_CODE_SOURCE },
    matched,
    notes: notes.slice(0, MAX_NOTES)
  }
}

/** The folders where VS Code keeps the extensions that the user installed, and the ones that come with it. */
export function extensionFolders(platform = process.platform, home = homedir(), env = process.env): string[] {
  const own = ['.vscode', '.vscode-insiders', '.vscode-oss', '.vscode-server'].map((name) =>
    join(home, name, 'extensions')
  )
  const app = join('resources', 'app', 'extensions')
  if (platform === 'darwin') {
    const apps = ['Visual Studio Code', 'Visual Studio Code - Insiders', 'VSCodium']
    return [...own, ...apps.map((name) => join('/Applications', `${name}.app`, 'Contents', 'Resources', 'app', 'extensions'))]
  }
  if (platform === 'win32') {
    const places = [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles]
    return [
      ...own,
      ...places.flatMap((place) =>
        place ? ['Microsoft VS Code', 'Microsoft VS Code Insiders', 'VSCodium'].map((name) => join(place, name, app)) : []
      )
    ]
  }
  return [
    ...own,
    ...['/usr/share/code', '/usr/share/code-insiders', '/usr/share/codium', '/opt/visual-studio-code'].map((place) =>
      join(place, app)
    ),
    '/usr/lib/code/extensions',
    join('/snap/code/current/usr/share/code', app)
  ]
}

/** Compares the numbers in names as numbers, so version 1.10 comes after 1.9. */
const byVersion = new Intl.Collator('en', { numeric: true })

function folderNames(folder: string): string[] {
  try {
    const removed = readJson(folder, join(folder, '.obsolete'))
    const obsolete = removed.ok && isRecord(removed.value) ? removed.value : {}
    return readdirSync(folder).filter((name) => !name.startsWith('.') && !obsolete[name])
  } catch {
    // This VS Code is not installed.
    return []
  }
}

/** `owner` is the same for all versions of an extension, and `id` is another one for each of its themes. */
type ExtensionTheme = { owner: string; id: string; theme: Omit<VsCodeTheme, 'key'>; source: VsCodeSource }

/** The themes that the `package.json` of an extension names. No other file of it is opened, except for its texts. */
function extensionThemes(root: string): ExtensionTheme[] {
  const manifest = readJson(root, join(root, 'package.json'))
  const value = manifest.ok && isRecord(manifest.value) ? manifest.value : {}
  const themes = isRecord(value.contributes) ? value.contributes.themes : undefined
  if (!Array.isArray(themes) || themes.length === 0) {
    return []
  }
  let texts: Record<string, unknown> | undefined
  const translated = (text: unknown): string | undefined => {
    const key = typeof text === 'string' ? /^%(.+)%$/.exec(text)?.[1] : undefined
    if (!key) {
      return plain(text)
    }
    if (!texts) {
      const file = readJson(root, join(root, 'package.nls.json'))
      texts = file.ok && isRecord(file.value) ? file.value : {}
    }
    const found = texts[key]
    return plain(isRecord(found) ? found.message : found)
  }
  const extension = translated(value.displayName) ?? plain(value.name) ?? plain(basename(root)) ?? 'Extension'
  const owner = JSON.stringify([value.publisher, value.name ?? basename(root)])
  return themes.flatMap((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.path !== 'string' || !/\.jsonc?$/i.test(entry.path)) {
      return []
    }
    const path = resolve(root, entry.path)
    if (!isInside(root, path)) {
      return []
    }
    const name = translated(entry.label) ?? plain(entry.id) ?? plain(basename(path, extname(path))) ?? extension
    const type: ThemeType = entry.uiTheme === 'vs' || entry.uiTheme === 'hc-light' ? 'light' : 'dark'
    // Two themes of an extension can have the same label.
    // An id counts in full, and is never the same as the path of another theme.
    const id = JSON.stringify(plain(entry.id) ? ['id', entry.id] : ['path', relative(root, path)])
    return [{ owner, id, theme: { name, type, extension }, source: { root, path, name, type } }]
  })
}

export type VsCodeThemes = {
  /** Looks at the extensions again. */
  list: () => VsCodeTheme[]
  /** The file of a theme of the last list. */
  find: (key: string) => VsCodeSource | undefined
}

/** Reads nothing until it is asked to. */
export function createVsCodeThemes(folders: readonly string[] = extensionFolders()): VsCodeThemes {
  let sources = new Map<string, VsCodeSource>()
  return {
    list: () => {
      // Two versions of an extension can be there, also in two editors. The later one takes the place of the other.
      const found = new Map<string, Map<string, ExtensionTheme>>()
      folders
        .flatMap((folder) => folderNames(folder).map((name) => ({ folder, name })))
        .sort((one, other) => byVersion.compare(one.name, other.name))
        .forEach(({ folder, name }) => {
          const themes = extensionThemes(join(folder, name))
          if (themes[0]) {
            found.set(themes[0].owner, new Map(themes.map((entry) => [entry.id, entry])))
          }
        })
      sources = new Map()
      return [...found.values()]
        .flatMap((themes) => [...themes.values()])
        .map(({ theme, source }) => {
          const key = randomUUID()
          sources.set(key, source)
          return { key, ...theme }
        })
        .sort((one, other) => one.name.localeCompare(other.name))
    },
    find: (key) => sources.get(key)
  }
}

/** A file that the user chose. In an extension its includes may be anywhere in that, otherwise only next to it. */
export function chosenVsCodeTheme(path: string): VsCodeSource {
  let folder = dirname(path)
  for (let level = 0; level < 5 && dirname(folder) !== folder; level += 1) {
    const manifest = readJson(folder, join(folder, 'package.json'))
    if (manifest.ok && isRecord(manifest.value) && isRecord(manifest.value.engines) && manifest.value.engines.vscode) {
      const known = extensionThemes(folder).find(({ source }) => source.path === path)
      return known?.source ?? { root: folder, path }
    }
    folder = dirname(folder)
  }
  return { root: dirname(path), path }
}
