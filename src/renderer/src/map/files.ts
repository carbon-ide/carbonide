import type { NodeBrief } from '../../../shared/briefs'
import type { BriefSnapshot } from '../../../shared/ipc'
import { isFileLevel, isSymbol, type Graph, type GraphNode, type NodeKind } from '../../../shared/graph'
import { baseName, headOf, type CodePart } from './heads'

export type FileGroup = 'pages' | 'api' | 'before' | 'shared' | 'new'

export const GROUP_LABELS: Record<FileGroup, string> = {
  pages: 'pages',
  api: 'api',
  before: 'before every request',
  shared: 'shared',
  new: 'new in this change'
}

export type MapFile = {
  path: string
  group: FileGroup
  head: CodePart[]
  /** The nodes that stand for the file, the one that gives it its head first. */
  nodeIds: string[]
  /** The comment at the top of the file. */
  doc: string | null
}

/** The files of a project with the links between them, by path. */
export type ProjectFiles = {
  files: ReadonlyMap<string, MapFile>
  uses: ReadonlyMap<string, string[]>
  usedBy: ReadonlyMap<string, string[]>
  wrappedBy: ReadonlyMap<string, string[]>
  wraps: ReadonlyMap<string, string[]>
}

const GROUP_OF_KIND: Partial<Record<NodeKind, FileGroup>> = {
  route: 'pages',
  layout: 'pages',
  slot: 'pages',
  convention: 'pages',
  endpoint: 'api',
  middleware: 'before'
}

/** A layout wraps the pages, so it comes first, and what opens over a page comes last. */
const KIND_ORDER: NodeKind[] = ['layout', 'route', 'convention', 'slot']

function kindRank({ kind }: GraphNode): number {
  const at = KIND_ORDER.indexOf(kind)
  return at < 0 ? KIND_ORDER.length : at
}

/** A file can have a node for its place in the app and one for its code. The first says more. */
function nodeRank({ kind }: GraphNode): number {
  return GROUP_OF_KIND[kind] ? 0 : kind === 'module' ? 2 : 1
}

function add(links: Map<string, string[]>, from: string, to: string): void {
  const known = links.get(from)
  if (!known) {
    links.set(from, [to])
  } else if (!known.includes(to)) {
    known.push(to)
  }
}

const filesOfGraph = new WeakMap<Graph, ProjectFiles>()

/** Worked out once for each map, because several parts of the window need it. A new map is a new object. */
export function projectFiles(graph: Graph): ProjectFiles {
  const known = filesOfGraph.get(graph) ?? readFiles(graph)
  filesOfGraph.set(graph, known)
  return known
}

function readFiles(graph: Graph): ProjectFiles {
  const nodes = new Map<string, GraphNode[]>()
  const symbols = new Map<string, GraphNode[]>()
  const fileOf = new Map<string, string>()
  for (const node of graph.nodes) {
    if (node.file === null) {
      continue
    }
    if (isFileLevel(node.kind)) {
      nodes.set(node.file, [...(nodes.get(node.file) ?? []), node])
      fileOf.set(node.id, node.file)
    } else if (isSymbol(node.kind) && node.symbol !== null && node.parent === `file:${node.file}`) {
      // Without a symbol name it is a wrapped function, which this map does not show.
      symbols.set(node.file, [...(symbols.get(node.file) ?? []), node])
    }
  }
  const entries = [...nodes].map(([path, all]) => {
    const [main, ...rest] = [...all].sort((a, b) => nodeRank(a) - nodeRank(b)) as [GraphNode, ...GraphNode[]]
    const file: MapFile = {
      path,
      group: GROUP_OF_KIND[main.kind] ?? 'shared',
      head: headOf(main, symbols.get(path) ?? []),
      nodeIds: [main.id, ...rest.map(({ id }) => id)],
      doc: [main, ...rest].find(({ doc }) => doc)?.doc ?? null
    }
    return { file, rank: kindRank(main) }
  })
  entries.sort((a, b) => a.rank - b.rank || (a.file.path < b.file.path ? -1 : 1))

  const links = { uses: new Map(), usedBy: new Map(), wrappedBy: new Map(), wraps: new Map() } as Record<
    'uses' | 'usedBy' | 'wrappedBy' | 'wraps',
    Map<string, string[]>
  >
  for (const { kind, from, to } of graph.edges) {
    const [source, target] = [fileOf.get(from), fileOf.get(to)]
    if (source === undefined || target === undefined || source === target) {
      continue
    }
    if (kind === 'imports' || kind === 'styles') {
      add(links.uses, source, target)
      add(links.usedBy, target, source)
    } else if (kind === 'wraps') {
      add(links.wraps, source, target)
      add(links.wrappedBy, target, source)
    }
  }
  return { files: new Map(entries.map(({ file }) => [file.path, file])), ...links }
}

/** Adds the changed files that the project does not have yet, so each one has a card. */
export function withChanged(project: ProjectFiles, changed: Iterable<string>): ProjectFiles {
  const missing = [...changed].filter((path) => !project.files.has(path)).sort()
  if (missing.length === 0) {
    return project
  }
  const added = missing.map((path): [string, MapFile] => [
    path,
    { path, group: 'new', head: [{ text: baseName(path), tone: 'plain' }], nodeIds: [`file:${path}`], doc: null }
  ])
  return { ...project, files: new Map([...project.files, ...added]) }
}

/** The files of the current change, the ones that use them, and the ones that they use. */
export function touchedFiles(project: ProjectFiles, changed: Iterable<string>): Set<string> {
  const touched = new Set<string>()
  for (const path of changed) {
    for (const near of [path, ...(project.uses.get(path) ?? []), ...(project.usedBy.get(path) ?? [])]) {
      touched.add(near)
    }
  }
  return touched
}

export type FileBrief = {
  /** Null when nothing says what the file does. */
  text: string | null
  mark: 'stale' | 'missing' | null
}

/** The brief of the file itself, with the node that has it. One with a line comes first. */
export function ownBrief(file: MapFile, briefs: BriefSnapshot | null): { id: string; brief: NodeBrief } | undefined {
  const own = file.nodeIds.flatMap((id) => {
    const brief = briefs?.briefs[id]
    return brief ? [{ id, brief }] : []
  })
  return own.find(({ brief }) => brief.line) ?? own[0]
}

/** What a file does, in one sentence. */
export function briefOf(file: MapFile, briefs: BriefSnapshot | null): FileBrief {
  const own = ownBrief(file, briefs)
  const text = own?.brief.line || file.doc
  // Only a brief with a line can be out of date.
  const isStale = own?.brief.status === 'stale' && briefs?.marks.includes(own.id)
  return { text: text || null, mark: isStale ? 'stale' : text ? null : 'missing' }
}

/** The brief as the map and an open file show it. Until the briefs are read, a file without one says nothing. */
export function briefText({ text }: FileBrief, isRead: boolean): string {
  return text ?? (isRead ? 'No brief yet' : '')
}

export function countText(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

/** Who uses the file, as a sentence without its end. */
export function usedByText(count: number): string {
  return count === 0 ? 'No file uses this' : count === 1 ? '1 file uses this' : `${count} files use this`
}
