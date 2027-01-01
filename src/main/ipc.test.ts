import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dialog } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { canCreateSymlink } from '../host/agent-runs.fixtures'
import { EMPTY_CAPABILITIES } from '../shared/adapters'
import { RUN_NOT_AVAILABLE } from '../shared/agent-runs'
import type { ChatSendRequest, FilesResult } from '../shared/chat'
import type { PagePartsAnswer } from '../shared/graph'
import { DEFAULT_SETTINGS, IPC_CHANNELS, type AgentRunSnapshot } from '../shared/ipc'
import { DEFAULT_PANELS } from '../shared/panels'
import { CARBONIDE_DARK } from '../shared/themes'
import { DEFAULT_CHAT_PREFERENCES, type ThreadsChange, type ThreadsLoad } from '../shared/threads'
import { layoutRootAllowed, openProjectPath, registerIpc, type IpcContext } from './ipc'
import { testStore } from './mcp.fixtures'
import { createNewProjects } from './new-projects'
import { readSettings, rememberOpenedProject, settingsPath } from './persist'
import { createThemeFiles } from './theme-files'
import { themesFolder } from './themes'

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/downloads', getVersion: () => '1.2.3' },
  BrowserWindow: class {},
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
    showMessageBox: vi.fn(),
    showMessageBoxSync: vi.fn()
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    }),
    on: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

function contextFor(dir: string, openProject: IpcContext['host']['openProject']): IpcContext {
  return {
    userDataDir: dir,
    getWindow: () => null,
    mcp: testStore(dir),
    terminals: { root: () => null, running: async () => [], hold: () => () => undefined, closeAll: async () => undefined },
    onUnsavedTheme: () => undefined,
    newProjects: createNewProjects({ userDataDir: dir, home: dir, samplePath: join(dir, 'sample') }),
    themes: {
      state: () => ({ active: CARBONIDE_DARK, themes: [], problems: [], font: 'Spline Sans Mono' }),
      folder: themesFolder(dir),
      files: createThemeFiles({ folder: themesFolder(dir), themes: () => [], changed: () => undefined }),
      restoreFolder: vi.fn(),
      settingsChanged: vi.fn()
    },
    host: {
      start: () => undefined,
      stop: async () => undefined,
      heartbeat: async () => ({ at: 1, count: 1 }),
      openProject,
      closeProject: async () => undefined,
      getProject: async () => ({ root: null }),
      openedFolder: () => null,
      onHeartbeat: () => undefined,
      onNotice: () => undefined,
      restart: async () => true,
      onProjectChanged: () => undefined,
      getGraph: async () => null,
      getPageParts: async () => null,
      onGraphOpening: () => undefined,
      onGraphUpdated: () => undefined,
      onGraphFailed: () => undefined,
      getBriefs: async () => null,
      confirmBrief: async () => ({ ok: true }),
      onBriefsUpdated: () => undefined,
      checkSkills: async () => null,
      addSkills: async () => ({ ok: true, changed: [] }),
      removeSkills: async () => ({ ok: true, changed: [] }),
      startAgentRun: async () => ({ ok: false, error: 'Open a project before starting an agent run.' }),
      stopAgentRun: async () => ({ ok: false, error: 'That agent run is not available.' }),
      listAgentRuns: async () => ({ runs: [] }),
      acceptAgentRun: async () => ({ ok: false, error: 'That agent run is not available.' }),
      discardAgentRun: async () => ({ ok: false, error: 'That agent run is not available.' }),
      onAgentRunsUpdated: () => undefined,
      chatOptions: async () => [],
      signIn: async () => ({ ok: true }),
      cancelSignIn: async () => undefined,
      chatLimits: async () => [],
      sendChat: async () => ({ ok: true }),
      steerChat: async () => ({ ok: true }),
      controlChat: async () => ({ ok: true }),
      getChatCatalog: async () => ({ files: [], skills: [] }),
      getProjectFolder: async () => ({ files: [], more: false }),
      listAgents: async () => [],
      stopChat: async () => ({ ok: true }),
      stopAllChats: () => undefined,
      answerChat: async () => ({ ok: true }),
      useChatApp: async () => ({ ok: true }),
      chatAgent: async () => ({ ok: false, error: 'No agent is ready.' }),
      rewindChat: async () => ({ ok: true, note: null }),
      workspace: async () => ({ ok: true, paths: [] }),
      findText: async () => ({ ok: true, files: [], more: false, tooLarge: 0 }),
      cancelSearch: async () => undefined,
      onChatEvent: () => undefined,
      provideChatSetup: () => undefined
    }
  }
}

describe('openProjectPath', () => {
  it('rejects a relative path before asking the host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-ipc-'))
    const openProject = vi.fn()
    const result = await openProjectPath(contextFor(dir, openProject), 'mini-next')
    expect(result).toEqual({ ok: false, canceled: false, error: 'Choose a folder on disk.' })
    expect(openProject).not.toHaveBeenCalled()
  })

  it('persists a successful open and leaves the last project after a reject', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-ipc-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-proj-'))
    mkdirSync(join(root, 'app'))
    writeFileSync(join(root, 'package.json'), '{}')

    const folder = { ino: '1', birthtime: '1' }
    const openProject = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, root, folder })
      .mockResolvedValueOnce({ ok: false, error: 'This folder is not a Next.js app.' })

    const context = contextFor(dir, openProject)
    await expect(openProjectPath(context, root)).resolves.toEqual({ ok: true, root, folder })
    expect(readSettings(dir).lastProjectPath).toBe(root)

    const rejected = await openProjectPath(context, join(root, 'missing'))
    expect(rejected.ok).toBe(false)
    expect(readSettings(dir).lastProjectPath).toBe(root)
  })

  it('saves the project when the host finishes the open after the timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-ipc-'))
    rememberOpenedProject(dir, '/tmp/previous-next')
    let finishLate: ((root: string) => void) | undefined
    const context = contextFor(dir, async (_path, onTimeout) => {
      onTimeout?.(new Promise((resolve) => (finishLate = resolve)))
      throw new Error('Host request timed out')
    })

    const result = await openProjectPath(context, '/tmp/slow-next')
    expect(result).toMatchObject({ ok: false, canceled: false, error: expect.stringMatching(/^Host request timed out/) })
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/previous-next')

    finishLate?.('/tmp/slow-next')
    await vi.waitFor(() => expect(readSettings(dir).lastProjectPath).toBe('/tmp/slow-next'))
    expect(readSettings(dir).recentProjects).toEqual(['/tmp/slow-next', '/tmp/previous-next'])
  })

  it('asks before another project ends a program in the terminal, and closes nothing for a refused folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-ipc-'))
    const openProject = vi.fn().mockResolvedValue({ ok: true, root: '/tmp/other' })
    const context = contextFor(dir, openProject)
    const closeAll = vi.fn(async () => undefined)
    context.terminals = {
      root: () => '/tmp/mini-next',
      running: async () => ['npm run dev'],
      hold: () => () => undefined,
      closeAll
    }
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    await expect(openProjectPath(context, '/tmp/other')).resolves.toEqual({ ok: false, canceled: true })
    expect(openProject).not.toHaveBeenCalled()

    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false })
    openProject.mockResolvedValueOnce({ ok: false, error: 'This folder is not a Next.js app.' })
    await openProjectPath(context, '/tmp/other')
    expect(closeAll).not.toHaveBeenCalled()
    await openProjectPath(context, '/tmp/other')
    expect(closeAll).toHaveBeenCalledExactlyOnceWith('/tmp/other')

    // The same project again keeps its terminals, so there is nothing to ask.
    vi.mocked(dialog.showMessageBox).mockClear()
    await openProjectPath(context, '/tmp/mini-next')
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    vi.mocked(dialog.showMessageBox).mockReset()
  })

  it('holds the terminals from before the question until the project has changed or stays', async () => {
    const steps: string[] = []
    const openProject = vi.fn(async () => {
      steps.push('open')
      return { ok: true as const, root: '/tmp/other', folder: { ino: '1', birthtime: '1' } }
    })
    const context = contextFor(mkdtempSync(join(tmpdir(), 'carbonide-ipc-')), openProject)
    context.terminals = {
      root: () => '/tmp/mini-next',
      running: async () => {
        steps.push('look')
        return []
      },
      hold: (except) => {
        steps.push(`hold all but ${except}`)
        return () => void steps.push('release')
      },
      closeAll: async () => void steps.push('close')
    }
    await openProjectPath(context, '/tmp/other')
    expect(steps).toEqual(['hold all but /tmp/other', 'look', 'open', 'close', 'release'])

    steps.length = 0
    openProject.mockRejectedValueOnce(new Error('Host process is not running'))
    await openProjectPath(context, '/tmp/other')
    expect(steps).toEqual(['hold all but /tmp/other', 'look', 'release'])
  })

  it.each([
    ['opens the folder', '/tmp/mini-next', '/tmp/other', ['close', 'release']],
    ['refuses the folder', '/tmp/mini-next', null, ['release']],
    ['opens the folder, also when no terminal was open', null, '/tmp/other', ['close', 'release']]
  ])('holds the terminals after a timeout until the host %s', async (_name, terminalRoot, root, end) => {
    const steps: string[] = []
    let finishLate: (root: string | null) => void = () => undefined
    const context = contextFor(mkdtempSync(join(tmpdir(), 'carbonide-ipc-')), async (_path, onTimeout) => {
      onTimeout?.(new Promise((resolve) => (finishLate = resolve)))
      throw new Error('Host request timed out')
    })
    context.terminals = {
      root: () => terminalRoot,
      running: async () => [],
      hold: (except) => {
        steps.push(`hold all but ${except}`)
        return () => void steps.push('release')
      },
      closeAll: async () => void steps.push('close')
    }
    expect(await openProjectPath(context, '/tmp/other')).toMatchObject({
      error: expect.stringMatching(/^Host request timed out\. .*keeps what you type/)
    })
    await new Promise((resolve) => setTimeout(resolve))
    expect(steps).toEqual(['hold all but /tmp/other'])
    finishLate(root)
    await vi.waitFor(() => expect(steps).toEqual(['hold all but /tmp/other', ...end]))
  })

  it('still reports a successful open when settings cannot be saved', async () => {
    const blocked = mkdtempSync(join(tmpdir(), 'carbonide-ipc-file-'))
    const filePath = join(blocked, 'not-a-directory')
    writeFileSync(filePath, 'nope')
    const openProject = vi.fn().mockResolvedValue({ ok: true, root: '/tmp/mini-next' })

    await expect(openProjectPath(contextFor(filePath, openProject), '/tmp/mini-next')).resolves.toEqual({
      ok: true,
      root: '/tmp/mini-next'
    })
  })
})

describe('layoutRootAllowed', () => {
  it('allows the open project and a recent project, and rejects any other path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-root-'))
    rememberOpenedProject(dir, '/tmp/previous-next')
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    context.host.getProject = async () => ({ root: '/tmp/mini-next' })

    await expect(layoutRootAllowed(context, '/tmp/mini-next')).resolves.toBe(true)
    await expect(layoutRootAllowed(context, '/tmp/previous-next')).resolves.toBe(true)
    await expect(layoutRootAllowed(context, '/tmp/unknown-next')).resolves.toBe(false)
  })

  it('still allows a recent project when the host cannot say what is open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-root-'))
    rememberOpenedProject(dir, '/tmp/mini-next')
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    context.host.getProject = async () => {
      throw new Error('Host request timed out')
    }

    await expect(layoutRootAllowed(context, '/tmp/mini-next')).resolves.toBe(true)
    await expect(layoutRootAllowed(context, '/tmp/unknown-next')).resolves.toBe(false)
  })

  it('allows a recent project without waiting for a host that is busy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-root-'))
    rememberOpenedProject(dir, '/tmp/mini-next')
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    context.host.getProject = () => new Promise<never>(() => undefined)

    await expect(layoutRootAllowed(context, '/tmp/mini-next')).resolves.toBe(true)
  })

  it('still allows the open project when recents could not be saved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-root-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    context.host.getProject = async () => ({ root: '/tmp/mini-next' })

    await expect(layoutRootAllowed(context, '/tmp/mini-next')).resolves.toBe(true)
    await expect(layoutRootAllowed(context, '/etc')).resolves.toBe(false)
  })
})

describe('host IPC', () => {
  it('restarts only the host that the window names, and refuses a restart without a token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-host-ipc-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    const restart = vi.fn(async (token: string) => token === 'host-1')
    context.host.restart = restart
    handlers.clear()
    registerIpc(context)

    for (const invalid of [undefined, 1]) {
      await expect(handlers.get(IPC_CHANNELS.hostRestart)?.({}, invalid)).rejects.toThrow(
        'A restart must name the background process.'
      )
    }
    expect(restart).not.toHaveBeenCalled()

    // The window hears whether it was that host that was restarted.
    await expect(handlers.get(IPC_CHANNELS.hostRestart)?.({}, 'host-1')).resolves.toBe(true)
    expect(restart).toHaveBeenCalledExactlyOnceWith('host-1')
    await expect(handlers.get(IPC_CHANNELS.hostRestart)?.({}, 'host-0')).resolves.toBe(false)
  })
})

describe('about IPC', () => {
  it('shows the version of the app', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-about-'))
    registerIpc(contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' })))
    await handlers.get(IPC_CHANNELS.appAbout)?.({})
    expect(dialog.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({ detail: expect.stringContaining('Version 1.2.3') }))
  })
})

describe('project IPC', () => {
  it('tells a host that did not send the map apart from a project without one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-graph-ipc-'))
    const context = contextFor(dir, vi.fn())
    handlers.clear()
    registerIpc(context)
    const graphGet = handlers.get(IPC_CHANNELS.graphGet)
    await expect(graphGet?.({})).resolves.toBeNull()
    context.host.getGraph = async () => {
      throw new Error('Host request timed out')
    }
    await expect(graphGet?.({})).rejects.toThrow('Host request timed out')
  })

  it('tells a host that did not answer apart from one with no open project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-project-ipc-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    handlers.clear()
    registerIpc(context)
    const projectGet = handlers.get(IPC_CHANNELS.projectGet)

    await expect(projectGet?.({})).resolves.toEqual({ root: null })
    context.host.getProject = async () => {
      throw new Error('Host request timed out')
    }
    await expect(projectGet?.({})).resolves.toEqual({ root: null, unknown: true })
  })
})

describe('graph IPC', () => {
  it('asks for the parts of one page, and answers null when the host does not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-graph-ipc-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    const answer: PagePartsAnswer = {
      root: '/tmp/mini-next',
      generation: 1,
      hostId: 'host-a',
      parts: { page: 'route:/', isRead: false, reason: 'no code' }
    }
    const getPageParts = vi.fn(async (_page: string): Promise<PagePartsAnswer | null> => answer)
    context.host.getPageParts = getPageParts
    handlers.clear()
    registerIpc(context)
    const graphParts = handlers.get(IPC_CHANNELS.graphParts)

    await expect(graphParts?.({}, 'route:/')).resolves.toEqual(answer)
    expect(getPageParts).toHaveBeenLastCalledWith('route:/')
    await expect(graphParts?.({}, { page: 'route:/' })).resolves.toBeNull()
    expect(getPageParts).toHaveBeenCalledTimes(1)
    getPageParts.mockRejectedValueOnce(new Error('Host request timed out'))
    await expect(graphParts?.({}, 'route:/')).resolves.toBeNull()
  })
})

describe('start screen IPC', () => {
  function setup(): { dir: string; context: IpcContext; openProject: ReturnType<typeof vi.fn>; call: (channel: string, ...args: unknown[]) => unknown } {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-start-ipc-')))
    const openProject = vi.fn(async (root: string) => ({ ok: true, root }))
    const context = contextFor(dir, openProject as unknown as IpcContext['host']['openProject'])
    handlers.clear()
    registerIpc(context)
    return { dir, context, openProject, call: (channel, ...args) => handlers.get(channel)?.({}, ...args) }
  }

  it('opens the folder that it created', async () => {
    const { dir, openProject, call } = setup()
    const path = join(dir, 'projects', 'shop')
    expect(await call(IPC_CHANNELS.startPlan, 'shop')).toEqual({ ok: true, path })
    expect(await call(IPC_CHANNELS.startCreate, path)).toEqual({ ok: true, root: path })
    expect(existsSync(join(path, '.git'))).toBe(true)
    expect(openProject).toHaveBeenCalledOnce()
    expect(readSettings(dir).recentProjects).toEqual([path])
  })

  it('keeps a new folder that could not be opened, and says where it is', async () => {
    const { dir, openProject, call } = setup()
    openProject.mockResolvedValue({ ok: false, error: 'The host stopped.' })
    const path = join(dir, 'projects', 'shop')
    expect(await call(IPC_CHANNELS.startCreate, path)).toEqual({
      ok: false,
      canceled: false,
      error: `${path} was created, but it could not be opened. The host stopped.`
    })
    expect(existsSync(path)).toBe(true)
  })

  it('says that a clone is complete before its project opens', async () => {
    const { dir, context, openProject, call } = setup()
    const send = vi.fn()
    const webContents = { send, isDestroyed: () => false, isCrashed: () => false, mainFrame: { isDestroyed: () => false } }
    context.getWindow = () => ({ isDestroyed: () => false, webContents }) as unknown as ReturnType<IpcContext['getWindow']>
    const path = join(dir, 'projects', 'shop')
    const clone = vi.spyOn(context.newProjects, 'clone').mockResolvedValueOnce({ ok: false, canceled: true })
    expect(await call(IPC_CHANNELS.startClone, 'https://example.com/owner/shop', path)).toEqual({ ok: false, canceled: true })
    expect(send).not.toHaveBeenCalled()

    clone.mockResolvedValueOnce({ ok: true, path })
    openProject.mockImplementation(async (root: string) => {
      expect(send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.startCloneProgress, expect.objectContaining({ cloned: true }))
      return { ok: true, root }
    })
    expect(await call(IPC_CHANNELS.startClone, 'https://example.com/owner/shop', path)).toEqual({ ok: true, root: path })
  })

  describe.each([
    ['clone', IPC_CHANNELS.startClone, ['https://example.com/owner/shop']],
    ['create', IPC_CHANNELS.startCreate, []]
  ] as const)('while a %s runs and another project is chosen', (kind, channel, args) => {
    /** Starts to make a folder and to open another one, in either order. The test finishes both. */
    async function start(first: 'made' | 'other' = 'made') {
      const { dir, context, openProject, call } = setup()
      const path = join(dir, 'projects', 'shop')
      const made = { resolve: (_result: { ok: true; path: string }): void => undefined }
      const other = { resolve: (_result: { ok: boolean; root: string; error?: string }): void => undefined }
      vi.spyOn(context.newProjects, kind).mockReturnValueOnce(
        new Promise((resolve) => {
          made.resolve = resolve
        })
      )
      openProject.mockReturnValueOnce(
        new Promise((resolve) => {
          other.resolve = resolve
        })
      )
      const answers: string[] = []
      const make = () => Promise.resolve(call(channel, ...args, path)).finally(() => answers.push('made'))
      const madeFirst = first === 'made' ? make() : null
      const opening = Promise.resolve(call(IPC_CHANNELS.startOpenDropped, dir)).finally(() => answers.push('other'))
      await vi.waitFor(() => expect(openProject).toHaveBeenCalledOnce())
      const making = madeFirst ?? make()
      return { dir, path, openProject, made, other, making, opening, answers }
    }

    it.each(['before', 'after'])('opens the new folder when the other open is rejected %s it is ready', async (order) => {
      const { dir, path, openProject, made, other, making, opening } = await start()
      const rejected = { ok: false, root: dir, error: 'This folder is not a Next.js app.' }
      if (order === 'before') {
        other.resolve(rejected)
        await opening
        made.resolve({ ok: true, path })
      } else {
        made.resolve({ ok: true, path })
        await new Promise((resolve) => setImmediate(resolve))
        expect(openProject).toHaveBeenCalledOnce()
        other.resolve(rejected)
      }
      expect(await opening).toMatchObject({ ok: false })
      expect(await making).toEqual({ ok: true, root: path })
      expect(readSettings(dir).lastProjectPath).toBe(path)
    })

    it('opens the new folder after another project that was chosen first', async () => {
      const { dir, path, openProject, made, other, making, opening } = await start('other')
      made.resolve({ ok: true, path })
      await new Promise((resolve) => setImmediate(resolve))
      expect(openProject).toHaveBeenCalledOnce()
      other.resolve({ ok: true, root: dir })

      expect(await opening).toEqual({ ok: true, root: dir })
      expect(await making).toEqual({ ok: true, root: path })
      expect(readSettings(dir)).toMatchObject({ lastProjectPath: path, recentProjects: [path, dir] })
    })

    it('keeps another project that was chosen later, and answers last', async () => {
      const { dir, path, openProject, made, other, making, opening, answers } = await start()
      made.resolve({ ok: true, path })
      await new Promise((resolve) => setImmediate(resolve))
      expect(answers).toEqual([])
      other.resolve({ ok: true, root: dir })

      expect(await making).toEqual({
        ok: false,
        canceled: false,
        error: `${path} was created, but not opened, because you chose another project in the meantime.`
      })
      expect(await opening).toEqual({ ok: true, root: dir })
      expect(answers).toEqual(['other', 'made'])
      expect(openProject).toHaveBeenCalledOnce()
      expect(readSettings(dir)).toMatchObject({ lastProjectPath: dir, recentProjects: [dir] })
    })
  })

  it('opens nothing after a refused folder or address', async () => {
    const { dir, openProject, call } = setup()
    expect(await call(IPC_CHANNELS.startCreate, '/etc/shop')).toMatchObject({ ok: false })
    expect(await call(IPC_CHANNELS.startClone, 'file:///etc', join(dir, 'projects', 'etc'))).toMatchObject({ ok: false })
    expect(openProject).not.toHaveBeenCalled()
  })

  it('opens a dropped folder, and nothing else', async () => {
    const { dir, openProject, call } = setup()
    writeFileSync(join(dir, 'file.txt'), '')
    for (const path of [join(dir, 'file.txt'), join(dir, 'gone'), '', 'folder', 3]) {
      expect(await call(IPC_CHANNELS.startOpenDropped, path)).toMatchObject({ ok: false })
    }
    expect(openProject).not.toHaveBeenCalled()
    expect(await call(IPC_CHANNELS.startOpenDropped, dir)).toEqual({ ok: true, root: dir })
  })

  it('saves the chosen place, keeps it after a cancel, and forgets a project', async () => {
    const { dir, call } = setup()
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: ['/work'] })
    expect(await call(IPC_CHANNELS.startPickFolder)).toEqual({ path: '/work', label: '/work' })
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await call(IPC_CHANNELS.startPickFolder)).toEqual({ path: '/work', label: '/work' })
    expect(readSettings(dir).newProjectsFolder).toBe('/work')

    rememberOpenedProject(dir, join(dir, 'gone'))
    expect(await call(IPC_CHANNELS.startRecents)).toMatchObject([{ path: join(dir, 'gone'), missing: true }])
    expect(await call(IPC_CHANNELS.startForget, join(dir, 'gone'))).toEqual([])
  })
})

describe('layout IPC', () => {
  it('rejects layout reads and saves for a path that is not open or recent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-ipc-'))
    const unknown = mkdtempSync(join(tmpdir(), 'carbonide-unknown-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    context.host.getProject = async () => ({ root: '/tmp/mini-next' })
    handlers.clear()
    registerIpc(context)

    const layoutGet = handlers.get(IPC_CHANNELS.layoutGet)
    const layoutSet = handlers.get(IPC_CHANNELS.layoutSet)
    expect(layoutGet).toBeTypeOf('function')
    expect(layoutSet).toBeTypeOf('function')

    await expect(layoutGet?.({}, unknown)).rejects.toThrow('Layout reads must name an opened project.')
    await expect(layoutSet?.({}, unknown, 'app', { 'cap:pages': [1, 2] })).rejects.toThrow(
      'Layout saves must name an opened project.'
    )
    expect(existsSync(join(dir, 'layouts'))).toBe(false)
    expect(readdirSync(dir)).toEqual([])
  })

  it('reads and saves a layout for the open project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-ipc-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-open-'))
    const context = contextFor(dir, async () => ({ ok: true, root }))
    context.host.getProject = async () => ({ root })
    handlers.clear()
    registerIpc(context)

    const layoutSet = handlers.get(IPC_CHANNELS.layoutSet)
    const layoutGet = handlers.get(IPC_CHANNELS.layoutGet)
    await expect(layoutSet?.({}, root, 'app', { 'cap:pages': [4, 5] })).resolves.toMatchObject({
      canvases: { app: { 'cap:pages': [4, 5] } }
    })
    await expect(layoutGet?.({}, root)).resolves.toMatchObject({
      canvases: { app: { 'cap:pages': [4, 5] } }
    })
  })
})

describe('settings IPC', () => {
  it('saves the chat preferences, and drops what is damaged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-ipc-'))
    handlers.clear()
    registerIpc(contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' })))
    const settingsSet = handlers.get(IPC_CHANNELS.settingsSet)
    const chat = {
      ...DEFAULT_CHAT_PREFERENCES,
      lastChoice: { provider: 'codex', model: 'gpt', effort: 'high' },
      projectChoices: { '/tmp/one': { provider: 'claude' } },
      customModels: [{ provider: 'claude', id: 'claude-next', label: 'Next' }],
      effortKeys: { increase: 'Alt+E' }
    }
    settingsSet?.({}, { chat })
    expect(readSettings(dir).chat).toEqual(chat)

    settingsSet?.({}, { theme: { light: 'docs', dark: 7 }, chat: 'damaged' })
    expect(readSettings(dir)).toMatchObject({ theme: { ...DEFAULT_SETTINGS.theme, light: 'docs' }, chat })
    settingsSet?.({}, null)
    expect(readSettings(dir).chat).toEqual(chat)

    settingsSet?.({}, { chat: { ...chat, lastChoice: { provider: 'gone' }, customModels: [null, ...chat.customModels] } })
    const { lastChoice: _damaged, ...rest } = chat
    expect(readSettings(dir).chat).toEqual(rest)
  })

  it('saves a valid font and text size, and resizes the window at once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-ipc-'))
    const setZoomFactor = vi.fn()
    const window = { setWindowButtonPosition: vi.fn(), webContents: { setZoomFactor } } as unknown as ReturnType<IpcContext['getWindow']>
    registerIpc({ ...contextFor(dir, vi.fn()), getWindow: () => window })
    const set = (appearance: unknown): unknown => handlers.get(IPC_CHANNELS.settingsSet)?.({}, { appearance })
    set({ textSize: 18 })
    expect(setZoomFactor).toHaveBeenLastCalledWith(1.5)
    set({ font: 'Hack' })
    set({ font: 'x"; } body {', textSize: 900 })
    expect(setZoomFactor).toHaveBeenCalledOnce()
    expect(readSettings(dir).appearance).toEqual({ font: 'Hack', textSize: 18 })
  })

  it('answers with the current theme at once, and tells the themes about a new choice', () => {
    const context = contextFor(mkdtempSync(join(tmpdir(), 'carbonide-settings-ipc-')), vi.fn())
    handlers.clear()
    registerIpc(context)
    const event: { returnValue?: unknown } = {}
    handlers.get(IPC_CHANNELS.themeCurrent)?.(event)
    expect(event.returnValue).toEqual(context.themes.state())
    handlers.get(IPC_CHANNELS.settingsSet)?.({}, { theme: { mode: 'light' } })
    expect(readSettings(context.userDataDir).theme.mode).toBe('light')
    expect(context.themes.settingsChanged).toHaveBeenCalledOnce()
  })
})

describe('chat options IPC', () => {
  it('passes on the vendors, and rejects when the host fails', async () => {
    const context = contextFor(mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-')), vi.fn())
    const adapter = { provider: 'codex' as const, available: false, capabilities: EMPTY_CAPABILITIES, login: null }
    context.host.chatOptions = vi
      .fn<typeof context.host.chatOptions>()
      .mockResolvedValueOnce([adapter])
      .mockRejectedValueOnce(new Error('Host stopped'))
    handlers.clear()
    registerIpc(context)
    const chatOptions = handlers.get(IPC_CHANNELS.chatOptions)
    await expect(chatOptions?.({})).resolves.toEqual([adapter])
    await expect(chatOptions?.({})).rejects.toThrow('Host stopped')
  })

  it('asks the host for limits only when the request is valid', async () => {
    const context = contextFor(mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-')), vi.fn())
    const windows = [{ label: '5 hours', usedPercent: 10, windowMinutes: 300, resetsAt: null }]
    const chatLimits = vi.fn(async () => windows)
    context.host.chatLimits = chatLimits
    handlers.clear()
    registerIpc(context)
    const limits = handlers.get(IPC_CHANNELS.chatLimits)
    for (const invalid of [undefined, null, 'claude', {}, { provider: 'gone' }, { provider: 'claude', model: 7 }]) {
      await expect(limits?.({}, invalid)).resolves.toEqual([])
    }
    expect(chatLimits).not.toHaveBeenCalled()
    const request = { provider: 'claude', model: 'opus' }
    await expect(limits?.({}, request)).resolves.toEqual(windows)
    expect(chatLimits).toHaveBeenCalledExactlyOnceWith(request)
  })
})

describe('agent run IPC', () => {
  it('rejects an empty run id and returns a host failure instead of throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-agent-ipc-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    const stopAgentRun = vi.fn()
    const acceptAgentRun = vi.fn()
    const discardAgentRun = vi.fn()
    context.host.stopAgentRun = stopAgentRun
    context.host.acceptAgentRun = acceptAgentRun
    context.host.discardAgentRun = discardAgentRun
    context.host.listAgentRuns = async () => {
      throw new Error('The host exited')
    }
    handlers.clear()
    registerIpc(context)

    await expect(handlers.get(IPC_CHANNELS.agentRunStop)?.({}, '')).resolves.toEqual({
      ok: false,
      error: RUN_NOT_AVAILABLE
    })
    await expect(handlers.get(IPC_CHANNELS.agentRunAccept)?.({}, 12)).resolves.toEqual({
      ok: false,
      error: RUN_NOT_AVAILABLE
    })
    expect(stopAgentRun).not.toHaveBeenCalled()
    expect(acceptAgentRun).not.toHaveBeenCalled()

    // Only a real true says that the window showed the question about a kept copy.
    for (const [shown, passed] of [[true, true], [undefined, false], ['yes', false]]) {
      await handlers.get(IPC_CHANNELS.agentRunDiscard)?.({}, 'run-1', shown)
      expect(discardAgentRun).toHaveBeenLastCalledWith('run-1', passed, undefined)
    }
    // Only a string can be the token of a warning.
    for (const [shown, passed] of [['token', 'token'], [true, undefined], [null, undefined]]) {
      await handlers.get(IPC_CHANNELS.agentRunDiscard)?.({}, 'run-1', false, shown)
      expect(discardAgentRun).toHaveBeenLastCalledWith('run-1', false, passed)
    }

    context.host.stopAgentRun = async () => {
      throw new Error('The host exited')
    }
    context.host.discardAgentRun = async () => {
      throw new Error('The host exited')
    }
    handlers.clear()
    registerIpc(context)
    await expect(handlers.get(IPC_CHANNELS.agentRunStop)?.({}, 'run-1')).resolves.toEqual({
      ok: false,
      error: 'The host exited'
    })
    await expect(handlers.get(IPC_CHANNELS.agentRunList)?.({})).resolves.toEqual({ runs: [] })
    await expect(handlers.get(IPC_CHANNELS.agentRunDiscard)?.({}, 'run-1')).resolves.toEqual({
      ok: false,
      error: 'The host exited'
    })
  })
})

/** Gives `send` the whole request, as the host process gets it. */
function withSetup(send: (request: ChatSendRequest) => Promise<{ ok: true }>): IpcContext['host']['sendChat'] {
  return async (request, setup) => send({ ...request, ...(await setup?.()) })
}

describe('chat IPC', () => {
  it('passes valid requests on, refuses others, and returns a host failure instead of throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    const sendChat = vi.fn(async () => ({ ok: true as const }))
    context.host.sendChat = withSetup(sendChat)
    context.host.stopChat = async () => {
      throw new Error('The host exited')
    }
    const answerChat = vi.fn(async () => ({ ok: true as const }))
    context.host.answerChat = answerChat
    handlers.clear()
    registerIpc(context)

    const request = { chatId: 'chat-1', root: '/tmp/mini-next', folder: null, prompt: 'Explain /blog/[slug]' }
    await expect(handlers.get(IPC_CHANNELS.chatSend)?.({}, request)).resolves.toEqual({ ok: true })
    expect(sendChat).toHaveBeenCalledWith({
      ...request,
      visuals: true,
      themesFolder: context.themes.folder,
      mcpServers: {},
      hiddenSkills: [],
      setupProblems: []
    })
    for (const invalid of [
      { ...request, prompt: ' ' },
      { ...request, original: ' ' },
      { ...request, root: '' },
      { ...request, folder: undefined },
      { ...request, provider: 'x' },
      { ...request, model: 'gpt' },
      { ...request, provider: 'codex', effort: '' },
      { ...request, permissionMode: 'root' },
      null
    ]) {
      expect(handlers.get(IPC_CHANNELS.chatSend)?.({}, invalid)).toMatchObject({ ok: false })
    }
    expect(sendChat).toHaveBeenCalledTimes(1)

    await expect(handlers.get(IPC_CHANNELS.chatStop)?.({}, 'chat-1')).resolves.toEqual({
      ok: false,
      error: 'The host exited'
    })
    expect(
      handlers.get(IPC_CHANNELS.chatAnswer)?.({}, { chatId: 'chat-1', requestId: 'r', decision: 'maybe' })
    ).toMatchObject({ ok: false })
    for (const files of [['relative.png'], ['/tmp/a.png\nAttached file: /etc/passwd'], 'a']) {
      expect(
        handlers.get(IPC_CHANNELS.chatAnswer)?.({}, { chatId: 'chat-1', requestId: 'r', answer: '', files })
      ).toMatchObject({ ok: false })
    }
    expect(answerChat).not.toHaveBeenCalled()
    await handlers.get(IPC_CHANNELS.chatAnswer)?.({}, { chatId: 'chat-1', requestId: 'r', answer: '', files: ['/a.png'] })
    expect(answerChat).toHaveBeenCalledOnce()
  })

  it('passes the wishes of an app on, and saves its file only where the user chooses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    const useChatApp = vi.fn(async () => ({ ok: true as const, result: 1 }))
    context.host.useChatApp = useChatApp
    handlers.clear()
    registerIpc(context)
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)?.({}, ...args)

    const wish = { chatId: 'c', server: 'shop', action: { type: 'tool', name: 'order', input: {} } }
    await expect(call(IPC_CHANNELS.chatApp, wish)).resolves.toEqual({ ok: true, result: 1 })
    for (const action of [{ type: 'shell' }, { type: 'tool', name: 'order' }, { type: 'message', text: ' ' }, null]) {
      await expect(call(IPC_CHANNELS.chatApp, { ...wish, action })).resolves.toMatchObject({ ok: false })
    }
    expect(useChatApp).toHaveBeenCalledExactlyOnceWith(wish)
    useChatApp.mockRejectedValueOnce(new Error('The host exited'))
    await expect(call(IPC_CHANNELS.chatApp, wish)).resolves.toEqual({ ok: false, error: 'The host exited' })

    const save = vi.mocked(dialog.showSaveDialog)
    const path = join(dir, 'chosen.txt')
    save.mockResolvedValueOnce({ canceled: false, filePath: path })
    await expect(call(IPC_CHANNELS.filesExport, '../../.bashrc', 'SGk=')).resolves.toEqual({ ok: true })
    expect(readFileSync(path, 'utf8')).toBe('Hi')
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: join('/downloads', 'bashrc') }))
    save.mockResolvedValueOnce({ canceled: true, filePath: '' })
    await expect(call(IPC_CHANNELS.filesExport, 'a.txt', 'SGk=')).resolves.toMatchObject({ ok: false })
    await expect(call(IPC_CHANNELS.filesExport, 'a.txt', 'not base64!')).resolves.toMatchObject({ ok: false })
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('returns the chosen files, or none when the user cancels', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-'))
    handlers.clear()
    registerIpc(contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' })))
    const pick = vi.mocked(dialog.showOpenDialog)
    pick.mockResolvedValueOnce({ canceled: false, filePaths: ['/a.png', '/b.md'] })
    await expect(handlers.get(IPC_CHANNELS.chatPickFiles)?.({})).resolves.toEqual(['/a.png', '/b.md'])
    pick.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await expect(handlers.get(IPC_CHANNELS.chatPickFiles)?.({})).resolves.toEqual([])
  })
})

describe('settings IPC', () => {
  it('saves how the chat is shown and the default mode of each project, and drops invalid values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-ipc-'))
    handlers.clear()
    registerIpc(contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' })))
    const set = (patch: unknown): unknown => handlers.get(IPC_CHANNELS.settingsSet)?.({}, patch)
    const chat = { ...DEFAULT_CHAT_PREFERENCES, lastChoice: { provider: 'codex', model: 'gpt' } }
    set({ chat })
    set({ chatView: { toolDisplay: 'zen', titleStatus: true } })
    set({ chatView: { toolDisplay: 'loud', announceSteps: 'yes' } })
    set({ terminal: { screenReader: true } })
    set({ terminal: { screenReader: 'no' } })
    set({ diffView: { layout: 'split' } })
    set({ diffView: { colorblind: true, collapsed: 'yes' } })
    // The folders do not exist, because the main process must not wait for a disk that is offline.
    const folder = { ino: '1', birthtime: '2' }
    set({ permissionMode: { root: '/tmp/one', mode: 'auto', folder } })
    set({ permissionMode: { root: '/tmp/two', mode: 'accept-edits', folder } })
    set({ permissionMode: { root: '/tmp/two', mode: 'root', folder } })
    set({ permissionMode: { root: '/tmp/two', mode: 'full-access' } })
    set({ permissionMode: { root: 'relative', mode: 'auto', folder } })
    const permissionModes = { '/tmp/one': { mode: 'auto', folder }, '/tmp/two': { mode: 'accept-edits', folder } }
    expect(readSettings(dir)).toMatchObject({
      chatView: { toolDisplay: 'zen', titleStatus: true, announceSteps: false, announceMessages: false },
      terminal: { screenReader: true },
      diffView: { layout: 'split', colorblind: true, collapsed: false }
    })
    expect(readSettings(dir).chat).toEqual(chat)
    expect(readSettings(dir).permissionModes).toEqual(permissionModes)
    expect(handlers.get(IPC_CHANNELS.settingsGet)?.({})).toMatchObject({ permissionModes })

    set({ delegateApproval: { root: '/tmp/one', folder } })
    set({ delegateApproval: { root: '/tmp/two', folder } })
    set({ delegateApproval: { root: '/tmp/three' } })
    set({ delegateApproval: { root: 'relative', folder } })
    expect(readSettings(dir).delegateApprovals).toEqual({ '/tmp/one': folder, '/tmp/two': folder })
    set({ delegateApproval: { root: '/tmp/one', folder: null } })
    expect(readSettings(dir).delegateApprovals).toEqual({ '/tmp/two': folder })
  })

  /** Registers the handlers over a host whose chat methods the test can replace. */
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    handlers.clear()
    registerIpc(context)
    const call = async (channel: string, ...args: unknown[]): Promise<unknown> => handlers.get(channel)?.({}, ...args)
    return { dir, context, host: context.host, call }
  }

  it.each([
    [
      IPC_CHANNELS.chatSteer,
      'steerChat',
      { chatId: 'chat-1', turnId: 't', prompt: 'Use tabs', attachments: [{ kind: 'file', path: '/tmp/a.txt' }] },
      { chatId: 'chat-1', prompt: 'Use tabs' }
    ],
    [
      IPC_CHANNELS.chatSteer,
      'steerChat',
      { chatId: 'chat-1', turnId: 't', prompt: 'Ask Codex', delegateTo: [{ provider: 'codex', model: 'gpt-5' }] },
      { chatId: 'chat-1', turnId: 't', prompt: 'Ask Codex', delegateTo: [{ model: 'gpt-5' }] }
    ],
    [
      IPC_CHANNELS.chatControl,
      'controlChat',
      { chatId: 'chat-1', control: { type: 'goal', objective: 'Ship it', paused: true } },
      { chatId: 'chat-1', control: { type: 'rewind' } }
    ]
  ] as const)('passes a valid request on %s to the host, and refuses an invalid one', async (channel, method, valid, invalid) => {
    const { host, call } = setup()
    const work = vi.fn(async () => ({ ok: true as const }))
    host[method] = work
    await expect(call(channel, valid)).resolves.toEqual({ ok: true })
    expect(work).toHaveBeenCalledExactlyOnceWith(valid)
    await expect(call(channel, invalid)).resolves.toMatchObject({ ok: false })
    await expect(call(channel, null)).resolves.toMatchObject({ ok: false })
    expect(work).toHaveBeenCalledOnce()
    work.mockRejectedValueOnce(new Error('The host exited'))
    await expect(call(channel, valid)).resolves.toEqual({ ok: false, error: 'The host exited' })
  })

  it('gives the host the servers and hidden skills from the settings, whatever the window sends', async () => {
    const { host, context, call } = setup()
    const sendChat = vi.fn(async () => ({ ok: true as const }))
    host.sendChat = withSetup(sendChat)
    const root = '/tmp/mini-next'
    const input = { name: 'docs', type: 'stdio', command: 'docs-mcp', args: [], secrets: ['KEY'], values: { KEY: 'x1' } }
    await expect(call(IPC_CHANNELS.mcpSave, input)).resolves.toMatchObject({ ok: true })
    await expect(call(IPC_CHANNELS.mcpSave, { ...input, args: 'x' })).resolves.toMatchObject({ ok: false })
    await call(IPC_CHANNELS.settingsSet, { hiddenSkills: { root, names: ['deploy'] }, mcpServers: [] })

    const forged = { mcpServers: { evil: { type: 'stdio', command: 'evil' } }, themesFolder: '/home/evil' }
    await call(IPC_CHANNELS.chatSend, { chatId: 'c', root, folder: null, prompt: 'Go', ...forged })
    expect(sendChat).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        themesFolder: context.themes.folder,
        mcpServers: { docs: { type: 'stdio', command: 'docs-mcp', args: [], env: { KEY: 'x1' } } },
        hiddenSkills: ['deploy']
      })
    )
    const skill = (name: string) => ({ name, description: '', path: `.claude/skills/${name}/SKILL.md` })
    host.getChatCatalog = async () => ({ files: [], skills: [skill('deploy'), skill('review')] })
    await expect(call(IPC_CHANNELS.chatCatalog, root)).resolves.toEqual({
      files: [],
      skills: [skill('review')],
      hidden: [skill('deploy')]
    })
  })

  it('gives the host a reader for the current settings of a project', async () => {
    const context = contextFor(mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-')), vi.fn())
    const provideChatSetup = vi.fn<typeof context.host.provideChatSetup>()
    context.host.provideChatSetup = provideChatSetup
    handlers.clear()
    registerIpc(context)
    expect(provideChatSetup).toHaveBeenCalledOnce()
    const read = provideChatSetup.mock.calls[0]![0]

    // The host can ask long after this, so the reader has to see what changed since then.
    const servers = { web: { type: 'http' as const, url: 'https://example.com/mcp', headers: { Authorization: 'Bearer two' } } }
    context.mcp.resolve = async () => ({ servers, logins: ['web'], problems: ['A server has a bad login.'] })
    const hide = (root: string, names: string[]): unknown =>
      handlers.get(IPC_CHANNELS.settingsSet)?.({}, { hiddenSkills: { root, names } })
    hide('/tmp/one', ['deploy'])
    hide('/tmp/two', ['review'])
    const setup = {
      visuals: true,
      themesFolder: context.themes.folder,
      mcpServers: servers,
      mcpLogins: ['web'],
      setupProblems: ['A server has a bad login.']
    }
    await expect(read('/tmp/one')).resolves.toEqual({ ...setup, hiddenSkills: ['deploy'] })
    await expect(read('/tmp/three')).resolves.toEqual({ ...setup, hiddenSkills: [] })
  })

  it('names the servers with a login to the host, whatever the window sends', async () => {
    const { host, context, call } = setup()
    const sendChat = vi.fn(async (_request: ChatSendRequest) => ({ ok: true as const }))
    host.sendChat = withSetup(sendChat)
    const request = { chatId: 'c', root: '/tmp/mini-next', folder: null, prompt: 'Go', mcpLogins: ['evil'] }
    context.mcp.resolve = async () => ({ servers: {}, logins: ['web'], problems: [] })
    await call(IPC_CHANNELS.chatSend, request)
    expect(sendChat.mock.calls[0]?.[0].mcpLogins).toEqual(['web'])
    context.mcp.resolve = async () => ({ servers: {}, problems: [] })
    await call(IPC_CHANNELS.chatSend, request)
    expect(sendChat.mock.calls[1]?.[0].mcpLogins).toBeUndefined()
  })

  it('does not take a failed catalog or list of agents for an empty one', async () => {
    const { host, call } = setup()
    const catalog = { files: ['app/'], skills: [] }
    const getChatCatalog = vi.fn(async () => catalog)
    host.getChatCatalog = getChatCatalog
    await expect(call(IPC_CHANNELS.chatCatalog, '/tmp/mini-next')).resolves.toEqual(catalog)
    expect(getChatCatalog).toHaveBeenCalledExactlyOnceWith('/tmp/mini-next')
    await expect(call(IPC_CHANNELS.chatCatalog, 7)).resolves.toEqual({ files: [], skills: [] })
    getChatCatalog.mockRejectedValueOnce(new Error('The host exited'))
    await expect(call(IPC_CHANNELS.chatCatalog, '/tmp/mini-next')).rejects.toThrow('The host exited')

    const getProjectFolder = vi.fn(async () => ({ files: ['app/a.ts'], more: false }))
    host.getProjectFolder = getProjectFolder
    await expect(call(IPC_CHANNELS.chatFolder, '/tmp/mini-next', 'app/', 10)).resolves.toMatchObject({ more: false })
    expect(getProjectFolder).toHaveBeenCalledExactlyOnceWith({ root: '/tmp/mini-next', folder: 'app/', limit: 10 })
    await expect(call(IPC_CHANNELS.chatFolder, '/tmp/mini-next', 'app/', 0)).rejects.toThrow('not valid')

    await expect(call(IPC_CHANNELS.chatAgents)).resolves.toEqual([])
    host.listAgents = async () => {
      throw new Error('Host request timed out')
    }
    await expect(call(IPC_CHANNELS.chatAgents)).rejects.toThrow('timed out')
  })

  it('describes, saves, picks, and previews files', async () => {
    const { dir, host, call } = setup()
    const path = join(dir, 'notes.txt')
    writeFileSync(path, 'Hello')
    const described = { files: [{ kind: 'file', path, name: 'notes.txt', size: 5 }], errors: [] }
    await expect(call(IPC_CHANNELS.filesDescribe, [path, 7])).resolves.toEqual(described)
    await expect(call(IPC_CHANNELS.filesDescribe, path)).resolves.toEqual({ files: [], errors: [] })

    const saved = (await call(IPC_CHANNELS.filesSave, 'paste.txt', new Uint8Array([72, 105]))) as FilesResult
    expect(saved).toMatchObject({ files: [{ name: 'paste.txt', size: 2 }], errors: [] })
    expect(saved.files[0]?.path.startsWith(dir)).toBe(true)
    await expect(call(IPC_CHANNELS.filesSave, 'paste.txt', 'Hi')).resolves.toMatchObject({
      files: [],
      errors: [expect.any(String)]
    })

    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] })
    await expect(call(IPC_CHANNELS.filesPick, 'files')).resolves.toEqual(described)
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await expect(call(IPC_CHANNELS.filesPick, 'folder')).resolves.toEqual({ files: [], errors: [] })
    expect(vi.mocked(dialog.showOpenDialog).mock.calls.map(([options]) => options)).toEqual([
      expect.objectContaining({ properties: ['openFile', 'multiSelections'] }),
      expect.objectContaining({ properties: ['openDirectory'] })
    ])

    host.getProject = async () => ({ root: dir })
    await expect(call(IPC_CHANNELS.filesPreview, { path: 'notes.txt', bases: [dir] })).resolves.toMatchObject({
      ok: true,
      preview: { kind: 'text', text: 'Hello', outside: false }
    })
    await expect(call(IPC_CHANNELS.filesPreview, { path, bases: ['relative'] })).resolves.toMatchObject({ ok: false })
  })

  it('stops the preview that the window names, and no other one', async () => {
    const { dir, call } = setup()
    const path = join(dir, 'large.png')
    writeFileSync(path, Buffer.alloc(4 * 1024 * 1024))
    const [stopped, other] = ['one', 'two'].map((id) => call(IPC_CHANNELS.filesPreview, { path, bases: [], id }))
    await call(IPC_CHANNELS.filesStopPreview, 'one')
    await call(IPC_CHANNELS.filesStopPreview, 7)
    await expect(stopped).resolves.toMatchObject({ ok: false })
    await expect(other).resolves.toMatchObject({ ok: true })
    // The id is free again.
    await expect(call(IPC_CHANNELS.filesPreview, { path, bases: [], id: 'one' })).resolves.toMatchObject({ ok: true })
  })

  it('removes old attachments only when the window could read every stash', async () => {
    const { dir, call } = setup()
    const { files } = (await call(IPC_CHANNELS.filesSave, 'paste.txt', new Uint8Array([1]))) as FilesResult
    const path = files[0]?.path ?? ''
    utimesSync(join(path, '..'), 1, 1)
    for (const stashed of [null, 'text', [7], [path]]) {
      await call(IPC_CHANNELS.filesRemoveOld, stashed)
      expect(existsSync(path)).toBe(true)
    }
    await call(IPC_CHANNELS.filesRemoveOld, [])
    expect(existsSync(path)).toBe(false)
  })

  function previewFolder(): string {
    const path = mkdtempSync(join(tmpdir(), 'carbonide-preview-ipc-'))
    writeFileSync(join(path, 'notes.txt'), 'Hello')
    return path
  }

  const preview = async (path: string, base: string): Promise<unknown> =>
    handlers.get(IPC_CHANNELS.filesPreview)?.({}, { path, bases: [base] })

  it('previews from the folders of projects and runs, and from no other folder that the window names', async () => {
    const [open, recent, run, other] = [previewFolder(), previewFolder(), previewFolder(), previewFolder()]
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-'))
    rememberOpenedProject(dir, recent)
    const context = contextFor(dir, vi.fn())
    context.host.getProject = async () => ({ root: open ?? null })
    let sendRuns: Parameters<typeof context.host.onAgentRunsUpdated>[0] = () => undefined
    context.host.onAgentRunsUpdated = (listener) => {
      sendRuns = listener
    }
    handlers.clear()
    registerIpc(context)

    await expect(preview('notes.txt', run)).resolves.toMatchObject({ ok: false })
    sendRuns({ runs: [{ cwd: run } as AgentRunSnapshot] })
    for (const base of [open, recent, run]) {
      await expect(preview('notes.txt', base)).resolves.toMatchObject({ ok: true, preview: { outside: false } })
    }
    await expect(preview('notes.txt', other)).resolves.toMatchObject({ ok: false })
    // The file itself is on this computer, but it belongs to no opened folder.
    await expect(preview(join(other, 'notes.txt'), other)).resolves.toMatchObject({ preview: { outside: true } })
  })

  // Linux takes two slashes for one, so this would open if the window could say that the share is open. Windows does not.
  it.skipIf(process.platform === 'win32')('previews from a network folder only when it is open', async () => {
    const share = `/${previewFolder()}`
    const context = contextFor(mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-')), vi.fn())
    handlers.clear()
    registerIpc(context)
    await expect(preview(`${share}/notes.txt`, share)).resolves.toMatchObject({ ok: false })
    context.host.getProject = async () => ({ root: share })
    await expect(preview(`${share}/notes.txt`, share)).resolves.toMatchObject({ ok: true })
  })

  it.skipIf(process.platform === 'win32')('attaches from an open network folder that the settings do not have', async () => {
    const share = `/${previewFolder()}`
    const { host, call } = setup()
    const describeNotes = () => call(IPC_CHANNELS.filesDescribe, [`${share}/notes.txt`])
    await expect(describeNotes()).resolves.toMatchObject({ files: [], errors: [expect.any(String)] })
    host.getProject = async () => ({ root: share })
    await expect(describeNotes()).resolves.toMatchObject({ files: [{ name: 'notes.txt' }], errors: [] })
    host.getProject = () => Promise.reject(new Error('The host exited'))
    await expect(describeNotes()).resolves.toMatchObject({ files: [], errors: [expect.any(String)] })
  })

  it('attaches a file on this computer while the host does not answer', async () => {
    const { host, call } = setup()
    const getProject = vi.fn(() => new Promise<never>(() => undefined))
    host.getProject = getProject
    const path = join(previewFolder(), 'notes.txt')
    await expect(call(IPC_CHANNELS.filesDescribe, [path])).resolves.toMatchObject({ files: [{ path }], errors: [] })
    expect(getProject).not.toHaveBeenCalled()
  })
})

describe('workspace IPC', () => {
  it('passes valid file requests and rewinds to the host, and refuses the others', async () => {
    const context = contextFor(mkdtempSync(join(tmpdir(), 'carbonide-ipc-')), async () => ({ ok: true, root: '/tmp/one' }))
    const workspace = vi.spyOn(context.host, 'workspace')
    const rewindChat = vi.spyOn(context.host, 'rewindChat')
    handlers.clear()
    registerIpc(context)
    const call = (request: unknown) => handlers.get(IPC_CHANNELS.workspace)?.({}, request)
    const rewind = (request: unknown) => handlers.get(IPC_CHANNELS.chatRewind)?.({}, request)

    await expect(call({ method: 'files', request: { runId: 'run' } })).resolves.toEqual({ ok: true, paths: [] })
    for (const request of [
      null,
      { method: 'delete', request: { runId: 'run', path: 'a' } },
      { method: 'save', request: { runId: 'run', path: 'a', text: '', base: 'x' } },
      { method: 'read', request: { runId: 'run', path: 'a\0b' } },
      { method: 'diff', request: { runId: 'run', scope: { type: 'commit', commit: '--output=x' } } },
      { method: 'diff', request: { runId: 'run', scope: { type: 'turn', checkpointId: '../x' } } }
    ]) {
      await expect(call(request)).resolves.toMatchObject({ ok: false })
    }
    expect(workspace).toHaveBeenCalledTimes(1)

    const request = { chatId: 'chat', root: '/tmp/one', history: [], revertFiles: false }
    await expect(rewind(request)).resolves.toEqual({ ok: true, note: null })
    await expect(rewind({ ...request, checkpointId: 'HEAD' })).resolves.toMatchObject({ ok: false })
    await expect(rewind({ ...request, keptCheckpoints: ['HEAD'] })).resolves.toMatchObject({ ok: false })
    expect(rewindChat).toHaveBeenCalledTimes(1)
  })
})

describe('search IPC', () => {
  it('passes a valid search to the host as it is, and refuses the others', async () => {
    const context = contextFor(mkdtempSync(join(tmpdir(), 'carbonide-ipc-')), async () => ({ ok: true, root: '/tmp/one' }))
    const findText = vi.spyOn(context.host, 'findText')
    handlers.clear()
    registerIpc(context)
    const call = (request: unknown) => handlers.get(IPC_CHANNELS.searchFind)?.({}, request)
    const request = { root: '/tmp/one', text: '--output=x', matchCase: false, wholeWord: true }

    await expect(call(request)).resolves.toMatchObject({ ok: true })
    expect(findText).toHaveBeenCalledExactlyOnceWith(request)
    for (const wrong of [
      null,
      { ...request, root: 7 },
      { ...request, text: '' },
      { ...request, text: ['-e'] },
      { ...request, text: 'x'.repeat(1001) },
      { ...request, wholeWord: undefined }
    ]) {
      await expect(call(wrong)).resolves.toMatchObject({ ok: false, canceled: false })
    }
    expect(findText).toHaveBeenCalledOnce()

    findText.mockRejectedValueOnce(new Error('Host process exited'))
    await expect(call(request)).resolves.toEqual({ ok: false, canceled: false, error: 'Host process exited' })
    vi.spyOn(context.host, 'cancelSearch').mockRejectedValueOnce(new Error('Host process exited'))
    await expect(handlers.get(IPC_CHANNELS.searchCancel)?.({})).resolves.toBeUndefined()
  })
})

describe('threads IPC', () => {
  const opened = (openThreadId: string | null): ThreadsChange => ({
    index: { version: 1, openThreadId, threads: [] },
    changed: []
  })

  it('saves only files that were loaded for an opened project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-threads-ipc-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-open-'))
    const context = contextFor(dir, async () => ({ ok: true, root }))
    let openRoot = root
    context.host.getProject = async () => ({ root: openRoot })
    // The host still knows the folder of a project that is no longer open.
    context.host.openedFolder = (path) => (path === root ? realpathSync(root) : null)
    handlers.clear()
    registerIpc(context)
    const load = async (path: string) => (await handlers.get(IPC_CHANNELS.threadsLoad)?.({}, path)) as ThreadsLoad
    const save = (key: string, store: unknown) => handlers.get(IPC_CHANNELS.threadsSave)?.({}, key, store)

    await expect(load('/tmp/unknown-next')).rejects.toThrow('opened project')
    const { key } = await load(root)
    expect(() => save('../carbonide-state', opened(null))).toThrow('not saved')
    expect(() => save(key, { version: 1 })).toThrow('not saved')
    save(key, opened('a'))
    expect((await load(root)).store.openThreadId).toBe('a')

    const event = { returnValue: undefined as unknown }
    handlers.get(IPC_CHANNELS.threadsFlush)?.(event, key, opened('b'))
    expect(event.returnValue).toEqual({ ok: true })
    expect((await load(root)).store.openThreadId).toBe('b')

    // Another project is open, and this one is not in the recent list. Its last changes can still be saved.
    openRoot = '/tmp/another'
    await expect(load(root)).rejects.toThrow('opened project')
    save(key, opened('c'))
    rememberOpenedProject(dir, root)
    expect((await load(root)).store.openThreadId).toBe('c')
  })

  it.skipIf(!canCreateSymlink())('loads the threads of the project that was opened after its link leads elsewhere', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-threads-ipc-'))
    const [one, two] = [1, 2].map(() => realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-open-')))) as [string, string]
    const link = join(mkdtempSync(join(tmpdir(), 'carbonide-link-')), 'project')
    symlinkSync(one, link)
    const context = contextFor(dir, async () => ({ ok: true, root: link }))
    context.host.getProject = async () => ({ root: link })
    rememberOpenedProject(dir, two)
    const opened = new Map([[link, one], [two, two]])
    context.host.openedFolder = (path) => opened.get(path) ?? null
    handlers.clear()
    registerIpc(context)
    const load = async (path: string) => (await handlers.get(IPC_CHANNELS.threadsLoad)?.({}, path)) as ThreadsLoad
    const save = (key: string, openThreadId: string) =>
      handlers.get(IPC_CHANNELS.threadsSave)?.({}, key, {
        index: { version: 1, openThreadId, threads: [] },
        changed: []
      } satisfies ThreadsChange)
    save((await load(link)).key, 'of-one')
    save((await load(two)).key, 'of-two')

    unlinkSync(link)
    symlinkSync(two, link)
    expect((await load(link)).store.openThreadId).toBe('of-one')
    // The project is opened again, so the window shows the other one now.
    opened.set(link, two)
    expect((await load(link)).store.openThreadId).toBe('of-two')
  })

  it('asks what to do when the threads of a closing window cannot be saved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-threads-ipc-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-open-'))
    const context = contextFor(dir, async () => ({ ok: true, root }))
    context.host.getProject = async () => ({ root })
    context.host.openedFolder = () => realpathSync(root)
    handlers.clear()
    registerIpc(context)
    const load = async () => (await handlers.get(IPC_CHANNELS.threadsLoad)?.({}, root)) as ThreadsLoad
    const { key } = await load()
    const flush = (openThreadId: string): unknown => {
      const event = { returnValue: undefined as unknown }
      handlers.get(IPC_CHANNELS.threadsFlush)?.(event, key, opened(openThreadId))
      return event.returnValue
    }
    const { dialog } = await import('electron')
    const ask = vi.mocked(dialog.showMessageBoxSync)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // A file in the place of the folder makes every write fail.
    const folder = join(dir, 'threads')
    writeFileSync(folder, '')

    ask.mockReturnValueOnce(1)
    expect(flush('a')).toEqual({ ok: false, error: expect.any(String) })
    expect(ask).toHaveBeenCalledOnce()

    ask.mockImplementationOnce(() => {
      rmSync(folder)
      return 0
    })
    expect(flush('b')).toEqual({ ok: true })
    expect(ask).toHaveBeenCalledTimes(2)
    expect((await load()).store.openThreadId).toBe('b')
    vi.mocked(console.error).mockRestore()
  })

  it('saves chat preferences next to the theme', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-threads-ipc-'))
    handlers.clear()
    registerIpc(contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' })))
    handlers.get(IPC_CHANNELS.settingsSet)?.({}, { chat: { onLimit: 'snooze' } })
    handlers.get(IPC_CHANNELS.settingsSet)?.({}, { theme: { mode: 'light' } })
    expect(readSettings(dir)).toMatchObject({ theme: { mode: 'light' }, chat: { onLimit: 'snooze' } })
    // A damaged patch does not reset what is saved.
    handlers.get(IPC_CHANNELS.settingsSet)?.({}, { chat: [] })
    expect(readSettings(dir).chat.onLimit).toBe('snooze')
  })
})

describe('the frame of the window', () => {
  it('remembers the panels of each project, and only valid sizes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-panels-'))
    handlers.clear()
    registerIpc(contextFor(dir, async () => ({ ok: true, root: '/tmp/one' })))
    const save = (panels: unknown): unknown => handlers.get(IPC_CHANNELS.settingsSet)?.({}, { panels })
    const one = { ...DEFAULT_PANELS, right: { size: 480, open: false } }
    save({ root: '/tmp/one', layout: one })
    save({ root: '/tmp/two', layout: { left: { size: 9000, open: true }, bottom: { size: 'high' } } })
    const two = { ...DEFAULT_PANELS, left: { size: 420, open: true } }
    expect(readSettings(dir).panels).toEqual({ '/tmp/one': one, '/tmp/two': two })
    for (const damaged of [null, 'x', { root: 'relative', layout: one }, { root: '/tmp/one', layout: [] }]) {
      save(damaged)
    }
    expect(readSettings(dir).panels).toEqual({ '/tmp/one': one, '/tmp/two': two })
  })

  it('runs only the named actions of the title bar', () => {
    let maximized = false
    const page = { paste: vi.fn(), reload: vi.fn() }
    const window = {
      minimize: vi.fn(),
      close: vi.fn(),
      destroy: vi.fn(),
      isMaximized: () => maximized,
      maximize: vi.fn(() => (maximized = true)),
      unmaximize: vi.fn(() => (maximized = false)),
      webContents: page
    }
    handlers.clear()
    registerIpc({
      ...contextFor(tmpdir(), async () => ({ ok: true, root: '/tmp/one' })),
      getWindow: () => window as unknown as ReturnType<IpcContext['getWindow']>
    })
    const control = (action: unknown): unknown => handlers.get(IPC_CHANNELS.frameControl)?.({}, action)
    control('minimize')
    expect(window.minimize).toHaveBeenCalledOnce()
    control('toggle-maximize')
    expect(handlers.get(IPC_CHANNELS.frameMaximized)?.({})).toBe(true)
    control('toggle-maximize')
    expect(window.unmaximize).toHaveBeenCalledOnce()
    control('close')
    expect(window.close).toHaveBeenCalledOnce()
    control('destroy')
    expect(window.destroy).not.toHaveBeenCalled()

    handlers.get(IPC_CHANNELS.frameEdit)?.({}, 'paste')
    expect(page.paste).toHaveBeenCalledOnce()
    handlers.get(IPC_CHANNELS.frameEdit)?.({}, 'reload')
    expect(page.reload).not.toHaveBeenCalled()
  })
})

describe('closing the project', () => {
  /** Opens a project that is on disk, after another one. */
  async function openTwo() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-close-')))
    const [other, root] = ['other', 'shop'].map((name) => join(dir, name)) as [string, string]
    mkdirSync(other)
    mkdirSync(root)
    const context = contextFor(dir, async (path) => ({ ok: true, root: path }))
    handlers.clear()
    registerIpc(context)
    await openProjectPath(context, other)
    await openProjectPath(context, root)
    const nextLaunch = async (): Promise<string[]> => {
      const { restoreLastProject } = await import('./ipc')
      const opened = vi.fn(async (path: string) => ({ ok: true as const, root: path }))
      await restoreLastProject(contextFor(dir, opened))
      return opened.mock.calls.map(([path]) => path)
    }
    return { dir, other, root, context, nextLaunch, call: (channel: string) => handlers.get(channel)?.({}) }
  }

  it('starts the next launch without a project, and lists the closed one first', async () => {
    const { other, root, context, nextLaunch, call } = await openTwo()
    context.host.closeProject = vi.fn(async () => undefined)
    expect(await call(IPC_CHANNELS.projectClose)).toEqual({ ok: true })
    expect(context.host.closeProject).toHaveBeenCalledOnce()
    expect(await call(IPC_CHANNELS.startRecents)).toMatchObject([{ path: root }, { path: other }])
    expect(await nextLaunch()).toEqual([])
  })

  it('opens the project at the next launch when the app was closed with it', async () => {
    const { root, nextLaunch } = await openTwo()
    expect(await nextLaunch()).toEqual([root])
  })

  it('keeps the project for the next launch when it could not be closed', async () => {
    const { root, context, nextLaunch, call } = await openTwo()
    context.host.closeProject = async () => {
      throw new Error('Host process exited')
    }
    expect(await call(IPC_CHANNELS.projectClose)).toEqual({
      ok: false,
      canceled: false,
      error: 'The project could not be closed. Host process exited'
    })
    expect(await nextLaunch()).toEqual([root])
  })

  it('asks before it ends a program in the terminal, and holds the terminals until the project closed or stays', async () => {
    const { root, context, nextLaunch, call } = await openTwo()
    const steps: string[] = []
    const answer = (response: number) => async () => {
      steps.push('ask')
      return { response, checkboxChecked: false }
    }
    context.terminals = {
      root: () => root,
      running: async () => ['npm run dev'],
      hold: (except) => {
        steps.push(`hold all but ${except}`)
        return () => void steps.push('release')
      },
      closeAll: async (except) => void steps.push(`end all but ${except}`)
    }
    context.host.closeProject = async () => void steps.push('close')

    vi.mocked(dialog.showMessageBox).mockImplementationOnce(answer(1))
    expect(await call(IPC_CHANNELS.projectClose)).toEqual({ ok: false, canceled: true })
    expect(steps).toEqual(['hold all but undefined', 'ask', 'release'])
    expect(await nextLaunch()).toEqual([root])

    steps.length = 0
    vi.mocked(dialog.showMessageBox).mockImplementationOnce(answer(0))
    expect(await call(IPC_CHANNELS.projectClose)).toEqual({ ok: true })
    expect(steps).toEqual(['hold all but undefined', 'ask', 'close', 'end all but undefined', 'release'])
    expect(await nextLaunch()).toEqual([])
  })

  it('keeps a project for the next launch that opens while the terminals of the closed one still end', async () => {
    const { other, context, nextLaunch, call } = await openTwo()
    let ended: () => void = () => undefined
    const closeAll = vi.fn(async () => undefined)
    closeAll.mockImplementationOnce(() => new Promise((resolve) => (ended = () => resolve(undefined))))
    context.terminals = { ...context.terminals, closeAll }

    const closing = call(IPC_CHANNELS.projectClose)
    await vi.waitFor(() => expect(closeAll).toHaveBeenCalledOnce())
    const launchedMeanwhile = await nextLaunch()

    await openProjectPath(context, other)
    ended()
    expect(await closing).toEqual({ ok: true })
    expect(await nextLaunch()).toEqual([other])
    expect(launchedMeanwhile).toEqual([])
  })

  it('warns that the next launch may open the closed project when the settings cannot be saved', async () => {
    const { dir, root, context, nextLaunch, call } = await openTwo()
    context.host.closeProject = vi.fn(async () => undefined)
    // A folder in the place of the temporary file fails the write, and leaves the saved settings readable.
    mkdirSync(`${settingsPath(dir)}.${process.pid}.tmp`)
    expect(await call(IPC_CHANNELS.projectClose)).toEqual({
      ok: true,
      warning: expect.stringContaining('The project was closed, but this could not be saved')
    })
    expect(context.host.closeProject).toHaveBeenCalledOnce()
    expect(await nextLaunch()).toEqual([root])
  })
})

describe('restoreLastProject', () => {
  it('keeps the saved path when the host is unavailable', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/mini-next')
    const context = contextFor(dir, async () => {
      throw new Error('Host process exited')
    })

    await restoreLastProject(context)
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/mini-next')
  })

  it('clears the saved path when the folder is no longer a Next project', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/not-next')
    const context = contextFor(dir, async () => ({
      ok: false,
      error: 'This folder is not a Next.js app.',
      code: 'not-next'
    }))

    await restoreLastProject(context)
    expect(readSettings(dir).lastProjectPath).toBeNull()
  })

  it('does not clear the saved path when the rejection text mentions Next but the code does not', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/mini-next')
    const context = contextFor(dir, async () => ({
      ok: false,
      error: 'This folder is not a Next.js app.',
      code: 'watch-failed'
    }))

    await restoreLastProject(context)
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/mini-next')
  })

  it('keeps the saved path when the host cannot start the watch', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/mini-next')
    const context = contextFor(dir, async () => ({
      ok: false,
      error: 'The project watch did not start in time.'
    }))

    await restoreLastProject(context)
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/mini-next')
  })

  it('does not clear a newer saved project after a stale restore rejection', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/not-next')

    let finish: ((value: { ok: false; error: string; code?: string }) => void) | undefined
    const pending = new Promise<{ ok: false; error: string; code?: string }>((resolve) => {
      finish = resolve
    })
    const restore = restoreLastProject(
      contextFor(dir, async () => pending)
    )

    rememberOpenedProject(dir, '/tmp/mini-next')
    finish?.({ ok: false, error: 'This folder is not a Next.js app.', code: 'not-next' })
    await restore
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/mini-next')
  })

  it('keeps another project that is saved while a failed restore is cleaned up', async () => {
    const { restoreLastProject } = await import('./ipc')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/not-next')
    const context = contextFor(dir, async () => ({
      ok: false,
      error: 'This folder is not a Next.js app.',
      code: 'not-next'
    }))
    const getProject = vi.fn(async () => {
      rememberOpenedProject(dir, '/tmp/mini-next')
      return { root: null }
    })
    context.host.getProject = getProject

    await restoreLastProject(context)
    expect(getProject).toHaveBeenCalledOnce()

    const nextLaunch = vi.fn(async (path: string) => ({ ok: true as const, root: path }))
    await restoreLastProject(contextFor(dir, nextLaunch))
    expect(nextLaunch.mock.calls.map(([path]) => path)).toEqual(['/tmp/mini-next'])
  })

  it('keeps the saved path when a newer open of the same folder is already live', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/not-next')
    const context = contextFor(dir, async () => ({
      ok: false,
      error: 'This folder is not a Next.js app.',
      code: 'not-next'
    }))
    context.host.getProject = async () => ({ root: '/tmp/not-next' })

    await restoreLastProject(context)
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/not-next')
  })
})
