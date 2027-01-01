type Line = { id: string; from: string; to: string }

/** What lights up together: the ids of cards and of the lines between them. */
export type Path = { nodes: ReadonlySet<string>; lines: ReadonlySet<string> }

/**
 * The way through one card from end to end: everything that leads to it, and everything that it leads to. What only
 * starts at the same place as the card is not on its way. Null when no line meets the card.
 */
export function pathThrough(id: string, lines: readonly Line[]): Path | null {
  const nodes = new Set([id])
  const found = new Set<string>()
  const follow = (start: 'from' | 'to', end: 'from' | 'to'): void => {
    const next = new Map<string, Line[]>()
    for (const line of lines) {
      next.set(line[start], [...(next.get(line[start]) ?? []), line])
    }
    const seen = new Set([id])
    // A set also goes through what is added on the way, and a circle adds nothing new.
    for (const at of seen) {
      for (const line of next.get(at) ?? []) {
        found.add(line.id)
        seen.add(line[end])
        nodes.add(line[end])
      }
    }
  }
  follow('from', 'to')
  follow('to', 'from')
  return found.size > 0 ? { nodes, lines: found } : null
}
