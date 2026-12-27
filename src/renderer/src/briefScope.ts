import type { Graph, GraphNode } from './graph'

/** The card that the actions for one brief are about: the selected one, or else the one whose canvas is open. */
export function focusedCard(canvas: string, visible: readonly string[], selected: string | null): string | null {
  if (selected !== null && visible.includes(selected)) {
    return selected
  }
  return canvas === 'app' ? null : canvas
}

/**
 * All cards on a canvas and inside its cards, the focused one first. The app canvas has the whole project. An id can be
 * in here more than once.
 */
export function canvasCards(graph: Graph, canvas: string, visible: readonly string[], focused: string | null): string[] {
  const features = new Map<string, string[]>()
  for (const { id, parent } of graph.groups) {
    if (parent) {
      features.set(parent, [...(features.get(parent) ?? []), id])
    }
  }
  const members = new Map<string, GraphNode[]>()
  const symbols = new Map<string, string[]>()
  const add = <T>(lists: Map<string, T[]>, key: string, entry: T): void => {
    const list = lists.get(key)
    if (list) {
      list.push(entry)
    } else {
      lists.set(key, [entry])
    }
  }
  for (const node of graph.nodes) {
    if (node.group) {
      add(members, node.group, node)
    }
    if (node.file && node.symbol !== null) {
      add(symbols, node.file, node.id)
    }
  }
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const inside = (id: string): string[] => {
    const node = nodes.get(id)
    if (node) {
      return [id, ...(node.file && node.symbol === null ? (symbols.get(node.file) ?? []) : [])]
    }
    return [
      id,
      ...(features.get(id) ?? []).flatMap(inside),
      ...(members.get(id) ?? []).flatMap((member) => inside(member.id))
    ]
  }
  return [
    ...(focused === null ? [] : [focused]),
    ...(canvas === 'app' ? [] : [canvas]),
    ...visible.flatMap(inside),
    // Some files are in no group, for example those that only one page uses.
    ...(canvas === 'app' ? nodes.keys() : [])
  ]
}
