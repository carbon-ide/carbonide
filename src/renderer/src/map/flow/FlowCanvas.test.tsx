import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Graph } from '../../../../shared/graph'
import type { BriefSnapshot } from '../../../../shared/ipc'
import { fileNode } from '../map.fixtures'
import { flowGraph, opens } from './flow.fixtures'
import { FlowCanvas } from './FlowCanvas'
import { PagePanel } from './PagePanel'

const { fitView, setCenter, setViewport, zoomIn, zoomOut } = vi.hoisted(() => ({
  fitView: vi.fn(async () => true),
  setCenter: vi.fn(async () => true),
  setViewport: vi.fn(async () => true),
  zoomIn: vi.fn(async () => true),
  zoomOut: vi.fn(async () => true)
}))
vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xyflow/react')>()
  return { ...actual, useReactFlow: () => ({ ...actual.useReactFlow(), fitView, setCenter, setViewport, zoomIn, zoomOut }) }
})
// The labels of lines measure themselves, which this DOM cannot do.
Object.assign(SVGElement.prototype, { getBBox: () => ({ x: 0, y: 0, width: 10, height: 10 }) })

const ROOT = '/work/shop'
const PAGES = ['/', '/login', '/shop', '/shop/[id]', '/old']

function shop(pages = PAGES): Graph {
  const graph = flowGraph(pages, {
    links: [
      opens('/', '/shop', '', { automatic: true, condition: 'signed-in' }),
      opens('/login', '/shop', 'Sign in'),
      opens('/shop', '/shop/[id]', 'a row'),
      opens('/shop/[id]', '/shop')
    ],
    paths: [['/'], ['/login'], ['/', '/shop'], ['/', '/shop', '/shop/[id]']],
    clicks: { '/shop': 0, '/shop/[id]': 1 },
    menus: [{ name: 'sidebar', pages: ['/shop'] }],
    areas: [{ name: '(app)', signInNeeded: true, to: '/login', pages: ['/shop', '/shop/[id]'] }]
  })
  graph.nodes.push(
    fileNode('conv:app/shop/loading.tsx', 'convention', 'app/shop/loading.tsx', 'loading /shop'),
    fileNode('conv:app/shop/error.tsx', 'convention', 'app/shop/error.tsx', 'error /shop'),
    fileNode('endpoint:/api/cart', 'endpoint', 'app/api/cart/route.ts', '/api/cart')
  )
  return graph
}

const BRIEFS: BriefSnapshot = {
  root: ROOT,
  hostId: 'host-a',
  settled: true,
  briefs: { 'route:/shop': { status: 'current', line: 'Everything that we sell' } },
  marks: [],
  revision: 1,
  notices: []
}

function canvas(props: Partial<ComponentProps<typeof FlowCanvas>> & { graph?: Graph } = {}): ReactElement {
  const { graph = shop(), ...others } = props
  return (
    <FlowCanvas
      snapshot={{ root: ROOT, generation: 1, hostId: 'host-a', graph, unreadable: [] }}
      briefs={BRIEFS}
      visible
      viewSwitch={null}
      target={null}
      onOpenFile={() => undefined}
      {...others}
    />
  )
}

const card = (address: string): HTMLElement =>
  [...document.querySelectorAll<HTMLElement>('[data-card]')].find(({ dataset }) => dataset.card === `route:${address}`)!
const frames = async (count = 6): Promise<void> => {
  for (let at = 0; at < count; at += 1) {
    await act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())))
  }
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the pages flow', () => {
  it('has a card for each page and for nothing else, with its brief and its other files', () => {
    render(canvas())
    expect(document.querySelectorAll('[data-card]')).toHaveLength(PAGES.length)
    expect(card('/shop').closest('article')).toHaveTextContent('/shopEverything that we sell+ error, loading')
    // Without a brief the line stays empty.
    expect(card('/login').closest('article')!.textContent).toBe('/login')
    expect(screen.getByText('(app) · sign in needed, else you go to /login')).toBeInTheDocument()
    expect(screen.getByText('sidebar')).toBeInTheDocument()
    expect(screen.getByText('in the sidebar')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset layout' })).not.toBeInTheDocument()
  })

  it('says to a screen reader what the card shows, and more than its place does', () => {
    render(canvas())
    expect(card('/shop')).toHaveAccessibleName(
      '/shop, page.tsx. Everything that we sell. Also has error, loading. (app) · sign in needed, else you go to /login. 3 links in, 1 link out'
    )
    expect(card('/old')).toHaveAccessibleName('/old, page.tsx. No link found. 0 links in, 0 links out')
  })

  it('draws right angles, labels without quotes, and dashes for what sends you on', () => {
    render(canvas())
    const paths = [...document.querySelectorAll('.flow-link .react-flow__edge-path')].map((path) => path.getAttribute('d')!)
    expect(paths.length).toBe(5)
    for (const path of paths) {
      const points = path.slice(1).split(' L').map((point) => point.split(',').map(Number) as [number, number])
      points.slice(1).forEach(([x, y], index) => expect(x === points[index]![0] || y === points[index]![1]).toBe(true))
    }
    expect(document.querySelectorAll('.flow-link--automatic')).toHaveLength(1)
    const labels = [...document.querySelectorAll('.flow-link__label')].map(({ textContent }) => textContent)
    expect(labels.sort()).toEqual(['Sign in', 'a row', 'if signed in'])
  })

  it('keeps its lines when the map measures the cards, as a browser does', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly report: (entries: Array<{ target: Element }>) => void) {}
        observe(target: Element): void {
          queueMicrotask(() => this.report([{ target }]))
        }
        unobserve(): void {}
        disconnect(): void {}
      }
    )
    vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
    // Not the size that the layout gave them, so the map looks for the ends of the lines again.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(201)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(75)
    render(canvas())
    await frames()
    expect(document.querySelectorAll('.flow-link .react-flow__edge-path')).toHaveLength(5)
  })

  it('opens a page with a click and with Enter', async () => {
    const onOpenFile = vi.fn()
    render(canvas({ onOpenFile }))
    fireEvent.click(card('/shop'))
    act(() => card('/login').focus())
    await userEvent.setup().keyboard('{Enter}')
    expect(onOpenFile.mock.calls).toEqual([['app/shop/page.tsx'], ['app/login/page.tsx']])
  })

  it('goes from card to card with the arrow keys, and zooms with the same keys as the files', async () => {
    render(canvas())
    await frames()
    fitView.mockClear()
    const user = userEvent.setup()
    act(() => card('/shop').focus())
    await user.keyboard('{ArrowRight}')
    expect(card('/shop/[id]')).toHaveFocus()
    await user.keyboard('{ArrowLeft}{Shift>}{ArrowRight}{/Shift}')
    expect(card('/shop')).toHaveFocus()
    await user.keyboard('+-0')
    await frames()
    expect([zoomIn, zoomOut, fitView].map((call) => call.mock.calls.length)).toEqual([1, 1, 1])
    // Nothing glides, with or without reduced motion.
    for (const [options] of [...fitView.mock.calls, ...zoomIn.mock.calls] as unknown as Array<[{ duration?: number }?]>) {
      expect(options?.duration).toBeUndefined()
    }
  })

  it('leaves the focus on the newest card when an older one is drawn late', async () => {
    render(canvas())
    await frames()
    const user = userEvent.setup()
    const late = card('/shop/[id]')
    act(() => card('/shop').focus())
    // As if it was off screen and not drawn yet.
    late.removeAttribute('data-card')
    await user.keyboard('{ArrowRight}')
    expect(card('/shop')).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    const newest = document.activeElement
    expect(newest).toHaveAttribute('data-card')
    expect(newest).not.toBe(card('/shop'))
    late.setAttribute('data-card', 'route:/shop/[id]')
    await frames()
    expect(newest).toHaveFocus()
  })

  it('finds pages by their address', async () => {
    render(canvas())
    await frames()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Find on the map' }))
    await user.keyboard('ID{Enter}')
    await frames()
    expect(card('/shop/[id]').closest('article')).toHaveClass('map-card--found')
    expect(setCenter).toHaveBeenCalledOnce()
    await user.keyboard('{Escape}')
    await frames()
    expect(card('/shop/[id]')).toHaveFocus()
  })

  it('goes to the page that the panel leads to', async () => {
    const { rerender } = render(canvas())
    await frames()
    rerender(canvas({ target: { page: 'route:/old' } }))
    await frames()
    expect(card('/old')).toHaveFocus()
  })

  it('waits with the whole map until it is on screen', async () => {
    const { rerender } = render(canvas({ visible: false }))
    await frames()
    expect(fitView).not.toHaveBeenCalled()
    rerender(canvas())
    await frames()
    expect(fitView).toHaveBeenCalledOnce()
  })

  it('follows a new page and keeps the card in the middle where it is', async () => {
    const { rerender } = render(canvas())
    await frames()
    fitView.mockClear()
    rerender(canvas({ graph: shop([...PAGES, '/new']) }))
    await frames()
    expect(card('/new')).toBeInTheDocument()
    expect(fitView).not.toHaveBeenCalled()
    // The first card stays in its place, so the view does too.
    expect(setViewport).not.toHaveBeenCalled()
    const wider = shop()
    wider.edges.push(opens('/login', '/shop', 'or go on with the account of your company'))
    wider.pageFlow!.areas = []
    rerender(canvas({ graph: wider }))
    await frames()
    expect(fitView).not.toHaveBeenCalled()
    // Without the area the first card stands 30 pixels higher, and the view follows it.
    expect(setViewport).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 30, zoom: 1 })
  })
})

describe('the page tab', () => {
  const panel = (graph: Graph) => {
    const calls = { onShowPage: vi.fn(), onOpenLine: vi.fn(), onShowFiles: vi.fn() }
    render(<PagePanel graph={graph} {...calls} />)
    return calls
  }

  it('has the facts of the project, and leads to pages, lines and files', () => {
    const graph = shop()
    const gap = { from: 'route:/shop', label: '', kind: 'push' as const, automatic: false, labelFrom: 'none' as const }
    graph.linkGaps!.unreadable = [{ ...gap, file: 'components/Menu.tsx', line: 48 }]
    graph.linkGaps!.noPage = [{ ...gap, file: 'lib/go.ts', line: 7, address: '/gone' }]
    const { onShowPage, onOpenLine, onShowFiles } = panel(graph)
    expect(screen.getByRole('heading', { name: '5 pages' })).toBeInTheDocument()
    expect(screen.getByText('Every page with a way from the start is within 1 click of it.')).toBeInTheDocument()
    expect(screen.getByText(/Links between features show only when a page is selected/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '/old' }))
    fireEvent.click(screen.getByRole('button', { name: 'components/Menu.tsx:48' }))
    fireEvent.click(screen.getByRole('button', { name: '/gonelib/go.ts:7' }))
    expect(within(screen.getByRole('heading', { name: '5 pages' }).parentElement!).getByText(/1 API route\./)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show in Files' }))
    expect(onShowPage.mock.calls).toEqual([['route:/old']])
    expect(onOpenLine.mock.calls).toEqual([['components/Menu.tsx', 48], ['lib/go.ts', 7]])
    expect(onShowFiles).toHaveBeenCalledOnce()
    expect(document.body.textContent).not.toMatch(/unreachable/i)
  })

  it('lists pages with a link but no way from the start on their own, and no error pages', () => {
    const graph = flowGraph(['/', '/404', '/admin', '/admin/users', '/shop'], {
      links: [opens('/', '/shop'), opens('/admin', '/admin/users')],
      paths: [['/'], ['/', '/shop']],
      clicks: { '/shop': 1 }
    })
    graph.linkGaps!.withoutLink = ['route:/admin']
    panel(graph)
    const listBelow = (name: string) => screen.getByRole('heading', { name }).nextElementSibling!.textContent
    expect(listBelow('No way from the start found')).toBe('/admin/users')
    expect(listBelow('No link found')).toBe('/admin')
    expect(screen.queryByText('/404')).not.toBeInTheDocument()
    // The linked page without a way is not among those that the sentence counts.
    expect(screen.getByText('Every page with a way from the start is within 1 click of it.')).toBeInTheDocument()
  })

  it('says when you are sent on without a click', () => {
    panel(
      flowGraph(['/', '/shop'], {
        links: [opens('/', '/shop', '', { automatic: true })],
        paths: [['/'], ['/', '/shop']],
        clicks: { '/shop': 0 }
      })
    )
    expect(screen.getByText('You are sent to every page with a way from the start without a click.')).toBeInTheDocument()
  })

  it('says in one line when there is nothing to list', () => {
    const graph = flowGraph(['/', '/404'], { paths: [['/']] })
    graph.linkGaps!.withoutLink = []
    panel(graph)
    expect(screen.getByRole('heading', { name: '2 pages' })).toBeInTheDocument()
    expect(screen.getByText('No links from the start to another page were found.')).toBeInTheDocument()
    expect(screen.getByText('A way from the start was found to every page.')).toBeInTheDocument()
    expect(screen.getByText('Every link could be read.')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
