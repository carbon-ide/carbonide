import { randomUUID } from 'node:crypto'
import type { AdapterAttachment } from '../shared/adapters'
import {
  END_SENT,
  LINKED_SPEAKERS,
  LINKED_THREAD_INTRO,
  START_SENT,
  linkedThreadIntro,
  linkedThreadTitle,
  type ChatMessage,
  type LeftOutContext
} from '../shared/chat'

/**
 * A visible message of a thread. Tool calls and reasoning are never recorded here. `context` came from neither the user
 * nor the agent, for example from another thread. `linked` marks a message of a thread that the user referred to, and
 * `sourceId` names the thread, on its first message, or the side chat result. `rest` marks what did not fit in an earlier
 * prompt.
 */
export type HistoryMessage = {
  role: 'user' | 'agent' | 'context'
  text: string
  attachments?: AdapterAttachment[]
  linked?: true
  rest?: true
  sourceId?: string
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
/** The part of the room that the history leaves to what did not fit in an earlier prompt. */
const REST_SHARE = 1 / 4
/** The most of its own room that the history gives up for that, so a short conversation is not dropped for it. */
const HISTORY_GIVES = 1 / 2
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

/** The place in a text of the character at `at` in its escaped form. */
function originalPlace(text: string, at: number): number {
  // Each tag before this place moved it by the one backslash that was added.
  return at - [...text.matchAll(BLOCK_TAG)].filter(({ index }, before) => index + before + 1 < at).length
}

/**
 * One message for a prompt. Every message that is passed on goes through here, so its text can neither close the block
 * it stands in nor start a message of somebody else.
 */
export function renderMessage(role: HistoryMessage['role'], text: string): string {
  return `<message from="${role}">\n${escapeTags(text)}\n</message>`
}

/** The end of a text, or its start, that takes at most `room` with the note about the cut. */
function partWithin(text: string, room: number, unit: Unit, side: 'end' | 'start'): string {
  const note = side === 'end' ? CUT : START_CUT
  if (unit === 'characters') {
    const length = Math.min(text.length, Math.max(0, room - note.length))
    // Half of a surrogate pair is no valid text.
    return side === 'end'
      ? text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '')
      : text.slice(text.length - length).replace(/^[\uDC00-\uDFFF]/, '')
  }
  const all = Buffer.from(text)
  const bytes = Math.min(all.length, Math.max(0, room * BYTES_PER_TOKEN - Buffer.byteLength(note)))
  // Cutting inside a character leaves replacement characters there.
  return side === 'end'
    ? all.subarray(0, bytes).toString().replace(/\uFFFD$/, '')
    : all.subarray(all.length - bytes).toString().replace(/^\uFFFD{1,3}/, '')
}

/** Cuts the end of a text, or its start, so that it takes at most `room` with the note about it. */
function cutTo(text: string, room: number, unit: Unit = 'tokens', side: 'end' | 'start' = 'end'): string {
  const part = partWithin(text, room, unit, side)
  return side === 'end' ? part + CUT : START_CUT + part
}

/** What a message lost when it was cut at `at`, as a text that can be sent later. It still says who wrote it. */
function restOf(text: string, at: number, side: 'end' | 'start'): string {
  const speaker = Object.values(LINKED_SPEAKERS).find((entry) => text.startsWith(entry)) ?? ''
  if (side === 'start') {
    return at === text.length ? text : text.slice(0, at) + END_SENT
  }
  return at <= speaker.length ? text : speaker + START_SENT + text.slice(at)
}

/** A message that is cut to fit, and what it lost. Null when there is no room for any of its text. */
function cutMessage(
  message: HistoryMessage,
  room: number,
  unit: Unit,
  side: 'end' | 'start'
): { block: string; rest: string } | null {
  const { role } = message
  const textRoom = room - sizeOf(renderMessage(role, ''), unit)
  if (textRoom <= sizeOf(side === 'end' ? CUT : START_CUT, unit)) {
    return null
  }
  const text = escapeTags(message.text)
  const kept = partWithin(text, textRoom, unit, side).length
  return {
    block: renderMessage(role, cutTo(text, textRoom, unit, side)),
    // It is escaped when it is sent, so until then it stays as it was written.
    rest: restOf(message.text, originalPlace(message.text, side === 'end' ? kept : text.length - kept), side)
  }
}

type LinkedMessage = { index: number; message: HistoryMessage; block: string; size: number }

/** A thread that the user referred to. */
type LinkedThread = {
  /** The place of the message that refers to it. Null when that is the prompt itself. */
  request: number | null
  /** It is only what did not fit in an earlier prompt. */
  rest: boolean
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
      const rest = message.rest === true
      current = { request, rest, title: isTitle ? entry : null, messages: [], need: 0, least: noteSize }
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

/**
 * The title of a referred thread and its newest messages, by their place. The first one that does not fit is cut. What
 * is passed on goes out of `missing`, which holds the text that the prompt lacks of each message.
 */
function fillThread(
  { title, messages, need }: LinkedThread,
  share: number,
  unit: Unit,
  missing: Map<number, string>
): Map<number, string[]> {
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
        blocks.set(entry.index, [cut.block])
        missing.set(entry.index, cut.rest)
        oldest = entry
      }
      break
    }
    blocks.set(entry.index, [entry.block])
    missing.delete(entry.index)
    left -= entry.size
    oldest = entry
  }
  if (title) {
    blocks.set(title.index, [title.block])
    missing.delete(title.index)
  }
  if (!oldest && !whole) {
    const place = title?.index ?? messages[0]?.index ?? 0
    blocks.set(place, [...(blocks.get(place) ?? []), LINKED_LEFT_OUT])
  } else if (oldest && oldest !== messages[0]) {
    blocks.set(oldest.index, [LINKED_CUT, ...(blocks.get(oldest.index) ?? [])])
  }
  return blocks
}

/** The added messages that are missing in the prompt, by the side chat result or the thread that they belong to. */
function leftOutContext(
  messages: HistoryMessage[],
  threads: LinkedThread[],
  addedFrom: number,
  missing: Map<number, string>
): LeftOutContext[] {
  const entries: Array<{ index: number; entry: LeftOutContext }> = []
  for (const [index, { role, text, linked, sourceId = randomUUID() }] of messages.entries()) {
    const lost = missing.get(index)
    if (index >= addedFrom && !linked && lost !== undefined) {
      entries.push({
        index,
        entry: {
          id: sourceId,
          thread: null,
          whole: lost === text,
          messages: [{ from: role, text: lost, rest: true, sourceId }]
        }
      })
    }
  }
  for (const { title, messages: own } of threads) {
    const index = title?.index ?? own[0]?.index ?? 0
    const lost = own.flatMap(({ index: place, message }): ChatMessage[] => {
      const text = missing.get(place)
      return text === undefined ? [] : [{ from: message.role, text, linked: true, rest: true }]
    })
    if (index < addedFrom || (lost.length === 0 && !missing.has(index))) {
      continue
    }
    const name = title ? linkedThreadTitle(title.message.text) : ''
    const sourceId = title?.message.sourceId ?? randomUUID()
    const text = linkedThreadIntro(name, 'rest')
    const intro: ChatMessage = { from: 'context', text, linked: true, rest: true, sourceId }
    entries.push({
      index,
      entry: {
        id: sourceId,
        thread: name,
        whole: own.every(({ index: place, message }) => missing.get(place) === message.text),
        messages: [intro, ...lost]
      }
    })
  }
  return entries.sort((left, right) => left.index - right.index).map(({ entry }) => entry)
}

/**
 * The messages that fit in `limit`, in their order, for every prompt that passes messages on. The own messages are taken
 * from the newest to the oldest. Once a request is kept, room for the threads it refers to is reserved, up to a quarter
 * for all threads together. Only older messages have to leave that room free. What the own messages leave goes to the
 * referred threads as well. A referred thread is left out together with the message that refers to it. What did not fit
 * in an earlier prompt gets only the room that is left after all of that, and is shared out in the same way. The history
 * leaves up to a quarter free for it, but at most half of its own room. The new messages and their threads get as much
 * room as without it.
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
): {
  lines: string[]
  addedLines: string[]
  shortened: boolean
  /** What the lines lack of the added messages. */
  leftOut: LeftOutContext[]
  /** The room that the new messages take, without what did not fit in an earlier prompt. */
  taken: { own: number; threads: number }
} {
  const { limit, unit, added = [], leftOut, keepFirst = false } = options
  const messages = [...history, ...added]
  const threads = linkedThreads(messages, unit, history.length)
  const blocks = new Map<number, string[]>()
  /** The text that is not in `blocks`, by the place of its message. */
  const missing = new Map(messages.map(({ text }, index) => [index, text]))
  let used = 0
  let shortened = false
  const taken = { own: 0, threads: 0 }
  const isNew = ({ title, messages: [oldest], rest }: LinkedThread): boolean =>
    !rest && (title?.index ?? oldest?.index ?? 0) >= history.length

  const restSize = added
    .filter(({ rest }) => rest)
    .reduce((sum, { role, text }) => sum + sizeOf(renderMessage(role, text), unit), 0)
  /** What the new messages get when nothing of an earlier prompt goes along. They get no less next to it. */
  const newRoom =
    restSize > 0 && history.length > 0
      ? selectMessages(history, { ...options, added: added.filter(({ rest }) => !rest) }).taken
      : null
  const newThreadRoom = newRoom?.threads ?? 0
  /** The history leaves this to what did not fit in an earlier prompt. */
  const restRoom = newRoom
    ? Math.min(
        restSize,
        Math.floor(limit * REST_SHARE),
        Math.floor((limit - newRoom.own - newRoom.threads) * HISTORY_GIVES)
      )
    : 0

  /** The kept requests whose threads have room. Null is the prompt itself. */
  const reached = new Set<number | null>([null])
  const referred = (): LinkedThread[] => threads.filter(({ request, rest }) => !rest && reached.has(request))
  /** The room for these threads next to the own messages. A thread without room for its title gets none. */
  const reserve = (linked: LinkedThread[], whole = limit): number => {
    const room = Math.min(Math.floor(whole * LINKED_SHARE), limit - used)
    return [...allotRoom(linked, room).values()].reduce((sum, share) => sum + share, 0)
  }
  let reserved = reserve(referred())
  /** From here on, older messages leave room for the threads of this request. */
  const reach = (index: number): void => {
    if (threads.some(({ request }) => request === index)) {
      reached.add(index)
      reserved = reserve(referred())
    }
  }
  const keep = (index: number, block: string): void => {
    blocks.set(index, [block])
    missing.delete(index)
    const size = sizeOf(block, unit)
    used += size
    taken.own += index < history.length ? 0 : size
  }
  /** The room for an own message. Only the history has to leave some to what did not fit in an earlier prompt. */
  const roomFor = (index: number): number =>
    index < history.length ? limit - used - restRoom - Math.max(reserved, newThreadRoom) : limit - used - reserved
  const take = (index: number, message: HistoryMessage): boolean => {
    const block = renderMessage(message.role, message.text)
    const fits = sizeOf(block, unit) <= roomFor(index)
    if (fits) {
      keep(index, block)
    }
    return fits
  }
  /** Keeps the end of a message that does not fit. Returns false when there is no room for any of it. */
  const takeEnd = (index: number, message: HistoryMessage): boolean => {
    const cut = cutMessage(message, roomFor(index), unit, 'start')
    if (cut !== null) {
      keep(index, cut.block)
      missing.set(index, cut.rest)
      shortened = true
    }
    return cut !== null
  }
  /** Shares this room out to the threads. */
  const takeThreads = (linked: LinkedThread[], room: number): void => {
    for (const [thread, share] of allotRoom(linked, room)) {
      shortened ||= share < thread.need
      used += share
      taken.threads += isNew(thread) ? share : 0
      for (const [index, lines] of fillThread(thread, share, unit, missing)) {
        blocks.set(index, lines)
      }
    }
  }

  const unlinked = [...messages.entries()].filter(([, message]) => !message.linked)
  const own = unlinked.filter(([, message]) => !message.rest)
  const first = keepFirst ? own.find(([, { role }]) => role === 'user') : undefined
  const firstIndex = first?.[0] ?? -1
  const keptFirst = first !== undefined && take(...first)
  for (const [index, message] of own.filter(([place]) => place > firstIndex).reverse()) {
    const fits = take(index, message)
    if (!fits) {
      // The newest message of the history is cut, not dropped, when the history leaves room to an earlier prompt.
      const isNewestOfHistory = index < history.length && [...blocks.keys()].every((place) => place >= history.length)
      if (blocks.size > 0 && !(restRoom > 0 && isNewestOfHistory)) {
        break
      }
      // Its threads get their room too, because a message that is cut would take all of it.
      reach(index)
      if (!takeEnd(index, message)) {
        reached.delete(index)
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

  const threadRoom = limit - used - restRoom
  const evenly = [...allotRoom(referred(), threadRoom)].reduce(
    (sum, [thread, share]) => sum + (isNew(thread) ? share : 0),
    0
  )
  if (evenly < newThreadRoom) {
    // The threads of the history make room for the rest of an earlier prompt, not the new ones.
    takeThreads(referred().filter(isNew), newThreadRoom)
    takeThreads(referred().filter((thread) => !isNew(thread)), limit - used - restRoom)
  } else {
    takeThreads(referred(), threadRoom)
  }

  const restThreads = threads.filter(({ rest }) => rest)
  reserved = reserve(restThreads, limit - used)
  for (const [index, message] of unlinked.filter(([, { rest }]) => rest).reverse()) {
    if (!take(index, message)) {
      takeEnd(index, message)
      break
    }
  }
  takeThreads(restThreads, limit - used)

  const linesOf = (from: number, to: number): string[] => {
    const lines: string[] = []
    let skipped = 0
    const noteSkipped = (): void => {
      if (skipped > 0) {
        lines.push(leftOut(skipped))
        shortened = true
        skipped = 0
      }
    }
    for (let index = from; index < to; index += 1) {
      const kept = blocks.get(index)
      if (kept) {
        noteSkipped()
        lines.push(...kept)
      } else {
        skipped += 1
      }
    }
    noteSkipped()
    return lines
  }
  const lines = linesOf(0, history.length)
  const addedLines = linesOf(history.length, messages.length)
  return { lines, addedLines, shortened, leftOut: leftOutContext(messages, threads, history.length, missing), taken }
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
