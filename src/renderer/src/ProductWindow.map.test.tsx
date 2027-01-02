import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AgentRunList, type AgentRunSnapshot, type CarbonideApi, type GraphSnapshot } from '../../shared/ipc'
import { stubChatApi, stubFilesApi } from './chat.fixtures'
import type { Graph } from '../../shared/graph'
import { flowGraph, opens } from './map/flow/flow.fixtures'
import { MAX_FLOW_PAGES, saveMapView } from './map/flow/view'
import { moduleNode, smallGraph } from './map/map.fixtures'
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
  // Most of these are about the files.
  saveMapView(ROOT, 'files')
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
  graph = smallGraph()
  isOutdated = false
  Object.assign(SVGElement.prototype, { getBBox: () => ({ x: 0, y: 0, width: 10, height: 10 }) })
})

const graphListeners = new Set<(snapshot: GraphSnapshot) => void>()
let graph: Graph
let generation = 1
let isOutdated = false
const snapshot = (): GraphSnapshot => ({
  root: ROOT,
  generation,
  hostId: 'host-a',
  graph,
  unreadable: [],
  ...(isOutdated ? { outdated: true as const } : {})
})
const sendMap = (next: Graph): Promise<void> => {
  graph = next
  generation += 1
  return act(async () => graphListeners.forEach((listener) => listener(snapshot())))
}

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
      get: async () => snapshot(),
      parts: async () => null,
      onUpdated: (listener: (snapshot: GraphSnapshot) => void) => {
        graphListeners.add(listener)
        return () => graphListeners.delete(listener)
      },
      onFailed: none,
      drawn: () => undefined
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
/** The first click selects the page, and the second one opens it. A page without parts opens its file. */
const openPage = async (id: string): Promise<void> => {
  await openCard(id)
  await openCard(id)
}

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

describe('the views of the map', () => {
  const openFlow = async (next: Graph = smallGraph(), runs: AgentRunSnapshot[] = []) => {
    graph = next
    stub(runs)
    render(<ProductWindow />)
    await waitFor(() => expect(document.querySelector('[data-card]')).toBeInTheDocument())
    return userEvent.setup()
  }
  const view = (name: RegExp | string): HTMLElement => screen.getByRole('radio', { name })
  const bottomTabs = (): string[] =>
    within(screen.getByRole('tablist', { name: 'Bottom panel views' })).getAllByRole('tab').map((tab) => tab.textContent!)

  beforeEach(() => localStorage.clear())

  it('open on the pages, change with the keyboard, and come back as they were chosen', async () => {
    const user = await openFlow()
    expect(view('Flow')).toBeChecked()
    expect(screen.getByRole('group', { name: 'Pages' })).toBeVisible()
    expect(screen.getByText('How to read it')).toBeInTheDocument()
    expect(bottomTabs()).toEqual(['Page', 'Terminal', 'Tests', 'Console', 'Problems'])
    // What belongs to the files is not there.
    expect(screen.queryByRole('radio', { name: 'All files' })).not.toBeInTheDocument()

    act(() => view('Flow').focus())
    await user.keyboard('{ArrowRight}')
    expect(view('Files')).toBeChecked()
    expect(view('Files')).toHaveFocus()
    expect(screen.getByRole('radio', { name: 'All files' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Map' })).toBeVisible()
    expect(bottomTabs()).toEqual(['Terminal', 'Tests', 'Console', 'Problems'])
    cleanup()
    await openFlow()
    expect(view('Files')).toBeChecked()
  })

  it('stay on the files without pages, and say why', async () => {
    await openFlow({ nodes: [moduleNode(GREET)], edges: [], groups: [] })
    expect(view('Files')).toBeChecked()
    expect(view('Flow. No pages were found in this project')).toBeDisabled()
    expect(view(/^Flow/).closest('label')).toHaveAttribute('title', 'No pages were found in this project')
  })

  it.each([
    [MAX_FLOW_PAGES, 'Flow'],
    [MAX_FLOW_PAGES + 1, 'Files']
  ])('open a project with %i pages on %s', async (count, name) => {
    await openFlow(flowGraph(Array.from({ length: count }, (_, index) => `/page${index}`)))
    expect(view(name)).toBeChecked()
    expect(view('Flow')).toBeEnabled()
  })

  it('keep the keyboard when the page tab leads to the files', async () => {
    const user = await openFlow()
    act(() => screen.getByRole('button', { name: 'Show in Files' }).focus())
    await user.keyboard('{Enter}')
    expect(view('Files')).toBeChecked()
    expect(view('Files')).toHaveFocus()
  })

  it('follow the project without changing the view', async () => {
    await openFlow()
    graph = flowGraph(['/', '/about', '/new'], { links: [opens('/', '/new', 'New')], paths: [['/'], ['/', '/new']] })
    generation += 1
    await act(async () => graphListeners.forEach((listener) => listener(snapshot())))
    await waitFor(() => expect(card('route:/new')).toBeInTheDocument())
    expect(view('Flow')).toBeChecked()
  })

  const change = async (next: Graph): Promise<void> => {
    graph = next
    generation += 1
    await act(async () => graphListeners.forEach((listener) => listener(snapshot())))
  }
  const isSelected = (id: string): boolean => card(id).getAttribute('aria-pressed') === 'true'
  const pageTab = () => within(screen.getByRole('tabpanel', { name: 'Page' }))
  const shop = (...more: string[]): Graph =>
    flowGraph(['/', '/shop', ...more], {
      links: [opens('/', '/shop', 'Shop'), ...more.map((page) => opens('/shop', page, `To ${page}`))],
      paths: [['/'], ['/', '/shop'], ...more.map((page) => ['/', '/shop', page])]
    })

  it('tell about the selected page, which can be selected in the panel too', async () => {
    const user = await openFlow(shop('/cart'))
    await user.click(screen.getByRole('tab', { name: 'Console' }))
    await openCard('route:/cart')
    // Nothing opens, and the tab about the page comes to the front.
    expect(selected()).toBe('map')
    expect(screen.getByRole('tab', { name: 'Page' })).toHaveAttribute('aria-selected', 'true')
    expect(pageTab().getByText('How you get here')).toBeInTheDocument()

    await user.click(pageTab().getByRole('button', { name: '2. Click “To /cart” on /shop' }))
    expect(isSelected('route:/shop')).toBe(true)
    expect(isSelected('route:/cart')).toBe(false)
    await waitFor(() => expect(card('route:/shop')).toHaveFocus())
    await user.click(pageTab().getByRole('button', { name: 'app/shop/page.tsx' }))
    expect(selected()).toBe('page.tsx')
  })

  it('leave a closed panel closed when a page is selected', async () => {
    const user = await openFlow(shop())
    await user.click(screen.getByRole('button', { name: 'Close bottom panel' }))
    await openCard('route:/shop')
    expect(isSelected('route:/shop')).toBe(true)
    expect(document.getElementById('bottom-panel')).not.toBeVisible()
  })

  it('keep the selection when the project changes, until the page is gone', async () => {
    await openFlow(shop('/cart'))
    await openCard('route:/cart')
    await change(shop('/cart', '/new'))
    await waitFor(() => expect(card('route:/new')).toBeInTheDocument())
    expect(isSelected('route:/cart')).toBe(true)
    await change(shop('/new'))
    await waitFor(() => expect(card('route:/cart')).not.toBeInTheDocument())
    expect(pageTab().getByText('How to read it')).toBeInTheDocument()
    // It does not come back selected.
    await change(shop('/cart'))
    await waitFor(() => expect(card('route:/cart')).toBeInTheDocument())
    expect(isSelected('route:/cart')).toBe(false)
  })

  it.each([
    ['in the page tab', true],
    ['somewhere else', false]
  ])('keep the keyboard %s when the selected page is gone', async (_name, isInside) => {
    await openFlow(shop('/cart'))
    await openCard('route:/cart')
    const focused = isInside ? pageTab().getByRole('button', { name: 'app/cart/page.tsx' }) : view('Flow')
    act(() => focused.focus())
    await change(shop())
    await waitFor(() => expect(pageTab().getByText('How to read it')).toBeInTheDocument())
    expect(isInside ? document.querySelector('.page-panel') : focused).toHaveFocus()
  })

  it.each([
    ['of the selected page', 'route:/shop', 'Open components/Sidebar.tsx:5', 'Open components/Sidebar.tsx:6'],
    ['that could not be read', null, 'lib/go.ts:5', 'lib/go.ts:6']
  ])('keep the keyboard in the page tab when a link %s moves to another line', async (_name, page, before, after) => {
    const at = (line: number): Graph => {
      const next = flowGraph(['/', '/shop'], {
        links: [opens('/', '/shop', 'Shop', { file: 'components/Sidebar.tsx', line })],
        paths: [['/'], ['/', '/shop']]
      })
      next.linkGaps!.unreadable = [
        { from: 'route:/', label: '', kind: 'push', automatic: false, labelFrom: 'none', file: 'lib/go.ts', line }
      ]
      return next
    }
    await openFlow(at(5))
    if (page) {
      await openCard(page)
    }
    act(() => pageTab().getByRole('button', { name: before }).focus())
    await change(at(6))
    await waitFor(() => expect(pageTab().getByRole('button', { name: after })).toBeInTheDocument())
    expect(document.querySelector('.page-panel')).toHaveFocus()
  })

  it('start without a selected page in another project', async () => {
    const user = await openFlow(shop())
    await openCard('route:/')
    expect(isSelected('route:/')).toBe(true)
    const { project, graph: graphApi } = window.carbonide
    const root = '/work/other'
    project.open = vi.fn(async () => {
      project.get = async () => ({ root })
      graphApi.get = async () => ({ ...snapshot(), root })
      return { ok: true as const, root }
    })
    await user.keyboard('{Control>}k{/Control}Open project{Enter}')
    await waitFor(() => expect(pageTab().getByText('How to read it')).toBeInTheDocument())
    expect(isSelected('route:/')).toBe(false)
  })

  it('leave a running agent alone with Escape on the map and in its panel, but not in the chat', async () => {
    const user = await openFlow(shop('/cart'))
    const { stop, send } = window.carbonide.chat
    await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled())
    await user.click(screen.getByLabelText('Message'))
    await user.keyboard('Work{Enter}')
    await waitFor(() => expect(send).toHaveBeenCalledOnce())

    await openCard('route:/cart')
    expect(card('route:/cart')).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(isSelected('route:/cart')).toBe(false)
    // Also when nothing is selected.
    await user.keyboard('{Escape}')
    fireEvent.click(document.querySelector('.react-flow__pane')!)
    await user.keyboard('{Escape}')
    act(() => view('Flow').focus())
    await user.keyboard('{Escape}')

    await openCard('route:/cart')
    act(() => pageTab().getByRole('button', { name: 'app/cart/page.tsx' }).focus())
    await user.keyboard('{Escape}')
    expect(isSelected('route:/cart')).toBe(false)
    expect(document.querySelector('.page-panel')).toHaveFocus()
    await user.keyboard('{Escape}')
    act(() => screen.getByRole('tab', { name: 'Page' }).focus())
    await user.keyboard('{Escape}')

    await user.click(view('Files'))
    act(() => card('app/shop/page.tsx').focus())
    await user.keyboard('{Escape}')
    expect(stop).not.toHaveBeenCalled()

    act(() => screen.getByRole('tab', { name: 'Console' }).focus())
    act(() => within(document.getElementById('chat-panel')!).getAllByRole('tab')[0]!.focus())
    await user.keyboard('{Escape}')
    expect(stop).toHaveBeenCalledOnce()
  })

  it('go to the files for the card of a file, without remembering that as a choice', async () => {
    const user = await openFlow()
    await openPage('route:/about')
    expect(selected()).toBe('page.tsx')
    await user.click(screen.getByRole('button', { name: 'Show on map' }))
    expect(view('Files')).toBeChecked()
    await waitFor(() => expect(card('app/about/page.tsx')).toHaveFocus())
    cleanup()
    await openFlow()
    expect(view('Flow')).toBeChecked()
  })

  it('go to the files for a change that waits for a review, and for the files of a run', async () => {
    const user = await openFlow(smallGraph(), [RUN])
    expect(view('Flow')).toBeChecked()
    await user.click(await screen.findByRole('tab', { name: 'Changes, 1 file to review' }))
    await user.click(within(screen.getByRole('region', { name: 'Run 11111111' })).getByRole('treeitem'))
    expect(view('Files')).toBeChecked()
    await waitFor(() => expect(card(GREET)).toHaveFocus())

    await user.click(view('Flow'))
    expect(view('Flow')).toBeChecked()
    await user.click(screen.getByRole('tab', { name: 'Threads' }))
    const loose = within(screen.getByRole('region', { name: 'Runs without a thread' }))
    await user.click(loose.getByRole('button', { name: 'Show on map' }))
    expect(view('Files')).toBeChecked()
    await waitFor(() => expect(card(GREET).closest('article')).toHaveClass('map-card--found'))
  })

  it('come back as they were chosen when the project is closed and opened again in the same window', async () => {
    const user = await openFlow()
    const { project, graph: graphApi } = window.carbonide
    const [whenOpen, graphWhenOpen] = [project.get, graphApi.get]
    project.close = vi.fn(async () => {
      project.get = async () => ({ root: null })
      graphApi.get = async () => null
      return { ok: true as const }
    })
    project.open = vi.fn(async () => {
      project.get = whenOpen
      graphApi.get = graphWhenOpen
      return { ok: true as const, root: ROOT }
    })
    await openPage('route:/about')
    await user.click(screen.getByRole('button', { name: 'Show on map' }))
    expect(view('Files')).toBeChecked()
    // The card takes the focus a moment later, which would take it from the palette.
    await waitFor(() => expect(card('app/about/page.tsx')).toHaveFocus())

    await user.keyboard('{Control>}k{/Control}Close project{Enter}')
    await waitFor(() => expect(document.querySelector('[data-card]')).not.toBeInTheDocument())
    await user.keyboard('{Control>}k{/Control}Open project{Enter}')
    await waitFor(() => expect(document.querySelector('[data-card]')).toBeInTheDocument())
    expect(view('Flow')).toBeChecked()
  })
})

describe('a saved map of files that changed', () => {
  /** Both views have the note, and only the one on screen has a role. */
  const updating = (): HTMLElement | null =>
    screen.queryAllByRole('status').find(({ textContent }) => textContent === 'Updating') ?? null

  it('says that it is updated until the new map is there, and shows no briefs for it', async () => {
    isOutdated = true
    const api = stub([])
    api.briefs.get = async () => ({
      root: ROOT,
      hostId: 'host-a',
      settled: true,
      briefs: { [`file:${GREET}`]: { line: 'Greets the visitor', status: 'current' } },
      marks: [],
      revision: 1,
      notices: []
    })
    render(<ProductWindow />)
    await waitFor(() => expect(card(GREET)).toBeInTheDocument())
    expect(updating()).toBeVisible()
    expect(screen.queryByText('Greets the visitor')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Ask agent/ })).not.toBeInTheDocument()

    isOutdated = false
    await sendMap(smallGraph())
    await waitFor(() => expect(updating()).toBeNull())
    expect(card(GREET)).toBeInTheDocument()
    expect((await screen.findAllByText('Greets the visitor')).length).toBeGreaterThan(0)
  })

  it('says so when a file on it is gone', async () => {
    isOutdated = true
    const { api } = await openWindow()
    vi.mocked(api.workspace.read).mockResolvedValue({ ok: false, error: `${GREET} does not exist.`, missing: true })
    await openCard(GREET)
    expect(await screen.findByText('This file was deleted')).toBeInTheDocument()

    isOutdated = false
    const now = smallGraph()
    await sendMap({
      ...now,
      nodes: now.nodes.filter(({ file }) => file !== GREET),
      edges: now.edges.filter((edge) => ![edge.from, edge.to].some((id) => id.includes(GREET)))
    })
    await waitFor(() => expect(card(GREET)).not.toBeInTheDocument())
    expect(screen.getByText('This file was deleted')).toBeInTheDocument()
  })

  it('says that code which it names can be gone', async () => {
    localStorage.clear()
    graph = flowGraph(['/', '/about'])
    graph.linkGaps = {
      unreadable: [
        { from: 'route:/', label: '', kind: 'link', automatic: false, labelFrom: 'none', file: 'app/page.tsx', line: 90 }
      ],
      noPage: [],
      withoutLink: []
    }
    isOutdated = true
    stub([])
    render(<ProductWindow />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'app/page.tsx:90' }))
    expect(await screen.findByText(/^The map was not up to date when you opened line 90/)).toBeInTheDocument()
  })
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
