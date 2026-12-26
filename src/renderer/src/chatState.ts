import type { AdapterEvent, AdapterUsagePause } from '../../shared/adapters'
import { MAX_ANSWER_FILES } from '../../shared/chat'
import type { ThreadItem, ThreadSubagent, ThreadText, ThreadTool } from '../../shared/threads'

export type ChatTool = ThreadTool

export type ChatSubagent = ThreadSubagent

export type ChatText = ThreadText

export type ChatItem = ThreadItem

export type ChatAsk = Extract<AdapterEvent, { type: 'permission' | 'question' }>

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
  /** What the user sent for the current or last turn. */
  prompt: string
  /** The request that `prompt` goes on with. Null when the prompt is a request of its own. */
  original: string | null
  /** The agent did something in this turn, so its conversation has the prompt. */
  began: boolean
  /** Replies to an approval in this turn that did not reach the agent. */
  unsent: string[]
  /** The step of the agent's own plan that it works on. */
  step: string | null
  /** How the last turn ended. Null while one runs, and before the first. */
  outcome: 'completed' | 'cancelled' | 'error' | null
  /** What to send to go on after a turn that ended early, or that did not take a reply of the user. */
  recovery: { prompt: string; original: string | null; pause: AdapterUsagePause | null } | null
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
  prompt: '',
  original: null,
  began: false,
  unsent: [],
  step: null,
  outcome: null,
  recovery: null,
  context: null
}

export const CONTINUE_PROMPT = 'Continue where you stopped.'

/** The host already limits each event. Many of them together could still grow without an end. */
const MAX_OUTPUT = 100_000

export function withItem(state: ChatState, item: ChatItem): ChatState {
  return { ...state, items: [...state.items, item], split: true }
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

export function startTurn(state: ChatState, prompt: string, original: string | null = null): ChatState {
  return {
    ...withItem(state, { kind: 'user', text: prompt }),
    status: 'running',
    prompt,
    original,
    began: false,
    unsent: [],
    step: null,
    outcome: null,
    recovery: null
  }
}

/** Everything that the user asked for in the turn, also when it went on with an earlier one. */
function requestOf({ prompt, original }: ChatState): string {
  if (original === null) {
    return prompt
  }
  return prompt === CONTINUE_PROMPT ? original : `${original}\n\n${prompt}`
}

/** Calls and subagents that still ran when their turn ended get no result any more. */
export function stopCalls(items: ChatItem[]): ChatItem[] {
  return items.map((item) =>
    (item.kind === 'tool' || item.kind === 'subagent') && item.status === 'running'
      ? { ...item, status: 'stopped' }
      : item
  )
}

export function endTurn(
  state: ChatState,
  outcome: ChatState['outcome'],
  pause: AdapterUsagePause | null = null
): ChatState {
  // A turn that the user did not stop can be cut off too, for example when the project folder goes missing.
  const cutOff = outcome === 'error' || (outcome === 'cancelled' && state.status === 'running')
  const unsent = state.unsent.join('\n\n')
  const again = !unsent && !state.began
  const prompt = again ? state.prompt : unsent || CONTINUE_PROMPT
  const original = again ? state.original : requestOf(state)
  return {
    ...state,
    items: stopCalls(state.items),
    asks: [],
    files: {},
    sentFiles: {},
    tooManyFiles: null,
    status: 'idle',
    split: true,
    step: null,
    outcome,
    recovery: cutOff || (unsent && outcome === 'completed') ? { prompt, original, pause } : null
  }
}

export function refuseTurn(state: ChatState, error: string): ChatState {
  const outcome = state.status === 'stopping' ? 'cancelled' : 'error'
  return withItem(endTurn(state, outcome), { kind: 'error', text: error })
}

export function applyChatEvent(current: ChatState, event: AdapterEvent): ChatState {
  if (event.type === 'warning') {
    const noted = withItem(current, { kind: 'note', text: event.message })
    return event.unsent ? { ...noted, unsent: [...noted.unsent, event.unsent] } : noted
  }
  if (event.type === 'request.resolved') {
    return { ...current, asks: current.asks.filter((ask) => ask.requestId !== event.requestId) }
  }
  if (event.type === 'context-usage') {
    return { ...current, context: event }
  }
  if (event.type === 'session.started') {
    // A new session starts with an empty window.
    return current.context && current.context.sessionId !== event.sessionId ? { ...current, context: null } : current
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
