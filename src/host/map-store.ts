import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync
} from 'node:fs'
import { copyFile, open } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
  EDGE_KINDS,
  isGraph,
  LABEL_SOURCES,
  LINK_KINDS,
  NODE_KINDS,
  SIGN_IN_STATES,
  USE_KINDS,
  type Graph,
  type GraphEdge,
  type GraphNode,
  type LinkCode,
  type NodeCode
} from '../shared/graph'
import type { Remembered, RememberedOrigin } from './compilers/memory'
import type { FilePrints } from './compilers/types'
import type { ParsedFile } from './graph/parse'
import type { Steps } from './turns'

export type SavedMap = {
  graph: Graph
  unreadable: string[]
  /** What the map was made from. */
  files: FilePrints
  /** What the next read can use again. `read` leaves it out, because it is only needed after a change. */
  remembered?: Remembered
}

/** Keeps the last map of each project. A map can always be made again, so nothing here throws. */
export type MapStore = {
  /** Null when there is none, when another version of Carbonide made it, or when it is damaged. */
  read: (root: string) => SavedMap | null
  /** What was remembered with the map. Null in the same cases as the map. */
  readRemembered: (root: string) => Remembered | null
  /**
   * Saves in the background, in short turns, and replaces only the rows that are different. It takes the place of a save of
   * the same project that still runs.
   */
  save: (root: string, map: SavedMap) => void
  /** Ends the saves that still run. The maps from before them stay. */
  close: () => void
}

export type MapStoreOptions = {
  folder: string
  /** Names the version of Carbonide. */
  version: string
  /** Gets the reason when a map could not be saved. */
  onError?: (root: string, reason: string) => void
  /** How long a new map waits, so the window gets it first. */
  delayMs?: number
}

/** Raise it when the tables or the facts change. */
const TABLES_VERSION = 3
const SAVE_DELAY_MS = 1000
/** How long a save runs before other work of the host gets a turn. */
const SAVE_TURN_MS = 10
const DAY_MS = 24 * 60 * 60 * 1000
/** A map that was not used for this long is removed. */
const MAX_AGE_MS = 30 * DAY_MS
const MAX_MAPS = 20
/** A temporary file this old is from a save that was cut off. */
const MAX_TEMP_AGE_MS = 60 * 60 * 1000

/**
 * Rows name files, nodes and groups by number, because their texts are long. A node id mostly has the path of its file in
 * it, so only the parts around the path are kept. `file` is the file that a row comes from, and for a connection that is
 * the file of its `source`. What stays in the map keeps its number, so the rows that name it stay the same too.
 *
 * `place` gives the order, which is part of the map. The places have gaps, so new rows fit between the others.
 *
 * `parsed` and `origins` are what the next read can use again. An origin names its checks and what was found by the numbers
 * of `texts`, because most of them have the same ones.
 */
const TABLES = `
CREATE TABLE facts (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE files (id INTEGER PRIMARY KEY, place INTEGER NOT NULL, path TEXT NOT NULL, print TEXT);
CREATE TABLE groups (
  id INTEGER PRIMARY KEY, place INTEGER NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, parent TEXT
);
CREATE TABLE nodes (
  id INTEGER PRIMARY KEY, place INTEGER NOT NULL, file INTEGER, key_start TEXT NOT NULL, key_end TEXT,
  kind INTEGER NOT NULL, role TEXT NOT NULL, label TEXT NOT NULL, snippet TEXT NOT NULL, badges TEXT, parent INTEGER,
  in_group INTEGER, flags INTEGER NOT NULL, doc TEXT, symbol TEXT, line INTEGER, end_line INTEGER, uses TEXT
);
CREATE TABLE edges (
  id INTEGER PRIMARY KEY, place INTEGER NOT NULL, file INTEGER, kind INTEGER NOT NULL, source INTEGER NOT NULL,
  target INTEGER NOT NULL, label TEXT NOT NULL, link TEXT
);
CREATE TABLE parsed (file INTEGER PRIMARY KEY, print TEXT NOT NULL, value TEXT NOT NULL);
CREATE TABLE texts (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE origins (id INTEGER PRIMARY KEY, key TEXT NOT NULL, checks TEXT NOT NULL, found TEXT NOT NULL);`

const INDEXES = [
  'CREATE INDEX nodes_file ON nodes (file)',
  'CREATE INDEX edges_source ON edges (source)',
  'CREATE INDEX edges_target ON edges (target)'
]

const SHOW_ON_APP = 1
const EXPORTED = 2
const SERVER_ACTION = 4

/** A number of a row, or the text itself after `=` when no row has it. */
type Ref = number | string
type Column = string | number | Uint8Array | null
type Row = Record<string, Column>

export function createMapStore({ folder, version, onError, delayMs = SAVE_DELAY_MS }: MapStoreOptions): MapStore {
  const running = new Map<string, { isStopped: boolean }>()
  const pathOf = (root: string): string => join(folder, `${createHash('sha256').update(root).digest('hex')}.db`)

  /** Writes the map into a database. Returns false when the job was stopped. */
  async function fill(path: string, map: SavedMap, isNew: boolean, job: { isStopped: boolean }): Promise<boolean> {
    const db = new DatabaseSync(path)
    try {
      const steps = writeSteps(db, map, version, isNew)
      for (let isDone = false; !isDone; ) {
        const turnEnd = performance.now() + SAVE_TURN_MS
        while (!isDone && performance.now() < turnEnd) {
          isDone = steps.next().done === true
        }
        await new Promise((resolve) => setImmediate(resolve))
        if (job.isStopped) {
          return false
        }
      }
      return true
    } finally {
      db.close()
    }
  }

  /** Changes the rows that are different in a copy of the saved map. Returns false when there is none that can be used. */
  async function change(root: string, temp: string, map: SavedMap, job: { isStopped: boolean }): Promise<boolean> {
    try {
      await copyFile(pathOf(root), temp)
      chmodSync(temp, 0o600)
      return (await fill(temp, map, false, job)) || job.isStopped
    } catch {
      // It is the first save, the map is damaged, or another version of Carbonide made it.
      rmSync(temp, { force: true })
      return false
    }
  }

  async function write(root: string, map: SavedMap, job: { isStopped: boolean }): Promise<void> {
    const temp = join(folder, `${randomUUID()}.tmp`)
    try {
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      if (job.isStopped) {
        return
      }
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      chmodSync(folder, 0o700)
      if (!(await change(root, temp, map, job))) {
        // SQLite would make the file readable for others.
        closeSync(openSync(temp, 'wx', 0o600))
        await fill(temp, map, true, job)
      }
      if (job.isStopped) {
        return
      }
      // Without this, a power cut could leave the new name with only a part of the file.
      const file = await open(temp, 'r+')
      await file.sync().finally(() => file.close())
      if (!job.isStopped) {
        renameSync(temp, pathOf(root))
        removeOld(folder)
      }
    } catch (error) {
      if (!job.isStopped) {
        onError?.(root, error instanceof Error ? error.message : 'unknown error')
      }
    } finally {
      quietly(() => rmSync(temp, { force: true }))
      if (running.get(root) === job) {
        running.delete(root)
      }
    }
  }

  function readFrom<T>(root: string, take: (db: DatabaseSync, version: string) => T | null): T | null {
    const path = pathOf(root)
    let db: DatabaseSync | null = null
    try {
      if (!existsSync(path)) {
        return null
      }
      db = new DatabaseSync(path, { readOnly: true })
      const found = take(db, version)
      if (found) {
        // The age of a map counts from its last use.
        quietly(() => utimesSync(path, new Date(), new Date()))
      }
      return found
    } catch {
      return null
    } finally {
      quietly(() => db?.close())
    }
  }

  return {
    read: (root) => readFrom(root, readMap),
    readRemembered: (root) => readFrom(root, readRemembered),
    save(root, map) {
      const before = running.get(root)
      if (before) {
        before.isStopped = true
      }
      const job = { isStopped: false }
      running.set(root, job)
      void write(root, map, job)
    },
    close() {
      running.forEach((job) => {
        job.isStopped = true
      })
    }
  }
}

function quietly(work: () => void): void {
  try {
    work()
  } catch {
    // What is left is removed later, or does no harm.
  }
}

/** The rows of a table before a save: what is in each one, and the number and the place of each key. */
type Before = { cells: Map<Column, string>; ids: Map<string, number>; places: Map<string, number> }
type Numbered = { id: number; place: number }

/** The room between two rows of a new table, and the room that a row takes from it that is added later. */
const PLACE_GAP = 1024
const ADDED_GAP = 16

/** Reads a table. `keyOf` gives what tells its rows apart, without their number and their place. */
function* readTable(db: DatabaseSync, table: string, keyOf: (row: Row) => string = () => ''): Steps<Before> {
  const before: Before = { cells: new Map(), ids: new Map(), places: new Map() }
  for (const row of db.prepare(`SELECT * FROM ${table}`).iterate() as Iterable<Row>) {
    const [id = null, ...cells] = Object.values(row)
    before.cells.set(id, JSON.stringify(cells))
    if (typeof id === 'number') {
      const key = keyOf(row)
      before.ids.set(key, id)
      before.places.set(key, Number(row.place))
    }
    yield
  }
  return before
}

/** Makes a table have these rows. The first column is the key. Only rows that are different are written. */
function* replaceRows(db: DatabaseSync, table: string, { cells: before }: Before, rows: Iterable<Column[]>): Steps<void> {
  const gone = new Set(before.keys())
  let put: StatementSync | null = null
  for (const row of rows) {
    const [id = null, ...cells] = row
    if (before.get(id) !== JSON.stringify(cells)) {
      put ??= db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (${row.map(() => '?').join(', ')})`)
      put.run(...row)
    }
    gone.delete(id)
    yield
  }
  const key = table === 'facts' ? 'name' : table === 'parsed' ? 'file' : 'id'
  const remove = db.prepare(`DELETE FROM ${table} WHERE ${key} = ?`)
  for (const id of gone) {
    remove.run(id)
    yield
  }
}

/** Gives each key its number. What was there before keeps it, and no number is used for something else in one save. */
function numbersOf(keys: Iterable<string>, { ids }: Before): Map<string, number> {
  let last = 0
  ids.forEach((id) => {
    last = Math.max(last, id)
  })
  return new Map([...new Set(keys)].map((key) => [key, ids.get(key) ?? (last += 1)]))
}

/**
 * Gives each key a place that grows from one to the next. As many as possible keep the one that they had. Only when there
 * is no room left for a new one, all get new places.
 */
function placesOf(keys: readonly string[], { places }: Before): number[] {
  const before = keys.map((key) => places.get(key))
  const kept = longestRise(before)
  const found: number[] = []
  let last = 0
  for (let index = 0; index < keys.length; ) {
    let end = index
    while (end < keys.length && !kept.has(end)) {
      end += 1
    }
    const next = end < keys.length ? (before[end] ?? 0) : Infinity
    const room = Math.floor((next - last) / (end - index + 1))
    const step = next === Infinity ? PLACE_GAP : Math.min(room, ADDED_GAP)
    if (end > index && step < 1) {
      return keys.map((_, at) => (at + 1) * PLACE_GAP)
    }
    for (; index < end; index += 1) {
      last += step
      found.push(last)
    }
    if (end < keys.length) {
      last = next
      found.push(next)
      index += 1
    }
  }
  return found
}

/** The indexes of the most values that grow from one to the next. */
function longestRise(values: ReadonlyArray<number | undefined>): Set<number> {
  /** The index that ends the best row of each length, and the index before each one in its row. */
  const ends: number[] = []
  const previous: number[] = []
  for (const [index, value] of values.entries()) {
    if (value === undefined) {
      continue
    }
    let low = 0
    let high = ends.length
    while (low < high) {
      const middle = (low + high) >> 1
      if ((values[ends[middle]!] ?? 0) < value) {
        low = middle + 1
      } else {
        high = middle
      }
    }
    previous[index] = ends[low - 1] ?? -1
    ends[low] = index
  }
  const found = new Set<number>()
  for (let index = ends.at(-1) ?? -1; index >= 0; index = previous[index] ?? -1) {
    found.add(index)
  }
  return found
}

function number(keys: readonly string[], before: Before): { ids: Map<string, number>; rows: Numbered[] } {
  const ids = numbersOf(keys, before)
  const places = placesOf(keys, before)
  return { ids, rows: keys.map((key, index) => ({ id: ids.get(key)!, place: places[index]! })) }
}

/** Changes the database to a map, and pauses after each row. Throws when the database is not one of this version. */
function* writeSteps(
  db: DatabaseSync,
  { graph, unreadable, files, remembered }: SavedMap,
  version: string,
  isNew: boolean
): Steps<void> {
  // The file gets its name only when it is complete, so it needs no journal.
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;')
  if (isNew) {
    db.exec(`PRAGMA user_version = ${TABLES_VERSION}; BEGIN; ${TABLES}`)
  } else if (isOfVersion(db, version)) {
    db.exec('BEGIN')
  } else {
    throw new Error('Another version of Carbonide saved this map.')
  }
  const facts = {
    version,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    unreadable,
    linkGaps: graph.linkGaps,
    pageFlow: graph.pageFlow,
    pageFunctions: graph.pageFunctions,
    data: graph.data,
    processNames: graph.processNames
  }
  const factRows = Object.entries(facts).flatMap(([name, value]) => (value === undefined ? [] : [[name, JSON.stringify(value)]]))
  yield* replaceRows(db, 'facts', yield* readTable(db, 'facts'), factRows)

  /** The files of the map, and then the ones that only a node or a link names. */
  const paths = new Set(files.keys())
  graph.nodes.forEach(({ file }) => file !== null && paths.add(file))
  graph.edges.forEach(({ link }) => link && paths.add(link.file))
  yield
  const filesBefore = yield* readTable(db, 'files', ({ path }) => textOut(path))
  const fileNumbers = number([...paths], filesBefore)
  const fileId = (path: string): number => fileNumbers.ids.get(path)!
  const fileRows = [...paths].map((path, index) => {
    const { id, place } = fileNumbers.rows[index]!
    return [id, place, textIn(path), files.get(path) ?? null]
  })
  yield* replaceRows(db, 'files', filesBefore, fileRows)

  const groupsBefore = yield* readTable(db, 'groups', ({ key }) => textOut(key))
  const groupNumbers = number(graph.groups.map(({ id }) => id), groupsBefore)
  const groupRows = graph.groups.map(({ id: key, kind, label, parent }, index) => {
    const { id, place } = groupNumbers.rows[index]!
    return [id, place, textIn(key), kind, textIn(label), textIn(parent)]
  })
  yield* replaceRows(db, 'groups', groupsBefore, groupRows)

  const pathsBefore = new Map<Column, string>([...filesBefore.ids].map(([path, id]) => [id, path]))
  const nodesBefore = yield* readTable(db, 'nodes', (row) => nodeKeyOf(row, pathsBefore))
  const nodeNumbers = number(graph.nodes.map(({ id }) => id), nodesBefore)
  const nodeRef = (id: string): Ref => nodeNumbers.ids.get(id) ?? `=${id}`
  function* nodeRows(): Generator<Column[]> {
    for (const [index, node] of graph.nodes.entries()) {
      yield nodeRow(node, nodeNumbers.rows[index]!)
    }
  }
  const nodeRow = (node: GraphNode, { id: nodeId, place }: Numbered): Column[] => {
    const { id, file, code } = node
    const at = file ? id.indexOf(file) : -1
    const [start, end] = file && at >= 0 ? [id.slice(0, at), id.slice(at + file.length)] : [id, null]
    return [
      nodeId,
      place,
      file === null ? null : fileId(file),
      textIn(start),
      textIn(end),
      NODE_KINDS.indexOf(node.kind),
      textIn(node.role),
      textIn(node.label),
      textIn(node.snippet),
      node.badges.length > 0 ? JSON.stringify(node.badges) : null,
      node.parent === null ? null : textIn(nodeRef(node.parent)),
      node.group === null ? null : textIn(groupNumbers.ids.get(node.group) ?? `=${node.group}`),
      (node.showOnApp ? SHOW_ON_APP : 0) | (code?.exported ? EXPORTED : 0) | (code?.serverAction ? SERVER_ACTION : 0),
      textIn(node.doc),
      textIn(node.symbol),
      code?.line ?? null,
      code?.endLine ?? null,
      code && code.uses.length > 0
        ? JSON.stringify(
            code.uses.map(({ kind, text, line, to }) => [USE_KINDS.indexOf(kind), text, line, to === null ? null : nodeRef(to)])
          )
        : null
    ]
  }
  yield* replaceRows(db, 'nodes', nodesBefore, nodeRows())

  // A connection has no name, so all that is in it tells it apart.
  const edgesBefore = yield* readTable(db, 'edges', (row) => JSON.stringify(Object.values(row).slice(2)))
  const fileOfNode = new Map(graph.nodes.map(({ id, file }) => [id, file]))
  const edgeCells: Column[][] = []
  for (const { kind, from, to, label, link } of graph.edges) {
    const file = fileOfNode.get(from) ?? null
    edgeCells.push([
      file === null ? null : fileId(file),
      EDGE_KINDS.indexOf(kind),
      textIn(nodeRef(from)),
      textIn(nodeRef(to)),
      textIn(label),
      link ? JSON.stringify(packLink(link, fileId(link.file))) : null
    ])
    yield
  }
  const edgeNumbers = number(edgeCells.map((cells) => JSON.stringify(cells)), edgesBefore)
  yield
  const edgeRows = edgeCells.map((cells, index) => {
    const { id, place } = edgeNumbers.rows[index]!
    return [id, place, ...cells]
  })
  yield* replaceRows(db, 'edges', edgesBefore, edgeRows)
  if (remembered) {
    yield* writeRemembered(db, remembered, fileNumbers.ids)
  }
  if (isNew) {
    for (const index of INDEXES) {
      db.exec(index)
      yield
    }
  }
  db.exec('COMMIT')
}

function* writeRemembered(db: DatabaseSync, { files, origins }: Remembered, fileIds: ReadonlyMap<string, number>): Steps<void> {
  // The results are long, so they are not read to compare them. A file with the same text has the same result.
  const prints = new Map(
    (db.prepare('SELECT file, print FROM parsed').all() as Row[]).map(({ file, print }) => [file as number, print])
  )
  const addParsed = db.prepare('INSERT OR REPLACE INTO parsed VALUES (?, ?, ?)')
  for (const [path, { print, parsed }] of files) {
    const id = fileIds.get(path)
    if (id === undefined) {
      continue
    }
    if (prints.get(id) !== print) {
      addParsed.run(id, print, JSON.stringify(parsed))
    }
    prints.delete(id)
    yield
  }
  const removeParsed = db.prepare('DELETE FROM parsed WHERE file = ?')
  for (const id of prints.keys()) {
    removeParsed.run(id)
    yield
  }

  const textsBefore = yield* readTable(db, 'texts', ({ value }) => String(value))
  const texts = new Set<string>()
  for (const { checks, found } of origins.values()) {
    checks.forEach((text) => texts.add(text))
    found.forEach((text) => texts.add(text))
    yield
  }
  const textIds = numbersOf(texts, textsBefore)
  yield* replaceRows(db, 'texts', textsBefore, [...textIds].map(([text, id]) => [id, text]))

  const originsBefore = yield* readTable(db, 'origins', ({ key }) => String(key))
  const originIds = numbersOf(origins.keys(), originsBefore)
  const pack = (list: readonly string[]): string => JSON.stringify(list.map((text) => textIds.get(text)))
  const originRows = [...origins].map(([key, { checks, found }]) => [originIds.get(key)!, key, pack(checks), pack(found)])
  yield* replaceRows(db, 'origins', originsBefore, originRows)
}

function readRemembered(db: DatabaseSync, version: string): Remembered | null {
  if (!isOfVersion(db, version)) {
    return null
  }
  const rows = (query: string): Row[] => db.prepare(query).all() as Row[]
  const files = new Map<string, { print: string; parsed: ParsedFile }>()
  for (const { path, print, value } of rows(
    'SELECT path, parsed.print AS print, value FROM parsed JOIN files ON files.id = parsed.file ORDER BY place'
  )) {
    files.set(textOut(path), { print: String(print), parsed: JSON.parse(String(value)) as ParsedFile })
  }
  const texts = new Map<Column | undefined, string>(rows('SELECT * FROM texts').map(({ id, value }) => [id, String(value)]))
  const unpack = (list: Column | undefined): string[] =>
    (JSON.parse(String(list)) as number[]).map((id) => known(texts, id))
  const origins = new Map<string, RememberedOrigin>()
  for (const { key, checks, found } of rows('SELECT * FROM origins')) {
    origins.set(String(key), { checks: unpack(checks), found: unpack(found) })
  }
  return { files, origins }
}

function isOfVersion(db: DatabaseSync, version: string): boolean {
  const tables = db.prepare('PRAGMA user_version').get() as Row | undefined
  if (tables?.user_version !== TABLES_VERSION) {
    return false
  }
  const fact = db.prepare("SELECT value FROM facts WHERE name = 'version'").get() as Row | undefined
  return fact !== undefined && JSON.parse(String(fact.value)) === version
}

function nodeKeyOf({ file, key_start, key_end }: Row, paths: ReadonlyMap<Column | undefined, string>): string {
  return key_end === null ? textOut(key_start) : `${textOut(key_start)}${known(paths, file)}${textOut(key_end)}`
}

/** A menu gives a connection for each of its links on each page, so a link has no names in it. */
type PackedLink = [kind: number, automatic: 0 | 1, condition: number | null, labelFrom: number, file: number, line: number]

function packLink({ kind, automatic, condition, labelFrom, line }: LinkCode, file: number): PackedLink {
  return [
    LINK_KINDS.indexOf(kind),
    automatic ? 1 : 0,
    condition === undefined ? null : SIGN_IN_STATES.indexOf(condition),
    LABEL_SOURCES.indexOf(labelFrom),
    file,
    line
  ]
}

function readMap(db: DatabaseSync, version: string): SavedMap | null {
  if (!isOfVersion(db, version)) {
    return null
  }
  const rows = (query: string): Row[] => db.prepare(query).all() as Row[]
  const facts = new Map(rows('SELECT name, value FROM facts').map(({ name, value }) => [name, JSON.parse(String(value)) as unknown]))
  const paths = new Map<Column, string>()
  const files: FilePrints = new Map()
  for (const { id, path, print } of rows('SELECT * FROM files ORDER BY place')) {
    const text = textOut(path)
    paths.set(id ?? null, text)
    if (typeof print === 'string') {
      files.set(text, print)
    }
  }
  const groupRows = rows('SELECT * FROM groups ORDER BY place')
  const groupKeys = new Map(groupRows.map(({ id, key }) => [id, textOut(key)]))
  const nodeRows = rows('SELECT * FROM nodes ORDER BY place')
  const nodeKeys = new Map(nodeRows.map((row) => [row.id, nodeKeyOf(row, paths)]))
  const nodes = nodeRows.map((row): GraphNode => {
    const flags = Number(row.flags)
    const node: GraphNode = {
      id: known(nodeKeys, row.id),
      kind: NODE_KINDS[Number(row.kind)]!,
      role: textOut(row.role),
      label: textOut(row.label),
      file: row.file === null ? null : known(paths, row.file),
      snippet: textOut(row.snippet),
      badges: row.badges === null ? [] : (JSON.parse(String(row.badges)) as string[]),
      parent: row.parent === null ? null : known(nodeKeys, row.parent),
      showOnApp: (flags & SHOW_ON_APP) !== 0,
      group: row.in_group === null ? null : known(groupKeys, row.in_group),
      doc: row.doc === null ? null : textOut(row.doc),
      symbol: row.symbol === null ? null : textOut(row.symbol)
    }
    if (row.line !== null) {
      const uses = row.uses === null ? [] : (JSON.parse(String(row.uses)) as Array<[number, string, number, Ref | null]>)
      node.code = {
        line: Number(row.line),
        endLine: Number(row.end_line),
        exported: (flags & EXPORTED) !== 0,
        serverAction: (flags & SERVER_ACTION) !== 0,
        uses: uses.map(([kind, text, line, to]) => ({
          kind: USE_KINDS[kind]!,
          text,
          line,
          to: to === null ? null : known(nodeKeys, to)
        }))
      } satisfies NodeCode
    }
    return node
  })
  const edges = rows('SELECT * FROM edges ORDER BY place').map((row): GraphEdge => {
    const edge: GraphEdge = {
      kind: EDGE_KINDS[Number(row.kind)]!,
      from: known(nodeKeys, row.source),
      to: known(nodeKeys, row.target),
      label: textOut(row.label)
    }
    if (row.link !== null) {
      const [kind, automatic, condition, labelFrom, file, line] = JSON.parse(String(row.link)) as PackedLink
      edge.link = {
        kind: LINK_KINDS[kind]!,
        automatic: automatic === 1,
        ...(condition === null ? {} : { condition: SIGN_IN_STATES[condition]! }),
        labelFrom: LABEL_SOURCES[labelFrom]!,
        file: known(paths, file),
        line
      }
    }
    return edge
  })
  const graph = {
    nodes,
    edges,
    groups: groupRows.map(({ key, kind, label, parent }) => ({
      id: textOut(key),
      kind,
      label: textOut(label),
      parent: parent === null ? null : textOut(parent)
    })),
    ...(facts.has('linkGaps') ? { linkGaps: facts.get('linkGaps') } : {}),
    ...(facts.has('pageFlow') ? { pageFlow: facts.get('pageFlow') } : {}),
    ...(facts.has('pageFunctions') ? { pageFunctions: facts.get('pageFunctions') } : {}),
    ...(facts.has('data') ? { data: facts.get('data') } : {}),
    ...(facts.has('processNames') ? { processNames: facts.get('processNames') } : {})
  }
  const unreadable = facts.get('unreadable')
  const isWhole =
    facts.get('nodes') === nodes.length &&
    facts.get('edges') === edges.length &&
    Array.isArray(unreadable) &&
    unreadable.every((path) => typeof path === 'string')
  return isWhole && isGraph(graph) ? { graph, unreadable, files } : null
}

/** The text behind a reference. A missing row means that the file is damaged. */
function known(texts: ReadonlyMap<Column | undefined, string>, ref: Column | undefined): string {
  const text = typeof ref === 'number' ? texts.get(ref) : ref === undefined || ref === null ? undefined : textOut(ref).slice(1)
  if (text === undefined) {
    throw new Error('The saved map is damaged.')
  }
  return text
}

/**
 * SQLite keeps text as UTF-8, which has no half characters, and reads it only up to a NUL. So a text with a NUL, or one
 * that was cut inside an emoji, is kept as JSON.
 */
function textIn<T extends string | number | null>(text: T): T | Uint8Array {
  return typeof text === 'string' && /[\0\p{Surrogate}]/u.test(text) ? new Uint8Array(Buffer.from(JSON.stringify(text))) : text
}

function textOut(value: Column | undefined): string {
  if (typeof value === 'string') {
    return value
  }
  if (value instanceof Uint8Array) {
    return JSON.parse(Buffer.from(value).toString('utf8')) as string
  }
  throw new Error('The saved map is damaged.')
}

/** Removes the maps that were not used for long, all but the newest ones, and what a save that was cut off left. */
function removeOld(folder: string): void {
  quietly(() => {
    const entries = readdirSync(folder).flatMap((name) => {
      const path = join(folder, name)
      try {
        return [{ path, name, usedAt: statSync(path).mtimeMs }]
      } catch {
        return []
      }
    })
    const now = Date.now()
    const maps = entries.filter(({ name }) => name.endsWith('.db')).sort((a, b) => b.usedAt - a.usedAt)
    const old = [
      ...maps.filter(({ usedAt }, index) => index >= MAX_MAPS || now - usedAt > MAX_AGE_MS),
      ...entries.filter(({ name, usedAt }) => name.endsWith('.tmp') && now - usedAt > MAX_TEMP_AGE_MS)
    ]
    old.forEach(({ path }) => quietly(() => rmSync(path, { force: true })))
  })
}
