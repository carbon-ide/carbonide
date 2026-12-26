import { useCallback, useEffect, useRef, useState } from 'react'
import {
  PERMISSION_MODES,
  PERMISSION_MODE_LABELS,
  type AdapterDescriptor,
  type AdapterProvider,
  type PermissionDecision,
  type PermissionMode
} from '../../shared/adapters'
import {
  isSentAsImage,
  pathProblem,
  type ChatAgent,
  type ChatApi,
  type ChatCatalog,
  type ChatControl,
  type ChatMessage,
  type ChatResult,
  type LeftOutSkill,
  type ModelChoice
} from '../../shared/chat'
import { matchesFolder, type FolderIdentity } from '../../shared/folder'
import {
  EMPTY_CHAT,
  addFiles,
  applyChatEvent,
  awaitsSteer,
  finishAsk,
  giveBack,
  isSending,
  markSending,
  markUnknown,
  markUrgent,
  queueRefused,
  refuseTurn,
  refuseWork,
  removeFile,
  sendsUrgent,
  startTurn,
  startWork,
  staysPaused,
  taken,
  wholeText,
  withItem,
  withNotesAfter,
  type ChatAsk,
  type ChatItem,
  type ChatState,
  type ChatText,
  type QueuedMessage
} from './chatState'
import {
  EMPTY_DRAFT,
  draftModel,
  leftOutNotes,
  namesUnknownSkill,
  toMessage,
  toThread,
  withCitations,
  type ContextChip,
  type Draft,
  type EarlierThread
} from './draft'
import { providerLabel, sameChoice } from './modelChoice'

export type FollowUp = 'queue' | 'steer'

const EMPTY_CATALOG: ChatCatalog = { files: [], skills: [] }

export type ChatReply =
  | { decision: PermissionDecision; feedback?: string }
  | { answer: string; files?: string[] }

export type ChatThread = {
  id: string
  state: ChatState
  /** The model that the user or the host picked for this thread. */
  choice: ModelChoice | null
  /** The choice that was last sent to each provider. */
  sent: Partial<Record<AdapterProvider, ModelChoice>>
  /** The choice that the newest turn started with. */
  turn: ModelChoice | null
  /** The agent that the host named for this thread. Null until then, and while no agent is ready. */
  hostAgent: ChatAgent | null
  /** Null until the user picks a mode or sends a message, so the default of the project applies. */
  chosenMode: PermissionMode | null
  /** Plan texts that go with the next message. */
  citations: string[]
}

/** What the next message of a thread goes to. `wanted` is tried in place of the thread's own choice. */
export type PickChoice = (thread: Pick<ChatThread, 'state' | 'choice'>, wanted?: ModelChoice) => ModelChoice | null

/** What the model picker knows about the next message. */
export type ChatTarget = {
  /** Null while no provider is picked, so the host decides. */
  provider: AdapterProvider | null
  /** The agents that can take a message. */
  agents: ChatAgent[]
}

export type Chat = {
  threads: ChatThread[]
  /** The thread that the rail shows. The rest of this type is about that thread, unless it says otherwise. */
  activeId: string
  select: (id: string) => void
  state: ChatState
  choice: ModelChoice | null
  sent: ChatThread['sent']
  choose: (choice: ModelChoice) => void
  /** The model picker puts its rules here. Without a choice, the host keeps the model of the thread or picks one. */
  pick: { current: PickChoice }
  /** Tells every thread which agent the picker chose, so the modes on screen belong to that agent. */
  follow: (target: ChatTarget) => void
  /** The agent of the next message. Null until it is known, and while none is ready. */
  agent: ChatAgent | null
  /** Null when the agent offers neither the default mode nor Supervised, so the user must choose. */
  mode: PermissionMode | null
  setMode: (mode: PermissionMode) => void
  /** Asks again which agent is ready, when none was. */
  findAgent: () => void
  citations: string[]
  cite: (text: string) => void
  uncite: (index: number) => void
  /** The project of the threads. It stays when that project is no longer open. */
  root: string | null
  /**
   * Sends the draft in this thread, or hands it to the running turn as `followUp` says, and starts a new thread with it
   * for each of the other models.
   */
  sendToEach: (draft: Draft, followUp: FollowUp, others: ModelChoice[]) => void
  /** The running turn can take this message. */
  canSteer: (draft: Draft) => boolean
  /** The agent that would get a new goal with this draft supports goals, or is not known yet. */
  takesGoal: (draft: Draft) => boolean
  /** What the user must know about the mode in which the agent of this draft would run, or null. */
  cautionFor: (draft: Draft) => string | null
  sendNow: (id: string) => void
  /** Sends a message of the transcript again, for which it is not known if the agent got it. */
  resend: (item: ChatText) => void
  editQueued: (id: string | null) => void
  saveQueued: (id: string, text: string) => void
  removeQueued: (id: string) => void
  resume: () => void
  stop: () => void
  /** Resolves true when the host took the answer. The transcript then shows the notes below the feedback. */
  answer: (ask: ChatAsk, reply: ChatReply, notes?: string[]) => Promise<boolean>
  attach: (ask: ChatAsk) => void
  detach: (ask: ChatAsk, path: string) => void
  /** Set when the project of the threads is no longer open, for example because its folder is missing. */
  lost: { error: string | null } | null
  /**
   * Opens a lost project again, or goes on after a turn that ended early. The choice is the one the picker shows.
   * Without it, the last choice of the thread is sent, which the vendor may not offer any more.
   */
  retry: (choice?: ModelChoice) => void
  compact: () => void
  /**
   * A null objective clears the goal. `paused` changes the current goal, and without it a new one is set. Returns true
   * when that started a turn, which took the files and chips of the draft.
   */
  setGoal: (objective: string | null, paused?: boolean, draft?: Draft) => boolean
  /** Replaces the thread with an empty one and returns the old conversation, which can still be mentioned. */
  clear: (keepChoice?: boolean) => EarlierThread | null
  note: (text: string) => void
  /** Prompts from earlier in any thread, oldest first. */
  history: () => Draft[]
  /** The conversations that were cleared, newest first. */
  earlier: EarlierThread[]
  catalog: ChatCatalog
  /** Null until the vendors answered. */
  agents: AdapterDescriptor[] | null
  /** Reads the project's files and skills again. They can change at any time. */
  loadCatalog: () => void
  /** Asks the vendors again. The user can sign in or out at any time. */
  loadAgents: () => void
  /** Chips from outside the composer that it has not taken yet. */
  incoming: ContextChip[]
  addChip: (chip: ContextChip) => void
  takeIncoming: () => void
}

export type ChatOptions = {
  /** The mode a new chat of the project starts in. */
  defaultMode?: PermissionMode
  /** The folder that was opened. Another one at the same path gets a new chat, so it does not get the chosen mode. */
  folder?: FolderIdentity | null
  /** Opens a project again. Resolves with the reason when it cannot. */
  reopen?: (root: string) => Promise<string | null>
  /** Gets the skills that the host left out, each time the catalog of a project is read. */
  onLeftOut?: (root: string, skills: LeftOutSkill[]) => void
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

/** Only the modes that the agent enforces. */
export function permissionModeOptions(agent: ChatAgent): Array<{ value: PermissionMode; label: string }> {
  return PERMISSION_MODES.filter((mode) => agent.permissionModes.includes(mode)).map((mode) => ({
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

/** Null when the agent can do it, or when no agent has been chosen yet. */
function missing(state: ChatState, capability: 'compact' | 'goals', what: string): string | null {
  return state.agent && !state.agent.capabilities[capability] ? `${state.agent.label} does not support ${what}.` : null
}

/** The model for a message. `refused` says why the one that the message names is not used. */
function choiceOf(
  thread: ChatThread,
  draft: Draft,
  pick: PickChoice
): { choice: ModelChoice | null; refused: string | null } {
  const picked = pick(thread)
  const named = draftModel(draft)
  if (!named) {
    return { choice: picked, refused: null }
  }
  const { agent } = thread.state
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
  const fitted = pick(thread, wanted)
  return { choice: isNamed(fitted) ? fitted : wanted, refused: null }
}

/**
 * The message would run with the same choice as the running turn. A model takes effect with a new turn, so a message with
 * another choice cannot join.
 */
function fitsTurn(thread: ChatThread, draft: Draft, pick: PickChoice): boolean {
  const { choice, turn } = thread
  const next = choiceOf(thread, draft, pick)
  if (!turn && !choice && (!draftModel(draft) || next.refused)) {
    // Nobody chose a model for the turn or for the message, and the host has not said yet which one it picked.
    return true
  }
  const wanted = next.choice ?? choice
  return wanted === turn || sameChoice(wanted, turn)
}

function takesSteer(thread: ChatThread, draft: Draft, pick: PickChoice): boolean {
  const { status, changingGoal, turnId, agent, request } = thread.state
  return (
    status === 'running' &&
    !changingGoal &&
    // Work without a message, such as compacting, refuses every steer.
    request !== null &&
    turnId !== null &&
    agent?.capabilities.steer === true &&
    fitsTurn(thread, draft, pick)
  )
}

/**
 * It is known that the running turn cannot take this message. The host says which agent answers just before it names the
 * turn, so until then the agent of a first turn, or of one for another provider, is not known.
 */
function cannotJoin(thread: ChatThread, draft: Draft, pick: PickChoice): boolean {
  const { state, turn } = thread
  const { turnId, agent } = state
  if (!fitsTurn(thread, draft, pick)) {
    return true
  }
  if (!agent || (turnId === null && turn && turn.provider !== agent.provider)) {
    return false
  }
  const { steer, steerTextOnly, attachments } = agent.capabilities
  return !steer || (steerTextOnly === true && attachments && draft.files.some(isSentAsImage))
}

function withoutModel(draft: Draft): Draft {
  return { ...draft, chips: draft.chips.filter((chip) => !chip.model) }
}

/** How the transcript shows the message. A model that is not used is left out. */
function sentItem(draft: Draft, refused: string | null): ChatText {
  const { files, chips } = refused ? withoutModel(draft) : draft
  return { kind: 'user', text: toMessage(draft).prompt, files, chips }
}

type Rail = { threads: ChatThread[]; active: ChatThread }

function newThread(choice: ModelChoice | null = null): ChatThread {
  return {
    id: crypto.randomUUID(),
    state: EMPTY_CHAT,
    choice,
    sent: {},
    turn: null,
    hostAgent: null,
    chosenMode: null,
    citations: []
  }
}

function railOf(threads: ChatThread[], activeId?: string): Rail {
  const [first = newThread(), ...rest] = threads
  const all = [first, ...rest]
  return { threads: all, active: all.find(({ id }) => id === activeId) ?? first }
}

const NO_TARGET: ChatTarget = { provider: null, agents: [] }

function agentFor(
  { hostAgent }: ChatThread,
  agents: ChatAgent[],
  provider: AdapterProvider | null | undefined
): ChatAgent | null {
  if (!provider) {
    return hostAgent
  }
  const listed = agents.find((agent) => agent.provider === provider)
  return listed ?? (hostAgent?.provider === provider ? hostAgent : null)
}

/** Who gets a message that starts a turn now. `taker` is null while that agent is not known. */
function recipientOf(
  thread: ChatThread,
  draft: Draft,
  { agents, provider }: ChatTarget,
  pick: PickChoice
): ReturnType<typeof choiceOf> & { taker: ChatAgent | null } {
  const chosen = choiceOf(thread, draft, pick)
  return { ...chosen, taker: agentFor(thread, agents, chosen.choice?.provider ?? provider) }
}

/** Why a new goal cannot be set, or null. An agent that is not known yet gets it, and the host checks it. */
function newGoalProblem(thread: ChatThread, draft: Draft, target: ChatTarget, pick: PickChoice): string | null {
  const { turn, state } = thread
  const { status, agent } = state
  if (status !== 'idle') {
    // The goal goes to the turn that runs, also when another agent was picked for the next message. While that turn
    // starts with another agent than before, the host has not named it yet.
    return turn && turn.provider !== agent?.provider ? null : missing(state, 'goals', 'goals')
  }
  const { choice, taker } = recipientOf(thread, draft, target, pick)
  const provider = choice?.provider ?? taker?.provider ?? agent?.provider
  if (!provider || provider === agent?.provider) {
    return missing(state, 'goals', 'goals')
  }
  return taker?.goals === false ? `${taker.label} does not support goals.` : null
}

/**
 * The threads of the open project. Another project gets a new one, and events of the old ones are ignored. A project
 * that is no longer open keeps its threads, because its folder can come back.
 */
export function useChat(api: ChatApi | undefined, root: string | null, options: ChatOptions = {}): Chat {
  const { defaultMode = 'supervised', folder = null, reopen, onLeftOut } = options
  const [rail, setRail] = useState<Rail>(() => railOf([]))
  const { threads, active } = rail
  const { id: activeId, state } = active
  const [chatRoot, setChatRoot] = useState(root)
  const [chatFolder, setChatFolder] = useState(folder)
  /** Counts how often another folder was found at the same path. */
  const [replaced, setReplaced] = useState(0)
  const [target, follow] = useState(NO_TARGET)
  const [reopenError, setReopenError] = useState<string | null>(null)
  const [earlier, setEarlier] = useState<EarlierThread[]>([])
  const [catalog, setCatalog] = useState<ChatCatalog>(EMPTY_CATALOG)
  const [agents, setAgents] = useState<AdapterDescriptor[] | null>(null)
  const [incoming, setIncoming] = useState<ContextChip[]>([])
  /** The threads that the host knows. */
  const used = useRef(new Set<string>())
  const reopening = useRef(false)
  /** The requests whose answer the host has not taken or refused yet, so a second click sends nothing. */
  const answering = useRef(new Set<string>())
  /**
   * The message of each thread that starts a turn but still waits for the skills. The host does not know that turn, so
   * it cannot stop it.
   */
  const unsent = useRef(new Map<string, ChatItem>())
  const history = useRef<Draft[]>([])
  const pick = useRef<PickChoice>((thread, wanted) => wanted ?? thread.choice)
  const loadingAgents = useRef(false)
  /** Counts the reads of the catalog, so a slow one does not replace a newer one or reach another project. */
  const catalogRead = useRef(0)
  /** Counts the releases that emptied the catalog. */
  const [releases, setReleases] = useState(0)

  if (root !== null && root !== chatRoot) {
    setChatRoot(root)
    setRail(railOf([]))
  }
  if (folder && !matchesFolder(folder, chatFolder)) {
    setChatFolder(folder)
    if (chatFolder && root === chatRoot) {
      // The host does not know a chat without a message, so it cannot say that this one ended.
      setReplaced((count) => count + 1)
      setRail(railOf([]))
    }
  }
  const isLost = root === null && chatRoot !== null
  const agent = agentFor(active, target.agents, target.provider)
  const mode = effectiveMode(active.chosenMode ?? defaultMode, agent)

  /** What the rail shows now, for messages that are sent without a click, such as those of the queue. */
  const latest = useRef({ rail, target, mode, defaultMode, folder, catalog, onLeftOut })
  latest.current = { rail, target, mode, defaultMode, folder, catalog, onLeftOut }

  useEffect(() => {
    setEarlier([])
    setCatalog(EMPTY_CATALOG)
    setIncoming([])
    history.current = []
    return () => {
      // An open picker reads the new project's catalog before this effect runs again, but after every cleanup.
      catalogRead.current += 1
    }
  }, [api, chatRoot, replaced])

  /** Does nothing when the user has left the thread. */
  const updateThread = useCallback((id: string, change: (thread: ChatThread) => Partial<ChatThread>) => {
    setRail((rail) =>
      railOf(
        rail.threads.map((thread) => (thread.id === id ? { ...thread, ...change(thread) } : thread)),
        rail.active.id
      )
    )
  }, [])

  const updateState = useCallback(
    (id: string, change: (state: ChatState) => ChatState) =>
      updateThread(id, (thread) => ({ state: change(thread.state) })),
    [updateThread]
  )

  const findAgentOf = useCallback(
    (id: string) => {
      const found = (hostAgent: ChatAgent | null): void => updateThread(id, () => ({ hostAgent }))
      api?.agent(id).then(
        (result) => found(result.ok ? result.agent : null),
        () => found(null)
      )
    },
    [api, updateThread]
  )

  useEffect(() => {
    if (chatRoot !== null) {
      findAgentOf(activeId)
    }
  }, [activeId, chatRoot, findAgentOf])

  useEffect(() => {
    const known = new Set<string>()
    used.current = known
    unsent.current = new Map()
    const unsubscribe = api?.onEvent(({ chatId, event }) => {
      if (event.type === 'chat.released') {
        // The threads of a closed project are no longer in `known`, but the rail still shows them.
        const shown = latest.current.rail.threads.some(({ id }) => id === chatId)
        if (!known.delete(chatId) && !shown) {
          return
        }
        // The same path can lead to another folder now, so `root` does not show that the host forgot the thread.
        setRail((rail) => railOf(rail.threads.filter(({ id }) => id !== chatId), rail.active.id))
        setEarlier([])
        catalogRead.current += 1
        setCatalog(EMPTY_CATALOG)
        setReleases((count) => count + 1)
        return
      }
      updateThread(chatId, (thread) => {
        const state = applyChatEvent(thread.state, event)
        if (thread.choice || event.type !== 'session.started') {
          return { state }
        }
        const choice = { provider: event.provider }
        return { state, choice, turn: choice }
      })
    })
    return () => {
      unsubscribe?.()
      for (const id of known) {
        // The same folder can be opened by another path. The host then keeps the turn, but no rail could stop it.
        api?.stop(id).catch(() => undefined)
      }
    }
  }, [api, chatRoot, replaced, updateThread])

  useEffect(() => {
    setReopenError(null)
    if (isLost) {
      // The user cannot see what the turns change any more.
      for (const id of used.current) {
        api?.stop(id).catch(() => undefined)
      }
      used.current.clear()
    }
  }, [api, isLost])

  /** Runs one request and gives its result to `refused` or `accepted`, unless the user has left the thread by then. */
  const request = useCallback(
    async (
      id: string,
      work: Promise<ChatResult>,
      refused: (state: ChatState, error: string, unknown: boolean) => ChatState,
      accepted: (state: ChatState) => ChatState = (state) => state
    ): Promise<boolean> => {
      const result = await work.catch(
        (): ChatResult => ({ ok: false, error: 'The host did not answer.', unknown: true })
      )
      updateState(id, (current) =>
        result.ok ? accepted(current) : refused(current, result.error, result.unknown === true)
      )
      return result.ok
    },
    [updateState]
  )

  const note = useCallback(
    (text: string) =>
      updateState(latest.current.rail.active.id, (current) => withItem(current, { kind: 'note', text })),
    [updateState]
  )

  /** Skills are only loaded with the picker, so a draft that names another one waits until they are read. */
  const deliver = useCallback(
    async (
      id: string,
      draft: Draft,
      item: ChatItem,
      send: (message: ChatMessage) => Promise<ChatResult>
    ): Promise<ChatResult> => {
      const sendWith = async (catalog: ChatCatalog): Promise<ChatResult> => {
        const result = await send(toMessage(draft, catalog.skills))
        const notes = leftOutNotes(draft.text, catalog)
        // A message that was refused gets its notes with its next try.
        if ((result.ok || result.unknown) && notes.length > 0) {
          updateState(id, (current) => withNotesAfter(current, item, notes))
        }
        return result
      }
      const known = latest.current.catalog
      if (!api || !root || !namesUnknownSkill(draft.text, known.skills)) {
        return sendWith(known)
      }
      // No skills is an answer too. Only a read that failed leaves the ones from before.
      const found = await api.catalog(root).catch(() => known)
      // The user left this chat in the meantime, and nobody could stop a turn that starts now.
      if (!used.current.has(id)) {
        return { ok: false, error: 'The chat was closed.' }
      }
      latest.current.onLeftOut?.(root, found.leftOut ?? [])
      return sendWith(found)
    },
    [api, root, updateState]
  )

  /**
   * `exact` is sent as it is, in place of the thread's own choice. `queuedId` names the queued message that the draft
   * comes from. It leaves the queue only when the host took it. `original` is the request that the draft goes on with.
   */
  const start = useCallback(
    (
      thread: ChatThread,
      draft: Draft,
      {
        goal,
        exact,
        queuedId,
        original = null
      }: { goal?: string; exact?: ModelChoice; queuedId?: string; original?: string | null } = {}
    ) => {
      if (!api || !root) {
        return
      }
      const { id } = thread
      const { target, defaultMode, folder } = latest.current
      used.current.add(id)
      const { choice, refused, taker } = exact
        ? { choice: exact, refused: null, taker: agentFor(thread, target.agents, exact.provider) }
        : recipientOf(thread, draft, target, pick.current)
      const wanted = thread.chosenMode ?? defaultMode
      const mode = effectiveMode(wanted, taker)
      const item = sentItem(draft, refused)
      updateThread(id, (current) => {
        const state = refused ? withItem(current.state, { kind: 'note', text: refused }) : current.state
        return {
          state: startTurn(state, item, { draft, original, goal }, queuedId),
          choice: choice ?? current.choice,
          turn: choice ?? current.choice,
          sent: choice ? { ...current.sent, [choice.provider]: choice } : current.sent,
          // A later change of the project's default is for new chats. While no agent is known, Supervised is only for
          // this message, so the chat keeps the mode that the user wants.
          chosenMode: taker && mode ? mode : wanted
        }
      })
      unsent.current.set(id, item)
      const sending = deliver(id, draft, item, async (message) => {
        if (unsent.current.get(id) !== item) {
          // Stop already ended this turn in the rail, and another one may run by now.
          return { ok: false, error: 'The turn was stopped.' }
        }
        unsent.current.delete(id)
        // The skills are in the text only now, and the host compares it when the user goes on with this request.
        updateState(id, (current) =>
          current.starting === item && current.request
            ? { ...current, request: { ...current.request, text: wholeText(message) } }
            : current
        )
        return api.send({
          chatId: id,
          root,
          folder,
          ...message,
          // The user chose from the modes of this agent, so the turn must not go to another one.
          ...(choice ?? (taker ? { provider: taker.provider } : {})),
          // The host refuses this for an agent without Supervised, and the thread then says to choose a mode.
          permissionMode: mode ?? 'supervised',
          ...(goal === undefined ? {} : { goal }),
          ...(original === null ? {} : { original })
        })
      })
      void request(
        id,
        sending,
        (current, error) => refuseTurn(current, item, error, queuedId),
        (current) => taken(current, item)
      ).then((ok) => {
        if (!ok || !taker) {
          findAgentOf(id)
        }
      })
    },
    [api, deliver, findAgentOf, request, root, updateState, updateThread]
  )

  const select = useCallback((id: string) => setRail((rail) => railOf(rail.threads, id)), [])

  const choose = useCallback(
    (choice: ModelChoice) => updateThread(activeId, () => ({ choice })),
    [activeId, updateThread]
  )

  const steer = useCallback(
    (thread: ChatThread, entry: QueuedMessage) => {
      const { id } = thread
      const { turnId, queue } = thread.state
      if (!api || turnId === null) {
        return
      }
      const { draft } = entry
      const { refused } = choiceOf(thread, draft, pick.current)
      // Each try has an id of its own, because an agent can ignore an id that it had before.
      const messageId = crypto.randomUUID()
      const item: ChatText = { ...sentItem(draft, refused), messageId }
      const unused: ChatItem | null = refused ? { kind: 'note', text: refused } : null
      const queued = queue.includes(entry)
      updateState(id, (current) => ({
        ...(queued ? markSending(current, entry.id, item) : { ...current, steered: [...current.steered, entry.id] }),
        items: [...current.items, ...(unused ? [unused] : []), item],
        split: true
      }))
      // The agent can go on to another turn while the skills are read, and only the host knows for sure which one runs.
      const sending = deliver(id, draft, item, (message) => api.steer({ chatId: id, turnId, messageId, ...message }))
      void request(
        id,
        sending,
        (latest, error, unknown) => {
          if (unknown) {
            // The agent may have it, so only the user can send it again.
            const left = taken(latest, item, entry.id)
            return markUnknown(left, messageId) ?? left
          }
          // The message did not join, so the note about its model comes with its next try.
          const current = { ...latest, items: latest.items.filter((other) => other !== unused) }
          const refusedBy = { ...current.refusedBy, [entry.id]: turnId }
          if (queued) {
            const next = current.urgent.includes(entry.id) ? 'is sent next' : 'stays in the queue'
            return withItem(
              { ...giveBack(current, item), refusedBy },
              { kind: 'note', text: `${error} The message ${next}.` }
            )
          }
          // The agent did not get it, and the turn may have just ended.
          const kept = { ...current, items: current.items.filter((other) => other !== item), refusedBy }
          return queueRefused(withItem(kept, { kind: 'note', text: `${error} The message was queued.` }), entry)
        },
        (current) => taken(current, item, entry.id)
      )
    },
    [api, deliver, request, updateState]
  )

  const stopTurn = useCallback(
    ({ id, state }: ChatThread, by: 'user' | 'urgent') => {
      if (!api) {
        return
      }
      // After a Stop from the user, the messages that were sent now wait for Resume like the rest of the queue.
      const stopped = (current: ChatState): ChatState => ({
        ...current,
        status: 'stopping',
        ...(by === 'user' ? { urgent: [], paused: true } : {})
      })
      const waiting = unsent.current.get(id)
      if (waiting) {
        unsent.current.delete(id)
        updateState(id, (current) =>
          applyChatEvent(stopped(giveBack(current, waiting)), {
            type: 'session.ended',
            sessionId: '',
            reason: 'cancelled'
          })
        )
        return
      }
      const { paused } = state
      updateState(id, (current) =>
        current.status === 'idle' ? current : stopped(current)
      )
      void request(id, api.stop(id), (current, error) =>
        // A refused Stop can be tried again. The turn may also have ended by itself in the meantime.
        // Only the pause of this Stop is undone, not one from before.
        current.status === 'stopping'
          ? {
              ...withItem(current, { kind: 'error', text: error }),
              status: 'running',
              paused: current.paused && (by === 'urgent' || paused)
            }
          : current
      )
    },
    [api, request, updateState]
  )

  const stop = useCallback(() => stopTurn(latest.current.rail.active, 'user'), [stopTurn])

  const setCitations = useCallback(
    (id: string, change: (citations: string[]) => string[]) =>
      updateThread(id, (thread) => ({ citations: change(thread.citations) })),
    [updateThread]
  )

  /** Starts a turn, or gives the message to the one that runs. What that one cannot take waits in the queue. */
  const dispatch = useCallback(
    (thread: ChatThread, draft: Draft, followUp: FollowUp) => {
      const entry = { id: crypto.randomUUID(), draft }
      if (thread.state.status === 'idle') {
        start(thread, draft)
      } else if (followUp === 'steer' && takesSteer(thread, draft, pick.current)) {
        steer(thread, entry)
      } else {
        updateState(thread.id, (current) => ({ ...current, queue: [...current.queue, entry] }))
      }
    },
    [start, steer, updateState]
  )

  const sendToEach = useCallback(
    (draft: Draft, followUp: FollowUp, others: ModelChoice[]) => {
      const { rail, mode } = latest.current
      const thread = rail.active
      const { id, citations } = thread
      const idle = thread.state.status === 'idle'
      if (idle && !mode) {
        return
      }
      history.current = [...history.current, draft]
      const cited = withCitations(draft, citations)
      // The mode on screen is for the agent of this thread, so the new ones start in the default of the project.
      const added = others.map((choice) => ({ choice, thread: newThread(choice) }))
      if (added.length > 0) {
        setRail((rail) => railOf([...rail.threads, ...added.map((entry) => entry.thread)], rail.active.id))
      }
      dispatch(thread, cited, followUp)
      setCitations(id, () => [])
      for (const { choice, thread } of added) {
        // A model that the message names is for the thread on screen only.
        start(thread, withoutModel(cited), { exact: choice })
      }
    },
    [dispatch, setCitations, start]
  )

  const resend = useCallback(
    (item: ChatText) => {
      const { rail, mode } = latest.current
      const thread = rail.active
      const { status, items } = thread.state
      if ((status === 'idle' && !mode) || item.delivery !== 'unknown' || !items.includes(item)) {
        return
      }
      updateState(thread.id, (current) => ({
        ...current,
        items: current.items.map((other) => (other === item ? { ...item, delivery: 'resent' } : other))
      }))
      const { text, files = [], chips = [] } = item
      dispatch(thread, { text, files, chips }, 'steer')
    },
    [dispatch, updateState]
  )

  const removeQueued = useCallback(
    (id: string) =>
      updateState(activeId, (current) => ({
        ...current,
        queue: current.queue.filter((entry) => entry.id !== id),
        urgent: current.urgent.filter((other) => other !== id),
        steered: current.steered.filter((other) => other !== id),
        editing: current.editing === id ? null : current.editing
      })),
    [activeId, updateState]
  )

  const sendNow = useCallback(
    (id: string) => {
      const thread = latest.current.rail.active
      const { queue, status, sending, changingGoal, urgentTurn } = thread.state
      const entry = queue.find((other) => other.id === id)
      if (!entry || sending.some((sent) => sent.id === id)) {
        return
      }
      updateState(thread.id, (current) => markUrgent(current, id))
      // Only this click can stop a turn. A goal change ends by itself in a moment, and stopping it would undo what the
      // user asked for.
      if (status === 'running' && !changingGoal && !urgentTurn && cannotJoin(thread, entry.draft, pick.current)) {
        stopTurn(thread, 'urgent')
      }
    },
    [stopTurn, updateState]
  )

  // The queue of a thread goes on while the rail shows another one.
  useEffect(() => {
    for (const thread of threads) {
      const { queue, sending, status, paused, urgent, editing, changingGoal, turnId, refusedBy } = thread.state
      if (status === 'idle') {
        const [next] = queue
        // One that is still on its way can come back to its place, so the ones after it wait.
        const isDue = next && (urgent.includes(next.id) || (!paused && !awaitsSteer(thread.state)))
        if (next && isDue && editing !== next.id && sending.length === 0) {
          start(thread, next.draft, { queuedId: next.id })
        }
      } else if (status === 'running' && turnId !== null && !changingGoal && !sendsUrgent(thread.state)) {
        // A message that this turn cannot take waits for its end, and the ones after it can still join.
        const next = queue.find(
          ({ id, draft }) =>
            urgent.includes(id) &&
            editing !== id &&
            refusedBy[id] !== turnId &&
            !cannotJoin(thread, draft, pick.current)
        )
        if (next) {
          steer(thread, next)
        }
      }
    }
  }, [start, steer, threads])

  const editQueued = useCallback(
    (id: string | null) => updateState(activeId, (current) => ({ ...current, editing: id })),
    [activeId, updateState]
  )

  const saveQueued = useCallback(
    (id: string, text: string) =>
      updateState(activeId, (current) => ({
        ...current,
        editing: null,
        queue: current.queue.map((entry) => (entry.id === id ? { id, draft: { ...entry.draft, text } } : entry))
      })),
    [activeId, updateState]
  )

  const resume = useCallback(
    () => updateState(activeId, (current) => ({ ...current, paused: false })),
    [activeId, updateState]
  )

  const { citations } = active
  const answer = useCallback<Chat['answer']>(
    async (ask, reply, notes = []) => {
      const { requestId } = ask
      // Two threads can use the same request id.
      const key = `${activeId}:${requestId}`
      if (!api || answering.current.has(key)) {
        return false
      }
      const feedback =
        'decision' in reply && reply.feedback
          ? withCitations({ ...EMPTY_DRAFT, text: reply.feedback }, citations).text
          : null
      answering.current.add(key)
      updateState(activeId, (current) => ({ ...current, answering: [...current.answering, requestId] }))
      const settled = (current: ChatState): ChatState => ({
        ...current,
        answering: current.answering.filter((id) => id !== requestId)
      })
      const sending = api
        .answer({ chatId: activeId, requestId, ...reply, ...(feedback ? { feedback } : {}) })
        .finally(() => answering.current.delete(key))
      // The agent can ask before its start is confirmed, and the host refuses an answer until then. The request stays
      // so the user can answer again.
      const ok = await request(
        activeId,
        sending,
        (current, error) => withItem(settled(current), { kind: 'error', text: error }),
        (current) => {
          const done = finishAsk(settled(current), ask, 'files' in reply ? (reply.files?.length ?? 0) : 0)
          if (!feedback) {
            return done
          }
          const item: ChatItem = { kind: 'user', text: feedback, messageId: requestId }
          return withNotesAfter(withItem(done, item), item, notes)
        }
      )
      if (ok && feedback) {
        // What the user cited since then was not sent.
        setCitations(activeId, (current) => current.filter((citation) => !citations.includes(citation)))
      }
      return ok
    },
    [activeId, api, citations, request, setCitations, updateState]
  )

  const attach = useCallback<Chat['attach']>(
    ({ requestId }) => {
      api?.pickFiles().then(
        (paths) => {
          const problems = [...new Set(paths.flatMap((path) => pathProblem(path) ?? []))]
          updateState(activeId, (current) =>
            problems.reduce(
              (state, text) => withItem(state, { kind: 'error', text }),
              addFiles(current, requestId, paths.filter((path) => pathProblem(path) === null))
            )
          )
        },
        () =>
          updateState(activeId, (current) =>
            withItem(current, { kind: 'error', text: 'The files could not be chosen.' })
          )
      )
    },
    [activeId, api, updateState]
  )

  const retry = useCallback<Chat['retry']>(
    (next) => {
      if (!isLost) {
        const { rail, mode } = latest.current
        const { recovery, status } = rail.active.state
        if (recovery && status === 'idle' && mode) {
          const { draft, original, goal } = recovery
          // The picker shows the model that the message named, unless the user picked another one since then.
          start(rail.active, withoutModel(draft), { exact: next, original, goal })
        }
        return
      }
      if (!reopen || !chatRoot || reopening.current) {
        return
      }
      reopening.current = true
      void reopen(chatRoot)
        .then(setReopenError, () => setReopenError('The project could not be opened.'))
        .finally(() => {
          reopening.current = false
        })
    },
    [chatRoot, isLost, reopen, start]
  )

  const control = useCallback(
    (
      id: string,
      change: ChatControl,
      refused: (state: ChatState) => ChatState,
      accepted?: (state: ChatState) => ChatState
    ) => {
      if (api) {
        void request(
          id,
          api.control({ chatId: id, control: change }),
          (current, error) => refused(withItem(current, { kind: 'error', text: error })),
          accepted
        )
      }
    },
    [api, request]
  )

  const compact = useCallback(() => {
    const { id, state } = latest.current.rail.active
    const problem =
      missing(state, 'compact', 'compacting') ??
      (state.status === 'idle' ? null : 'Wait for the current turn to finish, or stop it first.')
    if (problem) {
      note(problem)
      return
    }
    // The end arrives as `session.ended`, like the end of a turn.
    updateState(id, (current) => startWork(current))
    control(id, { type: 'compact' }, refuseWork)
  }, [control, note, updateState])

  const setGoal = useCallback<Chat['setGoal']>(
    (objective, paused, draft = EMPTY_DRAFT) => {
      if (objective && paused === undefined) {
        // The composer is emptied now, so a goal that is refused can be recalled with its files and chips.
        history.current = [...history.current, draft]
      }
      const thread = latest.current.rail.active
      const { id, state } = thread
      const holds = state.status === 'idle'
      // A turn that starts for the goal goes to the picked agent. Any other change is for the conversation that has it.
      const problem =
        objective && !paused
          ? newGoalProblem(thread, draft, latest.current.target, pick.current)
          : missing(state, 'goals', 'goals')
      if (problem) {
        note(problem)
        return false
      }
      if (objective && !paused && holds) {
        if (!latest.current.mode) {
          note('Choose a permission mode first.')
          return false
        }
        // Only a turn makes the agent work, so a goal without one would just sit there.
        const lead = paused === false ? 'Continue with this goal' : 'Work on this goal'
        start(thread, { ...draft, text: `${lead}: ${objective}` }, { goal: objective })
        return true
      }
      if (holds) {
        // This is not the message of a turn, so its end must not offer the last message again.
        updateState(id, (current) => ({
          ...current,
          status: 'running',
          changingGoal: true,
          request: null,
          paused: staysPaused(current)
        }))
      }
      // The end of the session can arrive as an event first, and a queued message may have started by then.
      const settled = (current: ChatState): ChatState =>
        holds && current.changingGoal ? { ...current, status: 'idle', changingGoal: false } : current
      const before = state.goal
      const requested = objective ? { objective, status: paused ? 'paused' : 'active' } : null
      control(id, { type: 'goal', objective, paused }, settled, (current) =>
        withItem(
          // What the agent reported in the meantime is newer than this request.
          { ...settled(current), goal: current.goal === before ? requested : current.goal },
          {
            kind: 'note',
            text: !objective ? 'The goal was cleared.' : paused ? 'The goal is paused.' : `Goal: ${objective}`
          }
        )
      )
      return false
    },
    [control, note, start, updateState]
  )

  const clear = useCallback<Chat['clear']>(
    (keepChoice = false) => {
      const { id, state, choice } = latest.current.rail.active
      const said = state.items.flatMap((item) => (item.kind === 'tool' ? [] : [item]))
      const conversation = root ? toThread(root, said) : null
      if (conversation) {
        setEarlier((current) => [conversation, ...current])
      }
      if (used.current.delete(id)) {
        // Nothing in the rail could stop a turn that still runs.
        api?.stop(id).catch(() => undefined)
      }
      const fresh = newThread(keepChoice ? choice : null)
      setRail((rail) =>
        railOf(
          rail.threads.map((thread) => (thread.id === id ? fresh : thread)),
          rail.active.id === id ? fresh.id : rail.active.id
        )
      )
      return conversation
    },
    [api, root]
  )

  const loadCatalog = useCallback(() => {
    if (api && root) {
      catalogRead.current += 1
      const read = catalogRead.current
      api.catalog(root).then(
        (found) => {
          if (read === catalogRead.current) {
            setCatalog(found)
            latest.current.onLeftOut?.(root, found.leftOut ?? [])
          }
        },
        () => undefined
      )
    }
    // After a release or a new folder this is a new function, so an open picker reads the catalog again.
  }, [api, releases, replaced, root])

  const loadAgents = useCallback(() => {
    if (api && !loadingAgents.current) {
      loadingAgents.current = true
      api
        .agents()
        // After a failure the earlier list stays, and the next load tries again.
        .then(setAgents, () => undefined)
        .finally(() => {
          loadingAgents.current = false
        })
    }
  }, [api])

  const cite = useCallback(
    (text: string) =>
      setCitations(activeId, (current) => (current.includes(text) ? current : [...current, text])),
    [activeId, setCitations]
  )
  const findAgent = useCallback(() => findAgentOf(activeId), [activeId, findAgentOf])
  const addChip = useCallback((chip: ContextChip) => setIncoming((current) => [...current, chip]), [])
  const takeIncoming = useCallback(() => setIncoming([]), [])
  const readHistory = useCallback(() => history.current, [])

  return {
    threads,
    activeId,
    select,
    state,
    choice: active.choice,
    sent: active.sent,
    choose,
    pick,
    follow,
    agent,
    mode,
    setMode: (next) => updateThread(activeId, () => ({ chosenMode: next })),
    findAgent,
    citations,
    cite,
    uncite: (index) => setCitations(activeId, (current) => current.filter((_, position) => position !== index)),
    root: chatRoot,
    sendToEach,
    canSteer: (draft) => takesSteer(active, draft, pick.current),
    takesGoal: (draft) => newGoalProblem(active, draft, target, pick.current) === null,
    cautionFor: (draft) => {
      const { taker } = recipientOf(active, draft, target, pick.current)
      return taker && modeCaution(taker, effectiveMode(active.chosenMode ?? defaultMode, taker))
    },
    resend,
    sendNow,
    editQueued,
    saveQueued,
    removeQueued,
    resume,
    stop,
    answer,
    attach,
    detach: ({ requestId }, path) => updateState(activeId, (current) => removeFile(current, requestId, path)),
    lost: isLost ? { error: reopenError } : null,
    retry,
    compact,
    setGoal,
    clear,
    note,
    history: readHistory,
    earlier,
    catalog,
    agents,
    loadCatalog,
    loadAgents,
    incoming,
    addChip,
    takeIncoming
  }
}
