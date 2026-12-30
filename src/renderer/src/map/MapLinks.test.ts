import { Position } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import { buildBoard, type Card } from './board'
import { projectFiles } from './files'
import { WHOLE_PROJECT } from './folders'
import { countShifts, linkPath, linkSides } from './MapLinks'
import { largeGraph, link } from './map.fixtures'

const { Left, Right } = Position
const from = (x: number, y: number, sourcePosition: Position) => ({ sourceX: x, sourceY: y, sourcePosition })
const to = (x: number, y: number, targetPosition: Position) => ({ targetX: x, targetY: y, targetPosition })

describe('the lines of the map', () => {
  it.each([
    ['turns in the middle of a narrow gap', from(216, 42, Right), to(240, 142, Left), 'M216,42 H228 V142 H240'],
    ['turns right before a card that is columns away', from(216, 42, Right), to(700, 142, Left), 'M216,42 H688 V142 H700'],
    ['goes to the left', from(240, 42, Left), to(216, 142, Right), 'M240,42 H228 V142 H216'],
    ['does not turn back between cards that nearly touch', from(100, 0, Right), to(104, 50, Left), 'M100,0 H102 V50 H104'],
    ['goes around cards in one column', from(216, 42, Right), to(376, 200, Right), 'M216,42 H388 V200 H376'],
    ['stays square while a card is dragged past the other', from(300, 0, Right), to(100, 80, Left), 'M300,0 H312 V40 H88 V80 H100']
  ])('%s', (_name, start, end, path) => {
    expect(linkPath({ ...start, ...end }, false).path).toBe(path)
  })

  it('have their count in the middle of the gap between folders', () => {
    expect(linkPath({ ...from(196, 68, Right), ...to(744, 248, Left) }, true)).toEqual({
      path: 'M196,68 H718 V248 H744',
      middle: { x: 718, y: 158 }
    })
  })
})

describe('the counts of folder links', () => {
  /** Where the counts stand, with a size that is a bit larger than what is drawn. */
  const boxes = (cards: Card[], links: Array<{ source: Card; target: Card; count: number }>) => {
    const shifts = countShifts(links, cards)
    return links.map(({ source, target, count }, index) => {
      const sides = linkSides(source, target)
      const x = ({ position, size }: Card, side: Position): number => position.x + (side === Left ? 0 : size.width)
      const y = ({ position, size }: Card): number => position.y + size.height / 2
      const { middle } = linkPath(
        { ...from(x(source, sides.from), y(source), sides.from), ...to(x(target, sides.to), y(target), sides.to) },
        true
      )
      const width = String(count).length * 6.3 + 16
      return { x: middle.x - width / 2, y: middle.y + shifts[index]! - 9.5, width, height: 19 }
    })
  }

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
    const card = (x: number, row: number): Card =>
      ({ position: { x, y: row * 120 }, size: { width: 196, height: 100 } }) as Card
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
