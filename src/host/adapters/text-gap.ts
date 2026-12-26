/** The last message and the last reasoning item of each agent in a session. */
export type LastWritten = Map<string, string>

/** The chat can show two messages or two reasoning items in a row as one, so a blank line keeps them apart. */
export function gapBefore(
  lastWritten: LastWritten,
  type: 'text' | 'reasoning',
  itemId: string,
  /** Absent for the main agent. */
  subagentId = ''
): string {
  const writer = `${type}:${subagentId}`
  const last = lastWritten.get(writer)
  lastWritten.set(writer, itemId)
  return last !== undefined && last !== itemId ? '\n\n' : ''
}
