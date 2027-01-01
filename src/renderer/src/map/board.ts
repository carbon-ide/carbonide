import type { LayoutPositions } from '../../../shared/ipc'
import { touchedFiles, type FileGroup, type MapFile, type ProjectFiles } from './files'
import { foldersIn, isInScope, scopeId, type Folder, type Scope } from './folders'

export type Spot = { x: number; y: number }
export type Size = { width: number; height: number }

type Placed = { id: string; position: Spot; size: Size; moved: boolean }
export type FileCard = Placed & { type: 'file'; file: MapFile; changed: boolean }
export type FolderCard = Placed & {
  type: 'folder'
  folder: Folder
  /** The changed files first, then the ones that most others use. */
  first: MapFile[]
  changed: ReadonlySet<string>
}
export type Card = FileCard | FolderCard
export type Label = { id: string; group: FileGroup; position: Spot }
export type Link = {
  id: string
  from: string
  to: string
  /** How many links between files it stands for. */
  count: number
  /** It leads to a file of the current change. */
  toChange: boolean
}

/** Everything that one view of the map shows. */
export type Board = {
  /** The name that saved positions are kept under. Null when cards cannot be moved. */
  canvas: string | null
  cards: Card[]
  labels: Label[]
  links: Link[]
}

export type MapFilter = 'all' | 'change'

export const FILE_SIZE: Size = { width: 216, height: 84 }
const SHARED_WIDTH = 256
/** The row of a closed card that says what changed. */
const CHANGE_FOOT = 34
export const OPEN_WIDTH = 376
export const FOLDER_SIZE: Size = { width: 196, height: 136 }
export const FOLDER_NAMES = 3

/** The space between two rows of files, and of folders. */
export const CARD_GAP = 16
export const FOLDER_GAP = 44
const COLUMN_GAP = 74
/** Columns of one group stand closer together than groups. */
const INNER_GAP = 24
const LABEL_HEIGHT = 28
const GROUP_GAP = 40
const MIN_ROWS = 6
const FOLDER_COLUMN = FOLDER_SIZE.width + 52
const FOLDER_ROW = FOLDER_SIZE.height + FOLDER_GAP

/** The groups that share a column, one above the other. */
const COLUMNS: FileGroup[][] = [['pages'], ['api', 'before'], ['shared'], ['new']]

export type BoardInput = {
  project: ProjectFiles
  changed: ReadonlySet<string>
  scope: Scope
  filter: MapFilter
  /** The heights of the cards that are open with their diff. */
  openHeights: ReadonlyMap<string, number>
  /** The saved positions of each canvas. */
  saved: Readonly<Record<string, LayoutPositions>>
}

function sizeOf(file: MapFile, { changed, openHeights }: Pick<BoardInput, 'changed' | 'openHeights'>): Size {
  const height = openHeights.get(file.path)
  if (height !== undefined) {
    return { width: OPEN_WIDTH, height }
  }
  return {
    width: file.group === 'shared' || file.group === 'new' ? SHARED_WIDTH : FILE_SIZE.width,
    height: FILE_SIZE.height + (changed.has(file.path) ? CHANGE_FOOT : 0)
  }
}

function placeFiles(files: MapFile[], input: BoardInput): { spots: Map<string, Spot>; labels: Label[] } {
  const spots = new Map<string, Spot>()
  const labels: Label[] = []
  let left = 0
  for (const groups of COLUMNS) {
    let top = 0
    let right = left
    for (const group of groups) {
      const inGroup = files.filter((file) => file.group === group)
      if (inGroup.length === 0) {
        continue
      }
      const ordered = [
        ...inGroup.filter(({ path }) => input.changed.has(path)),
        ...inGroup.filter(({ path }) => !input.changed.has(path))
      ]
      labels.push({ id: `label:${group}`, group, position: { x: left, y: top } })
      const start = top + LABEL_HEIGHT
      // A long group goes on in the next column, so the map stays about as wide as it is high.
      const rows = Math.max(MIN_ROWS, Math.ceil(Math.sqrt(inGroup.length * 2.2)))
      let x = left
      let y = start
      let width = 0
      let bottom = start
      ordered.forEach((file, index) => {
        if (index > 0 && index % rows === 0) {
          x += width + INNER_GAP
          y = start
          width = 0
        }
        const size = sizeOf(file, input)
        spots.set(file.path, { x, y })
        y += size.height + CARD_GAP
        width = Math.max(width, size.width)
        bottom = Math.max(bottom, y)
      })
      right = Math.max(right, x + width)
      top = bottom + GROUP_GAP
    }
    left = right > left ? right + COLUMN_GAP : left
  }
  return { spots, labels }
}

/** Puts a folder to the right of the folders that use it, as far as they do not use each other. */
function placeFolders(ids: string[], links: Link[]): Map<string, Spot> {
  const balance = new Map(ids.map((id) => [id, 0]))
  for (const { from, to, count } of links) {
    balance.set(from, balance.get(from)! + count)
    balance.set(to, balance.get(to)! - count)
  }
  // The ones that mostly use others come first. Every link then counts in one direction only, so there is no circle.
  const ordered = [...ids].sort((a, b) => balance.get(b)! - balance.get(a)! || (a < b ? -1 : 1))
  const place = new Map(ordered.map((id, index) => [id, index]))
  const incoming = new Map<string, string[]>()
  for (const { from, to } of links) {
    if (place.get(from)! < place.get(to)!) {
      incoming.set(to, [...(incoming.get(to) ?? []), from])
    }
  }
  const linked = new Set(links.flatMap(({ from, to }) => [from, to]))
  const rank = new Map<string, number>()
  for (const id of ordered) {
    rank.set(id, Math.max(0, ...(incoming.get(id) ?? []).map((from) => rank.get(from)! + 1)))
  }
  const rows = Math.max(3, Math.ceil(Math.sqrt(ids.length * 0.8)))
  const spots = new Map<string, Spot>()
  let column = 0
  const put = (group: string[]): void => {
    group.forEach((id, index) => {
      const at = { x: (column + Math.floor(index / rows)) * FOLDER_COLUMN, y: (index % rows) * FOLDER_ROW }
      spots.set(id, at)
    })
    column += Math.ceil(group.length / rows)
  }
  const last = Math.max(0, ...rank.values())
  for (let step = 0; step <= last; step += 1) {
    put(ids.filter((id) => linked.has(id) && rank.get(id) === step))
  }
  put(ids.filter((id) => !linked.has(id)))
  return spots
}

/** The links between the cards. `cardOf` names the card that a file is on. */
function linksBetween(project: ProjectFiles, changed: ReadonlySet<string>, cardOf: ReadonlyMap<string, string>): Link[] {
  const links = new Map<string, Link>()
  for (const [path, from] of cardOf) {
    for (const used of project.uses.get(path) ?? []) {
      const to = cardOf.get(used)
      if (to === undefined || to === from) {
        continue
      }
      const id = `${from}\n${to}`
      const link = links.get(id) ?? { id, from, to, count: 0, toChange: false }
      link.count += 1
      link.toChange ||= changed.has(used)
      links.set(id, link)
    }
  }
  return [...links.values()]
}

/** The files of a scope that the filter keeps. */
export function shownPaths({ project, changed, scope, filter }: Pick<BoardInput, 'project' | 'changed' | 'scope' | 'filter'>): string[] {
  const touched = filter === 'change' ? touchedFiles(project, changed) : null
  return [...project.files.keys()].filter((path) => isInScope(path, scope) && (!touched || touched.has(path)))
}

export function buildBoard(input: BoardInput): Board {
  const { project, changed, scope, filter } = input
  const paths = shownPaths(input)
  const folders = foldersIn(paths, scope)
  const id = scopeId(scope)
  // What the filter shows follows the change, so positions that are saved for it would soon mean nothing.
  const canvas = filter === 'change' ? null : `${folders ? 'folders' : 'files'}${id ? `:${id}` : ''}`
  const positions = (canvas && input.saved[canvas]) || {}
  const placed = (key: string, spot: Spot): Pick<Placed, 'position' | 'moved'> => {
    const own = Object.hasOwn(positions, key) ? positions[key] : undefined
    return own ? { position: { x: own[0], y: own[1] }, moved: true } : { position: spot, moved: false }
  }

  if (folders) {
    const cardOf = new Map(folders.flatMap((folder) => folder.paths.map((path) => [path, scopeId(folder)])))
    const links = linksBetween(project, changed, cardOf)
    const spots = placeFolders(folders.map(scopeId), links)
    const users = (path: string): number => project.usedBy.get(path)?.length ?? 0
    const byId = new Map(folders.map((folder) => [scopeId(folder), folder]))
    const cards = [...spots.keys()].map((key): FolderCard => {
      const folder = byId.get(key)!
      const ordered = [...folder.paths].sort(
        (a, b) => Number(changed.has(b)) - Number(changed.has(a)) || users(b) - users(a)
      )
      return {
        type: 'folder',
        id: key,
        folder,
        first: ordered.slice(0, FOLDER_NAMES).map((path) => project.files.get(path)!),
        changed: new Set(folder.paths.filter((path) => changed.has(path))),
        size: FOLDER_SIZE,
        ...placed(key, spots.get(key)!)
      }
    })
    return { canvas, cards, labels: [], links }
  }

  const files = paths.map((path) => project.files.get(path)!)
  const { spots, labels } = placeFiles(files, input)
  // The Tab key follows the order on the map.
  const inOrder = [...spots.keys()].map((path) => project.files.get(path)!)
  const cards = inOrder.map((file): FileCard => ({
    type: 'file',
    id: file.path,
    file,
    changed: changed.has(file.path),
    size: sizeOf(file, input),
    ...placed(file.path, spots.get(file.path)!)
  }))
  return { canvas, cards, labels, links: linksBetween(project, changed, new Map(paths.map((path) => [path, path]))) }
}

export type Direction = 'left' | 'right' | 'up' | 'down'

/** The closest card in a direction. A card that is more to the side than ahead does not count. */
export function nextCard(cards: Array<Omit<Placed, 'moved'>>, from: string, direction: Direction): string | null {
  const middle = ({ position, size }: Omit<Placed, 'moved'>): Spot => ({
    x: position.x + size.width / 2,
    y: position.y + size.height / 2
  })
  const start = cards.find(({ id }) => id === from)
  if (!start) {
    return null
  }
  const at = middle(start)
  const sign = direction === 'left' || direction === 'up' ? -1 : 1
  const isAcross = direction === 'left' || direction === 'right'
  let best: { id: string; distance: number } | null = null
  for (const card of cards) {
    const to = middle(card)
    const ahead = (isAcross ? to.x - at.x : to.y - at.y) * sign
    const aside = Math.abs(isAcross ? to.y - at.y : to.x - at.x)
    // Groups have large gaps, so going across can also end a bit higher or lower.
    if (card.id === from || ahead <= 1 || (!isAcross && aside > FILE_SIZE.width)) {
      continue
    }
    const distance = ahead + aside * 2
    if (!best || distance < best.distance) {
      best = { id: card.id, distance }
    }
  }
  return best?.id ?? null
}
