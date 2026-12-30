import { BaseEdge, EdgeLabelRenderer, Position, type Edge, type EdgeProps } from '@xyflow/react'
import { memo, type ReactElement } from 'react'
import type { Card, Spot } from './board'

export type LinkFlowEdge = Edge<{ toChange: boolean; countShift: number }, 'link'>

/** How far from its card a line turns: the middle of the smallest gap between columns of files, and of folders. */
const TURN = 12
const COUNT_TURN = 26

type Ends = Pick<EdgeProps, 'sourceX' | 'sourceY' | 'sourcePosition' | 'targetX' | 'targetY' | 'targetPosition'>
type LinkPath = { path: string; middle: Spot }

/** A line with only right angles, and the middle of it, where its count stands. */
export function linkPath(ends: Ends, hasCount: boolean): LinkPath {
  const { sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition } = ends
  const turn = hasCount ? COUNT_TURN : TURN
  const out = sourcePosition === Position.Left ? -1 : 1
  const middleY = (sourceY + targetY) / 2
  const through = (x: number): LinkPath => ({
    path: `M${sourceX},${sourceY} H${x} V${targetY} H${targetX}`,
    middle: { x, y: middleY }
  })
  if (sourcePosition === targetPosition) {
    return through((out > 0 ? Math.max(sourceX, targetX) : Math.min(sourceX, targetX)) + out * turn)
  }
  const gap = (targetX - sourceX) * out
  if (gap > 0) {
    // It turns right before the target, so a line past several columns does not turn behind a card.
    return through(targetX - out * Math.min(turn, gap / 2))
  }
  // A card that is dragged past the other one keeps its sides until it is dropped.
  return {
    path: `M${sourceX},${sourceY} H${sourceX + out * turn} V${middleY} H${targetX - out * turn} V${targetY} H${targetX}`,
    middle: { x: (sourceX + targetX) / 2, y: middleY }
  }
}

/** The sides of two cards that a line connects. Cards in one column are linked along their right side. */
export function linkSides(source: Card, target: Card): { from: Position; to: Position } {
  const isLeft = target.position.x + target.size.width <= source.position.x
  const isRight = target.position.x >= source.position.x + source.size.width
  return { from: isLeft ? Position.Left : Position.Right, to: isRight ? Position.Left : Position.Right }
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
export function countShifts(links: Array<{ source: Card; target: Card; count: number }>, cards: Card[]): number[] {
  const taken: Box[] = cards.map(({ position, size }) => ({ ...position, ...size }))
  const end = ({ position, size }: Card, side: Position): Spot => ({
    x: position.x + (side === Position.Left ? 0 : size.width),
    y: position.y + size.height / 2
  })
  return links.map(({ source, target, count }) => {
    const { from, to } = linkSides(source, target)
    const [start, stop] = [end(source, from), end(target, to)]
    const { middle } = linkPath(
      { sourceX: start.x, sourceY: start.y, sourcePosition: from, targetX: stop.x, targetY: stop.y, targetPosition: to },
      true
    )
    const width = String(count).length * COUNT_CHAR + COUNT_PADDING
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
  const { path, middle } = linkPath(ends, label !== undefined)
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
