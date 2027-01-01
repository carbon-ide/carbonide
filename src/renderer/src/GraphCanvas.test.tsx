import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode, type ComponentProps, type ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Edge, OnNodeDrag } from '@xyflow/react'
import type { NodeBrief } from '../../shared/briefs'
import type { AgentRunSnapshot, BriefSnapshot, GraphSnapshot, LayoutFile } from '../../shared/ipc'
import type { Graph } from '../../shared/graph'
import type { WorkspaceApi } from '../../shared/workspace'
import { GraphCanvas, type BriefActions } from './GraphCanvas'
import type { MapNode } from './map/MapCards'
import { largeGraph, link, moduleNode, smallGraph } from './map/map.fixtures'
import type { RunControls } from './runRules'
import { changesToReview } from './shell/fileTree'

let dragStop: OnNodeDrag<MapNode> | undefined
let flowNodes: MapNode[] = []
let flowEdges: Edge[] = []
let onFlowRender: (() => void) | undefined
const { fitView, setCenter } = vi.hoisted(() => ({ fitView: vi.fn(async () => true), setCenter: vi.fn(async () => true) }))

vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xyflow/react')>()
  return {
    ...actual,
    useReactFlow: () => ({ ...actual.useReactFlow(), fitView, setCenter }),
    ReactFlow: (props: ComponentProps<typeof actual.ReactFlow>) => {
      dragStop = props.onNodeDragStop as unknown as OnNodeDrag<MapNode>
      flowNodes = props.nodes as MapNode[]
      flowEdges = props.edges ?? []
      onFlowRender?.()
      return <actual.ReactFlow {...props} />
    }
  }
})

const ROOT = '/work/mini-next'
const LAYOUT: LayoutFile = { version: 4, canvases: {} }
const GREET = 'lib/greet.ts'

function snapshot(graph: Graph = smallGraph(), change: Partial<GraphSnapshot> = {}): GraphSnapshot {
  return { root: ROOT, generation: 1, hostId: 'host-a', graph, unreadable: [], ...change }
}

function runOf(id: string, paths: string[], change: Partial<AgentRunSnapshot> = {}): AgentRunSnapshot {
  return {
    id,
    projectRoot: ROOT,
    canonicalRoot: ROOT,
    cwd: `/copies/${id}`,
    isolation: 'worktree',
    warning: null,
    status: 'review',
    changed: paths,
    changes: paths.map((path) => ({ path, kind: 'edited', lines: { added: 2, removed: 1 } })),
    settled: null,
    copyLeft: false,
    backups: [],
    projectMissing: false,
    ...change
  }
}

const PATCH =
  '@@ -1,3 +1,4 @@\n export function greet(name: string) {\n-  return `Hi ${name}`\n+  const who = name.trim()\n+  return `Hello, ${who}`\n }'

function workspace(): { diff: ReturnType<typeof vi.fn<WorkspaceApi['diff']>> } {
  return {
    diff: vi.fn<WorkspaceApi['diff']>(async ({ scope }) => ({
      ok: true,
      files: [
        {
          path: scope.type === 'run' ? scope.path : '',
          status: 'edited',
          added: 2,
          removed: 1,
          patch: PATCH,
          note: null
        }
      ]
    }))
  }
}

type Props = ComponentProps<typeof GraphCanvas>

/** The map with the runs that wait for a review. */
function canvas(props: Partial<Props> = {}, runs: AgentRunSnapshot[] = [], review: Partial<RunControls> = {}): ReactElement {
  return (
    <GraphCanvas
      snapshot={snapshot()}
      layout={LAYOUT}
      changes={changesToReview(runs, ROOT)}
      review={{
        runs,
        busyRunIds: [],
        errors: {},
        canAccept: true,
        onAction: () => undefined,
        onHideError: () => undefined,
        ...review
      }}
      onLayoutChange={() => undefined}
      {...props}
    />
  )
}

const card = (id: string): HTMLElement => {
  const found = [...document.querySelectorAll<HTMLElement>('[data-card]')].find(({ dataset }) => dataset.card === id)
  if (!found) {
    throw new Error(`No card for ${id}`)
  }
  return found
}
const cardIds = (): string[] =>
  [...document.querySelectorAll<HTMLElement>('[data-card]')].map(({ dataset }) => dataset.card!).sort()
const article = (id: string): HTMLElement => card(id).closest('article')!
const frames = async (count = 5): Promise<void> => {
  for (let at = 0; at < count; at += 1) {
    await act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())))
  }
}
const drag = (id: string, x: number, y: number): void =>
  act(() => dragStop?.({} as never, { id, position: { x, y } } as MapNode, []))
const position = (id: string): unknown => flowNodes.find((node) => node.id === id)?.position

/** Without a mouse button, because the drags of the map need a window that these events do not have. */
const click = (id: string): boolean => fireEvent.click(card(id))

// The labels of links measure themselves, which this DOM cannot do.
Object.assign(SVGElement.prototype, { getBBox: () => ({ x: 0, y: 0, width: 10, height: 10 }) })

beforeEach(() => {
  fitView.mockClear()
  setCenter.mockClear()
})

describe('the cards of files', () => {
  it('show their code and their file name, and open the file', async () => {
    const onOpenFile = vi.fn()
    render(<StrictMode>{canvas({ onOpenFile }, [runOf('run-1', [GREET])])}</StrictMode>)
    expect(article('app/api/hello/route.ts')).toHaveTextContent('GET /api/helloroute.ts')
    expect(card('app/about/page.tsx').textContent).toBe('/aboutpage.tsx')
    expect(card('app/about/page.tsx')).toHaveAccessibleName(/^\/about, app\/about\/page\.tsx\. /)
    expect(card('app/api/hello/route.ts')).toHaveAccessibleName(/^GET \/api\/hello, app\/api\/hello\/route\.ts\. /)
    expect(article(GREET)).toHaveTextContent('greet(name)greet.ts')
    for (const label of ['pages', 'api', 'before every request', 'shared']) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    const user = userEvent.setup()
    click(GREET)
    act(() => card('app/page.tsx').focus())
    await user.keyboard('{Enter}')
    // A changed file opens in the version that its card shows.
    expect(onOpenFile.mock.calls).toEqual([
      [GREET, 'run-1'],
      ['app/page.tsx', undefined]
    ])
  })

  it('shorten a long name on the card and keep it whole for a screen reader and the pointer', () => {
    const path = `lib/${'recommendation'.repeat(4)}.ts`
    render(canvas({ snapshot: snapshot({ nodes: [moduleNode(path)], edges: [], groups: [] }) }))
    expect(card(path).textContent).toMatch(/^rec.*…rec.*…\.ts$/)
    expect(card(path)).toHaveAccessibleName(expect.stringContaining(path))
    expect(card(path)).toHaveAttribute('title', path)
  })

  it('say when a file has no brief or an old one, once the briefs are read', () => {
    const briefs: BriefSnapshot = {
      root: ROOT,
      hostId: 'host-a',
      settled: true,
      briefs: {
        [`file:${GREET}`]: { status: 'stale', line: '<b>Builds</b> the text' },
        'route:/about': { status: 'current', line: '// opens "the" https://example.com' }
      },
      marks: [`file:${GREET}`],
      revision: 1,
      notices: []
    }
    const { rerender } = render(canvas())
    expect(screen.queryByText(/No brief yet/)).not.toBeInTheDocument()
    const before = flowNodes
    rerender(canvas({ briefs }))
    const brief = (id: string): string | null | undefined => article(id).querySelector('.map-card__comment')?.textContent
    expect(brief('app/page.tsx')).toBe('No brief yet')
    expect(card('app/page.tsx')).toHaveAccessibleName(/^\/, app\/page\.tsx\. No brief yet\. /)
    expect(brief('components/Button.tsx')).toBe('The one button we use')
    // What the brief itself says stays as it is, also for a screen reader.
    expect(brief('app/about/page.tsx')).toBe('// opens "the" https://example.com')
    expect(card('app/about/page.tsx')).toHaveAccessibleName(expect.stringContaining('. // opens "the" https://example.com. '))
    // Markup in a brief is only text.
    expect(brief(GREET)).toBe('<b>Builds</b> the text')
    expect(article(GREET)).toHaveTextContent('Brief out of date')
    expect(card(GREET)).toHaveAccessibleName(/Brief out of date/)
    expect(flowNodes.map(({ position }) => position)).toEqual(before.map(({ position }) => position))
  })

  it('say how many files use them, and mark links to the change with more than a color', () => {
    render(canvas({}, [runOf('run-1', [GREET])]))
    expect(card(GREET)).toHaveAccessibleName(/Changed, \+2 -1\. 2 files use this\. Uses 0 files/)
    const arrows = flowEdges.map(({ source, target, markerEnd }) => [source, target, markerEnd !== undefined])
    expect(arrows).toContainEqual(['app/page.tsx', GREET, true])
    expect(arrows).toContainEqual(['app/page.tsx', 'components/Button.tsx', false])
    expect(document.querySelectorAll('.map-link--change path[marker-end]').length).toBeGreaterThan(0)
  })

  it('draw the lines to a change last, so that no grey line hides them', () => {
    const graph = smallGraph()
    // The page uses the changed file first and another one after it.
    expect(graph.edges[0]).toEqual(link('route:/', `file:${GREET}`))
    render(canvas({ snapshot: snapshot(graph) }, [runOf('run-1', [GREET])]))
    const drawn = [...document.querySelectorAll('.map-link')].map(({ classList }) => classList.contains('map-link--change'))
    expect(drawn).toEqual([false, true, true])
    expect(flowEdges.every(({ zIndex }) => zIndex === undefined)).toBe(true)
  })

  it('have lines with only right angles, which follow a card that moves', () => {
    render(canvas())
    const lines = (): Array<string | null> =>
      [...document.querySelectorAll('.react-flow__edge-path')].map((path) => path.getAttribute('d'))
    const before = lines()
    expect(before).toHaveLength(flowEdges.length)
    drag(GREET, -600, 300)
    const after = lines()
    expect(after).not.toEqual(before)
    for (const line of [...before, ...after]) {
      expect(line).toMatch(/^M[-\d.]+,[-\d.]+( [HV][-\d.]+)+$/)
    }
  })
})

describe('a changed file on the map', () => {
  it('is open with its diff, its line numbers and the files that use it', async () => {
    const api = workspace()
    render(canvas({ workspace: api }, [runOf('run-1', [GREET])]))
    const changes = await screen.findByRole('region', { name: `Changes to ${GREET}` })
    await waitFor(() => expect(changes).toHaveTextContent('const who = name.trim()'))
    expect(api.diff).toHaveBeenCalledWith({ runId: 'run-1', scope: { type: 'run', path: GREET } })
    const rows = [...changes.querySelectorAll('.map-diff__row')].map((row) => row.textContent)
    expect(rows.slice(1, 4)).toEqual(['2-  return `Hi ${name}`', '2+  const who = name.trim()', '3+  return `Hello, ${who}`'])
    expect(article(GREET)).toHaveTextContent('2 files use this')
  })

  it('has the same Accept and Discard as the chat, without opening the file', async () => {
    const [onAction, onOpenFile] = [vi.fn(), vi.fn()]
    const run = runOf('run-1', [GREET])
    const user = userEvent.setup()
    const { rerender } = render(canvas({ workspace: workspace(), onOpenFile }, [run], { onAction }))
    await user.click(screen.getByRole('button', { name: 'Accept' }))
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(onAction.mock.calls).toEqual([
      [run, 'accept'],
      [run, 'discard']
    ])
    expect(onOpenFile).not.toHaveBeenCalled()

    rerender(canvas({}, [run], { busyRunIds: ['run-1'] }))
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeDisabled()

    const onHideError = vi.fn()
    rerender(canvas({}, [run], { errors: { 'run-1': { text: 'greet.ts changed in the project.' } }, onHideError }))
    expect(article(GREET)).toHaveTextContent('greet.ts changed in the project.')
    await user.click(screen.getByRole('button', { name: 'Hide error' }))
    expect(onHideError).toHaveBeenCalledWith('run-1')

    rerender(canvas({}, [{ ...run, acceptUnreadable: true }]))
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled()
  })

  it('holds back Accept after a new review until its edits are shown', async () => {
    const api = workspace()
    const run = runOf('run-1', [GREET], { reviewId: 'first' })
    const accept = (): HTMLElement => screen.getByRole('button', { name: 'Accept' })
    const { rerender } = render(canvas({ workspace: api }, [run]))
    await waitFor(() => expect(accept()).toBeEnabled())

    const answers: Array<() => void> = []
    const answer = api.diff.getMockImplementation()!
    api.diff.mockImplementation(async (request) => {
      await new Promise<void>((resolve) => answers.push(resolve))
      return answer(request)
    })
    // The second review comes while the edits of the first one are still read again.
    rerender(canvas({ workspace: api }, [{ ...run }]))
    expect(accept()).toBeEnabled()
    rerender(canvas({ workspace: api }, [{ ...run, reviewId: 'second' }]))
    expect(accept()).toBeDisabled()
    await act(async () => answers[0]!())
    expect(accept()).toBeDisabled()
    await waitFor(() => expect(answers).toHaveLength(2))
    await act(async () => answers[1]!())
    await waitFor(() => expect(accept()).toBeEnabled())
  })

  it('holds back Accept on all cards of a run until each of them shows the new review', async () => {
    const api = workspace()
    const PAGE = 'app/page.tsx'
    const run = runOf('run-1', [GREET, PAGE], { reviewId: 'first' })
    const other = runOf('run-2', ['middleware.ts'], { reviewId: 'other' })
    const accept = (path: string): HTMLElement => within(article(path)).getByRole('button', { name: /^Accept/ })
    const { rerender } = render(canvas({ workspace: api }, [run, other]))
    await waitFor(() => {
      for (const path of [GREET, PAGE, 'middleware.ts']) {
        expect(accept(path)).toBeEnabled()
      }
    })

    const answers = new Map<string, () => void>()
    const answer = api.diff.getMockImplementation()!
    api.diff.mockImplementation(async (request) => {
      const path = request.scope.type === 'run' ? request.scope.path : ''
      await new Promise<void>((resolve) => answers.set(path, resolve))
      return answer(request)
    })
    rerender(canvas({ workspace: api }, [{ ...run, reviewId: 'second' }, other]))
    expect(accept(GREET)).toBeDisabled()
    expect(accept(PAGE)).toBeDisabled()
    await act(async () => answers.get(GREET)!())
    expect(accept(GREET)).toBeDisabled()
    expect(accept(PAGE)).toBeDisabled()
    // Another run does not wait for this one.
    expect(accept('middleware.ts')).toBeEnabled()
    await act(async () => answers.get(PAGE)!())
    await waitFor(() => expect(accept(GREET)).toBeEnabled())
    expect(accept(PAGE)).toBeEnabled()
  })

  it('says which edits an unfinished Accept goes on with', () => {
    render(canvas({}, [runOf('run-1', [GREET], { acceptStarted: true, warning: 'Accept is not finished.' })]))
    expect(article(GREET)).toHaveTextContent('Accept finishes with the edits that were reviewed when it started.')
  })

  it('says that Accept takes the whole run when it has more files', () => {
    render(canvas({}, [runOf('run-1', [GREET, 'app/page.tsx'])]))
    const accept = screen.getAllByRole('button', { name: 'Accept all 2 files of Run run-1' })
    expect(accept).toHaveLength(2)
    expect(accept[0]).toHaveTextContent('Accept all 2')
  })

  it('shows one run at a time when several changed the file', async () => {
    const onAction = vi.fn()
    const runs = [runOf('run-1', [GREET]), runOf('run-2', [GREET])]
    render(canvas({ workspace: workspace() }, runs, { onAction }))
    expect(article(GREET)).toHaveTextContent('Run run-1, 1 of 2')
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Next run' }))
    expect(article(GREET)).toHaveTextContent('Run run-2, 2 of 2')
    await user.click(screen.getByRole('button', { name: 'Accept' }))
    expect(onAction).toHaveBeenCalledExactlyOnceWith(runs[1], 'accept')
  })

  it('stays on the chosen run when an earlier one is discarded', async () => {
    const onAction = vi.fn()
    const runs = [runOf('run-1', [GREET]), runOf('run-2', [GREET]), runOf('run-3', [GREET])]
    const user = userEvent.setup()
    const { rerender } = render(canvas({}, runs, { onAction }))
    await user.click(screen.getByRole('button', { name: 'Next run' }))
    rerender(canvas({}, runs.slice(1), { onAction }))
    expect(article(GREET)).toHaveTextContent('Run run-2, 1 of 2')
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(onAction).toHaveBeenCalledExactlyOnceWith(runs[1], 'discard')
    await user.click(screen.getByRole('button', { name: 'Next run' }))
    expect(article(GREET)).toHaveTextContent('Run run-3, 2 of 2')
    await user.click(screen.getByRole('button', { name: 'Next run' }))
    expect(article(GREET)).toHaveTextContent('Run run-2, 1 of 2')
  })

  it('works for a file with the name of something that every object has', async () => {
    const paths = [GREET, 'app/page.tsx', 'app/layout.tsx', 'middleware.ts', 'constructor']
    const user = userEvent.setup()
    render(canvas({}, [runOf('run-1', paths), runOf('run-2', ['constructor'])]))
    // It is past the first few, so it starts closed.
    await user.click(screen.getByRole('button', { name: 'Show the changes to constructor' }))
    expect(article('constructor')).toHaveTextContent('Run run-1, 1 of 2')
    await user.click(within(article('constructor')).getByRole('button', { name: 'Next run' }))
    expect(article('constructor')).toHaveTextContent('Run run-2, 2 of 2')
  })

  it('can be closed and opened, and only the first few start open', async () => {
    const paths = [GREET, 'app/page.tsx', 'app/layout.tsx', 'middleware.ts', 'components/Button.tsx', 'lib/new.ts']
    render(canvas({}, [runOf('run-1', paths)]))
    expect(screen.getAllByRole('region')).toHaveLength(4)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Show the changes to lib/new.ts' }))
    expect(screen.getByRole('region', { name: 'Changes to lib/new.ts' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Hide the changes to lib/new.ts' }))
    expect(screen.queryByRole('region', { name: 'Changes to lib/new.ts' })).not.toBeInTheDocument()
  })

  it('says why its changes cannot be shown', async () => {
    const diff = vi.fn<WorkspaceApi['diff']>(async () => ({ ok: false, error: 'This run is not available any more.' }))
    render(canvas({ workspace: { diff } }, [runOf('run-1', [GREET])]))
    expect(await screen.findByText('This run is not available any more.')).toBeInTheDocument()
  })
})

describe('This change', () => {
  it('hides what the change does not touch, and is off without a change', async () => {
    const user = userEvent.setup()
    const { rerender } = render(canvas())
    expect(screen.getByRole('radio', { name: 'This change' })).toBeDisabled()
    rerender(canvas({}, [runOf('run-1', [GREET])]))
    await user.click(screen.getByRole('radio', { name: 'This change' }))
    expect(cardIds()).toEqual(['app/api/hello/route.ts', 'app/page.tsx', GREET])
    // After Accept there is no change left, so everything is there again.
    rerender(canvas())
    expect(screen.getByRole('radio', { name: 'All files' })).toBeChecked()
    expect(cardIds()).toHaveLength(7)
  })
})

describe('a large project', () => {
  const large = snapshot(largeGraph(['app/shop', 'components/cart', 'lib/orders'], 30))

  it('shows folders with their files, and leads into one and back with the keyboard', async () => {
    const user = userEvent.setup()
    render(canvas({ snapshot: large }, [runOf('run-1', ['lib/orders/file7.ts'])]))
    expect(cardIds()).toEqual(['app/shop', 'components/cart', 'lib/orders'])
    const orders = article('lib/orders')
    expect(within(orders).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['file7changed', 'file0', 'file1'])
    expect(orders).toHaveTextContent('and 27 more')
    expect(orders).toHaveClass('map-card--changed')
    expect(card('lib/orders')).toHaveAccessibleName('Open lib/orders, 30 files, 1 changed')
    expect(flowEdges.map(({ label }) => label)).toEqual(['30', '30'])

    act(() => card('lib/orders').focus())
    await user.keyboard('{Enter}')
    expect(cardIds()).toHaveLength(30)
    await frames()
    // The changed file comes first.
    expect(card('lib/orders/file7.ts')).toHaveFocus()
    const crumbs = screen.getByRole('navigation')
    expect(crumbs).toHaveTextContent('mini-next' + 'lib' + 'orders')
    await user.click(within(crumbs).getByRole('button', { name: 'mini-next' }))
    expect(cardIds()).toHaveLength(3)
  })

  it('has the count of each line on it, and marks the one to a change', () => {
    // Every file of the folder before uses this one.
    render(canvas({ snapshot: large }, [runOf('run-1', ['lib/orders/file0.ts'])]))
    const counts = [...document.querySelectorAll('.map-link__count')]
    expect(counts.map(({ textContent }) => textContent)).toEqual(['30', '30'])
    expect(counts.map(({ classList }) => classList.contains('map-link__count--change'))).toEqual([false, true])
  })

  it('draws two counts of the same line below each other', () => {
    const graph = largeGraph(['app/shop', 'lib/orders'], 40)
    // Both folders use each other and stand in one row, so both counts belong on the same place.
    graph.edges.push(link('file:lib/orders/file1.ts', 'file:app/shop/file1.ts'))
    render(canvas({ snapshot: snapshot(graph) }))
    const drawn = [...document.querySelectorAll<HTMLElement>('.map-link__count')].map(({ textContent, style }) => {
      const [, x, y] = /translate\(([-\d.]+)px, ([-\d.]+)px\)$/.exec(style.transform)!.map(Number) as [number, number, number]
      return { count: textContent, x, y }
    })
    expect(drawn.map(({ count }) => count)).toEqual(['40', '1'])
    const [first, second] = drawn as [(typeof drawn)[0], (typeof drawn)[0]]
    // The ends that the map gives to a line are up to a pixel off the card.
    expect(Math.abs(first.x - 222)).toBeLessThanOrEqual(1)
    expect(Math.abs(first.y - 68)).toBeLessThanOrEqual(1)
    expect(Math.abs(second.x - first.x)).toBeLessThanOrEqual(1)
    // A count is 19 pixels high.
    expect(second.y - first.y).toBe(21)
  })

  it('names routes and endpoints on the card of their folder without quotes', () => {
    const [small, many] = [smallGraph(), largeGraph(['components/cart', 'lib/orders'], 40)]
    const graph: Graph = { nodes: [...small.nodes, ...many.nodes], edges: [...small.edges, ...many.edges], groups: [] }
    render(canvas({ snapshot: snapshot(graph) }))
    const entries = [...document.querySelectorAll('.map-card__entry')].map(({ textContent }) => textContent)
    expect(entries).toEqual(expect.arrayContaining(['/', '/about', 'GET /api/hello', 'greet']))
    expect(entries.join('')).not.toMatch(/["]|\/\//)
  })

  it('goes to a file inside a folder that is not open', async () => {
    const { rerender } = render(canvas({ snapshot: large }))
    rerender(canvas({ snapshot: large, target: { path: 'components/cart/file4.ts' } }))
    await waitFor(() => expect(card('components/cart/file4.ts')).toHaveFocus())
    expect(setCenter).toHaveBeenCalledOnce()
    expect(article('components/cart/file4.ts')).toHaveClass('map-card--found')
  })

  it('goes back to the whole project when the open folder is gone', () => {
    const { rerender } = render(canvas({ snapshot: large }))
    click('lib/orders')
    rerender(canvas({ snapshot: snapshot(largeGraph(['app/shop', 'components/cart'], 40), { generation: 2 }) }))
    expect(cardIds()).toEqual(['app/shop', 'components/cart'])
  })

  it('draws only what is on screen when there are very many cards', () => {
    const flat = largeGraph(['lib'], 2000)
    const started = performance.now()
    render(canvas({ snapshot: snapshot(flat) }))
    expect(flowNodes).toHaveLength(2001)
    // Without a size, nothing is on screen in this test.
    expect(cardIds().length).toBeLessThan(200)
    expect(performance.now() - started).toBeLessThan(3000)
  })

  it('moves the lines of a card with it, also with 2,000 files', () => {
    const flat = largeGraph(['lib'], 2000)
    const used = 'lib/file0.ts'
    flat.edges = flat.nodes.slice(1).map(({ id }) => link(id, `file:${used}`))
    render(canvas({ snapshot: snapshot(flat) }))
    const sides = (): Set<unknown> => new Set(flowEdges.map(({ sourceHandle, targetHandle }) => `${sourceHandle} ${targetHandle}`))
    expect(flowEdges).toHaveLength(1999)
    const started = performance.now()
    drag(used, 100_000, 0)
    expect(position(used)).toEqual({ x: 100_000, y: 0 })
    expect(sides()).toEqual(new Set(['out-right in-left']))
    drag(used, -100_000, 0)
    expect(sides()).toEqual(new Set(['out-left in-right']))
    expect(performance.now() - started).toBeLessThan(3000)
  })
})

it('never draws new lines with the old cards', () => {
  render(canvas())
  const [before, edges] = [position(GREET), flowEdges]
  const drawn: Array<{ isOldCard: boolean; isOldLines: boolean }> = []
  onFlowRender = () => drawn.push({ isOldCard: position(GREET) === before, isOldLines: flowEdges === edges })
  try {
    drag(GREET, 5000, 0)
  } finally {
    onFlowRender = undefined
  }
  expect(drawn).toContainEqual({ isOldCard: false, isOldLines: false })
  expect(drawn).not.toContainEqual({ isOldCard: true, isOldLines: false })
})

describe('find on the map', () => {
  it('goes from match to match with Enter, and gives the last one the keyboard', async () => {
    const user = userEvent.setup()
    render(canvas())
    await user.click(screen.getByRole('button', { name: 'Find on the map' }))
    const field = screen.getByRole('searchbox', { name: 'Find on the map' })
    expect(field).toHaveFocus()
    await user.type(field, 'hello')
    expect(screen.getByRole('status')).toHaveTextContent('1 found')
    await user.clear(field)
    await user.type(field, 'GET /api')
    expect(screen.getByRole('status')).toHaveTextContent('1 found')
    await user.clear(field)
    await user.type(field, '"/')
    expect(screen.getByRole('status')).toHaveTextContent('Nothing found')
    await user.clear(field)
    await user.type(field, 'page.tsx{Enter}')
    expect(screen.getByRole('status')).toHaveTextContent('1 of 2')
    await user.keyboard('{Enter}')
    expect(screen.getByRole('status')).toHaveTextContent('2 of 2')
    expect(article('app/page.tsx')).toHaveClass('map-card--found')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(card('app/page.tsx')).toHaveFocus())
    expect(article('app/page.tsx')).not.toHaveClass('map-card--found')
  })

  it('says when nothing was found, and gives the keyboard back to its button', async () => {
    const user = userEvent.setup()
    render(canvas())
    await user.click(screen.getByRole('button', { name: 'Find on the map' }))
    await user.keyboard('zzz{Enter}')
    expect(screen.getByRole('status')).toHaveTextContent('Nothing found')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Find on the map' })).toHaveFocus())
  })
})

describe('the keyboard', () => {
  it('goes from card to card, moves a card, and zooms', async () => {
    const onLayoutChange = vi.fn()
    const user = userEvent.setup()
    render(canvas({ onLayoutChange }))
    act(() => card('app/layout.tsx').focus())
    await user.keyboard('{ArrowDown}')
    expect(card('app/about/page.tsx')).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(card('middleware.ts')).toHaveFocus()
    const { x, y } = position('middleware.ts') as { x: number; y: number }
    await user.keyboard('{Shift>}{ArrowDown}{/Shift}')
    await waitFor(() => expect(onLayoutChange).toHaveBeenCalledWith('files', { 'middleware.ts': [x, y + 20] }))
    await frames()
    fitView.mockClear()
    await user.keyboard('0')
    await waitFor(() => expect(fitView).toHaveBeenCalledOnce())
  })
})

describe('saved positions', () => {
  const saved = (positions: Record<string, [number, number]>): LayoutFile => ({ version: 4, canvases: { files: positions } })

  it('are saved for the cards of one drag, as whole numbers and above the others', async () => {
    const onLayoutChange = vi.fn()
    render(canvas({ onLayoutChange }))
    expect(onLayoutChange).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Reset layout' })).not.toBeInTheDocument()
    drag(GREET, 40.6, 80.2)
    await waitFor(() => expect(onLayoutChange).toHaveBeenCalledExactlyOnceWith('files', { [GREET]: [41, 80] }))
    expect(position(GREET)).toEqual({ x: 41, y: 80 })
    expect(flowNodes.at(-1)).toMatchObject({ id: GREET, zIndex: 1000 })
  })

  it('go away with Reset layout, and come back when that cannot be saved', async () => {
    const onLayoutChange = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('Not saved.'))
    const user = userEvent.setup()
    const { rerender } = render(canvas({ layout: saved({ [GREET]: [5, 7] }), onLayoutChange }))
    expect(position(GREET)).toEqual({ x: 5, y: 7 })
    await user.click(screen.getByRole('button', { name: 'Reset layout' }))
    expect(onLayoutChange).toHaveBeenCalledWith('files', {})
    expect(position(GREET)).not.toEqual({ x: 5, y: 7 })
    expect(screen.queryByRole('button', { name: 'Reset layout' })).not.toBeInTheDocument()

    rerender(canvas({ layout: saved({ [GREET]: [5, 7] }), layoutEpoch: 1, onLayoutChange }))
    await user.click(screen.getByRole('button', { name: 'Reset layout' }))
    await waitFor(() => expect(position(GREET)).toEqual({ x: 5, y: 7 }))
  })

  it('keep a drag that was made while Reset layout was still saving', async () => {
    let refuse: (error: Error) => void = () => undefined
    const onLayoutChange = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (refuse = reject)))
      .mockResolvedValue(undefined)
    render(canvas({ layout: saved({ [GREET]: [5, 7] }), onLayoutChange }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }))
    await waitFor(() => expect(onLayoutChange).toHaveBeenCalledOnce())
    drag(GREET, 12, 24)
    await act(async () => refuse(new Error('Not saved.')))
    expect(position(GREET)).toEqual({ x: 12, y: 24 })
  })

  it('are read again only for a new epoch', () => {
    const { rerender } = render(canvas())
    const before = position(GREET)
    rerender(canvas({ layout: saved({ [GREET]: [5, 7] }) }))
    expect(position(GREET)).toEqual(before)
    rerender(canvas({ layout: saved({ [GREET]: [5, 7] }), layoutEpoch: 1 }))
    expect(position(GREET)).toEqual({ x: 5, y: 7 })
  })
})

describe('the view', () => {
  it('waits until its tab is shown before it fits, and then stays as the user left it', async () => {
    const { rerender } = render(canvas({ visible: false }))
    await frames()
    expect(fitView).not.toHaveBeenCalled()
    rerender(canvas())
    // In pixels, because a number below 1 would leave no space at all.
    const padding = { top: 32, right: 32, bottom: 32, left: 32 }
    await waitFor(() => expect(fitView).toHaveBeenCalledExactlyOnceWith({ padding, maxZoom: 1 }))
    rerender(canvas({ visible: false }))
    rerender(canvas())
    rerender(canvas({ snapshot: snapshot(smallGraph(), { generation: 2 }) }))
    await frames()
    expect(fitView).toHaveBeenCalledOnce()
  })

  it('goes to changed files once for each request', async () => {
    const large = snapshot(largeGraph(['app/shop', 'components/cart', 'lib/orders'], 30))
    const map = (reveal: { files: string[] } | null): ReactElement => canvas({ snapshot: large, reveal })
    const found = (): string[] => cardIds().filter((id) => article(id).classList.contains('map-card--found'))
    const view = render(map(null))
    const request = { files: ['lib/orders/file4.ts'] }
    view.rerender(map(request))
    await waitFor(() => expect(card('lib/orders/file4.ts')).toHaveFocus())
    expect(found()).toEqual(['lib/orders/file4.ts'])

    // The person goes on from there, and the same request does not pull them back.
    fireEvent.click(screen.getByRole('button', { name: 'mini-next' }))
    expect(cardIds()).toEqual(['app/shop', 'components/cart', 'lib/orders'])
    view.rerender(map(request))
    await frames()
    expect(cardIds()).toEqual(['app/shop', 'components/cart', 'lib/orders'])
    expect(found()).toEqual([])

    // Files of one folder show as themselves, and files of several as their folders, all on screen.
    view.rerender(map({ files: ['lib/orders/file4.ts', 'lib/orders/file5.ts', 'not/there.ts'] }))
    expect(cardIds()).toHaveLength(30)
    expect(found()).toEqual(['lib/orders/file4.ts', 'lib/orders/file5.ts'])
    await frames()
    fitView.mockClear()
    view.rerender(map({ files: ['lib/orders/file4.ts', 'app/shop/file1.ts'] }))
    expect(found()).toEqual(['app/shop', 'lib/orders'])
    await waitFor(() => expect(fitView).toHaveBeenCalledOnce())

    // Nothing to show leaves the map as it is.
    view.rerender(map({ files: ['not/there.ts'] }))
    expect(found()).toEqual(['app/shop', 'lib/orders'])

    // A map that opens again does not go back to an old request.
    view.unmount()
    render(map(request))
    await frames()
    expect(cardIds()).toEqual(['app/shop', 'components/cart', 'lib/orders'])
  })

  it('keeps This change on when it already shows all the files to go to', async () => {
    const large = snapshot(largeGraph(['app/shop', 'components/cart', 'lib/orders'], 30))
    const files = ['app/shop/file1.ts', 'lib/orders/file4.ts']
    const runs = [runOf('run-1', files)]
    const view = render(canvas({ snapshot: large }, runs))
    await userEvent.setup().click(screen.getByRole('radio', { name: 'This change' }))
    view.rerender(canvas({ snapshot: large, reveal: { files } }, runs))
    expect(screen.getByRole('radio', { name: 'This change' })).toBeChecked()
    for (const path of files) {
      expect(article(path)).toHaveClass('map-card--found')
    }
  })

  it('keeps showing the same part of the map when the center changes size', async () => {
    const observers = new Map<Element, () => void>()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly notify: () => void) {}
        observe(element: Element): void {
          observers.set(element, () => this.notify())
        }
        unobserve(): void {}
        disconnect(): void {}
      }
    )
    try {
      const { container } = render(canvas())
      const flow = container.querySelector('.graph-canvas__flow')!
      const resize = (width: number): void => {
        Object.defineProperty(flow, 'clientWidth', { configurable: true, value: width })
        Object.defineProperty(flow, 'clientHeight', { configurable: true, value: 600 })
        act(() => observers.get(flow)!())
      }
      const zoom = (): string | null => screen.getByRole('button', { name: /^Zoom/ }).textContent
      // The first size is the one that the map starts with.
      resize(1000)
      const before = zoom()
      resize(500)
      expect(zoom()).toBe(`${Number.parseInt(before!) / 2}%`)
      resize(1000)
      expect(zoom()).toBe(before)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('takes a new graph, and starts anew for another project', async () => {
    const user = userEvent.setup()
    const run = runOf('run-1', [GREET])
    const { rerender } = render(canvas({}, [run]))
    await user.click(screen.getByRole('radio', { name: 'This change' }))
    const other = snapshot({ nodes: [moduleNode('lib/other.ts')], edges: [], groups: [] }, { root: '/work/other' })
    rerender(canvas({ snapshot: other }))
    expect(cardIds()).toEqual(['lib/other.ts'])
    expect(screen.getByRole('radio', { name: 'All files' })).toBeChecked()
    expect(screen.getByRole('navigation')).toHaveTextContent('other')
  })
})

describe('the actions for briefs', () => {
  const MISSING: NodeBrief = { status: 'missing', line: null }
  const FN = `fn:${GREET}::greet:0`
  const PAGE = 'app/page.tsx'
  const graph: Graph = { ...smallGraph(), groups: [{ id: 'cap:pages', kind: 'cap', label: 'Pages', parent: null }] }
  const briefsOf = (briefs: Record<string, NodeBrief>, change: Partial<BriefSnapshot> = {}): BriefSnapshot => ({
    root: ROOT,
    hostId: 'host-a',
    settled: true,
    briefs,
    marks: [],
    revision: 1,
    notices: [],
    ...change
  })
  const actions = (canAsk = true) => ({ canAsk, ask: vi.fn<BriefActions['ask']>(), confirm: vi.fn<BriefActions['confirm']>() })
  const withActions = (
    briefs: BriefSnapshot,
    briefActions: BriefActions,
    props: Partial<Props> = {},
    runs: AgentRunSnapshot[] = []
  ): ReactElement => canvas({ snapshot: snapshot(graph), briefs, briefActions, ...props }, runs)
  const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name })

  it('count the whole project, and ask for the one brief of the current card', () => {
    const does = actions()
    const page = { 'route:/': MISSING, [`file:${PAGE}`]: MISSING }
    const { rerender } = render(
      withActions(briefsOf({ ...page, 'cap:pages': MISSING, [`file:${GREET}`]: MISSING, [FN]: MISSING }), does)
    )
    // The route and its file have one brief.
    fireEvent.click(button('Ask agent to update 4 briefs'))
    expect(does.ask).toHaveBeenLastCalledWith(expect.arrayContaining(['cap:pages', FN]))
    expect(screen.queryByRole('button', { name: /this brief/ })).not.toBeInTheDocument()

    click(GREET)
    fireEvent.click(button('Ask agent for this brief'))
    expect(does.ask).toHaveBeenLastCalledWith([`file:${GREET}`])

    rerender(withActions(briefsOf({}), does))
    expect(screen.queryByRole('button', { name: /Ask agent/ })).not.toBeInTheDocument()
  })

  it('offer no request while git cannot say which files it ignores', () => {
    const stale = { [`file:${GREET}`]: { status: 'stale', line: 'Old' } } as const
    const { rerender } = render(withActions(briefsOf(stale, { ignoredUnknown: true }), actions()))
    click(GREET)
    expect(screen.queryByRole('button', { name: /Ask agent/ })).not.toBeInTheDocument()
    // This needs no agent.
    expect(button('Still correct')).toBeInTheDocument()
    rerender(withActions(briefsOf(stale), actions()))
    expect(button('Ask agent to update 1 brief')).toBeInTheDocument()
  })

  it('count only what is in the open folder', () => {
    const does = actions()
    const files = ['app/shop/file1.ts', 'lib/orders/file1.ts', 'lib/orders/file2.ts']
    const briefs = briefsOf(Object.fromEntries(files.map((path) => [`file:${path}`, MISSING])))
    const large = snapshot(largeGraph(['app/shop', 'components/cart', 'lib/orders'], 30))
    render(withActions(briefs, does, { snapshot: large }))
    expect(button('Ask agent to update 3 briefs')).toBeInTheDocument()
    click('lib/orders')
    fireEvent.click(button('Ask agent to update 2 briefs'))
    expect(does.ask.mock.lastCall?.[0]).not.toContain('file:app/shop/file1.ts')
  })

  it('count only what This change shows', async () => {
    const briefs = briefsOf({ 'cap:pages': MISSING, 'route:/about': MISSING, [FN]: MISSING })
    render(withActions(briefs, actions(), {}, [runOf('run-1', [GREET])]))
    expect(button('Ask agent to update 3 briefs')).toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('radio', { name: 'This change' }))
    expect(button('Ask agent to update 1 brief')).toBeInTheDocument()
  })

  it('put the current card first, also when the keyboard went there', async () => {
    const does = actions()
    const user = userEvent.setup()
    const missing = ['route:/', `file:${GREET}`, 'middleware:middleware.ts']
    render(withActions(briefsOf(Object.fromEntries(missing.map((id) => [id, MISSING]))), does))
    click(GREET)
    fireEvent.click(button('Ask agent to update 3 briefs'))
    expect(does.ask.mock.lastCall?.[0][0]).toBe(`file:${GREET}`)

    act(() => card('app/about/page.tsx').focus())
    await user.keyboard('{ArrowRight}')
    expect(card('middleware.ts')).toHaveFocus()
    // The keyboard leaves the card on its way to the button.
    act(() => button('Ask agent to update 3 briefs').focus())
    await user.keyboard('{Enter}')
    expect(does.ask.mock.lastCall?.[0][0]).toBe('middleware:middleware.ts')
  })

  it('know the card that Tab went to', async () => {
    const user = userEvent.setup()
    render(withActions(briefsOf({ [`file:${GREET}`]: MISSING }), actions()))
    for (let count = 0; count < 30 && document.activeElement !== card(GREET); count += 1) {
      await user.tab()
    }
    expect(card(GREET)).toHaveFocus()
    expect(button('Ask agent for this brief')).toBeInTheDocument()
  })

  it('count only what does not wait for Accept, and say when all of it does', () => {
    const briefs = briefsOf({ 'cap:pages': MISSING, [`file:${GREET}`]: MISSING })
    const does = actions()
    const pages = '.carbon/briefs/groups/cap/pages.json'
    const { rerender } = render(withActions(briefs, does, { waitingBriefs: new Set([pages]) }))
    expect(button('Ask agent to update 1 brief')).toBeInTheDocument()
    expect(screen.queryByText('Briefs wait for Accept')).not.toBeInTheDocument()

    rerender(withActions(briefs, does, { waitingBriefs: new Set([pages, `.carbon/briefs/files/${GREET}.json`]) }))
    expect(screen.getByText('Briefs wait for Accept')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Ask agent/ })).not.toBeInTheDocument()

    rerender(withActions(briefs, does))
    expect(button('Ask agent to update 2 briefs')).toBeInTheDocument()
  })

  it("offer Still correct for a stale line, also a person's and without an agent, but ask for neither", () => {
    const does = actions(false)
    const id = `file:${PAGE}`
    const mine: NodeBrief = { status: 'stale', line: 'My words', edited: true }
    const { rerender } = render(withActions(briefsOf({ [id]: mine }), does))
    click(PAGE)
    fireEvent.click(button('Still correct'))
    expect(does.confirm).toHaveBeenCalledExactlyOnceWith(id, 'My words')
    expect(screen.queryByRole('button', { name: /Ask agent/ })).not.toBeInTheDocument()

    rerender(withActions(briefsOf({ [id]: mine }), actions()))
    expect(screen.queryByRole('button', { name: /Ask agent/ })).not.toBeInTheDocument()
    rerender(withActions(briefsOf({ [id]: { ...mine, edited: undefined } }), actions()))
    expect(button('Ask agent to update this brief')).toBeEnabled()
  })

  it('wait while git changes the files', () => {
    render(withActions(briefsOf({ 'cap:pages': MISSING }, { settled: false }), actions()))
    expect(button('Ask agent to update 1 brief')).toBeDisabled()
  })
})
