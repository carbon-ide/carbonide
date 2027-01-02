import { BaseEdge, EdgeLabelRenderer, Position, type Edge, type EdgeProps } from '@xyflow/react'
import { memo, type ReactElement } from 'react'
import { CARD_GAP, FOLDER_GAP, type Card, type Spot } from './board'

/** The way of a line, worked out once from the cards. Its ends still follow a card that is dragged. */
export type Route = {
  /** How far from its source and from its target the line turns. */
  out: number
  back: number
  /** The height of the long part between two rows of cards. Null when no card stands in the way. */
  lane: number | null
}
/** The parts of a line where its count can stand: both corners, the middle of its first part, and of its long part. */
type CountPart = 'source' | 'target' | 'start' | 'middle'
/** Where a count stands: on a part of its line, or moved up or down from there. */
export type CountPlace = { part: CountPart; countShift: number }
export type LinkFlowEdge = Edge<{ toChange: boolean; route: Route; count: CountPlace | null }, 'link'>
type LinkCards = { source: Card; target: Card }

/** How far from its card a line turns: the middle of the smallest gap between columns of files, and of folders. */
const TURN = 12
const COUNT_TURN = 26

export function directRoute(hasCount: boolean): Route {
  const turn = hasCount ? COUNT_TURN : TURN
  return { out: turn, back: turn, lane: null }
}

type Ends = Pick<EdgeProps, 'sourceX' | 'sourceY' | 'sourcePosition' | 'targetX' | 'targetY' | 'targetPosition'>
type LinkPath = { path: string; points: Spot[]; parts: Record<CountPart, Spot> }

/** A line with only right angles, the points where it starts, turns and ends, and the parts where a count can stand. */
export function linkPath(ends: Ends, route: Route): LinkPath {
  const { sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition } = ends
  const out = sourcePosition === Position.Left ? -1 : 1
  const start = { x: sourceX, y: sourceY }
  const end = { x: targetX, y: targetY }
  const through = (x: number): LinkPath => {
    const [source, target] = [{ x, y: sourceY }, { x, y: targetY }]
    return {
      path: `M${sourceX},${sourceY} H${x} V${targetY} H${targetX}`,
      points: [start, source, target, end],
      parts: { source, target, start: { x: (sourceX + x) / 2, y: sourceY }, middle: { x, y: (sourceY + targetY) / 2 } }
    }
  }
  if (sourcePosition === targetPosition) {
    return through((out > 0 ? Math.max(sourceX, targetX) : Math.min(sourceX, targetX)) + out * route.out)
  }
  const gap = (targetX - sourceX) * out
  if (route.lane === null && gap > 0) {
    // It turns right before the target, so a line past several columns does not turn behind a card.
    return through(targetX - out * (route.out + route.back <= gap ? route.back : gap / 2))
  }
  // Without a lane, this is a card that is dragged past the other one. It keeps its sides until it is dropped.
  const y = route.lane ?? (sourceY + targetY) / 2
  const [first, last] = [sourceX + out * route.out, targetX - out * route.back]
  const [source, target] = [{ x: first, y: sourceY }, { x: last, y: targetY }]
  return {
    path: `M${sourceX},${sourceY} H${first} V${y} H${last} V${targetY} H${targetX}`,
    points: [start, source, { x: first, y }, { x: last, y }, target, end],
    parts: { source, target, start: { x: (sourceX + first) / 2, y: sourceY }, middle: { x: (first + last) / 2, y } }
  }
}

/** The middle of a count. The map draws it here, and `countShifts` keeps this place free. */
export function countSpot({ parts }: LinkPath, { part, countShift }: CountPlace): Spot {
  const { x, y } = parts[part]
  return { x, y: y + countShift }
}

/** The sides of two cards that a line connects. Cards in one column are linked along their right side. */
export function linkSides(source: Card, target: Card): { from: Position; to: Position } {
  const isLeft = target.position.x + target.size.width <= source.position.x
  const isRight = target.position.x >= source.position.x + source.size.width
  return { from: isLeft ? Position.Left : Position.Right, to: isRight ? Position.Left : Position.Right }
}

/** Where the line between two cards starts and ends. */
export function linkEnds({ source, target }: LinkCards): Ends {
  const { from, to } = linkSides(source, target)
  const x = ({ position, size }: Card, side: Position): number => position.x + (side === Position.Left ? 0 : size.width)
  const y = ({ position, size }: Card): number => position.y + size.height / 2
  return {
    sourceX: x(source, from),
    sourceY: y(source),
    sourcePosition: from,
    targetX: x(target, to),
    targetY: y(target),
    targetPosition: to
  }
}

type Area = { card: Card; left: number; right: number; top: number; bottom: number }

/** The heights where a line fits between the rows of these cards, which are in order from top to bottom. */
function freeLanes(areas: Area[], margin: number): number[] {
  const lanes: number[] = []
  let end: number | null = null
  for (const { top, bottom } of areas) {
    if (end === null) {
      lanes.push(top - margin)
    } else if (top - end >= margin) {
      const away = Math.min(margin, (top - end) / 2)
      lanes.push(end + away, top - away)
    }
    end = Math.max(end ?? bottom, bottom)
  }
  return end === null ? lanes : [...lanes, end + margin]
}

/** Works out the value of each key only once. */
function once<Key, Value>(make: (key: Key) => Value): (key: Key) => Value {
  const known = new Map<Key, Value>()
  return (key) => {
    if (!known.has(key)) {
      known.set(key, make(key))
    }
    return known.get(key)!
  }
}

/** The way of each line. One that would run behind a card at the height of its source goes between two rows instead. */
export function linkRoutes(links: LinkCards[], cards: Card[], hasCount: boolean): Route[] {
  const direct = directRoute(hasCount)
  const turn = direct.out
  const margin = (hasCount ? FOLDER_GAP : CARD_GAP) / 2
  const areas = cards
    .map((card): Area => {
      const { position, size } = card
      return { card, left: position.x, right: position.x + size.width, top: position.y, bottom: position.y + size.height }
    })
    .sort((a, b) => a.top - b.top)

  // Many lines share a card, a row or a column. A large map has too many cards to go through all of them again for each
  // line.
  const atHeight = once((y: number): Area[] => areas.filter((area) => y > area.top && y < area.bottom))
  const roomOn = (card: Card, sign: number): number => {
    const x = card.position.x + (sign > 0 ? card.size.width : 0)
    const y = card.position.y + card.size.height / 2
    let room = Infinity
    for (const area of atHeight(y)) {
      const isAhead = sign > 0 ? area.right > x : area.left < x
      if (area.card !== card && isAhead) {
        room = Math.min(room, sign > 0 ? area.left - x : x - area.right)
      }
    }
    return Math.max(0, room)
  }
  const roomLeft = once((card: Card) => roomOn(card, -1))
  const roomRight = once((card: Card) => roomOn(card, 1))
  /** How far a line can go from the side of a card before it is behind another one. */
  const roomFrom = (card: Card, sign: number): number => (sign > 0 ? roomRight(card) : roomLeft(card))
  const columnOf = once((card: Card): { left: number; right: number } => {
    const [from, to] = [card.position.x, card.position.x + card.size.width]
    let [left, right] = [from, to]
    for (const area of areas) {
      if (area.left < to && area.right > from) {
        left = Math.min(left, area.left)
        right = Math.max(right, area.right)
      }
    }
    return { left, right }
  })
  const across = once((x: number): Area[] => areas.filter((area) => x > area.left && x < area.right))
  const lanesBetween = once((left: number) =>
    once((right: number) => freeLanes(areas.filter((area) => area.left < right && area.right > left), margin))
  )
  /** Where to turn to be past the whole column of a card, because an open card in it can be wider than this one. */
  const pastColumn = (card: Card, x: number, sign: number, room: number): number => {
    const { left, right } = columnOf(card)
    const past = Math.abs((sign > 0 ? right : left) - x) + turn
    if (past < room) return past
    // Only cards that the user moved leave less room, or none.
    return room === 0 ? turn : Math.min(turn, room / 2)
  }

  return links.map((link): Route => {
    const { sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition } = linkEnds(link)
    if (sourcePosition === targetPosition) {
      return direct
    }
    const sign = sourcePosition === Position.Left ? -1 : 1
    const gap = (targetX - sourceX) * sign
    const room = roomFrom(link.source, sign)
    if (room >= gap - Math.min(turn, gap / 2)) {
      return direct
    }
    const back = pastColumn(link.target, targetX, -sign, roomFrom(link.target, -sign))
    if (turn + back <= gap && room >= gap - back) {
      // Only a wider card in the column of the target is in the way, so the line turns before that one.
      return { ...direct, back }
    }
    const out = pastColumn(link.source, sourceX, sign, room)
    if (out + back >= gap) {
      return direct
    }
    const [first, last] = [sourceX + sign * out, targetX - sign * back]
    const [left, right] = [Math.min(first, last), Math.max(first, last)]
    // Cards that the user moved can also stand where the line goes up or down.
    const [atFirst, atLast] = [across(first), across(last)]
    const covering = (beside: Area[], from: number, to: number): number => {
      const [start, end] = [Math.min(from, to), Math.max(from, to)]
      let count = 0
      for (const { top, bottom } of beside) {
        // The cards are in order from top to bottom.
        if (top >= end) break
        if (bottom > start) count += 1
      }
      return count
    }
    let best: { lane: number; covered: number; length: number; up: number } | null = null
    for (const lane of lanesBetween(left)(right)) {
      const covered = covering(atFirst, sourceY, lane) + covering(atLast, lane, targetY)
      const up = Math.abs(lane - sourceY)
      const length = up + Math.abs(lane - targetY)
      // Of two equal ways it takes the lower one, away from the names of the groups.
      if (!best || (covered - best.covered || length - best.length || up - best.up) <= 0) {
        best = { lane, covered, length, up }
      }
    }
    return best ? { out, back, lane: best.lane } : direct
  })
}

/** The size of a count, as in styles.css. */
const COUNT_HEIGHT = 19
const COUNT_CHAR = 6.3
const COUNT_PADDING = 16
/** How far apart the places are where a count can go. */
const COUNT_STEP = COUNT_HEIGHT + 2

type Box = { x: number; y: number; width: number; height: number }

function overlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/** The closest free place for a count, below before above. There always is one, past the last card and count. */
function freeShift(isFree: (shift: number) => boolean): number {
  if (isFree(0)) return 0
  for (let shift = COUNT_STEP; ; shift += COUNT_STEP) {
    if (isFree(shift)) return shift
    if (isFree(-shift)) return -shift
  }
}

/** A straight part of a line. A box without a height, or without a width. */
type Segment = Box & { line: number }

function segmentsOf(points: Spot[], line: number): Segment[] {
  return points.slice(1).flatMap((b, index) => {
    const a = points[index]!
    const [width, height] = [Math.abs(a.x - b.x), Math.abs(a.y - b.y)]
    return width + height === 0 ? [] : [{ line, x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width, height }]
  })
}

/** The part of a segment inside a box, or null when the segment only touches it. */
function clip(segment: Box, box: Box): Box | null {
  const [x, y] = [Math.max(segment.x, box.x), Math.max(segment.y, box.y)]
  const width = Math.min(segment.x + segment.width, box.x + box.width) - x
  const height = Math.min(segment.y + segment.height, box.y + box.height) - y
  return width >= 0 && height >= 0 && width + height > 0 ? { x, y, width, height } : null
}

/** Whether two straight parts run on each other, and do not only cross. */
function isAlong(a: Box, b: Box): boolean {
  return a.width > 0
    ? b.width > 0 && Math.abs(a.y - b.y) < 1 && a.x < b.x + b.width && b.x < a.x + a.width
    : b.height > 0 && Math.abs(a.x - b.x) < 1 && a.y < b.y + b.height && b.y < a.y + a.height
}

const ROW_HEIGHT = 100

/** Boxes by their height on the map, so a count is not compared with all of a large map. */
function inRows<One extends Box>(boxes: One[]): { add: (box: One) => void; near: (box: Box) => One[] } {
  const rows = new Map<number, One[]>()
  const rowsOf = ({ y, height }: Box): number[] => {
    const first = Math.floor(y / ROW_HEIGHT)
    return Array.from({ length: Math.floor((y + height) / ROW_HEIGHT) - first + 1 }, (_, index) => first + index)
  }
  const add = (box: One): void => {
    for (const row of rowsOf(box)) {
      const known = rows.get(row)
      if (known) {
        known.push(box)
      } else {
        rows.set(row, [box])
      }
    }
  }
  boxes.forEach(add)
  /** One that is in two rows can be there twice. */
  return { add, near: (box) => rowsOf(box).flatMap((row) => rows.get(row) ?? []) }
}

/** A line that crosses under a count is a smaller problem than one that shares the way, however many there are. */
const SHARED = 1_000_000
/** A count on the first part of a line leaves some of the line free on both sides. */
const START_ROOM = 16

/**
 * Where each count stands. The middle of the long part is the best place when no other line is there. Otherwise it is
 * the corner that the line shares with the fewest others. No card and no other count covers it.
 */
export function countShifts(links: Array<LinkCards & { route: Route; count: number }>, cards: Card[]): CountPlace[] {
  const taken = inRows<Box>(cards.map(({ position, size }) => ({ ...position, ...size })))
  const lines = links.map((link) => linkPath(linkEnds(link), link.route))
  const own = lines.map(({ points }, index) => segmentsOf(points, index))
  const segments = inRows(own.flat())
  return links.map(({ count }, index) => {
    const line = lines[index]!
    const width = String(count).length * COUNT_CHAR + COUNT_PADDING
    const boxAt = (place: CountPlace): Box => {
      const { x, y } = countSpot(line, place)
      return { x: x - width / 2, y: y - COUNT_HEIGHT / 2, width, height: COUNT_HEIGHT }
    }
    const isFree = (place: CountPlace): boolean => {
      const box = boxAt(place)
      return !taken.near(box).some((other) => overlap(other, box))
    }
    /** How many lines are under a count, and on its better side share the way with its own line. */
    const costOf = (part: CountPart): number => {
      const box = boxAt({ part, countShift: 0 })
      const { x, y } = line.parts[part]
      const others = segments.near(box).filter((segment) => segment.line !== index && overlap(segment, box))
      // The line leaves the middle of the count on two sides.
      const sides: Box[] = [
        { ...box, width: x - box.x },
        { ...box, x, width: box.x + box.width - x },
        { ...box, height: y - box.y },
        { ...box, y, height: box.y + box.height - y }
      ]
      const shared = sides.flatMap((side) => {
        const arm = own[index]!.map((segment) => clip(segment, side)).find(
          (one) => one !== null && (side.width < box.width ? one.width > 0 : one.height > 0)
        )
        return arm ? [new Set(others.filter((other) => isAlong(arm, other)).map((other) => other.line)).size] : []
      })
      // Two cards that touch at one height have a line without a length.
      return Math.min(links.length, ...shared) * SHARED + new Set(others.map((other) => other.line)).size
    }
    const startLength = Math.abs(line.parts.source.x - line.points[0]!.x)
    const others: CountPart[] = startLength >= width + START_ROOM ? ['source', 'target', 'start'] : ['source', 'target']
    const middle = { part: 'middle' as const, cost: costOf('middle') }
    const rest = others.map((part) => ({ part, cost: costOf(part) }))
    // Of two equal parts the first one wins.
    const parts = (middle.cost === 0 ? [middle, ...rest] : [...rest, middle]).sort((a, b) => a.cost - b.cost)
    const { part } = parts.find((one) => one.cost < SHARED && isFree({ part: one.part, countShift: 0 })) ?? parts[0]!
    const place = { part, countShift: freeShift((countShift) => isFree({ part, countShift })) }
    taken.add(boxAt(place))
    return place
  })
}

const MIDDLE: CountPlace = { part: 'middle', countShift: 0 }

const LinkView = memo(function LinkView({ data, label, markerEnd, ...ends }: EdgeProps<LinkFlowEdge>): ReactElement {
  const line = linkPath(ends, data?.route ?? directRoute(label !== undefined))
  const { x, y } = countSpot(line, data?.count ?? MIDDLE)
  return (
    <>
      {/* Nothing happens on a click on a line, so it needs no second, wider path for the pointer. */}
      <BaseEdge path={line.path} interactionWidth={0} {...(markerEnd ? { markerEnd } : {})} />
      {label === undefined ? null : (
        <EdgeLabelRenderer>
          <span
            className={data?.toChange ? 'map-link__count map-link__count--change' : 'map-link__count'}
            style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
          >
            {label}
          </span>
        </EdgeLabelRenderer>
      )}
    </>
  )
})

export const edgeTypes = { link: LinkView }
