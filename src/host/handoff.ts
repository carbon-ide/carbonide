import type { AdapterAttachment } from '../shared/adapters'
import { LINKED_THREAD_INTRO } from '../shared/chat'

/**
 * A visible message of a thread. Tool calls and reasoning are never recorded here. `context` came from neither the user
 * nor the agent, for example from another thread. `linked` marks a message of a thread that the user referred to.
 */
export type HistoryMessage = {
  role: 'user' | 'agent' | 'context'
  text: string
  attachments?: AdapterAttachment[]
  linked?: true
}

export type Handoff = {
  /** What the new session gets before the user's message. */
  text: string
  /** Some history was left out or cut, so the session needs the whole of it to look something up. */
  shortened: boolean
}

/** The most history that a new session gets, also when its window has room for more. */
const MAX_HISTORY_TOKENS = 16_000
/** Room for the vendor's own instructions, the project's instructions and the answer. */
const RESERVED_TOKENS = 24_000
/** For a model that has not reported its window yet. Smaller than the windows that vendors offer today. */
const UNKNOWN_WINDOW_TOKENS = 128_000
const BYTES_PER_TOKEN = 3
/** The first request and each other message get at most this part of the history, so one cannot push out the rest. */
const MAX_MESSAGE_SHARE = 1 / 4
const CUT = '\n[The rest of this message was left out.]'
const START_CUT = '(The start of this message was left out.)\n'
/** The part of the room that is reserved for referred threads. They get more only when it is left over. */
const LINKED_SHARE = 1 / 4
const LINKED_CUT = '(Earlier messages of that referred thread were left out.)'
const LINKED_LEFT_OUT = '(All messages of that referred thread were left out.)'
const DATA_URL = /data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=]+/g

/** Rather too high than too low, because no vendor's tokenizer is available here. */
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN)
}

/** What a limit counts. */
type Unit = 'tokens' | 'characters'

function sizeOf(text: string, unit: Unit): number {
  return unit === 'tokens' ? estimateTokens(text) : text.length
}

/** Whether a session that already holds `usedTokens` can take the prompt in a window of `windowTokens`. */
export function fitsWindow(usedTokens: number, prompt: string, windowTokens = UNKNOWN_WINDOW_TOKENS): boolean {
  return usedTokens + estimateTokens(prompt) + RESERVED_TOKENS <= windowTokens
}

/** What is left of the window next to the whole prompt. */
export function windowRoom(prompt: string, windowTokens = UNKNOWN_WINDOW_TOKENS): number {
  return Math.max(0, windowTokens - RESERVED_TOKENS - estimateTokens(prompt))
}

/** How much history a handoff puts next to the whole prompt. */
export function historyBudget(prompt: string, windowTokens?: number): number {
  return Math.min(MAX_HISTORY_TOKENS, windowRoom(prompt, windowTokens))
}

/** A number of tokens whose text never has more than `length` characters, whatever they are. */
export function tokensWithin(length: number): number {
  return Math.floor(length / BYTES_PER_TOKEN)
}

function withoutAttachments({ text, attachments = [] }: HistoryMessage): string {
  const note = attachments.length > 0 ? `\n[${attachments.length} attached files were not copied.]` : ''
  return text.replace(DATA_URL, '[attached data was not copied]') + note
}

/** The tags around the messages that a prompt passes on, also when they are written a bit differently. */
const BLOCK_TAG = /<(?=\s*\/?\s*(?:message|thread_history|earlier_messages|added_context)\b)/gi

/** Escaping a text again changes nothing. */
function escapeTags(text: string): string {
  return text.replace(BLOCK_TAG, '<\\')
}

/**
 * One message for a prompt. Every message that is passed on goes through here, so its text can neither close the block
 * it stands in nor start a message of somebody else.
 */
export function renderMessage(role: HistoryMessage['role'], text: string): string {
  return `<message from="${role}">\n${escapeTags(text)}\n</message>`
}

/** Cuts the end of a text, or its start, so that it takes at most `room` with the note about it. */
function cutTo(text: string, room: number, unit: Unit = 'tokens', side: 'end' | 'start' = 'end'): string {
  const note = side === 'end' ? CUT : START_CUT
  if (unit === 'characters') {
    const length = Math.min(text.length, Math.max(0, room - note.length))
    // Half of a surrogate pair is no valid text.
    return side === 'end'
      ? text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '') + note
      : note + text.slice(text.length - length).replace(/^[\uDC00-\uDFFF]/, '')
  }
  const all = Buffer.from(text)
  const bytes = Math.min(all.length, Math.max(0, room * BYTES_PER_TOKEN - Buffer.byteLength(note)))
  // Cutting inside a character leaves replacement characters there.
  return side === 'end'
    ? all.subarray(0, bytes).toString().replace(/\uFFFD$/, '') + note
    : note + all.subarray(all.length - bytes).toString().replace(/^\uFFFD{1,3}/, '')
}

/** A message that is cut to fit. Null when there is no room for any of its text. */
function cutMessage({ role, text }: HistoryMessage, room: number, unit: Unit, side: 'end' | 'start'): string | null {
  const textRoom = room - sizeOf(renderMessage(role, ''), unit)
  return textRoom > sizeOf(side === 'end' ? CUT : START_CUT, unit)
    ? renderMessage(role, cutTo(escapeTags(text), textRoom, unit, side))
    : null
}

type LinkedMessage = { index: number; message: HistoryMessage; block: string; size: number }

/** A thread that the user referred to. */
type LinkedThread = {
  /** The place of the message that refers to it. Null when that is the prompt itself. */
  request: number | null
  title: LinkedMessage | null
  messages: LinkedMessage[]
  /** The room for all of it. */
  need: number
  /** The room for its title and the note that the rest was left out. */
  least: number
}

/** From `addedFrom` on, the messages belong to the prompt. */
function linkedThreads(messages: HistoryMessage[], unit: Unit, addedFrom: number): LinkedThread[] {
  const threads: LinkedThread[] = []
  const noteSize = Math.max(sizeOf(LINKED_CUT, unit), sizeOf(LINKED_LEFT_OUT, unit))
  let request: number | null = null
  let current: LinkedThread | null = null
  for (const [index, message] of messages.entries()) {
    if (index === addedFrom) {
      request = null
      current = null
    }
    if (!message.linked) {
      request = message.role === 'user' ? index : request
      current = null
      continue
    }
    const block = renderMessage(message.role, message.text)
    const entry = { index, message, block, size: sizeOf(block, unit) }
    // Every other message of a referred thread starts with who wrote it, so none can pass as a title.
    const isTitle = message.text.startsWith(LINKED_THREAD_INTRO)
    if (!current || isTitle) {
      current = { request, title: isTitle ? entry : null, messages: [], need: 0, least: noteSize }
      threads.push(current)
    }
    if (isTitle) {
      current.least += entry.size
    } else {
      current.messages.push(entry)
    }
    current.need += entry.size
  }
  return threads.map((thread) => ({ ...thread, least: Math.min(thread.least, thread.need) }))
}

/** Even parts of the room. What a thread does not need goes to the others. */
function shareRoom(threads: LinkedThread[], room: number): Map<LinkedThread, number> {
  const shares = new Map<LinkedThread, number>()
  let left = room
  for (const thread of [...threads].sort((a, b) => a.need - b.need)) {
    const share = Math.min(thread.need, Math.floor(left / (threads.length - shares.size)))
    shares.set(thread, share)
    left -= share
  }
  return shares
}

/** The room of each thread. Without room for the title of every thread, the oldest ones get none. */
function allotRoom(threads: LinkedThread[], room: number): Map<LinkedThread, number> {
  let kept = threads
  for (;;) {
    const shares = shareRoom(kept, room)
    const tooSmall = kept.find((thread) => (shares.get(thread) ?? 0) < thread.least)
    if (!tooSmall) {
      return shares
    }
    kept = kept.filter((thread) => thread !== tooSmall)
  }
}

/** The title of a referred thread and its newest messages, by their place. The first one that does not fit is cut. */
function fillThread({ title, messages, need }: LinkedThread, share: number, unit: Unit): Map<number, string[]> {
  const whole = need <= share
  // A message without a line is covered by the note of its thread.
  const blocks = new Map<number, string[]>(messages.map(({ index }) => [index, []]))
  let left = share - (title?.size ?? 0) - (whole ? 0 : sizeOf(LINKED_CUT, unit))
  let oldest: LinkedMessage | null = null
  for (const entry of [...messages].reverse()) {
    if (entry.size > left) {
      // Its end is cut, because its start says who wrote it.
      const cut = cutMessage(entry.message, left, unit, 'end')
      if (cut !== null) {
        blocks.set(entry.index, [cut])
        oldest = entry
      }
      break
    }
    blocks.set(entry.index, [entry.block])
    left -= entry.size
    oldest = entry
  }
  if (title) {
    blocks.set(title.index, [title.block])
  }
  if (!oldest && !whole) {
    const place = title?.index ?? messages[0]?.index ?? 0
    blocks.set(place, [...(blocks.get(place) ?? []), LINKED_LEFT_OUT])
  } else if (oldest && oldest !== messages[0]) {
    blocks.set(oldest.index, [LINKED_CUT, ...(blocks.get(oldest.index) ?? [])])
  }
  return blocks
}

/**
 * The messages that fit in `limit`, in their order, for every prompt that passes messages on. The own messages are taken
 * from the newest to the oldest. Once a request is kept, room for the threads it refers to is reserved, up to a quarter
 * for all threads together. Only older messages have to leave that room free. What the own messages leave goes to the
 * referred threads as well. A referred thread is left out together with the message that refers to it.
 */
export function selectMessages(
  history: HistoryMessage[],
  options: {
    limit: number
    unit: Unit
    /** Messages that are sent with the prompt. They are newer than the history and share the limit with it. */
    added?: HistoryMessage[]
    /** The line that stands where messages were left out. */
    leftOut: (count: number) => string
    /** Keeps the first request also when messages after it are left out. */
    keepFirst?: boolean
  }
): { lines: string[]; addedLines: string[]; shortened: boolean } {
  const { limit, unit, added = [], leftOut, keepFirst = false } = options
  const messages = [...history, ...added]
  const threads = linkedThreads(messages, unit, history.length)
  const blocks = new Map<number, string[]>()
  let used = 0
  let shortened = false

  /** The kept requests whose threads have room. Null is the prompt itself. */
  const reached = new Set<number | null>([null])
  const referred = (): LinkedThread[] => threads.filter(({ request }) => reached.has(request))
  /** The room for the threads of the requests that are reached. A thread without room for its title gets none. */
  const reserve = (): number => {
    const room = Math.min(Math.floor(limit * LINKED_SHARE), limit - used)
    return [...allotRoom(referred(), room).values()].reduce((sum, share) => sum + share, 0)
  }
  let reserved = reserve()
  /** From here on, older messages leave room for the threads of this request. */
  const reach = (index: number): void => {
    if (threads.some(({ request }) => request === index)) {
      reached.add(index)
      reserved = reserve()
    }
  }
  const keep = (index: number, block: string): void => {
    blocks.set(index, [block])
    used += sizeOf(block, unit)
  }
  const take = (index: number, message: HistoryMessage): boolean => {
    const block = renderMessage(message.role, message.text)
    const fits = sizeOf(block, unit) <= limit - used - reserved
    if (fits) {
      keep(index, block)
    }
    return fits
  }

  const own = [...messages.entries()].filter(([, message]) => !message.linked)
  const first = keepFirst ? own.find(([, { role }]) => role === 'user') : undefined
  const firstIndex = first?.[0] ?? -1
  const keptFirst = first !== undefined && take(...first)
  for (const [index, message] of own.filter(([place]) => place > firstIndex).reverse()) {
    const fits = take(index, message)
    if (!fits) {
      if (blocks.size > 0) {
        break
      }
      // Its threads get their room too, because a message that is cut would take all of it.
      reach(index)
      const cut = cutMessage(message, limit - used - reserved, unit, 'start')
      if (cut === null) {
        reached.delete(index)
      } else {
        keep(index, cut)
        shortened = true
      }
      break
    }
    reach(index)
  }
  if (keptFirst) {
    reach(firstIndex)
    // A side result can come before the first request. It takes the room that the other messages leave.
    for (const [index, message] of own.filter(([place]) => place < firstIndex).reverse()) {
      if (!take(index, message)) {
        break
      }
    }
  }

  for (const [thread, share] of allotRoom(referred(), limit - used)) {
    shortened ||= share < thread.need
    for (const [index, lines] of fillThread(thread, share, unit)) {
      blocks.set(index, lines)
    }
  }

  const linesOf = (from: number, to: number): string[] => {
    const lines: string[] = []
    let missing = 0
    const noteMissing = (): void => {
      if (missing > 0) {
        lines.push(leftOut(missing))
        shortened = true
        missing = 0
      }
    }
    for (let index = from; index < to; index += 1) {
      const kept = blocks.get(index)
      if (kept) {
        noteMissing()
        lines.push(...kept)
      } else {
        missing += 1
      }
    }
    noteMissing()
    return lines
  }
  const lines = linesOf(0, history.length)
  const addedLines = linesOf(history.length, messages.length)
  return { lines, addedLines, shortened }
}

/** The whole visible history as text, without attachments. */
export function renderHistory(messages: HistoryMessage[]): string {
  return messages.map((message) => renderMessage(message.role, withoutAttachments(message))).join('\n')
}

/**
 * Selects the first request, as many of the last messages as `budgetTokens` allows, and then what came before the first
 * request. Referred threads get their part as in every other prompt.
 * `historyPath` is where the session can read the rest.
 */
export function buildHandoff(messages: HistoryMessage[], budgetTokens: number, historyPath: string): Handoff {
  const limit = Math.floor(budgetTokens * MAX_MESSAGE_SHARE)
  let cut = false
  const copied = messages.map((message): HistoryMessage => {
    const { role, linked } = message
    const text = withoutAttachments(message)
    if (linked) {
      return { role, text, linked }
    }
    const tooLong = estimateTokens(renderMessage(role, text)) > limit
    cut ||= tooLong
    return { role, text: tooLong ? cutTo(text, limit) : text }
  })
  const selected = selectMessages(copied, {
    limit: budgetTokens,
    unit: 'tokens',
    leftOut: (count) => `[${count} messages were left out here.]`,
    keepFirst: true
  })
  const shortened = cut || selected.shortened
  const lines = [
    '<thread_history>',
    'You continue a thread that another session worked on. The edits that the user kept are in the current folder. These are the visible messages, for context only. They leave out tool output, reasoning and attached files.',
    ...(shortened
      ? [`Some history is missing here. Read ${historyPath} if you need it, or ask the user.`]
      : []),
    ...selected.lines,
    '</thread_history>'
  ]
  return { text: lines.join('\n'), shortened }
}
