import { CUT_DIFF_NOTE, CUT_OUTPUT_NOTE, MAX_TOOL_TEXT } from '../../shared/adapters'
import type { ChangedLines } from '../../shared/agent-runs'
import type { ChatTool } from './chatState'
import { fileName } from './threads/model'

/** A call of the agent as a short line, such as "Edited greet.ts +2 -1". */
export type Step = {
  verb: string
  object: string
  /** All of the object, when the line shows only a part of it. */
  title: string | null
  /** The changed lines, when the diff is complete. */
  lines: ChangedLines | null
  /** What came out of it, such as "12 passed". Null when the output does not say it for certain. */
  result: string | null
}

type Verbs = { done: string; running: string; wish: string }

type Kind = Verbs & {
  names: RegExp
  /** What the target is. */
  target: 'file' | 'text' | 'command' | 'plain'
  /** Stands for a target that is not known. */
  unknown: string
}

const KINDS: Kind[] = [
  { names: /^(read|read_?file|notebookread)$/i, done: 'Read', running: 'Reading', wish: 'Read', target: 'file', unknown: 'a file' },
  {
    names: /^(edit|multiedit|notebookedit)$/i,
    done: 'Edited',
    running: 'Editing',
    wish: 'Edit',
    target: 'file',
    unknown: 'a file'
  },
  { names: /^write$/i, done: 'Wrote', running: 'Writing', wish: 'Write', target: 'file', unknown: 'a file' },
  { names: /^delete$/i, done: 'Deleted', running: 'Deleting', wish: 'Delete', target: 'file', unknown: 'a file' },
  { names: /^(bash|run|shell)$/i, done: 'Ran', running: 'Running', wish: 'Run', target: 'command', unknown: 'a command' },
  { names: /^ls$/i, done: 'Listed', running: 'Listing', wish: 'List', target: 'file', unknown: 'a folder' },
  {
    names: /^(grep|glob|web ?search|semsearch)$/i,
    done: 'Searched',
    running: 'Searching',
    wish: 'Search',
    target: 'text',
    unknown: 'something'
  },
  { names: /^web ?fetch$/i, done: 'Opened', running: 'Opening', wish: 'Open', target: 'plain', unknown: 'a web page' }
]

const OTHER: Verbs = { done: 'Used', running: 'Using', wish: 'Use' }

function kindOf({ name }: Pick<ChatTool, 'name'>): Kind | undefined {
  return KINDS.find(({ names }) => names.test(name))
}

export function isRead(call: Pick<ChatTool, 'name'>): boolean {
  return kindOf(call)?.done === 'Read'
}

/** A command that ran and failed did run. Any other call that failed did not do what it was for. */
function verbOf(verbs: Verbs, { status, exitCode }: Pick<ChatTool, 'status' | 'exitCode'>): string {
  if (status === 'running') {
    return verbs.running
  }
  return status === 'completed' || exitCode !== null ? verbs.done : verbs.wish
}

function firstLine(text: string): string {
  const [line = '', ...rest] = text.trim().split('\n')
  return rest.length > 0 ? `${line} …` : line
}

function objectOf(kind: Kind | undefined, { name, target }: Pick<ChatTool, 'name' | 'target'>): string {
  if (!kind) {
    // Claude names a tool of an MCP server like this. With more underscores, it is not clear where the server ends.
    const [prefix, server, tool, ...more] = name.split('__')
    const isClear = prefix === 'mcp' && server && tool && !tool.startsWith('_') && more.length === 0
    return isClear ? `${tool} of ${server}` : [name, target && firstLine(target)].filter(Boolean).join(' ')
  }
  if (!target?.trim()) {
    return kind.unknown
  }
  if (kind.target === 'file') {
    // Codex names all files of one edit. Any other call has one file, and its name can have a comma.
    const files = kind.done === 'Edited' ? target.split(', ') : [target]
    return files.length > 1 ? `${files.length} files` : fileName(target.replace(/[\\/]+$/, ''))
  }
  return kind.target === 'text' ? `"${firstLine(target)}"` : firstLine(target)
}

/** Marks a saved diff or output that was cut. Nothing can be counted in one that is not whole. */
const CUT = '…'

/** The lines that a diff adds and removes. Null when it is cut or changes no line. */
export function diffLines(diff: string | null): ChangedLines | null {
  if (!diff || diff.endsWith(CUT) || diff.startsWith(CUT_DIFF_NOTE)) {
    return null
  }
  const count = { added: 0, removed: 0 }
  /** What is left of the hunk. Its lines can look like the header of a file. */
  let left = { old: 0, new: 0 }
  let previous = ''
  for (const line of diff.split('\n')) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
    const inHunk = left.old > 0 || left.new > 0
    const isHeader = !inHunk && (line.startsWith('--- ') || (line.startsWith('+++ ') && previous.startsWith('--- ')))
    previous = line
    if (hunk && !inHunk) {
      left = { old: Number(hunk[1] ?? 1), new: Number(hunk[2] ?? 1) }
    } else if (line.startsWith('+') && !isHeader) {
      count.added += 1
      left.new -= 1
    } else if (line.startsWith('-') && !isHeader) {
      count.removed += 1
      left.old -= 1
    } else if (!line.startsWith('\\')) {
      left = { old: left.old - 1, new: left.new - 1 }
    }
  }
  return count.added + count.removed > 0 ? count : null
}

/** The colors of a terminal. */
const COLORS = /\u001b\[[\d;]*m/g

/** Vitest and Jest count a file that did not load only here, and Vitest an error outside of the tests. */
const OTHER_FAILURES = /^\s*(?:Test (?:Files|Suites):?\s.*\b[1-9]\d* failed\b|Errors\s+[1-9]\d* errors?\b)/

/**
 * The counts in the last line of Vitest, Jest or pytest. An output can have a very long line, so the words are looked
 * for on their own: one pattern for all of it would take quadratic time.
 */
function testSummary(line: string): string | null {
  const counts = /^\s*Tests:?\s+(\S.*)$/.exec(line)?.[1]
  if (counts !== undefined && /\b(?:passed|failed)\b/.test(counts)) {
    return counts
  }
  const pytest = /^=+ (.*) in [\d.:]/.exec(line)?.[1]
  return pytest !== undefined && /\b(?:passed|failed|errors?)\b/.test(pytest) ? pytest : null
}

/** The last line of Vitest, Jest and pytest. Several of them are several runs, and no one of them says it all. */
function testResult(output: string): string | null {
  const lines = output.replace(COLORS, '').split('\n')
  const summaries = lines.flatMap((line) => testSummary(line) ?? [])
  const [summary] = summaries
  if (summary === undefined || summaries.length > 1) {
    return null
  }
  const countOf = (word: string): string | null =>
    new RegExp(`\\b[1-9]\\d* ${word}\\b`).exec(summary)?.[0] ?? null
  const failures = [countOf('failed'), countOf('errors?')].filter(Boolean)
  // Only the passed tests would look like a run without a problem.
  if (failures.length === 0 && lines.some((line) => OTHER_FAILURES.test(line))) {
    return null
  }
  return [...failures, countOf('passed')].filter(Boolean).join(', ') || null
}

function searchResult(output: string): string | null {
  const [, count, things] = /^Found (\d+) (files?|match(?:es)?)\b/.exec(output) ?? []
  if (count) {
    return `${count} ${things}`
  }
  return /^No (files|matches) found/.test(output) ? 'no matches' : null
}

/** The window also keeps only the end of an output that comes in parts, and that has no note. */
function isCutOutput(output: string): boolean {
  return output.startsWith(CUT) || output.startsWith(CUT_OUTPUT_NOTE) || output.length >= MAX_TOOL_TEXT
}

function resultOf(kind: Kind | undefined, { status, output }: ChatTool): string | null {
  if (status === 'running' || isCutOutput(output)) {
    return null
  }
  if (kind?.target === 'command') {
    return testResult(output)
  }
  return kind?.target === 'text' ? searchResult(output) : null
}

export function stepOf(call: ChatTool): Step {
  const kind = kindOf(call)
  const object = objectOf(kind, call)
  return {
    verb: verbOf(kind ?? OTHER, call),
    object,
    title: call.target && call.target !== object ? call.target : null,
    lines: diffLines(call.diff),
    result: resultOf(kind, call)
  }
}

/** For example "Running npm test". */
export function stepText(call: ChatTool): string {
  const { verb, object } = stepOf(call)
  return `${verb} ${object}`
}
