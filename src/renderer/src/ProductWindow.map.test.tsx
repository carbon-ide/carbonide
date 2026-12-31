import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AgentRunList, type AgentRunSnapshot, type CarbonideApi } from '../../shared/ipc'
import { stubChatApi, stubFilesApi } from './chat.fixtures'
import { smallGraph } from './map/map.fixtures'
import { ProductWindow } from './ProductWindow'
import { stubSearchApi } from './search/search.fixtures'
import { stubFrameApi } from './shell/frame.fixtures'
import { stubStartApi } from './start.fixtures'
import { stubTestsApi } from './tests/tests.fixtures'
import { stubThemeApi } from './theme.fixtures'
import { fakeWorkspace, memoryStore } from './threads/rail.fixture'

/** The whole window with the real map, so the map, the tabs and the chat are tested together. */

const ROOT = '/work/mini-next'
const GREET = 'lib/greet.ts'
const RUN: AgentRunSnapshot = {
  id: '11111111-aaaa',
  projectRoot: ROOT,
  canonicalRoot: ROOT,
  cwd: '/copies/1',
  isolation: 'worktree',
  warning: null,
  status: 'review',
  changed: [GREET],
  changes: [{ path: GREET, kind: 'edited', lines: { added: 1, removed: 1 } }],
  settled: null,
  copyLeft: false,
  backups: [],
  projectMissing: false
}
const TEXT = 'export function greet(name: string) {\n  return name\n}\n'
const none = (): (() => void) => () => undefined

let emitRuns: (list: AgentRunList) => void = () => undefined

beforeEach(() => {
  localStorage.clear()
  Object.assign(SVGElement.prototype, { getBBox: () => ({ x: 0, y: 0, width: 10, height: 10 }) })
})

function stub(runs: AgentRunSnapshot[]): CarbonideApi {
  const layout = { version: 4, canvases: {}, notices: [], writable: true }
  const workspace = fakeWorkspace()
  workspace.read.mockImplementation(async ({ path }) => ({ ok: true, file: { path, kind: 'text', text: TEXT, note: null } }))
  const api = {
    appName: 'Carbonide',
    platform: 'linux',
    frame: stubFrameApi(),
    host: { heartbeat: async () => ({ at: 1, count: 1 }), onHeartbeat: none, onNotice: none, restart: vi.fn() },
    project: {
      open: vi.fn(),
      openPath: vi.fn(),
      get: async () => ({ root: ROOT, folder: { ino: '1', birthtime: '1' } }),
      recents: async () => [],
      onChanged: none
    },
    start: stubStartApi(),
    graph: {
      get: async () => ({ root: ROOT, generation: 1, hostId: 'host-a', graph: smallGraph(), unreadable: [] }),
      parts: async () => null,
      onUpdated: none,
      onFailed: none
    },
    briefs: { get: async () => null, onUpdated: none },
    skills: { check: async () => null, add: vi.fn(), remove: vi.fn(), notNow: vi.fn() },
    mcp: { save: vi.fn(), enable: vi.fn(), remove: vi.fn(), signIn: vi.fn() },
    layout: { get: async () => layout, set: async () => layout },
    settings: { get: async () => DEFAULT_SETTINGS, set: async () => DEFAULT_SETTINGS },
    theme: stubThemeApi().api,
    agentRun: {
      start: vi.fn(),
      stop: vi.fn(),
      list: async () => ({ runs }),
      accept: vi.fn(async () => ({ ok: true, run: null })),
      discard: vi.fn(async () => ({ ok: true, run: null })),
      onUpdated: (listener: typeof emitRuns) => {
        emitRuns = listener
        return () => undefined
      }
    },
    chat: stubChatApi().api,
    workspace,
    threads: memoryStore(),
    files: stubFilesApi(),
    tests: stubTestsApi().api,
    search: stubSearchApi(),
    app: { about: vi.fn() }
  }
  window.carbonide = api as unknown as CarbonideApi
  return window.carbonide
}

async function openWindow(runs: AgentRunSnapshot[] = []) {
  const api = stub(runs)
  render(<ProductWindow />)
  await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled())
  await waitFor(() => expect(card(GREET)).toBeInTheDocument())
  const user = userEvent.setup()
  if (runs.length > 0) {
    // They have no thread, so their review is in the sidebar.
    await user.click(screen.getByRole('tab', { name: 'Threads' }))
  }
  return { api, user }
}

const card = (path: string): HTMLElement => document.querySelector<HTMLElement>(`[data-card="${path}"]`)!
const onMap = () => within(card(GREET).closest('article')!)
const inReview = () => within(screen.getByRole('region', { name: 'Agent run review' }))
const tabs = (): string[] =>
  within(screen.getByRole('tablist', { name: 'Open tabs' }))
    .getAllByRole('tab')
    .map((tab) => tab.textContent!)
const selected = (): string | null =>
  within(screen.getByRole('tablist', { name: 'Open tabs' })).getByRole('tab', { selected: true }).textContent
/** Not with a mouse button, because the drags of the map need a window that these events do not have. */
const openCard = (path: string): Promise<void> => act(async () => void fireEvent.click(card(path)))

it.each(['Accept', 'Discard'] as const)('runs the same %s from the map and from the review', async (name) => {
  for (const place of [onMap, inReview]) {
    const { api, user } = await openWindow([RUN])
    const call = name === 'Accept' ? api.agentRun.accept : api.agentRun.discard
    let finish: (result: { ok: false; error: string }) => void = () => undefined
    vi.mocked(call).mockReturnValue(new Promise((resolve) => (finish = resolve)))
    await user.click(place().getByRole('button', { name }))
    expect(vi.mocked(call).mock.calls.map(([id]) => id)).toEqual([RUN.id])
    // Both wait, and both say what went wrong.
    for (const shown of [onMap(), inReview()]) {
      expect(shown.getByRole('button', { name: 'Accept' })).toBeDisabled()
      expect(shown.getByRole('button', { name: 'Discard' })).toBeDisabled()
    }
    await act(async () => finish({ ok: false, error: 'The project changed.' }))
    for (const shown of [onMap(), inReview()]) {
      expect(shown.getByText(/The project changed\./)).toBeInTheDocument()
      expect(shown.getByRole('button', { name })).toBeEnabled()
    }
    cleanup()
  }
})

it('lists what waits in the sidebar, and opens a file on the map with the changes of the chosen run', async () => {
  const other: AgentRunSnapshot = { ...RUN, id: '22222222-bbbb', cwd: '/copies/2' }
  const { api, user } = await openWindow([RUN, other])
  await openCard(GREET)
  expect(selected()).toBe('greet.ts, changed')
  const icon = screen.getByRole('tab', { name: 'Changes, 1 file to review' })
  expect(icon.querySelector('.changed-dot')).toBeInTheDocument()

  await user.keyboard('{Control>}k{/Control}Go to changes{Enter}')
  expect(icon).toHaveAttribute('aria-selected', 'true')
  const list = within(screen.getByRole('region', { name: 'Changes to review' }))
  expect(list.getAllByRole('treeitem')[0]).toHaveFocus()
  await user.click(within(list.getByRole('region', { name: 'Run 22222222' })).getByRole('treeitem'))
  expect(selected()).toBe('map')
  expect(onMap().getByRole('region', { name: `Changes to ${GREET}` })).toHaveTextContent('Run 22222222, 2 of 2')
  await waitFor(() => expect(card(GREET)).toHaveFocus())

  // A card that the user closed opens again.
  await user.click(onMap().getByRole('button', { name: `Hide the changes to ${GREET}` }))
  await user.click(within(list.getByRole('region', { name: 'Run 11111111' })).getByRole('treeitem'))
  expect(onMap().getByRole('region', { name: `Changes to ${GREET}` })).toHaveTextContent('Run 11111111, 1 of 2')

  await user.click(list.getByRole('button', { name: 'Accept the file of Run 22222222' }))
  expect(vi.mocked(api.agentRun.accept).mock.calls.map(([id]) => id)).toEqual([other.id])
  await act(async () => emitRuns({ runs: [] }))
  expect(screen.getByRole('tab', { name: 'Changes' }).querySelector('.changed-dot')).not.toBeInTheDocument()
  expect(list.getByText('No changes wait for your review.')).toBeInTheDocument()
})

it('takes the change away from the map, the tab and the review once it is accepted', async () => {
  await openWindow([RUN])
  await openCard(GREET)
  expect(tabs()).toEqual(['map', 'greet.ts, changed'])
  await act(async () => emitRuns({ runs: [] }))
  expect(tabs()).toEqual(['map', 'greet.ts'])
  expect(onMap().queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
  expect(screen.queryByRole('region', { name: 'Agent run review' })).not.toBeInTheDocument()
})

it('opens files in tabs, and has them again when the project is opened again', async () => {
  const { user } = await openWindow()
  await openCard(GREET)
  expect(selected()).toBe('greet.ts')
  expect(screen.getByRole('region', { name: GREET })).toHaveFocus()
  await user.click(within(await screen.findByRole('region', { name: 'Used by' })).getAllByRole('button')[0]!)
  await openCard('app/about/page.tsx')
  await openCard(GREET)
  expect(tabs()).toHaveLength(4)
  expect(selected()).toBe('greet.ts')
  act(() => screen.getByRole('tab', { name: 'greet.ts' }).focus())
  await user.keyboard('{Control>}{Shift>}{ArrowRight}{/Shift}{/Control}')
  const order = tabs()
  expect(order.indexOf('greet.ts')).toBe(2)

  cleanup()
  await openWindow()
  expect(tabs()).toEqual(order)
  expect(selected()).toBe('greet.ts')
  await userEvent.setup().click(screen.getByRole('button', { name: 'Close greet.ts' }))
  cleanup()
  await openWindow()
  expect(tabs()).toEqual(order.filter((name) => name !== 'greet.ts'))
})

it('goes from an open file to its card', async () => {
  const { user } = await openWindow()
  await openCard(GREET)
  await user.click(screen.getByRole('button', { name: 'Show on map' }))
  expect(selected()).toBe('map')
  await waitFor(() => expect(card(GREET)).toHaveFocus())
})

it('attaches the chosen lines to the message in chat', async () => {
  const { api, user } = await openWindow()
  await openCard(GREET)
  const code = within(await screen.findByRole('listbox', { name: `Lines of ${GREET}` }))
  await user.click(code.getAllByRole('option')[1]!)
  await user.click(screen.getByRole('button', { name: 'Ask about line 2' }))
  expect(screen.getByText('greet.ts line 2')).toBeInTheDocument()
  const message = screen.getByLabelText('Message')
  await waitFor(() => expect(message).toHaveFocus())
  await user.keyboard('Trim it{Enter}')
  await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
  expect(api.chat.send).toHaveBeenCalledWith(
    expect.objectContaining({
      prompt: 'Trim it',
      context: expect.stringContaining(`About line 2 of ${GREET}:\n2:   return name`)
    })
  )
})
