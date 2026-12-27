import { watch } from 'chokidar'
import { mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { readContainedFile } from '../host/contained-file'
import {
  BUILT_IN_THEMES,
  defaultTheme,
  isPlainName,
  MAX_NAME_LENGTH,
  parseThemeFile,
  resolveTheme,
  shown,
  type Theme,
  type ThemeFile,
  type ThemeMode,
  type ThemeState,
  type ThemeType
} from '../shared/themes'
import { readSettings } from './persist'

export const MAX_THEME_BYTES = 64 * 1024
export const MAX_THEME_FILES = 200
const RELOAD_DELAY_MS = 50

/** The part of Electron's `nativeTheme` that is used here. */
export type SystemTheme = {
  themeSource: ThemeMode
  readonly shouldUseDarkColors: boolean
  on: (event: 'updated', listener: () => void) => unknown
}

export type Themes = {
  state: () => ThemeState
  /** Reads the saved choice again. */
  settingsChanged: () => void
  /** Resolves when changes of the folder are seen. */
  watching: Promise<void>
  close: () => Promise<void>
}

export function themesFolder(userDataDir: string): string {
  return join(userDataDir, 'themes')
}

/** Reads the themes folder. What a file said before is kept for as long as the file is there but broken. */
export function createThemeReader(folder: string): () => { themes: Theme[]; problems: string[] } {
  let files = new Map<string, ThemeFile>()
  let resolved = new Map<string, Theme>()

  return () => {
    const problems: string[] = []
    let names: string[] = []
    try {
      names = readdirSync(folder)
        .filter((name) => /^[^.].*\.json$/i.test(name))
        .sort()
    } catch {
      // Without a folder there are only the built-in themes.
    }
    if (names.length > MAX_THEME_FILES) {
      problems.push(`The themes folder has more than ${MAX_THEME_FILES} files, so the last ones are not read.`)
    }

    const nextFiles = new Map<string, ThemeFile>()
    const fileNames = new Map<string, string>()
    const broken = new Set<string>()
    for (const fileName of names.slice(0, MAX_THEME_FILES)) {
      const id = fileName.slice(0, -'.json'.length)
      if (BUILT_IN_THEMES.some((theme) => theme.id === id.toLowerCase())) {
        problems.push(`${fileName}: a theme of Carbonide already has this name. Rename the file.`)
        continue
      }
      if (!isPlainName(id)) {
        problems.push(
          `${shown(fileName)}: the file name must have 1 to ${MAX_NAME_LENGTH} characters before ".json", and none that are invisible. Rename the file.`
        )
        continue
      }
      fileNames.set(id, fileName)
      let error: string
      try {
        const read = readContainedFile(folder, join(folder, fileName), { maxBytes: MAX_THEME_BYTES })
        if (read.status === 'missing') {
          continue
        }
        if (read.status === 'ok') {
          const parsed = parseThemeFile(read.text, fileName)
          if (parsed.ok) {
            nextFiles.set(id, parsed.theme)
            problems.push(...parsed.notes)
            continue
          }
          error = parsed.error
        } else if (read.status === 'too-large') {
          error = `${fileName}: the file is larger than ${MAX_THEME_BYTES / 1024} KB.`
        } else {
          error = `${fileName}: the file cannot be read, or it is a link that leads out of the themes folder.`
        }
      } catch (failure) {
        // The themes are read before the window opens, so no file may stop the app.
        console.error(`The theme file ${fileName} could not be read.`, failure)
        error = `${fileName}: the file cannot be read.`
      }
      broken.add(id)
      const last = files.get(id)
      if (last) {
        nextFiles.set(id, last)
      }
      problems.push(last ? `${error} The last working colors stay.` : error)
    }

    const working = new Map(nextFiles)
    const nextResolved = new Map<string, Theme>()
    // A file with a wrong `extends` is replaced by its last working colors, so the themes that extend it still work.
    // Every failure has a culprit, so each round settles at least one file.
    for (;;) {
      nextResolved.clear()
      const wrong = new Map<string, string>()
      for (const id of nextFiles.keys()) {
        const result = resolveTheme(id, (name) => nextFiles.get(name))
        if (result.ok) {
          nextResolved.set(id, result.theme)
        } else if (result.culprit === id) {
          wrong.set(id, result.reason)
        }
      }
      if (wrong.size === 0) {
        break
      }
      for (const [id, reason] of wrong) {
        const [lastFile, last] = [files.get(id), resolved.get(id)]
        if (lastFile && last) {
          working.set(id, lastFile)
          nextFiles.set(id, { name: last.name, type: last.type, extends: defaultTheme(last.type).id, colors: last.colors })
        } else {
          working.delete(id)
          nextFiles.delete(id)
        }
        // One problem per file is enough: the text of a broken file is an older one here.
        if (!broken.has(id)) {
          problems.push(`${fileNames.get(id)}: ${reason}${last ? ' The last working colors stay.' : ''}`)
        }
      }
    }
    files = working
    resolved = nextResolved
    return { themes: [...BUILT_IN_THEMES, ...resolved.values()], problems }
  }
}

/** Keeps the theme that the windows show up to date with the settings, the computer and the themes folder. */
export function createThemes(options: {
  userDataDir: string
  system: SystemTheme
  onChange: (state: ThemeState) => void
}): Themes {
  const { userDataDir, system, onChange } = options
  const folder = themesFolder(userDataDir)
  try {
    mkdirSync(folder, { recursive: true })
  } catch {
    // The built-in themes work without the folder.
  }
  const read = createThemeReader(folder)
  let found = read()

  const compute = (): ThemeState => {
    const saved = readSettings(userDataDir).theme
    if (system.themeSource !== saved.mode) {
      // Menus and dialogs of the system follow this too.
      system.themeSource = saved.mode
    }
    const type: ThemeType =
      saved.mode === 'system' ? (system.shouldUseDarkColors ? 'dark' : 'light') : saved.mode
    const chosen = found.themes.find((theme) => theme.id === saved[type] && theme.type === type)
    const active = chosen ?? defaultTheme(type)
    return {
      active,
      themes: found.themes.map(({ id, name, type }) => ({ id, name, type })),
      problems: chosen
        ? found.problems
        : [...found.problems, `There is no working ${type} theme "${saved[type]}", so ${active.name} is shown.`]
    }
  }

  let state = compute()
  const publish = (): void => {
    const next = compute()
    if (JSON.stringify(next) !== JSON.stringify(state)) {
      state = next
      onChange(next)
    }
  }
  system.on('updated', publish)

  let timer: ReturnType<typeof setTimeout> | undefined
  const reload = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      found = read()
      publish()
    }, RELOAD_DELAY_MS)
  }

  let watched = folder
  try {
    // The folder itself may be a link that the user made. Links inside it are not followed.
    watched = realpathSync(folder)
  } catch {
    // It could not be made. Nothing is reported then.
  }
  const watcher = watch(watched, { ignoreInitial: true, followSymlinks: false, depth: 0, ignorePermissionErrors: true })
  const watching = new Promise<void>((resolve) => {
    watcher.once('ready', () => {
      // A file can be saved between the first read and the start of the watch.
      reload()
      resolve()
    })
  })
  watcher.on('add', reload).on('change', reload).on('unlink', reload)
  watcher.on('error', (error) => console.error('The themes folder is not watched.', error))

  return {
    state: () => state,
    settingsChanged: publish,
    watching,
    close: async () => {
      clearTimeout(timer)
      await watcher.close()
    }
  }
}
