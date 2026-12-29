import {
  PERMISSION_MODES,
  PERMISSION_MODE_LABELS,
  isWiderMode,
  type AdapterDescriptor,
  type AdapterProvider,
  type PermissionDecision,
  type PermissionMode
} from '../../shared/adapters'
import { isSentAsImage, type ChatAgent, type ChatCatalog, type ModelChoice } from '../../shared/chat'
import type { ChatAppResult, McpAppAction } from '../../shared/mcp-apps'
import type { ReviewComment, Thread, ThreadLink } from '../../shared/threads'
import type { ChatAsk, ChatState, ChatText } from './chatState'
import { draftModel, filesOf, toMessage, type ContextChip, type Draft } from './draft'
import { providerLabel, sameChoice } from './modelChoice'
import type { PermissionAsk } from './permission'

export type FollowUp = 'queue' | 'steer'

/** Where the user goes after a send: nowhere, to a fresh draft, or to the next thread in the list. */
export type SendMode = 'stay' | 'background' | 'next'

export type ChatReply =
  | { decision: PermissionDecision; feedback?: string }
  | { answer: string; files?: string[] }

/** What the model picker knows about the next message. */
export type ChatTarget = {
  /** Null while no provider is picked, so the host decides. */
  provider: AdapterProvider | null
  /** The agents that can take a message. */
  agents: ChatAgent[]
  /** The models that a message can name for a child thread. */
  models?: DelegateModel[]
}

export type DelegateModel = { provider: AdapterProvider; model: string; label: string }

/** How the user writes a model in a message. */
export function mentionOf({ provider, model }: Pick<DelegateModel, 'provider' | 'model'>): string {
  return `@${provider}/${model}`
}

/** The models that a message names, in the order of the message. */
export function namedModels(text: string, models: DelegateModel[]): ModelChoice[] {
  return models
    .flatMap(({ provider, model }) => {
      const name = mentionOf({ provider, model }).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // A longer name can start with this one, but a sentence can also end after it.
      const at = text.search(new RegExp(`(?<![\\w@/.-])${name}(?![\\w/@[-]|[.:]\\w)`, 'i'))
      return at < 0 ? [] : [{ at, choice: { provider, model } }]
    })
    .sort((left, right) => left.at - right.at)
    .map(({ choice }) => choice)
}

/** The models that fit the name that the user is writing at the end of a message. */
export function suggestedModels(text: string, models: DelegateModel[]): DelegateModel[] {
  const typed = /(?:^|\s)(@\S*)$/.exec(text)?.[1]?.toLowerCase()
  if (typed === undefined) {
    return []
  }
  return models.filter((entry) => {
    const name = mentionOf(entry).toLowerCase()
    return name !== typed && (name.startsWith(typed) || `@${entry.model}`.toLowerCase().startsWith(typed))
  })
}

export const NO_TARGET: ChatTarget = { provider: null, agents: [] }

/** What the next message of a thread goes to. `wanted` is tried in place of the thread's own choice. */
export type PickChoice = (
  thread: { state: Pick<ChatState, 'items'>; choice: ModelChoice | null },
  wanted?: ModelChoice
) => ModelChoice | null

export const EMPTY_CATALOG: ChatCatalog = { files: [], skills: [] }

/** One thread as the rail shows it, with what the user can do in it. */
export type Chat = {
  /** Null while no thread is open. */
  activeId: string | null
  state: ChatState
  /** The model that the user or the host picked for this thread. */
  choice: ModelChoice | null
  /** The choice that was last sent to each provider. */
  sent: NonNullable<Thread['sent']>
  choose: (choice: ModelChoice) => void
  /** The model picker puts its rules here. Without a choice, the host keeps the model of the thread or picks one. */
  pick: { current: PickChoice }
  /** Tells the threads which agent the picker chose, so the modes on screen belong to that agent. */
  follow: (target: ChatTarget) => void
  /** False when the thread can only be read. */
  enabled: boolean
  isSide: boolean
  /** The agent of another thread started this one. */
  delegated: boolean
  /** Stop has something to end: the turn, or the work of a child thread. */
  canStop: boolean
  /** The models that a message can name for a child thread. Empty when the thread cannot start one. */
  delegateModels: DelegateModel[]
  /** The widest mode of a child thread. Undefined for a thread that can use any mode. */
  modeLimit: PermissionMode | undefined
  /** Shows what a subagent did next to the thread. */
  openSubagent: (id: string) => void
  /** Lets every thread of the project start child threads. Null when that cannot be remembered. */
  allowDelegates: (() => void) | null
  /** The agent of the next message. Null until it is known, and while none is ready. */
  agent: ChatAgent | null
  /** Null when the agent offers neither the wanted mode nor Supervised, so the user must choose. */
  mode: PermissionMode | null
  setMode: (mode: PermissionMode) => void
  /** Asks again which agent is ready, when none was. */
  findAgent: () => void
  /** The message that the user is writing, without the passages that it quotes. */
  draft: Draft
  setDraft: (change: (draft: Draft) => Draft) => void
  /** Files for the message are still being read. A message sent now would leave them out. */
  reading: boolean
  /** Counts a read that starts or ends. */
  countReading: (change: 1 | -1) => void
  /** The passage that a side chat asks about. */
  quote: string | null
  dropQuote: () => void
  /** Plan texts that go with the next message. */
  citations: string[]
  cite: (text: string) => void
  uncite: (index: number) => void
  /** Comments on changed or read files that go with the next message. */
  comments: ReviewComment[]
  uncomment: (index: number) => void
  addChip: (chip: ContextChip) => void
  /** Whether something put a part of the message there for the user, who goes on in the text field. True only once. */
  takeFocus: () => boolean
  /** The thread that a reference names. */
  findThread: (id: string) => Thread | undefined
  openThread: (id: string) => void
  /** Copies the conversation up to and including one reply into a new thread. */
  fork: (itemIndex: number) => void
  /** Goes back to before a message, which returns to the draft. Resolves to true when that worked. */
  rewind: (itemIndex: number, revertFiles: boolean) => Promise<boolean>
  /** The project of the threads. */
  root: string | null
  /**
   * Sends the draft in this thread, or hands it to the running turn as `followUp` says, and starts a new thread with it
   * for each of the other models. A question for a side chat goes there instead.
   */
  sendToEach: (followUp: FollowUp, picked: ModelChoice | null, others: ModelChoice[], mode?: SendMode) => void
  /** The running turn can take this message. */
  canSteer: (draft: Draft) => boolean
  /** The agent that would get a new goal with this draft supports goals, or is not known yet. */
  takesGoal: (draft: Draft) => boolean
  /** What the user must know about the mode in which the agent of this draft would run, or null. */
  cautionFor: (draft: Draft) => string | null
  sendNow: (id: string) => void
  /** Sends a message of the transcript again, for which it is not known if the agent got it. */
  resend: (item: ChatText) => void
  /** Opens a queued message for editing, and saves the one that was open. Null closes the open one without saving it. */
  editQueued: (id: string | null) => void
  /** Changes the text of the message that is open for editing. */
  typeQueued: (text: string) => void
  /** Saves the message that is open for editing. */
  saveQueued: () => void
  removeQueued: (id: string) => void
  resume: () => void
  stop: () => void
  answer: (ask: ChatAsk, reply: ChatReply) => void
  /** Allows a request now, and the very same one later in the thread. */
  alwaysAllow: (ask: PermissionAsk) => void
  /** Does what the page of an MCP server asks for, after the user allowed it where that is needed. */
  useApp: (server: string, action: McpAppAction) => Promise<ChatAppResult>
  /** Declines a request with this draft, which gets the skills that it names. What the host took leaves the composer. */
  decline: (ask: ChatAsk, draft: Draft) => void
  attach: (ask: ChatAsk) => void
  detach: (ask: ChatAsk, path: string) => void
  compact: () => void
  /**
   * A null objective clears the goal. `paused` changes the current goal, and without it a new one is set. Returns true
   * when that started a turn, which took the files and chips of the draft.
   */
  setGoal: (objective: string | null, paused?: boolean, draft?: Draft) => boolean
  /** Opens an empty thread with this draft. A fork keeps the model, and its agent gets the conversation. */
  clear: (draft: Draft, fork?: boolean) => void
  note: (text: string) => void
  /** Prompts from earlier in any thread, oldest first. */
  history: () => Draft[]
  /** The other conversations of the project, newest first. */
  earlier: () => ThreadLink[]
  catalog: ChatCatalog
  /** Null until the vendors answered. */
  agents: AdapterDescriptor[] | null
  /** Reads the project's files and skills again. They can change at any time. */
  loadCatalog: () => void
  /** Asks the vendors again. The user can sign in or out at any time. */
  loadAgents: () => void
}

/** The agent of a provider, or without a provider the one that the host named. Null while it is not known. */
export function agentFor(
  hostAgent: ChatAgent | null,
  agents: ChatAgent[],
  provider: AdapterProvider | null
): ChatAgent | null {
  if (!provider) {
    return hostAgent
  }
  const listed = agents.find((agent) => agent.provider === provider)
  return listed ?? (hostAgent?.provider === provider ? hostAgent : null)
}

/** Supervised while no agent is known, because the rail cannot show a mode then. */
export function effectiveMode(wanted: PermissionMode, agent: ChatAgent | null): PermissionMode | null {
  if (!agent) {
    return 'supervised'
  }
  if (agent.permissionModes.includes(wanted)) {
    return wanted
  }
  return agent.permissionModes.includes('supervised') ? 'supervised' : null
}

/** Only the modes that the agent enforces, and for a child thread only those that are not wider than `limit`. */
export function permissionModeOptions(
  agent: ChatAgent,
  limit: PermissionMode = 'full-access'
): Array<{ value: PermissionMode; label: string }> {
  return PERMISSION_MODES.filter(
    (mode) => agent.permissionModes.includes(mode) && !isWiderMode(mode, limit)
  ).map((mode) => ({
    value: mode,
    label: PERMISSION_MODE_LABELS[mode]
  }))
}

/** What the user must know before choosing a mode that the agent's own service can weaken. */
export function modeCaution(agent: ChatAgent, mode: PermissionMode | null): string | null {
  // The Cursor SDK does not report the team's setting, so the rail cannot know whether it applies.
  return agent.provider === 'cursor' && mode === 'auto'
    ? 'If your Cursor team turned Auto-review off, Auto can run everything without review or a prompt. Choose Supervised if you need to be asked.'
    : null
}

/** What decides where a message of a thread goes. */
export type Sender = {
  state: ChatState
  /** The model that the user or the host picked for the thread. */
  own: ModelChoice | null
  /** The model that the next message goes to, unless the message names one. */
  picked: ModelChoice | null
  /** Tries another model for this thread. */
  pick: (wanted: ModelChoice) => ModelChoice | null
  /** The agent that the host named for the thread. */
  hostAgent: ChatAgent | null
  target: ChatTarget
}

/** Null when the agent can do it, or when no agent has been chosen yet. */
export function missing(state: ChatState, capability: 'compact' | 'goals', what: string): string | null {
  return state.agent && !state.agent.capabilities[capability] ? `${state.agent.label} does not support ${what}.` : null
}

/** The model for a message. `refused` says why the one that the message names is not used. */
export function modelFor(
  { state, picked, pick }: Sender,
  draft: Draft
): { choice: ModelChoice | null; refused: string | null } {
  const named = draftModel(draft)
  if (!named) {
    return { choice: picked, refused: null }
  }
  const { agent } = state
  const own = picked?.provider ?? agent?.provider
  // A recalled, stashed, or queued message can carry a model that was named before this agent was chosen.
  if (agent && own && named.provider !== own) {
    const label = own === agent.provider ? agent.label : providerLabel(own)
    return { choice: picked, refused: `${named.label} was not used, because this chat works with ${label}.` }
  }
  const wanted = { provider: named.provider, model: named.id }
  const isNamed = (choice: ModelChoice | null): boolean =>
    choice?.provider === wanted.provider && choice.model === wanted.model
  if (isNamed(picked)) {
    return { choice: picked, refused: null }
  }
  const fitted = pick(wanted)
  return { choice: isNamed(fitted) ? fitted : wanted, refused: null }
}

/**
 * The message would run with the same choice as the running turn. A model takes effect with a new turn, so a message with
 * another choice cannot join.
 */
function fitsTurn(sender: Sender, draft: Draft): boolean {
  const { state, own } = sender
  const { turnChoice } = state
  const next = modelFor(sender, draft)
  if (!turnChoice && !own && (!draftModel(draft) || next.refused)) {
    // Nobody chose a model for the turn or for the message, and the host has not said yet which one it picked.
    return true
  }
  const wanted = next.choice ?? own
  return wanted === turnChoice || sameChoice(wanted, turnChoice)
}

/** Only a new turn can take the messages of other threads along. */
function needsTurn({ threads = [] }: Draft): boolean {
  return threads.length > 0
}

export function takesSteer(sender: Sender, draft: Draft): boolean {
  const { status, changingGoal, turnId, agent, request } = sender.state
  return (
    status === 'running' &&
    !changingGoal &&
    // Work without a message, such as compacting, refuses every steer.
    request !== null &&
    turnId !== null &&
    agent?.capabilities.steer === true &&
    !needsTurn(draft) &&
    fitsTurn(sender, draft)
  )
}

/**
 * It is known that the running turn cannot take this message. The host says which agent answers just before it names the
 * turn, so until then the agent of a first turn, or of one for another provider, is not known.
 */
export function cannotJoin(sender: Sender, draft: Draft): boolean {
  const { turnId, agent, turnChoice } = sender.state
  if (needsTurn(draft) || !fitsTurn(sender, draft)) {
    return true
  }
  if (!agent || (turnId === null && turnChoice && turnChoice.provider !== agent.provider)) {
    return false
  }
  const { steer, steerTextOnly, attachments } = agent.capabilities
  return !steer || (steerTextOnly === true && attachments && draft.files.some(isSentAsImage))
}

export function withoutModel(draft: Draft): Draft {
  return { ...draft, chips: draft.chips.filter((chip) => !chip.model) }
}

/** How the transcript shows the message. A model that is not used is left out. */
export function sentItem(draft: Draft, refused: string | null): ChatText {
  const { files, chips, threads = [] } = refused ? withoutModel(draft) : draft
  return {
    kind: 'user',
    text: toMessage(draft).prompt,
    id: crypto.randomUUID(),
    ...(files.length > 0 ? { files: files.map(({ path }) => path), attached: files } : {}),
    ...(chips.length > 0 ? { chips } : {}),
    ...(threads.length > 0 ? { threads } : {}),
    ...(draft.source ? { draft: draft.source } : {})
  }
}

/** The message that an item of the transcript shows. */
export function draftOfItem({ text, files, attached, chips = [], threads, draft: source }: ChatText): Draft {
  return {
    text,
    files: filesOf(files, attached),
    chips,
    ...(threads ? { threads } : {}),
    ...(source ? { source } : {})
  }
}

/** Who gets a message that starts a turn now. `taker` is null while that agent is not known. */
export function recipientOf(
  sender: Sender,
  draft: Draft
): ReturnType<typeof modelFor> & { taker: ChatAgent | null } {
  const { hostAgent, target } = sender
  const chosen = modelFor(sender, draft)
  return { ...chosen, taker: agentFor(hostAgent, target.agents, chosen.choice?.provider ?? null) }
}

/** Why a new goal cannot be set, or null. An agent that is not known yet gets it, and the host checks it. */
export function newGoalProblem(sender: Sender, draft: Draft): string | null {
  const { status, agent, turnChoice } = sender.state
  if (status !== 'idle') {
    // The goal goes to the turn that runs, also when another agent was picked for the next message. While that turn
    // starts with another agent than before, the host has not named it yet.
    return turnChoice && turnChoice.provider !== agent?.provider ? null : missing(sender.state, 'goals', 'goals')
  }
  const { choice, taker } = recipientOf(sender, draft)
  const provider = choice?.provider ?? taker?.provider ?? agent?.provider
  if (!provider || provider === agent?.provider) {
    return missing(sender.state, 'goals', 'goals')
  }
  return taker?.goals === false ? `${taker.label} does not support goals.` : null
}
