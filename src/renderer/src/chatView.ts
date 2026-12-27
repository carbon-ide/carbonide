import type { AdapterEvent } from '../../shared/adapters'
import type { ChatViewPreferences, ToolDisplay } from '../../shared/ipc'
import type { ThreadVisual } from '../../shared/threads'
import type { ChatItem, ChatMedia, ChatState, ChatSubagent, ChatText, ChatTool } from './chatState'

type Activity = ChatTool | ChatSubagent

export type ChatEntry =
  | { kind: 'item'; index: number; item: ChatText | ChatMedia | ThreadVisual }
  /** Calls with nothing shown between them. */
  | { kind: 'group'; index: number; calls: Array<{ index: number; item: Activity }> }

export const TOOL_DISPLAY_LABELS: Record<ToolDisplay, string> = {
  all: 'Show all',
  'hide-successful': 'Hide successful',
  'hide-all': 'Hide all',
  zen: 'Zen'
}

export function isActivity(item: ChatItem): item is Activity {
  return item.kind === 'tool' || item.kind === 'subagent'
}

/** The agent messages that are only a step on the way, because the agent wrote another one before the user did. */
function intermediateMessages(items: ChatItem[]): Set<ChatItem> {
  const found = new Set<ChatItem>()
  let next: 'agent' | 'user' | null = null
  for (const item of items.toReversed()) {
    const { kind } = item
    if (kind === 'agent' || kind === 'user') {
      if (kind === 'agent' && next === 'agent') {
        found.add(item)
      }
      next = kind
    }
  }
  return found
}

/** A subagent can complete its work although one of its calls failed. */
function hasFailedCall(item: Activity): boolean {
  return item.kind === 'subagent' && (item.items ?? []).some((step) => step.kind === 'tool' && step.status === 'error')
}

/** Approvals and questions are not items, so no display mode can hide them. */
function isShown(item: ChatItem, display: ToolDisplay, intermediate: Set<ChatItem>): boolean {
  if (display === 'all') {
    return true
  }
  if (item.kind === 'tool' && item.app) {
    // The page is for the user, like a reply.
    return true
  }
  if (isActivity(item)) {
    return display === 'hide-successful' && (item.status !== 'completed' || hasFailedCall(item))
  }
  if (display !== 'zen') {
    return true
  }
  return item.kind !== 'reasoning' && !intermediate.has(item)
}

export function matches(item: ChatItem, query: string): boolean {
  const wanted = query.trim().toLowerCase()
  // An image or video shows no text that could be found.
  if (!wanted || item.kind === 'media') {
    return false
  }
  const texts = item.kind === 'tool' ? [item.name, item.target, item.output, item.diff] : [item.text]
  return (
    texts.some((text) => text?.toLowerCase().includes(wanted)) ||
    (item.kind === 'subagent' && (item.items ?? []).some((step) => matches(step, query)))
  )
}

/** What the transcript shows. A search also shows the hidden items it finds, for as long as it is there. */
export function chatEntries(items: ChatItem[], display: ToolDisplay, query = ''): ChatEntry[] {
  const entries: ChatEntry[] = []
  const intermediate = display === 'zen' ? intermediateMessages(items) : new Set<ChatItem>()
  items.forEach((item, index) => {
    if (!isShown(item, display, intermediate) && !matches(item, query)) {
      return
    }
    const last = entries.at(-1)
    if (!isActivity(item)) {
      entries.push({ kind: 'item', index, item })
    } else if (last?.kind === 'group') {
      last.calls.push({ index, item })
    } else {
      entries.push({ kind: 'group', index, calls: [{ index, item }] })
    }
  })
  return entries
}

const CALL_KINDS: Array<{ names: RegExp; one: string; many: string }> = [
  { names: /^(bash|run|shell)$/i, one: 'command', many: 'commands' },
  { names: /^(edit|multiedit|write|notebookedit|delete)$/i, one: 'file edit', many: 'file edits' },
  { names: /^(grep|glob|ls|web ?search|semsearch)$/i, one: 'search', many: 'searches' }
]

/** For example "2 commands, 1 file edit, 1 failed". */
export function groupSummary(calls: Activity[]): string {
  const counts = new Map<string, { count: number; one: string; many: string }>()
  for (const call of calls) {
    const kind =
      call.kind === 'subagent'
        ? { one: 'subagent', many: 'subagents' }
        : (CALL_KINDS.find(({ names }) => names.test(call.name)) ?? { one: 'other call', many: 'other calls' })
    const known = counts.get(kind.one)
    counts.set(kind.one, { ...kind, count: (known?.count ?? 0) + 1 })
  }
  const parts = [...counts.values()].map(({ count, one, many }) => `${count} ${count === 1 ? one : many}`)
  const failed = calls.filter(({ status }) => status === 'error').length
  const running = calls.filter(({ status }) => status === 'running').length
  return [...parts, failed ? `${failed} failed` : '', running ? `${running} running` : ''].filter(Boolean).join(', ')
}

export function callStatus(call: Activity): string {
  const exitCode = call.kind === 'tool' && call.exitCode !== null ? `, exit code ${call.exitCode}` : ''
  const labels = { running: 'Running', completed: 'Done', error: 'Failed', stopped: 'Stopped' }
  return `${labels[call.status]}${exitCode}`
}

/** What the agent does right now, or null. */
export function currentStep(state: ChatState): string | null {
  if (state.status === 'idle') {
    return null
  }
  const running = state.items.findLast((item) => item.kind === 'tool' && item.status === 'running')
  return running?.kind === 'tool' ? [running.name, running.target].filter(Boolean).join(' ') : state.step
}

/** A short state for the window title. Null before the first turn. */
export function chatStatus(state: ChatState): string | null {
  if (state.status === 'idle') {
    return state.outcome && { completed: 'Done', cancelled: 'Stopped', error: 'Error' }[state.outcome]
  }
  const [ask] = state.asks
  if (!ask) {
    return 'Working'
  }
  return ask.type === 'permission' ? 'Needs approval' : 'Has a question'
}

/** The agent messages that can no longer grow, and the plans it wrote for the user to read. */
function finishedMessages(state: ChatState): string[] {
  const last = state.items.length - 1
  return state.items.flatMap((item, index) =>
    (item.kind === 'agent' || item.kind === 'plan') && (index < last || state.split) ? [item.text] : []
  )
}

/** Who asks for what, without the details. */
export function permissionText(ask: Extract<AdapterEvent, { type: 'permission' }>): string {
  if (ask.app) {
    return `An app of the MCP server ${ask.tool} asks to ${ask.app}.`
  }
  const wish = ask.delegate ? 'start a child thread' : `use ${ask.tool}`
  return `${ask.subagent ? `The subagent ${ask.subagent}` : 'The agent'} asks to ${wish}.`
}

/** What a screen reader should say about the change from one state to the next. */
export function announcements(
  before: ChatState,
  after: ChatState,
  { announceMessages, announceSteps }: Pick<ChatViewPreferences, 'announceMessages' | 'announceSteps'>
): string[] {
  const said: string[] = []
  // A goal change without a turn holds the chat for a moment, but the agent does no work then.
  if (before.status === 'idle' && after.status !== 'idle' && !after.changingGoal) {
    said.push('The agent started.')
  }
  if (announceMessages) {
    said.push(...finishedMessages(after).slice(finishedMessages(before).length))
  }
  const step = currentStep(after)
  if (announceSteps && step && step !== currentStep(before)) {
    said.push(step)
  }
  const known = new Set(before.asks.map((ask) => ask.requestId))
  for (const ask of after.asks.filter(({ requestId }) => !known.has(requestId))) {
    said.push(
      ask.type === 'permission'
        ? `Approval needed. ${permissionText(ask)}`
        : `The agent asks: ${ask.prompt}`
    )
  }
  if (before.status !== 'idle' && after.status === 'idle' && !before.changingGoal) {
    const error = after.items.findLast((item) => item.kind === 'error')
    said.push(
      after.outcome === 'completed'
        ? 'The agent is done.'
        : after.outcome === 'cancelled'
          ? 'The turn was stopped.'
          : `The turn failed. ${error?.kind === 'error' ? error.text : ''}`.trim()
    )
  }
  return said
}
