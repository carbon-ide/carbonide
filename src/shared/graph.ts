export const NODE_KINDS = [
  'route',
  'layout',
  'endpoint',
  'middleware',
  'slot',
  'convention',
  'module',
  'content',
  'function',
  'class',
  'method',
  'style',
  'config',
  'asset'
] as const

export type NodeKind = (typeof NODE_KINDS)[number]

/** `shows` is a component in JSX. `passes` hands a function over without calling it, as in `action={save}`. */
export const USE_KINDS = ['calls', 'shows', 'passes'] as const

export type UseKind = (typeof USE_KINDS)[number]

export const EDGE_KINDS = ['wraps', 'imports', 'styles', 'contains', ...USE_KINDS] as const

export type EdgeKind = (typeof EDGE_KINDS)[number]

export const GROUP_KINDS = ['cap', 'feat'] as const

export type GroupKind = (typeof GROUP_KINDS)[number]

/** Feature key used when a file-level node has no URL or folder segment. */
export const ROOT_FEATURE = '(root)'

/**
 * Node ids come from paths, URLs, and names. They do not include the project root.
 *
 * - Files: `file:<path>`, `content:<path>`, `style:<path>`, `asset:<path>`, `config:<path>`
 * - App and Pages Router: `route:<url>`, `endpoint:<url>`, `layout:<path>`, `slot:<path>`,
 *   `conv:<path>`, `middleware:<path>`
 * - Symbols: `class:<path>:<name>:<index>`, `fn:<path>:<class>:<name>:<index>`
 *
 * Repeated names in one file are numbered by position, starting at 0. Methods use the
 * class name; free functions use an empty class segment. Functions inside others and functions
 * that a call such as `memo` wraps are numbered after all others, so they never change an id
 * that a brief is kept under. They have no brief, so their `symbol` is null.
 *
 * When two files claim the same URL, the first path in sorted inventory order is kept.
 */
export type GraphNode = {
  id: string
  kind: NodeKind
  role: string
  label: string
  file: string | null
  snippet: string
  badges: string[]
  parent: string | null
  showOnApp: boolean
  group: string | null
  doc: string | null
  symbol: string | null
  /** Only functions, methods and classes have it. */
  code?: NodeCode
}

export type NodeCode = {
  line: number
  endLine: number
  /** Whether other files can import it. A method goes with its class. */
  exported: boolean
  serverAction: boolean
  /** In the order of the code. The functions inside this one have their own. */
  uses: NodeUse[]
}

export type NodeUse = {
  kind: UseKind
  /** What the code names, such as `restart`, `client.restart` or `Card.Title`. */
  text: string
  line: number
  /** The id of the function or class. Null when the code does not show which one it is, or when it is not in the project. */
  to: string | null
}

export type GraphEdge = {
  kind: EdgeKind
  from: string
  to: string
  label: string
}

/**
 * Group ids are `cap:<key>` and `feat:<cap key>:<key>`. A feature's parent is
 * the matching capability id. */
export type GraphGroup = {
  id: string
  kind: GroupKind
  label: string
  parent: string | null
}

export type Graph = {
  nodes: GraphNode[]
  edges: GraphEdge[]
  groups: GraphGroup[]
}

export type GraphSnapshot = {
  root: string
  generation: number
  hostId: string
  graph: Graph
  unreadable: string[]
}

export type LayoutPositions = Record<string, [number, number]>

export type LayoutFile = {
  version: number
  canvases: Record<string, LayoutPositions>
}

export const LAYOUT_VERSION = 4

export const EMPTY_GRAPH: Graph = { nodes: [], edges: [], groups: [] }

export function isNodeKind(value: unknown): value is NodeKind {
  return typeof value === 'string' && (NODE_KINDS as readonly string[]).includes(value)
}

export function isEdgeKind(value: unknown): value is EdgeKind {
  return typeof value === 'string' && (EDGE_KINDS as readonly string[]).includes(value)
}

export function isGroupKind(value: unknown): value is GroupKind {
  return typeof value === 'string' && (GROUP_KINDS as readonly string[]).includes(value)
}

export function isGraphNode(value: unknown): value is GraphNode {
  if (!value || typeof value !== 'object') {
    return false
  }
  const node = value as GraphNode
  return (
    typeof node.id === 'string' &&
    node.id.length > 0 &&
    isNodeKind(node.kind) &&
    typeof node.role === 'string' &&
    typeof node.label === 'string' &&
    (node.file === null || typeof node.file === 'string') &&
    typeof node.snippet === 'string' &&
    Array.isArray(node.badges) &&
    node.badges.every((badge) => typeof badge === 'string') &&
    (node.parent === null || typeof node.parent === 'string') &&
    typeof node.showOnApp === 'boolean' &&
    (node.group === null || (typeof node.group === 'string' && node.group.length > 0)) &&
    (node.doc === null || typeof node.doc === 'string') &&
    (node.symbol === null || (typeof node.symbol === 'string' && node.symbol.length > 0)) &&
    (node.code === undefined || (isSymbol(node.kind) && isNodeCode(node.code)))
  )
}

function isNodeCode(value: unknown): value is NodeCode {
  if (!value || typeof value !== 'object') {
    return false
  }
  const code = value as NodeCode
  return (
    isLine(code.line) &&
    isLine(code.endLine) &&
    code.endLine >= code.line &&
    typeof code.exported === 'boolean' &&
    typeof code.serverAction === 'boolean' &&
    Array.isArray(code.uses) &&
    code.uses.every(isNodeUse)
  )
}

function isNodeUse(value: unknown): value is NodeUse {
  if (!value || typeof value !== 'object') {
    return false
  }
  const use = value as NodeUse
  return (
    (USE_KINDS as readonly string[]).includes(use.kind) &&
    typeof use.text === 'string' &&
    isLine(use.line) &&
    (use.to === null || (typeof use.to === 'string' && use.to.length > 0))
  )
}

function isLine(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

export function isGraphEdge(value: unknown): value is GraphEdge {
  if (!value || typeof value !== 'object') {
    return false
  }
  const edge = value as GraphEdge
  return (
    isEdgeKind(edge.kind) &&
    typeof edge.from === 'string' &&
    typeof edge.to === 'string' &&
    typeof edge.label === 'string'
  )
}

export function isGraphGroup(value: unknown): value is GraphGroup {
  if (!value || typeof value !== 'object') {
    return false
  }
  const group = value as GraphGroup
  return (
    typeof group.id === 'string' &&
    group.id.length > 0 &&
    isGroupKind(group.kind) &&
    typeof group.label === 'string' &&
    (group.parent === null || (typeof group.parent === 'string' && group.parent.length > 0))
  )
}

export function isGraph(value: unknown): value is Graph {
  if (!value || typeof value !== 'object') {
    return false
  }
  const graph = value as Graph
  if (
    !Array.isArray(graph.nodes) ||
    !graph.nodes.every(isGraphNode) ||
    !Array.isArray(graph.edges) ||
    !graph.edges.every(isGraphEdge) ||
    !Array.isArray(graph.groups) ||
    !graph.groups.every(isGraphGroup)
  ) {
    return false
  }

  const groups = new Map<string, GraphGroup>()
  for (const group of graph.groups) {
    if (groups.has(group.id)) {
      return false
    }
    groups.set(group.id, group)
  }

  for (const group of graph.groups) {
    if (group.kind === 'cap') {
      if (group.parent !== null || capabilityKeyFromId(group.id) === undefined) {
        return false
      }
      continue
    }
    if (group.parent === null) {
      return false
    }
    const parent = groups.get(group.parent)
    const parentKey = parent ? capabilityKeyFromId(parent.id) : undefined
    if (!parent || parent.kind !== 'cap' || parentKey === undefined) {
      return false
    }
    const prefix = `feat:${parentKey}:`
    if (!group.id.startsWith(prefix) || group.id.length <= prefix.length) {
      return false
    }
  }

  for (const node of graph.nodes) {
    if (node.group === null) {
      continue
    }
    if (!isFileLevel(node.kind)) {
      return false
    }
    const group = groups.get(node.group)
    if (!group || group.kind !== 'feat') {
      return false
    }
  }

  return true
}

export function isGraphSnapshot(value: unknown): value is GraphSnapshot {
  if (!value || typeof value !== 'object') {
    return false
  }
  const snapshot = value as GraphSnapshot
  return (
    typeof snapshot.root === 'string' &&
    snapshot.root.length > 0 &&
    typeof snapshot.generation === 'number' &&
    Number.isInteger(snapshot.generation) &&
    snapshot.generation >= 0 &&
    typeof snapshot.hostId === 'string' &&
    snapshot.hostId.length > 0 &&
    isGraph(snapshot.graph) &&
    Array.isArray(snapshot.unreadable) &&
    snapshot.unreadable.every((path) => typeof path === 'string')
  )
}

export function isLayoutPositions(value: unknown): value is LayoutPositions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  return Object.values(value as LayoutPositions).every(
    (pos) =>
      Array.isArray(pos) &&
      pos.length === 2 &&
      typeof pos[0] === 'number' &&
      Number.isInteger(pos[0]) &&
      typeof pos[1] === 'number' &&
      Number.isInteger(pos[1])
  )
}

export type LayoutLoad = LayoutFile & {
  notices: string[]
  writable: boolean
}

export function nodeById(graph: Graph, id: string): GraphNode | undefined {
  return graph.nodes.find((node) => node.id === id)
}

export function groupById(graph: Graph, id: string): GraphGroup | undefined {
  return graph.groups.find((group) => group.id === id)
}

/** The files in each group. A capability holds the files of its features. */
export function groupMembers(graph: Graph): Map<string, string[]> {
  const members = new Map<string, string[]>()
  const parents = new Map(graph.groups.map((group) => [group.id, group.parent]))
  for (const group of graph.groups) {
    members.set(group.id, [])
  }
  for (const node of graph.nodes) {
    if (!node.group || !node.file) {
      continue
    }
    members.get(node.group)?.push(node.file)
    const parent = parents.get(node.group)
    if (parent) {
      members.get(parent)?.push(node.file)
    }
  }
  return members
}

function capabilityKeyFromId(id: string): string | undefined {
  if (!id.startsWith('cap:') || id.length <= 4) {
    return undefined
  }
  return id.slice(4)
}

export function isFileLevel(kind: NodeKind): boolean {
  return (
    kind === 'route' ||
    kind === 'layout' ||
    kind === 'endpoint' ||
    kind === 'middleware' ||
    kind === 'slot' ||
    kind === 'convention' ||
    kind === 'module' ||
    kind === 'content' ||
    kind === 'style' ||
    kind === 'config' ||
    kind === 'asset'
  )
}

export function isSymbol(kind: NodeKind): boolean {
  return kind === 'function' || kind === 'method' || kind === 'class'
}
