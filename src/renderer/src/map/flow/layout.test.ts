// @vitest-environment node
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { loadProject } from '../../../../host/compilers/next/load'
import type { Graph } from '../../../../shared/graph'
import type { Spot } from '../board'
import { flowGraph, opens } from './flow.fixtures'
import { buildFlow, columnsOf, shownLinks, type FlowBoard } from './layout'
import { flowFacts, NEEDS_NO_LINK, NO_LINK, NO_WAY, pageName, readPages } from './pages'
import { LABEL_HEIGHT } from './routes'
import { selectPage } from './selection'

const root = join(import.meta.dirname, '../../../../../fixtures/bike-depot')
let depot: Graph

beforeAll(async () => {
  const loaded = await loadProject(root)
  if (!loaded.ok) {
    throw new Error(loaded.error)
  }
  depot = loaded.graph
})

type Area = { left: number; right: number; top: number; bottom: number }
const areaOf = ({ position, size }: { position: Spot; size: { width: number; height: number } }): Area => ({
  left: position.x,
  right: position.x + size.width,
  top: position.y,
  bottom: position.y + size.height
})
const meets = (a: Area, b: Area): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
const isInside = (a: Area, b: Area): boolean =>
  a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom
const parts = (points: Spot[]): Area[] =>
  points.slice(1).map((b, index) => {
    const a = points[index]!
    return { left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y) }
  })
const isAlong = (a: Area, b: Area): boolean =>
  a.top === a.bottom
    ? b.top === b.bottom && Math.abs(a.top - b.top) < 1 && a.left < b.right && b.left < a.right
    : b.left === b.right && Math.abs(a.left - b.left) < 1 && a.top < b.bottom && b.top < a.bottom

const card = (board: FlowBoard, address: string) => {
  const found = board.cards.find(({ page }) => page.address === address)
  if (!found) {
    throw new Error(`No card for ${address}`)
  }
  return found
}
const line = (board: FlowBoard, from: string, to: string) =>
  board.lines.find((entry) => entry.from === `route:${from}` && entry.to === `route:${to}`)
const flowOf = (graph: Graph): FlowBoard => buildFlow(readPages(graph))
/** Cards of many heights. Some pages have no text, and others have a lot. */
const longText = ({ address }: { address: string }): string => 'Shows what this page is for. '.repeat((address.length * 7) % 6)
const withTexts = (graph: Graph): FlowBoard => buildFlow(readPages(graph), longText)

/** What has to be true for every project. */
const expectClean = (board: FlowBoard): void => expect(problemsOf(board)).toEqual([])

function problemsOf(board: FlowBoard): string[] {
  const cards = board.cards.map((entry) => ({ name: entry.page.address, area: areaOf(entry) }))
  const wrong: string[] = []
  cards.forEach((one, index) => {
    for (const other of cards.slice(index + 1)) {
      if (meets(one.area, other.area)) wrong.push(`${one.name} is on ${other.name}`)
    }
  })
  const labels: Array<{ name: string; area: Area }> = []
  board.lines.forEach(({ from, to, points, label }, index) => {
    const name = `${from} -> ${to}`
    const own = parts(points)
    for (const part of own) {
      if (part.left !== part.right && part.top !== part.bottom) wrong.push(`${name} is not straight`)
      for (const one of cards) {
        if (meets(part.left === part.right ? { ...part, right: part.right + 0.1 } : { ...part, bottom: part.bottom + 0.1 }, one.area)) {
          wrong.push(`${name} runs through ${one.name}`)
        }
      }
    }
    for (const other of board.lines.slice(index + 1)) {
      if (own.some((part) => parts(other.points).some((next) => isAlong(part, next)))) {
        wrong.push(`${name} runs on ${other.from} -> ${other.to}`)
      }
    }
    if (label) {
      const { position, width } = label
      const area = areaOf({
        position: { x: position.x - width / 2, y: position.y - LABEL_HEIGHT / 2 },
        size: { width, height: LABEL_HEIGHT }
      })
      for (const other of [...cards, ...labels]) {
        if (meets(area, other.area)) wrong.push(`The label of ${name} covers ${other.name}`)
      }
      labels.push({ name: `the label of ${name}`, area })
    }
  })
  return wrong
}

function expectHeadingsOnTop(board: FlowBoard): void {
  for (const { page, position } of board.cards.filter(({ page }) => page.path !== null)) {
    const heading = board.headings.find((entry) => entry.id.match(/^heading:\d+$/) && entry.position.x === position.x)
    expect(heading!.position.y, page.address).toBeLessThan(position.y)
  }
}

describe('the pages of bike-depot', () => {
  it('stand in columns by their address and their distance', () => {
    const map = readPages(depot)
    const { columns } = columnsOf(map)
    const at = (column: number): string[] =>
      [...columns].filter(([, own]) => own === column).map(([id]) => map.pages.get(id)!.address).sort()
    expect(at(0)).toEqual(['/', '/login'])
    expect(at(1)).toEqual(['/bikes', '/repairs', '/reports', '/riders', '/settings', '/stations'])
    expect(at(2)).toEqual(
      ['/bikes/[bikeId]', '/bikes/new', '/help', '/repairs/[repairId]', '/riders/[riderId]', '/stations/[stationId]'].sort()
    )
    expect(at(3)).toEqual(['/bikes/[bikeId]/rides', '/stations/[stationId]/docks/[dockId]'])
    const board = buildFlow(map)
    expect(board.headings.map(({ text }) => text)).toEqual([
      'start',
      'in the sidebar',
      'Level 1',
      'Level 2',
      NO_LINK
    ])
    for (const { id, position } of board.cards.filter(({ page }) => page.path !== null)) {
      const heading = board.headings.find((entry) => entry.id === `heading:${columns.get(id)}`)!
      expect(position.x).toBe(heading.position.x)
    }
  })

  it('have lines that run through no card and on no other line, and labels that cover nothing', () => {
    expectClean(flowOf(depot))
  })

  it('are as tall as their text, and the others make room', () => {
    const board = withTexts(depot)
    expectClean(board)
    expectHeadingsOnTop(board)
    expect(new Set(board.cards.map(({ size }) => size.height)).size).toBeGreaterThan(3)
    for (const { lines, size } of board.cards) {
      expect(size.height).toBe(lines.height)
    }
    const area = board.areas.find(({ label }) => label.includes('sign in needed'))!
    expect(isInside(areaOf(card(board, '/stations/[stationId]/docks/[dockId]')), areaOf(area))).toBe(true)
  })

  it('stand together by feature', () => {
    const board = flowOf(depot)
    const rows = new Map<string, number[]>()
    for (const { page, position } of board.cards.filter(({ page }) => page.path !== null && page.path.length > 2)) {
      rows.set(page.feature, [...(rows.get(page.feature) ?? []), position.y])
    }
    const spans = [...rows.values()].map((ys) => [Math.min(...ys), Math.max(...ys)] as const).sort((a, b) => a[0] - b[0])
    spans.slice(1).forEach(([top], index) => expect(top).toBeGreaterThan(spans[index]![1]))
  })

  it('have the sign-in area around them, and the pages without a path apart', () => {
    const board = flowOf(depot)
    const label = '(depot) · sign in needed, else you go to /login'
    expect(board.areas.map((area) => area.label)).toEqual([label, label])
    const boxes = board.areas.map(areaOf)
    for (const entry of board.cards) {
      const isProtected = depot.pageFlow!.areas[0]!.pages.includes(entry.id)
      expect(boxes.some((box) => isInside(areaOf(entry), box)), entry.page.address).toBe(isProtected)
      expect(boxes.some((box) => meets(areaOf(entry), box)), entry.page.address).toBe(isProtected)
    }
    const apart = board.headings.find(({ text }) => text === NO_LINK)!
    for (const { page, position } of board.cards) {
      expect(position.y > apart.position.y, page.address).toBe(page.path === null)
    }
  })

  it('have one sidebar with a line to each of its pages', () => {
    const board = flowOf(depot)
    expect(board.bars.map(({ name }) => name)).toEqual(['sidebar'])
    const [bar] = board.bars
    const lines = board.lines.filter(({ from }) => from === bar!.id)
    expect(lines.map(({ to }) => to)).toEqual(depot.pageFlow!.menus[0]!.pages)
    for (const { points } of lines) {
      expect(points[0]!.y).toBeGreaterThanOrEqual(bar!.position.y)
      expect(points[0]!.y).toBeLessThanOrEqual(bar!.position.y + bar!.size.height)
    }
  })

  it('show the links of a feature and of the start, and dash what sends you on', () => {
    const board = flowOf(depot)
    expect(line(board, '/', '/stations')).toMatchObject({ automatic: true, label: { text: 'if signed in' } })
    expect(line(board, '/', '/login')).toMatchObject({ automatic: true, label: { text: 'if signed out' } })
    expect(line(board, '/login', '/stations')).toMatchObject({ automatic: false, label: { text: 'Sign in' } })
    expect(line(board, '/bikes/new', '/bikes/[bikeId]')).toMatchObject({ automatic: true, label: { text: 'after saving' } })
    expect(line(board, '/bikes/[bikeId]', '/stations/[stationId]')).toBeUndefined()
    expect(line(board, '/settings', '/help')).toBeUndefined()
  })

  it('keep their places when one is selected, and get its other lines in the space that is left', () => {
    const map = readPages(depot)
    const before = buildFlow(map)
    let count = 0
    for (const { id, path } of map.pages.values()) {
      const found = selectPage(depot, map, id)!
      const { extra, ...board } = buildFlow(map, undefined, found.lines)
      expect({ ...board, extra: [] }).toEqual(before)
      count += extra.length
      const all = [...board.lines, ...extra]
      const ids = all.map((entry) => entry.id)
      expect(new Set(ids).size).toBe(ids.length)
      // Every step of the way has its line.
      expect([...found.wayLines].filter((line) => !ids.includes(line)), id).toEqual([])
      if (path !== null) {
        expect(found.steps.length, id).toBe(path.length - 1)
        const isDrawn = ({ from, to }: { from: string; to: string }): boolean =>
          map.pages.get(from)?.path !== null && map.pages.get(to)!.path !== null
        expect(found.lines.filter(isDrawn).filter((line) => !ids.includes(line.id)), id).toEqual([])
      }
      // The labels of the other lines are hidden then.
      const shown = all.map((entry) => (found.lines.some((line) => line.id === entry.id) ? entry : { ...entry, label: null }))
      expect(problemsOf({ ...board, extra, lines: shown }), id).toEqual([])
    }
    expect(count).toBeGreaterThan(10)
  })

  it('have the facts of the panel', () => {
    const facts = flowFacts(depot, readPages(depot))
    expect(facts).toMatchObject({ pageCount: 18, mostClicks: 3, apiRoutes: 2, noPage: [] })
    expect(facts.withoutLink.map(({ address }) => address)).toEqual(['/bikes/retired', '/riders/invite'])
    expect(facts.unreadable.map(({ file, line }) => `${file}:${line}`)).toEqual(['components/Notices.tsx:11', 'lib/leave-form.ts:6'])
  })

  it('have the other files of their own folder and the number of their links', () => {
    const { pages } = readPages(depot)
    expect(pages.get('route:/bikes')!.extras).toEqual(['error', 'loading'])
    expect(pages.get('route:/bikes/[bikeId]')!.extras).toEqual(['loading', 'not-found'])
    expect(pages.get('route:/settings')).toMatchObject({ extras: [], linksIn: 1, linksOut: 1 })
  })
})

describe('other projects', () => {
  const blog = flowGraph(['/', '/posts', '/posts/[slug]', '/posts/[slug]/comments', '/about'], {
    links: [
      opens('/', '/posts', 'Posts'),
      opens('/', '/about', 'About'),
      opens('/posts', '/posts/[slug]', 'a row'),
      opens('/posts/[slug]', '/posts/[slug]/comments'),
      opens('/posts/[slug]/comments', '/posts', 'All posts')
    ],
    paths: [['/'], ['/', '/posts'], ['/', '/about'], ['/', '/posts', '/posts/[slug]'], ['/', '/posts', '/posts/[slug]', '/posts/[slug]/comments']]
  })

  it('count the clicks from the start without a sidebar, and have no area without sign-in', () => {
    const board = flowOf(blog)
    expectClean(board)
    expect(board.headings.map(({ text }) => text)).toEqual([
      'start',
      'Level 1',
      'Level 2',
      'Level 3'
    ])
    expect(board.bars).toEqual([])
    expect(board.areas).toEqual([])
    expect(line(board, '/posts/[slug]', '/posts/[slug]/comments')!.label).toBeNull()
    expect(card(board, '/posts/[slug]').position.y).toBe(card(board, '/posts').position.y)
  })

  it('have no distance for pages without links', () => {
    const board = flowOf(flowGraph(['/', '/a', '/b', '/c', '/d', '/e'], { paths: [['/']] }))
    expectClean(board)
    expect(board.lines).toEqual([])
    expect(board.headings.map(({ text }) => text)).toEqual(['start', NO_LINK])
    expect(card(board, '/a').position.y).toBeGreaterThan(card(board, '/').position.y)
  })

  it('tell pages without a link from those that need none, and from those with a link but no way from the start', () => {
    const graph = flowGraph(['/', '/404', '/admin', '/admin/users'], {
      links: [opens('/admin', '/admin/users')],
      paths: [['/']]
    })
    // The host leaves error pages out of the list.
    graph.linkGaps!.withoutLink = ['route:/admin']
    const map = readPages(graph)
    const facts = flowFacts(graph, map)
    expect(facts.withoutLink.map(({ address }) => address)).toEqual(['/admin'])
    expect(facts.withoutWay.map(({ address }) => address)).toEqual(['/admin/users'])
    const board = buildFlow(map)
    expectClean(board)
    const groups = board.headings.slice(1)
    expect(groups.map(({ text }) => text)).toEqual([NO_WAY, NO_LINK, NEEDS_NO_LINK])
    for (const [index, address] of ['/admin/users', '/admin', '/404'].entries()) {
      const { y } = card(board, address).position
      expect(y).toBeGreaterThan(groups[index]!.position.y)
      expect(y).toBeLessThan(groups[index + 1]?.position.y ?? Infinity)
    }
    expect(pageName(map.pages.get('route:/admin/users')!, '', [])).toBe(
      '/admin/users, page.tsx. No way from the start found. 1 link in, 0 links out'
    )
    expect(pageName(map.pages.get('route:/404')!, '', [])).toBe('/404, page.tsx. Needs no link. 0 links in, 0 links out')
  })

  it('can have one page or none', () => {
    const one = flowOf(flowGraph(['/'], { paths: [['/']] }))
    expect(one.cards).toHaveLength(1)
    expect(one.headings.map(({ text }) => text)).toEqual(['start'])
    expect(flowOf(flowGraph(['/lost'])).headings.map(({ text }) => text)).toEqual([NO_LINK])
    expect(flowOf(flowGraph([]))).toEqual({ cards: [], areas: [], headings: [], bars: [], lines: [], extra: [] })
  })

  it('say what an unclear check does, and what a menu is called', () => {
    const graph = flowGraph(['/', '/home', '/plans', '/home/[id]'], {
      links: [opens('/home', '/home/[id]', 'Open')],
      paths: [['/'], ['/', '/home'], ['/', '/plans'], ['/', '/home', '/home/[id]']],
      menus: [{ name: 'menu in the layout', pages: ['/', '/home', '/plans'] }],
      areas: [{ name: null, signInNeeded: false, to: '/plans', pages: ['/home', '/home/[id]'] }]
    })
    const board = flowOf(graph)
    expectClean(board)
    // It is no box, only a note on the pages.
    expect(board.areas).toEqual([])
    expect(card(board, '/home/[id]').notes).toEqual(['may send you to /plans'])
    expect(card(board, '/plans').notes).toEqual([])
    expect(board.bars.map(({ name }) => name)).toEqual(['menu in the layout'])
    expect(board.headings.map(({ text }) => text)).toEqual(['start', 'in the menu', 'Level 1'])
    // The start is a page of the menu too, so it also has a line.
    expect(board.lines.filter(({ from }) => from === 'bar:layout:0').map(({ to }) => to)).toEqual(['route:/', 'route:/home', 'route:/plans'])
  })

  it('keep a page of the start in its area', () => {
    const board = flowOf(
      flowGraph(['/', '/login', '/team', '/team/[id]'], {
        links: [opens('/', '/team', 'Team'), opens('/login', '/', 'Sign in'), opens('/team', '/team/[id]')],
        paths: [['/'], ['/login'], ['/', '/team'], ['/', '/team', '/team/[id]']],
        areas: [{ name: '(app)', signInNeeded: true, to: '/login', pages: ['/', '/team', '/team/[id]'] }]
      })
    )
    expectClean(board)
    const box = areaOf(board.areas[0]!)
    expect(isInside(areaOf(card(board, '/')), box)).toBe(true)
    expect(meets(areaOf(card(board, '/login')), box)).toBe(false)
    expectHeadingsOnTop(board)
  })

  it('have the heading right above a start without other pages', () => {
    const board = flowOf(flowGraph(['/', '/a'], { paths: [['/']] }))
    expectHeadingsOnTop(board)
    expect(card(board, '/').position.y - board.headings[0]!.position.y).toBe(40)
  })

  it('keep the headings below the label of an area with the whole start', () => {
    const board = flowOf(
      flowGraph(['/', '/team'], {
        links: [opens('/', '/team', 'Team')],
        paths: [['/'], ['/', '/team']],
        areas: [{ name: '(app)', signInNeeded: true, to: '/login', pages: ['/', '/team'] }]
      })
    )
    expectHeadingsOnTop(board)
    expect(board.headings[0]!.position.y - board.areas[0]!.position.y).toBe(30)
  })

  it('leave room for the label of a narrow area', () => {
    const board = flowOf(
      flowGraph(['/', '/login', '/dashboard', '/lost'], {
        links: [opens('/login', '/dashboard', 'Sign in')],
        paths: [['/'], ['/login'], ['/login', '/dashboard']],
        areas: [{ name: '(app)', signInNeeded: true, to: '/login', pages: ['/dashboard', '/lost'] }]
      })
    )
    expectClean(board)
    expect(board.areas).toHaveLength(2)
    for (const { label, size } of board.areas) {
      // A letter is 6.9 pixels wide, and the label starts 14 pixels from the border.
      expect(size.width).toBeGreaterThanOrEqual(label.length * 6.9 + 28)
    }
  })

  it('have no bar beside a page that is not in its menu', () => {
    // `/bikes/new` is in the same band as `/bikes/all`, so there is no room below it for the name of its menu.
    for (const extra of [[], ['/bikes/new']]) {
      const inSidebar = ['/bikes/all', ...extra, '/riders', '/settings', '/team']
      const graph = flowGraph(['/', ...inSidebar], {
        links: [opens('/', '/bikes/all', 'Start')],
        paths: [['/'], ...inSidebar.map((page) => ['/', page])],
        menus: [
          { name: 'sidebar', pages: inSidebar },
          { name: 'menu in the layout', pages: ['/bikes/all'] }
        ]
      })
      const board = flowOf(graph)
      expectClean(board)
      expect(board.bars).toHaveLength(2)
      for (const bar of board.bars) {
        const own = graph.pageFlow!.menus.find(({ layout }) => bar.id === `bar:${layout}`)!.pages
        const { top, bottom } = areaOf(bar)
        const beside = board.cards.filter((entry) => entry.id !== 'route:/' && areaOf(entry).top < bottom && areaOf(entry).bottom > top)
        expect(beside.map(({ id }) => id)).toEqual(own)
      }
      const nested = board.bars.find(({ name }) => name === 'menu in the layout')!
      // The whole name has room where the next band can move down.
      expect(nested.size.height >= nested.name.length * 6.9).toBe(extra.length === 0)
    }
  })

  it('put a page right of the one above it in the address, whatever leads there', () => {
    const addresses = ['/', '/devices', '/devices/[id]', '/devices/[id]/logs/[logId]', '/devices/registry', '/jobs/[id]']
    for (const hasMenu of [true, false]) {
      const graph = flowGraph(addresses, {
        // Every page is one click from the start, as with a command palette.
        links: addresses.slice(1).map((page) => opens('/', page)),
        paths: [['/'], ...addresses.slice(1).map((page) => ['/', page])],
        menus: hasMenu ? [{ name: 'sidebar', pages: ['/devices', '/devices/registry'] }] : []
      })
      const { columns } = columnsOf(readPages(graph))
      expect(addresses.map((page) => columns.get(`route:${page}`))).toEqual([0, 1, 2, 3, 2, hasMenu ? 2 : 1])
      const board = flowOf(graph)
      expectClean(board)
      expect(card(board, '/devices/[id]').position.y).toBe(card(board, '/devices').position.y)
      expect(card(board, '/devices/registry').position.y).toBeGreaterThan(card(board, '/devices/[id]').position.y)
    }
  })

  it('have a line from the sidebar to a selected page that stands right of another one', () => {
    const inSidebar = ['/devices', '/devices/registry', '/devices/registry/old', '/jobs', '/team']
    const addresses = ['/', ...inSidebar, '/devices/[id]', '/jobs/[id]', '/devices/registry/[id]']
    const graph = flowGraph(addresses, {
      links: [opens('/devices', '/devices/[id]', 'Open'), opens('/jobs', '/devices/registry', 'Registry'), opens('/devices/registry', '/devices/registry/[id]', 'Open')],
      paths: [
        ['/'],
        ...inSidebar.map((page) => ['/', page]),
        ['/', '/devices', '/devices/[id]'],
        ['/', '/jobs', '/jobs/[id]'],
        ['/', '/devices/registry', '/devices/registry/[id]']
      ],
      menus: [{ name: 'sidebar', pages: inSidebar }]
    })
    const map = readPages(graph)
    for (const textOf of [() => null, longText]) {
      const before = buildFlow(map, textOf)
      expect(before.lines.some(({ from, to }) => from === 'bar:layout:0' && to === 'route:/devices/registry')).toBe(false)
      for (const id of map.pages.keys()) {
        const found = selectPage(graph, map, id)!
        const { extra, ...board } = buildFlow(map, textOf, found.lines)
        expect({ ...board, extra: [] }).toEqual(before)
        const all = [...board.lines, ...extra]
        const ids = all.map((entry) => entry.id)
        expect(new Set(ids).size).toBe(ids.length)
        expect([...found.wayLines].filter((line) => !ids.includes(line)), id).toEqual([])
        const shown = all.map((entry) => (found.lines.some((line) => line.id === entry.id) ? entry : { ...entry, label: null }))
        expect(problemsOf({ ...board, extra, lines: shown }), id).toEqual([])
        const bar = areaOf(board.bars[0]!)
        for (const { points } of extra.filter(({ from }) => from === 'bar:layout:0')) {
          expect(points[0]!.x).toBe(bar.right)
          expect(points[0]!.y).toBeGreaterThan(bar.top)
          expect(points[0]!.y).toBeLessThan(bar.bottom)
        }
      }
      // The same line is there for the pages after it.
      for (const page of ['/devices/registry', '/devices/registry/[id]']) {
        const { extra } = buildFlow(map, textOf, selectPage(graph, map, `route:${page}`)!.lines)
        expect(extra.map(({ from, to }) => `${from} ${to}`)).toContain('bar:layout:0 route:/devices/registry')
      }
    }
  })

  it('come to an end when two features lead into each other', () => {
    const graph = flowGraph(['/', '/a', '/a/x', '/b', '/b/y'], {
      paths: [['/'], ['/', '/a/x'], ['/', '/b/y'], ['/', '/b/y', '/a'], ['/', '/a/x', '/b']]
    })
    const { columns } = columnsOf(readPages(graph))
    expect(['/a', '/a/x', '/b', '/b/y'].map((page) => columns.get(`route:${page}`))).toEqual([2, 3, 2, 3])
  })

  it('stay in one area when an unclear check sends some of them to another one', () => {
    const inside = ['/devices', '/devices/[id]']
    const board = flowOf(
      flowGraph(['/login', ...inside], {
        links: [opens('/login', '/devices', 'Sign in')],
        paths: [['/login'], ['/login', '/devices'], ['/login', '/devices', '/devices/[id]']],
        areas: [
          { name: '(app)', signInNeeded: true, to: '/login', pages: inside },
          { name: '(app)', signInNeeded: false, to: '/devices', pages: ['/devices/[id]'] }
        ]
      })
    )
    expectClean(board)
    expect(board.areas.map(({ label }) => label)).toEqual(['(app) · sign in needed, else you go to /login'])
  })

  it('stay clean with many links in every direction', () => {
    const features = ['a', 'b', 'c', 'd']
    const pages = ['/', '/login', ...features.flatMap((name) => [`/${name}`, `/${name}/[id]`, `/${name}/new`, `/${name}/[id]/edit`, `/${name}/[id]/edit/more`])]
    const inFeature = (name: string): string[] => pages.filter((page) => page === `/${name}` || page.startsWith(`/${name}/`))
    for (const [hasMenu, isCrowded] of [[true, false], [false, false], [true, true], [false, true]]) {
      const graph = flowGraph(pages, {
        links: [
          ...pages.slice(1).filter((page) => isCrowded || page.split('/').length < 3).map((page) => opens('/', page, `To ${page}`)),
          ...features.map((name) => opens('/login', `/${name}`, 'Sign in and go on to the next page')),
          ...features.flatMap((name) =>
            inFeature(name).flatMap((from) => inFeature(name).filter((to) => to !== from).map((to) => opens(from, to, 'Go')))
          )
        ],
        paths: [
          ['/'],
          ['/login'],
          ...features.flatMap((name) => [
            ['/', `/${name}`],
            ['/', `/${name}`, `/${name}/[id]`],
            ['/', `/${name}`, `/${name}/new`],
            ['/', `/${name}`, `/${name}/[id]`, `/${name}/[id]/edit`],
            ['/', `/${name}`, `/${name}/[id]`, `/${name}/[id]/edit`, `/${name}/[id]/edit/more`]
          ])
        ],
        menus: hasMenu ? [{ name: 'sidebar', pages: features.map((name) => `/${name}`) }] : []
      })
      const board = flowOf(graph)
      expect(board.lines.length).toBeGreaterThanOrEqual(shownLinks(readPages(graph), columnsOf(readPages(graph)).columns).length)
      // The labels of a page with more than 20 links have no room for all of them, but no line hides a card.
      for (const own of [board, withTexts(graph)]) {
        expect(problemsOf(own).filter((problem) => !isCrowded || problem.includes('through'))).toEqual([])
      }
      // Also with links to every feature, no line of a selected page hides a card.
      graph.edges.push(...features.flatMap((name) => pages.slice(2).filter((page) => page !== `/${name}`).map((page) => opens(page, `/${name}`, 'Over there'))))
      const map = readPages(graph)
      for (const textOf of [() => null, longText]) {
        const { extra, ...others } = buildFlow(map, textOf, selectPage(graph, map, 'route:/b')!.lines)
        expect(extra.length).toBeGreaterThan(10)
        expect({ ...others, extra: [] }).toEqual(buildFlow(map, textOf))
        expect(problemsOf({ ...others, extra, lines: extra }).filter((problem) => problem.includes('through'))).toEqual([])
      }
    }
  })

  it('show several links between two pages as one line', () => {
    const graph = flowGraph(['/', '/a'], {
      links: [opens('/', '/a', 'Start'), opens('/', '/a', 'Try it'), opens('/', '/a')],
      paths: [['/'], ['/', '/a']]
    })
    const board = flowOf(graph)
    expect(board.lines.map(({ label }) => label?.full)).toEqual(['Start, Try it'])
  })

  it('list a link that could not be read once, and links to no page with their address', () => {
    const graph = flowGraph(['/', '/a'], { paths: [['/']] })
    const open = { kind: 'link' as const, automatic: false, labelFrom: 'none' as const, label: '', file: 'components/Nav.tsx' }
    graph.linkGaps!.unreadable = [
      { ...open, from: 'route:/a', line: 12 },
      { ...open, from: 'route:/', line: 12 },
      { ...open, from: 'route:/', line: 4 }
    ]
    graph.linkGaps!.noPage = [{ ...open, from: 'route:/', line: 7, address: '/gone' }]
    const facts = flowFacts(graph, readPages(graph))
    expect(facts.unreadable.map(({ line }) => line)).toEqual([4, 12])
    expect(facts.noPage).toMatchObject([{ address: '/gone', file: 'components/Nav.tsx', line: 7 }])
    expect(facts.mostClicks).toBeNull()
  })
})
