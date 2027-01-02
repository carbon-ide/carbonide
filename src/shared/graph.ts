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

/**
 * `shows` is a component in JSX. `passes` hands a function over without calling it, as in `action={save}`. `requests` asks
 * code that runs somewhere else and waits for its answer, and `starts` leaves it a job, such as a message in a queue.
 */
export const USE_KINDS = ['calls', 'shows', 'passes', 'requests', 'starts'] as const

export type UseKind = (typeof USE_KINDS)[number]

/** `opens` goes from a page, or another file of the app such as a layout, to the page that a link in it leads to. */
export const EDGE_KINDS = ['wraps', 'imports', 'styles', 'contains', ...USE_KINDS, 'opens'] as const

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
  /** For `opens`, what you click. Empty when the code does not say it. */
  label: string
  /** Only `opens` has it. */
  link?: LinkCode
}

/** `link` is `Link` of Next.js, `a` a plain one, `push` and `replace` are the router, and `redirect` is both redirects. */
export const LINK_KINDS = ['link', 'a', 'push', 'replace', 'redirect'] as const

export type LinkKind = (typeof LINK_KINDS)[number]

/**
 * Where a label comes from. `code` is a text or an accessible name, `row` is "a row" for a repeated table row or list
 * item, `saving` is "after saving" for a redirect in the submit action of a form, and `none` is no label.
 */
export const LABEL_SOURCES = ['code', 'row', 'saving', 'none'] as const

export type LabelSource = (typeof LABEL_SOURCES)[number]

export const SIGN_IN_STATES = ['signed-in', 'signed-out'] as const

export type SignInState = (typeof SIGN_IN_STATES)[number]

export type LinkCode = {
  kind: LinkKind
  /** Whether you are sent there without a click. */
  automatic: boolean
  /** Who is sent there. Missing when the code has no condition, or one that is not clearly about signing in. */
  condition?: SignInState
  labelFrom: LabelSource
  /** Where the address stands: in a list, where a component is given it, else at the link itself. */
  file: string
  line: number
}

/** A link that leads to no page that is known. `from` is the id of the page or the other file of the app that has it. */
export type OpenLink = LinkCode & { from: string; label: string }

export type LinkGaps = {
  /** The code does not show where these lead. */
  unreadable: OpenLink[]
  /** The code shows the address, but no page has it. A `*` stands for a part that is only known when the app runs. */
  noPage: Array<OpenLink & { address: string }>
  /** The pages that no link was found to. That does not mean that nothing leads there. */
  withoutLink: string[]
}

/** Pages that a layout above them, or `middleware` or `proxy`, sends visitors away from. */
export type SignInArea = {
  /** The route group or folder that the pages share, such as `(depot)`. Null when they share none. */
  name: string | null
  /** Whether the check clearly is about signing in. Otherwise it only may send you to the other page. */
  signInNeeded: boolean
  /** The page where visitors are sent. */
  to: string
  pages: string[]
  checks: Array<{ file: string; line: number }>
}

export const MENU_NAMES = ['sidebar', 'menu in the layout'] as const

export type MenuName = (typeof MENU_NAMES)[number]

/** The links of one layout. It is a sidebar only when the code calls it that. */
export type LayoutMenu = { layout: string; name: MenuName; pages: string[] }

/**
 * How far a page is from the start. A link of a layout counts as one click, and an automatic redirect as none. `path` goes
 * from the start to the page, with both of them in it.
 */
export type PageDistance = { page: string; clicks: number; path: string[] }

export type PageFlow = {
  areas: SignInArea[]
  menus: LayoutMenu[]
  /** Pages that no path leads to are not in it. */
  distances: PageDistance[]
}

/** What a part is for its page: it reads, it is shown, it does something, or a file of Next.js is shown instead. */
export const PART_GROUPS = ['reads', 'shows', 'does', 'shown instead'] as const

export type PartGroup = (typeof PART_GROUPS)[number]

/**
 * Why a function is in no group. The rules are in `partRules.ts`.
 *
 * - `result not used`: it is called while the page is made, but nothing uses what it gives back
 * - `runs by itself`: it runs after the page is shown, without an event, as in `useEffect`
 * - `only reads after an event`: it runs from an event, but changes nothing
 * - `may change something`: it runs from an event, and the code does not show whether it only reads
 * - `handed over`: a package or a component gets it, and the code does not show when it runs
 */
export const UNCLEAR_REASONS = [
  'result not used',
  'runs by itself',
  'only reads after an event',
  'may change something',
  'handed over'
] as const

export type UnclearReason = (typeof UNCLEAR_REASONS)[number]

/** A function or component of the project that a page uses. */
export type PagePart = {
  /** The same on every page. It is the id of the node when the part has one. */
  id: string
  /** The node in the graph. Null for a function without a name, and for one in an object such as `bikeApi.getAll`. */
  node: string | null
  /** `getBike`, `POST /api/notes` for a route handler, `loading.tsx` for a file, or `onClick` for a function without a name. */
  name: string
  file: string
  line: number
  /** The other pages that have it as a part too. */
  alsoOn: string[]
} & ({ group: PartGroup } | { group: 'unclear'; reason: UnclearReason })

/**
 * `gives` goes from what reads to the component that gets the result or calls it, `runs` from a component to what it
 * runs, and `opens` from a part to the page that a link in it leads to.
 */
export const PART_CONNECTION_KINDS = ['gives', 'runs', 'opens'] as const

export type PartConnection = {
  kind: (typeof PART_CONNECTION_KINDS)[number]
  /** The id of a part. */
  from: string
  /** The id of a part, or of a page for `opens`. */
  to: string
  /** What you click for `runs` and `opens`. Empty when the code does not say it. */
  label: string
  labelFrom: LabelSource
  file: string
  line: number
}

export type PageParts =
  | {
      page: string
      isRead: true
      parts: PagePart[]
      connections: PartConnection[]
      /** What the page uses that is no part, such as buttons and functions that only format a text. */
      smaller: { components: number; functions: number }
    }
  /** Only pages of the `app` folder that are written as code are read. */
  | { page: string; isRead: false; reason: 'pages folder' | 'no code' }

/** The parts of one page of the graph with the same `generation` and `hostId`. */
export type PagePartsAnswer = { root: string; generation: number; hostId: string; parts: PageParts }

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
  /** What the links between the pages leave open. Data that was saved before links were read does not have it. */
  linkGaps?: LinkGaps
  /** Missing in older data too. */
  pageFlow?: PageFlow
  /**
   * The component of each page whose file only passes one on, as in `export { default } from './ShopPage'`. Both are ids.
   * Missing when every page has its own.
   */
  pageFunctions?: Record<string, string>
  /** Missing when the project has no models that can be read. */
  data?: ProjectData
  /** What someone called the processes and steps of pages. Nothing in Carbonide writes it yet. */
  processNames?: ProcessNames
}

export type ModelField = {
  name: string
  /** As the code calls it, such as `string` or `datetime[]`. */
  type: string
  required: boolean
  /** The model that it leads to. Null for a plain value. */
  to: string | null
}

/** One kind of thing that the project saves, such as a table. Its name is its id. */
export type DataModel = { name: string; file: string; line: number; doc: string | null; fields: ModelField[] }

export const MODEL_USE_KINDS = ['reads', 'changes'] as const

export type ModelUseKind = (typeof MODEL_USE_KINDS)[number]

/**
 * `from` is the id of a function. `actions` is only there when the handler of a cloud function does it for these actions
 * and no others.
 */
export type ModelUse = { from: string; model: string; kind: ModelUseKind; line: number; actions?: string[] }

/** The handler of a cloud function calls another function for these actions and no others. Both are ids of functions. */
export type ActionCall = { from: string; to: string; actions: string[] }

/** A use that the code does not clearly show is not in it. Without `calls`, every call can be for any action. */
export type ProjectData = { models: DataModel[]; uses: ModelUse[]; calls?: ActionCall[] }

export type WrittenName = { name: string; text: string }

/**
 * By the id of a function. A process has the name of the first of its steps that is in here. The names never decide what
 * belongs to a process.
 */
export type ProcessNames = { processes: Record<string, WrittenName>; steps: Record<string, WrittenName> }

export type GraphSnapshot = {
  root: string
  generation: number
  hostId: string
  graph: Graph
  unreadable: string[]
  /** A saved map of files that have changed since. It is only there to look at until the new one replaces it. */
  outdated?: true
}

/** Tells one map from another without the map itself, which can be large. */
export type GraphVersion = Pick<GraphSnapshot, 'root' | 'generation' | 'hostId'>

export function isGraphVersion(value: unknown): value is GraphVersion {
  if (!value || typeof value !== 'object') {
    return false
  }
  const version = value as GraphVersion
  return (
    typeof version.root === 'string' &&
    version.root.length > 0 &&
    typeof version.generation === 'number' &&
    Number.isInteger(version.generation) &&
    version.generation >= 0 &&
    typeof version.hostId === 'string' &&
    version.hostId.length > 0
  )
}

export function isSameGraph(left: GraphVersion | null, right: GraphVersion | null): boolean {
  return left?.root === right?.root && left?.generation === right?.generation && left?.hostId === right?.hostId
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
    typeof edge.label === 'string' &&
    (edge.kind === 'opens' ? isLinkCode(edge.link) : edge.link === undefined)
  )
}

function isLinkCode(value: unknown): value is LinkCode {
  if (!value || typeof value !== 'object') {
    return false
  }
  const link = value as LinkCode
  return (
    (LINK_KINDS as readonly string[]).includes(link.kind) &&
    typeof link.automatic === 'boolean' &&
    (link.condition === undefined || (SIGN_IN_STATES as readonly string[]).includes(link.condition)) &&
    (LABEL_SOURCES as readonly string[]).includes(link.labelFrom) &&
    typeof link.file === 'string' &&
    link.file.length > 0 &&
    isLine(link.line)
  )
}

function isOpenLink(value: unknown): value is OpenLink {
  const link = value as OpenLink
  return isLinkCode(value) && typeof link.from === 'string' && typeof link.label === 'string'
}

function isLinkGaps(value: unknown): value is LinkGaps {
  if (!value || typeof value !== 'object') {
    return false
  }
  const gaps = value as LinkGaps
  return (
    Array.isArray(gaps.unreadable) &&
    gaps.unreadable.every(isOpenLink) &&
    Array.isArray(gaps.noPage) &&
    gaps.noPage.every((link) => isOpenLink(link) && typeof link.address === 'string') &&
    isTexts(gaps.withoutLink)
  )
}

function isTexts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isTextByName(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && isTexts(Object.values(value))
}

function isListOf<T>(value: unknown, test: (item: T) => boolean): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === 'object' && item !== null && test(item as T))
}

function isPageFlow(value: unknown): value is PageFlow {
  if (!value || typeof value !== 'object') {
    return false
  }
  const flow = value as PageFlow
  return (
    isListOf<SignInArea>(
      flow.areas,
      (area) =>
        (area.name === null || typeof area.name === 'string') &&
        typeof area.signInNeeded === 'boolean' &&
        typeof area.to === 'string' &&
        isTexts(area.pages) &&
        isListOf<SignInArea['checks'][number]>(
          area.checks,
          ({ file, line }) => typeof file === 'string' && isLine(line)
        )
    ) &&
    isListOf<LayoutMenu>(
      flow.menus,
      ({ layout, name, pages }) =>
        typeof layout === 'string' && (MENU_NAMES as readonly string[]).includes(name) && isTexts(pages)
    ) &&
    isListOf<PageDistance>(
      flow.distances,
      ({ page, clicks, path }) =>
        typeof page === 'string' && Number.isInteger(clicks) && clicks >= 0 && isTexts(path) && path.at(-1) === page
    )
  )
}

function isProjectData(value: unknown): value is ProjectData {
  if (!value || typeof value !== 'object') {
    return false
  }
  const data = value as ProjectData
  return (
    isListOf<DataModel>(
      data.models,
      ({ name, file, line, doc, fields }) =>
        typeof name === 'string' &&
        typeof file === 'string' &&
        isLine(line) &&
        (doc === null || typeof doc === 'string') &&
        isListOf<ModelField>(
          fields,
          (field) =>
            typeof field.name === 'string' &&
            typeof field.type === 'string' &&
            typeof field.required === 'boolean' &&
            (field.to === null || typeof field.to === 'string')
        )
    ) &&
    isListOf<ModelUse>(
      data.uses,
      ({ from, model, kind, line, actions }) =>
        typeof from === 'string' &&
        typeof model === 'string' &&
        (MODEL_USE_KINDS as readonly string[]).includes(kind) &&
        isLine(line) &&
        (actions === undefined || isTexts(actions))
    ) &&
    (data.calls === undefined ||
      isListOf<ActionCall>(data.calls, ({ from, to, actions }) => typeof from === 'string' && typeof to === 'string' && isTexts(actions)))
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
    !graph.groups.every(isGraphGroup) ||
    (graph.linkGaps !== undefined && !isLinkGaps(graph.linkGaps)) ||
    (graph.pageFlow !== undefined && !isPageFlow(graph.pageFlow)) ||
    (graph.pageFunctions !== undefined && !isTextByName(graph.pageFunctions)) ||
    (graph.data !== undefined && !isProjectData(graph.data))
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
    isGraphVersion(snapshot) &&
    isGraph(snapshot.graph) &&
    Array.isArray(snapshot.unreadable) &&
    snapshot.unreadable.every((path) => typeof path === 'string') &&
    (snapshot.outdated === undefined || snapshot.outdated === true)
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
