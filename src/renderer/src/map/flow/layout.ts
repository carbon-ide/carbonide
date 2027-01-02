import type { Size, Spot } from '../board'
import { cardText, MIN_CARD, type CardText } from './cardText'
import { GAPS, type FlowLink, type FlowMenu, type FlowPage, type PageMap } from './pages'
import { routeLinks, type Bar, type Cell, type RoutedLine } from './routes'

export type PageCard = { id: string; page: FlowPage; lines: CardText; position: Spot; size: Size; /** What its areas say, also the unclear ones without a box. */ notes: string[] }
export type Box = { id: string; label: string; position: Spot; size: Size }
export type Heading = { id: string; text: string; position: Spot }
export type MenuBar = { id: string; name: string; position: Spot; size: Size }

/** Everything that Flow draws. */
export type FlowBoard = {
  cards: PageCard[]
  areas: Box[]
  headings: Heading[]
  bars: MenuBar[]
  lines: RoutedLine[]
  /** The lines that were asked for on top. Everything else is the same with and without them. */
  extra: RoutedLine[]
}

const APART_COLUMNS = 4
const APART_GAP: Size = { width: 24, height: 16 }
const BOX_PADDING = 16
const BOX_LABEL = 30
const HEADING_HEIGHT = 24
/** The labels of areas and bars have 11.5px letters in a font where each one has the same width. */
const LETTER_WIDTH = 6.9
/** With the space at both sides of the label. */
const labelRoom = (label: string): number => label.length * LETTER_WIDTH + 28

/** Pages with the same areas around them. Its rows are below each other, and the bands of features stand in them. */
type Section = { key: string; bands: FlowPage[][]; starts: FlowPage[]; rows: number }

const byAddress = (a: FlowPage, b: FlowPage): number => (a.address < b.address ? -1 : 1)

/** The closest page above each page by its address, such as `/devices` for `/devices/[deviceId]`. `/` is above none. */
export function parentsOf({ pages }: PageMap): Map<string, string> {
  const byPath = new Map([...pages.values()].flatMap(({ id, address, path }) => (path === null ? [] : [[address, id] as const])))
  const parents = new Map<string, string>()
  for (const [address, id] of byPath) {
    for (let end = address.lastIndexOf('/'); end > 0; end = address.lastIndexOf('/', end - 1)) {
      const parent = byPath.get(address.slice(0, end))
      if (parent !== undefined) {
        parents.set(id, parent)
        break
      }
    }
  }
  return parents
}

/**
 * The column of each page with a path. The start comes first and then the pages of the menus. A page with another one above
 * it in its address stands right of that one. The others stand by their clicks.
 */
export function columnsOf(map: PageMap): { columns: Map<string, number>; hasMenu: boolean } {
  const { pages, menus } = map
  const hasRoot = pages.get('route:/')?.path != null
  const isStart = ({ path }: FlowPage): boolean => path?.length === 1
  const inMenu = new Set(
    menus
      .flatMap((menu) => menu.pages)
      .filter((id) => {
        const page = pages.get(id)!
        // Without a page at `/`, the pages of the menu are the start themselves.
        return page.path !== null && !(isStart(page) && hasRoot)
      })
  )
  const hasMenu = inMenu.size > 0
  const parents = parentsOf(map)
  const columns = new Map<string, number>()
  const place = (page: FlowPage, path: string[]): number => {
    const known = columns.get(page.id)
    if (known !== undefined) {
      return known
    }
    const parent = parents.get(page.id)
    let column: number
    if (isStart(page) && !inMenu.has(page.id)) {
      column = 0
    } else if (parent !== undefined) {
      const above = pages.get(parent)!
      // The column after the start belongs to the menus.
      column = Math.max(place(above, above.path!), hasMenu ? 1 : 0) + 1
    } else if (inMenu.has(page.id)) {
      column = 1
    } else {
      const entry = path.findLast((id) => inMenu.has(id))
      const deeper = page.clicks - (entry === undefined ? 0 : pages.get(entry)!.clicks)
      column = entry === undefined && deeper === 0 ? 0 : (hasMenu ? 1 : 0) + deeper
    }
    columns.set(page.id, column)
    return column
  }
  for (const page of pages.values()) {
    if (page.path !== null) {
      place(page, page.path)
    }
  }
  return { columns, hasMenu }
}

/** Puts a page next to the one before it, and the other pages after that one below. Returns the first free row. */
function placeTree(page: FlowPage, row: number, next: ReadonlyMap<string, FlowPage[]>, rows: Map<string, number>): number {
  rows.set(page.id, row)
  let free = row
  for (const child of next.get(page.id) ?? []) {
    free = placeTree(child, free, next, rows)
  }
  return Math.max(row + 1, free)
}

function placeBand(
  band: FlowPage[],
  first: number,
  columns: ReadonlyMap<string, number>,
  parents: ReadonlyMap<string, string>,
  rows: Map<string, number>
): number {
  const inBand = new Set(band.map(({ id }) => id))
  const next = new Map<string, FlowPage[]>()
  const roots: FlowPage[] = []
  for (const page of band) {
    const parent = parents.get(page.id)
    const before = parent !== undefined && inBand.has(parent) ? parent : page.path?.at(-2)
    if (before !== undefined && inBand.has(before) && columns.get(before)! < columns.get(page.id)!) {
      next.set(before, [...(next.get(before) ?? []), page])
    } else {
      roots.push(page)
    }
  }
  // A page that leads on stands on the line of the one before it.
  const inOrder = (list: FlowPage[]): FlowPage[] =>
    list.sort((a, b) => Number(next.has(b.id)) - Number(next.has(a.id)) || byAddress(a, b))
  next.forEach(inOrder)
  roots.sort((a, b) => columns.get(a.id)! - columns.get(b.id)! || byAddress(a, b))
  let row = first
  for (const root of roots) {
    row = placeTree(root, row, next, rows)
  }
  return row
}

/** How many rows a bar needs for its name. */
function rowsForName(menu: FlowMenu): number {
  return Math.ceil((menu.name.length * LETTER_WIDTH) / (MIN_CARD.height + 16))
}

function headingsFor(count: number, hasMenu: boolean, menus: FlowMenu[]): string[] {
  const names = new Set(menus.map(({ name }) => name))
  const menuName = names.size === 1 ? `in the ${[...names][0] === 'sidebar' ? 'sidebar' : 'menu'}` : 'in the sidebar or a menu'
  return Array.from({ length: count }, (_, column) => {
    if (column === 0) return 'start'
    if (!hasMenu) return `Level ${column}`
    return column === 1 ? menuName : `Level ${column - 1}`
  })
}

/** Links inside a feature, and those that lead from the start into the app. The others wait for a selected page. */
export function shownLinks({ pages, links }: PageMap, columns: ReadonlyMap<string, number>): FlowLink[] {
  return links.filter(
    ({ from, to }) =>
      columns.has(from) &&
      columns.has(to) &&
      (columns.get(from) === 0 || pages.get(from)!.feature === pages.get(to)!.feature)
  )
}

/**
 * `textOf` is what a card says about its page, which decides how tall it is. `extra` are links to draw in the space that the
 * others leave, such as those of a selected page.
 */
export function buildFlow(
  map: PageMap,
  textOf: (page: FlowPage) => string | null = () => null,
  extra: FlowLink[] = []
): FlowBoard {
  const { pages } = map
  const texts = new Map(
    [...pages.values()].map((page) => [
      page.id,
      cardText(page.address, textOf(page), page.extras.length > 0 ? [`+ ${page.extras.join(', ')}`] : [])
    ])
  )
  const sizeOf = (id: string): Size => ({ width: MIN_CARD.width, height: texts.get(id)!.height })
  // An unclear redirect is only a note on its pages, because a box for it would tear features apart.
  const areas = map.areas.filter(({ signInNeeded }) => signInNeeded)
  const notesOf = (id: string): string[] => map.areas.flatMap(({ label, pages: own }) => (own.has(id) ? [label] : []))
  const parents = parentsOf(map)
  const { columns, hasMenu } = columnsOf(map)
  const areasOf = (id: string): number[] => areas.flatMap((area, index) => (area.pages.has(id) ? [index] : []))
  const keyOf = (id: string): string => areasOf(id).join(' ')
  const labelOf = (key: string): string => key.split(' ').map((index) => areas[Number(index)]!.label).join(' · ')
  const placed = [...pages.values()].filter(({ id }) => columns.has(id))
  const menuOrder = new Map([...new Set(map.menus.flatMap((menu) => menu.pages))].map((id, index) => [id, index]))
  const orderOf = (band: FlowPage[]): number =>
    Math.min(...band.map(({ id }) => (columns.get(id) === 1 ? (menuOrder.get(id) ?? Infinity) : Infinity)))

  const sections = [...new Set(placed.map(({ id }) => keyOf(id)))].map((key): Section => {
    const own = placed.filter(({ id }) => keyOf(id) === key)
    const inBands = own.filter(({ id }) => columns.get(id) !== 0)
    const bands = [...new Set(inBands.map(({ feature }) => feature))]
      .map((feature) => inBands.filter((page) => page.feature === feature).sort(byAddress))
      .sort((a, b) => {
        const [left, right] = [orderOf(a), orderOf(b)]
        return left === right ? byAddress(a[0]!, b[0]!) : left - right
      })
    const starts = own
      .filter(({ id }) => columns.get(id) === 0)
      .sort((a, b) => Number(b.id === 'route:/') - Number(a.id === 'route:/') || byAddress(a, b))
    return { key, bands, starts, rows: 0 }
  })
  const rank = ({ key, bands, starts }: Section): number =>
    (key !== '' && starts.length > 0 ? 4 : 0) + (bands.some((band) => orderOf(band) < Infinity) ? 0 : 2) + (key === '' ? 1 : 0)
  sections.sort((a, b) => rank(a) - rank(b) || (a.key < b.key ? -1 : 1))

  // The start stands beside the first area, unless it is inside one.
  const free = sections.find(({ key }) => key === '')?.starts ?? []
  const rows = new Map<string, number>()
  const breaks = new Map<number, 'band' | 'section'>()
  const firstRows = new Map<Section, number>()
  let row = 0
  for (const section of sections) {
    const starts = section.key === '' ? [] : section.starts
    if (section.bands.length === 0 && starts.length === 0) {
      continue
    }
    firstRows.set(section, row)
    breaks.set(row, 'section')
    let end = row
    for (const band of section.bands) {
      if (end > row) {
        breaks.set(end, 'band')
      }
      const bandStart = end
      end = placeBand(band, end, columns, parents, rows)
      // A menu that ends in this band keeps the rows that its name needs, before the next band begins.
      for (const menu of map.menus) {
        const own = menu.pages.filter((id) => columns.get(id) === 1)
        const at = own.flatMap((id) => rows.get(id) ?? [])
        if (at.length === own.length && Math.max(...at) >= bandStart) {
          end = Math.max(end, Math.min(...at) + rowsForName(menu) + 1)
        }
      }
    }
    starts.forEach(({ id }, index) => rows.set(id, row + index))
    end = Math.max(end, row + starts.length)
    section.rows = end - row
    row = end
  }

  const cells = placed.map(({ id }): Cell => {
    const own = rows.get(id)
    return { id, column: columns.get(id)!, row: own ?? null, start: own === undefined ? free.findIndex((page) => page.id === id) : 0 }
  })
  const bars = map.menus.flatMap((menu): Bar[] => {
    const own = menu.pages.filter((id) => columns.get(id) === 1)
    if (own.length === 0) {
      return []
    }
    const at = own.map((id) => rows.get(id)!)
    const [first, last] = [Math.min(...at), Math.max(...at)]
    // The bar ends before the next page of the column that is not in the menu, also when its name does not fit then.
    const below = [...rows].flatMap(([id, other]) => (other > last && columns.get(id) === 1 ? [other] : []))
    return [
      {
        id: `bar:${menu.id}`,
        first,
        last: Math.max(last, Math.min(first + rowsForName(menu), ...below.map((other) => other - 1))),
        pages: menu.pages.filter((id) => columns.get(id) === 1 || columns.get(id) === 0)
      }
    ]
  })
  const columnCount = Math.max(0, ...columns.values()) + 1
  const firstSection = [...firstRows.keys()][0]
  const isBoxed = (section: Section | undefined): boolean => section !== undefined && section.key !== ''
  const insideStart = [...firstRows].filter(([section]) => section.key !== '' && section.starts.length > 0).map(([, at]) => at)
  const links = shownLinks(map, columns)
  const drawn = new Set([...links.map(({ id }) => id), ...bars.flatMap((bar) => bar.pages.map((page) => `${bar.id}\n${page}`))])
  const canStart = new Set([...columns.keys(), ...bars.map(({ id }) => id)])
  const routed = routeLinks({
    cells,
    bars,
    links,
    extra: extra.filter(({ id, from, to }) => !drawn.has(id) && canStart.has(from) && columns.has(to)),
    rowCount: row,
    columnCount,
    size: MIN_CARD,
    heightOf: (id) => texts.get(id)!.height,
    spaceAbove: (index) => {
      if (index === 0) return HEADING_HEIGHT + (isBoxed(firstSection) ? BOX_LABEL : 0)
      const kind = breaks.get(index)
      return kind === 'section' ? BOX_PADDING * 2 + BOX_LABEL : kind === 'band' ? 14 : 0
    },
    belowStart: new Set(insideStart)
  })

  const cards: PageCard[] = placed
    .map((page) => ({
      id: page.id,
      page,
      lines: texts.get(page.id)!,
      position: routed.spots.get(page.id)!,
      size: sizeOf(page.id),
      notes: notesOf(page.id)
    }))
    .sort((a, b) => columns.get(a.id)! - columns.get(b.id)! || a.position.y - b.position.y)

  const right = Math.max(0, ...cards.map(({ position, size }) => position.x + size.width)) + BOX_PADDING + routed.sideRoom
  const boxes: Box[] = []
  for (const [section, first] of firstRows) {
    if (section.key === '') {
      continue
    }
    const last = first + section.rows - 1
    const inside = bars.filter((bar) => bar.first <= last && bar.last >= first)
    const isWhole = inside.every((bar) => bar.first >= first && bar.last <= last)
    const left =
      section.starts.length > 0
        ? -BOX_PADDING
        : (inside.length > 0 && isWhole
            ? Math.min(...inside.map(({ id }) => routed.bars.get(id)!.position.x))
            : (routed.columnLeft[1] ?? 0)) - 12
    const top = routed.rowTop[first]! - routed.laneRoom[first]! - BOX_LABEL - (first === 0 ? HEADING_HEIGHT : 0)
    const bottom = routed.rowTop[last]! + routed.rowHeight[last]! + BOX_PADDING
    boxes.push({
      id: `area:${section.key}`,
      label: labelOf(section.key),
      position: { x: left, y: top },
      size: { width: Math.max(right - left, labelRoom(labelOf(section.key))), height: bottom - top }
    })
  }

  // The first row is not always at the top, because cards of the start can stand above it.
  const headingTop = Math.min(...cards.map(({ position }) => position.y)) - routed.laneRoom[0]! - HEADING_HEIGHT
  const used = new Set(columns.values())
  const headings = headingsFor(columnCount, hasMenu, map.menus.filter((menu) => bars.some(({ id }) => id === `bar:${menu.id}`)))
    .map((text, column): Heading => ({ id: `heading:${column}`, text, position: { x: routed.columnLeft[column]!, y: headingTop } }))
    .filter((_, column) => used.has(column))

  let y = placed.length > 0 ? routed.bottom + 40 : 0
  for (const gap of GAPS) {
    const apart = [...pages.values()].filter((page) => page.gap === gap).sort(byAddress)
    if (apart.length === 0) {
      continue
    }
    headings.push({ id: `heading:${gap}`, text: gap, position: { x: 0, y } })
    y += HEADING_HEIGHT
    for (const key of [...new Set(apart.map(({ id }) => keyOf(id)))].sort()) {
      const own = apart.filter(({ id }) => keyOf(id) === key)
      const start = key === '' ? y : y + BOX_LABEL
      let bottom = start
      for (let first = 0; first < own.length; first += APART_COLUMNS) {
        const line = own.slice(first, first + APART_COLUMNS)
        line.forEach((page, column) => {
          cards.push({
            id: page.id,
            page,
            lines: texts.get(page.id)!,
            position: { x: (key === '' ? 0 : 12) + column * (MIN_CARD.width + APART_GAP.width), y: bottom },
            size: sizeOf(page.id),
            notes: notesOf(page.id)
          })
        })
        bottom += Math.max(...line.map(({ id }) => sizeOf(id).height)) + APART_GAP.height
      }
      if (key !== '') {
        const across = Math.min(own.length, APART_COLUMNS)
        const label = labelOf(key)
        boxes.push({
          id: `area:${gap}:${key}`,
          label,
          position: { x: 0, y },
          size: {
            width: Math.max(labelRoom(label), across * (MIN_CARD.width + APART_GAP.width)),
            height: bottom - y
          }
        })
      }
      y = bottom + 24
    }
  }

  const names = new Map(map.menus.map((menu) => [`bar:${menu.id}`, menu.name]))
  return {
    cards,
    areas: boxes,
    headings,
    bars: [...routed.bars].map(([id, at]) => ({ id, name: names.get(id)!, ...at })),
    lines: routed.lines,
    extra: routed.extra
  }
}
