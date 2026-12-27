import { isWiderMode, type AdapterEvent, type AdapterProvider, type PermissionMode } from '../../../shared/adapters'
import {
  answerText,
  type ChatDelegatedEvent,
  type ChatAgent,
  type ChatApi,
  type ChatEvent,
  type ChatMessage,
  type ChatResult,
  type ChatStartedEvent,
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
  type ReviewComment,
  type Thread,
  type ThreadDraft,
  type ThreadItem,
  type ThreadLink,
  type ThreadStore,
  type ThreadsApi,
  type ThreadsChange
} from '../../../shared/threads'
import { NO_TARGET, agentFor, effectiveMode, namedModels, quoted, type ChatReply, type ChatTarget } from '../chat'
import {
  CONTINUE_PROMPT,
  EMPTY_CHAT,
  addFiles,
  applyChatEvent,
  endTurn,
  finishAsk,
  refuseTurn,
  removeFile,
  startTurn,
  stopCalls,
  withItem,
  type ChatAsk,
  type ChatState,
  type ChatSubagent
} from '../chatState'
import { readyAgents } from '../modelChoice'
import {
  SECTIONS,
  attachmentOf,
  canSendDraft,
  canResumeAtReset,
  choiceOf,
  compareThreads,
  draftPrompt,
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
const LEFT_PROJECT = 'Stopped, because the project was closed.'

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
  /** The subagent that is open next to its thread, in front of a side chat. */
  subagent: { threadId: string; id: string } | null
  /** The side chat or the subagent takes the place of the open thread. */
  wide: boolean
  /** The last action that can still be undone. */
  undo: string | null
  /** What the model picker shows for the open thread. */
  target: ChatTarget
}

/** Where the user goes after a send: nowhere, to a fresh draft, or to the next thread in the list. */
export type SendMode = 'stay' | 'background' | 'next'

export type ThreadManagerOptions = {
  root: string
  /** The folder that is open at `root`. Null while it is not known. */
  folder: () => FolderIdentity | null
  /** The permission mode that a new thread of the project starts in. */
  defaultMode: () => PermissionMode
  /** The user chose Always allow for the delegate tool in this project. */
  delegatesAllowed: () => boolean
  /** Remembers that choice for the project. */
  allowDelegates: () => void
  chat: ChatApi
  store: ThreadsApi
  onLimit: () => OnLimit
  hasTitleModel: () => boolean
  notice: (text: string) => void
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
  subagent: null,
  wide: false,
  undo: null,
  target: NO_TARGET
}

/** What the rail shows. A thread that is not in `main` or `side` is hidden, also when its id is `openId` or `sideId`. */
export type VisiblePanes = {
  /** The open thread. Null while something else takes its place. */
  main: Thread | null
  /** The side chat or child thread. Null while a subagent is in front of it. */
  side: Thread | null
  /** The open subagent, with the thread that it belongs to. That thread can be hidden. */
  subagent: { thread: Thread; item: ChatSubagent } | null
  /** The side chat or the subagent is in the place of the open thread. */
  wide: boolean
}

/** The only place that decides what is on screen. */
export function visiblePanes(state: ThreadsState): VisiblePanes {
  const byId = (id: string | null): Thread | null => state.threads.find((thread) => thread.id === id) ?? null
  const { subagent: open } = state
  const owner = open && byId(open.threadId)
  const item = owner?.items.findLast((entry) => entry.kind === 'subagent' && entry.id === open?.id)
  const subagent = owner && item?.kind === 'subagent' ? { thread: owner, item } : null
  const side = subagent ? null : byId(state.sideId)
  const wide = state.wide && (subagent ?? side) !== null
  return { main: wide ? null : byId(state.openId), side, subagent, wide }
}

/** The threads whose conversation is on screen. */
function seenThreads(state: ThreadsState): string[] {
  const { main, side } = visiblePanes(state)
  return [main, side].flatMap((thread) => (thread ? [thread.id] : []))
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

/** What to send to go on with a thread whose last turn ended early. */
type Recovery = Pick<NonNullable<ChatState['recovery']>, 'prompt' | 'earlier'>

/** Reads it from the transcript, for a thread from an earlier launch. */
function savedRecovery({ items }: Thread): Recovery | null {
  const at = items.findLastIndex(isPrompt)
  const last = items[at]
  if (!last || !isPrompt(last)) {
    return null
  }
  const request = items.filter(isPrompt).findLast(({ text }) => text !== CONTINUE_PROMPT)
  const earlier = request?.earlier ?? []
  return hasWork(items.slice(at)) || last.text === CONTINUE_PROMPT
    ? { prompt: CONTINUE_PROMPT, earlier: request ? [...earlier, request.text] : [] }
    : { prompt: last.text, earlier }
}

/** The message is in the draft again, so neither the transcript nor a retry has it too. */
function withoutLastPrompt(chat: ChatState): ChatState {
  const at = chat.items.findLastIndex(isPrompt)
  return { ...chat, items: chat.items.filter((_, index) => index !== at), recovery: null }
}

/** Puts an earlier message back into the draft. What the user already wrote for the next message stays. */
function joinDrafts(before: ThreadDraft, typed: ThreadDraft): ThreadDraft {
  const known = new Set(before.threads.map((link) => link.id))
  return {
    text: [before.text, typed.text].filter((part) => part.trim()).join('\n\n'),
    quote: before.quote ?? typed.quote,
    files: [...new Set([...before.files, ...typed.files])],
    threads: [...before.threads, ...typed.threads.filter((link) => !known.has(link.id))],
    citations: [...new Set([...(before.citations ?? []), ...(typed.citations ?? [])])],
    comments: [...(before.comments ?? []), ...(typed.comments ?? [])]
  }
}

function savedItem<Item extends ThreadItem>(item: Item): Item {
  if (item.kind === 'subagent') {
    return item.items ? { ...item, items: item.items.map(savedItem) } : item
  }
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

/** A checkpoint belongs to the run of its thread, which a fork must not change. */
function withoutCheckpoint(item: ThreadItem): ThreadItem {
  return isPrompt(item) && item.checkpoint ? { ...item, checkpoint: undefined } : item
}

export function statusOf(state: ThreadsState, thread: Thread): ThreadStatus {
  return threadStatus(thread, state.live[thread.id]?.asks[0]?.type)
}

const SIDE_STATUSES: ThreadStatus[] = ['approval', 'input', 'limited', 'unread', 'working']

/** The side chat or child thread with the most urgent status, or null when none needs a look. */
export function urgentSideOf(state: ThreadsState, thread: Thread): { side: Thread; status: ThreadStatus } | null {
  const sides = state.threads
    .filter((entry) => entry.parentId === thread.id)
    .map((side) => ({ side, status: statusOf(state, side) }))
  return SIDE_STATUSES.flatMap((status) => sides.find((entry) => entry.status === status) ?? [])[0] ?? null
}

const BUSY: ThreadStatus[] = ['approval', 'input', 'working']

/** A side chat of the thread runs or waits for the user, which nobody would see in the archive. */
export function hasBusySide(state: ThreadsState, thread: Thread): boolean {
  return state.threads.some((entry) => entry.parentId === thread.id && BUSY.includes(statusOf(state, entry)))
}

/** A child thread that the agent of this thread started runs or waits for the user. */
export function hasBusyChild(state: ThreadsState, thread: Thread): boolean {
  return state.threads.some(
    (entry) => entry.parentId === thread.id && entry.delegated && BUSY.includes(statusOf(state, entry))
  )
}

/** Stop has something to end: the turn of the thread, or that of a child thread. */
export function canStop(state: ThreadsState, thread: Thread): boolean {
  return state.threads.some(
    (entry) =>
      entry.running &&
      !state.live[entry.id]?.stopping &&
      (entry.id === thread.id || (entry.delegated && entry.parentId === thread.id))
  )
}

/** The status in the list. A thread that waits for a child thread is at work, unless it needs the user itself. */
export function listStatusOf(state: ThreadsState, thread: Thread): ThreadStatus {
  const status = statusOf(state, thread)
  return status !== 'approval' && status !== 'input' && hasBusyChild(state, thread) ? 'working' : status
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
    threads: listed
      .filter((thread) => threadSection(thread, listStatusOf(state, thread)) === section)
      .sort(compareThreads)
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
  /** The threads that go back to an earlier message right now. They cannot send until the host is done. */
  const rewinding = new Set<string>()
  /** The last title request of each thread. */
  const titleRequests = new Map<string, symbol>()
  /** Where the answers that the host has not confirmed yet go in their transcripts, in the order they were given. */
  let answerPlaces: Array<{ id: string; at: number }> = []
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
        changed: changed.map((thread) => ({ ...thread, items: thread.items.map(savedItem) }))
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
    return seenThreads(state).includes(id)
  }

  /** Changes what is on screen. The user sees the threads that appear, so their results are read. */
  function show(change: Partial<Pick<ThreadsState, 'openId' | 'sideId' | 'subagent' | 'wide' | 'threads'>>): void {
    const before = seenThreads(state)
    const after = seenThreads({ ...state, ...change })
    const threads = change.threads ?? state.threads
    const isRead = (thread: Thread): boolean => thread.unread && after.includes(thread.id)
    set({
      ...change,
      ...(change.threads || threads.some(isRead)
        ? { threads: threads.map((thread) => (isRead(thread) ? { ...thread, unread: false } : thread)) }
        : {})
    })
    after.filter((id) => !before.includes(id)).forEach(findAgent)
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

  /** The widest mode that a child thread can use, which is the one of its parent. Undefined for any other thread. */
  function modeLimit(thread: Thread): PermissionMode | undefined {
    if (!thread.delegated) {
      return undefined
    }
    const parent = find(thread.parentId)
    if (!parent) {
      // The file of the parent was lost, so the child keeps what it had.
      return thread.mode?.value ?? 'supervised'
    }
    const agent = agentOf(parent.id)
    const wanted = wantedMode(parent)
    return agent ? (effectiveMode(wanted, agent) ?? 'supervised') : wanted
  }

  /** The mode that the user wants. One that was chosen for another folder at the same path does not count. */
  function wantedMode(thread: Thread): PermissionMode {
    const { mode } = thread
    const folder = options.folder()
    const holds = mode && (matchesFolder(folder, mode.folder) || (folder === null && mode.folder === null))
    const wanted = holds ? mode.value : options.defaultMode()
    const limit = modeLimit(thread)
    return limit && isWiderMode(wanted, limit) ? limit : wanted
  }

  /** The mode for a side chat or fork, which has no limit of its own. The stored mode of a child can be wider than its limit. */
  function copiedMode(thread: Thread): Thread['mode'] {
    return thread.delegated ? { value: wantedMode(thread), folder: options.folder() } : thread.mode
  }

  /** Runs one request and gives its result to `refused` or `accepted`, unless the project was left by then. */
  function request(
    work: Promise<ChatResult>,
    refused: (error: string, keepMessage: boolean) => void,
    accepted: () => void = () => undefined
  ): void {
    work.then(
      (result) => !disposed && (result.ok ? accepted() : refused(result.error, result.keepMessage === true)),
      () => !disposed && refused('The host did not answer.', false)
    )
  }

  function post(
    id: string,
    prompt: string,
    {
      files = [],
      links = [],
      earlier = [],
      again = false,
      atReset = false,
      draft
    }: {
      files?: string[]
      links?: ThreadLink[]
      /** What the prompt goes on with, oldest first: the request, then each reply that was sent again. */
      earlier?: string[]
      /** The agent did not get the last message, and this is the same one. */
      again?: boolean
      /** The thread goes on by itself, because its limit was reset. */
      atReset?: boolean
      /** What the prompt was made of. */
      draft?: ThreadDraft
    } = {}
  ): boolean {
    const thread = find(id)
    if (!thread || thread.running || rewinding.has(id) || !prompt.trim()) {
      return false
    }
    resumedAtReset.delete(id)
    const turn: Turn = { provider: thread.provider, limited: false, stopped: false }
    turns.set(id, turn)
    /** Changes the limit from before this turn. One that the turn itself reached stays. */
    const changeLimit = (change: (limit: NonNullable<Thread['limit']>) => Thread['limit']): void => {
      if (find(id)?.limit && turns.get(id) === turn && !turn.limited) {
        update(id, (current) => ({ ...current, limit: current.limit && change(current.limit) }))
      }
    }
    const { undelivered } = thread
    const linked = links.flatMap((link) => find(link.id) ?? []).flatMap(linkedThread)
    // What is sent as new must not be in the history as well.
    const history = historyOf(
      again ? { ...thread, items: withoutAttempts(thread.items, prompt) } : thread
    ).filter((message) => !undelivered.some(({ text }) => text === message.text))
    const added = [...undelivered, ...linked.map((message): ChatMessage => ({ ...message, linked: true }))]
    const first = isDraft(thread)
    const choice = choiceOf(thread)
    const taker = agentFor(state.live[id]?.hostAgent ?? null, state.target.agents, thread.provider)
    const wanted = wantedMode(thread)
    // Nobody is there to choose a mode when a thread goes on by itself, so the host decides about the thread's own.
    const taken = atReset && !taker ? wanted : effectiveMode(wanted, taker)
    const folder = options.folder()
    const maxMode = modeLimit(thread)
    // Only a thread of the list gets the tool, so a child cannot start children of its own.
    const delegates = thread.parentId === null && !thread.delegated
    // The host prefers the first one, so the newest text goes first.
    const delegateTo = (delegates ? [prompt, ...earlier.toReversed()] : [])
      .flatMap((text) => namedModels(text, state.target.models ?? []))
      .filter(
        ({ provider, model }, index, named) =>
          named.findIndex((entry) => entry.provider === provider && entry.model === model) === index
      )
    updateChat(
      id,
      (current) => ({
        ...startTurn(current, prompt, earlier),
        items: [
          ...current.items,
          {
            kind: 'user',
            text: prompt,
            ...(files.length > 0 ? { files } : {}),
            ...(links.length > 0 ? { threads: links } : {}),
            ...(linked.length > 0 ? { linked } : {}),
            // Without these, the prompt is just the text of the draft.
            ...(draft && (draft.quote !== null || draft.citations?.length || draft.comments?.length) ? { draft } : {}),
            // After a restart, only the transcript can tell that this is not a request of its own.
            ...(earlier.length > 0 && prompt !== CONTINUE_PROMPT ? { earlier } : {})
          }
        ]
      }),
      {
        title: thread.title || titleFrom(prompt),
        activeAt: now(),
        unread: false,
        settledAt: null,
        // Only a message from the user brings a snoozed thread back.
        snoozedUntil: atReset ? thread.snoozedUntil : null,
        archivedAt: null,
        // A later change of the project's default is for new threads. While no agent is known, Supervised is only for
        // this message, so the thread keeps the mode that the user wants.
        mode: { value: taker && taken ? taken : wanted, folder },
        ...(choice ? { sent: { ...thread.sent, [choice.provider]: choice } } : {})
      }
    )
    request(
      chat.send({
        chatId: id,
        root,
        folder,
        prompt,
        ...(earlier.length > 0 ? { original: earlier.join('\n\n') } : {}),
        // The host refuses this for an agent without Supervised, and the thread then says to choose a mode.
        permissionMode: taken ?? 'supervised',
        // The user chose from the modes of this agent, so the turn must not go to another one.
        ...(choice ?? (taker ? { provider: taker.provider } : {})),
        ...(thread.runId ? { runId: thread.runId } : {}),
        ...(files.length > 0 ? { attachments: files.map(attachmentOf) } : {}),
        ...(history.length > 0 ? { history } : {}),
        ...(added.length > 0 ? { added } : {}),
        ...(maxMode ? { maxMode } : {}),
        ...(delegates ? { delegates } : {}),
        ...(delegateTo.length > 0 ? { delegateTo } : {})
      }),
      (error, keepMessage) => {
        const refused = find(id)
        // The end of the turn can arrive as an event first. It already said why, and the user can have gone on since.
        if (refused?.running && turns.get(id) === turn) {
          const stopped = state.live[id]?.stopping === true
          const kept = keepMessage ? draft : undefined
          updateChat(
            id,
            (current) => {
              const ended = refuseTurn(current, error)
              return kept ? withoutLastPrompt(ended) : ended
            },
            {
              unread: !stopped && !isSeen(id),
              ...(stopped ? {} : { snoozedUntil: null }),
              ...(kept ? { draft: joinDrafts(kept, refused.draft) } : {})
            }
          )
        }
        if (atReset) {
          // The limit stays on screen with its Resume. By itself, the thread would be refused again and again.
          changeLimit((limit) => ({ ...limit, resume: false }))
        }
        findAgent(id)
      },
      () => {
        changeLimit(() => null)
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
    if (choice) {
      update(id, (current) => withChoice(current, choice))
    }
    const { prompt, earlier } = recovery
    const at = thread.items.findLastIndex(isPrompt)
    const last = thread.items[at]
    // The agent did not get this message, so its files and threads go with it again.
    const again = last !== undefined && isPrompt(last) && last.text === prompt && !hasWork(thread.items.slice(at))
    return post(id, prompt, {
      earlier,
      atReset,
      ...(again ? { files: last.files, links: last.threads, again } : {})
    })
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
      const { provider, runId, branch, checkpointId }: ChatStartedEvent = event
      const turn = turns.get(chatId)
      if (turn) {
        turn.provider = provider
      }
      // The user can pick another provider for the next message while the turn starts.
      update(chatId, (current) => {
        const at = current.items.findLastIndex(isPrompt)
        const prompt = current.items[at]
        const items =
          checkpointId && prompt && isPrompt(prompt)
            ? current.items.with(at, { ...prompt, checkpoint: { id: checkpointId, runId } })
            : current.items
        return { ...current, provider: current.provider ?? provider, runId, branch, items }
      })
    } else if (event.type === 'chat.delegated') {
      addChild(chatId, event.child)
    } else if (thread.running || event.type === 'warning') {
      // A turn that was stopped when the project was left can still send events after the user came back. A warning is
      // always shown, because a host that restarts sends one to the threads whose turn is over.
      const apply = (): void => {
        updateChat(chatId, (current) => applyChatEvent(current, event), changesFrom(thread, event))
        const asks = event.type === 'permission' || event.type === 'question'
        if (asks && thread.delegated && thread.parentId !== null) {
          // The list shows a child only through its parent.
          update(thread.parentId, (parent) => ({ ...parent, snoozedUntil: null }))
        }
      }
      if (event.type !== 'permission' || !event.delegate || !options.delegatesAllowed()) {
        apply()
        return
      }
      const turn = turns.get(chatId)
      request(chat.answer({ chatId, requestId: event.requestId, decision: 'allow' }), () => {
        // The user can still answer it, unless its turn is over.
        if (find(chatId)?.running && turns.get(chatId) === turn) {
          apply()
        }
      })
    }
  }

  /** Shows the child thread that the agent of a thread started. The host already runs its first turn. */
  function addChild(parentId: string, child: ChatDelegatedEvent['child']): void {
    const { chatId: id, title: named, prompt, permissionMode, provider, model, effort, serviceTier } = child
    if (find(id)) {
      return
    }
    const choice: ModelChoice = {
      provider,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(serviceTier ? { serviceTier } : {})
    }
    const title = named?.trim() || titleFrom(prompt)
    const thread = newThread({
      now: now(),
      id,
      title,
      parentId,
      delegated: true,
      mode: { value: permissionMode, folder: options.folder() },
      sent: { [provider]: choice }
    })
    turns.set(id, { provider, limited: false, stopped: false })
    set({ threads: [...state.threads, withChoice(thread, choice)] })
    updateChat(id, (current) => startTurn(current, prompt))
    updateChat(parentId, (current) =>
      withItem(current, { kind: 'note', text: 'The agent started a child thread.', threads: [{ id, title }] })
    )
    findAgent(id)
  }

  /** Stops the turn of one thread. */
  function stopTurn(id: string): void {
    setLive(id, { stopping: true })
    const turn = turns.get(id)
    markStopped(id)
    request(chat.stop(id), (error) => {
      // A refused Stop can be tried again. The turn may also have ended by itself in the meantime.
      if (find(id)?.running && state.live[id]?.stopping && turns.get(id) === turn) {
        updateChat(id, (current) => ({ ...withItem(current, { kind: 'error', text: error }), status: 'running' }))
      }
    })
  }

  function childrenOf(id: string): Thread[] {
    return state.threads.filter((thread) => thread.delegated && thread.parentId === id)
  }

  /** What an event means for the place of its thread in the list. */
  function changesFrom(thread: Thread, event: AdapterEvent): Partial<Thread> {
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
    const isSameSide = side !== null && side.id === state.sideId && state.subagent === null
    show({
      openId: main.id,
      sideId: kept?.id ?? null,
      subagent: side === null && main.id === state.openId ? state.subagent : null,
      // The user can be at work in the side chat that takes the place of the thread.
      wide: state.wide && isSameSide,
      // An unused draft that nobody looks at has nothing to come back for.
      threads: state.threads.filter(
        (entry) => entry.id === main.id || entry.id === kept?.id || !isUnused(state.threads, entry)
      )
    })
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
    undoable(label, () =>
      apply({ pinned, settledAt, snoozedUntil, archivedAt }, (entry) => stopped.get(entry.limit) ?? entry.limit)
    )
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
        context: historyOf(from),
        mode: copiedMode(from),
        draft: asks ? EMPTY_DRAFT : draft
      }),
      choice ?? choiceOf(from)
    )
    set({ threads: [...state.threads, side] })
    open(side.id)
    if (asks) {
      post(side.id, draftPrompt(draft), { files: draft.files, links: draft.threads, draft })
    }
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

  const manager = {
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

    /** Opens the thread with the files in its message. */
    attach: (id: string, files: string[]) => {
      update(id, (thread) => ({
        ...thread,
        draft: { ...thread.draft, files: [...new Set([...thread.draft.files, ...files])] }
      }))
      open(id)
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
    send: (id: string, mode: SendMode = 'stay', targets: ModelChoice[] = []): void => {
      const thread = find(id)
      if (!thread) {
        return
      }
      const { draft } = thread
      const [target, ...others] = targets
      const question = draft.quote === null ? sideCommand(draft.text) : null
      if (question !== null) {
        update(id, (current) => ({ ...current, draft: EMPTY_DRAFT }))
        startSide(id, { ...draft, text: question }, target)
        return
      }
      if (!canSendDraft(draft) || thread.running || rewinding.has(id)) {
        return
      }
      const order = threadSections(state).flatMap(({ section, threads }) =>
        section === 'Pinned' || section === 'Active' ? threads : []
      )
      const added = others.map((choice) => withChoice(newThread({ now: now() }), choice))
      const sent = { ...withChoice(thread, target ?? choiceOf(thread)), draft: EMPTY_DRAFT }
      set({ threads: [...added, ...state.threads.map((entry) => (entry.id === id ? sent : entry))] })
      for (const entry of [sent, ...added]) {
        post(entry.id, draftPrompt(draft), { files: draft.files, links: draft.threads, draft })
      }
      if (mode === 'background') {
        openDraft()
      } else if (mode === 'next') {
        openNext(order, id)
      } else {
        open(id)
      }
    },

    /** Stops the turn of a thread and the child threads that it started, also after that turn is over. */
    stop: (id: string): void => {
      // A child that waits for a usage limit must not go on by itself either.
      childrenOf(id).forEach((child) => (child.running ? stopTurn(child.id) : markStopped(child.id)))
      if (find(id)?.running) {
        stopTurn(id)
      }
    },

    /** The user ends a run on its card, and the host then cancels the turn that works in it and its child threads. */
    markRunStopped: (runId: string): void =>
      state.threads
        .filter((thread) => thread.running && thread.runId === runId)
        .flatMap((thread) => [thread, ...childrenOf(thread.id)])
        .forEach(({ id }) => markStopped(id)),

    findAgent,
    agentOf,
    /** Null when the agent offers neither the wanted mode nor Supervised, so the user must choose. */
    modeOf: (id: string): PermissionMode | null => {
      const thread = find(id)
      return thread ? effectiveMode(wantedMode(thread), agentOf(id)) : 'supervised'
    },
    /** The widest mode of a child thread. Undefined for a thread that can use any mode. */
    modeLimit: (id: string): PermissionMode | undefined => {
      const thread = find(id)
      return thread && modeLimit(thread)
    },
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

    /** Adds a review comment to the next message. */
    comment: (id: string, comment: ReviewComment) =>
      update(id, ({ draft, ...thread }) => ({
        ...thread,
        draft: { ...draft, comments: [...(draft.comments ?? []), comment] }
      })),
    uncomment: (id: string, index: number) =>
      update(id, ({ draft, ...thread }) => ({
        ...thread,
        draft: { ...draft, comments: draft.comments?.filter((_, position) => position !== index) }
      })),

    /**
     * Takes the thread back to before one message of the user, and puts that message in the draft again. The files of
     * the run go back too when the user wants that. Nothing changes when the host refuses, and the answer is then false.
     */
    rewind: async (id: string, itemIndex: number, revertFiles: boolean): Promise<boolean> => {
      const thread = find(id)
      const message = thread?.items[itemIndex]
      if (!thread || thread.running || rewinding.has(id) || !message || !isPrompt(message)) {
        return false
      }
      const kept = thread.items.slice(0, itemIndex)
      const { checkpoint } = message
      rewinding.add(id)
      const result = await chat
        .rewind({
          chatId: id,
          root,
          ...(checkpoint ? { checkpointId: checkpoint.id, runId: checkpoint.runId } : {}),
          ...(thread.runId ? { threadRunId: thread.runId } : {}),
          history: historyOf({ ...thread, items: kept }),
          keptCheckpoints: kept.flatMap((item) => (isPrompt(item) && item.checkpoint ? [item.checkpoint.id] : [])),
          revertFiles
        })
        .catch(() => ({ ok: false as const, error: 'The host did not answer.' }))
      rewinding.delete(id)
      if (disposed || !find(id)) {
        return result.ok
      }
      if (!result.ok) {
        updateChat(id, (current) => withItem(current, { kind: 'error', text: result.error }))
        return false
      }
      turns.delete(id)
      resumedAtReset.delete(id)
      const { text, files = [], threads: links = [] } = message
      const before = message.draft ?? { ...EMPTY_DRAFT, text, files, threads: links }
      // The agent got these results with a message that is gone now, or not at all.
      const pending = kept
        .slice(kept.findLastIndex(isPrompt) + 1)
        .flatMap((item) => (item.kind === 'side' ? [sideResult(item.text, item.delegated)] : []))
      update(id, ({ draft: typed, ...current }) => ({
        ...current,
        items: result.note ? [...kept, { kind: 'note', text: result.note }] : kept,
        undelivered: pending,
        limit: null,
        activeAt: now(),
        title: kept.length === 0 && !current.titleFixed ? '' : current.title,
        draft: joinDrafts(before, typed)
      }))
      setLive(id, { ...NOT_LIVE, hostAgent: state.live[id]?.hostAgent ?? null })
      findAgent(id)
      return true
    },

    /** Lets the user choose files for the answer to a question. */
    pickAnswerFiles: (id: string, { requestId }: ChatAsk): void => {
      chat.pickFiles().then(
        (paths) => updateChat(id, (current) => addFiles(current, requestId, paths)),
        () =>
          updateChat(id, (current) => withItem(current, { kind: 'error', text: 'The files could not be chosen.' }))
      )
    },
    dropAnswerFile: (id: string, { requestId }: ChatAsk, path: string) =>
      updateChat(id, (current) => removeFile(current, requestId, path)),

    /** Whether Always allow can be remembered. It counts only for one folder, so that folder must be known. */
    canAllowDelegates: (): boolean => options.folder() !== null,
    /** Lets every thread of the project start child threads, and allows the ones that wait now. */
    allowDelegates: (): void => {
      options.allowDelegates()
      for (const { id } of state.threads) {
        for (const ask of state.live[id]?.asks ?? []) {
          if (ask.type === 'permission' && ask.delegate) {
            manager.answer(id, ask, { decision: 'allow' })
          }
        }
      }
    },

    /** Answers a request. The feedback of a denial is the message that the user is writing, so it takes the citations along. */
    answer: (id: string, ask: ChatAsk, reply: ChatReply): void => {
      const { requestId } = ask
      const { answering } = state.live[id] ?? NOT_LIVE
      if (answering.includes(requestId)) {
        return
      }
      const typed = 'decision' in reply ? (reply.feedback ?? '') : ''
      const citations = find(id)?.draft.citations ?? []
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
            ? [{ kind: 'user', text: feedback, asked: true }]
            : []
      setLive(id, { answering: [...answering, requestId], split: true })
      const settled = (current: ChatState): ChatState => ({
        ...current,
        answering: current.answering.filter((entry) => entry !== requestId)
      })
      // The agent can ask before its start is confirmed, and the host refuses an answer until then. The request stays
      // so the user can answer again.
      request(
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
            // What the user typed or cited since then was not sent.
            update(id, ({ draft, ...thread }) => ({
              ...thread,
              draft: {
                ...draft,
                text: draft.text.trim() === typed ? '' : draft.text,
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
    archive: (id: string) => {
      const thread = find(id)
      if (thread && hasBusyChild(state, thread)) {
        notice('This thread can be archived when its child threads are done or stopped.')
        return
      }
      place(id, 'Archived', { archivedAt: now(), snoozedUntil: null, pinned: null })
    },
    /** Back to the active threads. The week of inactivity starts again. */
    reopen: (id: string) =>
      update(id, (thread) => ({ ...thread, settledAt: null, snoozedUntil: null, archivedAt: null, activeAt: now() })),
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
      const sides = state.threads.filter((entry) => entry.parentId === id).map((entry) => entry.id)
      const moveSides = (parentId: string | null): Thread[] =>
        state.threads.map((entry) => (sides.includes(entry.id) ? { ...entry, parentId } : entry))
      set({
        // The side chats have work of their own, so they stay as threads.
        threads: moveSides(null).filter((entry) => entry.id !== id),
        ...(state.sideId === id ? { sideId: null } : {})
      })
      if (wasOpen) {
        openDraft()
      }
      if (used) {
        undoable('Draft discarded', () => {
          set({ threads: [thread, ...moveSides(id)] })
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
      show({
        sideId: null,
        wide: false,
        ...(side && isEmptyDraft(side) ? { threads: state.threads.filter((thread) => thread !== side) } : {})
      })
    },
    openSubagent: (threadId: string, id: string) => show({ subagent: { threadId, id }, wide: false }),
    closeSubagent: () => show({ subagent: null, wide: false }),
    /** Shows the side chat or the subagent in the place of the open thread, or next to it again. */
    setWide: (wide: boolean) => show({ wide }),
    /** Adds the last reply of a side chat to its parent. The parent's agent gets it with the next message. */
    addSideResult: (sideId: string) => {
      const side = find(sideId)
      const parent = find(side?.parentId ?? null)
      const result = side?.items.filter(isReply).at(-1)
      if (!side || !parent || !result) {
        return
      }
      const { delegated } = side
      const item: ThreadItem = { kind: 'side', text: result.text, ...(delegated ? { delegated } : {}) }
      updateChat(parent.id, (current) => withItem(current, item), {
        undelivered: [...parent.undelivered, sideResult(result.text, delegated)],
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
          mode: copiedMode(thread),
          // A call of the turn that still runs has no result in the fork.
          items: stopCalls(thread.items.slice(0, itemIndex + 1)).map(withoutCheckpoint)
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
        chat.stop(thread.id).catch(() => undefined)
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
  return manager
}
