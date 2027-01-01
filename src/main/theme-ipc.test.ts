import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dialog, shell } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { canCreateSymlink } from '../host/agent-runs.fixtures'
import { IPC_CHANNELS } from '../shared/ipc'
import { setThemeColor, type ThemeImported, type ThemeMade } from '../shared/themes'
import { registerThemeIpc } from './theme-ipc'
import { createThemes, themesFolder, type Themes } from './themes'
import { createVsCodeThemes } from './vscode-themes'

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => {
  const add = (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => {
    handlers.set(channel, handler)
  }
  return {
    app: { getPath: () => '/downloads' },
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    shell: { openPath: vi.fn(async () => '') },
    ipcMain: { handle: add, on: add }
  }
})

const KELP = JSON.stringify({ name: 'Kelp', type: 'dark' })

describe('theme IPC', () => {
  let dir: string
  let themes: Themes
  const onFiles = vi.fn()
  const onUnsavedTheme = vi.fn()
  const call = async (channel: string, ...args: unknown[]): Promise<unknown> => handlers.get(channel)?.({}, ...args)

  beforeEach(() => {
    vi.clearAllMocks()
    dir = mkdtempSync(join(tmpdir(), 'carbonide-theme-ipc-'))
    mkdirSync(themesFolder(dir))
    writeFileSync(join(themesFolder(dir), 'kelp.json'), KELP)
    const system = { themeSource: 'dark' as const, shouldUseDarkColors: true, on: () => undefined }
    themes = createThemes({ userDataDir: dir, system, onChange: () => undefined, onFiles })
    const extension = join(dir, 'extensions', 'nord')
    mkdirSync(extension, { recursive: true })
    writeFileSync(
      join(extension, 'package.json'),
      JSON.stringify({ name: 'nord', contributes: { themes: [{ label: 'Nord', uiTheme: 'vs-dark', path: 'n.json' }] } })
    )
    writeFileSync(join(extension, 'n.json'), JSON.stringify({ colors: { 'editor.background': '#2E3440' } }))
    registerThemeIpc({ themes, onUnsavedTheme, getWindow: () => null }, createVsCodeThemes([join(dir, 'extensions')]))
    return () => themes.close()
  })

  it('makes a theme from the active one, and shows a change at once', async () => {
    const made = (await call(IPC_CHANNELS.themeCreate)) as ThemeMade
    expect(made).toEqual({ ok: true, id: 'monochrome-dark-copy' })
    const file = (await call(IPC_CHANNELS.themeRead, 'monochrome-dark-copy')) as { text: string }
    await call(IPC_CHANNELS.themeSave, 'monochrome-dark-copy', setThemeColor(file.text, 'text', '#ABCDEF'), file.text)
    expect(themes.state().themes.find(({ id }) => id === 'monochrome-dark-copy')?.colors.text).toBe('#abcdef')
    expect(onFiles).toHaveBeenCalledTimes(2)
  })

  it('refuses arguments that are not valid', async () => {
    for (const [channel, ...args] of [
      [IPC_CHANNELS.themeRead, 7],
      [IPC_CHANNELS.themeSave, 'kelp', KELP],
      [IPC_CHANNELS.themeShare, undefined],
      [IPC_CHANNELS.themeAddVsCode, '/etc/passwd'],
      [IPC_CHANNELS.themeAddVsCode, null]
    ] as const) {
      expect(await call(channel, ...args), channel).toMatchObject({ ok: false })
    }
  })

  it('passes on whether theme text is unsaved', async () => {
    for (const unsaved of [true, false, 'yes']) {
      await call(IPC_CHANNELS.themeUnsaved, unsaved)
    }
    expect(onUnsavedTheme.mock.calls).toEqual([[true], [false], [false]])
  })

  it('shares a copy only where the user chooses', async () => {
    const place = join(dir, 'shared.json')
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: true, filePath: '' })
    expect(await call(IPC_CHANNELS.themeShare, 'kelp')).toEqual({ ok: true, path: null })
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: place })
    expect(await call(IPC_CHANNELS.themeShare, 'kelp')).toEqual({ ok: true, path: place })
    expect(readFileSync(place, 'utf8')).toBe(KELP)
    const own = join(themesFolder(dir), 'kelp.json')
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: own })
    expect(await call(IPC_CHANNELS.themeShare, 'kelp')).toMatchObject({ ok: false })
  })

  it.runIf(canCreateSymlink())('does not share over the theme file through a link', async () => {
    const link = join(dir, 'link')
    symlinkSync(themesFolder(dir), link)
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: join(link, 'kelp.json') })
    expect(await call(IPC_CHANNELS.themeShare, 'kelp')).toMatchObject({
      error: expect.stringContaining('the theme file itself') as string
    })
  })

  it('opens the themes folder, and says when that fails', async () => {
    expect(await call(IPC_CHANNELS.themeOpenFolder)).toEqual({ ok: true })
    expect(shell.openPath).toHaveBeenCalledWith(themesFolder(dir))
    vi.mocked(shell.openPath).mockResolvedValueOnce('No app')
    expect(await call(IPC_CHANNELS.themeOpenFolder)).toEqual({ ok: false, error: 'No app' })
  })

  it('makes a deleted themes folder again, and sees the files that come into it', async () => {
    const wait = { timeout: 5000 }
    const names = (): string[] => themes.state().themes.map(({ name }) => name)
    await themes.watching
    rmSync(themesFolder(dir), { recursive: true })
    await vi.waitFor(() => expect(names()).not.toContain('Kelp'), wait)

    onFiles.mockClear()
    expect(await call(IPC_CHANNELS.themeOpenFolder)).toEqual({ ok: true })
    // After the read at the start of the watch, only the watch itself can find a file.
    await vi.waitFor(() => expect(onFiles).toHaveBeenCalled(), wait)
    const file = join(themesFolder(dir), 'kelp.json')
    writeFileSync(file, KELP)
    await vi.waitFor(() => expect(names()).toContain('Kelp'), wait)
    writeFileSync(file, JSON.stringify({ name: 'Kelp two', type: 'dark' }))
    await vi.waitFor(() => expect(names()).toContain('Kelp two'), wait)
  })

  it('makes and adds themes after the themes folder was deleted', async () => {
    const [listed] = (await call(IPC_CHANNELS.themeListVsCode)) as Array<{ key: string }>
    rmSync(themesFolder(dir), { recursive: true })
    expect(await call(IPC_CHANNELS.themeCreate)).toEqual({ ok: true, id: 'monochrome-dark-copy' })
    rmSync(themesFolder(dir), { recursive: true })
    expect(await call(IPC_CHANNELS.themeAddVsCode, listed?.key)).toMatchObject({ ok: true, theme: { id: 'nord' } })
  })

  it('adds a VS Code theme from the list or from a file', async () => {
    const [listed] = (await call(IPC_CHANNELS.themeListVsCode)) as Array<{ key: string }>
    const added = (await call(IPC_CHANNELS.themeAddVsCode, listed?.key)) as ThemeImported
    expect(added).toEqual({
      ok: true,
      theme: { id: 'nord', name: 'Nord', type: 'dark', matched: 3, notes: [] }
    })
    expect(themes.state().themes.find(({ id }) => id === 'nord')).toMatchObject({ source: 'vscode' })

    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await call(IPC_CHANNELS.themeAddVsCode)).toEqual({ ok: true, theme: null })
    const file = join(dir, 'extensions', 'nord', 'n.json')
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [file] })
    expect(await call(IPC_CHANNELS.themeAddVsCode)).toMatchObject({ ok: true, theme: { name: 'n' } })
  })
})
