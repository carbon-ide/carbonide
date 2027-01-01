import { describe, expect, it } from 'vitest'
import { ignoredFilesWarning, isAgentRunSnapshot } from './agent-runs'
import { isGraphSnapshot } from './graph'
import {
  DEFAULT_SETTINGS,
  isAbsoluteProjectPath,
  isAdapterHostRequest,
  isHeartbeatPayload,
  isProjectChangedEvent,
  parseSettings,
  rememberRecentProject
} from './ipc'
import { DEFAULT_PANELS } from './panels'

describe('isHeartbeatPayload', () => {
  it('accepts a finite timestamp and a non-negative count', () => {
    expect(isHeartbeatPayload({ at: 1, count: 0 })).toBe(true)
    expect(isHeartbeatPayload({ at: Date.now(), count: 4 })).toBe(true)
    expect(isHeartbeatPayload({ at: 1, count: 0, graph: null })).toBe(true)
    expect(isHeartbeatPayload({ at: 1, count: 0, graph: { root: '/tmp/app', generation: 2, hostId: 'a' } })).toBe(true)
  })

  it('rejects incomplete or invalid heartbeats', () => {
    expect(isHeartbeatPayload(null)).toBe(false)
    expect(isHeartbeatPayload({ at: 1 })).toBe(false)
    expect(isHeartbeatPayload({ at: Number.NaN, count: 1 })).toBe(false)
    expect(isHeartbeatPayload({ at: 1, count: -1 })).toBe(false)
    expect(isHeartbeatPayload({ at: 1, count: 1.5 })).toBe(false)
    expect(isHeartbeatPayload({ at: 1, count: 1, graph: { root: '/tmp/app' } })).toBe(false)
  })
})

describe('isProjectChangedEvent', () => {
  it('accepts a root and a list of changed paths', () => {
    expect(isProjectChangedEvent({ root: '/tmp/app', paths: ['app/page.tsx'] })).toBe(true)
    expect(isProjectChangedEvent({ root: '/tmp/app', paths: [] })).toBe(true)
  })

  it('rejects a missing root or non-string paths', () => {
    expect(isProjectChangedEvent({ root: '', paths: [] })).toBe(false)
    expect(isProjectChangedEvent({ root: '/tmp/app', paths: [1] })).toBe(false)
    expect(isProjectChangedEvent({ paths: [] })).toBe(false)
  })
})

describe('isAdapterHostRequest', () => {
  it('accepts protocol-agnostic adapter session requests', () => {
    expect(isAdapterHostRequest({ id: '1', type: 'adapter.list' })).toBe(true)
    expect(
      isAdapterHostRequest({
        id: '2',
        type: 'adapter.start',
        provider: 'fake',
        cwd: '/tmp/worktree',
        prompt: 'Go',
        permissionMode: 'supervised'
      })
    ).toBe(true)
    expect(
      isAdapterHostRequest({
        id: '3',
        type: 'adapter.permission',
        sessionId: 's1',
        requestId: 'p1',
        decision: 'allow'
      })
    ).toBe(true)
  })

  it('checks turn options, MCP servers, steer, and control requests', () => {
    const start = {
      id: '1',
      type: 'adapter.start',
      provider: 'codex',
      cwd: '/tmp/run',
      prompt: 'Go',
      permissionMode: 'supervised'
    }
    expect(
      isAdapterHostRequest({
        ...start,
        effort: 'high',
        plan: true,
        goal: 'Ship it',
        attachments: [{ kind: 'image', path: '/tmp/a.png' }],
        mcpServers: {
          docs: { type: 'stdio', command: 'docs-mcp', args: ['--stdio'], env: { TOKEN: 'x' } },
          web: { type: 'http', url: 'https://example.com/mcp' }
        }
      })
    ).toBe(true)
    const accepts = (path: string): boolean =>
      isAdapterHostRequest({ ...start, attachments: [{ kind: 'image', path }] })
    expect(accepts('a.png')).toBe(false)
    expect(accepts('C:\\shots\\a.png')).toBe(true)
    expect(accepts('\\\\server\\share\\a.png')).toBe(true)
    expect(accepts('\\shots\\a.png')).toBe(false)
    expect(accepts('\\\\server')).toBe(false)
    expect(isAdapterHostRequest({ ...start, mcpServers: { '': { type: 'stdio', command: 'x' } } })).toBe(false)
    expect(isAdapterHostRequest({ ...start, mcpServers: { a: { type: 'http', url: 'file:///x' } } })).toBe(false)
    const steer = { id: '1', type: 'adapter.steer', sessionId: 's', text: 'Also' }
    expect(isAdapterHostRequest(steer)).toBe(true)
    expect(isAdapterHostRequest({ ...steer, attachments: [{ kind: 'file', path: '/tmp/a.md' }] })).toBe(true)
    expect(isAdapterHostRequest({ ...steer, attachments: [{ kind: 'file', path: 'a.md' }] })).toBe(false)
    const control = { id: '1', type: 'adapter.control', sessionId: 's' }
    expect(isAdapterHostRequest({ ...control, control: { type: 'compact' } })).toBe(true)
    expect(isAdapterHostRequest({ ...control, control: { type: 'goal', objective: null } })).toBe(true)
    expect(isAdapterHostRequest({ ...control, control: { type: 'rewind', turns: 0 } })).toBe(false)
  })

  it('lets the host answer a request whose MCP headers need https', () => {
    const accepts = (headers: unknown): boolean =>
      isAdapterHostRequest({
        id: '1',
        type: 'adapter.start',
        provider: 'codex',
        cwd: '/tmp/run',
        prompt: 'Go',
        permissionMode: 'supervised',
        mcpServers: { web: { type: 'http', url: 'http://example.com/mcp', headers } }
      })
    expect(accepts({ Authorization: 'Bearer x' })).toBe(true)
    expect(accepts({ Authorization: 1 })).toBe(false)
  })

  it('checks steer, attachment, and session MCP server payloads', () => {
    const start = {
      id: '1',
      type: 'adapter.start',
      provider: 'cursor',
      cwd: '/tmp/worktree',
      prompt: 'Go',
      permissionMode: 'supervised'
    }
    expect(isAdapterHostRequest({ id: '2', type: 'adapter.steer', sessionId: 's1', text: 'Also test it' })).toBe(true)
    expect(isAdapterHostRequest({ id: '2', type: 'adapter.steer', sessionId: 's1' })).toBe(false)
    expect(
      isAdapterHostRequest({
        ...start,
        attachments: [{ name: 'shot.png', mimeType: 'image/png', data: 'aGk=' }],
        mcpServers: {
          docs: { type: 'http', url: 'https://example.com/mcp' },
          files: { type: 'stdio', command: 'files-mcp', args: ['--read-only'], env: { ROOT: '/tmp' } }
        }
      })
    ).toBe(true)
    expect(isAdapterHostRequest({ ...start, attachments: [{ name: 'shot.png' }] })).toBe(false)
    expect(isAdapterHostRequest({ ...start, mcpServers: { docs: { type: 'http', url: 'file:///etc' } } })).toBe(false)
    expect(isAdapterHostRequest({ ...start, mcpServers: { files: { type: 'stdio' } } })).toBe(false)
  })

  it('rejects adapter requests that name a vendor protocol or omit the worktree', () => {
    expect(isAdapterHostRequest({ id: '1', type: 'adapter.start', provider: 'fake' })).toBe(false)
    expect(
      isAdapterHostRequest({
        id: '2',
        type: 'adapter.start',
        provider: 'acp',
        cwd: '/tmp/worktree',
        prompt: 'Go',
        permissionMode: 'supervised'
      })
    ).toBe(false)
  })
})

describe('isAbsoluteProjectPath', () => {
  it('accepts a non-empty absolute path', () => {
    expect(isAbsoluteProjectPath('/tmp/mini-next')).toBe(true)
  })

  it('rejects empty, relative, and non-string values', () => {
    expect(isAbsoluteProjectPath('')).toBe(false)
    expect(isAbsoluteProjectPath('mini-next')).toBe(false)
    expect(isAbsoluteProjectPath(12)).toBe(false)
    expect(isAbsoluteProjectPath('   ')).toBe(false)
  })
})

describe('theme and settings', () => {
  it('falls back to defaults for malformed persisted settings', () => {
    const theme = { mode: 'system', light: 'monochrome-light', dark: 'monochrome-dark' }
    for (const older of ['graphite', 'docs', 'neon', undefined]) {
      expect(parseSettings({ theme: older }).theme).toEqual(theme)
    }
    expect(parseSettings(null).theme).toEqual(theme)
    expect(parseSettings({ lastProjectPath: 3 }).lastProjectPath).toBeNull()
  })

  it('keeps the valid chat settings and replaces the others', () => {
    expect(parseSettings({ composer: { liveMarkdown: false, followUp: 'steer', sendKey: 'space' } }).composer).toEqual({
      liveMarkdown: false,
      followUp: 'steer',
      sendKey: 'enter'
    })
  })

  it('keeps a valid last path, recents, and window bounds', () => {
    const parsed = parseSettings({
      theme: { mode: 'dark', light: 'docs', dark: 7 },
      appearance: { font: 'Fira Code', textSize: 99 },
      lastProjectPath: '/tmp/mini-next',
      recentProjects: ['/tmp/mini-next', 2, ''],
      projectsOpenedAt: { '/tmp/mini-next': 5, '/tmp/other': 'today' },
      newProjectsFolder: 7,
      windowBounds: { x: 10, y: 20, width: 1280, height: 800 },
      chat: { lastChoice: { provider: 'claude', model: 'opus' } },
      chatView: { toolDisplay: 'hide-all', titleStatus: 'yes' },
      terminal: { screenReader: 'yes' },
      diffView: { layout: 'sideways', colorblind: true },
      permissionModes: {
        '/tmp/mini-next': { mode: 'auto', folder: { ino: '1', birthtime: null } },
        '/tmp/other': { mode: 'root', folder: { ino: '1', birthtime: null } },
        '/tmp/no-folder': { mode: 'full-access' }
      },
      delegateApprovals: { '/tmp/mini-next': { ino: '1', birthtime: null }, '/tmp/no-folder': true },
      panels: { '/tmp/mini-next': { left: { size: 300, open: false } }, '/tmp/other': 'wide' }
    })

    expect(parsed).toEqual({
      theme: { mode: 'dark', light: 'docs', dark: 'monochrome-dark' },
      appearance: { font: 'Fira Code', textSize: 12 },
      composer: { liveMarkdown: true, followUp: 'queue', sendKey: 'enter' },
      lastProjectPath: '/tmp/mini-next',
      recentProjects: ['/tmp/mini-next'],
      projectsOpenedAt: { '/tmp/mini-next': 5 },
      newProjectsFolder: null,
      windowBounds: { x: 10, y: 20, width: 1280, height: 800 },
      chat: { ...DEFAULT_SETTINGS.chat, lastChoice: { provider: 'claude', model: 'opus' } },
      chatView: { toolDisplay: 'hide-all', announceMessages: false, announceSteps: false, titleStatus: false },
      terminal: { screenReader: false },
      diffView: { layout: 'unified', hideWhitespace: false, colorblind: true, collapsed: false },
      permissionModes: { '/tmp/mini-next': { mode: 'auto', folder: { ino: '1', birthtime: null } } },
      delegateApprovals: { '/tmp/mini-next': { ino: '1', birthtime: null } },
      panels: { '/tmp/mini-next': { ...DEFAULT_PANELS, left: { size: 300, open: false } } },
      mcpServers: [],
      hiddenSkills: {}
    })
  })
})

describe('rememberRecentProject', () => {
  it('moves a path to the front and caps the list', () => {
    const recents = ['/a', '/b', '/c']
    expect(rememberRecentProject(recents, '/b')).toEqual(['/b', '/a', '/c'])
    expect(rememberRecentProject(['/1', '/2', '/3', '/4', '/5', '/6', '/7', '/8'], '/9')).toHaveLength(
      8
    )
    expect(rememberRecentProject(['/1', '/2', '/3', '/4', '/5', '/6', '/7', '/8'], '/9')[0]).toBe(
      '/9'
    )
  })
})

describe('isGraphSnapshot', () => {
  it('accepts a rooted graph payload', () => {
    expect(
      isGraphSnapshot({
        root: '/tmp/mini-next',
        generation: 1,
        hostId: 'host-a',
        graph: { nodes: [], edges: [], groups: [] },
        unreadable: []
      })
    ).toBe(true)
  })

  it('rejects a missing root or a negative generation', () => {
    expect(
      isGraphSnapshot({
        root: '',
        generation: 1,
        hostId: 'host-a',
        graph: { nodes: [], edges: [], groups: [] },
        unreadable: []
      })
    ).toBe(false)
    expect(
      isGraphSnapshot({
        root: '/tmp/mini-next',
        generation: -1,
        hostId: 'host-a',
        graph: { nodes: [], edges: [], groups: [] },
        unreadable: []
      })
    ).toBe(false)
  })

  it('rejects a snapshot without unreadable paths', () => {
    expect(
      isGraphSnapshot({
        root: '/tmp/mini-next',
        generation: 1,
        hostId: 'host-a',
        graph: { nodes: [], edges: [], groups: [] }
      })
    ).toBe(false)
  })

  it('accepts an isolated agent run snapshot', () => {
    expect(
      isAgentRunSnapshot({
        id: 'run-1',
        projectRoot: '/tmp/app',
        cwd: '/tmp/run',
        isolation: 'worktree',
        warning: null,
        status: 'review',
        changed: ['app/page.tsx'],
        changes: [{ path: 'app/page.tsx', kind: 'edited' }],
        canonicalRoot: '/tmp/app',
        settled: null,
        copyLeft: false,
        backups: [],
        projectMissing: false
      })
    ).toBe(true)
    expect(isAgentRunSnapshot({ id: 'run-1' })).toBe(false)
  })

  it('shortens a long ignored-file warning', () => {
    expect(ignoredFilesWarning(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe(
      'These ignored files will not be copied: a, b, c, d, e and 2 more.'
    )
  })

  it('rejects a snapshot without a host lifetime id', () => {
    expect(
      isGraphSnapshot({
        root: '/tmp/mini-next',
        generation: 1,
        graph: { nodes: [], edges: [], groups: [] },
        unreadable: []
      })
    ).toBe(false)
  })
})
