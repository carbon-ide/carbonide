import { randomUUID } from 'node:crypto'
import { readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { containedPath, readContainedFile } from '../host/contained-file'
import { setJsonText } from '../shared/json-text'
import {
  BUILT_IN_THEMES,
  defaultTheme,
  isBuiltInTheme,
  isPlainName,
  MAX_NAME_LENGTH,
  parseThemeFile,
  resolveTheme,
  setThemeColor,
  TERMINAL_COLORS,
  THEME_COLORS,
  writeThemeFile,
  type Theme,
  type ThemeFailure,
  type ThemeFile,
  type ThemeMade,
  type ThemeSaved,
  type ThemeText
} from '../shared/themes'

export const MAX_THEME_BYTES = 64 * 1024
export const MAX_THEME_FILES = 200

export type ThemeFiles = {
  /** Writes a copy of a theme with all its colors. It extends only a built-in theme, so it needs no other file. */
  create: (base: Theme) => ThemeMade
  /** Writes a new file. A name that is taken gets a number. */
  add: (theme: ThemeFile) => ThemeMade
  read: (id: string) => ThemeText
  /** Replaces the text. A file that does not say `base` any more stays as it is. */
  save:(id: string, text: string, base: string) => ThemeSaved
  /** The text for another computer. It never needs another file of this one. */
  shared: (id: string) => ThemeText
}

/** The names of the theme files in a folder. Throws when the folder cannot be read. */
export function themeFileNames(folder: string): string[] {
  return readdirSync(folder)
    .filter((name) => /^[^.].*\.json$/i.test(name))
    .sort()
}

/** Windows has devices with these names, whatever stands behind the dot. */
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/

function fileId(name: string): string {
  // Cut by whole characters, because half of one cannot be in the name of a file.
  const words = [...name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-')]
    .slice(0, 60)
    .join('')
    .replace(/^-+|-+$/g, '')
  return words && !DEVICE.test(words) ? words : `${words || 'my'}-theme`
}

function firstFree(wanted: string, separator: string, isTaken: (name: string) => boolean): string {
  let name = wanted
  for (let count = 2; isTaken(name); count += 1) {
    name = `${wanted}${separator}${count}`
  }
  return name
}

const failure = (error: string): ThemeFailure => ({ ok: false, error })

/** Changes the files of the themes folder. `themes` gives the working themes, and `changed` runs after each write. */
export function createThemeFiles(options: {
  folder: string
  themes: () => readonly Theme[]
  changed: () => void
}): ThemeFiles {
  const { folder, themes, changed } = options

  /** Only a file that is in the folder has a path, so an id can never lead anywhere else. */
  const find = (id: string): { ok: true; path: string; fileName: string } | ThemeFailure => {
    if (!isPlainName(id)) {
      return failure('This is not the name of a theme.')
    }
    if (isBuiltInTheme(id)) {
      return failure('A theme of Carbonide cannot be changed. Make a new theme from it.')
    }
    let fileName: string | undefined
    try {
      fileName = themeFileNames(folder).find((name) => name.slice(0, -'.json'.length) === id)
    } catch {
      // Without the folder there is no file either.
    }
    return fileName
      ? { ok: true, path: join(folder, fileName), fileName }
      : failure(`${id}.json is not in the themes folder any more.`)
  }

  const read: ThemeFiles['read'] = (id) => {
    const found = find(id)
    if (!found.ok) {
      return found
    }
    const file = readContainedFile(folder, found.path, { maxBytes: MAX_THEME_BYTES })
    if (file.status === 'ok') {
      return { ok: true, text: file.text, path: found.path }
    }
    return failure(
      file.status === 'too-large'
        ? `${found.fileName} is larger than ${MAX_THEME_BYTES / 1024} KB.`
        : `${found.fileName} cannot be read.`
    )
  }

  /** Replaces a file in one step, so nobody ever reads half of it. */
  const write = (id: string, text: string): ThemeText => {
    const found = find(id)
    if (!found.ok) {
      return found
    }
    const parsed = parseThemeFile(text, found.fileName)
    if (!parsed.ok) {
      return failure(parsed.error)
    }
    // The reader would refuse a theme without a base after the next start, when it has no last colors.
    const resolved = resolveTheme(id, (name) => {
      if (name === id) {
        return parsed.theme
      }
      if (!find(name).ok) {
        return undefined
      }
      const base = read(name)
      const file = base.ok ? parseThemeFile(base.text, `${name}.json`) : undefined
      // A base that is there but broken is no fault of this theme, so it counts as one that works.
      return file?.ok ? file.theme : { ...parsed.theme, extends: defaultTheme(parsed.theme.type).id }
    })
    if (!resolved.ok && resolved.culprit === id) {
      return failure(`${found.fileName}: ${resolved.reason}`)
    }
    if (Buffer.byteLength(text) > MAX_THEME_BYTES) {
      return failure(`${found.fileName} would be larger than ${MAX_THEME_BYTES / 1024} KB.`)
    }
    let temporary: string | undefined
    try {
      // A link inside the folder stays a link, and the file that it names is replaced.
      const target = containedPath(folder, found.path)
      if (!target) {
        return failure(`${found.fileName} is a link that leads out of the themes folder.`)
      }
      temporary = join(dirname(target), `.${randomUUID()}.tmp`)
      writeFileSync(temporary, text, { flag: 'wx', mode: statSync(target).mode & 0o777 })
      renameSync(temporary, target)
    } catch (error) {
      console.error('A theme file was not saved.', error)
      if (temporary) {
        rmSync(temporary, { force: true })
      }
      return failure(`${found.fileName} could not be saved.`)
    }
    changed()
    return { ok: true, text, path: found.path }
  }

  const add: ThemeFiles['add'] = (theme) => {
    let taken: string[]
    try {
      taken = themeFileNames(folder).map((name) => name.slice(0, -'.json'.length).toLowerCase())
    } catch {
      return failure('The themes folder cannot be read.')
    }
    if (taken.length >= MAX_THEME_FILES) {
      return failure(`The themes folder already has ${MAX_THEME_FILES} files. Remove one first.`)
    }
    const names = new Set(themes().map(({ name }) => name))
    // The number needs room behind a long name.
    const name = firstFree(theme.name.slice(0, MAX_NAME_LENGTH - 5).trim(), ' ', (text) => names.has(text))
    const id = firstFree(fileId(name), '-', (text) => isBuiltInTheme(text) || taken.includes(text))
    try {
      writeFileSync(join(folder, `${id}.json`), writeThemeFile({ ...theme, name }), { flag: 'wx' })
    } catch (error) {
      console.error('A theme file was not made.', error)
      return failure(`${id}.json could not be saved in the themes folder.`)
    }
    changed()
    return { ok: true, id }
  }

  return {
    add,
    read,
    create: ({ id, name, type, colors, terminal }) =>
      add({
        name: `${name.slice(0, MAX_NAME_LENGTH - 10)} copy`,
        type,
        // The copy has all the colors, so it must not stop working when the file of the other theme goes away.
        extends: isBuiltInTheme(id) ? id : defaultTheme(type).id,
        colors,
        terminal
      }),
    save: (id, text, base) => {
      const file = read(id)
      if (!file.ok) {
        return file
      }
      if (file.text !== base && file.text !== text) {
        return { ...failure(`${id}.json was changed by another app.`), current: file.text }
      }
      return file.text === text ? file : write(id, text)
    },
    shared: (id) => {
      const file = read(id)
      if (!file.ok) {
        return file
      }
      const parsed = parseThemeFile(file.text, `${id}.json`)
      if (!parsed.ok) {
        return failure(parsed.error)
      }
      if (BUILT_IN_THEMES.some((theme) => theme.id === parsed.theme.extends)) {
        return file
      }
      const theme = themes().find((candidate) => candidate.id === id)
      if (!theme) {
        return failure(`${id}.json does not work yet, so it cannot be shared.`)
      }
      const missing = THEME_COLORS.filter((name) => !parsed.theme.colors[name])
      let text: string
      try {
        text = missing.reduce((filling, name) => setThemeColor(filling, name, theme.colors[name]), file.text)
        // Only the terminal colors that a base sets. The others come from the colors above on every computer.
        for (const name of TERMINAL_COLORS) {
          const color = theme.terminal?.[name]
          if (color && !parsed.theme.terminal?.[name]) {
            text = setJsonText(text, ['terminal', name], color.toUpperCase())
          }
        }
        text = setJsonText(text, ['extends'], defaultTheme(parsed.theme.type).id)
      } catch {
        // `JSON.parse` reads deeper brackets than the code that changes the text.
        return failure(`${id}.json cannot be shared, because the colors of its base cannot be filled in.`)
      }
      return Buffer.byteLength(text) > MAX_THEME_BYTES
        ? failure(`The copy of ${id}.json would be larger than ${MAX_THEME_BYTES / 1024} KB.`)
        : { ...file, text }
    }
  }
}
