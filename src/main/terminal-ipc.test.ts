import { dialog, type BrowserWindow } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS, type ProjectSnapshot } from '../shared/ipc'
import { MAX_TERMINAL_INPUT } from '../shared/terminal'
import { mayCloseTerminals, registerTerminalIpc, usesScreenReader } from './terminal-ipc'

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  dialog: { showMessageBox: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler)
  }
}))

const page = { name: 'the page of the window' }
const window = { webContents: { mainFrame: page } } as unknown as BrowserWindow
const SIZE = { cols: 80, rows: 24 }

const terminals = {
  open: vi.fn(async () => ({ ok: true as const, id: 't1' })),
  write: vi.fn((id: string, _input: string | Buffer) => id === 't1'),
  resize: vi.fn((id: string) => id === 't1'),
  shown: vi.fn((id: string) => id === 't1'),
  close: vi.fn(async () => ({ closed: true as const, left: [] })),
  count: vi.fn(() => 1),
  hasOpen: vi.fn(() => true),
  root: vi.fn(() => '/project'),
  running: vi.fn(async (): Promise<string[]> => []),
  hold: vi.fn(() => () => undefined),
  closeAll: vi.fn(async () => undefined),
  timesClosed: vi.fn(() => 0)
}
const getProject = vi.fn(async (): Promise<ProjectSnapshot> => ({ root: '/project' }))
const openExternal = vi.fn(async () => undefined)

const send = (channel: string, ...args: unknown[]): unknown => handlers.get(channel)?.({ senderFrame: page }, ...args)

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  registerTerminalIpc({ terminals, getWindow: () => window, getProject, openExternal, screenReader: () => true })
})

describe('terminal messages', () => {
  it('starts a shell only in the open project', async () => {
    expect(await send(IPC_CHANNELS.terminalOpen, '/project', SIZE)).toEqual({ ok: true, id: 't1' })
    expect(terminals.open).toHaveBeenCalledExactlyOnceWith('/project', SIZE)

    expect(await send(IPC_CHANNELS.terminalOpen, '/etc', SIZE)).toEqual({ ok: false, error: 'That project is not open.' })
    getProject.mockRejectedValueOnce(new Error('Host request timed out'))
    expect(await send(IPC_CHANNELS.terminalOpen, '/project', SIZE)).toMatchObject({ ok: false })
    for (const [root, size] of [
      [undefined, SIZE],
      ['', SIZE],
      [{ root: '/project' }, SIZE],
      ['/project', undefined],
      ['/project', { cols: 0, rows: 24 }],
      ['/project', { cols: 1e9, rows: 24 }],
      ['/project', { cols: '80', rows: 24 }]
    ]) {
      expect(await send(IPC_CHANNELS.terminalOpen, root, size)).toMatchObject({ ok: false })
    }
    expect(terminals.open).toHaveBeenCalledOnce()
  })

  it('starts nothing when the page closed while the project was checked', async () => {
    terminals.timesClosed.mockReturnValueOnce(0).mockReturnValueOnce(1)
    expect(await send(IPC_CHANNELS.terminalOpen, '/project', SIZE)).toMatchObject({ ok: false })
    expect(terminals.open).not.toHaveBeenCalled()
  })

  it('refuses every message that does not come from the page of the window', async () => {
    const messages: Array<[string, ...unknown[]]> = [
      [IPC_CHANNELS.terminalOpen, '/project', SIZE],
      [IPC_CHANNELS.terminalWrite, 't1', 'rm -rf /\r'],
      [IPC_CHANNELS.terminalWriteBinary, 't1', 'rm -rf /\r'],
      [IPC_CHANNELS.terminalResize, 't1', SIZE],
      [IPC_CHANNELS.terminalShown, 't1', 1],
      [IPC_CHANNELS.terminalClose, 't1', true],
      [IPC_CHANNELS.terminalLink, 'https://example.com'],
      [IPC_CHANNELS.terminalScreenReader]
    ]
    for (const senderFrame of [{ name: 'the page of an agent' }, null, undefined]) {
      for (const [channel, ...args] of messages) {
        const answer = await handlers.get(channel)?.({ senderFrame }, ...args)
        expect(answer === false || (answer as { ok?: boolean }).ok === false || (answer as { closed?: boolean }).closed === false).toBe(true)
      }
    }
    for (const name of ['open', 'write', 'resize', 'shown', 'close'] as const) {
      expect(terminals[name]).not.toHaveBeenCalled()
    }
    expect(openExternal).not.toHaveBeenCalled()

    handlers.clear()
    registerTerminalIpc({ terminals, getWindow: () => null, getProject, openExternal, screenReader: () => true })
    expect(await handlers.get(IPC_CHANNELS.terminalWrite)?.({ senderFrame: undefined }, 't1', 'x')).toBe(false)
  })

  it('passes on keys and sizes, and refuses anything that is not one', async () => {
    expect(await send(IPC_CHANNELS.terminalWrite, 't1', 'ls\r')).toBe(true)
    expect(await send(IPC_CHANNELS.terminalWrite, 't2', 'ls\r')).toBe(false)
    expect(await send(IPC_CHANNELS.terminalWriteBinary, 't1', '\x1b[M \xff!')).toBe(true)
    expect(terminals.write).toHaveBeenLastCalledWith('t1', Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0xff, 0x21]))
    expect(await send(IPC_CHANNELS.terminalResize, 't1', SIZE)).toBe(true)
    expect(await send(IPC_CHANNELS.terminalShown, 't1', 12)).toBe(true)
    vi.clearAllMocks()
    for (const text of ['', 7, null, ['ls'], 'x'.repeat(MAX_TERMINAL_INPUT + 1)]) {
      expect(await send(IPC_CHANNELS.terminalWrite, 't1', text)).toBe(false)
      expect(await send(IPC_CHANNELS.terminalWriteBinary, 't1', text)).toBe(false)
    }
    for (const size of [null, {}, { cols: -1, rows: 1 }, { cols: 1.5, rows: 1 }, { cols: Number.NaN, rows: 1 }]) {
      expect(await send(IPC_CHANNELS.terminalResize, 't1', size)).toBe(false)
    }
    for (const count of [-1, 0.5, '1', Number.POSITIVE_INFINITY]) {
      expect(await send(IPC_CHANNELS.terminalShown, 't1', count)).toBe(false)
    }
    expect(await send(IPC_CHANNELS.terminalWrite, 1, 'ls')).toBe(false)
    expect(terminals.write).not.toHaveBeenCalled()
    expect(terminals.resize).not.toHaveBeenCalled()
    expect(terminals.shown).not.toHaveBeenCalled()
  })

  it('closes with a running program only for a plain yes', async () => {
    await send(IPC_CHANNELS.terminalClose, 't1', 'yes')
    expect(terminals.close).toHaveBeenLastCalledWith('t1', false)
    await send(IPC_CHANNELS.terminalClose, 't1', true)
    expect(terminals.close).toHaveBeenLastCalledWith('t1', true)
    expect(await send(IPC_CHANNELS.terminalClose, 1, true)).toEqual({ closed: false, programs: [] })
  })

  it('opens http and https links, and no others', async () => {
    expect(await send(IPC_CHANNELS.terminalLink, 'http://localhost:3000')).toBe(true)
    expect(openExternal).toHaveBeenLastCalledWith('http://localhost:3000/')
    expect(await send(IPC_CHANNELS.terminalLink, 'https://example.com/a?b=c')).toBe(true)
    openExternal.mockClear()
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'vscode://file/etc',
      'ms-settings:privacy',
      '\\\\server\\share',
      '/etc/passwd',
      'example.com',
      '',
      null,
      `https://example.com/${'x'.repeat(10_000)}`
    ]) {
      expect(await send(IPC_CHANNELS.terminalLink, url)).toBe(false)
    }
    expect(openExternal).not.toHaveBeenCalled()
  })
})

describe('usesScreenReader', () => {
  it('tells a screen reader from other tools, and asks only a system that knows', async () => {
    const getAccessibilitySupportFeatures = vi.fn(() => ['nativeAPIs', 'webContents'])
    const app = { getAccessibilitySupportFeatures }
    expect(usesScreenReader(app, 'win32')).toBe(false)
    getAccessibilitySupportFeatures.mockReturnValue(['nativeAPIs', 'webContents', 'screenReader'])
    expect(usesScreenReader(app, 'win32')).toBe(true)
    expect(usesScreenReader(app, 'darwin')).toBe(true)
    getAccessibilitySupportFeatures.mockClear()
    expect(usesScreenReader(app, 'linux')).toBe(false)
    expect(getAccessibilitySupportFeatures).not.toHaveBeenCalled()
    expect(await send(IPC_CHANNELS.terminalScreenReader)).toBe(true)
  })
})

describe('mayCloseTerminals', () => {
  it('asks only when something runs, and names it', async () => {
    expect(await mayCloseTerminals(terminals, window, 'the project')).toBe(true)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()

    terminals.running.mockResolvedValue(['npm run dev', 'vim'])
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    expect(await mayCloseTerminals(terminals, window, 'the project')).toBe(false)
    expect(dialog.showMessageBox).toHaveBeenLastCalledWith(
      window,
      expect.objectContaining({
        message: 'Close the project and stop what runs in the terminal?',
        detail: expect.stringContaining('npm run dev, vim'),
        cancelId: 1
      })
    )
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    expect(await mayCloseTerminals(terminals, null, 'Carbonide')).toBe(true)
  })
})
