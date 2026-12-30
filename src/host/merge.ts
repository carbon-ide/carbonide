import { isUtf8 } from 'node:buffer'

export type MergeResult = {
  content: Buffer
  /** True when the agent's lines took the place of lines that someone else changed. */
  replaced: boolean
}

/** Lines `start` to `end` of the starting file became `lines`. An insertion has `start === end`. */
type Change = { start: number; end: number; lines: string[] }

type LineEnding = 'lf' | 'crlf' | 'none' | 'mixed'

/** The search keeps one row per edit, so this also limits its memory. Past it the files count as entirely different. */
const MAX_EDITS = 3000

export function canMergeLines(content: Buffer): boolean {
  return !content.includes(0) && isUtf8(content)
}

/**
 * Combines two edited versions of a text file. Changes to different lines are both kept, also when the lines are next
 * to each other. Neighbouring lines that one side changed form one block. Where blocks of both sides overlap, the agent's
 * version of all their lines is used, because it is unknown which old line became which new one.
 */
export function mergeLines(start: Buffer, agent: Buffer, current: Buffer): MergeResult {
  const texts = [start, agent, current].map((content) => content.toString('utf8')) as [string, string, string]
  const endings = texts.map(lineEnding) as [LineEnding, LineEnding, LineEnding]
  if (endings.includes('mixed') || !(endings.includes('lf') && endings.includes('crlf'))) {
    const merged = mergeText(...texts, endings.includes('crlf') ? '\r\n' : '\n')
    return { content: Buffer.from(merged.text), replaced: merged.replaced }
  }
  // An editor or git can convert every line ending. That must not count as a change to every line.
  const [startText, agentText, currentText] = texts.map((text) => text.replaceAll('\r\n', '\n')) as [string, string, string]
  const merged = mergeText(startText, agentText, currentText, '\n')
  const agentKeptEnding = endings[1] === endings[0] || endings[1] === 'none'
  const ending = agentKeptEnding && endings[2] !== 'none' ? endings[2] : endings[1]
  return {
    content: Buffer.from(ending === 'crlf' ? merged.text.replaceAll('\n', '\r\n') : merged.text),
    replaced: merged.replaced
  }
}

function lineEnding(text: string): LineEnding {
  const all = text.split('\n').length - 1
  const crlf = text.split('\r\n').length - 1
  if (all === 0) {
    return 'none'
  }
  return crlf === 0 ? 'lf' : crlf === all ? 'crlf' : 'mixed'
}

function mergeText(
  startText: string,
  agentText: string,
  currentText: string,
  newline: string
): { text: string; replaced: boolean } {
  const start = splitLines(startText)
  const agentChanges = findChanges(start, splitLines(agentText))
  const currentChanges = findChanges(start, splitLines(currentText))
  const result: string[] = []
  let replaced = false
  let position = 0
  let a = 0
  let c = 0
  while (a < agentChanges.length || c < currentChanges.length) {
    const agentChange = agentChanges[a]
    const currentChange = currentChanges[c]
    if (!agentChange || !currentChange || !overlaps(agentChange, currentChange)) {
      const useAgent = !currentChange || (agentChange !== undefined && comesFirst(agentChange, currentChange))
      const next = (useAgent ? agentChange : currentChange) as Change
      append(result, start, position, next.start)
      append(result, next.lines)
      position = next.end
      if (useAgent) {
        a += 1
      } else {
        c += 1
      }
      continue
    }
    // One change can touch several on the other side, so grow the region until nothing else overlaps it.
    const from = Math.min(agentChange.start, currentChange.start)
    let to = Math.max(agentChange.end, currentChange.end)
    const firstAgent = a
    const firstCurrent = c
    a += 1
    c += 1
    for (;;) {
      const nextAgent = agentChanges[a]
      const nextCurrent = currentChanges[c]
      if (nextAgent && nextAgent.start < to) {
        to = Math.max(to, nextAgent.end)
        a += 1
      } else if (nextCurrent && nextCurrent.start < to) {
        to = Math.max(to, nextCurrent.end)
        c += 1
      } else {
        break
      }
    }
    const agentLines = applyChanges(start, agentChanges.slice(firstAgent, a), from, to)
    const currentLines = applyChanges(start, currentChanges.slice(firstCurrent, c), from, to)
    replaced ||= agentLines.join('') !== currentLines.join('')
    append(result, start, position, from)
    append(result, agentLines)
    position = to
  }
  append(result, start, position)
  // The last line of one version can lack a newline and still end up in the middle of the result.
  const text = result.map((line, index) => (index < result.length - 1 && !line.endsWith('\n') ? line + newline : line))
  return { text: text.join(''), replaced }
}

/**
 * How many lines were added, and how many differ in total, or null when the texts differ too much to count. Line endings
 * do not count, because git or an editor can convert all of them.
 */
export function countChangedLines(from: Buffer, to: Buffer): { added: number; total: number } | null {
  const lines = (content: Buffer): string[] => splitLines(content.toString('utf8').replaceAll('\r\n', '\n'))
  const changes = findChanges(lines(from), lines(to))
  const added = changes.reduce((sum, change) => sum + change.lines.length, 0)
  const total = changes.reduce((sum, change) => sum + change.end - change.start, added)
  const onlyOneSide = changes.every((change) => change.start === change.end || change.lines.length === 0)
  return total > MAX_EDITS && !onlyOneSide ? null : { added, total }
}

/**
 * True unless it is certain that `current` has none of the lines the agent added, wherever they were moved to. Lines
 * also count when only their indentation differs, because moved code is often indented again.
 */
export function mayHoldAddedLines(start: Buffer, agent: Buffer, current: Buffer): boolean {
  const [startLines, agentLines, currentLines] = [start, agent, current].map((content) =>
    splitLines(content.toString('utf8')).map((line) => line.replace(/\r?\n$/, ''))
  ) as [string[], string[], string[]]
  const added = findChanges(startLines, agentLines).flatMap((change) => change.lines)
  const hasMore = (more: string[], less: string[], lines: string[]): ((line: string) => boolean) => {
    const wanted = new Map(lines.map((line) => [line, 0]))
    const count = (list: string[], step: number): void => {
      for (const line of list) {
        const seen = wanted.get(line)
        if (seen !== undefined) {
          wanted.set(line, seen + step)
        }
      }
    }
    count(more, 1)
    count(less, -1)
    return (line) => wanted.get(line)! > 0
  }
  // A line that the agent only moved is in the starting file just as often, so counting it proves nothing.
  if (!added.every(hasMore(agentLines, startLines, added))) {
    return true
  }
  const trim = (lines: string[]): string[] => lines.map((line) => line.trim())
  return (
    added.some(hasMore(currentLines, startLines, added)) ||
    trim(added).some(hasMore(trim(currentLines), trim(startLines), trim(added)))
  )
}

/** `push(...lines)` passes every line as an argument, which overflows the stack for a large file. */
function append(target: string[], lines: string[], from = 0, to = lines.length): void {
  for (let index = from; index < to; index += 1) {
    target.push(lines[index]!)
  }
}

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function overlaps(left: Change, right: Change): boolean {
  if (left.start === left.end && right.start === right.end) {
    return left.start === right.start
  }
  return left.start < right.end && right.start < left.end
}

function comesFirst(left: Change, right: Change): boolean {
  return left.start < right.start || (left.start === right.start && left.end < right.end)
}

function applyChanges(start: string[], changes: Change[], from: number, to: number): string[] {
  const lines: string[] = []
  let position = from
  for (const change of changes) {
    append(lines, start, position, change.start)
    append(lines, change.lines)
    position = change.end
  }
  append(lines, start, position, to)
  return lines
}

/** Myers' shortest edit between two lists of lines, as changes in file order. */
function findChanges(from: string[], to: string[]): Change[] {
  let head = 0
  while (head < from.length && head < to.length && from[head] === to[head]) {
    head += 1
  }
  let tail = 0
  while (
    tail < from.length - head &&
    tail < to.length - head &&
    from[from.length - 1 - tail] === to[to.length - 1 - tail]
  ) {
    tail += 1
  }
  const n = from.length - head - tail
  const m = to.length - head - tail
  if (n === 0 && m === 0) {
    return []
  }
  const whole = [{ start: head, end: head + n, lines: to.slice(head, head + m) }]
  if (n === 0 || m === 0) {
    return whole
  }

  const limit = Math.min(n + m, MAX_EDITS)
  const offset = limit + 1
  const reach = new Int32Array(2 * limit + 3)
  const rows: Int32Array[] = []
  let edits = -1
  for (let d = 0; d <= limit && edits < 0; d += 1) {
    rows.push(reach.slice(offset - d, offset + d + 1))
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && reach[offset + k - 1]! < reach[offset + k + 1]!)
      let x = down ? reach[offset + k + 1]! : reach[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && from[head + x] === to[head + y]) {
        x += 1
        y += 1
      }
      reach[offset + k] = x
      if (x >= n && y >= m) {
        edits = d
        break
      }
    }
  }
  if (edits < 0) {
    return whole
  }

  const changes: Change[] = []
  let x = n
  let y = m
  for (let d = edits; d > 0; d -= 1) {
    // Row d holds diagonals -d to d as they were before step d, so diagonal k is at index k + d.
    const row = rows[d]!
    const k = x - y
    const down = k === -d || (k !== d && row[k - 1 + d]! < row[k + 1 + d]!)
    const previousK = down ? k + 1 : k - 1
    const previousX = row[previousK + d]!
    const previousY = previousX - previousK
    const line = down ? [to[head + previousY]!] : []
    const start = head + previousX
    const end = down ? start : start + 1
    const later = changes[0]
    if (later && later.start === end) {
      later.start = start
      later.lines.unshift(...line)
    } else {
      changes.unshift({ start, end, lines: line })
    }
    x = previousX
    y = previousY
  }
  return changes
}
