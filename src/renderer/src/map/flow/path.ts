type Line = { id: string; from: string; to: string }

/** What lights up together: the ids of cards and of the lines between them. */
export type Path = { nodes: ReadonlySet<string>; lines: ReadonlySet<string> }

/**
 * The way through one card from end to end: everything that leads to it, and everything that it leads to. What only
 * starts at the same place as the card is not on its way. Null when no line meets the card.
 */
export function pathThrough(id: string, lines: readonly Line[]): Path | null {
  const [after, before] = [follow(id, lines, 'from', 'to'), follow(id, lines, 'to', 'from')]
  const found = new Set([...after.lines, ...before.lines])
  return found.size > 0 ? { nodes: new Set([...after.nodes, ...before.nodes]), lines: found } : null
}

/** Everything that the card leads to, with the card. */
export const pathFrom = (id: string, lines: readonly Line[]): Path => follow(id, lines, 'from', 'to')

function follow(id: string, lines: readonly Line[], start: 'from' | 'to', end: 'from' | 'to'): Path {
  const next = new Map<string, Line[]>()
  for (const line of lines) {
    next.set(line[start], [...(next.get(line[start]) ?? []), line])
  }
  const nodes = new Set([id])
  const found = new Set<string>()
  // A set also goes through what is added on the way, and a circle adds nothing new.
  for (const at of nodes) {
    for (const line of next.get(at) ?? []) {
      found.add(line.id)
      nodes.add(line[end])
    }
  }
  return { nodes, lines: found }
}
