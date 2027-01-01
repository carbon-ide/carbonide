import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../shared/ipc'
import { stubAgentsApi } from './agents.fixtures'
import { App } from './App'
import { fileOf, stubChatApi, stubFilesApi } from './chat.fixtures'
import { writeStash } from './draft'
import { Galleries, shouldShowGalleries } from './Galleries'
import { stubSearchApi } from './search/search.fixtures'
import { stubFrameApi } from './shell/frame.fixtures'
import { stubStartApi } from './start.fixtures'
import { stubTerminalApi } from './terminal/terminal.fixtures'
import { stubTestsApi } from './tests/tests.fixtures'
import { stubThemeApi } from './theme.fixtures'
import { fakeWorkspace, memoryStore } from './threads/rail.fixture'

function stubApi(): void {
  window.carbonide = {
    appName: 'Carbonide',
    platform: 'linux',
    frame: stubFrameApi(),
    host: {
      heartbeat: vi.fn().mockResolvedValue({ at: 1, count: 1 }),
      onHeartbeat: vi.fn().mockReturnValue(() => undefined),
      onNotice: vi.fn().mockReturnValue(() => undefined),
      restart: vi.fn()
    },
    project: {
      open: vi.fn(),
      openPath: vi.fn(),
      close: vi.fn(),
      get: vi.fn().mockResolvedValue({ root: null }),
      recents: vi.fn().mockResolvedValue([]),
      onChanged: vi.fn().mockReturnValue(() => undefined)
    },
    start: stubStartApi(),
    agents: stubAgentsApi().api,
    graph: {
      get: vi.fn().mockResolvedValue(null),
      parts: vi.fn().mockResolvedValue(null),
      onUpdated: vi.fn().mockReturnValue(() => undefined),
      onFailed: vi.fn().mockReturnValue(() => undefined),
      drawn: vi.fn()
    },
    briefs: {
      get: vi.fn().mockResolvedValue(null),
      confirm: vi.fn().mockResolvedValue({ ok: true }),
      onUpdated: vi.fn().mockReturnValue(() => undefined)
    },
    skills: {
      check: vi.fn().mockResolvedValue(null),
      add: vi.fn(),
      remove: vi.fn(),
      notNow: vi.fn()
    },
    mcp: { save: vi.fn(), enable: vi.fn(), remove: vi.fn(), signIn: vi.fn() },
    layout: {
      get: vi.fn().mockResolvedValue({ version: 4, canvases: {}, notices: [], writable: true }),
      set: vi.fn().mockResolvedValue({ version: 4, canvases: {}, notices: [], writable: true })
    },
    settings: {
      get: vi.fn().mockResolvedValue(DEFAULT_SETTINGS),
      set: vi.fn()
    },
    theme: stubThemeApi().api,
    agentRun: {
      start: vi.fn(),
      stop: vi.fn(),
      list: vi.fn().mockResolvedValue({ runs: [] }),
      accept: vi.fn(),
      discard: vi.fn(),
      onUpdated: vi.fn().mockReturnValue(() => undefined)
    },
    chat: stubChatApi().api,
    files: stubFilesApi(),
    workspace: fakeWorkspace(),
    threads: memoryStore(),
    terminal: stubTerminalApi().api,
    tests: stubTestsApi().api,
    search: stubSearchApi(),
    app: {
      about: vi.fn()
    }
  }
}

afterEach(() => {
  delete (window as { carbonide?: unknown }).carbonide
  localStorage.clear()
})

describe('App', () => {
  it('shows the Carbonide product window by default', async () => {
    stubApi()
    render(<App />)

    expect(screen.getByText('Carbonide')).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'What do you want to build?' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'A4.F1 — Forms & inputs' })).not.toBeInTheDocument()
  })

  it('keeps a single main landmark off the product window', () => {
    stubApi()
    render(<App />)

    expect(screen.queryByRole('heading', { name: 'A4.F2 — Feedback & status' })).not.toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: 'Chat', hidden: true })).toBeInTheDocument()
    expect(screen.queryByRole('complementary', { name: 'Inspector' })).not.toBeInTheDocument()
  })

  it('names what every stash holds when old files are removed, or says that one cannot be read', () => {
    stubApi()
    const { removeOld } = window.carbonide.files
    writeStash('/tmp/one', [{ id: 'a', draft: { text: '', files: [fileOf('/saved/a.png')], chips: [] } }])
    writeStash('/tmp/two', [])
    localStorage.setItem('other', 'no JSON')
    render(<App />)
    expect(removeOld).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([expect.stringContaining('/saved/a.png'), '[]']))

    localStorage.setItem('carbonide.chat.stash:/tmp/two', '[{')
    render(<App />)
    expect(removeOld).toHaveBeenLastCalledWith(null)
  })
})

describe('shouldShowGalleries', () => {
  it('opens galleries only in development with the gallery flag', () => {
    expect(shouldShowGalleries('?gallery=1', true)).toBe(true)
    expect(shouldShowGalleries('?gallery=1', false)).toBe(false)
    expect(shouldShowGalleries('', true)).toBe(false)
  })
})

describe('Galleries', () => {
  it('still renders the Stage 0 gallery stack when requested', () => {
    render(<Galleries />)

    expect(screen.getByRole('heading', { name: 'A4.F1 — Forms & inputs' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'A4.F6 — Graph / IDE' })).toBeInTheDocument()
  })
})
