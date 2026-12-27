import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OnNodeDrag } from '@xyflow/react'
import type { NodeBrief } from '../../shared/briefs'
import type { BriefSnapshot, GraphSnapshot, LayoutFile } from '../../shared/ipc'
import { GraphCanvas, type BriefActions } from './GraphCanvas'
import type { CarbonFlowNode } from './CarbonNode'

let dragStop: OnNodeDrag<CarbonFlowNode> | undefined
let flowNodes: CarbonFlowNode[] | undefined
const { fitView } = vi.hoisted(() => ({ fitView: vi.fn(async () => true) }))

vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xyflow/react')>()
  return {
    ...actual,
    useReactFlow: () => ({ ...actual.useReactFlow(), fitView }),
    ReactFlow: (props: Parameters<typeof actual.ReactFlow>[0]) => {
      dragStop = props.onNodeDragStop as OnNodeDrag<CarbonFlowNode> | undefined
      flowNodes = props.nodes as CarbonFlowNode[] | undefined
      return <actual.ReactFlow {...props} />
    }
  }
})

const SNAPSHOT: GraphSnapshot = {
  root: '/tmp/mini-next',
  generation: 1,
  hostId: 'host-a',
  graph: {
    nodes: [
      {
        id: 'layout:app/layout.tsx',
        kind: 'layout',
        role: '',
        label: 'layout /',
        file: 'app/layout.tsx',
        snippet: '',
        badges: ['server'],
        parent: null,
        showOnApp: true,
        group: 'feat:pages:(root)',
        doc: null,
        symbol: null
      },
      {
        id: 'route:/',
        kind: 'route',
        role: '',
        label: '/',
        file: 'app/page.tsx',
        snippet: '',
        badges: ['server'],
        parent: null,
        showOnApp: true,
        group: 'feat:pages:(root)',
        doc: null,
        symbol: null
      },
      {
        id: 'endpoint:/api/hello',
        kind: 'endpoint',
        role: '',
        label: '/api/hello',
        file: 'app/api/hello/route.ts',
        snippet: '',
        badges: ['GET'],
        parent: null,
        showOnApp: true,
        group: 'feat:api:hello',
        doc: null,
        symbol: null
      },
      {
        id: 'file:lib/greet.ts',
        kind: 'module',
        role: '',
        label: 'greet.ts',
        file: 'lib/greet.ts',
        snippet: '',
        badges: ['server'],
        parent: null,
        showOnApp: true,
        group: 'feat:shared:lib',
        doc: null,
        symbol: null
      },
      {
        id: 'fn:app/page.tsx::Page:0',
        kind: 'function',
        role: '',
        label: 'Page',
        file: 'app/page.tsx',
        snippet: 'export default function Page()',
        badges: [],
        parent: 'file:app/page.tsx',
        showOnApp: false,
        group: null,
        doc: null,
        symbol: 'Page'
      }
    ],
    edges: [],
    groups: [
      { id: 'cap:pages', kind: 'cap', label: 'Pages', parent: null },
      { id: 'feat:pages:(root)', kind: 'feat', label: '(root)', parent: 'cap:pages' },
      { id: 'cap:api', kind: 'cap', label: 'API', parent: null },
      { id: 'feat:api:hello', kind: 'feat', label: 'hello', parent: 'cap:api' },
      { id: 'cap:shared', kind: 'cap', label: 'Shared', parent: null },
      { id: 'feat:shared:lib', kind: 'feat', label: 'lib', parent: 'cap:shared' }
    ]
  },
  unreadable: []
}

const LAYOUT: LayoutFile = { version: 4, canvases: {} }

describe('GraphCanvas', () => {
  beforeEach(() => {
    dragStop = undefined
    flowNodes = undefined
  })

  it('keeps the next stop on the canvas after a capability click', async () => {
    const onLayoutChange = vi.fn()
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={onLayoutChange} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    expect(screen.getByText('API')).toBeInTheDocument()
    expect(screen.getByText('Shared')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Pages'))

    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })
    expect(screen.queryByText('Pages')).toBeInTheDocument()
    expect(screen.queryByText('API')).not.toBeInTheDocument()
    expect(onLayoutChange).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Reset layout' })).toBeDisabled()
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
      const { container } = render(<GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={vi.fn()} />)
      await screen.findByText('Pages')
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

  it('waits until its tab is shown before it fits the view', async () => {
    const frames = async (): Promise<void> => {
      for (let count = 0; count < 4; count += 1) {
        await act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())))
      }
    }
    const canvas = (visible: boolean): ReactElement => (
      <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} visible={visible} onLayoutChange={vi.fn()} />
    )
    fitView.mockClear()
    const { rerender } = render(canvas(false))
    await screen.findByText('Pages')
    await frames()
    expect(fitView).not.toHaveBeenCalled()

    rerender(canvas(true))
    await waitFor(() => expect(fitView).toHaveBeenCalledOnce())
    // A view that was fitted stays as the user left it.
    rerender(canvas(false))
    rerender(canvas(true))
    await frames()
    expect(fitView).toHaveBeenCalledOnce()
  })

  it('returns to capabilities from the App breadcrumb', async () => {
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('Pages'))
    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'App' }))
    await waitFor(() => {
      expect(screen.getByText('API')).toBeInTheDocument()
    })
    expect(screen.getByText('Shared')).toBeInTheDocument()
    expect(screen.queryByText('(root)')).not.toBeInTheDocument()
  })

  it('does not save layout on open, drill, jump, or a plain refresh of the same graph', async () => {
    const onLayoutChange = vi.fn()
    const { rerender } = render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={onLayoutChange} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('Pages'))
    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'App' }))
    await waitFor(() => {
      expect(screen.getByText('API')).toBeInTheDocument()
    })
    rerender(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          snapshot={{ ...SNAPSHOT, generation: 2 }}
          layout={LAYOUT}
          onLayoutChange={onLayoutChange}
        />
      </div>
    )
    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    expect(onLayoutChange).not.toHaveBeenCalled()
  })

  it('jumps back to Pages features from the Pages breadcrumb', async () => {
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('Pages'))
    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('(root)'))
    await waitFor(() => {
      expect(screen.getByText('/')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Pages' }))
    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })
    expect(screen.queryByText('/')).not.toBeInTheDocument()
    expect(screen.queryByText('layout /')).not.toBeInTheDocument()
  })

  it('drills on Enter from a focused node card', async () => {
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    const pages = screen.getByRole('button', { name: /Pages/ })
    pages.focus()
    fireEvent.keyDown(pages, { key: 'Enter' })
    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })
    expect(screen.queryByText('API')).not.toBeInTheDocument()
  })

  it('saves only the dragged card and rounds a fractional drop', async () => {
    const onLayoutChange = vi.fn()
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={onLayoutChange} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    expect(dragStop).toBeTypeOf('function')
    act(() => {
      dragStop?.(
        {} as never,
        { id: 'cap:pages', position: { x: 40.6, y: 80.2 } } as CarbonFlowNode,
        []
      )
    })

    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', { 'cap:pages': [41, 80] })
    })
    expect(onLayoutChange).toHaveBeenCalledTimes(1)
  })

  it('saves every card moved by one drag', async () => {
    const onLayoutChange = vi.fn()
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={onLayoutChange} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    const pages = { id: 'cap:pages', position: { x: 40, y: 80 } } as CarbonFlowNode
    const api = { id: 'cap:api', position: { x: 12.4, y: 24.6 } } as CarbonFlowNode
    act(() => {
      dragStop?.({} as never, pages, [pages, api])
    })

    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', {
        'cap:pages': [40, 80],
        'cap:api': [12, 25]
      })
    })
    expect(onLayoutChange).toHaveBeenCalledTimes(1)
  })

  it('keeps a drag made while Reset layout is still saving', async () => {
    const pending: Array<(error: Error) => void> = []
    const onLayoutChange = vi.fn().mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          pending.push(reject)
        })
    )
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          snapshot={SNAPSHOT}
          layout={{ version: 4, canvases: { app: { 'cap:pages': [40, 80] } } }}
          onLayoutChange={onLayoutChange}
        />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset layout' })).toBeEnabled()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }))
    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', {})
    })

    act(() => {
      dragStop?.(
        {} as never,
        { id: 'cap:pages', position: { x: 12, y: 24 } } as CarbonFlowNode,
        []
      )
    })
    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', { 'cap:pages': [12, 24] })
    })

    pending[0]?.(new Error('The layout could not be saved.'))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset layout' })).toBeEnabled()
    })
    const pages = document.querySelector('.react-flow__node[data-id="cap:pages"]')
    expect(pages?.getAttribute('style') ?? '').toContain('translate(12px,24px)')
  })

  it('puts moved cards back on their defaults when Reset layout is saved', async () => {
    const onLayoutChange = vi.fn().mockResolvedValue(undefined)
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          snapshot={SNAPSHOT}
          layout={{ version: 4, canvases: { app: { 'cap:pages': [40, 80] } } }}
          onLayoutChange={onLayoutChange}
        />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset layout' })).toBeEnabled()
    })
    const moved = document.querySelector('.react-flow__node[data-id="cap:pages"]')
    expect(moved?.getAttribute('style') ?? '').toContain('translate(40px,80px)')

    fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }))
    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', {})
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset layout' })).toBeDisabled()
    })
    const pages = document.querySelector('.react-flow__node[data-id="cap:pages"]')
    expect(pages?.getAttribute('style') ?? '').toContain('translate(0px,130px)')
  })

  it('draws a moved card above the card whose default slot it covers', async () => {
    const layout: LayoutFile = { version: 4, canvases: { app: { 'cap:api': [0, 130] } } }
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={layout} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('API')).toBeInTheDocument()
    })
    const ids = flowNodes?.map((node) => node.id) ?? []
    const api = flowNodes?.find((node) => node.id === 'cap:api')
    const pages = flowNodes?.find((node) => node.id === 'cap:pages')
    expect(ids.at(-1)).toBe('cap:api')
    expect(api?.zIndex).toBeGreaterThan(pages?.zIndex ?? 0)
    expect(api?.position).toEqual({ x: 0, y: 130 })
    expect(pages?.position).toEqual({ x: 0, y: 130 })
  })

  it('reloads saved positions only when the layout epoch changes', async () => {
    const saved: LayoutFile = { version: 4, canvases: { app: { 'cap:pages': [40, 80] } } }
    const canvas = (layout: LayoutFile, layoutEpoch: number) => (
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          snapshot={SNAPSHOT}
          layout={layout}
          layoutEpoch={layoutEpoch}
          onLayoutChange={vi.fn()}
        />
      </div>
    )
    const pagesStyle = () =>
      document.querySelector('.react-flow__node[data-id="cap:pages"]')?.getAttribute('style') ?? ''

    const { rerender } = render(canvas(LAYOUT, 1))
    await waitFor(() => {
      expect(pagesStyle()).toContain('translate(0px,130px)')
    })

    rerender(canvas(saved, 1))
    expect(pagesStyle()).toContain('translate(0px,130px)')

    rerender(canvas(saved, 2))
    await waitFor(() => {
      expect(pagesStyle()).toContain('translate(40px,80px)')
    })
  })

  it('puts moved cards back when Reset layout cannot be saved', async () => {
    const onLayoutChange = vi.fn().mockRejectedValue(new Error('The layout could not be saved.'))
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          snapshot={SNAPSHOT}
          layout={{ version: 4, canvases: { app: { 'cap:pages': [40, 80] } } }}
          onLayoutChange={onLayoutChange}
        />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset layout' })).toBeEnabled()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }))
    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', {})
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset layout' })).toBeEnabled()
    })
    await waitFor(() => {
      const pages = document.querySelector('.react-flow__node[data-id="cap:pages"]')
      expect(pages?.getAttribute('style') ?? '').toContain('translate(40px,80px)')
    })
  })

  it('adopts a replacement graph when the host lifetime changes at the same generation', async () => {
    const { rerender } = render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })

    const replacement: GraphSnapshot = {
      ...SNAPSHOT,
      hostId: 'host-b',
      graph: {
        nodes: SNAPSHOT.graph.nodes.filter((node) => node.kind !== 'endpoint'),
        edges: [],
        groups: SNAPSHOT.graph.groups
      }
    }
    rerender(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={replacement} layout={LAYOUT} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.queryByText('API')).not.toBeInTheDocument()
    })
    expect(screen.getByText('Pages')).toBeInTheDocument()
  })
})

describe('briefs on cards', () => {
  const PAGE = 'fn:app/page.tsx::Page:0'

  function briefsOf(briefs: Record<string, NodeBrief>, marks: string[] = []): BriefSnapshot {
    return { root: SNAPSHOT.root, hostId: 'host-a', settled: true, briefs, marks, revision: 1, notices: [] }
  }

  function graphWithDoc(doc: string | null): GraphSnapshot {
    const nodes = SNAPSHOT.graph.nodes.map((node) => (node.id === PAGE ? { ...node, doc } : node))
    nodes.push({ ...nodes[1]!, id: 'file:app/page.tsx', kind: 'module', label: 'page.tsx', showOnApp: false, group: null })
    return { ...SNAPSHOT, graph: { ...SNAPSHOT.graph, nodes } }
  }

  const canvas = (briefs: BriefSnapshot | null, snapshot = SNAPSHOT, onLayoutChange = vi.fn()) => (
    <div style={{ width: 800, height: 600 }}>
      <GraphCanvas snapshot={snapshot} briefs={briefs} layout={LAYOUT} onLayoutChange={onLayoutChange} />
    </div>
  )
  const card = (id: string): HTMLElement => {
    const found = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)
    if (!found) {
      throw new Error(`No card for ${id}`)
    }
    return found
  }
  const line = (id: string): Element | null => card(id).querySelector('.graph-canvas__line')

  /** Goes from the app to the function in `app/page.tsx`. */
  async function openPageFile(): Promise<void> {
    for (const label of ['Pages', '(root)', '/']) {
      fireEvent.click(await screen.findByText(label))
    }
    await waitFor(() => expect(card(PAGE)).toBeInTheDocument())
  }

  it('shows the brief, else the doc comment, else the snippet', async () => {
    const documented = graphWithDoc('Renders the home page.')
    const brief = briefsOf({ [PAGE]: { status: 'current', line: 'The home page' } })
    const missing = briefsOf({ [PAGE]: { status: 'missing', line: null } })
    const { rerender } = render(canvas(brief, documented))
    await openPageFile()
    expect(line(PAGE)).toHaveTextContent('The home page')
    expect(line(PAGE)).toHaveClass('graph-canvas__line--text')
    expect(screen.getByTitle('The home page')).toContainElement(line(PAGE) as HTMLElement)
    expect(card(PAGE)).not.toHaveTextContent('Renders the home page.')

    rerender(canvas(missing, documented))
    expect(line(PAGE)).toHaveTextContent('Renders the home page.')
    expect(line(PAGE)).toHaveClass('graph-canvas__line--text')
    expect(card(PAGE)).not.toHaveTextContent('No brief')

    rerender(canvas(missing, { ...graphWithDoc(null), generation: 2 }))
    expect(line(PAGE)).toHaveTextContent('export default function Page()')
    expect(line(PAGE)).toHaveClass('graph-canvas__line--code')
  })

  it('draws the map first, then changes only the affected card and no position', async () => {
    const onLayoutChange = vi.fn()
    const { rerender } = render(canvas(null, SNAPSHOT, onLayoutChange))
    await waitFor(() => expect(line('cap:pages')).toHaveTextContent('2 items'))
    const before = new Map(flowNodes?.map((node) => [node.id, node]))
    const styles = [...document.querySelectorAll('.react-flow__node')].map((node) => node.getAttribute('style'))

    const brief: NodeBrief = { status: 'stale', line: 'Every page' }
    for (const marks of [[], ['cap:pages']]) {
      rerender(canvas(briefsOf({ 'cap:pages': brief, 'cap:api': { status: 'missing', line: null } }, marks), SNAPSHOT, onLayoutChange))
      expect(line('cap:pages')).toHaveTextContent('Every page')
      expect(card('cap:pages').textContent?.includes('Brief out of date')).toBe(marks.length > 0)
      for (const node of flowNodes ?? []) {
        expect(node === before.get(node.id)).toBe(node.id !== 'cap:pages')
        expect(node.position).toEqual(before.get(node.id)?.position)
      }
    }
    expect([...document.querySelectorAll('.react-flow__node')].map((node) => node.getAttribute('style'))).toEqual(styles)
    expect(onLayoutChange).not.toHaveBeenCalled()
  })

  it('names the mark on the card that takes keyboard focus, and drops it with the update', async () => {
    const stale = briefsOf(
      { 'cap:pages': { status: 'stale', line: 'Every page' }, 'cap:api': { status: 'missing', line: null } },
      ['cap:api', 'cap:pages']
    )
    const { rerender } = render(canvas(stale))
    const pages = await screen.findByRole('button', { name: /Pages.*Every page Brief out of date$/ })
    expect(pages).toHaveAttribute('tabindex', '0')
    expect(screen.getByRole('button', { name: /API.*1 item No brief$/ })).toHaveAttribute('tabindex', '0')

    rerender(canvas(briefsOf({ 'cap:pages': { status: 'current', line: 'All the pages' } })))
    expect(screen.getByRole('button', { name: /Pages.*All the pages$/ })).toBeInTheDocument()
    expect(screen.queryByText('Brief out of date')).not.toBeInTheDocument()
    expect(screen.queryByText('No brief')).not.toBeInTheDocument()
  })

  it('shows markup in a brief as characters', async () => {
    const markup = '<img src=x onerror=alert(1)> & <b>bold</b>'
    render(canvas(briefsOf({ 'cap:pages': { status: 'current', line: markup } })))
    await waitFor(() => expect(line('cap:pages')?.textContent).toBe(markup))
    expect(card('cap:pages').querySelector('img, b')).toBeNull()
  })

  describe('actions', () => {
    const MISSING: NodeBrief = { status: 'missing', line: null }
    const actions = (canAsk = true) => ({ canAsk, ask: vi.fn<BriefActions['ask']>(), confirm: vi.fn<BriefActions['confirm']>() })
    const withActions = (briefs: BriefSnapshot, briefActions: BriefActions, waiting?: ReadonlySet<string>) => (
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          snapshot={graphWithDoc(null)}
          briefs={briefs}
          waitingBriefs={waiting}
          briefActions={briefActions}
          layout={LAYOUT}
          onLayoutChange={vi.fn()}
        />
      </div>
    )

    it('counts the whole project on the app canvas, and only what is there on another one', async () => {
      const does = actions()
      const page = { 'route:/': MISSING, 'file:app/page.tsx': MISSING, [PAGE]: MISSING }
      const { rerender } = render(withActions(briefsOf({ ...page, 'cap:api': MISSING, 'file:lib/greet.ts': MISSING }), does))
      // The route and its file have one brief.
      fireEvent.click(await screen.findByRole('button', { name: 'Ask agent to update 4 briefs' }))
      expect(does.ask).toHaveBeenLastCalledWith(expect.arrayContaining(['cap:api', PAGE]))
      expect(screen.queryByRole('button', { name: /this brief/ })).not.toBeInTheDocument()

      await openPageFile()
      expect(screen.getByRole('button', { name: 'Ask agent to update 2 briefs' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Ask agent for this brief' }))
      expect(does.ask).toHaveBeenLastCalledWith(['file:app/page.tsx'])

      rerender(withActions(briefsOf({}), does))
      expect(screen.queryByRole('button', { name: /Ask agent/ })).not.toBeInTheDocument()
    })

    it('puts the focused card first', async () => {
      const does = actions()
      render(withActions(briefsOf({ [PAGE]: MISSING }), does))
      await openPageFile()
      fireEvent.click(screen.getByText('Page'))
      fireEvent.click(await screen.findByRole('button', { name: 'Ask agent to update 1 brief' }))
      expect(does.ask.mock.lastCall?.[0][0]).toBe(PAGE)
    })

    it('counts only what does not wait for Accept, and says when all of it does', async () => {
      const briefs = briefsOf({ 'cap:pages': MISSING, 'file:lib/greet.ts': MISSING })
      const does = actions()
      const pages = '.carbon/briefs/groups/cap/pages.json'
      const { rerender } = render(withActions(briefs, does, new Set([pages])))
      expect(await screen.findByRole('button', { name: 'Ask agent to update 1 brief' })).toBeInTheDocument()
      expect(screen.queryByText('Briefs wait for Accept')).not.toBeInTheDocument()

      rerender(withActions(briefs, does, new Set([pages, '.carbon/briefs/files/lib/greet.ts.json'])))
      expect(screen.getByText('Briefs wait for Accept')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Ask agent/ })).not.toBeInTheDocument()

      rerender(withActions(briefs, does))
      expect(screen.getByRole('button', { name: 'Ask agent to update 2 briefs' })).toBeInTheDocument()
    })

    it("offers Still correct for a stale line, also a person's and without an agent, but asks for neither", async () => {
      const does = actions(false)
      const mine: NodeBrief = { status: 'stale', line: 'My words', edited: true }
      const { rerender } = render(withActions(briefsOf({ 'file:app/page.tsx': mine }), does))
      await openPageFile()
      fireEvent.click(screen.getByRole('button', { name: 'Still correct' }))
      expect(does.confirm).toHaveBeenCalledExactlyOnceWith('file:app/page.tsx', 'My words')
      expect(screen.queryByRole('button', { name: /Ask agent/ })).not.toBeInTheDocument()

      rerender(withActions(briefsOf({ 'file:app/page.tsx': mine }), actions()))
      expect(screen.queryByRole('button', { name: /Ask agent/ })).not.toBeInTheDocument()
      rerender(withActions(briefsOf({ 'file:app/page.tsx': { ...mine, edited: undefined } }), actions()))
      expect(screen.getByRole('button', { name: 'Ask agent to update this brief' })).toBeEnabled()
    })

    it('waits while git changes the files', async () => {
      render(withActions({ ...briefsOf({ 'cap:pages': MISSING }), settled: false }, actions()))
      expect(await screen.findByRole('button', { name: 'Ask agent to update 1 brief' })).toBeDisabled()
    })
  })

  it('adds no strip and no longer text for a focused node', async () => {
    const briefs = briefsOf({
      'route:/': { status: 'current', line: 'The home page' },
      'file:app/page.tsx': { status: 'current', line: 'The home page' },
      [PAGE]: { status: 'current', line: 'Draws the home page' }
    })
    render(canvas(briefs, graphWithDoc('Renders the home page and everything on it.')))
    await openPageFile()
    fireEvent.click(screen.getByText('Page'))
    await waitFor(() => expect(screen.getByRole('navigation')).toHaveTextContent(/Page$/))

    const areas = [...(document.querySelector('.graph-canvas')?.children ?? [])].map((area) => area.className)
    expect(areas).toEqual(['graph-canvas__crumbs', 'graph-canvas__flow'])
    expect(document.querySelector('.graph-canvas__crumbs')).not.toHaveTextContent(/home page/)
    expect(screen.queryByText(/everything on it/)).not.toBeInTheDocument()
    for (const shown of screen.queryAllByText(/home page/)) {
      expect(shown).toHaveClass('graph-canvas__line')
    }
  })
})
