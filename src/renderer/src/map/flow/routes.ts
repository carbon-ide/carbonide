import type { Size, Spot } from '../board'
import type { FlowLink } from './pages'

/**
 * The ways of the lines. Cards stand in columns and rows, so the space between two columns and between two rows is
 * always free. A line goes up and down only between columns, and across only between rows or through a row without a card
 * in the way. That is why no line runs through a card.
 */

/** Where a card stands. A card of the start that is in no area has no row, only its place in the first column. */
export type Cell = { id: string; column: number; row: number | null; start: number }
/** A menu beside the rows from `first` to `last`. */
export type Bar = { id: string; first: number; last: number; pages: string[] }

export type LineLabel = { text: string; full: string; position: Spot; width: number }
export type RoutedLine = {
  id: string
  from: string
  to: string
  points: Spot[]
  automatic: boolean
  label: LineLabel | null
}

type Input = {
  cells: Cell[]
  bars: Bar[]
  links: FlowLink[]
  /** These take the space that the others leave, so nothing moves when they come or go. */
  extra: FlowLink[]
  rowCount: number
  columnCount: number
  /** The size of the smallest card. */
  size: Size
  /** How tall a card is. It is never less tall than `size`. */
  heightOf: (id: string) => number
  /** How wide a card is, when some are wider than `size`. A column is as wide as its widest card. */
  widthOf?: (id: string) => number
  /** The space for headings and labels above a row, next to the space for lines. */
  spaceAbove: (row: number) => number
  /** The rows that have to be below the cards of the start without a row. */
  belowStart: ReadonlySet<number>
}

export type Routed = {
  spots: Map<string, Spot>
  bars: Map<string, { position: Spot; size: Size }>
  lines: RoutedLine[]
  extra: RoutedLine[]
  columnLeft: number[]
  rowTop: number[]
  /** The height of the tallest card in each row. */
  rowHeight: number[]
  /** How much of the space above each row the lines take. */
  laneRoom: number[]
  /** What lines take at the right of the last column. */
  sideRoom: number
  bottom: number
}

const ROW_GAP = 16
const START_GAP = 44
const TRACK = 10
const COLUMN_GAP = 88
/** The edge of an area stands this close to the right end of the gap next to the start. */
const AREA_EDGE = 16
const BAR_WIDTH = 26
const BAR_GAP = 10
/** How far below the top of its first page a bar starts, so that lines from the start pass above it. */
const BAR_TOP = 47
const BAR_PORT = 60
const LABEL_CHAR = 6.4
export const LABEL_HEIGHT = 16
const LABEL_MAX = 24
/** Where lines meet the side of a card, the middle first. */
const WIDE_PORTS = [37, 20, 54, 28, 46, 12, 62, 33, 41, 24, 50, 16, 58, 8, 66]
/** Only a page with very many links needs the ones in between. */
const PORTS = [
  ...WIDE_PORTS,
  ...Array.from({ length: 31 }, (_, index) => 7 + index * 2).filter((port) => WIDE_PORTS.every((wide) => Math.abs(wide - port) > 1))
]

type Horizontal =
  | { type: 'port'; cell: Cell; offset: number }
  | { type: 'lane'; gap: number; track: number }
  | { type: 'height'; y: number }
type Planned = { link: FlowLink; source: Cell; target: Cell }
/** Finds a place between two rows for the part of a line that goes from one gap between columns to another. */
type GiveLane = (source: Cell, target: Cell, from: number, to: number) => Horizontal
type Way = {
  link: FlowLink
  source: Cell
  target: Cell
  /** The gaps between columns where the line leaves its source and where it arrives. */
  out: number
  back: number
  sourceOffset: number
  targetOffset: number
  /** The part between the two gaps. Null when they are the same. */
  across: Horizontal | null
  /** From the bottom of a card of the start to the top of the next one. */
  isDown: boolean
}

function labelText(label: string, max = LABEL_MAX): string {
  return label.length > max ? `${label.slice(0, max - 1).trimEnd()}…` : label
}
const labelWidth = (text: string): number => text.length * LABEL_CHAR + 10

type Upright = { gap: number; from: number; to: number; track: number }

/** Gives lines that would run on each other different tracks. */
function giveTracks(parts: Upright[]): Map<number, number> {
  const counts = new Map<number, number>()
  const taken: Upright[] = []
  const length = ({ from, to }: Upright): number => Math.abs(from - to)
  for (const part of [...parts].sort((a, b) => length(a) - length(b))) {
    const [top, bottom] = [Math.min(part.from, part.to) - 4, Math.max(part.from, part.to) + 4]
    const near = taken.filter(
      ({ gap, from, to }) => gap === part.gap && Math.min(from, to) < bottom && Math.max(from, to) > top
    )
    let track = 0
    while (near.some((other) => other.track === track)) {
      track += 1
    }
    part.track = track
    taken.push(part)
    counts.set(part.gap, Math.max(counts.get(part.gap) ?? 0, track + 1))
  }
  return counts
}

export function routeLinks(input: Input): Routed {
  const { cells, bars, links, extra, rowCount, columnCount, size, heightOf, widthOf = () => size.width, spaceAbove, belowStart } = input
  const byId = new Map(cells.map((cell) => [cell.id, cell]))
  const filled = new Set(cells.flatMap(({ row, column }) => (row === null ? [] : [`${row}:${column}`])))
  const hasBars = bars.length > 0
  // Gap 0 is right of the start, and gap 1 is between the bars and the menu column. Without bars, both are gap 0.
  const leftGap = (column: number): number => (column === 1 && !hasBars ? 0 : column)
  const rightGap = (column: number): number => (column === 0 ? 0 : column + 1)

  /** The heights that are taken in a row, in each gap. */
  const taken = new Map<string, Set<number>>()
  /** The first card of the start stands at the height of the first row, so they share their heights. */
  const isLevelStart = ({ row, start }: Cell): boolean => row === null && start === 0 && rowCount > 0 && !belowStart.has(0)
  const poolOf = (cell: Cell, gap: number): string =>
    isLevelStart(cell) ? `0:${gap}` : cell.row === null ? `start ${cell.start}:${gap}` : `${cell.row}:${gap}`
  const isFree = (key: string, offset: number): boolean => !taken.get(key)?.has(offset)
  const take = (key: string, offset: number): void => {
    taken.set(key, (taken.get(key) ?? new Set()).add(offset))
  }
  const barPort = (index: number): number => Math.min(68, BAR_PORT + index * 4)
  const portsIn = (gap: number): number[] => (hasBars && gap === 1 ? PORTS.filter((offset) => offset < 57) : PORTS)
  const givePort = (cell: Cell, gap: number): number => {
    const key = poolOf(cell, gap)
    const ports = portsIn(gap)
    const offset = ports.find((port) => isFree(key, port)) ?? ports[0]!
    take(key, offset)
    return offset
  }

  const passesBars = (low: number, high: number): boolean => hasBars && low === 0 && high > 0
  const isBarAtRow = (row: number, offset: number): boolean =>
    bars.some(({ first, last }) => (row > first && row <= last) || (row === first && offset >= BAR_TOP - 3))
  const isBarAtGap = (gap: number): boolean => bars.some(({ first, last }) => gap > first && gap <= last)

  /** A height in the row of a card where a line gets from one gap to the other. */
  const throughRow = (cell: Cell, from: number, to: number): number | null => {
    if (cell.row === null) {
      return null
    }
    const { row } = cell
    const [low, high] = [Math.min(from, to), Math.max(from, to)]
    for (let column = Math.max(1, low); column < high; column += 1) {
      if (filled.has(`${row}:${column}`)) {
        return null
      }
    }
    const gaps = Array.from({ length: high - low + 1 }, (_, index) => low + index)
    const offset = portsIn(gaps.includes(1) ? 1 : low).find(
      (port) =>
        gaps.every((gap) => isFree(`${row}:${gap}`, port)) && !(passesBars(low, high) && isBarAtRow(row, port))
    )
    if (offset === undefined) {
      return null
    }
    gaps.forEach((gap) => take(`${row}:${gap}`, offset))
    return offset
  }

  const lanes = new Map<number, Array<Array<[number, number]>>>()
  const rowOf = ({ row, start }: Cell): number => (row ?? start * 1.3) + 0.5
  const giveLane: GiveLane = (source, target, from, to) => {
    const [low, high] = [Math.min(from, to), Math.max(from, to)]
    let best = 0
    let bestCost = Infinity
    for (let gap = 0; gap <= rowCount; gap += 1) {
      const cost = Math.abs(gap - rowOf(source)) + Math.abs(gap - rowOf(target))
      if (cost < bestCost && !(passesBars(low, high) && isBarAtGap(gap))) {
        best = gap
        bestCost = cost
      }
    }
    const tracks = lanes.get(best) ?? []
    let track = tracks.findIndex((spans) => spans.every(([start, end]) => end < low || start > high))
    if (track < 0) {
      track = tracks.push([]) - 1
    }
    tracks[track]!.push([low, high])
    lanes.set(best, tracks)
    return { type: 'lane', gap: best, track }
  }

  /** In the order in which the lines choose their way. */
  const plan = (list: FlowLink[]): Planned[] =>
    list
      .map((link) => ({ link, source: byId.get(link.from)!, target: byId.get(link.to)! }))
      // A line that can be straight chooses its height first.
      .map((entry) => ({
        ...entry,
        reach: Math.abs(entry.source.column - entry.target.column),
        isLevel: entry.source.row === entry.target.row && entry.source.row !== null
      }))
      .sort((a, b) => Number(b.isLevel) - Number(a.isLevel) || a.reach - b.reach)
  const downTo = new Map<number, true>()
  const wayOf = ({ link, source, target }: Planned, laneFor: GiveLane, mayGoDown: boolean): Way => {
    const isBack = target.column < source.column
    const out = isBack ? leftGap(source.column) : rightGap(source.column)
    const back = target.column > source.column ? leftGap(target.column) : rightGap(target.column)
    const way = { link, source, target, out, back, isDown: false }
    const isNext = source.row === null && target.row === null && target.start === source.start + 1
    if (mayGoDown && isNext && !downTo.has(target.start)) {
      downTo.set(target.start, true)
      return { ...way, sourceOffset: 0, targetOffset: 0, across: null, isDown: true }
    }
    if (source.row !== null && source.row === target.row) {
      const offset = throughRow(source, out, back)
      if (offset !== null) {
        const across: Horizontal | null = out === back ? null : { type: 'port', cell: source, offset }
        return { ...way, sourceOffset: offset, targetOffset: offset, across }
      }
    }
    if (out === back) {
      return { ...way, sourceOffset: givePort(source, out), targetOffset: givePort(target, back), across: null }
    }
    const intoRow = throughRow(target, out, back)
    if (intoRow !== null) {
      const sourceOffset = isLevelStart(source) && target.row === 0 ? intoRow : givePort(source, out)
      return { ...way, sourceOffset, targetOffset: intoRow, across: { type: 'port', cell: target, offset: intoRow } }
    }
    const outOfRow = throughRow(source, out, back)
    if (outOfRow !== null) {
      const targetOffset = givePort(target, back)
      return { ...way, sourceOffset: outOfRow, targetOffset, across: { type: 'port', cell: source, offset: outOfRow } }
    }
    return {
      ...way,
      sourceOffset: givePort(source, out),
      targetOffset: givePort(target, back),
      across: laneFor(source, target, out, back)
    }
  }
  const ways = plan(links).map((entry) => wayOf(entry, giveLane, true))

  // Heights. The lines above a row stand right above it, below the headings.
  const starts = cells.filter(({ row }) => row === null).sort((a, b) => a.start - b.start)
  const laneRoom = Array.from({ length: rowCount + 1 }, (_, gap) => Math.max(ROW_GAP, (lanes.get(gap)?.length ?? 0) * TRACK + 8))
  const firstTop = spaceAbove(0) + laneRoom[0]!
  const startTops: number[] = []
  starts.forEach((_, index) => {
    startTops.push(index === 0 ? firstTop : startTops[index - 1]! + heightOf(starts[index - 1]!.id) + (downTo.has(index) ? START_GAP : ROW_GAP + 4))
  })
  const startBottom = startTops.length > 0 ? startTops.at(-1)! + heightOf(starts.at(-1)!.id) : 0
  const rowHeight = Array.from({ length: rowCount }, () => size.height)
  for (const { id, row } of cells) {
    if (row !== null) {
      rowHeight[row] = Math.max(rowHeight[row]!, heightOf(id))
    }
  }
  const rowTop: number[] = []
  for (let row = 0; row < rowCount; row += 1) {
    const above = row === 0 ? 0 : rowTop[row - 1]! + rowHeight[row - 1]!
    const from = belowStart.has(row) ? Math.max(above, startBottom + ROW_GAP) : above
    rowTop.push(from + spaceAbove(row) + laneRoom[row]!)
  }
  const rowsBottom = rowCount > 0 ? rowTop.at(-1)! + rowHeight.at(-1)! : 0
  const topOf = ({ row, start }: Cell): number => (row === null ? startTops[start]! : rowTop[row]!)
  const laneHeight = ({ gap, track }: { gap: number; track: number }): number =>
    gap === rowCount ? rowsBottom + 8 + track * TRACK : rowTop[gap]! - 8 - track * TRACK

  // Bars. The longest one is on the outside, and bars at different heights share a place.
  const barPlaces: Bar[][] = []
  const placeOfBar = new Map<string, number>()
  for (const bar of [...bars].sort((a, b) => b.last - b.first - (a.last - a.first))) {
    let place = barPlaces.findIndex((others) => others.every(({ first, last }) => last < bar.first || first > bar.last))
    if (place < 0) {
      place = barPlaces.push([]) - 1
    }
    barPlaces[place]!.push(bar)
    placeOfBar.set(bar.id, place)
  }
  const barTop = ({ first }: Bar): number => rowTop[first]! + BAR_TOP
  const barBottom = ({ last }: Bar): number => rowTop[last]! + rowHeight[last]!
  const menuLines = bars.flatMap((bar) =>
    bar.pages.map((page, index) => {
      const cell = byId.get(page)!
      if (cell.column === 1) {
        const y = topOf(cell) + barPort(placeOfBar.get(bar.id)!)
        return { bar, page, cell, start: y, end: y, upright: null }
      }
      const end = topOf(cell) + givePort(cell, 0)
      const [top, bottom] = [barTop(bar) + 8, barBottom(bar) - 8]
      const start = end >= top && end <= bottom ? end : Math.min(bottom, top + index * 8)
      return { bar, page, cell, start, end, upright: start === end ? null : { gap: 0, from: start, to: end, track: 0 } }
    })
  )

  const middleOf = ({ across }: Pick<Way, 'across'>): number | null => {
    if (across === null) return null
    if (across.type === 'height') return across.y
    return across.type === 'lane' ? laneHeight(across) : topOf(across.cell) + across.offset
  }
  // The other cards of the start are in no row, so one of their lines can meet another one by chance.
  const isLoose = (cell: Cell): boolean => cell.row === null && !isLevelStart(cell)
  const heights = [
    ...ways.flatMap((way): number[] => {
      const { source, target, out, back, sourceOffset, targetOffset, isDown } = way
      if (isDown || (out !== 0 && back !== 0)) {
        return []
      }
      const middle = middleOf(way)
      return [
        ...(out === 0 && !isLoose(source) ? [topOf(source) + sourceOffset] : []),
        ...(back === 0 && !isLoose(target) ? [topOf(target) + targetOffset] : []),
        ...(middle === null ? [] : [middle])
      ]
    }),
    ...menuLines.filter(({ cell }) => cell.column === 0).flatMap(({ start, end }) => [start, end])
  ]
  const nudged = (cell: Cell, offset: number): number => {
    if (!isLoose(cell)) {
      return offset
    }
    const height = topOf(cell) + offset
    const by = [0, 2, -2, 4, -4, 6, -6].find((step) => heights.every((other) => Math.abs(other - height - step) > 1.5)) ?? 0
    heights.push(height + by)
    return offset + by
  }
  for (const way of ways) {
    if (!way.isDown) {
      way.sourceOffset = nudged(way.source, way.sourceOffset)
      way.targetOffset = nudged(way.target, way.targetOffset)
    }
  }

  // Uprights, now that all heights are known.
  const uprightsOf = (way: Way): [Upright | null, Upright | null] => {
    const { source, target, out, back, sourceOffset, targetOffset, across, isDown } = way
    if (isDown) {
      return [null, null]
    }
    const [from, to] = [topOf(source) + sourceOffset, topOf(target) + targetOffset]
    const middle = middleOf(way) ?? to
    const part = (gap: number, a: number, b: number): Upright | null => (a === b ? null : { gap, from: a, to: b, track: 0 })
    return [part(out, from, middle), across === null ? null : part(back, middle, to)]
  }
  const uprights = ways.map(uprightsOf)
  const tracks = giveTracks([...uprights.flat(), ...menuLines.map(({ upright }) => upright)].filter((part) => part !== null))

  // Widths. A gap has room for its lines and for the longest label in it.
  const texts = ways.map(({ link }) => labelText(link.label))
  const widest = new Map<number, number>()
  ways.forEach(({ out, isDown }, index) => {
    if (texts[index] && !isDown) {
      widest.set(out, Math.max(widest.get(out) ?? 0, labelWidth(texts[index])))
    }
  })
  const hasStart = cells.some(({ column }) => column === 0)
  const gapWidth = (gap: number): number => {
    const needed = Math.max((widest.get(gap) ?? 0) + 24, (tracks.get(gap) ?? 0) * TRACK + 34)
    if (gap === 0) return hasStart ? Math.max(COLUMN_GAP, needed) + AREA_EDGE : 0
    if (gap === 1 && hasBars) return Math.max(28, (tracks.get(1) ?? 0) * TRACK + 22, widest.has(1) ? needed : 0)
    // Nothing stands right of the last column, except lines between its own pages.
    if (gap === rightGap(columnCount - 1)) return tracks.has(gap) || widest.has(gap) ? needed : 0
    return Math.max(COLUMN_GAP, needed)
  }
  const columnWidth = Array.from({ length: columnCount }, () => size.width)
  for (const { id, column } of cells) {
    columnWidth[column] = Math.max(columnWidth[column]!, widthOf(id))
  }
  const columnLeft: number[] = []
  const gapLeft = new Map<number, number>()
  const barLeft: number[] = []
  let x = 0
  for (let column = 0; column < columnCount; column += 1) {
    if (column === 1 && hasBars) {
      barPlaces.forEach(() => {
        barLeft.push(x)
        x += BAR_WIDTH + BAR_GAP
      })
      x -= BAR_GAP
      gapLeft.set(1, x)
      x += gapWidth(1)
    }
    columnLeft.push(x)
    x += column === 0 && !hasStart ? 0 : columnWidth[column]!
    gapLeft.set(rightGap(column), x)
    x += gapWidth(rightGap(column))
  }
  const trackX = ({ gap, track }: Upright): number => {
    const [left, width, count] = [gapLeft.get(gap)!, gapWidth(gap), tracks.get(gap) ?? 1]
    // Next to the start the lines keep to the right, so that their labels have room.
    const first =
      gap === 0 ? width - AREA_EDGE - 12 - (count - 1) * TRACK : (width - (count - 1) * TRACK) / 2
    return left + first + track * TRACK
  }

  const spots = new Map(cells.map((cell) => [cell.id, { x: columnLeft[cell.column]!, y: topOf(cell) }]))
  const side = (cell: Cell, gap: number): number =>
    columnLeft[cell.column]! + (gap === rightGap(cell.column) ? widthOf(cell.id) : 0)

  const pointsOf = (way: Way, parts: Array<Upright | null>, xOf: (part: Upright) => number): Spot[] => {
    const { source, target, out, back, sourceOffset, targetOffset, isDown } = way
    if (isDown) {
      const middle = columnLeft[0]! + size.width / 2
      return [
        { x: middle, y: topOf(source) + heightOf(source.id) },
        { x: middle, y: topOf(target) }
      ]
    }
    return [
      { x: side(source, out), y: topOf(source) + sourceOffset },
      ...parts.flatMap((part) => {
        if (part === null) return []
        const at = xOf(part)
        return [
          { x: at, y: part.from },
          { x: at, y: part.to }
        ]
      }),
      { x: side(target, back), y: topOf(target) + targetOffset }
    ]
  }
  const wayPoints = ways.map((way, index) => pointsOf(way, uprights[index]!, trackX))
  const menuPoints = menuLines.map(({ bar, cell, start, end, upright }): Spot[] => {
    const left = barLeft[placeOfBar.get(bar.id)!]!
    if (cell.column === 1) {
      return [
        { x: left + BAR_WIDTH, y: start },
        { x: columnLeft[1]!, y: end }
      ]
    }
    const at = upright && trackX(upright)
    return [{ x: left, y: start }, ...(at === null ? [] : [{ x: at, y: start }, { x: at, y: end }]), { x: side(cell, 0), y: end }]
  })

  const labelAreas: Area[] = []
  const labels = placeLabels(
    ways.map((way, index) => ({ way, text: texts[index]!, points: wayPoints[index]! })),
    menuPoints,
    (gap) => ({ left: gapLeft.get(gap)!, width: gapWidth(gap) - (gap === 0 ? AREA_EDGE : 0) }),
    labelAreas
  )

  // The extra lines. All sizes are fixed by now, so each one looks for a place that no other line has.
  const sideGap = rightGap(columnCount - 1)
  const roomIn = (gap: number): number =>
    gap === sideGap ? Math.max(COLUMN_GAP, gapWidth(gap)) : gapWidth(gap) - (gap === 0 ? AREA_EDGE : 0)
  const usedHeights = [...lanes].flatMap(([gap, tracks]) =>
    tracks.flatMap((spans, track) => spans.map(([low, high]) => ({ y: laneHeight({ gap, track }), low, high })))
  )
  const giveHeight: GiveLane = (source, target, from, to) => {
    const [low, high] = [Math.min(from, to), Math.max(from, to)]
    const away = (gap: number): number => Math.abs(gap - rowOf(source)) + Math.abs(gap - rowOf(target))
    const near = usedHeights.filter((used) => used.low <= high && used.high >= low)
    const all = Array.from({ length: rowCount + 1 }, (_, gap) => gap)
      .filter((gap) => !(passesBars(low, high) && isBarAtGap(gap)))
      .sort((a, b) => away(a) - away(b))
      .flatMap((gap) =>
        Array.from({ length: Math.floor((laneRoom[gap]! - 6) / 5) + 1 }, (_, index) => 3 + index * 5)
          .sort((a, b) => Math.abs(a - 8) - Math.abs(b - 8))
          .map((offset) => (gap === rowCount ? rowsBottom + offset : rowTop[gap]! - offset))
      )
    const y = all.find((height) => near.every((used) => Math.abs(used.y - height) >= 4)) ?? all[0]!
    usedHeights.push({ y, low, high })
    return { type: 'height', y }
  }
  const usedUprights = [...uprights.flat(), ...menuLines.map(({ upright }) => upright)].flatMap((part) =>
    part === null ? [] : [{ ...part, x: trackX(part) }]
  )
  const giveX = (part: Upright): number => {
    const [left, room] = [gapLeft.get(part.gap)!, roomIn(part.gap)]
    // Right of the last column nothing else needs the room, so the line stays near the cards.
    const wanted = part.gap === sideGap && gapWidth(sideGap) === 0 ? 24 : room / 2
    const [top, bottom] = [Math.min(part.from, part.to) - 2, Math.max(part.from, part.to) + 2]
    const near = usedUprights.filter(
      ({ gap, from, to }) => gap === part.gap && Math.min(from, to) < bottom && Math.max(from, to) > top
    )
    // An arrow needs the last 12 pixels.
    const all = Array.from({ length: Math.max(1, Math.floor((room - 20) / 2) + 1) }, (_, index) => 8 + index * 2)
      .sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))
      .map((offset) => left + offset)
    const withSpace = (space: number): number | undefined =>
      all.find((x) => near.every((used) => Math.abs(used.x - x) >= space))
    const x = withSpace(8) ?? withSpace(4) ?? withSpace(2) ?? all[0]!
    usedUprights.push({ ...part, x })
    return x
  }
  const extraWays = plan(extra.filter(({ from }) => byId.has(from))).map((entry) => {
    const way = wayOf(entry, giveHeight, false)
    way.sourceOffset = nudged(way.source, way.sourceOffset)
    way.targetOffset = nudged(way.target, way.targetOffset)
    return { way, points: pointsOf(way, uprightsOf(way), giveX) }
  })
  /** Lines from a bar to pages of its menu that stand right of the menu column. */
  const extraMenuLines: RoutedLine[] = []
  for (const { id, from, to, automatic } of extra) {
    const bar = bars.find((own) => own.id === from)
    if (!bar) {
      continue
    }
    const target = byId.get(to)!
    const back = leftGap(target.column)
    const left = barLeft[placeOfBar.get(bar.id)!]! + BAR_WIDTH
    const offset = throughRow(target, 1, back)
    const end = topOf(target) + (offset ?? givePort(target, back))
    const beside: Cell = { id: bar.id, column: 1, row: bar.first, start: 0 }
    const across = offset === null ? middleOf({ across: giveHeight(beside, target, 1, back) })! : end
    // It leaves the bar as close to its way as possible, but not on another line.
    const others = [...wayPoints, ...menuPoints, ...extraWays.map(({ points }) => points), ...extraMenuLines.map(({ points }) => points)]
      .flatMap(segmentsOf)
      .filter((part) => part.bottom - part.top <= 1 && part.left < columnLeft[1]! && part.right > left)
      .map(({ top, bottom }) => (top + bottom) / 2)
    const [top, bottom] = [barTop(bar) + 4, barBottom(bar) - 4]
    const heightsOfBar = [across, ...Array.from({ length: Math.floor((bottom - top) / 2) + 1 }, (_, index) => top + index * 2)]
      .filter((height) => height >= top && height <= bottom)
      .sort((a, b) => Math.abs(a - across) - Math.abs(b - across))
    const start = heightsOfBar.find((height) => others.every((other) => Math.abs(other - height) >= 3)) ?? heightsOfBar[0]!
    const turn = (gap: number, a: number, b: number): Spot[] => {
      if (a === b) {
        return []
      }
      const at = giveX({ gap, from: a, to: b, track: 0 })
      return [{ x: at, y: a }, { x: at, y: b }]
    }
    const points = [{ x: left, y: start }, ...turn(1, start, across), ...turn(back, across, end), { x: side(target, back), y: end }]
    extraMenuLines.push({ id, from, to, points, automatic, label: null })
  }
  const lettersIn = (gap: number): number => Math.min(LABEL_MAX, Math.floor((roomIn(gap) - 10) / LABEL_CHAR))
  const extraLabels = placeLabels(
    extraWays.map(({ way, points }) => {
      // Beside a bar a label has no room, so it stands where the line ends.
      const isAtEnd = lettersIn(way.out) < lettersIn(way.back) && lettersIn(way.out) < way.link.label.length
      const [gap, source] = isAtEnd ? [way.back, way.target] : [way.out, way.source]
      const letters = lettersIn(gap)
      return {
        way: { ...way, out: gap, source },
        text: letters < 3 ? '' : labelText(way.link.label, letters),
        points: isAtEnd ? [...points].reverse() : points
      }
    }),
    [...wayPoints, ...menuPoints, ...extraMenuLines.map(({ points }) => points)],
    (gap) => ({ left: gapLeft.get(gap)!, width: roomIn(gap) }),
    labelAreas
  )

  const lineOf = ({ link }: Way, points: Spot[], label: LineLabel | null): RoutedLine => ({
    id: link.id,
    from: link.from,
    to: link.to,
    points,
    automatic: link.automatic,
    label
  })
  const lines: RoutedLine[] = [
    ...menuLines.map(({ bar, page }, index) => ({
      id: `${bar.id}\n${page}`,
      from: bar.id,
      to: page,
      points: menuPoints[index]!,
      automatic: false,
      label: null
    })),
    ...ways.map((way, index) => lineOf(way, wayPoints[index]!, labels[index]!))
  ]
  const lowest = lanes.has(rowCount) ? laneRoom[rowCount]! : 0
  return {
    spots,
    bars: new Map(
      bars.map((bar) => [
        bar.id,
        {
          position: { x: barLeft[placeOfBar.get(bar.id)!]!, y: barTop(bar) },
          size: { width: BAR_WIDTH, height: barBottom(bar) - barTop(bar) }
        }
      ])
    ),
    lines,
    extra: [...extraWays.map(({ way, points }, index) => lineOf(way, points, extraLabels[index]!)), ...extraMenuLines],
    columnLeft,
    rowTop,
    rowHeight,
    laneRoom,
    sideRoom: gapWidth(rightGap(columnCount - 1)),
    bottom: Math.max(rowsBottom + lowest, startBottom)
  }
}

type Area = { left: number; right: number; top: number; bottom: number }
const meets = (a: Area, b: Area): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

function segmentsOf(points: Spot[]): Area[] {
  return points.slice(1).map((b, index) => {
    const a = points[index]!
    return {
      left: Math.min(a.x, b.x) - 0.5,
      right: Math.max(a.x, b.x) + 0.5,
      top: Math.min(a.y, b.y) - 0.5,
      bottom: Math.max(a.y, b.y) + 0.5
    }
  })
}

/** Each label stands on its own line near the source, where it covers no other label and as few other lines as possible. */
function placeLabels(
  lines: Array<{ way: Way; text: string; points: Spot[] }>,
  others: Spot[][],
  gapAt: (gap: number) => { left: number; width: number },
  /** The labels that are there already. The new ones are added. */
  placed: Area[]
): Array<LineLabel | null> {
  const segments = [...lines.map(({ points }) => segmentsOf(points)), ...others.map(segmentsOf)]
  const labels: Array<LineLabel | null> = lines.map(() => null)
  const isStraight = ({ points }: { points: Spot[] }): boolean => points.length === 2
  const order = lines.map((line, index) => ({ line, index })).sort((a, b) => Number(isStraight(b.line)) - Number(isStraight(a.line)))
  for (const { line, index } of order) {
    const { way, text, points } = line
    if (!text) {
      continue
    }
    const width = labelWidth(text)
    const [start, turn, end] = points as [Spot, Spot, Spot | undefined]
    const spots: Spot[] = []
    if (way.isDown) {
      spots.push({ x: start.x, y: (start.y + turn.y) / 2 - 3 })
    } else {
      const gap = gapAt(way.out)
      const inGap = (x: number): number =>
        Math.min(gap.left + gap.width - width / 2 - 4, Math.max(gap.left + width / 2 + 4, x))
      const isUprightHere = end !== undefined && turn.x > gap.left && turn.x < gap.left + gap.width
      const beside = { x: inGap(isUprightHere ? (start.x + turn.x) / 2 : gap.left + gap.width / 2), y: start.y }
      if (isUprightHere) {
        const [top, bottom] = [Math.min(turn.y, end.y) + LABEL_HEIGHT, Math.max(turn.y, end.y) - LABEL_HEIGHT]
        const middle = (turn.y + end.y) / 2
        if (way.source.column === 0) {
          spots.push(beside)
        }
        if (top <= bottom) {
          spots.push({ x: inGap(turn.x), y: middle })
          for (let away = LABEL_HEIGHT / 2; middle - away >= top; away += LABEL_HEIGHT / 2) {
            spots.push({ x: inGap(turn.x), y: middle + away }, { x: inGap(turn.x), y: middle - away })
          }
        }
      }
      spots.push(beside)
    }
    let best: { spot: Spot; box: Area; cost: number } | null = null
    spots.forEach((spot, at) => {
      const box = {
        left: spot.x - width / 2,
        right: spot.x + width / 2,
        top: spot.y - LABEL_HEIGHT / 2,
        bottom: spot.y + LABEL_HEIGHT / 2
      }
      const crossed = segments.filter((parts, other) => other !== index && parts.some((part) => meets(part, box))).length
      const cost = placed.filter((other) => meets(other, box)).length * 1000 + crossed * 10 + at * 0.1
      if (!best || cost < best.cost) {
        best = { spot, box, cost }
      }
    })
    const { spot, box } = best!
    placed.push(box)
    labels[index] = { text, full: way.link.label, position: spot, width }
  }
  return labels
}
