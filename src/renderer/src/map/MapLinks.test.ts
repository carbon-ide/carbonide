import { Position } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import { buildBoard, type Card } from './board'
import { projectFiles } from './files'
import { WHOLE_PROJECT } from './folders'
import { countShifts, countSpot, directRoute, linkEnds, linkPath, linkRoutes } from './MapLinks'
import { largeGraph, link } from './map.fixtures'

const { Left, Right } = Position
const from = (x: number, y: number, sourcePosition: Position) => ({ sourceX: x, sourceY: y, sourcePosition })
const to = (x: number, y: number, targetPosition: Position) => ({ targetX: x, targetY: y, targetPosition })

const box = (x: number, y: number, width: number, height: number): Card =>
  ({ position: { x, y }, size: { width, height } }) as Card

type Spot = { x: number; y: number }
type Part = { a: Spot; b: Spot }

/** The straight parts of a drawn line. */
function parts(path: string): Part[] {
  const [start, ...steps] = path.slice(1).split(' ')
  const [x, y] = start!.split(',').map(Number) as [number, number]
  let at = { x, y }
  return steps.map((step) => {
    const a = at
    const value = Number(step.slice(1))
    at = step[0] === 'H' ? { ...a, x: value } : { ...a, y: value }
    return { a, b: at }
  })
}

/** Whether a straight part runs behind a card. */
function isBehind({ a, b }: Part, { position, size }: Card): boolean {
  return (
    Math.min(a.x, b.x) < position.x + size.width &&
    Math.max(a.x, b.x) > position.x &&
    Math.min(a.y, b.y) < position.y + size.height &&
    Math.max(a.y, b.y) > position.y
  )
}

function lineOf(source: Card, target: Card, cards: Card[], hasCount = false): string {
  const [route] = linkRoutes([{ source, target }], cards, hasCount)
  return linkPath(linkEnds({ source, target }), route!).path
}

describe('the lines of the map', () => {
  it.each([
    ['turns in the middle of a narrow gap', from(216, 42, Right), to(240, 142, Left), 'M216,42 H228 V142 H240'],
    ['turns right before a card that is columns away', from(216, 42, Right), to(700, 142, Left), 'M216,42 H688 V142 H700'],
    ['goes to the left', from(240, 42, Left), to(216, 142, Right), 'M240,42 H228 V142 H216'],
    ['does not turn back between cards that nearly touch', from(100, 0, Right), to(104, 50, Left), 'M100,0 H102 V50 H104'],
    ['goes around cards in one column', from(216, 42, Right), to(376, 200, Right), 'M216,42 H388 V200 H376'],
    ['stays square while a card is dragged past the other', from(300, 0, Right), to(100, 80, Left), 'M300,0 H312 V40 H88 V80 H100']
  ])('%s', (_name, start, end, path) => {
    expect(linkPath({ ...start, ...end }, directRoute(false)).path).toBe(path)
  })

  it('have their count in the middle of the gap between folders', () => {
    const line = linkPath({ ...from(196, 68, Right), ...to(744, 248, Left) }, directRoute(true))
    expect(line.path).toBe('M196,68 H718 V248 H744')
    expect(countSpot(line, { part: 'middle', countShift: 0 })).toEqual({ x: 718, y: 158 })
  })
})

describe('a line past a column', () => {
  const page = box(0, 28, 216, 84)
  const api = [box(290, 28, 216, 84), box(290, 128, 216, 118), box(290, 262, 216, 84)]
  const db = box(580, 128, 256, 84)

  it('runs between two rows when a card stands at the height of its source', () => {
    const cards = [page, ...api, db]
    // The gap between the first two cards of the column is at 112 to 128.
    expect(lineOf(page, db, cards)).toBe('M216,70 H228 V120 H568 V170 H580')
    // The same way back, past the taller card of a change.
    expect(lineOf(db, page, cards)).toBe('M580,170 H568 V120 H228 V70 H216')
    // Also when both ends are in one row.
    const last = box(580, 28, 256, 84)
    expect(lineOf(page, last, [page, ...api, last])).toBe('M216,70 H228 V120 H568 V70 H580')
  })

  it('goes straight when nothing is at that height, and to the next column', () => {
    const cards = [page, ...api.slice(1), db]
    expect(lineOf(page, db, cards)).toBe('M216,70 H568 V170 H580')
    expect(lineOf(page, api[2]!, [page, ...api, db])).toBe('M216,70 H278 V304 H290')
  })

  it('keeps clear of an open card that is wider than the others in its column', () => {
    const open = box(0, 128, 376, 300)
    const [middle, end] = [box(450, 28, 216, 84), box(740, 28, 256, 84)]
    const cards = [page, open, middle, end]
    expect(lineOf(page, end, cards)).toBe('M216,70 H388 V120 H728 V70 H740')
    // From the right, only the open card stands before the page below it.
    const below = box(0, 444, 216, 84)
    const source = box(450, 200, 216, 84)
    expect(lineOf(source, below, [open, below, source])).toBe('M450,242 H388 V486 H216')
  })

  it('runs between the rows of folders too, with room for its count', () => {
    const at = (column: number, row: number): Card => box(column * 248, row * 180, 196, 136)
    const [source, target] = [at(0, 0), at(2, 1)]
    const cards = [source, at(1, 0), at(1, 1), target]
    const [route] = linkRoutes([{ source, target }], cards, true)
    expect(route).toEqual({ out: 26, back: 26, lane: 158 })
  })

  it('is never behind a card on a map that nobody rearranged', () => {
    const graph = largeGraph(['app/api/a', 'components', 'lib'], 19)
    const ids = graph.nodes.map(({ id }) => id)
    graph.edges = ids.flatMap((a, at) => ids.flatMap((b, index) => (a !== b && (at * 7 + index) % 5 === 0 ? [link(a, b)] : [])))
    const changed = new Set(['lib/file3.ts', 'components/file2.ts', 'app/api/a/file1.ts'])
    const { cards, links } = buildBoard({
      project: projectFiles(graph),
      changed,
      scope: WHOLE_PROJECT,
      filter: 'all',
      openHeights: new Map([['lib/file3.ts', 420]]),
      saved: {}
    })
    const byId = new Map(cards.map((card) => [card.id, card]))
    const ends = links.map((entry) => ({ source: byId.get(entry.from)!, target: byId.get(entry.to)! }))
    const routes = linkRoutes(ends, cards, false)
    expect(routes.some(({ lane }) => lane !== null)).toBe(true)
    const hidden = ends.flatMap((entry, index) => {
      const { lane } = routes[index]!
      const all = parts(linkPath(linkEnds(entry), routes[index]!).path)
      // A direct line turns right before its target, as before.
      const long = lane === null ? all.slice(0, 1) : all
      const isInColumn = linkEnds(entry).sourcePosition === linkEnds(entry).targetPosition
      const others = cards.filter((card) => card !== entry.source && card !== entry.target)
      return !isInColumn && long.some((part) => others.some((card) => isBehind(part, card)))
        ? [`${entry.source.id} > ${entry.target.id}`]
        : []
    })
    expect(hidden).toEqual([])
  })
})

describe('the counts of folder links', () => {
  type CountLink = { source: Card; target: Card; count: number }

  /** The middle of each count. */
  const spots = (cards: Card[], links: CountLink[]): Spot[] => {
    const routes = linkRoutes(links, cards, true)
    const routed = links.map((entry, index) => ({ ...entry, route: routes[index]! }))
    const places = countShifts(routed, cards)
    return routed.map((entry, index) => countSpot(linkPath(linkEnds(entry), entry.route), places[index]!))
  }

  /** Where the counts stand, with a size that is a bit larger than what is drawn. */
  const boxes = (cards: Card[], links: CountLink[]) =>
    spots(cards, links).map(({ x, y }, index) => {
      const width = String(links[index]!.count).length * 6.3 + 16
      return { x: x - width / 2, y: y - 9.5, width, height: 19 }
    })

  const at = (column: number, row: number): Card => box(column * 248, row * 180, 196, 136)

  it('stand on their own rows when three folders use the same one', () => {
    const [a, b, c, t] = [at(0, 0), at(0, 1), at(0, 2), at(1, 0)]
    const links = [a, b, c].map((source) => ({ source, target: t, count: 12 }))
    // The line of c passes the corner of b, so its count stands on its own corner.
    expect(spots([a, b, c, t], links)).toEqual([
      { x: 222, y: 68 },
      { x: 222, y: 248 },
      { x: 222, y: 428 }
    ])
  })

  it('stand on their own rows when one folder uses three others', () => {
    const [a, x, y, z] = [at(0, 0), at(1, 0), at(1, 1), at(1, 2)]
    const links = [x, y, z].map((target) => ({ source: a, target, count: 12 }))
    expect(spots([a, x, y, z], links)).toEqual([
      { x: 222, y: 68 },
      { x: 222, y: 248 },
      { x: 222, y: 428 }
    ])
  })

  it('stand before the place where another line joins a long straight one', () => {
    const [a, b, t] = [at(0, 0), at(0, 1), at(2, 0)]
    const links = [a, b].map((source) => ({ source, target: t, count: 12 }))
    const [ofA, ofB] = spots([a, b, t], links)
    expect(ofA).toEqual({ x: 333, y: 68 })
    // Nothing else is on the middle of the line of b.
    expect(ofB).toEqual({ x: 470, y: 158 })
  })

  it('are never on each other or behind a card, also between folders that use each other', () => {
    const folders = ['app/a', 'app/b', 'app/c', 'lib/d', 'lib/e', 'lib/f', 'ui/g', 'ui/h']
    const graph = largeGraph(folders, 10)
    const file = (folder: string, index: number): string => `file:${folder}/file${index}.ts`
    // Each folder uses most of the others.
    graph.edges = folders.flatMap((a, at) =>
      folders.flatMap((b, index) => (a === b || (at + index) % 3 === 0 ? [] : [link(file(a, index), file(b, at))]))
    )
    const { cards, links } = buildBoard({
      project: projectFiles(graph),
      changed: new Set(),
      scope: WHOLE_PROJECT,
      filter: 'all',
      openHeights: new Map(),
      saved: {}
    })
    const byId = new Map(cards.map((card) => [card.id, card]))
    const ends = links.map((entry) => ({ source: byId.get(entry.from)!, target: byId.get(entry.to)!, count: entry.count }))
    expect(ends.some(({ source, target }) => ends.some((other) => other.source === target && other.target === source))).toBe(true)
    const all = [...boxes(cards, ends), ...cards.map(({ position, size }) => ({ ...position, ...size }))]
    const covered = all.slice(0, ends.length).filter((a, at) =>
      all.some(
        (b, index) =>
          index !== at && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
      )
    )
    expect(covered).toEqual([])
  })

  it.each([17, 18, 40])('are never on each other when %i lines have the same middle', (total) => {
    const card = (x: number, row: number): Card => box(x, row * 120, 196, 100)
    // The targets are in reverse order, so all lines have their middle at one height.
    const links = Array.from({ length: total }, (_, row) => ({
      source: card(0, row),
      target: card(300, total - 1 - row),
      count: 1
    }))
    const placed = boxes(links.flatMap(({ source, target }) => [source, target]), links)
    expect(new Set(placed.map(({ x }) => x)).size).toBe(1)
    const tops = placed.map(({ y }) => y).sort((a, b) => a - b)
    expect(tops.slice(1).every((y, index) => y - tops[index]! >= 19)).toBe(true)
  })
})
