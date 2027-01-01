import { describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../shared/ipc'
import { APP_NAME } from '../shared/shell'
import type { ThreadsChange } from '../shared/threads'

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: vi.fn()
  },
  ipcRenderer: {
    invoke: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
    send: vi.fn(),
    sendSync: vi.fn()
  },
  webUtils: {
    getPathForFile: vi.fn((file: { name: string }) => (file.name === 'pasted.png' ? '' : `/tmp/${file.name}`))
  }
}))

describe('exposeCarbonideApi', () => {
  it('exposes the Carbonide API through the context bridge', async () => {
    const { exposeCarbonideApi } = await import('./index')
    const expose = vi.fn()

    exposeCarbonideApi(true, expose)

    expect(expose).toHaveBeenCalledTimes(1)
    const payload = expose.mock.calls[0]?.[1] as { appName: string; host: unknown; project: unknown }
    expect(expose.mock.calls[0]?.[0]).toBe('carbonide')
    expect(payload.appName).toBe(APP_NAME)
    expect(payload.host).toBeTruthy()
    expect(payload.project).toBeTruthy()
    expect(payload).not.toHaveProperty('require')
    expect(payload).not.toHaveProperty('ipcRenderer')
  })

  it('refuses to attach APIs when context isolation is off', async () => {
    const { exposeCarbonideApi } = await import('./index')
    const expose = vi.fn()

    expect(() => exposeCarbonideApi(false, expose)).toThrow(
      'Carbonide requires context isolation'
    )
    expect(expose).not.toHaveBeenCalled()
  })

  it('names only the agent to add', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')

    await createCarbonideApi().agents.add('claude', true)
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.agentsAdd, 'claude', true)
  })

  it('passes on the token of the host to restart', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')

    await createCarbonideApi().host.restart('host-1')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.hostRestart, 'host-1')
  })

  it('reads the theme before the first paint and listens for later ones', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')
    const { theme } = createCarbonideApi()

    vi.mocked(ipcRenderer.sendSync).mockReturnValueOnce('state')
    expect(theme.current()).toBe('state')
    expect(ipcRenderer.sendSync).toHaveBeenLastCalledWith(IPC_CHANNELS.themeCurrent)

    const stop = theme.onUpdated(vi.fn())
    expect(ipcRenderer.on).toHaveBeenLastCalledWith(IPC_CHANNELS.themeUpdated, expect.any(Function))
    stop()
    expect(ipcRenderer.removeListener).toHaveBeenLastCalledWith(IPC_CHANNELS.themeUpdated, expect.any(Function))
  })

  it('says when theme text is unsaved', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')

    createCarbonideApi().theme.setUnsaved(true)
    expect(ipcRenderer.send).toHaveBeenLastCalledWith(IPC_CHANNELS.themeUnsaved, true)
  })

  it('names the system, and gives the title bar only named actions', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')
    const { frame, platform } = createCarbonideApi()

    expect(platform).toBe(process.platform)
    await frame.control('toggle-maximize')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.frameControl, 'toggle-maximize')
    await frame.edit('paste')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.frameEdit, 'paste')
  })

  it('gives the window only named actions for terminals, and the output without the event', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')
    const { terminal } = createCarbonideApi()

    await terminal.open('/tmp/shop', { cols: 80, rows: 24 })
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.terminalOpen, '/tmp/shop', { cols: 80, rows: 24 })
    await terminal.write('t1', 'ls')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.terminalWrite, 't1', 'ls')
    await terminal.writeBinary('t1', '\x1b[M \xff!')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.terminalWriteBinary, 't1', '\x1b[M \xff!')
    await terminal.close('t1', false)
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.terminalClose, 't1', false)
    await terminal.screenReader()
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.terminalScreenReader)

    const listener = vi.fn()
    const stop = terminal.onEvent(listener)
    const [channel, handler] = vi.mocked(ipcRenderer.on).mock.calls.at(-1) ?? []
    expect(channel).toBe(IPC_CHANNELS.terminalEvent)
    const output = { type: 'output', id: 't1', text: 'hello' }
    handler?.({} as Electron.IpcRendererEvent, output)
    expect(listener).toHaveBeenCalledExactlyOnceWith(output)
    stop()
    expect(ipcRenderer.removeListener).toHaveBeenLastCalledWith(IPC_CHANNELS.terminalEvent, handler)
  })

  it('gives the window only named actions for the tests of the project', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')
    const { tests } = createCarbonideApi()

    await tests.get('/tmp/shop')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.testsGet, '/tmp/shop')
    await tests.run('/tmp/shop')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.testsRun, '/tmp/shop')
    await tests.stop()
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.testsStop)
  })

  it('gives the window only named actions for the search', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')
    const { search } = createCarbonideApi()

    const request = { root: '/tmp/shop', text: '-e', matchCase: true, wholeWord: false }
    await search.find(request)
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.searchFind, request)
    await search.cancel()
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.searchCancel)
  })

  it('names the page whose parts it asks for', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')

    await createCarbonideApi().graph.parts('route:/')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.graphParts, 'route:/')
  })

  it('passes the project root on layout reads and saves', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')
    const api = createCarbonideApi()

    await api.layout.get('/tmp/mini-next')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.layoutGet, '/tmp/mini-next')

    await api.layout.set('/tmp/mini-next', 'app', { 'cap:pages': [1, 2] })
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.layoutSet,
      '/tmp/mini-next',
      'app',
      { 'cap:pages': [1, 2] }
    )
  })

  it('reads the path of a dropped folder itself, so a page cannot name one', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')

    await createCarbonideApi().start.openDropped({ name: 'shop', path: '/etc' } as unknown as File)
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.startOpenDropped, '/tmp/shop')
  })

  it('passes the project root and the folder of the question on skills changes', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')
    const api = createCarbonideApi()

    const asked = ['/tmp/link', '/tmp/mini-next', [{ path: 'AGENTS.md', action: 'edit' as const, hash: 'a1' }]] as const
    await api.skills.add(asked[0], asked[1], [...asked[2]])
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.skillsAdd, ...asked)

    await api.skills.remove(asked[0], asked[1], [...asked[2]])
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.skillsRemove, ...asked)

    await api.skills.notNow('/tmp/mini-next', 2)
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.skillsNotNow, '/tmp/mini-next', 2)
  })

  it('passes on that the question about a kept copy was shown', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')
    const api = createCarbonideApi()

    await api.agentRun.discard('run-1', true)
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.agentRunDiscard, 'run-1', true, undefined)
  })

  it('passes on the token of the warning about Discard', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')

    await createCarbonideApi().agentRun.discard('run-1', false, 'token')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.agentRunDiscard, 'run-1', false, 'token')
  })

  it('saves threads before a closing window goes away, and names the path of a dropped file', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')
    const api = createCarbonideApi()

    const failed = { ok: false, error: 'The disk is full.' }
    vi.mocked(ipcRenderer.sendSync).mockReturnValueOnce(failed)
    const change: ThreadsChange = { index: { version: 1, openThreadId: null, threads: [] }, changed: [] }
    expect(api.threads.flush('key', change)).toEqual(failed)
    expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC_CHANNELS.threadsFlush, 'key', change)
    expect(api.files.pathFor({ name: 'shot.png' } as File)).toBe('/tmp/shot.png')
    expect(api.files.pathFor({ name: 'pasted.png' } as File)).toBe('')
  })

  it('passes on the stashes, or that one could not be read, before old files are removed', async () => {
    const { createCarbonideApi } = await import('./index')
    const { ipcRenderer } = await import('electron')
    for (const stashed of [['[]'], null]) {
      await createCarbonideApi().files.removeOld(stashed)
      expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.filesRemoveOld, stashed)
    }
  })

  it('does not expose APIs outside an Electron preload process', async () => {
    const { contextBridge } = await import('electron')

    await import('./index')

    expect(contextBridge.exposeInMainWorld).not.toHaveBeenCalled()
  })
})
