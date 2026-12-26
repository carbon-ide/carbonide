import { LINKED_THREAD_INTRO, PROVIDER_LABELS, type ChatMessage, type ModelChoice } from '../../../shared/chat'
import {
  EMPTY_DRAFT,
  isDraft,
  type ReviewComment,
  type Thread,
  type ThreadDraft,
  type ThreadItem,
  type ThreadLink,
  type ThreadText
} from '../../../shared/threads'
import { quoted } from '../chat'

export type ThreadStatus = 'working' | 'approval' | 'input' | 'idle' | 'limited' | 'unread'

export const STATUS_LABELS: Record<ThreadStatus, string> = {
  working: 'Working',
  approval: 'Needs approval',
  input: 'Needs input',
  idle: 'Idle',
  limited: 'Limited',
  unread: 'Unread result'
}

export const SECTIONS = ['Pinned', 'Active', 'Working', 'Snoozed', 'Settled', 'Archived'] as const

export type ThreadSection = (typeof SECTIONS)[number]

export const SETTLE_AFTER_MS = 7 * 24 * 60 * 60 * 1000

const MAX_TITLE_LENGTH = 60

export function newThread(fields: Partial<Thread> & { now: number }): Thread {
  const { now, ...rest } = fields
  return {
    id: crypto.randomUUID(),
    title: '',
    titleFixed: false,
    provider: null,
    model: null,
    branch: null,
    runId: null,
    items: [],
    context: [],
    undelivered: [],
    draft: EMPTY_DRAFT,
    createdAt: now,
    activeAt: now,
    running: false,
    unread: false,
    pinned: null,
    settledAt: null,
    neverSettle: false,
    snoozedUntil: null,
    archivedAt: null,
    limit: null,
    parentId: null,
    ...rest
  }
}

/** The model of the thread, or null when neither the user nor the host picked one yet. */
export function choiceOf({ provider, model, effort, serviceTier }: Thread): ModelChoice | null {
  return provider
    ? {
        provider,
        ...(model !== null ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(serviceTier ? { serviceTier } : {})
      }
    : null
}

export function withChoice(thread: Thread, choice: ModelChoice | null): Thread {
  const { provider = null, model = null, effort, serviceTier } = choice ?? {}
  return { ...thread, provider, model, effort, serviceTier }
}

/**
 * An unused draft as a new thread, so the preferences decide about its model and its permission mode again. One that was
 * a side chat does not keep the conversation of its parent. One that went back to before its first message does not keep
 * the run, which can still have the edits of that conversation.
 */
export function renewDraft(thread: Thread): Thread {
  return { ...withChoice(thread, null), mode: undefined, context: [], runId: null, branch: null }
}

/** A message that started a turn. */
export function isPrompt(item: ThreadItem): item is ThreadText {
  return item.kind === 'user' && !item.asked
}

/** Something that the agent wrote for the user to read, except a question that it asked. */
export function isReply(item: ThreadItem): item is ThreadText {
  return (item.kind === 'agent' || item.kind === 'plan') && !item.asked
}

const WORK: ThreadItem['kind'][] = ['agent', 'reasoning', 'plan', 'tool', 'subagent']

/** The agent did something in these items, so it got the prompt before them. */
export function hasWork(items: ThreadItem[]): boolean {
  return items.some((item) => WORK.includes(item.kind))
}

/** The items without the attempts at the end to send `prompt` that the agent did nothing about. */
export function withoutAttempts(items: ThreadItem[], prompt: string): ThreadItem[] {
  const at = items.findLastIndex(isPrompt)
  const last = items[at]
  return last && isPrompt(last) && last.text === prompt && !hasWork(items.slice(at))
    ? withoutAttempts(items.slice(0, at), prompt)
    : items
}

/** The next message goes to the provider whose limit was reached, so its reset is what the thread waits for. */
export function canResumeAtReset({ limit, provider }: Thread): boolean {
  return limit !== null && (limit.provider ?? null) === provider
}

function shorten(text: string, length: number): string {
  if (text.length <= length) {
    return text
  }
  const cut = text.slice(0, length)
  const space = cut.lastIndexOf(' ')
  return `${(space > length / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

const PASSAGE_INTRO = 'About this passage:'
const PASSAGE = new RegExp(`^(?:${PASSAGE_INTRO}\\n)?(?:(?:>[^\\n]*\\n)+\\n)+`)

/** A title from the first line of a prompt that has words in it. The passages before the question are left out. */
export function titleFrom(prompt: string): string {
  const line = prompt
    .replace(PASSAGE, '')
    .split('\n')
    .map((entry) => entry.replace(/^[\s>#*`-]+/, '').replace(/[*`]+/g, '').replace(/\s+/g, ' ').trim())
    .find((entry) => /[\p{L}\p{N}]/u.test(entry))
  if (!line) {
    return 'New thread'
  }
  return shorten(line.charAt(0).toUpperCase() + line.slice(1), MAX_TITLE_LENGTH)
}

export function threadTitle(thread: Thread): string {
  return thread.title || (thread.draft.text.trim() ? titleFrom(thread.draft.text) : 'New thread')
}

export function threadAgent(thread: Thread): string {
  const provider = thread.provider ? PROVIDER_LABELS[thread.provider] : 'First agent that is ready'
  return thread.model ? `${provider} · ${thread.model}` : provider
}

/** `ask` is the kind of the oldest request that waits for the user. */
export function threadStatus(thread: Thread, ask?: 'permission' | 'question'): ThreadStatus {
  if (ask) {
    return ask === 'permission' ? 'approval' : 'input'
  }
  if (thread.running) {
    return 'working'
  }
  if (thread.limit) {
    return 'limited'
  }
  return thread.unread ? 'unread' : 'idle'
}

/** A thread that waits for the user is not at work, so it is listed with the active ones. */
export function threadSection(thread: Thread, status: ThreadStatus): ThreadSection {
  if (thread.archivedAt !== null) {
    return 'Archived'
  }
  if (thread.snoozedUntil !== null) {
    return 'Snoozed'
  }
  if (thread.settledAt !== null) {
    return 'Settled'
  }
  if (thread.pinned !== null) {
    return 'Pinned'
  }
  return status === 'working' ? 'Working' : 'Active'
}

/** The order inside a section: pinned threads as the user arranged them, the others with the newest first. */
export function compareThreads(left: Thread, right: Thread): number {
  if (left.pinned !== null && right.pinned !== null) {
    return left.pinned - right.pinned
  }
  return right.activeAt - left.activeAt
}

function itemMatch(item: ThreadText, needle: string): string | null {
  const at = item.text.toLowerCase().indexOf(needle)
  if (at < 0) {
    return null
  }
  const start = Math.max(0, at - 20)
  const text = item.text.slice(start, at + needle.length + 40).replace(/\s+/g, ' ')
  return `${start > 0 ? '…' : ''}${text.trim()}`
}

/** Null when the thread does not match. `excerpt` is the message text that matched, if the title did not. */
export function matchThread(thread: Thread, query: string): { excerpt: string | null } | null {
  const needle = query.trim().toLowerCase()
  if (!needle || threadTitle(thread).toLowerCase().includes(needle)) {
    return { excerpt: null }
  }
  if (thread.branch?.toLowerCase().includes(needle)) {
    return { excerpt: `Branch ${thread.branch}` }
  }
  for (const item of thread.items) {
    const excerpt =
      item.kind === 'user' || item.kind === 'agent' || item.kind === 'plan' || item.kind === 'side'
        ? itemMatch(item, needle)
        : null
    if (excerpt) {
      return { excerpt }
    }
  }
  return null
}

export function snoozePresets(now: number): Array<{ label: string; until: number }> {
  const morning = (days: number): number => {
    const date = new Date(now)
    date.setDate(date.getDate() + days)
    date.setHours(9, 0, 0, 0)
    return date.getTime()
  }
  const untilMonday = (8 - new Date(now).getDay()) % 7 || 7
  return [
    { label: 'For 1 hour', until: now + 60 * 60 * 1000 },
    { label: 'For 3 hours', until: now + 3 * 60 * 60 * 1000 },
    { label: 'Until tomorrow', until: morning(1) },
    { label: 'Until next week', until: morning(untilMonday) }
  ]
}

/** What time alone changes: a snooze that is over, and a thread that nobody used for a week. */
export function sweepThread(thread: Thread, busy: boolean, now: number): Thread {
  if (thread.snoozedUntil !== null) {
    // The time since the last message does not settle a thread that comes back only now.
    return thread.snoozedUntil <= now ? { ...thread, snoozedUntil: null, activeAt: now } : thread
  }
  const settles =
    !busy &&
    !isDraft(thread) &&
    !thread.neverSettle &&
    !thread.limit?.resume &&
    thread.parentId === null &&
    thread.pinned === null &&
    thread.settledAt === null &&
    thread.archivedAt === null &&
    now - thread.activeAt >= SETTLE_AFTER_MS
  return settles ? { ...thread, settledAt: now } : thread
}

/** Where a comment belongs, for example `page.tsx:12`. */
export function commentPlace({ path, line, side }: ReviewComment): string {
  return line === null ? fileName(path) : `${fileName(path)}:${line}${side === 'old' ? ' (removed)' : ''}`
}

function commentText({ path, line, side, code, text }: ReviewComment): string {
  const place =
    line === null ? 'whole file' : side === 'old' ? `removed line, line ${line} before the change` : `line ${line}`
  return [`\`${path}\`, ${place}:`, ...(line === null ? [] : [`> ${code}`]), text].join('\n')
}

/** There is something to send. A passage or a plan alone says nothing yet. */
export function canSendDraft({ text, comments = [] }: ThreadDraft): boolean {
  return text.trim().length > 0 || comments.length > 0
}

/**
 * The prompt of a draft. The passage it asks about comes first, then the plans that it cites. The review comments follow
 * the text.
 */
export function draftPrompt(draft: ThreadDraft): string {
  const { comments = [] } = draft
  const review = comments.length > 0 ? ['Review comments:', ...comments.map(commentText)] : []
  const text = [quoted(draft.citations ?? [], draft.text.trim()).trimEnd(), ...review].filter(Boolean).join('\n\n')
  return draft.quote === null ? text : `${PASSAGE_INTRO}\n${quoted([draft.quote], text)}`
}

/** The messages of a transcript, for an agent that was not there. The rest of the items are for the user only. */
export function messagesOf(items: ThreadItem[]): ChatMessage[] {
  return items.flatMap((item): ChatMessage[] => {
    if (item.kind === 'user') {
      const files = (item.files ?? []).map((path) => `\nAttached file: ${path}`).join('')
      const threads = (item.threads ?? []).map(({ title }) => `\nReferred to the thread "${title}"`).join('')
      return [{ from: 'user', text: item.text + files + threads }]
    }
    if (item.kind === 'agent' || item.kind === 'plan') {
      return [{ from: 'agent', text: item.text }]
    }
    return item.kind === 'side' ? [sideResult(item.text, item.delegated)] : []
  })
}

/** The messages of a thread for its own next session, which also has to know the threads that the user referred to. */
export function historyOf(thread: Thread): ChatMessage[] {
  return [
    ...thread.context,
    ...thread.items.flatMap((item) => [
      ...messagesOf([item]),
      ...('linked' in item ? (item.linked ?? []) : []).map((message): ChatMessage => ({ ...message, linked: true }))
    ])
  ]
}

export function sideResult(text: string, delegated?: true): ChatMessage {
  const source = delegated ? 'child thread' : 'side chat'
  return { from: 'context', text: `The user added this result of a ${source}:\n${text}` }
}

/** What a thread that belongs to another one is called. */
export function sideName({ delegated }: Pick<Thread, 'delegated'>): string {
  return delegated ? 'Child thread' : 'Side chat'
}

/**
 * Another thread that the user refers to. Each of its messages stays separate, so none can pass as another one or as a
 * message of this conversation.
 */
export function linkedThread(thread: Thread): ChatMessage[] {
  const speakers = { user: 'The user wrote in that thread:\n', agent: 'The agent wrote in that thread:\n', context: '' }
  return [
    { from: 'context', text: `${LINKED_THREAD_INTRO}${threadTitle(thread)}". Its messages follow.` },
    ...messagesOf(thread.items).map(({ from, text }): ChatMessage => ({ from: 'context', text: speakers[from] + text }))
  ]
}

export function threadReference(thread: Thread): string {
  return `[${threadTitle(thread).replace(/[[\]\\]/g, '')}](carbonide://thread/${thread.id})`
}

/** Takes the references to known threads out of a text. Any other text stays as it is. */
export function takeReferences(
  text: string,
  find: (id: string) => Thread | undefined
): { text: string; threads: ThreadLink[] } {
  const threads: ThreadLink[] = []
  const rest = text.replace(/\[[^[\]\n]*\]\(carbonide:\/\/thread\/([\w-]+)\)/g, (reference, id: string) => {
    const thread = find(id)
    if (!thread) {
      return reference
    }
    threads.push({ id, title: threadTitle(thread) })
    return ''
  })
  return { text: threads.length > 0 ? rest.trim() : text, threads }
}

/** The question of a `/side` or `/btw` message, which can be empty. Null for every other message. */
export function sideCommand(text: string): string | null {
  return /^\/(?:side|btw)(?:\s+([\s\S]*))?$/.exec(text.trim())?.map((part) => part ?? '')[1] ?? null
}

export function fileName(path: string): string {
  return path.split(/[\\/]/).at(-1) || path
}

export function attachmentOf(path: string): { kind: 'image' | 'file'; path: string } {
  return { kind: /\.(png|jpe?g|gif|webp)$/i.test(path) ? 'image' : 'file', path }
}
