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
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
import type { FilePrints } from './compilers/types'

export type SavedMap = {
  graph: Graph
  unreadable: string[]
  /** What the map was made from. */
  files: FilePrints
}

/** Keeps the last map of each project. A map can always be made again, so nothing here throws. */
export type MapStore = {
  /** Null when there is none, when another version of Carbonide made it, or when it is damaged. */
  read: (root: string) => SavedMap | null
  /** Saves in the background, in short turns. It takes the place of a save of the same project that still runs. */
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
const TABLES_VERSION = 2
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
 * the file of its `source`. A number keeps its meaning when the rows of one file are replaced, as long as a node that
 * stays keeps its number.
 */
const TABLES = `
CREATE TABLE facts (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL, print TEXT);
CREATE TABLE groups (id INTEGER PRIMARY KEY, key TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, parent TEXT);
CREATE TABLE nodes (
  id INTEGER PRIMARY KEY, file INTEGER, key_start TEXT NOT NULL, key_end TEXT, kind INTEGER NOT NULL, role TEXT NOT NULL,
  label TEXT NOT NULL, snippet TEXT NOT NULL, badges TEXT, parent INTEGER, in_group INTEGER, flags INTEGER NOT NULL,
  doc TEXT, symbol TEXT, line INTEGER, end_line INTEGER, uses TEXT
);
CREATE TABLE edges (
  id INTEGER PRIMARY KEY, file INTEGER, kind INTEGER NOT NULL, source INTEGER NOT NULL, target INTEGER NOT NULL,
  label TEXT NOT NULL, link TEXT
);`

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

  async function write(root: string, map: SavedMap, job: { isStopped: boolean }): Promise<void> {
    const temp = join(folder, `${randomUUID()}.tmp`)
    let db: DatabaseSync | null = null
    try {
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      if (job.isStopped) {
        return
      }
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      chmodSync(folder, 0o700)
      // SQLite would make the file readable for others.
      closeSync(openSync(temp, 'wx', 0o600))
      db = new DatabaseSync(temp)
      const steps = writeSteps(db, map, version)
      for (let isDone = false; !isDone; ) {
        const turnEnd = performance.now() + SAVE_TURN_MS
        while (!isDone && performance.now() < turnEnd) {
          isDone = steps.next().done === true
        }
        await new Promise((resolve) => setImmediate(resolve))
        if (job.isStopped) {
          return
        }
      }
      db.close()
      db = null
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
      quietly(() => db?.close())
      quietly(() => rmSync(temp, { force: true }))
      if (running.get(root) === job) {
        running.delete(root)
      }
    }
  }

  return {
    read(root) {
      const path = pathOf(root)
      let db: DatabaseSync | null = null
      try {
        if (!existsSync(path)) {
          return null
        }
        db = new DatabaseSync(path, { readOnly: true })
        const map = readMap(db, version)
        if (map) {
          // The age of a map counts from its last use.
          quietly(() => utimesSync(path, new Date(), new Date()))
        }
        return map
      } catch {
        return null
      } finally {
        quietly(() => db?.close())
      }
    },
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

/** Writes the whole map, and pauses after each row. */
function* writeSteps(db: DatabaseSync, { graph, unreadable, files }: SavedMap, version: string): Generator<void, void> {
  // The file gets its name only when it is complete, so it needs no journal.
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;')
  db.exec(`PRAGMA user_version = ${TABLES_VERSION}; BEGIN; ${TABLES}`)
  const addFact = db.prepare('INSERT INTO facts VALUES (?, ?)')
  const facts = {
    version,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    unreadable,
    linkGaps: graph.linkGaps,
    pageFlow: graph.pageFlow,
    data: graph.data,
    processNames: graph.processNames
  }
  for (const [name, value] of Object.entries(facts)) {
    if (value !== undefined) {
      addFact.run(name, JSON.stringify(value))
      yield
    }
  }

  const addFile = db.prepare('INSERT INTO files VALUES (?, ?, ?)')
  const fileIds = new Map<string, number>()
  const fileId = (path: string): number => {
    let id = fileIds.get(path)
    if (id === undefined) {
      id = fileIds.size + 1
      fileIds.set(path, id)
      addFile.run(id, textIn(path), files.get(path) ?? null)
    }
    return id
  }
  for (const path of files.keys()) {
    fileId(path)
    yield
  }

  const addGroup = db.prepare('INSERT INTO groups VALUES (?, ?, ?, ?, ?)')
  const groupIds = new Map(graph.groups.map(({ id }, index) => [id, index + 1]))
  for (const [index, { id, kind, label, parent }] of graph.groups.entries()) {
    addGroup.run(index + 1, textIn(id), kind, textIn(label), textIn(parent))
    yield
  }

  const nodeIds = new Map(graph.nodes.map(({ id }, index) => [id, index + 1]))
  const nodeRef = (id: string): Ref => nodeIds.get(id) ?? `=${id}`
  const addNode = db.prepare(`INSERT INTO nodes VALUES (${Array(17).fill('?').join(', ')})`)
  for (const [index, node] of graph.nodes.entries()) {
    const { id, file, code } = node
    const at = file ? id.indexOf(file) : -1
    const [start, end] = file && at >= 0 ? [id.slice(0, at), id.slice(at + file.length)] : [id, null]
    addNode.run(
      index + 1,
      file === null ? null : fileId(file),
      textIn(start),
      textIn(end),
      NODE_KINDS.indexOf(node.kind),
      textIn(node.role),
      textIn(node.label),
      textIn(node.snippet),
      node.badges.length > 0 ? JSON.stringify(node.badges) : null,
      node.parent === null ? null : textIn(nodeRef(node.parent)),
      node.group === null ? null : textIn(groupIds.get(node.group) ?? `=${node.group}`),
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
    )
    yield
  }

  const addEdge = db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const [index, { kind, from, to, label, link }] of graph.edges.entries()) {
    const source = nodeIds.get(from)
    const file = source === undefined ? null : (graph.nodes[source - 1]?.file ?? null)
    addEdge.run(
      index + 1,
      file === null ? null : fileId(file),
      EDGE_KINDS.indexOf(kind),
      textIn(nodeRef(from)),
      textIn(nodeRef(to)),
      textIn(label),
      link ? JSON.stringify(packLink(link, fileId(link.file))) : null
    )
    yield
  }
  for (const index of INDEXES) {
    db.exec(index)
    yield
  }
  db.exec('COMMIT')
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
  const rows = (query: string): Row[] => db.prepare(query).all() as Row[]
  if (rows('PRAGMA user_version')[0]?.user_version !== TABLES_VERSION) {
    return null
  }
  const facts = new Map(rows('SELECT name, value FROM facts').map(({ name, value }) => [name, JSON.parse(String(value)) as unknown]))
  if (facts.get('version') !== version) {
    return null
  }
  const paths = new Map<Column, string>()
  const files: FilePrints = new Map()
  for (const { id, path, print } of rows('SELECT * FROM files ORDER BY id')) {
    const text = textOut(path)
    paths.set(id ?? null, text)
    if (typeof print === 'string') {
      files.set(text, print)
    }
  }
  const groupRows = rows('SELECT * FROM groups ORDER BY id')
  const groupKeys = new Map(groupRows.map(({ id, key }) => [id, textOut(key)]))
  const nodeRows = rows('SELECT * FROM nodes ORDER BY id')
  const nodeKeys = new Map(
    nodeRows.map(({ id, file, key_start, key_end }) => [
      id,
      key_end === null ? textOut(key_start) : `${textOut(key_start)}${known(paths, file)}${textOut(key_end)}`
    ])
  )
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
  const edges = rows('SELECT * FROM edges ORDER BY id').map((row): GraphEdge => {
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
  return typeof text === 'string' && /[\0\p{Surrogate}]/u.test(text) ? Buffer.from(JSON.stringify(text)) : text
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
