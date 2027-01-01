import { watch, type FSWatcher } from 'chokidar'
import { mkdirSync, realpathSync, watch as watchPath, type FSWatcher as PathWatcher } from 'node:fs'
import { basename, join } from 'node:path'
import { readContainedFile } from '../host/contained-file'
import {
  BUNDLED_THEME_FILES,
  baseTheme,
  defaultTheme,
  isBuiltInTheme,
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
import { createThemeFiles, MAX_THEME_BYTES, MAX_THEME_FILES, themeFileNames, type ThemeFiles } from './theme-files'

const RELOAD_DELAY_MS = 50

/** The part of Electron's `nativeTheme` that is used here. */
export type SystemTheme = {
  themeSource: ThemeMode
  readonly shouldUseDarkColors: boolean
  on: (event: 'updated', listener: () => void) => unknown
}

export type Themes = {
  state: () => ThemeState
  /** The folder of the theme files. */
  folder: string
  files: ThemeFiles
  /** Makes the folder if it is gone, and watches and reads it anew. Throws when it cannot be made. */
  restoreFolder: () => void
  /** Reads the saved choice again. */
  settingsChanged: () => void
  /** Resolves when changes of the folder are seen for the first time. */
  watching: Promise<void>
  close: () => Promise<void>
}

export function themesFolder(userDataDir: string): string {
  return join(userDataDir, 'themes')
}

/** Reads the themes folder. The colors that a file last gave are kept for as long as the file is there but broken. */
export function createThemeReader(folder: string): () => { themes: Theme[]; problems: string[] } {
  let resolved = new Map<string, Theme>()

  /** Puts all the colors that a theme last showed in the place of its file, so a change of its base does not reach it. */
  const keepLast = (id: string, files: Map<string, ThemeFile>): boolean => {
    const last = resolved.get(id)
    if (last) {
      files.set(id, { ...last, extends: baseTheme(last.type).id })
    }
    return last !== undefined
  }

  return () => {
    const problems: string[] = []
    let names: string[] = []
    try {
      names = themeFileNames(folder)
    } catch {
      // Without a folder there are only the built-in themes.
    }
    if (names.length > MAX_THEME_FILES) {
      problems.push(`The themes folder has more than ${MAX_THEME_FILES} files, so the last ones are not read.`)
    }

    // The bundled themes are files too. They only come from the app instead of the folder.
    const nextFiles = new Map<string, ThemeFile>(BUNDLED_THEME_FILES)
    const fileNames = new Map<string, string>()
    for (const fileName of names.slice(0, MAX_THEME_FILES)) {
      const id = fileName.slice(0, -'.json'.length)
      if (isBuiltInTheme(id)) {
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
      problems.push(keepLast(id, nextFiles) ? `${error} The last working colors stay.` : error)
    }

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
        const kept = keepLast(id, nextFiles)
        if (!kept) {
          nextFiles.delete(id)
        }
        problems.push(`${fileNames.get(id)}: ${reason}${kept ? ' The last working colors stay.' : ''}`)
      }
    }
    resolved = nextResolved
    return { themes: [...resolved.values()], problems }
  }
}

/** Keeps the theme that the windows show up to date with the settings, the computer and the themes folder. */
export function createThemes(options: {
  userDataDir: string
  system: SystemTheme
  onChange: (state: ThemeState) => void
  /** Runs when a file of the folder may have changed, also when no color did. */
  onFiles?: () => void
}): Themes {
  const { userDataDir, system, onChange, onFiles } = options
  const folder = themesFolder(userDataDir)
  try {
    mkdirSync(folder, { recursive: true })
  } catch {
    // The built-in themes work without the folder.
  }
  const read = createThemeReader(folder)
  let found = read()

  const compute = (): ThemeState => {
    const { theme: saved, appearance } = readSettings(userDataDir)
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
      themes: found.themes,
      font: appearance.font,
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
  const readAgain = (): void => {
    clearTimeout(timer)
    found = read()
    publish()
    onFiles?.()
  }
  const reload = (): void => {
    clearTimeout(timer)
    timer = setTimeout(readAgain, RELOAD_DELAY_MS)
  }
  // What the app saves itself is shown at once, without the watch of the folder.
  const files = createThemeFiles({ folder, themes: () => found.themes, changed: readAgain })

  const startWatch = (): FSWatcher => {
    let watched = folder
    try {
      // The folder itself may be a link that the user made. Links inside it are not followed.
      watched = realpathSync(folder)
    } catch {
      // It could not be made. Nothing is reported then.
    }
    return (
      watch(watched, { ignoreInitial: true, followSymlinks: false, depth: 0, ignorePermissionErrors: true })
        // A file can be saved between the last read and the start of the watch.
        .once('ready', reload)
        .on('add', reload)
        .on('change', reload)
        .on('unlink', reload)
        .on('error', (error) => console.error('The themes folder is not watched.', error))
    )
  }
  let seesChanges = (): void => undefined
  const watching = new Promise<void>((resolve) => {
    seesChanges = resolve
  })
  // One that is closed before it is ready never tells that it is, so the one in its place does.
  let watcher = startWatch().once('ready', seesChanges)
  const restartWatch = (): void => {
    void watcher.close()
    watcher = startWatch().once('ready', seesChanges)
  }
  // A watch ends when its folder is deleted, and does not come back with the folder. Only the folder around it tells
  // that something else made it again.
  let around: PathWatcher | undefined
  try {
    around = watchPath(userDataDir, (event, name) => {
      if (event === 'rename' && name === basename(folder)) {
        restartWatch()
      }
    }).on('error', (error) => console.error('A new themes folder is not noticed.', error))
  } catch (error) {
    console.error('A new themes folder is not noticed.', error)
  }

  return {
    state: () => state,
    folder,
    files,
    restoreFolder: () => {
      mkdirSync(folder, { recursive: true })
      restartWatch()
    },
    settingsChanged: publish,
    watching,
    close: async () => {
      clearTimeout(timer)
      around?.close()
      await watcher.close()
    }
  }
}
