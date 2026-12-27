import {
  EMPTY_GRAPH,
  groupById,
  isFileLevel,
  isSymbol,
  nodeById,
  type Graph,
  type GraphEdge,
  type GraphGroup,
  type GraphNode,
  type LayoutPositions
} from './graph'
import {
  defaultLayout,
  isGroupId,
  visibleEdges,
  visibleIds,
  type Focus
} from './defaultLayout'

export { ROOT_FEATURE } from './graph'
export { isGroupId, type Focus } from './defaultLayout'

export type Crumb = {
  index: number
  label: string
}

export type GroupInfo = {
  id: string
  kind: 'cap' | 'feat'
  label: string
  leafCount: number
  snippet: string
}

/** The files that `reveal` can show. */
export function filesOnMap(graph: Graph): ReadonlySet<string> {
  return new Set(graph.nodes.flatMap(({ kind, file, group }) => (isFileLevel(kind) && file && group ? [file] : [])))
}

export class Scene {
  graph: Graph
  stack: Focus[]
  positions: LayoutPositions
  canvases: Record<string, LayoutPositions>
  activeCanvas: string

  constructor(graph: Graph = EMPTY_GRAPH) {
    this.graph = graph
    this.stack = [{ type: 'app' }]
    this.positions = {}
    this.canvases = {}
    this.activeCanvas = 'app'
  }

  focus(): Focus {
    return this.stack[this.stack.length - 1] ?? { type: 'app' }
  }

  replaceGraph(graph: Graph): void {
    this.graph = graph
    while (this.stack.length > 1 && !this.focusExists(this.focus())) {
      this.stack.pop()
    }
    this.activateCanvas(this.canvasKey())
  }

  canvasKey(): string {
    const focus = this.focus()
    if (focus.type === 'app') {
      return 'app'
    }
    if (focus.type === 'cap') {
      return `cap:${focus.cap}`
    }
    if (focus.type === 'feature') {
      return `feat:${focus.cap}:${focus.key}`
    }
    return focus.id
  }

  activateCanvas(key: string): void {
    this.activeCanvas = key
    this.ensureLayout()
  }

  visibleIds(): string[] {
    return visibleIds(this.graph, this.focus())
  }

  visibleEdges(): GraphEdge[] {
    return visibleEdges(this.graph, this.focus())
  }

  drill(id: string): void {
    const group = groupById(this.graph, id)
    if (group?.kind === 'cap') {
      const cap = capabilityKey(group)
      if (cap) {
        this.stack.push({ type: 'cap', cap })
        this.activateCanvas(this.canvasKey())
      }
      return
    }
    if (group?.kind === 'feat') {
      const feature = featureFocus(this.graph, group)
      if (feature) {
        this.stack.push({ type: 'feature', cap: feature.cap, key: feature.key })
        this.activateCanvas(this.canvasKey())
      }
      return
    }
    const node = nodeById(this.graph, id)
    if (!node) {
      return
    }
    if (isFileLevel(node.kind) && node.file) {
      const fileId = `file:${node.file}`
      if (nodeById(this.graph, fileId) || node.id === fileId) {
        this.stack.push({ type: 'file', id: fileId })
        this.activateCanvas(this.canvasKey())
      }
      return
    }
    if (isSymbol(node.kind)) {
      this.stack.push({ type: 'symbol', id })
      this.activateCanvas(this.canvasKey())
    }
  }

  jump(index: number): void {
    if (index >= 0 && index < this.stack.length) {
      this.stack = this.stack.slice(0, index + 1)
      this.activateCanvas(this.canvasKey())
    }
  }

  /**
   * Goes to the deepest level that has a card for each of the files, and returns those cards. Files of one feature show
   * as themselves, and files of several features as the groups that hold them.
   */
  reveal(files: readonly string[]): string[] {
    const wanted = new Set(files)
    const places = this.graph.nodes.flatMap((node) => {
      const group = isFileLevel(node.kind) && node.file && wanted.has(node.file) && node.group
      const feature = group ? groupById(this.graph, group) : undefined
      const focus = feature && featureFocus(this.graph, feature)
      return focus ? [{ ...focus, node: node.id, group: feature.id }] : []
    })
    const [first] = places
    if (!first) {
      return []
    }
    this.stack = [{ type: 'app' }]
    let level: 'cap' | 'group' | 'node' = 'cap'
    if (places.every(({ cap }) => cap === first.cap)) {
      this.stack.push({ type: 'cap', cap: first.cap })
      level = 'group'
      if (places.every(({ key }) => key === first.key)) {
        this.stack.push({ type: 'feature', cap: first.cap, key: first.key })
        level = 'node'
      }
    }
    this.activateCanvas(this.canvasKey())
    return [...new Set(places.map((place) => (level === 'cap' ? `cap:${place.cap}` : place[level])))]
  }

  crumbs(): Crumb[] {
    return this.stack.map((focus, index) => ({
      index,
      label: this.crumbLabel(focus)
    }))
  }

  ensureLayout(): void {
    const defaults = defaultLayout(this.graph, this.focus())
    const moved = this.canvases[this.activeCanvas] ?? {}
    const next: LayoutPositions = { ...defaults }
    for (const id of this.visibleIds()) {
      const placed = moved[id]
      if (placed) {
        next[id] = [placed[0], placed[1]]
      }
    }
    this.positions = next
  }

  commitDrag(id: string, pos: [number, number]): void {
    const rounded: [number, number] = [Math.round(pos[0]), Math.round(pos[1])]
    this.positions[id] = rounded
    const current = { ...(this.canvases[this.activeCanvas] ?? {}) }
    current[id] = rounded
    this.canvases[this.activeCanvas] = current
  }

  loadCanvases(canvases: Record<string, LayoutPositions>): void {
    this.canvases = {}
    for (const [key, positions] of Object.entries(canvases)) {
      this.canvases[key] = { ...positions }
    }
    this.activeCanvas = this.canvasKey()
    this.ensureLayout()
  }

  movedPositions(): LayoutPositions {
    return { ...(this.canvases[this.activeCanvas] ?? {}) }
  }

  hasMovedCards(): boolean {
    return Object.keys(this.canvases[this.activeCanvas] ?? {}).length > 0
  }

  isMoved(id: string): boolean {
    return Boolean(this.canvases[this.activeCanvas]?.[id])
  }

  resetLayout(): LayoutPositions {
    delete this.canvases[this.activeCanvas]
    this.ensureLayout()
    return {}
  }

  snapshotCanvases(): Record<string, LayoutPositions> {
    return { ...this.canvases }
  }

  groupInfo(id: string): GroupInfo | undefined {
    const group = groupById(this.graph, id)
    if (!group) {
      return undefined
    }
    if (group.kind === 'cap') {
      const cap = capabilityKey(group)
      if (!cap) {
        return undefined
      }
      return {
        id,
        kind: 'cap',
        label: group.label,
        leafCount: this.capMembers(cap).length,
        snippet: cap
      }
    }
    const feature = featureFocus(this.graph, group)
    if (!feature) {
      return undefined
    }
    return {
      id,
      kind: 'feat',
      label: group.label,
      leafCount: this.featureLeaves(feature.cap, feature.key).length,
      snippet: `${feature.cap}/${feature.key}`
    }
  }

  node(id: string): GraphNode | undefined {
    return nodeById(this.graph, id)
  }

  private crumbLabel(focus: Focus): string {
    if (focus.type === 'app') {
      return 'App'
    }
    if (focus.type === 'cap') {
      return groupById(this.graph, `cap:${focus.cap}`)?.label ?? focus.cap
    }
    if (focus.type === 'feature') {
      return groupById(this.graph, `feat:${focus.cap}:${focus.key}`)?.label ?? focus.key
    }
    return nodeById(this.graph, focus.id)?.label ?? focus.id
  }

  private featureLeaves(cap: string, key: string): string[] {
    const groupId = `feat:${cap}:${key}`
    return this.graph.nodes.filter((node) => node.group === groupId).map((node) => node.id)
  }

  private capMembers(cap: string): GraphNode[] {
    const featureIds = new Set(
      this.graph.groups
        .filter((group) => group.kind === 'feat' && group.parent === `cap:${cap}`)
        .map((group) => group.id)
    )
    return this.graph.nodes.filter((node) => node.group !== null && featureIds.has(node.group))
  }

  private focusExists(focus: Focus): boolean {
    if (focus.type === 'app') {
      return true
    }
    if (focus.type === 'cap') {
      return this.capMembers(focus.cap).length > 0
    }
    if (focus.type === 'feature') {
      return this.featureLeaves(focus.cap, focus.key).length > 0
    }
    return Boolean(nodeById(this.graph, focus.id))
  }
}

function capabilityKey(group: GraphGroup): string | undefined {
  if (group.kind !== 'cap' || !group.id.startsWith('cap:') || group.id.length <= 4) {
    return undefined
  }
  return group.id.slice(4)
}

function featureFocus(graph: Graph, group: GraphGroup): { cap: string; key: string } | undefined {
  if (group.kind !== 'feat' || !group.parent) {
    return undefined
  }
  const parent = groupById(graph, group.parent)
  const cap = parent ? capabilityKey(parent) : undefined
  if (!cap) {
    return undefined
  }
  const prefix = `feat:${cap}:`
  if (!group.id.startsWith(prefix) || group.id.length <= prefix.length) {
    return undefined
  }
  return { cap, key: group.id.slice(prefix.length) }
}
