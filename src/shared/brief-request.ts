import { ADAPTER_PROVIDERS } from './adapters'
import { briefFileOf } from './brief-paths'
import type { NodeBrief } from './briefs'
import { groupMembers, type Graph } from './graph'
import { SKILL_PATHS } from './skills'

/** How many files, features and capabilities one request can name. The member files of a group do not count. */
export const MAX_REQUEST_FILES = 20
/** Leaves room below the length limit of a message. */
const MAX_REQUEST_LENGTH = 100_000
/** The files that the skills write briefs for. The others on the map, such as images and JSON, never get one. */
const BRIEFED_FILE = /\.(?:[jt]sx?|[cm]js|mdx|css|s[ac]ss)$/i

export type BriefRequest = {
  /** How many briefs are missing or out of date, also those that this request leaves for the next one. */
  count: number
  /** How many of them are in this request. */
  covered: number
  prompt: string
}

/** One source file or group with the places in it that need a brief. A null symbol is the file or group itself. */
type Target = { file: string | null; group: string | null; symbols: Array<string | null> }

/**
 * Line breaks and control characters, and the first character of what names a model (`@codex/…`) or a skill (`$…` after
 * a space) in a message that the user writes. Other uses of `@` and `$`, such as `app/@modal`, stay readable.
 */
const ESCAPED = new RegExp(`[\\p{Cc}\\u2028\\u2029]|@(?=(?:${ADAPTER_PROVIDERS.join('|')})/)|(?<=\\s)\\$`, 'giu')

/**
 * A name of the project as one quoted word, so nothing in it can pass for a line of the request, or for a model or a
 * skill that the user chose.
 */
function quote(name: string): string {
  return JSON.stringify(name).replace(
    ESCAPED,
    (found) => `\\u${found.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
}

function keyOf(target: Target): string {
  return target.group === null ? `file:${target.file}` : `group:${target.group}`
}

function describe({ file, group, symbols }: Target, members: ReadonlyMap<string, string[]>, isFeature: boolean): string {
  if (group !== null) {
    const files = [...new Set(members.get(group) ?? [])].sort()
    return `- ${isFeature ? 'Feature' : 'Capability'} ${quote(group)}, with the members ${files.map(quote).join(', ')}`
  }
  const names = symbols.flatMap((symbol) => (symbol === null ? [] : [quote(symbol)]))
  const parts = [
    ...(symbols.includes(null) ? ['the file itself'] : []),
    ...(names.length > 0 ? [`${names.length === 1 ? 'the symbol' : 'the symbols'} ${names.join(', ')}`] : [])
  ]
  return `- File ${quote(file ?? '')}: ${parts.join(' and ')}`
}

function intro(): string {
  return [
    `Follow the skill in ${SKILL_PATHS.initialize} and write the missing and out of date Carbonide briefs listed below.`,
    'Write no other briefs, and skip the ones that are current by now.',
    'If that skill is not in your folder, change nothing. Say that this conversation works in a copy of the project from before the skills were added, and that its edits have to be accepted or discarded first.',
    'If a listed file is missing in your folder, or the briefs listed for it are already current there, name it in your reply. Say that this conversation can be working in an earlier copy of the project, and that asking again in a new chat uses the newest code.'
  ].join(' ')
}

/**
 * The request to an agent for the briefs of these cards, in this order, or null when none of them needs one. It has only
 * paths and names, and never code. A line that a person wrote is left out, because agents do not change it. So is what
 * git ignores, because the copy that an agent works in does not have it. `waiting` has the brief files that wait for the
 * user to accept or discard them. Their source files and groups are left out and not counted.
 */
export function briefRequest(
  graph: Graph,
  briefs: Readonly<Record<string, NodeBrief>>,
  ids: Iterable<string>,
  waiting: ReadonlySet<string> = new Set()
): BriefRequest | null {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const groups = new Map(graph.groups.map((group) => [group.id, group]))
  const members = groupMembers(graph)
  const targets = new Map<string, Target>()
  for (const id of ids) {
    const brief = briefs[id]
    if (!brief || brief.status === 'current' || brief.edited || brief.blocked || brief.ignored) {
      continue
    }
    const node = nodes.get(id)
    const file = node?.file ?? null
    if (file === null ? !groups.has(id) : !BRIEFED_FILE.test(file)) {
      continue
    }
    if (waiting.has(briefFileOf(file === null ? { kind: 'group', id } : { kind: 'file', path: file }))) {
      continue
    }
    const symbol = node?.symbol ?? null
    const target: Target = { file, group: file === null ? id : null, symbols: [] }
    const known = targets.get(keyOf(target)) ?? target
    // A route and its file are two cards with one brief.
    if (!known.symbols.includes(symbol)) {
      known.symbols.push(symbol)
    }
    targets.set(keyOf(known), known)
  }

  const listed = [...targets.values()].map((target) => ({
    size: target.symbols.length,
    line: describe(target, members, groups.get(target.group ?? '')?.kind === 'feat')
  }))
  // One that can never fit would keep the count above zero for good.
  const fitting = listed.filter(({ line }) => line.length <= MAX_REQUEST_LENGTH)
  const chosen: typeof fitting = []
  let length = 0
  for (const entry of fitting) {
    length += entry.line.length + 1
    if (chosen.length === MAX_REQUEST_FILES || length > MAX_REQUEST_LENGTH + 1) {
      break
    }
    chosen.push(entry)
  }
  if (chosen.length === 0) {
    return null
  }
  const total = (entries: typeof fitting): number => entries.reduce((sum, { size }) => sum + size, 0)
  return {
    count: total(fitting),
    covered: total(chosen),
    prompt: `${intro()}\n\n${chosen.map(({ line }) => line).join('\n')}`
  }
}

/** Whether there is nothing to ask for only because all of it is in brief files that wait for the user. */
export function allBriefsWait(
  graph: Graph,
  briefs: Readonly<Record<string, NodeBrief>>,
  ids: readonly string[],
  waiting: ReadonlySet<string>
): boolean {
  return waiting.size > 0 && !briefRequest(graph, briefs, ids, waiting) && briefRequest(graph, briefs, ids) !== null
}
