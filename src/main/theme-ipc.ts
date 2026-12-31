import { app, dialog, ipcMain, shell, type BrowserWindow, type OpenDialogOptions, type SaveDialogOptions } from 'electron'
import { existsSync } from 'node:fs'
import { realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { IPC_CHANNELS } from '../shared/ipc'
import type {
  ThemeFailure,
  ThemeImported,
  ThemeMade,
  ThemeSaved,
  ThemeShared,
  ThemeText,
  VsCodeTheme
} from '../shared/themes'
import type { Themes } from './themes'
import { chosenVsCodeTheme, convertVsCodeTheme, createVsCodeThemes, type VsCodeThemes } from './vscode-themes'

const NOT_VALID: ThemeFailure = { ok: false, error: 'That theme is not valid.' }

/** The path without links. A file that is not there yet keeps the path that it was given. */
const realPath = (path: string): Promise<string> => realpath(path).catch(() => resolve(path))

/** Answers what the window asks about theme files. The window names themes by their id, never by a path. */
export function registerThemeIpc(
  context: {
    themes: Pick<Themes, 'state' | 'folder' | 'files' | 'restoreFolder'>
    onUnsavedTheme: (unsaved: boolean) => void
    getWindow: () => BrowserWindow | null
  },
  vsCode: VsCodeThemes = createVsCodeThemes()
): void {
  const { folder, files, state, restoreFolder } = context.themes

  /** The user may have deleted the folder while the app was open. */
  const inFolder = (make: () => ThemeMade): ThemeMade => {
    if (!existsSync(folder)) {
      try {
        restoreFolder()
      } catch {
        return { ok: false, error: 'The themes folder could not be made.' }
      }
    }
    return make()
  }

  ipcMain.on(IPC_CHANNELS.themeCurrent, (event) => {
    // The page waits for this, so it never paints with other colors first.
    event.returnValue = state()
  })

  ipcMain.on(IPC_CHANNELS.themeUnsaved, (_event, unsaved: unknown) => context.onUnsavedTheme(unsaved === true))

  ipcMain.handle(IPC_CHANNELS.themeCreate, (): ThemeMade => inFolder(() => files.create(state().active)))

  ipcMain.handle(
    IPC_CHANNELS.themeRead,
    (_event, id: unknown): ThemeText => (typeof id === 'string' ? files.read(id) : NOT_VALID)
  )

  ipcMain.handle(
    IPC_CHANNELS.themeSave,
    (_event, id: unknown, text: unknown, base: unknown): ThemeSaved =>
      typeof id === 'string' && typeof text === 'string' && typeof base === 'string'
        ? files.save(id, text, base)
        : NOT_VALID
  )

  ipcMain.handle(IPC_CHANNELS.themeShare, async (_event, id: unknown): Promise<ThemeShared> => {
    const theme = typeof id === 'string' ? files.shared(id) : NOT_VALID
    if (!theme.ok) {
      return theme
    }
    const window = context.getWindow()
    const options: SaveDialogOptions = {
      title: 'Share a theme',
      defaultPath: join(app.getPath('downloads'), `${String(id)}.json`),
      filters: [{ name: 'Theme', extensions: ['json'] }]
    }
    const { canceled, filePath } = window
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options)
    if (canceled || !filePath) {
      return { ok: true, path: null }
    }
    if ((await realPath(filePath)) === (await realPath(theme.path))) {
      return { ok: false, error: 'This is the theme file itself. Choose another place for the copy.' }
    }
    try {
      await writeFile(filePath, theme.text)
      return { ok: true, path: filePath }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The copy could not be saved.' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.themeOpenFolder, async (): Promise<{ ok: true } | ThemeFailure> => {
    try {
      // The user may have deleted it while the app was open.
      restoreFolder()
    } catch {
      return { ok: false, error: 'The themes folder could not be made.' }
    }
    const error = await shell.openPath(folder)
    return error ? { ok: false, error } : { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.themeListVsCode, (): VsCodeTheme[] => vsCode.list())

  ipcMain.handle(IPC_CHANNELS.themeAddVsCode, async (_event, key: unknown): Promise<ThemeImported> => {
    let source = typeof key === 'string' ? vsCode.find(key) : undefined
    if (key !== undefined && !source) {
      return { ok: false, error: 'That theme is not in the list any more. Look at the list again.' }
    }
    if (!source) {
      const window = context.getWindow()
      const options: OpenDialogOptions = {
        title: 'Add a VS Code theme',
        properties: ['openFile'],
        filters: [{ name: 'VS Code theme', extensions: ['json', 'jsonc'] }]
      }
      const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      const [path] = result.filePaths
      if (result.canceled || !path) {
        return { ok: true, theme: null }
      }
      source = chosenVsCodeTheme(path)
    }
    const converted = convertVsCodeTheme(source)
    if (!converted.ok) {
      return converted
    }
    const { theme, matched, notes } = converted
    const added = inFolder(() => files.add(theme))
    if (!added.ok) {
      return added
    }
    const name = state().themes.find(({ id }) => id === added.id)?.name ?? theme.name
    return { ok: true, theme: { id: added.id, name, type: theme.type, matched, notes } }
  })
}
