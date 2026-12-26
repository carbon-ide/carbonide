import type { AdapterDescriptor, AdapterProvider, PermissionMode } from '../../../shared/adapters'
import {
  answerText,
  pathProblem,
  type ChatAgent,
  type ChatApi,
  type ChatCatalog,
  type ChatControl,
  type ChatEvent,
  type ChatMessage,
  type ChatPrompt,
  type ChatResult,
  type ChatStartedEvent,
  type FilesResult,
  type LeftOutSkill,
  type ModelChoice
} from '../../../shared/chat'
import { matchesFolder, type FolderIdentity } from '../../../shared/folder'
import {
  EMPTY_DRAFT,
  EMPTY_THREAD_STORE,
  THREADS_VERSION,
  isDraft,
  isEmptyDraft,
  type OnLimit,
  type Thread,
  type ThreadDraft,
  type ThreadItem,
  type ThreadLink,
  type ThreadStore,
  type ThreadsApi,
  type ThreadsChange
} from '../../../shared/threads'
import {
  EMPTY_CATALOG,
  NO_TARGET,
  agentFor,
  cannotJoin,
  draftOfItem,
  effectiveMode,
  missing,
  modeCaution,
  modelFor,
  newGoalProblem,
  recipientOf,
  sentItem,
  takesSteer,
  withoutModel,
  type ChatReply,
  type ChatTarget,
  type FollowUp,
  type PickChoice,
  type SendMode,
  type Sender
} from '../chat'
import {
  CONTINUE_PROMPT,
  EMPTY_CHAT,
  addFiles,
  applyChatEvent,
  awaitsSteer,
  endTurn,
  finishAsk,
  giveBack,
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
  stopCalls,
  taken,
  wholeText,
  withItem,
  withNotesAfter,
  type ChatAsk,
  type ChatItem,
  type ChatRecovery,
  type ChatState,
  type ChatText,
  type QueuedMessage
} from '../chatState'
import {
  EMPTY_DRAFT as EMPTY_MESSAGE,
  acceptFiles,
  draftOf,
  isEmptyDraft as isEmptyMessage,
  leftOutNotes,
  namesUnknownSkill,
  quoted,
  threadDraftOf,
  toMessage,
  withChip,
  type ContextChip,
  type Draft
} from '../draft'
import { readyAgents } from '../modelChoice'
import {
  SECTIONS,
  canResumeAtReset,
  choiceFields,
  choiceOf,
  compareThreads,
  draftPrompt,
  goesOnFrom,
  hasWork,
  historyOf,
  isPrompt,
  isReply,
  linkedThread,
  newThread,
  renewDraft,
  sideCommand,
  sideResult,
  sweepThread,
  threadReference,
  threadSection,
  threadStatus,
  threadTitle,
  titleFrom,
  withChoice,
  withoutAttempts,
  type ThreadSection,
  type ThreadStatus
} from './model'

export const UNDO_MS = 5000
const SAVE_DELAY_MS = 300
const SAVE_RETRY_MS = 5000
const SWEEP_MS = 15_000
/** The vendor's clock can be behind, so a limit can hold for a while after its reset. */
const LIMIT_RETRY_MS = 5 * 60_000
const LIMIT_GIVE_UP_MS = 30 * 60_000

/** A thread is saved whole again and again while it changes, so a long output or diff is cut in the saved copy. */
const MAX_SAVED_DETAIL = 10_000

const CUT_OFF = 'Carbonide closed before this turn finished. The edits so far are kept in the isolated copy.'
const GOES_ON_FROM = 'This thread goes on from'
const CHAT_CLOSED = 'The chat was closed.'
const LEFT_PROJECT = 'Stopped, because the project was closed.'
const BUSY_TURN = 'Wait for the current turn to finish, or stop it first.'

/** These say something about the agent of a thread, and nothing about a turn that may be over. */
const WITHOUT_TURN: ReadonlyArray<ChatEvent['event']['type']> = [
  'warning',
  'chat.agent',
  'context-usage',
  'goal',
  'instructions',
  'suggestion',
  'usage-limits'
]

/** What only matters while the app runs. */
type Live = Omit<ChatState, 'items' | 'status'> & {
  stopping: boolean
  /** The agent that the host named for this thread. Null until then, and while no agent is ready. */
  hostAgent: ChatAgent | null
}

function liveOf({ items: _items, status, ...rest }: ChatState, hostAgent: ChatAgent | null): Live {
  return { ...rest, stopping: status === 'stopping', hostAgent }
}

const NOT_LIVE: Live = liveOf({ ...EMPTY_CHAT, split: true }, null)

export type ThreadsState = {
  /** False until the saved threads are read. */
  ready: boolean
  threads: Thread[]
  live: Record<string, Live>
  openId: string | null
  /** The side chat that is open next to its parent. */
  sideId: string | null
  /** How many reads of files are under way for the message of each thread. A message sent now would leave them out. */
  reading: Record<string, number>
  /** The last action that can still be undone. */
  undo: string | null
  /** What the model picker shows for the open thread. */
  target: ChatTarget
  /** The files and skills of the project as they were last read. */
  catalog: ChatCatalog
  /** The vendors with their models. Null until they answered. */
  agents: AdapterDescriptor[] | null
}

export type ThreadManagerOptions = {
  root: string
  /** The folder that is open at `root`. Null while it is not known. */
  folder: () => FolderIdentity | null
  /** The permission mode that a new thread of the project starts in. */
  defaultMode: () => PermissionMode
  chat: ChatApi
  store: ThreadsApi
  onLimit: () => OnLimit
  hasTitleModel: () => boolean
  notice: (text: string) => void
  /** Gets the skills that the host left out, each time the catalog of the project is read. */
  onLeftOut?: (root: string, skills: LeftOutSkill[]) => void
  /** The host forgot the chats, because another folder was opened. It can be behind the same path. */
  onReleased: () => void
  now?: () => number
}

export type ThreadManager = ReturnType<typeof createThreadManager>

const EMPTY_STATE: ThreadsState = {
  ready: false,
  threads: [],
  live: {},
  openId: null,
  sideId: null,
  reading: {},
  undo: null,
  target: NO_TARGET,
  catalog: EMPTY_CATALOG,
  agents: null
}

export function chatState(state: ThreadsState, thread: Thread): ChatState {
  const { stopping, hostAgent: _hostAgent, ...rest } = state.live[thread.id] ?? NOT_LIVE
  return { ...rest, items: thread.items, status: thread.running ? (stopping ? 'stopping' : 'running') : 'idle' }
}

type Turn = {
  /** The provider that runs it. */
  provider: AdapterProvider | null
  /** It reached a usage limit itself. */
  limited: boolean
  /** The user stopped it, so its message must not be sent again by itself. */
  stopped: boolean
}

/** What to send to go on with a thread from an earlier launch whose last turn ended early. Reads it from the transcript. */
function savedRecovery({ items }: Thread): Omit<ChatRecovery, 'pause'> | null {
  const at = items.findLastIndex(isPrompt)
  const last = items[at]
  if (!last || !isPrompt(last)) {
    return null
  }
  const request = items.filter(isPrompt).findLast(({ text }) => text !== CONTINUE_PROMPT)?.text ?? null
  const began = hasWork(items.slice(at))
  return {
    draft: began ? { ...EMPTY_MESSAGE, text: CONTINUE_PROMPT } : draftOfItem(last),
    original: began || last.text === CONTINUE_PROMPT ? request : null
  }
}

/** The messages that wait in the queue go back to the message that the user is writing when the thread is read again. */
function savedDraft(draft: ThreadDraft, live: Live | undefined): ThreadDraft {
  const waiting = live?.queue.filter(({ id }) => !live.sending.some((sent) => sent.id === id)) ?? []
  if (waiting.length === 0) {
    return draft
  }
  const all = [...waiting.map((entry) => entry.draft), draftOf(draft)]
  const threads = all.flatMap((entry) => entry.threads ?? [])
  const files = all.flatMap((entry) => entry.files)
  const merged = {
    text: all.map(({ text }) => text).filter((text) => text.trim()).join('\n\n'),
    files: [...new Map(files.map((file) => [file.path, file])).values()],
    chips: all.reduce((sum, { chips }) => chips.reduce(withChip, sum), EMPTY_MESSAGE).chips,
    threads: [...new Map(threads.map((link) => [link.id, link])).values()]
  }
  return { ...draft, ...threadDraftOf(merged) }
}

function savedItem(item: ThreadItem): ThreadItem {
  if (item.kind !== 'tool' || Math.max(item.output.length, item.diff?.length ?? 0) <= MAX_SAVED_DETAIL) {
    return item
  }
  const { output, diff } = item
  return {
    ...item,
    output: output.length > MAX_SAVED_DETAIL ? `…${output.slice(-MAX_SAVED_DETAIL)}` : output,
    diff: diff && diff.length > MAX_SAVED_DETAIL ? `${diff.slice(0, MAX_SAVED_DETAIL)}…` : diff
  }
}

export function statusOf(state: ThreadsState, thread: Thread): ThreadStatus {
  return threadStatus(thread, state.live[thread.id]?.asks[0]?.type)
}

const SIDE_STATUSES: ThreadStatus[] = ['approval', 'input', 'limited', 'unread', 'working']

/** The most urgent status among the side chats of a thread, or null when none needs a look. */
export function sideStatusOf(state: ThreadsState, thread: Thread): ThreadStatus | null {
  const statuses = state.threads.filter((entry) => entry.parentId === thread.id).map((side) => statusOf(state, side))
  return SIDE_STATUSES.find((status) => statuses.includes(status)) ?? null
}

const BUSY: ThreadStatus[] = ['approval', 'input', 'working']

/** A side chat of the thread runs or waits for the user, which nobody would see in the archive. */
export function hasBusySide(state: ThreadsState, thread: Thread): boolean {
  return state.threads.some((entry) => entry.parentId === thread.id && BUSY.includes(statusOf(state, entry)))
}

/** An empty draft without side chats. A side chat can be reached only through its parent. */
function isUnused(threads: Thread[], thread: Thread): boolean {
  return isEmptyDraft(thread) && !threads.some((entry) => entry.parentId === thread.id && !isEmptyDraft(entry))
}

/** The threads of the list by section. Side chats belong to their parent, and an unused draft shows only while open. */
export function threadSections(state: ThreadsState): Array<{ section: ThreadSection; threads: Thread[] }> {
  const listed = state.threads.filter(
    (thread) => thread.parentId === null && (thread.id === state.openId || !isUnused(state.threads, thread))
  )
  return SECTIONS.map((section) => ({
    section,
    threads: listed.filter((thread) => threadSection(thread, statusOf(state, thread)) === section).sort(compareThreads)
  }))
}

/** Holds the threads of one project. React only shows them, so a turn goes on when its thread is not on screen. */
export function createThreadManager(options: ThreadManagerOptions) {
  const { root, chat, store, notice } = options
  const now = options.now ?? Date.now
  const listeners = new Set<() => void>()
  /** The threads whose current turn is a resume at the reset. */
  const resumedAtReset = new Set<string>()
  /**
   * The last turn of each thread, with the provider that runs it. An answer of the host about an earlier one must not
   * change it.
   */
  const turns = new Map<string, Turn>()
  /** The last title request of each thread. */
  const titleRequests = new Map<string, symbol>()
  /** Where the answers that the host has not confirmed yet go in their transcripts, in the order they were given. */
  let answerPlaces: Array<{ id: string; at: number }> = []
  /**
   * The message of each thread that starts a turn but still waits for the skills. The host does not know that turn, so
   * it cannot stop it.
   */
  const unsent = new Map<string, ChatItem>()
  /** Settles when the host was given the last steered message of a thread. */
  const steers = new Map<string, Promise<void>>()
  /** The model picker puts its rules here, because queued messages are sent without it. */
  const pick: { current: PickChoice } = { current: (thread, wanted) => wanted ?? thread.choice }
  /** What the user sent from the composer, oldest first. */
  let history: Draft[] = []
  /** The threads whose text field gets the focus when it is next on screen. */
  const wantsFocus = new Set<string>()
  /** Counts the reads of the catalog, so a slow one does not replace a newer one. */
  let catalogRead = 0
  let loadingAgents = false
  let state = EMPTY_STATE
  let key: string | null = null
  let disposed = false
  let released = false
  let saveFailed = false
  /** Counts the changes to save. Those after `savedRevision` are only in this window until the main process confirms them. */
  let revision = 0
  let savedRevision = 0
  /** Each thread as it was last saved. A thread that changes is a new object. */
  const savedThreads = new Map<string, Thread>()
  let isSaving = false
  /** The list of agents is asked for again, for threads that are due. */
  let askingAgents = false
  let restore: (() => void) | null = null
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let undoTimer: ReturnType<typeof setTimeout> | undefined

  function set(change: Partial<ThreadsState>): void {
    if (disposed) {
      return
    }
    const saves = change.threads !== undefined || change.openId !== undefined
    state = { ...state, ...change }
    if (saves && key !== null) {
      revision += 1
      // Text can stream in many small parts, so they are saved together.
      saveTimer ??= setTimeout(save, SAVE_DELAY_MS)
    }
    for (const listener of [...listeners]) {
      listener()
    }
  }

  /** What the main process does not have yet. `confirm` is for when it has written that. */
  function unsaved(): { change: ThreadsChange; confirm: () => void } {
    const { threads } = state
    const saving = revision
    const ids = threads.map((thread) => thread.id)
    const listed = new Set(ids)
    for (const id of [...savedThreads.keys()]) {
      if (!listed.has(id)) {
        // Its file goes away, so an undo has to save the thread again.
        savedThreads.delete(id)
      }
    }
    const changed = threads.filter((thread) => savedThreads.get(thread.id) !== thread)
    return {
      change: {
        index: { version: THREADS_VERSION, openThreadId: state.openId, threads: ids },
        changed: changed.map((thread) => ({
          ...thread,
          items: thread.items.map(savedItem),
          draft: savedDraft(thread.draft, state.live[thread.id])
        }))
      },
      confirm: () => {
        saveFailed = false
        // A flush can have saved a later state in the meantime.
        if (saving > savedRevision) {
          savedRevision = saving
          changed.forEach((thread) => savedThreads.set(thread.id, thread))
        }
      }
    }
  }

  function clearSaveTimers(): void {
    clearTimeout(saveTimer)
    clearTimeout(retryTimer)
    saveTimer = undefined
    retryTimer = undefined
  }

  function save(): void {
    clearSaveTimers()
    // What changes during a save goes into the next one.
    if (key === null || isSaving) {
      return
    }
    const { change, confirm } = unsaved()
    isSaving = true
    store.save(key, change).then(
      () => {
        isSaving = false
        confirm()
        if (!disposed && savedRevision !== revision) {
          saveTimer ??= setTimeout(save, SAVE_DELAY_MS)
        }
      },
      () => {
        isSaving = false
        // A flush can have written these changes too.
        if (disposed || savedRevision === revision) {
          return
        }
        retryTimer ??= setTimeout(save, SAVE_RETRY_MS)
        if (!saveFailed) {
          saveFailed = true
          notice('The threads could not be saved. Carbonide keeps trying.')
        }
      }
    )
  }

  /** Saves what is not confirmed yet before it returns, because this window is about to drop it. */
  function flush(): void {
    clearSaveTimers()
    if (key === null || savedRevision === revision) {
      return
    }
    const { change, confirm } = unsaved()
    const result = store.flush(key, change)
    if (result.ok) {
      confirm()
    } else {
      notice(`The last changes to the threads were not saved. ${result.error}`)
    }
  }

  function find(id: string | null): Thread | undefined {
    return state.threads.find((thread) => thread.id === id)
  }

  function update(id: string, change: (thread: Thread) => Thread): void {
    set({ threads: state.threads.map((thread) => (thread.id === id ? change(thread) : thread)) })
  }

  function isSeen(id: string): boolean {
    return id === state.openId || id === state.sideId
  }

  /**
   * The thread, or the parent of a side chat, was settled or archived after the current turn of the thread started. A
   * side chat that the user goes on with later does not reopen its parent, but the user is not done with it.
   */
  function isDone(thread: Thread): boolean {
    return [thread, find(thread.parentId)].some(
      (entry) => entry && Math.max(entry.settledAt ?? -Infinity, entry.archivedAt ?? -Infinity) >= thread.activeAt
    )
  }

  function setLive(id: string, change: Partial<Live>): void {
    set({ live: { ...state.live, [id]: { ...(state.live[id] ?? NOT_LIVE), ...change } } })
  }

  function updateChat(id: string, change: (chat: ChatState) => ChatState, fields: Partial<Thread> = {}): void {
    const thread = find(id)
    if (!thread) {
      return
    }
    const next = change(chatState(state, thread))
    set({
      threads: state.threads.map((entry) =>
        entry.id === id ? { ...entry, items: next.items, running: next.status !== 'idle', ...fields } : entry
      ),
      live: { ...state.live, [id]: liveOf(next, state.live[id]?.hostAgent ?? null) }
    })
  }

  /** Like `updateChat`, for a change that adds or removes items before the end. Answers on their way keep their place. */
  function reshapeChat(id: string, change: (chat: ChatState) => ChatState, fields: Partial<Thread> = {}): void {
    const before = find(id)?.items ?? []
    updateChat(id, change, fields)
    const after = find(id)?.items ?? []
    for (const place of answerPlaces.filter((entry) => entry.id === id)) {
      const last = before.slice(0, place.at).findLast((item) => after.includes(item))
      place.at = last ? after.indexOf(last) + 1 : 0
    }
  }

  function note(id: string, text: string): void {
    updateChat(id, (current) => withItem(current, { kind: 'note', text }))
  }

  /** The user stopped the turn of the thread, so its message must not be sent again by itself. */
  function markStopped(id: string): void {
    const turn = turns.get(id)
    if (turn) {
      turn.stopped = true
    }
    if (find(id)?.limit) {
      // The limit from before the turn stays until the host accepts it. A new object also keeps an earlier undo from
      // turning the resume on again.
      update(id, (current) => ({ ...current, limit: current.limit && { ...current.limit, resume: false } }))
    }
  }

  /** Asks the host which agent the thread has, or which one its first turn would use. */
  function findAgent(id: string): void {
    const found = (hostAgent: ChatAgent | null): void => {
      if (find(id) && (hostAgent !== null || state.live[id]?.hostAgent)) {
        setLive(id, { hostAgent })
      }
    }
    chat.agent(id).then(
      (result) => found(result.ok ? result.agent : null),
      () => found(null)
    )
  }

  /** The agent of the next message. Null until it is known, and while none is ready. */
  function agentOf(id: string | null): ChatAgent | null {
    const picked = id === state.openId ? state.target.provider : null
    const provider = picked ?? find(id)?.provider ?? null
    return agentFor((id !== null && state.live[id]?.hostAgent) || null, state.target.agents, provider)
  }

  /** The mode that the user wants. One that was chosen for another folder at the same path does not count. */
  function wantedMode({ mode }: Thread): PermissionMode {
    const folder = options.folder()
    const holds = mode && (matchesFolder(folder, mode.folder) || (folder === null && mode.folder === null))
    return holds ? mode.value : options.defaultMode()
  }

  /**
   * What decides where a message of the thread goes. `picked` is the model that the picker shows. Without it, the rules of
   * the picker decide, except for a side chat, which keeps the model that it started with.
   */
  function senderOf(thread: Thread, picked: ModelChoice | null = null): Sender {
    const own = choiceOf(thread)
    const known = { state: thread, choice: own }
    return {
      state: chatState(state, thread),
      own,
      picked: picked ?? (thread.parentId === null ? pick.current(known) : own),
      pick: (wanted) => pick.current(known, wanted),
      hostAgent: state.live[thread.id]?.hostAgent ?? null,
      target: state.target
    }
  }

  /** Text for the next message that a running turn cannot get. The start of a turn that has it is still under way. */
  function hasUndelivered({ id, undelivered }: Thread): boolean {
    return undelivered.length > 0 && !state.live[id]?.starting
  }

  /**
   * Runs one request and gives its result to `refused` or `accepted`, unless the project was left by then. After that, the
   * queue of the thread can go on.
   */
  function request(
    id: string,
    work: Promise<ChatResult>,
    refused: (error: string, unknown: boolean) => void,
    accepted: () => void = () => undefined
  ): void {
    const settle = (result: ChatResult): void => {
      if (disposed) {
        return
      }
      if (result.ok) {
        accepted()
      } else {
        refused(result.error, result.unknown === true)
      }
      advance(id)
    }
    work.then(settle, () => settle({ ok: false, error: 'The host did not answer.', unknown: true }))
  }

  /** Skills are only loaded with the composer's picker, so a message that names another one waits until they are read. */
  async function deliver(
    id: string,
    draft: Draft,
    item: ChatItem,
    send: (message: ChatPrompt) => Promise<ChatResult>
  ): Promise<ChatResult> {
    const sendWith = async (catalog: ChatCatalog): Promise<ChatResult> => {
      const result = await send(toMessage(draft, catalog.skills))
      const notes = leftOutNotes(draft.text, catalog)
      // A message that was refused gets its notes with its next try.
      if ((result.ok || result.unknown) && notes.length > 0) {
        reshapeChat(id, (current) => withNotesAfter(current, item, notes))
      }
      return result
    }
    const known = state.catalog
    if (!namesUnknownSkill(draft.text, known.skills)) {
      return sendWith(known)
    }
    // No skills is an answer too. Only a read that failed leaves the ones from before.
    const found = await chat.catalog(root).catch(() => known)
    if (disposed) {
      // Nobody could stop a turn that starts now.
      return { ok: false, error: CHAT_CLOSED }
    }
    options.onLeftOut?.(root, found.leftOut ?? [])
    return sendWith(found)
  }

  /** Like `deliver`, for a steered message. It waits for the ones before it, which can still wait for the skills. */
  async function deliverInOrder(...[id, draft, item, send]: Parameters<typeof deliver>): Promise<ChatResult> {
    const before = steers.get(id)
    let settle: () => void = () => undefined
    const handed = new Promise<void>((resolve) => {
      settle = resolve
    })
    steers.set(id, handed)
    const done = (): void => {
      settle()
      if (steers.get(id) === handed) {
        steers.delete(id)
      }
    }
    try {
      return await deliver(id, draft, item, async (message) => {
        if (before) {
          await before
          if (disposed) {
            return { ok: false, error: CHAT_CLOSED }
          }
        }
        const result = send(message)
        // The next one does not wait for the answer.
        done()
        return result
      })
    } finally {
      done()
    }
  }

  /** Starts a turn with a message. Without a choice, it goes to the model that the thread has. */
  function post(
    id: string,
    draft: Draft,
    {
      choice = null,
      refused = null,
      goal,
      queuedId,
      original = null,
      again = false,
      atReset = false
    }: {
      choice?: ModelChoice | null
      /** Why the model that the message names is not used. */
      refused?: string | null
      goal?: string
      /** The queued message that the draft comes from. It leaves the queue only when the host took it. */
      queuedId?: string
      /** The request that the message goes on with. */
      original?: string | null
      /** The agent did not get the last message, and this is the same one. */
      again?: boolean
      /** The thread goes on by itself, because its limit was reset. */
      atReset?: boolean
    } = {}
  ): boolean {
    const thread = find(id)
    if (!thread || thread.running) {
      return false
    }
    resumedAtReset.delete(id)
    const chosen = choice ?? choiceOf(thread)
    const { prompt } = toMessage(draft)
    const turn: Turn = { provider: chosen?.provider ?? null, limited: false, stopped: false }
    turns.set(id, turn)
    /** Changes the limit from before this turn. One that the turn itself reached stays. */
    const changeLimit = (change: (limit: NonNullable<Thread['limit']>) => Thread['limit']): void => {
      if (find(id)?.limit && turns.get(id) === turn && !turn.limited) {
        update(id, (current) => ({ ...current, limit: current.limit && change(current.limit) }))
      }
    }
    const { undelivered } = thread
    const linked = (draft.threads ?? [])
      .flatMap((link) => find(link.id) ?? [])
      .flatMap((other) => linkedThread(other, goesOnFrom(other, id, find)))
    // What is sent as new must not be in the history as well.
    const earlier = historyOf(
      again ? { ...thread, items: withoutAttempts(thread.items, prompt) } : thread
    ).filter((message) => !undelivered.some(({ text }) => text === message.text))
    const added = [...undelivered, ...linked.map((message): ChatMessage => ({ ...message, linked: true }))]
    const first = isDraft(thread)
    const taker = agentFor(state.live[id]?.hostAgent ?? null, state.target.agents, chosen?.provider ?? null)
    const wanted = wantedMode(thread)
    // Nobody is there to choose a mode when a thread goes on by itself, so the host decides about the thread's own.
    const mode = atReset && !taker ? wanted : effectiveMode(wanted, taker)
    const folder = options.folder()
    const item: ChatText = { ...sentItem(draft, refused), ...(linked.length > 0 ? { linked } : {}) }
    /** A message that waited in the queue is not one that the user writes now. */
    const byItself = atReset || queuedId !== undefined
    updateChat(
      id,
      (current) => ({
        ...startTurn(
          refused ? withItem(current, { kind: 'note', text: refused }) : current,
          item,
          { draft, original, goal },
          queuedId
        ),
        turnChoice: chosen
      }),
      {
        ...(chosen ? choiceFields(chosen) : {}),
        title: thread.title || titleFrom(prompt),
        activeAt: now(),
        unread: byItself && thread.unread,
        settledAt: null,
        // Only a message from the user brings a snoozed thread back.
        snoozedUntil: byItself ? thread.snoozedUntil : null,
        archivedAt: null,
        // A later change of the project's default is for new threads. While no agent is known, Supervised is only for
        // this message, so the thread keeps the mode that the user wants.
        mode: { value: taker && mode ? mode : wanted, folder },
        ...(chosen ? { sent: { ...thread.sent, [chosen.provider]: chosen } } : {})
      }
    )
    unsent.set(id, item)
    request(
      id,
      deliver(id, draft, item, async (message) => {
        if (unsent.get(id) !== item) {
          // Stop already ended this turn here, and another one may run by now.
          return { ok: false, error: 'The turn was stopped.' }
        }
        unsent.delete(id)
        const text = wholeText(message)
        const { starting, request: sent } = state.live[id] ?? NOT_LIVE
        if (starting === item && sent && sent.text !== text) {
          // The skills are in the text only now, and the host compares it when the user goes on with this request.
          setLive(id, { request: { ...sent, text } })
        }
        return chat.send({
          chatId: id,
          root,
          folder,
          ...message,
          ...(original === null ? {} : { original }),
          ...(goal === undefined ? {} : { goal }),
          // The host refuses this for an agent without Supervised, and the thread then says to choose a mode.
          permissionMode: mode ?? 'supervised',
          // The user chose from the modes of this agent, so the turn must not go to another one.
          ...(chosen ?? (taker ? { provider: taker.provider } : {})),
          ...(thread.runId ? { runId: thread.runId } : {}),
          ...(earlier.length > 0 ? { history: earlier } : {}),
          ...(added.length > 0 ? { added } : {})
        })
      }),
      (error) => {
        // The end of the turn can arrive as an event first. It already said why, and the user can have gone on since.
        const ends = find(id)?.running && turns.get(id) === turn
        const stopped = state.live[id]?.stopping === true
        reshapeChat(
          id,
          (current) => refuseTurn(current, item, error, queuedId),
          ends ? { unread: !stopped && !isSeen(id), ...(stopped ? {} : { snoozedUntil: null }) } : {}
        )
        if (atReset) {
          // The limit stays on screen with its Resume. By itself, the thread would be refused again and again.
          changeLimit((limit) => ({ ...limit, resume: false }))
        }
        findAgent(id)
      },
      () => {
        changeLimit(() => null)
        updateChat(id, (current) => taken(current, item))
        update(id, (current) => ({
          ...current,
          undelivered: current.undelivered.filter((message) => !undelivered.includes(message))
        }))
        if (!taker) {
          findAgent(id)
        }
      }
    )
    if (first && !thread.titleFixed) {
      void writeTitle(id, prompt)
    }
    return true
  }

  /** Gives a message to the running turn, one from the queue or one that the user just sent. */
  function steer(id: string, entry: QueuedMessage): void {
    const thread = find(id)
    if (!thread) {
      return
    }
    const sender = senderOf(thread)
    const { turnId, queue } = sender.state
    if (turnId === null) {
      return
    }
    const { draft } = entry
    const { refused } = modelFor(sender, draft)
    // Each try has an id of its own, because an agent can ignore an id that it had before.
    const messageId = crypto.randomUUID()
    const item: ChatText = { ...sentItem(draft, refused), messageId }
    const unused: ChatItem | null = refused ? { kind: 'note', text: refused } : null
    const queued = queue.includes(entry)
    updateChat(
      id,
      (current) => ({
        ...(queued ? markSending(current, entry.id, item) : { ...current, steered: [...current.steered, entry.id] }),
        items: [...current.items, ...(unused ? [unused] : []), item],
        split: true
      }),
      { activeAt: now(), settledAt: null, snoozedUntil: null, archivedAt: null }
    )
    request(
      id,
      // The agent can go on to another turn while the skills are read, and only the host knows for sure which one runs.
      deliverInOrder(id, draft, item, (message) => chat.steer({ chatId: id, turnId, messageId, ...message })),
      (error, unknown) =>
        reshapeChat(id, (latest) => {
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
        }),
      () => updateChat(id, (current) => taken(current, item, entry.id))
    )
  }

  /** Starts a turn, or gives the message to the one that runs. What that one cannot take waits in the queue. */
  function dispatch(id: string, draft: Draft, followUp: FollowUp, picked: ModelChoice | null = null): void {
    const thread = find(id)
    if (!thread) {
      return
    }
    const entry = { id: crypto.randomUUID(), draft }
    if (!thread.running) {
      post(id, draft, modelFor(senderOf(thread, picked), draft))
    } else if (followUp === 'steer' && !hasUndelivered(thread) && takesSteer(senderOf(thread), draft)) {
      steer(id, entry)
    } else {
      updateChat(id, (current) => ({ ...current, queue: [...current.queue, entry] }))
    }
  }

  /** Sends the next message of the queue if it is due. Each event and each answer of the host can make it due. */
  function advance(id: string): void {
    const thread = find(id)
    if (!thread || disposed) {
      return
    }
    const current = chatState(state, thread)
    const { queue, sending, status, paused, urgent, editing, changingGoal, turnId, refusedBy } = current
    if (queue.length === 0) {
      return
    }
    if (status === 'idle') {
      const [next] = queue
      // The user is done with a thread that is settled or archived, so only a message sent now goes on there.
      const isOver = [thread, find(thread.parentId)].some((entry) => entry && (entry.settledAt ?? entry.archivedAt) !== null)
      // One that is still on its way can come back to its place, so the ones after it wait.
      const isDue = next && (urgent.includes(next.id) || (!paused && !isOver && !awaitsSteer(current)))
      if (next && isDue && editing !== next.id && sending.length === 0) {
        post(id, next.draft, { ...modelFor(senderOf(thread), next.draft), queuedId: next.id })
      }
    } else if (status === 'running' && turnId !== null && !changingGoal && !sendsUrgent(current)) {
      const sender = senderOf(thread)
      // A message that this turn cannot take waits for its end, and the ones after it can still join.
      const next = queue.find(
        (entry) =>
          urgent.includes(entry.id) &&
          editing !== entry.id &&
          refusedBy[entry.id] !== turnId &&
          !hasUndelivered(thread) &&
          !cannotJoin(sender, entry.draft)
      )
      if (next) {
        steer(id, next)
      }
    }
  }

  /** `urgent` is a stop for a message that the user sent now, which starts the next turn. */
  function stopTurn(id: string, by: 'user' | 'urgent'): void {
    const thread = find(id)
    if (!thread?.running) {
      return
    }
    // After a Stop from the user, the messages that were sent now wait for Resume like the rest of the queue.
    const stopped = (current: ChatState): ChatState => ({
      ...current,
      status: 'stopping',
      ...(by === 'user' ? { urgent: [], paused: true } : {})
    })
    const { paused } = state.live[id] ?? NOT_LIVE
    const turn = turns.get(id)
    const waiting = unsent.get(id)
    markStopped(id)
    if (waiting) {
      unsent.delete(id)
      reshapeChat(
        id,
        (current) =>
          applyChatEvent(stopped(giveBack(current, waiting)), {
            type: 'session.ended',
            sessionId: '',
            reason: 'cancelled'
          }),
        { activeAt: now() }
      )
      return
    }
    updateChat(id, stopped)
    request(id, chat.stop(id), (error) => {
      // A refused Stop can be tried again. The turn may also have ended by itself in the meantime.
      if (find(id)?.running && state.live[id]?.stopping && turns.get(id) === turn) {
        updateChat(id, (current) => ({
          ...withItem(current, { kind: 'error', text: error }),
          status: 'running',
          // Only the pause of this Stop is undone, not one from before.
          paused: current.paused && (by === 'urgent' || paused)
        }))
      }
    })
  }

  /** Work that the user asks for without a message. */
  function startOther(id: string, change: (current: ChatState) => ChatState): void {
    turns.set(id, { provider: find(id)?.provider ?? null, limited: false, stopped: false })
    updateChat(id, change, { activeAt: now(), settledAt: null, snoozedUntil: null, archivedAt: null })
  }

  function control(
    id: string,
    change: ChatControl,
    refused: (current: ChatState) => ChatState,
    accepted: (current: ChatState) => ChatState = (current) => current
  ): void {
    request(
      id,
      chat.control({ chatId: id, control: change }),
      (error) => updateChat(id, (current) => refused(withItem(current, { kind: 'error', text: error }))),
      () => updateChat(id, accepted)
    )
  }

  function compact(id: string): void {
    const thread = find(id)
    if (!thread) {
      return
    }
    const problem = missing(chatState(state, thread), 'compact', 'compacting') ?? (thread.running ? BUSY_TURN : null)
    if (problem) {
      note(id, problem)
      return
    }
    // The end arrives as `session.ended`, like the end of a turn.
    startOther(id, (current) => startWork(current))
    control(id, { type: 'compact' }, refuseWork)
  }

  function setGoal(id: string, objective: string | null, paused?: boolean, draft: Draft = EMPTY_MESSAGE): boolean {
    if (objective && paused === undefined) {
      // The composer is emptied now, so a goal that is refused can be recalled with its files and chips.
      history = [...history, draft]
    }
    const thread = find(id)
    if (!thread) {
      return false
    }
    const sender = senderOf(thread)
    const holds = !thread.running
    // A turn that starts for the goal goes to the picked agent. Any other change is for the conversation that has it.
    const problem = objective && !paused ? newGoalProblem(sender, draft) : missing(sender.state, 'goals', 'goals')
    if (problem) {
      note(id, problem)
      return false
    }
    if (objective && !paused && holds) {
      if (!modeOf(id)) {
        note(id, 'Choose a permission mode first.')
        return false
      }
      // Only a turn makes the agent work, so a goal without one would just sit there.
      const lead = paused === false ? 'Continue with this goal' : 'Work on this goal'
      const message = { ...draft, text: `${lead}: ${objective}` }
      post(id, message, { ...modelFor(sender, message), goal: objective })
      return true
    }
    if (holds) {
      // This is not the message of a turn, so its end must not offer the last message again.
      startOther(id, (current) => ({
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
    const before = sender.state.goal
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
  }

  /**
   * Goes on after a turn that ended early. The choice is the one that the picker shows. Without it, the thread keeps its
   * own, which the vendor may not offer any more.
   */
  function goOn(id: string, choice?: ModelChoice | null, atReset = false): boolean {
    const thread = find(id)
    const recovery = state.live[id]?.recovery ?? (thread ? savedRecovery(thread) : null)
    if (!thread || thread.running || !recovery) {
      return false
    }
    const { original, goal } = recovery
    // The picker shows the model that the message named, unless the user picked another one since then.
    const draft = withoutModel(recovery.draft)
    const at = thread.items.findLastIndex(isPrompt)
    const last = thread.items[at]
    // The agent did not get this message, so it is not a part of what was said before.
    const again =
      last !== undefined &&
      isPrompt(last) &&
      last.text === toMessage(draft).prompt &&
      !hasWork(thread.items.slice(at))
    return post(id, draft, { choice, original, goal, atReset, again })
  }

  /**
   * Asks the title model, if the user set one up. Returns false when the title must come from the prompt. A request that
   * is not the last one of its thread changes nothing.
   */
  async function writeTitle(id: string, prompt: string): Promise<boolean> {
    const request = Symbol(id)
    titleRequests.set(id, request)
    if (!options.hasTitleModel()) {
      return false
    }
    const result = await store.title(prompt).catch(() => ({ ok: false as const, error: 'The title model did not answer.' }))
    if (titleRequests.get(id) !== request) {
      return true
    }
    if (!result.ok) {
      notice(result.error)
      return false
    }
    update(id, (thread) => (thread.titleFixed ? thread : { ...thread, title: result.title }))
    return true
  }

  function take({ chatId, event }: ChatEvent): void {
    const thread = find(chatId)
    if (!thread) {
      return
    }
    if (event.type === 'chat.released') {
      if (!released) {
        released = true
        options.onReleased()
      }
    } else if (event.type === 'chat.started') {
      const { provider, runId, branch }: ChatStartedEvent = event
      const turn = turns.get(chatId)
      if (turn) {
        turn.provider = provider
      }
      nameProvider(thread, provider)
      update(chatId, (current) => ({ ...current, runId, branch }))
    } else if (thread.running || WITHOUT_TURN.includes(event.type)) {
      if (event.type === 'session.started') {
        nameProvider(thread, event.provider)
      }
      // A turn that was stopped when the project was left can still send events after the user came back. A warning is
      // always shown, because a host that restarts sends one to the threads whose turn is over.
      updateChat(chatId, (current) => applyChatEvent(current, event), changesFrom(thread, event))
      advance(chatId)
    }
  }

  /** The host picked the provider of a turn for which nobody chose one. */
  function nameProvider({ id, provider: known }: Thread, provider: AdapterProvider): void {
    // The user can pick another provider for the next message while the turn starts.
    if (!known) {
      update(id, (current) => ({ ...current, provider }))
    }
    if (!state.live[id]?.turnChoice) {
      setLive(id, { turnChoice: { provider } })
    }
  }

  /** What an event means for the place of its thread in the list. */
  function changesFrom(thread: Thread, event: ChatEvent['event']): Partial<Thread> {
    if (event.type === 'permission' || event.type === 'question') {
      return { snoozedUntil: null, settledAt: null }
    }
    if (event.type !== 'session.ended') {
      return {}
    }
    const ended = { activeAt: now(), unread: thread.unread || (!isSeen(thread.id) && event.reason !== 'cancelled') }
    if (event.reason !== 'error') {
      return ended
    }
    if (!event.usagePause) {
      return { ...ended, snoozedUntil: null }
    }
    const reported = event.usagePause.resetsAt === null ? null : event.usagePause.resetsAt * 1000
    // Without a time, or with one that is long over, there is nothing to wait for, so the user decides. A thread that the
    // user is done with must not go on by itself.
    const waits = reported !== null && now() - reported <= LIMIT_GIVE_UP_MS && !isDone(thread)
    // A limit that still holds after its reset is the one that the thread already waited for, so that choice stays.
    const stillHolds = resumedAtReset.has(thread.id) && reported !== null && reported <= now()
    const wanted = !waits ? 'ask' : stillHolds ? 'resume' : options.onLimit()
    const turn = turns.get(thread.id)
    if (turn) {
      turn.limited = true
    }
    const provider = turn?.provider ?? null
    // The user can pick another provider for the next message while the turn runs. That one has not reached a limit. A
    // turn that the user stopped can still reach one before it ends.
    const action = wanted === 'resume' && (provider !== thread.provider || turn?.stopped) ? 'ask' : wanted
    const resetsAt =
      action !== 'ask' && reported !== null && reported <= now() ? now() + LIMIT_RETRY_MS : reported
    return {
      ...ended,
      limit: { resetsAt, resume: action === 'resume', ...(provider ? { provider } : {}) },
      // While the thread only waits longer for the same limit, nothing needs the user.
      snoozedUntil:
        action === 'snooze' ? resetsAt : action === 'resume' && stillHolds ? thread.snoozedUntil : null
    }
  }

  function open(id: string): void {
    const thread = find(id)
    if (!thread) {
      return
    }
    const main = find(thread.parentId) ?? thread
    const side = main === thread ? null : thread
    const kept = side ?? (find(state.sideId)?.parentId === main.id ? find(state.sideId) : null)
    const appeared = [main.id, kept?.id].filter((entry) => entry !== undefined && !isSeen(entry))
    set({
      openId: main.id,
      sideId: kept?.id ?? null,
      threads: state.threads
        // An unused draft that nobody looks at has nothing to come back for, unless files are on their way to it.
        .filter(
          (entry) =>
            entry.id === main.id ||
            entry.id === kept?.id ||
            state.reading[entry.id] ||
            !isUnused(state.threads, entry)
        )
        .map((entry) => (entry.unread && (entry.id === main.id || entry.id === kept?.id) ? { ...entry, unread: false } : entry))
    })
    appeared.forEach((entry) => entry && findAgent(entry))
  }

  /** Opens an empty draft. It has no model of its own, so the preferences for new threads decide. */
  function openDraft(): void {
    const empty = state.threads.find((thread) => thread.parentId === null && isUnused(state.threads, thread))
    const draft = empty ? renewDraft(empty) : newThread({ now: now() })
    set({ threads: [draft, ...state.threads.filter((thread) => thread.id !== draft.id)] })
    open(draft.id)
  }

  function openNext(order: Thread[], id: string): void {
    const at = order.findIndex((thread) => thread.id === id)
    const next = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0))].find((thread) => find(thread.id))
    if (next) {
      open(next.id)
    } else {
      openDraft()
    }
  }

  /** Remembers how to undo the last action for a few seconds. */
  function undoable(label: string, undo: () => void): void {
    clearTimeout(undoTimer)
    restore = undo
    set({ undo: label })
    undoTimer = setTimeout(() => {
      restore = null
      set({ undo: null })
    }, UNDO_MS)
  }

  function place(
    id: string,
    label: string,
    change: Partial<Pick<Thread, 'pinned' | 'settledAt' | 'snoozedUntil' | 'archivedAt'>>
  ): void {
    const thread = find(id)
    if (!thread) {
      return
    }
    const { pinned, settledAt, snoozedUntil, archivedAt } = thread
    // The user is done with a thread that is settled or archived, so it and its side chats must not go on by themselves.
    const done = Boolean(change.settledAt ?? change.archivedAt)
    /** The limits without their resume, and as they were. A limit that changed since then is not in here. */
    const stopped = new Map<Thread['limit'], Thread['limit']>()
    const limitOf = (entry: Thread): Thread['limit'] => {
      if (!done || !entry.limit?.resume || (entry.id !== id && entry.parentId !== id)) {
        return entry.limit
      }
      const limit = { ...entry.limit, resume: false }
      stopped.set(limit, entry.limit)
      return limit
    }
    const apply = (fields: typeof change, nextLimit: (entry: Thread) => Thread['limit']): void =>
      set({
        threads: state.threads.map((entry) => {
          const limit = nextLimit(entry)
          const placed = entry.id === id ? { ...entry, ...fields } : entry
          return limit === entry.limit ? placed : { ...placed, limit }
        })
      })
    apply(change, limitOf)
    undoable(label, () => {
      apply({ pinned, settledAt, snoozedUntil, archivedAt }, (entry) => stopped.get(entry.limit) ?? entry.limit)
      advanceWithSides(id)
    })
  }

  /** The user goes on with a thread that was settled or archived, and its queue and those of its side chats waited. */
  function advanceWithSides(id: string): void {
    state.threads.filter((entry) => entry.id === id || entry.parentId === id).forEach((entry) => advance(entry.id))
  }

  /**
   * Asks the question of the draft in a new side chat. Without a question, the draft waits there for one. Without a
   * choice, the side chat uses the model of the thread. It always uses its permission mode.
   */
  function startSide(fromId: string, fields: Partial<ThreadDraft>, choice?: ModelChoice | null): void {
    const from = find(fromId)
    if (!from) {
      return
    }
    const draft = { ...EMPTY_DRAFT, ...fields }
    const asks = draft.text.trim() !== ''
    const side = withChoice(
      newThread({
        now: now(),
        parentId: from.parentId ?? from.id,
        // A side chat of a side chat belongs to the main thread, so its parent is not where it goes on from.
        ...(from.parentId === null ? {} : { forkOf: { id: from.id, copied: 0 } }),
        context: historyOf(from),
        mode: from.mode,
        draft: asks ? EMPTY_DRAFT : draft
      }),
      choice ?? choiceOf(from)
    )
    set({ threads: [...state.threads, side] })
    open(side.id)
    if (asks) {
      dispatch(side.id, { ...draftOf(draft), text: draftPrompt(draft) }, 'queue')
    }
  }

  /**
   * Sends the draft of a thread to the picked model, or gives it to the running turn as `followUp` says. Each other model
   * gets the draft in a new thread of its own.
   */
  function submit(
    id: string,
    {
      mode = 'stay',
      followUp = 'queue',
      picked = null,
      others = []
    }: { mode?: SendMode; followUp?: FollowUp; picked?: ModelChoice | null; others?: ModelChoice[] } = {}
  ): void {
    const thread = find(id)
    if (!thread) {
      return
    }
    const { draft } = thread
    const own = draftOf(draft)
    const question = draft.quote === null ? sideCommand(draft.text) : null
    if (question === null && isEmptyMessage(own)) {
      return
    }
    history = [...history, own]
    if (question !== null) {
      update(id, (current) => ({ ...current, draft: EMPTY_DRAFT }))
      startSide(id, { ...draft, text: question }, picked)
      return
    }
    const message = { ...own, text: draftPrompt(draft) }
    const order = threadSections(state).flatMap(({ section, threads }) =>
      section === 'Pinned' || section === 'Active' ? threads : []
    )
    // A fork that has not sent anything yet is the start of each of the threads.
    const start: Partial<Thread> =
      isDraft(thread) && thread.context.length > 0
        ? {
            context: thread.context,
            forkOf: thread.forkOf,
            items: thread.items.filter((item) => item.kind === 'note' && item.text.startsWith(GOES_ON_FROM))
          }
        : {}
    const added = others.map((choice) => withChoice(newThread({ ...start, now: now() }), choice))
    set({
      threads: [...added, ...state.threads.map((entry) => (entry.id === id ? { ...entry, draft: EMPTY_DRAFT } : entry))]
    })
    dispatch(id, message, followUp, picked)
    for (const entry of added) {
      // A model that the message names is for the first thread only.
      post(entry.id, withoutModel(message))
    }
    if (mode === 'background') {
      openDraft()
    } else if (mode === 'next') {
      openNext(order, id)
    } else {
      open(id)
    }
  }

  /** Null when the agent offers neither the wanted mode nor Supervised, so the user must choose. */
  function modeOf(id: string): PermissionMode | null {
    const thread = find(id)
    return thread ? effectiveMode(wantedMode(thread), agentOf(id)) : 'supervised'
  }

  function editMessage(id: string, change: (draft: Draft) => Draft): void {
    update(id, (thread) => ({ ...thread, draft: { ...thread.draft, ...threadDraftOf(change(draftOf(thread.draft))) } }))
  }

  function countReading(id: string, change: 1 | -1): void {
    set({ reading: { ...state.reading, [id]: (state.reading[id] ?? 0) + change } })
  }

  /** `asks` is whether a due thread whose agent is not listed makes it ask for the agents again. */
  function sweep(asks = true): void {
    const time = now()
    // A side chat that runs or waits to resume keeps its parent from settling, because that would end its resume.
    const kept = new Set(state.threads.filter((side) => side.running || side.limit?.resume).map((side) => side.parentId))
    const swept = state.threads.map((thread) =>
      sweepThread(
        thread,
        thread.running || kept.has(thread.id) || (state.live[thread.id]?.asks.length ?? 0) > 0,
        time
      )
    )
    if (swept.some((thread, index) => thread !== state.threads[index])) {
      set({ threads: swept })
    }
    resumeReset(asks)
  }

  /** The limit of the thread was reset, and the thread goes on by itself. */
  function isDue(thread: Thread): boolean {
    const { limit, running } = thread
    return (
      !running && limit?.resume === true && limit.resetsAt !== null && limit.resetsAt <= now() && canResumeAtReset(thread)
    )
  }

  function goOnAtReset(id: string): void {
    if (goOn(id, null, true)) {
      resumedAtReset.add(id)
    }
  }

  /** Goes on with the threads whose limit was reset, each in its own permission mode. */
  function resumeReset(asks = false): void {
    const unlisted: string[] = []
    for (const thread of state.threads) {
      const { id, provider } = thread
      if (!isDue(thread)) {
        continue
      }
      if (agentFor(state.live[id]?.hostAgent ?? null, state.target.agents, provider)) {
        goOnAtReset(id)
      } else if (provider) {
        unlisted.push(id)
      } else {
        // Only the host can say which agent this thread has.
        findAgent(id)
      }
    }
    if (asks && unlisted.length > 0) {
      void resumeUnlisted(unlisted)
    }
  }

  /**
   * Asks once more for the agents, because one that was not ready when the project opened can be ready now. A thread
   * whose agent is still not listed goes on anyway, and the host says in the thread why it cannot.
   */
  async function resumeUnlisted(ids: string[]): Promise<void> {
    if (askingAgents) {
      return
    }
    askingAgents = true
    const agents = readyAgents(await chat.options().catch(() => []))
    askingAgents = false
    if (disposed) {
      return
    }
    for (const id of ids) {
      const thread = find(id)
      // The user can have changed the thread in the meantime.
      if (!thread || !isDue(thread)) {
        continue
      }
      const hostAgent = agents.find(({ provider }) => provider === thread.provider)
      if (hostAgent) {
        setLive(id, { hostAgent })
      }
      goOnAtReset(id)
    }
  }

  function start(saved: ThreadStore): void {
    const threads = saved.threads.map((thread) => {
      if (thread.running) {
        const items: ThreadItem[] = [...stopCalls(thread.items), { kind: 'note', text: CUT_OFF }]
        return { ...thread, running: false, items }
      }
      return thread.parentId === null && isEmptyDraft(thread) ? renewDraft(thread) : thread
    })
    set({ ready: true, threads })
    const openThread = find(saved.openThreadId)
    if (openThread) {
      open(openThread.id)
    } else {
      openDraft()
    }
    // The model picker is only now asking for the agents.
    sweep(false)
  }

  const unsubscribe = chat.onEvent(take)
  const sweepTimer = setInterval(() => sweep(), SWEEP_MS)
  store.load(root).then(
    (loaded) => {
      if (disposed) {
        return
      }
      key = loaded.writable ? loaded.key : null
      loaded.store.threads.forEach((thread) => savedThreads.set(thread.id, thread))
      loaded.notices.forEach(notice)
      start(loaded.store)
    },
    (error: unknown) => {
      if (!disposed) {
        notice(`Saved threads could not be read, so changes to threads are not saved. ${error instanceof Error ? error.message : ''}`.trim())
        start(EMPTY_THREAD_STORE)
      }
    }
  )

  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    open,
    newThread: openDraft,

    setDraft: (id: string, change: Partial<ThreadDraft>) =>
      update(id, (thread) => ({ ...thread, draft: { ...thread.draft, ...change } })),

    countReading,
    /**
     * Opens the thread and puts the files in its message when they are read. The thread says which ones it cannot take.
     * The user can be in another thread by then, and stays there.
     */
    attach: async (id: string, read: () => Promise<FilesResult>): Promise<void> => {
      open(id)
      countReading(id, 1)
      const result = await read().catch((): FilesResult => ({ files: [], errors: ['The files could not be read.'] }))
      const thread = find(id)
      if (thread) {
        const { accepted, problem } = acceptFiles(draftOf(thread.draft).files, result)
        editMessage(id, (draft) => ({ ...draft, files: [...draft.files, ...accepted] }))
        if (problem) {
          note(id, problem)
        }
      }
      countReading(id, -1)
    },

    /** Picks the model for the next message of a thread. Another provider ends a resume at the reset. */
    choose: (id: string, choice: ModelChoice) =>
      update(id, (thread) => ({
        ...withChoice(thread, choice),
        limit: thread.limit && thread.provider !== choice.provider ? { ...thread.limit, resume: false } : thread.limit
      })),

    /**
     * Sends the draft of a thread to the first target, or without one to the model that the thread has. Each other
     * target gets the draft in a new thread of its own.
     */
    send: (id: string, mode: SendMode = 'stay', [picked, ...others]: ModelChoice[] = []): void =>
      submit(id, { mode, picked, others }),
    submit,

    stop: (id: string): void => stopTurn(id, 'user'),

    pick,
    root,
    canSteer: (id: string, draft: Draft): boolean => {
      const thread = find(id)
      return thread !== undefined && !hasUndelivered(thread) && takesSteer(senderOf(thread), draft)
    },
    takesGoal: (id: string, draft: Draft): boolean => {
      const thread = find(id)
      return thread !== undefined && newGoalProblem(senderOf(thread), draft) === null
    },
    cautionFor: (id: string, draft: Draft): string | null => {
      const thread = find(id)
      const taker = thread && recipientOf(senderOf(thread), draft).taker
      return thread && taker ? modeCaution(taker, effectiveMode(wantedMode(thread), taker)) : null
    },

    /** Sends a message of the queue before the others. Only this can stop a turn that does not take the message. */
    sendNow: (id: string, entryId: string): void => {
      const thread = find(id)
      if (!thread) {
        return
      }
      const { queue, status, sending, changingGoal, urgentTurn } = chatState(state, thread)
      const entry = queue.find((other) => other.id === entryId)
      if (!entry || sending.some((sent) => sent.id === entryId)) {
        return
      }
      const joins = !hasUndelivered(thread) && !cannotJoin(senderOf(thread), entry.draft)
      updateChat(id, (current) => markUrgent(current, entryId))
      // A goal change ends by itself in a moment, and stopping it would undo what the user asked for.
      if (status === 'running' && !changingGoal && !urgentTurn && !joins) {
        stopTurn(id, 'urgent')
      }
      advance(id)
    },
    /** Sends a message of the transcript again, for which it is not known if the agent got it. */
    resend: (id: string, item: ChatText): void => {
      const thread = find(id)
      if (!thread || (!thread.running && !modeOf(id)) || item.delivery !== 'unknown' || !thread.items.includes(item)) {
        return
      }
      updateChat(id, (current) => ({
        ...current,
        items: current.items.map((other) => (other === item ? { ...item, delivery: 'resent' } : other))
      }))
      dispatch(id, draftOfItem(item), 'steer')
    },
    editQueued: (id: string, entryId: string | null): void => {
      setLive(id, { editing: entryId })
      advance(id)
    },
    saveQueued: (id: string, entryId: string, text: string): void => {
      updateChat(id, (current) => ({
        ...current,
        editing: null,
        queue: current.queue.map((entry) => (entry.id === entryId ? { ...entry, draft: { ...entry.draft, text } } : entry))
      }))
      advance(id)
    },
    removeQueued: (id: string, entryId: string): void => {
      updateChat(id, (current) => ({
        ...current,
        queue: current.queue.filter((entry) => entry.id !== entryId),
        urgent: current.urgent.filter((other) => other !== entryId),
        steered: current.steered.filter((other) => other !== entryId),
        editing: current.editing === entryId ? null : current.editing
      }))
      advance(id)
    },
    resumeQueue: (id: string): void => {
      setLive(id, { paused: false })
      advance(id)
    },

    compact,
    setGoal,
    note,
    /** Opens an empty thread with this draft. A fork keeps the model, and its agent gets the conversation. */
    clear: (id: string, draft: Draft, fork = false): void => {
      const from = find(id)
      if (!from) {
        return
      }
      const context = fork ? historyOf(from) : []
      const { quote, citations } = from.draft
      // The draft held the command.
      update(id, (thread) => ({ ...thread, draft: EMPTY_DRAFT }))
      openDraft()
      const next = state.openId ?? ''
      update(next, (thread) => ({
        ...(fork ? { ...withChoice(thread, choiceOf(from)), context } : thread),
        ...(context.length > 0 ? { forkOf: { id, copied: 0 } } : {}),
        draft: { ...thread.draft, quote, citations }
      }))
      if (context.length > 0) {
        // The transcript does not show the context, so this says that it is there.
        note(next, `${GOES_ON_FROM} "${threadTitle(from)}". The agent gets that conversation.`)
      }
      editMessage(next, () => draft)
      wantsFocus.add(next)
    },
    editMessage,
    /** Adds something that the user pointed at to the message, and goes there. */
    addChip: (id: string, chip: ContextChip): void => {
      wantsFocus.add(id)
      editMessage(id, (draft) => withChip(draft, chip))
    },
    takeFocus: (id: string): boolean => wantsFocus.delete(id),
    history: (): Draft[] => history,
    /** The conversations that a message of the thread can mention, newest first. */
    earlier: (id: string): ThreadLink[] =>
      state.threads
        .filter((thread) => thread.id !== id && thread.archivedAt === null && !isDraft(thread))
        .sort((left, right) => right.activeAt - left.activeAt)
        .map((thread) => ({ id: thread.id, title: threadTitle(thread) })),
    loadCatalog: (): void => {
      catalogRead += 1
      const read = catalogRead
      chat.catalog(root).then(
        (catalog) => {
          if (read === catalogRead && !disposed) {
            set({ catalog })
            options.onLeftOut?.(root, catalog.leftOut ?? [])
          }
        },
        () => undefined
      )
    },
    loadAgents: (): void => {
      if (loadingAgents) {
        return
      }
      loadingAgents = true
      chat
        .agents()
        // After a failure the earlier list stays, and the next load tries again.
        .then((agents) => set({ agents }), () => undefined)
        .finally(() => {
          loadingAgents = false
        })
    },

    /** The user ends a run on its card, and the host then cancels the turn that works in it. */
    markRunStopped: (runId: string): void =>
      state.threads.filter((thread) => thread.running && thread.runId === runId).forEach(({ id }) => markStopped(id)),

    findAgent,
    agentOf,
    modeOf,
    setMode: (id: string, value: PermissionMode) =>
      update(id, (thread) => ({ ...thread, mode: { value, folder: options.folder() } })),
    /** Takes what the model picker shows, so the agent and the mode of the open thread belong to it. */
    follow: (target: ChatTarget): void => {
      set({ target })
      resumeReset()
    },

    /** Quotes a plan in the next message. */
    cite: (id: string, text: string) =>
      update(id, ({ draft, ...thread }) => ({
        ...thread,
        draft: { ...draft, citations: [...new Set([...(draft.citations ?? []), text])] }
      })),
    uncite: (id: string, index: number) =>
      update(id, ({ draft, ...thread }) => ({
        ...thread,
        draft: { ...draft, citations: draft.citations?.filter((_, position) => position !== index) }
      })),

    /** Lets the user choose files for the answer to a question. */
    pickAnswerFiles: (id: string, { requestId }: ChatAsk): void => {
      chat.pickFiles().then(
        (paths) => {
          const problems = [...new Set(paths.flatMap((path) => pathProblem(path) ?? []))]
          const usable = paths.filter((path) => pathProblem(path) === null)
          updateChat(id, (current) =>
            problems.reduce(
              (chat, text) => withItem(chat, { kind: 'error', text }),
              addFiles(current, requestId, usable)
            )
          )
        },
        () =>
          updateChat(id, (current) => withItem(current, { kind: 'error', text: 'The files could not be chosen.' }))
      )
    },
    dropAnswerFile: (id: string, { requestId }: ChatAsk, path: string) =>
      updateChat(id, (current) => removeFile(current, requestId, path)),

    /**
     * Answers a request. The feedback of a denial is the message that the user is writing, so it takes the citations
     * along. The transcript shows the notes below it.
     */
    answer: (id: string, ask: ChatAsk, reply: ChatReply, notes: string[] = []): void => {
      const { requestId } = ask
      const { answering } = state.live[id] ?? NOT_LIVE
      if (answering.includes(requestId)) {
        return
      }
      const typed = 'decision' in reply ? (reply.feedback ?? '') : ''
      const written = find(id)?.draft ?? EMPTY_DRAFT
      const { citations = [] } = written
      const feedback = typed ? quoted(citations, typed) : null
      const files = 'files' in reply ? (reply.files ?? []) : []
      // A later session has to know the question and the answer. The agent can react before the host confirms the
      // answer, and its reaction comes after them.
      const place = { id, at: find(id)?.items.length ?? 0 }
      answerPlaces.push(place)
      const noted: ThreadItem[] =
        ask.type === 'question' && 'answer' in reply
          ? [
              { kind: 'agent', text: ask.prompt, asked: true },
              {
                kind: 'user',
                text: answerText(ask, reply.answer),
                asked: true,
                ...(files.length > 0 ? { files } : {})
              }
            ]
          : feedback
            ? [
                { kind: 'user', text: feedback, asked: true, messageId: requestId },
                ...notes.map((text): ThreadItem => ({ kind: 'note', text }))
              ]
            : []
      setLive(id, { answering: [...answering, requestId], split: true })
      const settled = (current: ChatState): ChatState => ({
        ...current,
        answering: current.answering.filter((entry) => entry !== requestId)
      })
      // The agent can ask before its start is confirmed, and the host refuses an answer until then. The request stays
      // so the user can answer again.
      request(
        id,
        chat.answer({ chatId: id, requestId, ...reply, ...(feedback ? { feedback } : {}) }),
        (error) => {
          answerPlaces = answerPlaces.filter((entry) => entry !== place)
          updateChat(id, (current) => withItem(settled(current), { kind: 'error', text: error }))
        },
        () => {
          const { at } = place
          const order = answerPlaces.indexOf(place)
          answerPlaces = answerPlaces.filter((entry) => entry !== place)
          // Another answer can be confirmed first, so those that belong after this one move along.
          answerPlaces.forEach((entry, index) => {
            if (entry.id === id && (entry.at > at || (entry.at === at && index >= order))) {
              entry.at += noted.length
            }
          })
          updateChat(id, (current) => ({
            ...finishAsk(settled(current), ask, files.length),
            items: [...current.items.slice(0, at), ...noted, ...current.items.slice(at)]
          }))
          if (feedback) {
            // The reply had the files and the other parts of the message in its text. What the user typed, attached or
            // cited since then was not sent.
            const sent = typed.trimStart().startsWith(written.text.trim()) ? written : EMPTY_DRAFT
            update(id, ({ draft, ...thread }) => ({
              ...thread,
              draft: {
                ...draft,
                text: draft.text === sent.text ? '' : draft.text,
                files: draft.files.filter((path) => !sent.files.includes(path)),
                chips: draft.chips?.filter((chip) => !sent.chips?.includes(chip)),
                citations: draft.citations?.filter((citation) => !citations.includes(citation))
              }
            }))
          }
        }
      )
    },

    rename: (id: string, title: string) => {
      if (title.trim()) {
        update(id, (thread) => ({ ...thread, title: title.trim(), titleFixed: true }))
      }
    },

    regenerateTitle: async (id: string): Promise<void> => {
      const prompts = (find(id)?.items ?? []).filter(isPrompt).map((item) => item.text)
      const [first = '', last = first] = [prompts[0], prompts.at(-1)]
      if (!first) {
        return
      }
      update(id, (thread) => ({ ...thread, titleFixed: false }))
      if (!(await writeTitle(id, prompts.join('\n\n')))) {
        // The first prompt gives the same title again, so then the latest one is used.
        update(id, (thread) =>
          // The user can rename the thread while the title model works.
          thread.titleFixed
            ? thread
            : { ...thread, title: thread.title === titleFrom(first) ? titleFrom(last) : titleFrom(first) }
        )
      }
    },

    pin: (id: string) => {
      const last = Math.max(-1, ...state.threads.map((thread) => thread.pinned ?? -1))
      place(id, 'Pinned', { pinned: last + 1, settledAt: null, snoozedUntil: null, archivedAt: null })
    },
    unpin: (id: string) => place(id, 'Unpinned', { pinned: null }),
    settle: (id: string) => place(id, 'Settled', { settledAt: now(), snoozedUntil: null, pinned: null }),
    snooze: (id: string, until: number) => {
      if (until > now()) {
        place(id, 'Snoozed', { snoozedUntil: until, settledAt: null })
      }
    },
    archive: (id: string) => place(id, 'Archived', { archivedAt: now(), snoozedUntil: null, pinned: null }),
    /** Back to the active threads. The week of inactivity starts again. */
    reopen: (id: string): void => {
      update(id, (thread) => ({ ...thread, settledAt: null, snoozedUntil: null, archivedAt: null, activeAt: now() }))
      advanceWithSides(id)
    },
    setNeverSettle: (id: string, neverSettle: boolean) => update(id, (thread) => ({ ...thread, neverSettle })),

    /** Puts a pinned thread before another one, or last. */
    movePinned: (id: string, beforeId: string | null) => {
      const order = state.threads.filter((thread) => thread.pinned !== null).sort(compareThreads).map((thread) => thread.id)
      if (!order.includes(id) || id === beforeId) {
        return
      }
      const rest = order.filter((entry) => entry !== id)
      const at = beforeId === null ? rest.length : rest.indexOf(beforeId)
      rest.splice(at < 0 ? rest.length : at, 0, id)
      set({
        threads: state.threads.map((thread) =>
          thread.pinned === null ? thread : { ...thread, pinned: rest.indexOf(thread.id) }
        )
      })
    },

    discardDraft: (id: string) => {
      const thread = find(id)
      if (!thread || !isDraft(thread)) {
        return
      }
      const wasOpen = state.openId === id
      const used = !isUnused(state.threads, thread)
      /** The links of the side chats and forks as they were, for an undo. */
      const links = new Map<string, Pick<Thread, 'parentId' | 'forkOf'>>()
      const threads = state.threads.flatMap((entry): Thread[] => {
        const { parentId, forkOf } = entry
        // An unused side chat goes away too, because it would pass as a fork without its parent.
        if (entry === thread || (parentId === id && isEmptyDraft(entry))) {
          return []
        }
        if (parentId !== id && forkOf?.id !== id) {
          return [entry]
        }
        links.set(entry.id, { parentId, forkOf })
        // The side chats have work of their own, so they stay as threads. They go on from where this draft did.
        return [
          {
            ...entry,
            parentId: parentId === id ? null : parentId,
            forkOf: forkOf && forkOf.id !== id ? forkOf : thread.forkOf
          }
        ]
      })
      set({
        threads,
        ...(state.sideId === id ? { sideId: null } : {})
      })
      if (wasOpen) {
        openDraft()
      }
      if (used) {
        undoable('Draft discarded', () => {
          const restored = state.threads.map((entry) => {
            const before = links.get(entry.id)
            return before ? { ...entry, ...before } : entry
          })
          set({ threads: [thread, ...restored] })
          open(id)
        })
      }
    },

    undo: () => {
      const run = restore
      clearTimeout(undoTimer)
      restore = null
      set({ undo: null })
      run?.()
    },

    startSide,
    closeSide: () => {
      const side = find(state.sideId)
      set({
        sideId: null,
        ...(side && isEmptyDraft(side) ? { threads: state.threads.filter((thread) => thread !== side) } : {})
      })
    },
    /** Adds the last reply of a side chat to its parent. The parent's agent gets it with the next message. */
    addSideResult: (sideId: string) => {
      const side = find(sideId)
      const parent = find(side?.parentId ?? null)
      const result = side?.items.filter(isReply).at(-1)
      if (!side || !parent || !result) {
        return
      }
      updateChat(parent.id, (current) => withItem(current, { kind: 'side', text: result.text }), {
        undelivered: [...parent.undelivered, sideResult(result.text)],
        activeAt: now(),
        settledAt: null,
        snoozedUntil: null,
        archivedAt: null
      })
    },

    /** Copies the conversation up to and including one reply into a new thread. */
    fork: (id: string, itemIndex: number) => {
      const thread = find(id)
      const kind = thread?.items[itemIndex]?.kind
      if (!thread || (kind !== 'agent' && kind !== 'plan')) {
        return
      }
      const fork = withChoice(
        newThread({
          now: now(),
          title: `${threadTitle(thread)} (fork)`,
          branch: thread.branch,
          context: thread.context,
          mode: thread.mode,
          // A call of the turn that still runs has no result in the fork.
          items: stopCalls(thread.items.slice(0, itemIndex + 1)),
          forkOf: { id, copied: itemIndex + 1 }
        }),
        choiceOf(thread)
      )
      set({ threads: [fork, ...state.threads] })
      open(fork.id)
    },

    resume: (id: string, choice?: ModelChoice | null) => goOn(id, choice),
    setResumeAtReset: (id: string, resume: boolean) =>
      update(id, (thread) =>
        thread.limit && (!resume || canResumeAtReset(thread))
          ? { ...thread, limit: { ...thread.limit, resume } }
          : thread
      ),

    find,
    reference: (id: string) => {
      const thread = find(id)
      return thread ? threadReference(thread) : ''
    },
    sweep: () => sweep(),

    flush,

    /** Leaves the project. No window could stop or answer its turns any more. */
    dispose: () => {
      for (const thread of state.threads.filter((entry) => entry.running)) {
        // The host does not know a turn whose message still waits for the skills.
        if (!unsent.has(thread.id)) {
          chat.stop(thread.id).catch(() => undefined)
        }
        updateChat(thread.id, (current) => withItem(endTurn(current, 'cancelled'), { kind: 'note', text: LEFT_PROJECT }))
      }
      flush()
      clearTimeout(undoTimer)
      clearInterval(sweepTimer)
      unsubscribe()
      disposed = true
      listeners.clear()
    }
  }
}
