/** One file of a diff. The patch is text, so a long diff is only split into lines once it is on screen. */
export type DiffFile = {
  /** Relative to the opened folder. It starts with `../` for a file outside of it. */
  path: string
  status: 'added' | 'deleted' | 'edited'
  added: number
  removed: number
  /** The hunks as git prints them, from the first `@@` on. Null when `note` says why there are none. */
  patch: string | null
  note: string | null
}

export type DiffLine = {
  kind: 'context' | 'added' | 'removed'
  text: string
  /** The line number before and after the change. Null on the side that does not have the line. */
  old: number | null
  new: number | null
}

export type DiffHunk = { header: string; lines: DiffLine[] }

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/**
 * Splits a patch into hunks. The counts in each header decide where it ends, because a removed line can itself look like
 * a header.
 */
export function parsePatch(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = []
  let oldLine = 0
  let newLine = 0
  let oldLeft = 0
  let newLeft = 0
  for (const line of patch.split('\n')) {
    if (oldLeft <= 0 && newLeft <= 0) {
      const header = HUNK_HEADER.exec(line)
      if (header) {
        oldLine = Number(header[1])
        oldLeft = Number(header[2] ?? 1)
        newLine = Number(header[3])
        newLeft = Number(header[4] ?? 1)
        hunks.push({ header: line, lines: [] })
      }
      continue
    }
    const text = line.slice(1)
    const lines = hunks[hunks.length - 1]!.lines
    if (line.startsWith('+')) {
      lines.push({ kind: 'added', text, old: null, new: newLine })
      newLine += 1
      newLeft -= 1
    } else if (line.startsWith('-')) {
      lines.push({ kind: 'removed', text, old: oldLine, new: null })
      oldLine += 1
      oldLeft -= 1
    } else if (!line.startsWith('\\')) {
      lines.push({ kind: 'context', text, old: oldLine, new: newLine })
      oldLine += 1
      newLine += 1
      oldLeft -= 1
      newLeft -= 1
    }
  }
  return hunks
}

export type SplitRow = { left: DiffLine | null; right: DiffLine | null }

/** Puts the lines that replace each other next to each other, for the split view. */
export function splitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = []
  let removed: DiffLine[] = []
  let added: DiffLine[] = []
  const flush = (): void => {
    for (let index = 0; index < Math.max(removed.length, added.length); index += 1) {
      rows.push({ left: removed[index] ?? null, right: added[index] ?? null })
    }
    removed = []
    added = []
  }
  for (const line of lines) {
    if (line.kind === 'context') {
      flush()
      rows.push({ left: line, right: line })
    } else if (line.kind === 'removed') {
      if (added.length > 0) {
        flush()
      }
      removed.push(line)
    } else {
      added.push(line)
    }
  }
  flush()
  return rows
}
