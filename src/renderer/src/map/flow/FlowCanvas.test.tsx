import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ComponentProps, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Graph } from '../../../../shared/graph'
import type { BriefSnapshot } from '../../../../shared/ipc'
import { FLOW_OVERVIEW } from '../../mapView'
import { fileNode } from '../map.fixtures'
import { flowGraph, opens, SHOP_DATA, shopCode } from './flow.fixtures'
import { MIN_CARD } from './cardText'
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

const shopWithCode = (): Graph => {
  const graph = shop()
  return { ...graph, nodes: [...graph.nodes, ...shopCode()] }
}

type CanvasProps = Partial<ComponentProps<typeof FlowCanvas>> & { graph?: Graph }
const onSelect = vi.fn()

/** Keeps the selection like the window does. */
function Canvas({ graph = shop(), selected: first = null, ...others }: CanvasProps): ReactElement {
  const [selected, setSelected] = useState(first)
  return (
    <FlowCanvas
      snapshot={{ root: ROOT, generation: 1, hostId: 'host-a', graph, unreadable: [] }}
      briefs={BRIEFS}
      visible
      viewSwitch={null}
      target={null}
      selected={selected}
      onSelect={(page) => {
        onSelect(page)
        setSelected(page)
      }}
      onOpenFile={() => undefined}
      onOpenLine={() => undefined}
      readFile={async () => null}
      {...others}
    />
  )
}
const canvas = (props: CanvasProps = {}): ReactElement => <Canvas {...props} />
const selectedCards = (): string[] =>
  [...document.querySelectorAll<HTMLElement>('[data-card][aria-pressed="true"]')].map(({ dataset }) => dataset.card!)
const withPart = (part: string): string[] =>
  [...document.querySelectorAll<HTMLElement>(`.page-card--${part} [data-card]`)].map(({ dataset }) => dataset.card!.slice(6)).sort()
const status = (): string => screen.getByRole('status', { name: 'Selected page' }).textContent!

/** A card inside a page, by its name. The first card stands for what is open. */
const part = (name: string, isOpen = false): HTMLElement =>
  [...document.querySelectorAll<HTMLElement>('[data-card]')].filter((own) => own.querySelector('.map-card__name')?.textContent === name).at(isOpen ? 0 : -1)!
/** The first click selects a page or lights up the path of a part, and the next one opens it. */
function openCard(head: () => HTMLElement): void {
  fireEvent.click(head())
  if (head()?.closest('.page-card--selected')) {
    fireEvent.click(head())
  }
}
const crumbs = (): string[] =>
  [...screen.getByRole('navigation', { name: 'Breadcrumb' }).querySelectorAll('.ui-breadcrumbs__item')].map(({ textContent }) => textContent!)
const card = (address: string): HTMLElement =>
  [...document.querySelectorAll<HTMLElement>('[data-card]')].find(({ dataset }) => dataset.card === `route:${address}`)!
const frames = async (count = 6): Promise<void> => {
  for (let at = 0; at < count; at += 1) {
    await act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())))
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  // The map reads its zoom from this when an opened card takes the place of another one.
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
})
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
    // Not the size that the layout gave them, so the map looks for the ends of the lines again.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(201)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(75)
    render(canvas())
    await frames()
    expect(document.querySelectorAll('.flow-link .react-flow__edge-path')).toHaveLength(5)
  })

  it('selects a page with one click, opens it with the next, and its file with its button', () => {
    const onOpenFile = vi.fn()
    render(canvas({ onOpenFile }))
    const head = card('/shop')
    fireEvent.click(head, { detail: 1 })
    expect(selectedCards()).toEqual(['route:/shop'])
    expect(head).toHaveFocus()
    expect(onOpenFile).not.toHaveBeenCalled()
    // A page without parts has only its file to open.
    fireEvent.click(head, { detail: 2 })
    expect(onOpenFile.mock.calls).toEqual([['app/shop/page.tsx']])
    expect(selectedCards()).toEqual(['route:/shop'])
    fireEvent.click(screen.getByRole('button', { name: 'Open file of /shop' }))
    expect(onOpenFile.mock.calls).toEqual([['app/shop/page.tsx'], ['app/shop/page.tsx']])
    expect(onSelect.mock.calls).toEqual([['route:/shop']])
    expect(setCenter).not.toHaveBeenCalled()
  })

  it('opens what is inside a page with Enter, and its file with the button', async () => {
    const onOpenFile = vi.fn()
    render(canvas({ graph: shopWithCode(), onOpenFile, selected: 'route:/shop' }))
    await frames()
    fireEvent.click(screen.getByRole('button', { name: 'Open file of /shop' }))
    expect(onOpenFile.mock.calls).toEqual([['app/shop/page.tsx']])
    expect(crumbs()).toEqual(['shop', 'app', 'pages'])
    act(() => card('/shop').focus())
    await userEvent.setup().keyboard('{Enter}')
    expect(crumbs()).toEqual(['pages', '/shop'])
    expect(onOpenFile).toHaveBeenCalledOnce()
  })

  it('opens no file while Enter is held down on a page', async () => {
    const onOpenFile = vi.fn()
    render(canvas({ graph: shopWithCode(), onOpenFile }))
    await frames()
    act(() => card('/shop').focus())
    fireEvent.keyDown(card('/shop'), { key: 'Enter' })
    await frames()
    expect(crumbs()).toEqual(['pages', '/shop'])
    expect(card('/shop')).toHaveFocus()
    // The browser makes a click of every Enter that nobody took, also of a repeated one.
    expect(fireEvent.keyDown(card('/shop'), { key: 'Enter', repeat: true })).toBe(false)
    expect(fireEvent.keyDown(card('/shop'), { key: 'Enter' })).toBe(true)
    expect(onOpenFile).not.toHaveBeenCalled()
  })

  it('selects with Space, opens with Enter, and clears with Escape', async () => {
    const onOpenFile = vi.fn()
    render(canvas({ onOpenFile }))
    await frames()
    const user = userEvent.setup()
    act(() => card('/shop').focus())
    await user.keyboard('{Enter}')
    expect(onOpenFile.mock.calls).toEqual([['app/shop/page.tsx']])
    expect(selectedCards()).toEqual([])
    expect(status()).toBe('')
    await user.keyboard(' ')
    expect(selectedCards()).toEqual(['route:/shop'])
    expect(status()).toBe('/shop selected. 1 step leads there.')
    await user.keyboard('{ArrowRight} ')
    expect(selectedCards()).toEqual(['route:/shop/[id]'])
    expect(status()).toBe('/shop/[id] selected. 2 steps lead there.')
    // Its button goes away with the selection, and the keyboard stays on the card.
    await user.tab()
    expect(screen.getByRole('button', { name: 'Open file of /shop/[id]' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(selectedCards()).toEqual([])
    expect(card('/shop/[id]')).toHaveFocus()
    expect(status()).toBe('No page is selected.')
    expect(onOpenFile).toHaveBeenCalledOnce()
  })

  it('clears with a click on the empty map, which keeps the keyboard', () => {
    render(canvas({ selected: 'route:/shop' }))
    fireEvent.click(document.querySelector('.react-flow__pane')!)
    expect(selectedCards()).toEqual([])
    expect(document.querySelector('.graph-canvas')).toHaveFocus()
  })

  it('lights up the way to the page, keeps its other links readable, and dims the rest', () => {
    render(canvas({ graph: shop([...PAGES, '/help']), selected: 'route:/shop/[id]' }))
    expect(withPart('selected')).toEqual(['/shop/[id]'])
    expect(withPart('way')).toEqual(['/', '/shop'])
    expect(withPart('dim')).toEqual(['/help', '/login', '/old'])
    expect(document.querySelector('.flow-bar')).toHaveClass('flow-bar--dim')
    expect(document.querySelectorAll('.flow-link--way')).toHaveLength(2)
    expect(document.querySelectorAll('.flow-link--near')).toHaveLength(1)
    // The words of dim lines are hidden.
    const labels = [...document.querySelectorAll('.flow-link__label')].map(({ textContent }) => textContent)
    expect(labels.sort()).toEqual(['a row', 'if signed in'])
    expect(document.querySelectorAll('.map-overview__card--way')).toHaveLength(2)
    expect(document.querySelectorAll('.map-overview__card--selected')).toHaveLength(1)
  })

  it('also lights up where the page leads, over more than one link', () => {
    const graph = shop([...PAGES, '/shop/[id]/edit'])
    graph.edges.push(opens('/shop/[id]', '/shop/[id]/edit', 'Edit'))
    graph.pageFlow!.distances.push({
      page: 'route:/shop/[id]/edit',
      clicks: 2,
      path: ['route:/', 'route:/shop', 'route:/shop/[id]', 'route:/shop/[id]/edit']
    })
    render(canvas({ graph, selected: 'route:/shop' }))
    expect(withPart('way')).toEqual(['/'])
    expect(withPart('dim')).toEqual(['/old'])
    expect(screen.getByText('Edit')).toHaveClass('flow-link__label--lit')
  })

  it('lights up a page without a path alone', () => {
    render(canvas({ selected: 'route:/old' }))
    expect(withPart('selected')).toEqual(['/old'])
    expect(withPart('way')).toEqual([])
    expect(withPart('dim')).toEqual(['/', '/login', '/shop', '/shop/[id]'])
    expect(document.querySelectorAll('.flow-link--way, .flow-link--near')).toHaveLength(0)
    expect(status()).toBe('/old selected. No link found.')
  })

  it('draws a link to another feature while a page is selected, and moves no card for it', () => {
    const graph = shop([...PAGES, '/help'])
    graph.edges.push(opens('/shop', '/help', 'Help'), opens('/help', '/shop/[id]', 'Example'))
    graph.pageFlow!.distances.push({ page: 'route:/help', clicks: 1, path: ['route:/', 'route:/shop', 'route:/help'] })
    render(canvas({ graph }))
    const places = (): string[] => [...document.querySelectorAll<HTMLElement>('.react-flow__node')].map(({ style }) => style.transform)
    const before = places()
    expect(screen.queryByText('Example')).not.toBeInTheDocument()
    fireEvent.click(card('/help'))
    expect(screen.getByText('Example')).toBeInTheDocument()
    expect(screen.getByText('Help')).toBeInTheDocument()
    expect(places()).toEqual(before)
    fireEvent.click(card('/shop'))
    expect(selectedCards()).toEqual(['route:/shop'])
    expect(screen.queryByText('Example')).not.toBeInTheDocument()
  })

  it('moves the view to a selected page only when it is not on screen', async () => {
    const size = { clientWidth: 1200, clientHeight: 800 }
    const original = Object.keys(size).map((name) => [name, Object.getOwnPropertyDescriptor(Element.prototype, name)!] as const)
    for (const [name, value] of Object.entries(size)) {
      Object.defineProperty(Element.prototype, name, { configurable: true, get: () => value })
    }
    try {
      const { rerender } = render(canvas())
      await frames()
      rerender(canvas({ target: { page: 'route:/shop' } }))
      await frames()
      expect(card('/shop')).toHaveFocus()
      expect(setCenter).not.toHaveBeenCalled()
      size.clientWidth = 250
      Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 250 })
      rerender(canvas({ target: { page: 'route:/shop/[id]' } }))
      await frames()
      expect(setCenter).toHaveBeenCalledOnce()
      // Nothing glides, with or without reduced motion.
      expect((setCenter.mock.calls as unknown as Array<[number, number, { duration?: number }]>)[0]![2].duration).toBeUndefined()
    } finally {
      original.forEach(([name, descriptor]) => Object.defineProperty(Element.prototype, name, descriptor))
    }
  })

  it('moves the view to a selected page that the overview covers', async () => {
    const names = ['clientWidth', 'clientHeight'] as const
    const original = names.map((name) => [name, Object.getOwnPropertyDescriptor(Element.prototype, name)!] as const)
    const setSize = (...size: [number, number]): void =>
      names.forEach((name, index) =>
        Object.defineProperty(Element.prototype, name, { configurable: true, get: () => size[index] })
      )
    try {
      setSize(1200, 800)
      const { rerender } = render(canvas())
      await frames()
      const { transform } = card('/').closest<HTMLElement>('.react-flow__node')!.style
      const [x, y] = transform.match(/-?[\d.]+/g)!.map(Number) as [number, number]
      expect(x).toBeLessThan(FLOW_OVERVIEW.width)
      // All of the card is on screen, but in the corner of the overview.
      setSize(1200, y + MIN_CARD.height + 10)
      rerender(canvas({ target: { page: 'route:/' } }))
      await frames()
      expect(setCenter).toHaveBeenCalledOnce()
      expect(card('/')).toHaveFocus()
    } finally {
      original.forEach(([name, descriptor]) => Object.defineProperty(Element.prototype, name, descriptor))
    }
  })

  it('opens what is inside a page, and inside that again, and goes back up', async () => {
    const onOpenLine = vi.fn()
    const onOpenFile = vi.fn()
    const props = { graph: shopWithCode(), onOpenLine, onOpenFile }
    render(canvas(props))
    await frames()
    openCard(() => card('/shop'))
    await frames()
    expect(screen.getByRole('group', { name: 'Inside /shop' })).toBeInTheDocument()
    expect(card('/login')).toBeUndefined()
    expect(document.querySelectorAll('.flow-link .react-flow__edge-path')).toHaveLength(5)
    expect(card('/shop')).toHaveFocus()
    openCard(() => part('Save order'))
    expect(crumbs()).toEqual(['pages', '/shop', 'Save order'])
    // The open card leads to its own file.
    openCard(() => part('Save order', true))
    expect(onOpenLine.mock.calls).toEqual([['components/Panel.tsx', 3]])
    openCard(() => part('POST /api/shop'))
    expect(crumbs()).toEqual(['pages', '…', 'Save order', 'POST /api/shop'])
    await frames()
    await userEvent.setup().keyboard('{Escape}')
    await frames()
    expect(crumbs()).toEqual(['pages', '/shop', 'Save order'])
    expect(part('POST /api/shop')).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: '/shop' }))
    await frames()
    openCard(() => card('/shop'))
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith('app/shop/page.tsx')
    fireEvent.click(screen.getByRole('button', { name: 'pages' }))
    await frames()
    expect(crumbs()).toEqual(['shop', 'app', 'pages'])
    expect(card('/shop')).toHaveFocus()
    // The page is still selected, and only now Escape takes that back.
    expect(selectedCards()).toEqual(['route:/shop'])
    await userEvent.setup().keyboard('{Escape}')
    expect(selectedCards()).toEqual([])
  })

  it('lights up the whole path of a card with the first click, and opens it with the second', async () => {
    const { container } = render(canvas({ graph: shopWithCode() }))
    openCard(() => card('/shop'))
    await frames()
    const near = (): string[] =>
      [...container.querySelectorAll('.flow-card:not(.page-card--dim) .map-card__name')].map(({ textContent }) => textContent!)
    const lit = (): number => container.querySelectorAll('.flow-link--near').length
    const all = near().length
    fireEvent.click(part('Save order'))
    expect(crumbs()).toEqual(['pages', '/shop'])
    expect(near()).toEqual(['/shop', 'Save order', 'Mail', 'Log'])
    expect(lit()).toBe(4)
    expect(part('Save order')).toHaveAccessibleDescription('Its path is shown. Press Enter again to open.')
    // Another card shows its own path, and Escape shows everything again before it goes up.
    fireEvent.click(part('Smaller parts'))
    expect(near()).toEqual(['/shop', 'Smaller parts'])
    act(() => part('Smaller parts').focus())
    await userEvent.setup().keyboard('{Escape}')
    expect([near().length, lit()]).toEqual([all, 0])
    expect(crumbs()).toEqual(['pages', '/shop'])
    fireEvent.click(part('Save order'))
    fireEvent.click(container.querySelector('.react-flow__pane')!)
    expect(lit()).toBe(0)
    fireEvent.click(part('Save order'))
    fireEvent.click(part('Save order'))
    expect(crumbs()).toEqual(['pages', '/shop', 'Save order'])
    expect(lit()).toBe(0)
  })

  it('shows the code of a card in the card, and opens the file only with the button', async () => {
    const onOpenLine = vi.fn()
    const text = ['', '', 'function saveOrder() {', "  return send('order')", '}', '', '', '', ''].join('\n')
    const readFile = vi.fn(async () => text)
    render(canvas({ graph: shopWithCode(), onOpenLine, readFile }))
    openCard(() => card('/shop'))
    openCard(() => part('Save order'))
    expect(part('Save order')).toHaveAttribute('aria-expanded', 'false')
    openCard(() => part('Save order'))
    const code = await screen.findByRole('group', { name: 'Code of Save order' })
    expect(code).toHaveTextContent("return send('order')")
    expect(readFile).toHaveBeenCalledWith('components/Panel.tsx')
    expect(part('Save order')).toHaveAttribute('aria-expanded', 'true')
    // The user can select the code without closing it.
    fireEvent.click(code)
    expect(onOpenLine).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Open file' }))
    expect(onOpenLine).toHaveBeenCalledExactlyOnceWith('components/Panel.tsx', 3)
    await frames()
    // Escape closes the code first, and then goes up.
    act(() => part('Save order').focus())
    const user = userEvent.setup()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('group', { name: 'Code of Save order' })).not.toBeInTheDocument()
    expect(crumbs()).toEqual(['pages', '/shop', 'Save order'])
    await frames()
    await user.keyboard('{Escape}')
    expect(crumbs()).toEqual(['pages', '/shop'])
  })

  it('opens a card once with a double click', async () => {
    const onOpenFile = vi.fn()
    render(canvas({ graph: shopWithCode(), selected: 'route:/shop', onOpenFile }))
    const doubleClick = (head: () => HTMLElement): void => {
      fireEvent.click(head(), { detail: 1 })
      fireEvent.click(head(), { detail: 2 })
    }
    // The page is selected, so the first click opens it. Its card then stands for the file.
    doubleClick(() => card('/shop'))
    expect(crumbs()).toEqual(['pages', '/shop'])
    expect(onOpenFile).not.toHaveBeenCalled()
    await frames()
    doubleClick(() => part('Smaller parts'))
    expect(crumbs()).toEqual(['pages', '/shop', 'Smaller parts'])
    // This card has no line, so the first click shows its code.
    doubleClick(() => part('Toggle'))
    // The code comes a moment later.
    await frames()
    expect(part('Toggle')).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(part('Toggle'), { detail: 1 })
    expect(part('Toggle')).toHaveAttribute('aria-expanded', 'false')
    await frames()
  })

  it('says it when the code of a card cannot be read', async () => {
    render(canvas({ graph: shopWithCode(), readFile: async () => Promise.reject(new Error('gone')) }))
    openCard(() => card('/shop'))
    openCard(() => part('Save order'))
    openCard(() => part('Save order'))
    expect(await screen.findByText(/The code could not be\s+read/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open file' })).toBeInTheDocument()
  })

  it('opens a model on a map of its own', () => {
    render(canvas({ graph: { ...shopWithCode(), data: SHOP_DATA } }))
    openCard(() => card('/shop'))
    openCard(() => part('Save order'))
    expect(part('Order')).toHaveAccessibleName(
      'Order, a model. Something that a customer wants. Has customer, note, state, total, sentAt. 6 fields inside'
    )
    openCard(() => part('Order'))
    expect(crumbs()).toEqual(['pages', '…', 'Save order', 'Order'])
    expect(screen.getByText('Changed by · 1')).toBeInTheDocument()
  })

  it('goes up when the code that is open goes away, and back to the pages for the panel', async () => {
    const { rerender } = render(canvas({ graph: shopWithCode() }))
    openCard(() => card('/shop'))
    openCard(() => part('Save order'))
    const without = shopWithCode()
    without.nodes = without.nodes.filter(({ label }) => label !== 'saveOrder')
    rerender(canvas({ graph: without }))
    expect(crumbs()).toEqual(['pages', '/shop'])
    rerender(canvas({ graph: without, target: { page: 'route:/old' } }))
    await frames()
    expect(crumbs()).toEqual(['shop', 'app', 'pages'])
    expect(card('/old')).toHaveFocus()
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
  const panel = (graph: Graph, selected: string | null = null) => {
    const calls = { onSelect: vi.fn(), onOpenFile: vi.fn(), onOpenLine: vi.fn(), onShowFiles: vi.fn() }
    render(<PagePanel graph={graph} briefs={BRIEFS} selected={selected && `route:${selected}`} {...calls} />)
    return calls
  }
  const below = (name: string) => within(screen.getByRole('heading', { name }).parentElement!)
  const rows = (name: string): string[] => below(name).queryAllByRole('listitem').map(({ textContent }) => textContent!)

  it('says in steps how you get to the selected page, and where its links are', () => {
    const graph = shop()
    graph.nodes.push(fileNode('layout:0', 'layout', 'app/layout.tsx', 'layout /'))
    graph.edges.push({ ...opens('/', '/shop', 'Shop', { file: 'components/Sidebar.tsx', line: 7 }), from: 'layout:0' })
    const { onSelect, onOpenFile, onOpenLine } = panel(graph, '/shop')
    expect(screen.getByRole('heading', { name: '/shop' })).toBeInTheDocument()
    expect(screen.getByText('Everything that we sell')).toBeInTheDocument()
    expect(rows('How you get here')).toEqual(['1. If signed in, you are sent on from / to /shop'])
    expect(rows('Other ways in')).toEqual(['“Sign in” on /login', 'A link on /shop/[id]', '“Shop” in the sidebar'])
    expect(rows('Leads to')).toEqual(['“a row” opens /shop/[id]'])
    fireEvent.click(screen.getByRole('button', { name: 'app/shop/page.tsx' }))
    expect(onOpenFile.mock.calls).toEqual([['app/shop/page.tsx']])
    fireEvent.click(screen.getByRole('button', { name: 'Open components/Sidebar.tsx:7' }))
    expect(onOpenLine.mock.calls).toEqual([['components/Sidebar.tsx', 7]])
    fireEvent.click(screen.getByRole('button', { name: '“a row” opens /shop/[id]' }))
    fireEvent.click(screen.getByRole('button', { name: '“Sign in” on /login' }))
    expect(onSelect.mock.calls).toEqual([['route:/shop/[id]'], ['route:/login']])
    // The button can be gone with the next page, so the panel itself keeps the keyboard.
    expect(document.querySelector('.page-panel')).toHaveFocus()
  })

  it('says that a page without a link can still be reached, and has nothing else for it', () => {
    panel(shop(), '/old')
    expect(below('How you get here').getByText('No link found')).toBeInTheDocument()
    expect(below('How you get here').getByText('Links that could not be read may still lead here.')).toBeInTheDocument()
    expect(below('Other ways in').getByText('No other links were found.')).toBeInTheDocument()
    expect(below('Leads to').getByText('No links to other pages were found.')).toBeInTheDocument()
    expect(screen.queryAllByRole('listitem')).toEqual([])
  })

  it('names the links of the page that could not be read', () => {
    const graph = shop()
    const gap = { label: '', kind: 'push' as const, automatic: false, labelFrom: 'none' as const, file: 'lib/go.ts' }
    graph.linkGaps!.unreadable = [{ ...gap, from: 'route:/login', line: 6 }, { ...gap, from: 'route:/shop', line: 9 }]
    const { onOpenLine } = panel(graph, '/login')
    expect(screen.getByText('You can start here.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '1 link could not be read' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'lib/go.ts:6' }))
    expect(onOpenLine.mock.calls).toEqual([['lib/go.ts', 6]])
  })

  it('has the facts of the project, and leads to pages, lines and files', () => {
    const graph = shop()
    const gap = { from: 'route:/shop', label: '', kind: 'push' as const, automatic: false, labelFrom: 'none' as const }
    graph.linkGaps!.unreadable = [{ ...gap, file: 'components/Menu.tsx', line: 48 }]
    graph.linkGaps!.noPage = [{ ...gap, file: 'lib/go.ts', line: 7, address: '/gone' }]
    const { onSelect: onShowPage, onOpenLine, onShowFiles } = panel(graph)
    expect(screen.getByRole('heading', { name: '5 pages' })).toBeInTheDocument()
    expect(screen.getByText('Every page with a way from the start is within 1 click of it.')).toBeInTheDocument()
    expect(screen.getByText(/Select a page to see how you get there/)).toBeInTheDocument()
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
