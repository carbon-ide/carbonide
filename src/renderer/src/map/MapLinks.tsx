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
export type LinkFlowEdge = Edge<{ toChange: boolean; route: Route; countShift: number }, 'link'>
type LinkCards = { source: Card; target: Card }

/** How far from its card a line turns: the middle of the smallest gap between columns of files, and of folders. */
const TURN = 12
const COUNT_TURN = 26

export function directRoute(hasCount: boolean): Route {
  const turn = hasCount ? COUNT_TURN : TURN
  return { out: turn, back: turn, lane: null }
}

type Ends = Pick<EdgeProps, 'sourceX' | 'sourceY' | 'sourcePosition' | 'targetX' | 'targetY' | 'targetPosition'>
type LinkPath = { path: string; middle: Spot }

/** A line with only right angles, and the middle of it, where its count stands. */
export function linkPath(ends: Ends, route: Route): LinkPath {
  const { sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition } = ends
  const out = sourcePosition === Position.Left ? -1 : 1
  const through = (x: number): LinkPath => ({
    path: `M${sourceX},${sourceY} H${x} V${targetY} H${targetX}`,
    middle: { x, y: (sourceY + targetY) / 2 }
  })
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
  return {
    path: `M${sourceX},${sourceY} H${first} V${y} H${last} V${targetY} H${targetX}`,
    middle: { x: (first + last) / 2, y }
  }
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

  /** How far a line can go from the side of a card before it is behind another one. */
  const roomFrom = (card: Card, x: number, y: number, sign: number): number => {
    let room = Infinity
    for (const area of areas) {
      const isAhead = sign > 0 ? area.right > x : area.left < x
      if (area.card !== card && isAhead && y > area.top && y < area.bottom) {
        room = Math.min(room, sign > 0 ? area.left - x : x - area.right)
      }
    }
    return Math.max(0, room)
  }
  /** Where to turn to be past the whole column of a card, because an open card in it can be wider than this one. */
  const pastColumn = (card: Card, x: number, sign: number, room: number): number => {
    const [left, right] = [card.position.x, card.position.x + card.size.width]
    let edge = x
    for (const area of areas) {
      if (area.left < right && area.right > left) {
        edge = sign > 0 ? Math.max(edge, area.right) : Math.min(edge, area.left)
      }
    }
    const past = Math.abs(edge - x) + turn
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
    const room = roomFrom(link.source, sourceX, sourceY, sign)
    if (room >= gap - Math.min(turn, gap / 2)) {
      return direct
    }
    const back = pastColumn(link.target, targetX, -sign, roomFrom(link.target, targetX, targetY, -sign))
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
    const across = (x: number): Area[] => areas.filter((area) => x > area.left && x < area.right)
    const [atFirst, atLast] = [across(first), across(last)]
    const covering = (beside: Area[], from: number, to: number): number =>
      beside.filter(({ top, bottom }) => top < Math.max(from, to) && bottom > Math.min(from, to)).length
    let best: { lane: number; cost: number[] } | null = null
    for (const lane of freeLanes(areas.filter((area) => area.left < right && area.right > left), margin)) {
      const up = Math.abs(lane - sourceY)
      const cost = [covering(atFirst, sourceY, lane) + covering(atLast, lane, targetY), up + Math.abs(lane - targetY), up]
      const isWorse = best !== null && (cost.map((part, at) => part - best!.cost[at]!).find((part) => part !== 0) ?? 0) > 0
      // Of two equal ways it takes the lower one, away from the names of the groups.
      if (!isWorse) {
        best = { lane, cost }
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

/** How far each count moves up or down from the middle of its line, so that no card and no other count covers it. */
export function countShifts(links: Array<LinkCards & { route: Route; count: number }>, cards: Card[]): number[] {
  const taken: Box[] = cards.map(({ position, size }) => ({ ...position, ...size }))
  return links.map((link) => {
    const { middle } = linkPath(linkEnds(link), link.route)
    const width = String(link.count).length * COUNT_CHAR + COUNT_PADDING
    const boxAt = (shift: number): Box => ({
      x: middle.x - width / 2,
      y: middle.y + shift - COUNT_HEIGHT / 2,
      width,
      height: COUNT_HEIGHT
    })
    const shift = freeShift((one) => !taken.some((box) => overlap(box, boxAt(one))))
    taken.push(boxAt(shift))
    return shift
  })
}

const LinkView = memo(function LinkView({ data, label, markerEnd, ...ends }: EdgeProps<LinkFlowEdge>): ReactElement {
  const { path, middle } = linkPath(ends, data?.route ?? directRoute(label !== undefined))
  return (
    <>
      <BaseEdge path={path} {...(markerEnd ? { markerEnd } : {})} />
      {label === undefined ? null : (
        <EdgeLabelRenderer>
          <span
            className={data?.toChange ? 'map-link__count map-link__count--change' : 'map-link__count'}
            style={{ transform: `translate(-50%, -50%) translate(${middle.x}px, ${middle.y + (data?.countShift ?? 0)}px)` }}
          >
            {label}
          </span>
        </EdgeLabelRenderer>
      )}
    </>
  )
})

export const edgeTypes = { link: LinkView }
