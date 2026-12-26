import type { AdapterEvent, AdapterUsagePause, AdapterUsageWindow, SubagentStatus } from '../../shared/adapters'
import {
  MAX_ANSWER_FILES,
  type ChatAgentEvent,
  type ChatFile,
  type ChatMessage,
  type ChatTurnEvent
} from '../../shared/chat'
import { EMPTY_DRAFT, toMessage, type ContextChip, type Draft } from './draft'

export type ChatTool = {
  kind: 'tool'
  callId: string | null
  name: string
  target: string | null
  /** The subagent that made the call. */
  subagentId: string | null
  /** `stopped` is a call that still ran when the turn ended. */
  status: 'running' | 'completed' | 'error' | 'stopped'
  output: string
  exitCode: number | null
  diff: string | null
}

export type ChatSubagent = { kind: 'subagent'; id: string; status: SubagentStatus; text: string }

export type ChatText = {
  kind: 'user' | 'agent' | 'reasoning' | 'plan' | 'note' | 'error'
  text: string
  /** What the user sent with the message. */
  files?: ChatFile[]
  chips?: ContextChip[]
  /** Names a message to a running turn, so a later warning can say what became of it. */
  messageId?: string
  /** Set when nothing says if the agent got the message. `resent` is one that the user sent again. */
  delivery?: 'unknown' | 'resent'
}

/** An image or video from the agent. The text is its path. */
export type ChatMedia = { kind: 'media'; text: string }

export type ChatItem = ChatText | ChatMedia | ChatTool | ChatSubagent

export type ChatAsk = Extract<AdapterEvent, { type: 'permission' | 'question' }>

export type QueuedMessage = { id: string; draft: Draft }

/** What the user sent for a turn. */
export type ChatRequest = {
  draft: Draft
  /** The message as the agent gets it. */
  text: string
  /** The request that the message goes on with. Null when it is a request of its own. */
  original: string | null
  /** Set when the turn also gives the agent this goal. */
  goal?: string
}

/** What to send to go on after a turn that ended early, or that did not take a reply of the user. */
export type ChatRecovery = Omit<ChatRequest, 'text'> & { pause: AdapterUsagePause | null }

export type ChatState = {
  items: ChatItem[]
  /** Requests that wait for an answer from the user. */
  asks: ChatAsk[]
  /** The ids of the requests whose answer is on its way to the host. */
  answering: string[]
  /** The files the user added to an answer that is not sent yet, by request id. */
  files: Record<string, string[]>
  /** How many files the sent answers of each set of questions had. */
  sentFiles: Record<string, number>
  /** The question that could not take all the files the user chose. */
  tooManyFiles: string | null
  status: 'idle' | 'running' | 'stopping'
  /** The agent did something between two texts, so the next text is a new message. */
  split: boolean
  /** The message of the current or last turn. Null for work without one, such as compacting. */
  request: ChatRequest | null
  /** The agent did something in this turn, so its conversation has the message. */
  began: boolean
  /** Replies to an approval in this turn that did not reach the agent. */
  unsent: string[]
  /** The step of the agent's own plan that it works on. */
  step: string | null
  /** How the last turn ended. Null while one runs, before the first, and after a goal change without a turn. */
  outcome: 'completed' | 'cancelled' | 'error' | null
  recovery: ChatRecovery | null
  queue: QueuedMessage[]
  /** The queued messages that the host has not taken or refused yet, by id, with their item in the transcript. */
  sending: Array<{ id: string; item: ChatItem }>
  /** The message that starts the running turn, until the host took or refused it. */
  starting: ChatItem | null
  /** Queued messages wait for Resume, because the last turn did not end by itself. */
  paused: boolean
  /**
   * The messages that the user sent now, by id and in the order of the clicks. They are first in the queue in that
   * order. Each one joins the running turn if it can, or starts when that turn ends, also when the queue is paused. A
   * message leaves this list when the agent takes it, its own start fails, or the user removes it or presses Stop.
   */
  urgent: string[]
  /** The running turn was started for a message sent now, so Send now on another message does not stop it. */
  urgentTurn: boolean
  /** The turn that refused to be steered with each message, by message id. The message is not steered into it again. */
  refusedBy: Record<string, string>
  /** The messages that the composer gave to a running turn, by id and in that order, until the agent takes them. */
  steered: string[]
  /** The queued message that is open for editing. It is not sent until that ends. */
  editing: string | null
  /** The agent that answers, once the host named it. */
  agent: Omit<ChatAgentEvent, 'type'> | null
  sessionId: string | null
  /** The running turn, once the host named it. Only a message that names it can join it. */
  turnId: string | null
  /** The folder the agent works in. */
  cwd: string | null
  instructions: string[]
  usage: AdapterUsageWindow[] | null
  goal: { objective: string; status: string | null } | null
  /** The host holds the chat for a goal change without a turn, so messages wait as they do for a turn. */
  changingGoal: boolean
  suggestion: string | null
  /** How full the context window was when the vendor last reported it. */
  context: Extract<AdapterEvent, { type: 'context-usage' }> | null
}

export const EMPTY_CHAT: ChatState = {
  items: [],
  asks: [],
  answering: [],
  files: {},
  sentFiles: {},
  tooManyFiles: null,
  status: 'idle',
  split: false,
  request: null,
  began: false,
  unsent: [],
  step: null,
  outcome: null,
  recovery: null,
  queue: [],
  sending: [],
  starting: null,
  paused: false,
  urgent: [],
  urgentTurn: false,
  refusedBy: {},
  steered: [],
  editing: null,
  agent: null,
  sessionId: null,
  turnId: null,
  cwd: null,
  instructions: [],
  usage: null,
  goal: null,
  changingGoal: false,
  suggestion: null,
  context: null
}

export const CONTINUE_PROMPT = 'Continue where you stopped.'

/** The host already limits each event. Many of them together could still grow without an end. */
const MAX_OUTPUT = 100_000

export function withItem(state: ChatState, item: ChatItem): ChatState {
  return { ...state, items: [...state.items, item], split: true }
}

/** Puts notes about a sent message right below it, also when the agent already answers. */
export function withNotesAfter(state: ChatState, item: ChatItem, notes: string[]): ChatState {
  const added = notes.map((text): ChatItem => ({ kind: 'note', text }))
  return { ...state, items: state.items.flatMap((other) => (other === item ? [other, ...added] : [other])) }
}

/** Nothing says if the agent got this message. Returns null when the transcript does not have it. */
export function markUnknown(state: ChatState, messageId: string): ChatState | null {
  const index = state.items.findLastIndex((item) => item.kind === 'user' && item.messageId === messageId)
  const item = state.items[index]
  return item?.kind === 'user'
    ? { ...state, items: state.items.with(index, { ...item, delivery: item.delivery ?? 'unknown' }) }
    : null
}

function withText(state: ChatState, kind: 'agent' | 'reasoning', text: string): ChatState {
  const last = state.items.at(-1)
  return !state.split && last?.kind === kind
    ? { ...state, items: [...state.items.slice(0, -1), { kind, text: last.text + text }] }
    : { ...withItem(state, { kind, text }), split: false }
}

/** Changes the running call with that id. Returns null when there is none. */
function withRunningTool(state: ChatState, callId: string, change: (tool: ChatTool) => ChatTool): ChatState | null {
  const index = state.items.findLastIndex(
    (item) => item.kind === 'tool' && item.callId === callId && item.status === 'running'
  )
  const tool = state.items[index]
  return tool?.kind === 'tool' ? { ...state, items: state.items.with(index, change(tool)) } : null
}

function withSubagent(state: ChatState, event: Extract<AdapterEvent, { type: 'subagent' }>): ChatState {
  const index = state.items.findLastIndex((item) => item.kind === 'subagent' && item.id === event.subagentId)
  const known = state.items[index]
  const text = event.description ?? (known?.kind === 'subagent' ? known.text : 'Subagent')
  const item: ChatSubagent = { kind: 'subagent', id: event.subagentId, status: event.status, text }
  return known ? { ...state, items: state.items.with(index, item) } : withItem(state, item)
}

export function isSending(state: ChatState, item: ChatItem): boolean {
  return state.sending.some((sent) => sent.item === item)
}

/** The queued message is on its way to the host. */
export function markSending(state: ChatState, id: string, item: ChatItem): ChatState {
  return {
    ...state,
    sending: [...state.sending, { id, item }],
    editing: state.editing === id ? null : state.editing
  }
}

/** The messages with these ids go first, in the order of the ids. */
function idsFirst(queue: QueuedMessage[], ids: string[]): QueuedMessage[] {
  return [
    ...ids.flatMap((first) => queue.filter(({ id }) => id === first)),
    ...queue.filter(({ id }) => !ids.includes(id))
  ]
}

/** A message from the composer can still come back, and then it goes before the rest of the queue. */
export function awaitsSteer({ queue, steered }: ChatState): boolean {
  return steered.some((id) => !queue.some((entry) => entry.id === id))
}

/**
 * Whether a pause stays when new work starts. Without a message that waits, or that can still come back, there is nothing
 * to resume, and a pause would only hold back later messages. `startedId` names the queued message that the work is for.
 */
export function staysPaused(state: ChatState, startedId?: string): boolean {
  return state.paused && (state.queue.some(({ id }) => id !== startedId) || awaitsSteer(state))
}

/** The running turn refused a message from the composer. It goes first, after the messages that were sent now. */
export function queueRefused(state: ChatState, entry: QueuedMessage): ChatState {
  const { queue, steered, urgent } = state
  return { ...state, queue: idsFirst(idsFirst([entry, ...queue], steered), urgent) }
}

export function markUrgent(state: ChatState, id: string): ChatState {
  if (state.urgent.includes(id) || !state.queue.some((entry) => entry.id === id)) {
    return state
  }
  const urgent = [...state.urgent, id]
  return { ...state, queue: idsFirst(state.queue, urgent), urgent }
}

/** A message sent now is on its way. The ones after it wait, because it can come back to its place. */
export function sendsUrgent({ sending, urgent }: ChatState): boolean {
  return sending.some(({ id }) => urgent.includes(id))
}

/** The host refused a queued message, or never got it. It was in the queue all along and is shown there again. */
export function giveBack(state: ChatState, item: ChatItem): ChatState {
  return isSending(state, item)
    ? {
        ...state,
        items: state.items.filter((other) => other !== item),
        sending: state.sending.filter((sent) => sent.item !== item)
      }
    : state
}

/** The host took the message, so it leaves the queue. `steeredId` names one that a running turn took. */
export function taken(state: ChatState, item: ChatItem, steeredId?: string): ChatState {
  const sent = state.sending.find((other) => other.item === item)
  const done = sent?.id ?? steeredId
  return {
    ...state,
    starting: state.starting === item ? null : state.starting,
    queue: sent ? state.queue.filter(({ id }) => id !== sent.id) : state.queue,
    urgent: sent ? state.urgent.filter((id) => id !== sent.id) : state.urgent,
    steered: state.steered.filter((id) => id !== done),
    sending: state.sending.filter((other) => other !== sent)
  }
}

/**
 * Whether the queue waits for Resume after a turn that did not complete. A turn that was stopped for a message sent now
 * changes nothing, so the rest of the queue goes on after that message.
 */
function pausedAfter(state: ChatState): boolean {
  return state.urgent.length > 0 && state.status === 'stopping' ? state.paused : true
}

/** The host refused work without a message, such as compacting. The queue waits as it does after a failed turn. */
export function refuseWork(state: ChatState): ChatState {
  return { ...state, status: 'idle', outcome: 'error', paused: pausedAfter(state) }
}

/** The agent works from now on. Without a request, nothing can be sent again when that fails. */
export function startWork(state: ChatState, request: ChatRequest | null = null): ChatState {
  return {
    ...state,
    status: 'running',
    turnId: null,
    request,
    began: false,
    unsent: [],
    step: null,
    outcome: null,
    recovery: null,
    suggestion: null,
    paused: staysPaused(state)
  }
}

export function wholeText({ prompt, context }: ChatMessage): string {
  return [prompt, context].filter(Boolean).join('\n\n')
}

/** `item` shows the message in the transcript. `queuedId` names the queued message that it comes from. */
export function startTurn(
  current: ChatState,
  item: ChatText,
  { draft, original, goal }: Omit<ChatRequest, 'text'>,
  queuedId?: string
): ChatState {
  const state = queuedId ? markSending(current, queuedId, item) : current
  return {
    ...startWork(withItem(state, item), { draft, text: wholeText(toMessage(draft)), original, goal }),
    starting: item,
    urgentTurn: queuedId !== undefined && state.urgent.includes(queuedId),
    paused: staysPaused(state, queuedId)
  }
}

/** Everything that the user asked for in the turn, also when it went on with an earlier one. */
function requestOf({ draft, text, original }: ChatRequest): string {
  if (original === null) {
    return text
  }
  return draft.text === CONTINUE_PROMPT ? original : `${original}\n\n${text}`
}

function recoveryOf(
  { request, unsent: replies, began, status }: ChatState,
  outcome: ChatState['outcome'],
  pause: AdapterUsagePause | null
): ChatRecovery | null {
  // A turn that the user did not stop can be cut off too, for example when the project folder goes missing.
  const cutOff = outcome === 'error' || (outcome === 'cancelled' && status === 'running')
  const unsent = replies.join('\n\n')
  if (!request || !(cutOff || (unsent && outcome === 'completed'))) {
    return null
  }
  if (!unsent && !began) {
    const { draft, original, goal } = request
    return { draft, original, goal, pause }
  }
  return { draft: { ...EMPTY_DRAFT, text: unsent || CONTINUE_PROMPT }, original: requestOf(request), pause }
}

function endTurn(
  state: ChatState,
  outcome: 'completed' | 'cancelled' | 'error',
  pause: AdapterUsagePause | null = null
): ChatState {
  const recovery = recoveryOf(state, outcome, pause)
  return {
    ...state,
    items: state.items.map((item) =>
      (item.kind === 'tool' || item.kind === 'subagent') && item.status === 'running'
        ? { ...item, status: 'stopped' }
        : item
    ),
    asks: [],
    files: {},
    sentFiles: {},
    tooManyFiles: null,
    status: 'idle',
    split: true,
    step: null,
    outcome,
    recovery,
    turnId: null,
    starting: null,
    changingGoal: false,
    urgentTurn: false,
    // The next message would take away the offer to send a lost reply again, so the queue waits for the user.
    paused: outcome === 'completed' ? state.paused || recovery !== null : pausedAfter(state)
  }
}

/** The host refused the message that started a turn. `queuedId` names the queued message that it comes from. */
export function refuseTurn(current: ChatState, item: ChatItem, error: string, queuedId?: string): ChatState {
  // A message that comes back waits for Resume, unless the turn stopped for one that the user sent now. One that was
  // sent now itself is an ordinary message again, behind the others that were sent now.
  const urgent = current.urgent.filter((other) => other !== queuedId)
  const stoppedForOther = urgent.length > 0 && urgent.length === current.urgent.length
  const returned = isSending(current, item)
  const kept = returned
    ? {
        ...giveBack(current, item),
        queue: idsFirst(current.queue, urgent),
        urgent,
        paused: stoppedForOther ? current.paused : true
      }
    : current
  const queued = current.queue.find(({ id }) => id === queuedId)
  // The queue has the message again, so it is not offered a second time.
  const offered = (state: ChatState): ChatState =>
    returned && state.recovery?.draft === queued?.draft ? { ...state, recovery: null } : state
  // The end of the turn can arrive as an event first. It already said why, and another turn may run by now.
  if (current.starting !== item) {
    return offered(kept)
  }
  const ended = endTurn(kept, current.status === 'stopping' ? 'cancelled' : 'error')
  return {
    ...withItem(offered(ended), { kind: 'error', text: error }),
    paused: pausedAfter(current),
    // Nothing answered yet, so the next turn may choose another agent.
    agent: current.cwd ? current.agent : null
  }
}

export function applyChatEvent(current: ChatState, event: AdapterEvent | ChatAgentEvent | ChatTurnEvent): ChatState {
  if (event.type === 'chat.turn') {
    // An agent with a goal goes on to more turns by itself. Only the first one was started for the message.
    return { ...current, turnId: event.turnId, urgentTurn: current.turnId === null && current.urgentTurn }
  }
  if (event.type === 'chat.agent') {
    const { provider, label, capabilities } = event
    const next = { ...current, agent: { provider, label, capabilities } }
    // The limits and the suggestion came from the agent before this one.
    return current.agent && current.agent.provider !== provider ? { ...next, usage: null, suggestion: null } : next
  }
  if (event.type === 'warning') {
    const marked = event.unknown && event.messageId ? markUnknown(current, event.messageId) : null
    if (marked) {
      return marked
    }
    const noted = withItem(current, { kind: 'note', text: event.message })
    return event.unsent ? { ...noted, unsent: [...noted.unsent, event.unsent] } : noted
  }
  if (event.type === 'request.resolved') {
    return { ...current, asks: current.asks.filter((ask) => ask.requestId !== event.requestId) }
  }
  if (event.type === 'context-usage') {
    return { ...current, context: event }
  }
  if (event.type === 'instructions') {
    return { ...current, instructions: event.files }
  }
  if (event.type === 'usage-limits') {
    return { ...current, usage: event.windows }
  }
  if (event.type === 'goal') {
    if (event.status === 'failed') {
      // The agent refused this goal, so the one from before still counts for pause and resume.
      return current
    }
    return { ...current, goal: event.objective ? { objective: event.objective, status: event.status } : null }
  }
  if (event.type === 'suggestion') {
    return { ...current, suggestion: event.text }
  }
  if (event.type === 'compacted') {
    return withItem(current, { kind: 'note', text: 'The conversation was compacted.' })
  }
  if (event.type === 'session.started') {
    const { sessionId, cwd } = event
    return {
      ...current,
      sessionId,
      cwd,
      // A new session starts with an empty window and without the goal of the one before.
      context: current.context?.sessionId === sessionId ? current.context : null,
      goal: current.sessionId === null || current.sessionId === sessionId ? current.goal : null
    }
  }
  if (event.type === 'session.ended') {
    const ended = endTurn(current, event.reason, event.usagePause ?? null)
    if (event.reason === 'error') {
      return withItem(ended, { kind: 'error', text: event.error ?? 'The agent stopped with an error.' })
    }
    return event.reason === 'cancelled' ? withItem(ended, { kind: 'note', text: 'Stopped.' }) : ended
  }

  const state = { ...current, began: true }
  if (event.type === 'text') {
    return withText(state, 'agent', event.text)
  }
  if (event.type === 'reasoning') {
    return withText(state, 'reasoning', event.text)
  }
  if (event.type === 'media') {
    const last = state.items.at(-1)
    return last?.kind === 'media' && last.text === event.path
      ? state
      : withItem(state, { kind: 'media', text: event.path })
  }
  if (event.type === 'plan') {
    // A plan with steps is a progress update that comes again and again. Without steps, it is for the user to read.
    if (event.explanation && event.steps.length === 0) {
      return withItem(state, { kind: 'plan', text: event.explanation })
    }
    const step = event.steps.find(({ status }) => status === 'in-progress')?.step ?? null
    return { ...state, step, split: true }
  }
  if (event.type === 'permission' || event.type === 'question') {
    return { ...state, asks: [...state.asks, event], split: true }
  }
  if (event.type === 'subagent') {
    return withSubagent(state, event)
  }
  if (event.type === 'tool') {
    const { callId = null, name, target, subagentId = null } = event
    const updated = callId && withRunningTool(state, callId, (tool) => ({ ...tool, name, target }))
    return (
      updated ||
      withItem(state, {
        kind: 'tool',
        callId,
        name,
        target,
        subagentId,
        // Without an id, no result can follow.
        status: callId ? 'running' : 'completed',
        output: '',
        exitCode: null,
        diff: null
      })
    )
  }
  if (event.type === 'tool.output') {
    const append = (tool: ChatTool): ChatTool => ({ ...tool, output: (tool.output + event.text).slice(-MAX_OUTPUT) })
    return withRunningTool(state, event.callId, append) ?? state
  }
  if (event.type === 'tool.ended') {
    const finish = (tool: ChatTool): ChatTool => ({
      ...tool,
      status: event.status,
      output: event.output ?? tool.output,
      exitCode: event.exitCode ?? null,
      diff: event.diff ?? null
    })
    return withRunningTool(state, event.callId, finish) ?? state
  }
  return current
}

/** Null when the ask takes no files. */
function fileSet(ask: ChatAsk): string | null {
  return ask.type === 'question' && ask.files ? (ask.setId ?? ask.requestId) : null
}

/** Adds files to one question. The limit counts every answer of its set, also those that are not sent yet. */
export function addFiles(state: ChatState, requestId: string, paths: string[]): ChatState {
  const ask = state.asks.find((entry) => entry.requestId === requestId)
  const set = ask ? fileSet(ask) : null
  if (set === null || paths.length === 0) {
    return state
  }
  const others = state.asks
    .filter((entry) => entry.requestId !== requestId && fileSet(entry) === set)
    .reduce((count, entry) => count + (state.files[entry.requestId]?.length ?? 0), state.sentFiles[set] ?? 0)
  const files = [...new Set([...(state.files[requestId] ?? []), ...paths])]
  const room = Math.max(0, MAX_ANSWER_FILES - others)
  return {
    ...state,
    files: { ...state.files, [requestId]: files.slice(0, room) },
    tooManyFiles: files.length > room ? requestId : null
  }
}

export function removeFile(state: ChatState, requestId: string, path: string): ChatState {
  const files = (state.files[requestId] ?? []).filter((entry) => entry !== path)
  return { ...state, files: { ...state.files, [requestId]: files }, tooManyFiles: null }
}

/** The host took the answer, so the request and its draft files are done. */
export function finishAsk(state: ChatState, ask: ChatAsk, sent: number): ChatState {
  const { [ask.requestId]: _sent, ...files } = state.files
  const set = fileSet(ask)
  return {
    ...state,
    asks: state.asks.filter((entry) => entry.requestId !== ask.requestId),
    files,
    sentFiles: set && sent > 0 ? { ...state.sentFiles, [set]: (state.sentFiles[set] ?? 0) + sent } : state.sentFiles
  }
}
