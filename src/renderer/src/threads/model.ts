import {
  LINKED_SPEAKERS,
  PROVIDER_LABELS,
  linkedThreadIntro,
  type ChatMessage,
  type ModelChoice
} from '../../../shared/chat'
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
import { visualMessage } from '../../../shared/visual'
import { draftOf, filesOf, isEmptyDraft as isEmptyMessage, quoted } from '../draft'

export type ThreadStatus = 'working' | 'approval' | 'input' | 'idle' | 'limited' | 'unread'

export const STATUS_LABELS: Record<ThreadStatus, string> = {
  working: 'Working',
  approval: 'Needs approval',
  input: 'Needs input',
  idle: 'Idle',
  limited: 'Limited',
  unread: 'Unread result'
}

/** The archive is not one of the groups that the user works with, so it is the last one. */
export const SECTIONS = ['Pinned', 'Working', 'Done', 'Snoozed', 'Archived'] as const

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

export function choiceFields(
  choice: ModelChoice | null
): Pick<Thread, 'provider' | 'model' | 'effort' | 'serviceTier'> {
  const { provider = null, model = null, effort, serviceTier } = choice ?? {}
  return { provider, model, effort, serviceTier }
}

export function withChoice(thread: Thread, choice: ModelChoice | null): Thread {
  return { ...thread, ...choiceFields(choice) }
}

/**
 * An unused draft as a new thread, so the preferences decide about its model and its permission mode again. The notes of
 * commands and what is left of a side chat go away too. One that went back to before its first message does not keep the
 * run, which can still have the edits of that conversation.
 */
export function renewDraft(thread: Thread): Thread {
  return {
    ...withChoice(thread, null),
    mode: undefined,
    context: [],
    items: [],
    forkOf: undefined,
    runId: null,
    branch: null
  }
}

/** A message that started a turn. */
export function isPrompt(item: ThreadItem): item is ThreadText {
  return item.kind === 'user' && !item.asked
}

/** Something that the agent wrote for the user to read, except a question that it asked. */
export function isReply(item: ThreadItem): item is ThreadText {
  return (item.kind === 'agent' || item.kind === 'plan') && !item.asked
}

const WORK: ThreadItem['kind'][] = ['agent', 'reasoning', 'plan', 'media', 'visual', 'tool', 'subagent']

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

/**
 * Once the agent began to work in the turn, `sentRest` is done. When the turn ends before that, it is offered as before
 * the message again, in place of the parts of it that did not fit. What did not go with the message stays. The items
 * alone do not show `began`, because a question or a step of a plan adds none.
 */
export function settleRest(thread: Thread, began: boolean): Thread {
  const { sentRest, leftOut, running } = thread
  if (!sentRest || (running && !began)) {
    return thread
  }
  const settled = { ...thread, sentRest: undefined }
  if (began) {
    return settled
  }
  const others = (leftOut ?? []).filter(({ id }) => !sentRest.some((entry) => entry.id === id))
  return { ...settled, leftOut: [...sentRest, ...others] }
}

/**
 * Nothing says if the agent got the message of the last turn, so only the Send again of that message sends it once more.
 * A message with a `messageId` joined a running turn, and the thread can go on with that turn.
 */
export function awaitsResend({ items }: Thread): boolean {
  const last = items.filter(isPrompt).findLast((item) => !(item.messageId && item.delivery === 'unknown'))
  return last?.delivery === 'unknown'
}

/** The next message goes to the provider whose limit was reached, so its reset is what the thread waits for. */
export function canResumeAtReset(thread: Thread): boolean {
  const { limit, provider } = thread
  return limit !== null && (limit.provider ?? null) === provider && !awaitsResend(thread)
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

/** `unfinished` is a thread whose work goes on, also when that waits for the user or for the reset of a limit. */
export function threadSection(thread: Thread, unfinished: boolean): ThreadSection {
  if (thread.archivedAt !== null) {
    return 'Archived'
  }
  if (thread.snoozedUntil !== null) {
    return 'Snoozed'
  }
  if (thread.settledAt !== null) {
    return 'Done'
  }
  if (thread.pinned !== null) {
    return 'Pinned'
  }
  return unfinished ? 'Working' : 'Done'
}

/** The order inside a section: pinned threads as the user arranged them, the others with the newest first. */
export function compareThreads(left: Thread, right: Thread): number {
  if (left.pinned !== null && right.pinned !== null) {
    return left.pinned - right.pinned
  }
  return right.activeAt - left.activeAt
}

function itemMatch(item: { text: string }, needle: string): string | null {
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
      item.kind === 'user' ||
      item.kind === 'agent' ||
      item.kind === 'plan' ||
      item.kind === 'side' ||
      item.kind === 'visual'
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
export function canSendDraft(draft: ThreadDraft): boolean {
  return !isEmptyMessage(draftOf(draft)) || (draft.comments ?? []).length > 0
}

/** A text with the review comments after it. */
export function withComments(text: string, comments: ReviewComment[] = []): string {
  return comments.length > 0
    ? [text.trimEnd(), 'Review comments:', ...comments.map(commentText)].filter(Boolean).join('\n\n')
    : text
}

/**
 * The text of a draft. The passage it asks about comes first, then the plans that it cites. The review comments follow
 * what the user typed.
 */
export function draftPrompt(draft: Pick<ThreadDraft, 'text' | 'quote' | 'citations' | 'comments'>): string {
  const text = withComments(quoted(draft.citations ?? [], draft.text), draft.comments)
  return draft.quote === null ? text : `${PASSAGE_INTRO}\n${quoted([draft.quote], text)}`
}

const MESSAGES: ThreadItem['kind'][] = ['user', 'agent', 'plan', 'side']

/**
 * Names the messages of a thread that was saved before they had ids. The names are the same each time that the file is
 * read, so they also fit a fork that was saved since then.
 */
export function withMessageIds(thread: Thread): Thread {
  const isUnnamed = (item: ThreadItem): boolean => MESSAGES.includes(item.kind) && !('id' in item)
  return thread.items.some(isUnnamed)
    ? {
        ...thread,
        items: thread.items.map((item, index) => (isUnnamed(item) ? { ...item, id: `${thread.id}:${index}` } : item))
      }
    : thread
}

/** The messages of a transcript, for an agent that was not there. The rest of the items are for the user only. */
export function messagesOf(items: ThreadItem[]): ChatMessage[] {
  return items.flatMap((item): ChatMessage[] => {
    const named = 'id' in item && item.id !== undefined ? { id: item.id } : {}
    if (item.kind === 'user') {
      const files = filesOf(item.files, item.attached)
        .map(({ kind, path }) => `\nAttached ${kind === 'folder' ? 'folder' : 'file'}: ${path}`)
        .join('')
      const threads = (item.threads ?? []).map(({ title }) => `\nReferred to the thread "${title}"`).join('')
      const context = (item.chips ?? []).map(({ text }) => (text ? `\n\n${text}` : '')).join('')
      return [{ from: 'user', text: item.text + files + threads + context, ...named }]
    }
    if (item.kind === 'agent' || item.kind === 'plan') {
      return [{ from: 'agent', text: item.text, ...named }]
    }
    if (item.kind === 'visual') {
      return [{ from: 'agent', text: visualMessage(item.text) }]
    }
    return item.kind === 'side' ? [{ ...sideResult(item.text, item.delegated), ...named }] : []
  })
}

/** Everything that was said in a thread, with the threads that the user referred to. */
function allMessages({ context, items }: Pick<Thread, 'context' | 'items'>): ChatMessage[] {
  return [
    ...context,
    ...items.flatMap((item) => [
      ...messagesOf([item]),
      ...('linked' in item ? (item.linked ?? []) : []).map((message): ChatMessage => ({ ...message, linked: true }))
    ])
  ]
}

/**
 * The messages of a thread for its own next session, which also has to know the threads that the user referred to. A
 * message that started a turn is left out when the agent may not have got it, because only the user can send it again.
 * One that joined a running turn stays, because the agent may have followed it in what it wrote next. One that was sent
 * again is in the transcript a second time.
 */
export function historyOf({ context, items }: Thread): ChatMessage[] {
  const isLeftOut = (item: ThreadItem): boolean =>
    item.kind === 'user' && (item.delivery === 'resent' || (item.delivery === 'unknown' && !item.messageId))
  return allMessages({ context, items: items.filter((item) => !isLeftOut(item)) })
}

export function sideResult(text: string, delegated?: true): ChatMessage {
  const source = delegated ? 'child thread' : 'side chat'
  return { from: 'context', text: `The user added this result of a ${source}:\n${text}` }
}

/** What a thread that belongs to another one is called. */
export function sideName({ delegated }: Pick<Thread, 'delegated'>): string {
  return delegated ? 'Child thread' : 'Side chat'
}

/** The thread is a side chat or a fork of the one with this id, or of a thread that goes on from that one. */
export function goesOnFrom(
  { parentId, forkOf }: Thread,
  id: string,
  find: (id: string) => Thread | undefined,
  seen: string[] = []
): boolean {
  // The links come from saved files, so they could form a circle.
  return [parentId, forkOf?.id].some((from) => {
    if (!from || seen.includes(from)) {
      return false
    }
    const source = find(from)
    return from === id || (source !== undefined && goesOnFrom(source, id, find, [...seen, from]))
  })
}

/**
 * Another thread that the user refers to. Each of its messages stays separate, so none can pass as another one or as a
 * message of this conversation. The conversation that it goes on from comes along, except the messages that `reader` has.
 * The threads that it refers to do not.
 */
export function linkedThread(thread: Thread, reader: Thread | null = null): ChatMessage[] {
  const speakers = { ...LINKED_SPEAKERS, context: '' }
  // What the history of the reader leaves out counts too, so it cannot come back through a copy in `thread`.
  const read = reader ? allMessages(reader) : []
  const known = new Set(read.flatMap(({ id }) => id ?? []))
  // A context that was saved before messages had ids can only be compared by its text. It can also come from a thread
  // in between, which the reader does not have.
  const context = thread.context.filter(
    ({ id, from, text }) => id !== undefined || !read.some((message) => message.from === from && message.text === text)
  )
  return [
    { from: 'context', text: linkedThreadIntro(threadTitle(thread)), sourceId: thread.id },
    ...historyOf({ ...thread, context })
      .filter(({ id, linked }) => !linked && (id === undefined || !known.has(id)))
      .map(({ from, text }): ChatMessage => ({ from: 'context', text: speakers[from] + text }))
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
  // The spaces after a reference go with it. Those before it can be the indentation of the line, or keep two words apart.
  const rest = text.replace(/\[[^[\]\n]*\]\(carbonide:\/\/thread\/([\w-]+)\)[^\S\r\n]*/g, (reference, id: string) => {
    const thread = find(id)
    if (!thread) {
      return reference
    }
    if (!threads.some((link) => link.id === id)) {
      threads.push({ id, title: threadTitle(thread) })
    }
    return ''
  })
  // Spaces at the start of a line can be Markdown or code, so only empty lines go there.
  return { text: threads.length > 0 ? rest.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd() : text, threads }
}

/** The question of a `/side` or `/btw` message, which can be empty. Null for every other message. */
export function sideCommand(text: string): string | null {
  return /^\/(?:side|btw)(?:\s+([\s\S]*))?$/.exec(text.trim())?.map((part) => part ?? '')[1] ?? null
}

export function fileName(path: string): string {
  return path.split(/[\\/]/).at(-1) || path
}