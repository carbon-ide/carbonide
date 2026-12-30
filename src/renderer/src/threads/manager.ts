import {
  isWiderMode,
  type AdapterDescriptor,
  type AdapterProvider,
  type PermissionMode
} from '../../../shared/adapters'
import {
  END_SENT,
  LINKED_SPEAKERS,
  LINKED_THREAD_INTRO,
  START_SENT,
  answerText,
  pathProblem,
  type ChatAgent,
  type ChatApi,
  type ChatCatalog,
  type ChatControl,
  type ChatDelegatedEvent,
  type ChatEvent,
  type ChatMessage,
  type ChatPrompt,
  type ChatSendResult,
  type ChatStartedEvent,
  type FilesResult,
  type LeftOutContext,
  type LeftOutSkill,
  type ModelChoice
} from '../../../shared/chat'
import { matchesFolder, type FolderIdentity } from '../../../shared/folder'
import type { ChatAppResult, McpAppAction } from '../../../shared/mcp-apps'
import {
  EMPTY_DRAFT,
  EMPTY_THREAD_STORE,
  THREADS_VERSION,
  isDraft,
  isEmptyDraft,
  withPages,
  type OnLimit,
  type ReviewComment,
  type Thread,
  type ThreadCheckpoint,
  type ThreadDraft,
  type ThreadItem,
  type ThreadLeftOut,
  type ThreadLink,
  type ThreadPage,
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
  namedModels,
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
  loseTurn,
  markSending,
  markUnknown,
  markUrgent,
  pausedAfter,
  queueRefused,
  refuseTurn,
  refuseWork,
  removeFile,
  openEdit,
  saveEdit,
  sendsUrgent,
  settlePause,
  startTurn,
  startWork,
  stopCalls,
  taken,
  wholeText,
  withItem,
  withNotesAfter,
  type ChatAsk,
  type ChatItem,
  type ChatRecovery,
  type ChatState,
  type ChatSubagent,
  type ChatText,
  type QueuedMessage
} from '../chatState'
import {
  EMPTY_DRAFT as EMPTY_MESSAGE,
  acceptFiles,
  draftOf,
  leftOutNotes,
  namesUnknownSkill,
  quoted,
  threadDraftOf,
  toMessage,
  toReply,
  withChip,
  type ContextChip,
  type Draft
} from '../draft'
import { readyAgents } from '../modelChoice'
import { permissionKey, type PermissionAsk } from '../permission'
import {
  SECTIONS,
  awaitsResend,
  canResumeAtReset,
  canSendDraft,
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
  settleRest,
  sideCommand,
  sideResult,
  sweepThread,
  threadReference,
  threadSection,
  threadStatus,
  threadTitle,
  titleFrom,
  withChoice,
  withComments,
  withMessageIds,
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

/**
 * A thread is saved whole again and again while it changes, so a long output or diff is cut in the saved copy, and a long
 * page is saved once in a file of its own.
 */
const MAX_SAVED_DETAIL = 10_000

const CUT_OFF = 'Carbonide closed before this turn finished. The edits so far are kept in the isolated copy.'
const GOES_ON_FROM = 'This thread goes on from'
const CHAT_CLOSED = 'The chat was closed.'
const LEFT_PROJECT = 'Stopped, because the project was closed.'
const NOT_SENT = 'This message was not sent.'
const BUSY_TURN = 'Wait for the current turn to finish, or stop it first.'
const GOING_BACK = 'Wait until the thread went back to the earlier message.'

/** These say something about the agent of a thread, and nothing about a turn that may be over. */
const WITHOUT_TURN: ReadonlyArray<ChatEvent['event']['type']> = [
  'warning',
  // The page of a call can arrive after the turn that made the call.
  'app',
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
  /** The threads whose message the host has neither accepted nor refused yet. */
  waiting: string[]
  openId: string | null
  /** The threads that have a tab, in the order of the tabs. `openTabs` gives the threads. */
  tabs: string[]
  /** The side chat that is open next to its parent. */
  sideId: string | null
  /** The subagent that is open next to its thread, in front of a side chat. */
  subagent: { threadId: string; id: string } | null
  /** The side chat or the subagent takes the place of the open thread. */
  wide: boolean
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
  /** The user chose Always allow for the delegate tool in this project. */
  delegatesAllowed: () => boolean
  /** Remembers that choice for the project. */
  allowDelegates: () => void
  chat: ChatApi
  store: ThreadsApi
  onLimit: () => OnLimit
  hasTitleModel: () => boolean
  notice: (text: string) => void
  /** The chat is closed at first, so a saved thread that opens is not read yet. `setHidden` changes it later. */
  hidden: boolean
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
  waiting: [],
  openId: null,
  tabs: [],
  sideId: null,
  subagent: null,
  wide: false,
  reading: {},
  undo: null,
  target: NO_TARGET,
  catalog: EMPTY_CATALOG,
  agents: null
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
  /** The user stopped it, so its message must not be sent again by itself. */
  stopped: boolean
  /** The user turned the resume off while this turn waited for its answer. */
  staysOff?: boolean
  /** The id of the message that started it. */
  promptId?: string
  /** The files as they were before that message, until the transcript has them. */
  checkpoint?: ThreadCheckpoint
}

/** What to send to go on with a thread from an earlier launch whose last turn ended early. Reads it from the transcript. */
function savedRecovery(thread: Thread): Omit<ChatRecovery, 'pause'> | null {
  // A message to a running turn that the agent may have got is not what that turn was started with.
  const items = thread.items.filter((item) => !(isPrompt(item) && item.messageId && item.delivery === 'unknown'))
  const at = items.findLastIndex(isPrompt)
  const last = items[at]
  if (!last || !isPrompt(last)) {
    return null
  }
  const request = items.filter(isPrompt).findLast(({ text }) => text !== CONTINUE_PROMPT)
  const earlier = request?.earlier ?? []
  return hasWork(items.slice(at)) || last.text === CONTINUE_PROMPT
    ? { draft: { ...EMPTY_MESSAGE, text: CONTINUE_PROMPT }, earlier: request ? [...earlier, request.text] : [] }
    : { draft: draftOfItem(last), earlier, goal: last.goal }
}

/** Several messages as one. */
function joinMessages(all: Draft[]): Draft {
  const threads = all.flatMap((entry) => entry.threads ?? [])
  const files = all.flatMap((entry) => entry.files)
  return {
    text: all.map(({ text }) => text).filter((text) => text.trim()).join('\n\n'),
    files: [...new Map(files.map((file) => [file.path, file])).values()],
    chips: all.reduce((sum, { chips }) => chips.reduce(withChip, sum), EMPTY_MESSAGE).chips,
    threads: [...new Map(threads.map((link) => [link.id, link])).values()]
  }
}

/**
 * The messages that wait in the queue go back to the message that the user is writing when the thread is read again. The
 * one that is open for editing goes with the text as it is now.
 */
function savedDraft(draft: ThreadDraft, live: Live | undefined): ThreadDraft {
  const edited = live && openEdit(live)
  const waiting = (live?.queue ?? [])
    .filter(({ id }) => !live?.sending.some((sent) => sent.id === id))
    .map((entry) => (entry.id === edited?.id ? edited : entry))
  return waiting.length === 0
    ? draft
    : { ...draft, ...threadDraftOf(joinMessages([...waiting.map((entry) => entry.draft), draftOf(draft)])) }
}

/** The message that a thread's draft makes. */
function messageOf(draft: ThreadDraft): Draft {
  const isMore = draft.quote !== null || Boolean(draft.citations?.length || draft.comments?.length)
  return { ...draftOf(draft), text: draftPrompt(draft), ...(isMore ? { source: draft } : {}) }
}

/** The draft that a message was made of. */
function sourceOf(message: Draft): ThreadDraft {
  return message.source ?? { ...EMPTY_DRAFT, ...threadDraftOf(message) }
}

/** Puts an earlier message back into the draft. What the user already wrote for the next message stays. */
function joinDrafts(before: ThreadDraft, typed: ThreadDraft): ThreadDraft {
  return {
    ...threadDraftOf(joinMessages([draftOf(before), draftOf(typed)])),
    quote: before.quote ?? typed.quote,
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

/** Exactly the same text of the same source is missing. */
function isSamePiece(a: LeftOutContext, b: LeftOutContext): boolean {
  return (
    a.id === b.id &&
    a.messages.length === b.messages.length &&
    a.messages.every(({ text }, index) => text === b.messages[index]?.text)
  )
}

/** A text without the notes of the host about the parts that were sent before. */
function withoutCutNotes(text: string): string {
  const start = text.startsWith(START_SENT) ? START_SENT.length : 0
  return text.slice(start, text.endsWith(END_SENT) ? -END_SENT.length : undefined)
}

/** Whether `shown` has all of the text of `message`. Both can be only the part that was not sent before. */
function hasAllOf(shown: string, message: string): boolean {
  const speaker = Object.values(LINKED_SPEAKERS).find((entry) => message.startsWith(entry)) ?? ''
  const textOf = (entry: string): string => withoutCutNotes(entry.slice(speaker.length))
  return shown.startsWith(speaker) && textOf(shown).includes(textOf(message))
}

/** Whether `shown` has all of the missing text of `piece`, in the same order. It can have more. */
function containsPiece(shown: LeftOutContext, piece: LeftOutContext): boolean {
  // The first message of a thread only names it. The title can change, and it is not missing text.
  const textsOf = ({ thread, messages }: LeftOutContext): string[] =>
    messages
      .map(({ text }) => text)
      .filter((text, index) => thread === null || index > 0 || !text.startsWith(LINKED_THREAD_INTRO))
  const wanted = textsOf(piece)
  let found = 0
  for (const text of textsOf(shown)) {
    const next = wanted[found]
    if (next !== undefined && hasAllOf(text, next)) {
      found += 1
    }
  }
  return shown.id === piece.id && found === wanted.length
}

export function statusOf(state: ThreadsState, thread: Thread): ThreadStatus {
  return threadStatus(thread, state.live[thread.id]?.asks[0]?.type)
}

const SIDE_STATUSES: ThreadStatus[] = ['approval', 'input', 'limited', 'unread', 'working']

/** The child threads, and the side chats that need a look. The list has them under their parent. */
export function listedSides(state: ThreadsState, thread: Thread): Thread[] {
  return state.threads
    .filter((entry) => entry.parentId === thread.id && (entry.delegated || SIDE_STATUSES.includes(statusOf(state, entry))))
    .sort((left, right) => left.createdAt - right.createdAt)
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

/** The thread whose turn Stop ends. The side chat was opened last, so it goes first. Null when nothing on screen runs. */
export function threadToStop(state: ThreadsState): Thread | null {
  const { main, side } = visiblePanes(state)
  return [side, main].find((thread) => thread?.running && !state.live[thread.id]?.stopping) ?? null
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

/** The work of the thread goes on, or a message of it was not sent yet. */
function isUnfinished(state: ThreadsState, thread: Thread): boolean {
  const status = statusOf(state, thread)
  return BUSY.includes(status) || status === 'limited' || isDraft(thread) || hasBusySide(state, thread)
}

/** The threads of the list by section. Side chats belong to their parent, and an unused draft shows only while open. */
export function threadSections(state: ThreadsState): Array<{ section: ThreadSection; threads: Thread[] }> {
  const listed = state.threads.filter(
    (thread) => thread.parentId === null && (thread.id === state.openId || !isUnused(state.threads, thread))
  )
  return SECTIONS.map((section) => ({
    section,
    threads: listed
      .filter((thread) => threadSection(thread, isUnfinished(state, thread)) === section)
      .sort(compareThreads)
  }))
}

/** The threads that have a tab. The open thread always has one. */
export function openTabs({ threads, tabs }: Pick<ThreadsState, 'threads' | 'tabs'>): Thread[] {
  return tabs.flatMap((id) => threads.find((thread) => thread.id === id && thread.parentId === null) ?? [])
}

/** What the dot of a thread says: it, or a thread that belongs to it, needs the user or is at work. */
export function dotOf(state: ThreadsState, thread: Thread): 'needs-you' | 'working' | null {
  const statuses = state.threads
    .filter((entry) => entry.id === thread.id || entry.parentId === thread.id)
    .map((entry) => statusOf(state, entry))
  if (statuses.some((status) => status === 'approval' || status === 'input')) {
    return 'needs-you'
  }
  return statuses.includes('working') ? 'working' : null
}

/** Holds the threads of one project. React only shows them, so a turn goes on when its thread is not on screen. */
export function createThreadManager(options: ThreadManagerOptions) {
  const { root, chat, store, notice } = options
  const now = options.now ?? Date.now
  const listeners = new Set<() => void>()
  /** The threads whose current turn is a resume at the reset. */
  const resumedAtReset = new Set<string>()
  /** The last turn of each thread. */
  const turns = new Map<string, Turn>()
  /** The keys of the requests that need no new answer in a thread, and the mode that they hold for. They are not saved. */
  const alwaysAllowed = new Map<string, { mode: PermissionMode; keys: Set<string> }>()
  /** The requests that were answered for the user, while the host has not confirmed it and they still wait. */
  const autoAnswered = new Set<string>()
  /** The threads that go back to an earlier message right now. They cannot send until the host is done. */
  const rewinding = new Set<string>()
  /**
   * The end of a turn, and what came after it, while the host has not answered the send of that turn. The thread stays
   * busy until then, so an answer always belongs to the current turn.
   */
  const held = new Map<string, ChatEvent[]>()
  /** The last title request of each thread. */
  const titleRequests = new Map<string, symbol>()
  /** Where the answers that the host has not confirmed yet go in their transcripts, in the order they were given. */
  let answerPlaces: Array<{ id: string; at: number }> = []
  /**
   * The message of each thread that starts a turn but still waits for the skills. The host does not know that turn, so
   * it cannot stop it.
   */
  const unsent = new Map<string, { item: ChatText; draft: Draft; composed: boolean; queued: boolean }>()
  /** Settles when the host was given the last steered message of a thread. */
  const steers = new Map<string, Promise<void>>()
  /** The model picker puts its rules here, because queued messages are sent without it. */
  const pick: { current: PickChoice } = { current: (thread, wanted) => wanted ?? thread.choice }
  /** What the user sent from the composer, oldest first. */
  let history: Draft[] = []
  /** The chat is closed, so the user sees none of the threads. */
  let hidden = options.hidden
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
  /** The id of each long page by its HTML. Calls of the same tool often show the same page. */
  const pageIds = new Map<string, string>()
  /** The ids of the pages that the main process has written. */
  const savedPages = new Set<string>()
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
    const saves = [change.threads, change.openId, change.tabs].some((entry) => entry !== undefined)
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
    const pages: Record<string, string> = {}
    const toSaved = (page: ThreadPage): ThreadPage => {
      const { html } = page
      if (html === undefined || html.length <= MAX_SAVED_DETAIL) {
        return page
      }
      const pageId = pageIds.get(html) ?? crypto.randomUUID()
      pageIds.set(html, pageId)
      if (!savedPages.has(pageId)) {
        pages[pageId] = html
      }
      return { pageId }
    }
    return {
      change: {
        index: {
          version: THREADS_VERSION,
          openThreadId: state.openId,
          tabs: openTabs(state).map((thread) => thread.id),
          threads: ids
        },
        changed: changed.map((thread) => ({
          ...thread,
          items: thread.items.map((item) => withPages(savedItem(item), toSaved)),
          draft: savedDraft(thread.draft, state.live[thread.id])
        })),
        ...(Object.keys(pages).length > 0 ? { pages } : {})
      },
      confirm: () => {
        saveFailed = false
        Object.keys(pages).forEach((id) => savedPages.add(id))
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
    return !hidden && seenThreads(state).includes(id)
  }

  /** Changes what is on screen. The user sees the threads that appear, so their results are read. */
  function show(change: Partial<Pick<ThreadsState, 'openId' | 'tabs' | 'sideId' | 'subagent' | 'wide' | 'threads'>>): void {
    const before = seenThreads(state)
    const after = seenThreads({ ...state, ...change })
    const threads = change.threads ?? state.threads
    const isRead = (thread: Thread): boolean => !hidden && thread.unread && after.includes(thread.id)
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

  /** What brings a thread back when the user goes on in it. Its parent stays where it is. */
  function broughtBack(): Pick<Thread, 'activeAt' | 'settledAt' | 'snoozedUntil' | 'archivedAt'> {
    return { activeAt: now(), settledAt: null, snoozedUntil: null, archivedAt: null }
  }

  /** Every change of a chat goes through here, so a pause never outlives the messages that it holds back. */
  function withLive(id: string, live: Live): ThreadsState['live'] {
    return { ...state.live, [id]: settlePause(live) }
  }

  function setLive(id: string, change: Partial<Live>): void {
    set({ live: withLive(id, { ...(state.live[id] ?? NOT_LIVE), ...change }) })
  }

  function updateChat(id: string, change: (chat: ChatState) => ChatState, fields: Partial<Thread> = {}): void {
    const thread = find(id)
    if (!thread) {
      return
    }
    const next = change(chatState(state, thread))
    set({
      threads: state.threads.map((entry) =>
        entry.id === id
          ? settleRest({ ...entry, items: next.items, running: next.status !== 'idle', ...fields }, next.began)
          : entry
      ),
      live: withLive(id, liveOf(next, state.live[id]?.hostAgent ?? null))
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
  function hasUndelivered({ id, undelivered, leftOut = [] }: Thread): boolean {
    return (undelivered.length > 0 || leftOut.some(({ send }) => send)) && !state.live[id]?.starting
  }

  /**
   * The message of this turn does not wait for the host any more. Returns false when Stop already ended that wait, and
   * another turn may run by now.
   */
  function endWait(id: string, turn: Turn | undefined): boolean {
    if (turns.get(id) !== turn || !state.waiting.includes(id)) {
      return false
    }
    set({ waiting: state.waiting.filter((entry) => entry !== id) })
    return true
  }

  /**
   * Notes the checkpoint of a turn on its message, so the thread can go back to before it. While the send waits for its
   * answer, that answer needs the message in the transcript as it is.
   */
  function markCheckpoint(id: string): void {
    const turn = turns.get(id)
    if (!turn?.checkpoint || state.waiting.includes(id)) {
      return
    }
    const { promptId, checkpoint } = turn
    turn.checkpoint = undefined
    updateChat(id, (current) => {
      const at = current.items.findLastIndex((item) => isPrompt(item) && item.id === promptId)
      const prompt = current.items[at]
      if (!prompt || !isPrompt(prompt)) {
        return current
      }
      const marked = { ...prompt, checkpoint }
      const { recovery } = current
      return {
        ...current,
        items: current.items.with(at, marked),
        recovery: recovery?.lost === prompt ? { ...recovery, lost: marked } : recovery
      }
    })
  }

  /** Takes the end of a turn that came before the answer of the host, and what came after it. */
  function releaseHeld(id: string): void {
    const events = held.get(id) ?? []
    held.delete(id)
    events.forEach(take)
  }

  /**
   * Runs one request and gives its result to `refused` or `accepted`, unless the project was left by then. After that, the
   * queue of the thread can go on.
   */
  function request(
    id: string,
    work: Promise<ChatSendResult>,
    refused: (error: string, unknown: boolean, keepMessage: boolean) => void,
    accepted: (leftOut: LeftOutContext[]) => void = () => undefined
  ): void {
    const settle = (result: ChatSendResult): void => {
      if (disposed) {
        return
      }
      if (result.ok) {
        accepted(result.leftOut ?? [])
      } else {
        refused(result.error, result.unknown === true, result.keepMessage === true)
      }
      advance(id)
    }
    work.then(settle, () => settle({ ok: false, error: 'The host did not answer.', unknown: true }))
  }

  /**
   * Skills are only loaded with the composer's picker, so a text that names another one waits until they are read. Null
   * when the text names none that is unknown.
   */
  function readSkillsFor(text: string): Promise<ChatCatalog> | null {
    const known = state.catalog
    if (!namesUnknownSkill(text, known.skills)) {
      return null
    }
    // No skills is an answer too. Only a read that failed leaves the ones from before.
    return chat
      .catalog(root)
      .catch(() => known)
      .then((found) => {
        if (!disposed) {
          options.onLeftOut?.(root, found.leftOut ?? [])
        }
        return found
      })
  }

  /** Sends a message with the skills that it names. */
  async function deliver(
    id: string,
    draft: Draft,
    item: ChatItem,
    send: (message: ChatPrompt) => Promise<ChatSendResult>
  ): Promise<ChatSendResult> {
    const sendWith = async (catalog: ChatCatalog): Promise<ChatSendResult> => {
      const result = await send(toMessage(draft, catalog.skills))
      const notes = leftOutNotes(draft.text, catalog)
      // A message that was refused gets its notes with its next try.
      if ((result.ok || result.unknown) && notes.length > 0) {
        reshapeChat(id, (current) => withNotesAfter(current, item, notes))
      }
      return result
    }
    const reading = readSkillsFor(draft.text)
    if (!reading) {
      return sendWith(state.catalog)
    }
    const found = await reading
    if (disposed) {
      // Nobody could stop a turn that starts now.
      return { ok: false, error: CHAT_CLOSED }
    }
    return sendWith(found)
  }

  /** Like `deliver`, for a steered message. It waits for the ones before it, which can still wait for the skills. */
  async function deliverInOrder(...[id, draft, item, send]: Parameters<typeof deliver>): Promise<ChatSendResult> {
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

  /** Only a thread of the list gets the tool for child threads, so a child cannot start children of its own. */
  function canDelegate(thread: Thread): boolean {
    return thread.parentId === null && !thread.delegated
  }

  /** The models that the texts name for child threads, each one once. */
  function modelsIn(texts: string[]): ModelChoice[] {
    return texts
      .flatMap((text) => namedModels(text, state.target.models ?? []))
      .filter(
        ({ provider, model }, index, named) =>
          named.findIndex((entry) => entry.provider === provider && entry.model === model) === index
      )
  }

  /** Puts a message that the agent did not get back into the draft. Neither the transcript nor a retry has it then. */
  function returnToDraft(id: string, draft: Draft, item: ChatItem): void {
    reshapeChat(id, (current) => ({
      ...current,
      items: current.items.filter((other) => other !== item),
      recovery: current.recovery?.draft === draft ? null : current.recovery
    }))
    update(id, (current) => ({ ...current, draft: joinDrafts(sourceOf(draft), current.draft) }))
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
      earlier = [],
      again = false,
      atReset = false,
      composed = false
    }: {
      choice?: ModelChoice | null
      /** Why the model that the message names is not used. */
      refused?: string | null
      goal?: string
      /** The queued message that the draft comes from. It leaves the queue only when the host took it. */
      queuedId?: string
      /** What the message goes on with, oldest first: the request, then each reply that was sent again. */
      earlier?: string[]
      /** The agent did not get the last message, and this is the same one. */
      again?: boolean
      /** The thread goes on by itself, because its limit was reset. */
      atReset?: boolean
      /** It goes back to the composer when something else has to be done before it can be sent. */
      composed?: boolean
    } = {}
  ): boolean {
    const thread = find(id)
    if (!thread || thread.running || rewinding.has(id)) {
      return false
    }
    resumedAtReset.delete(id)
    const chosen = choice ?? choiceOf(thread)
    const { prompt } = toMessage(draft)
    const turn: Turn = { provider: chosen?.provider ?? null, stopped: false }
    turns.set(id, turn)
    const { undelivered } = thread
    const linkedThreads = (draft.threads ?? []).flatMap((link) => find(link.id) ?? [])
    /** These go with the message as a whole, so what was left out of them before is covered. */
    const isCovered = (sourceId: string): boolean => linkedThreads.some((entry) => entry.id === sourceId)
    /** What did not fit before and goes with this message. */
    const rest = (thread.leftOut ?? []).filter((entry) => entry.send && !isCovered(entry.id))
    /** Names all of the added context that goes with this message. */
    const sentIds = [
      ...[...rest, ...linkedThreads].map((entry) => entry.id),
      ...undelivered.flatMap(({ sourceId }) => sourceId ?? [])
    ]
    const linked = linkedThreads.flatMap((other) => linkedThread(other, goesOnFrom(other, id, find) ? thread : null))
    // What is sent as new must not be in the history as well.
    const before = historyOf(again ? { ...thread, items: withoutAttempts(thread.items, prompt) } : thread)
      .filter((message) => !undelivered.some(({ text }) => text === message.text))
      // Only the threads use the ids.
      .map(({ id: _id, ...message }): ChatMessage => message)
    // The host gives the rest only the room that everything else leaves, so it does not push out what is new.
    const added = [
      ...rest.flatMap(({ messages }) => messages),
      ...undelivered,
      ...linked.map((message): ChatMessage => ({ ...message, linked: true }))
    ]
    const first = isDraft(thread)
    const taker = agentFor(state.live[id]?.hostAgent ?? null, state.target.agents, chosen?.provider ?? null)
    const wanted = wantedMode(thread)
    // Nobody is there to choose a mode when a thread goes on by itself, so the host decides about the thread's own.
    const mode = atReset && !taker ? wanted : effectiveMode(wanted, taker)
    const folder = options.folder()
    const maxMode = modeLimit(thread)
    const delegates = canDelegate(thread)
    // The host prefers the first one, so the newest text goes first.
    const delegateTo = delegates ? modelsIn([prompt, ...earlier.toReversed()]) : []
    const item: ChatText = {
      ...sentItem(draft, refused),
      ...(linked.length > 0 ? { linked } : {}),
      // After a restart, only the transcript can tell that this is not a request of its own.
      ...(earlier.length > 0 && prompt !== CONTINUE_PROMPT ? { earlier } : {}),
      ...(goal === undefined ? {} : { goal })
    }
    turn.promptId = item.id
    /** A message that waited in the queue is not one that the user writes now. */
    const byItself = atReset || queuedId !== undefined
    updateChat(
      id,
      (current) => ({
        ...startTurn(
          refused ? withItem(current, { kind: 'note', text: refused }) : current,
          item,
          { draft, earlier, goal },
          queuedId
        ),
        turnChoice: chosen
      }),
      {
        ...(chosen ? choiceFields(chosen) : {}),
        title: thread.title || titleFrom(prompt),
        ...broughtBack(),
        unread: byItself && thread.unread,
        // Only a message from the user brings a snoozed thread back. A queued one did that when it was written.
        ...(byItself ? { snoozedUntil: thread.snoozedUntil } : {}),
        // A later change of the project's default is for new threads. While no agent is known, Supervised is only for
        // this message, so the thread keeps the mode that the user wants.
        mode: { value: taker && mode ? mode : wanted, folder },
        ...(chosen ? { sent: { ...thread.sent, [chosen.provider]: chosen } } : {})
      }
    )
    set({ waiting: [...state.waiting, id] })
    unsent.set(id, { item, draft, composed, queued: queuedId !== undefined })
    request(
      id,
      deliver(id, draft, item, async (message) => {
        if (unsent.get(id)?.item !== item) {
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
          ...(earlier.length > 0 ? { original: earlier.join('\n\n') } : {}),
          ...(goal === undefined ? {} : { goal }),
          // The host refuses this for an agent without Supervised, and the thread then says to choose a mode.
          permissionMode: mode ?? 'supervised',
          // The user chose from the modes of this agent, so the turn must not go to another one.
          ...(chosen ?? (taker ? { provider: taker.provider } : {})),
          ...(thread.runId ? { runId: thread.runId } : {}),
          ...(before.length > 0 ? { history: before } : {}),
          ...(added.length > 0 ? { added } : {}),
          ...(maxMode ? { maxMode } : {}),
          ...(delegates ? { delegates } : {}),
          ...(delegateTo.length > 0 ? { delegateTo } : {})
        })
      }),
      (error, unknown, keepMessage) => {
        if (endWait(id, turn)) {
          if (atReset || unknown) {
            // The limit stays on screen with its Resume. By itself, the thread would be refused again and again, or send
            // a message that the agent may have.
            update(id, (current) => ({ ...current, limit: current.limit && { ...current.limit, resume: false } }))
          }
          // The end of the turn can arrive as an event first. It says why itself, and it can bring another limit.
          releaseHeld(id)
        }
        const ends = find(id)?.running && turns.get(id) === turn
        const stopped = state.live[id]?.stopping === true
        reshapeChat(
          id,
          (current) => (unknown ? loseTurn(current, item, error) : refuseTurn(current, item, error, queuedId)),
          ends ? { unread: !stopped && !isSeen(id), ...(stopped ? {} : { snoozedUntil: null }) } : {}
        )
        if (keepMessage && composed) {
          returnToDraft(id, draft, item)
        }
        if (turns.get(id) === turn) {
          markCheckpoint(id)
        }
        findAgent(id)
      },
      (leftOut) => {
        endWait(id, turn)
        updateChat(id, (current) => taken(current, item))
        markCheckpoint(id)
        update(id, (current) => {
          const known = current.leftOut ?? []
          const items = [
            ...known.filter((entry) => !sentIds.includes(entry.id)),
            // The whole of a thread can lack the same part again. The user still waits for that part, so it goes with
            // the next message that does not refer to the thread. The user did not choose that for other text.
            ...leftOut.map((entry) => ({
              ...entry,
              send: isCovered(entry.id) && known.some((before) => before.send && isSamePiece(before, entry))
            }))
          ]
          const sentItems = known.filter((entry) => sentIds.includes(entry.id))
          const accepted = {
            ...current,
            limit: null,
            undelivered: current.undelivered.filter((message) => !undelivered.includes(message)),
            leftOut: items.length > 0 ? items : undefined,
            ...(sentItems.length > 0 ? { sentRest: sentItems } : {})
          }
          // The agent can begin before this answer.
          return settleRest(accepted, state.live[id]?.began ?? false)
        })
        if (!taker) {
          findAgent(id)
        }
        releaseHeld(id)
      }
    )
    if (first && !thread.titleFixed) {
      void writeTitle(id, prompt)
    }
    return true
  }

  /**
   * Gives a message to the running turn, one from the queue or one that the user just sent. With `settled`, the message is
   * only for this turn, so it is not queued when the agent refuses it. `settled` then hears why.
   */
  function steer(id: string, entry: QueuedMessage, settled?: (refused: string | null) => void): void {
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
    const delegateTo = canDelegate(thread) ? modelsIn([toMessage(draft).prompt]) : []
    updateChat(
      id,
      (current) => ({
        ...(queued ? markSending(current, entry.id, item) : { ...current, steered: [...current.steered, entry.id] }),
        items: [...current.items, ...(unused ? [unused] : []), item],
        split: true
      }),
      broughtBack()
    )
    request(
      id,
      // The agent can go on to another turn while the skills are read, and only the host knows for sure which one runs.
      deliverInOrder(id, draft, item, (message) =>
        chat.steer({ chatId: id, turnId, messageId, ...message, ...(delegateTo.length > 0 ? { delegateTo } : {}) })
      ),
      (error, unknown) => {
        reshapeChat(id, (latest) => {
          if (unknown) {
            // The agent may have it, so only the user can send it again.
            const left = taken(latest, item, entry.id)
            return markUnknown(left, messageId) ?? left
          }
          if (settled) {
            const left = taken(latest, item, entry.id)
            return withItem(
              { ...left, items: left.items.filter((other) => other !== item) },
              { kind: 'note', text: `${error} The message of the app was not sent.` }
            )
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
        })
        settled?.(error)
      },
      () => {
        updateChat(id, (current) => taken(current, item, entry.id))
        settled?.(null)
      }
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
      post(id, draft, { ...modelFor(senderOf(thread, picked), draft), composed: true })
    } else if (followUp === 'steer' && !hasUndelivered(thread) && takesSteer(senderOf(thread), draft)) {
      steer(id, entry)
    } else {
      updateChat(
        id,
        (current) => ({ ...current, queue: [...current.queue, entry] }),
        broughtBack()
      )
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
      // One that is still on its way can come back to its place, so the ones after it wait.
      const isDue = next && (urgent.includes(next.id) || (!paused && !awaitsSteer(current)))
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
      endWait(id, turn)
      held.delete(id)
      const { item, draft, composed, queued } = waiting
      reshapeChat(
        id,
        (current) => {
          const { request: asked } = current
          const ended = applyChatEvent(stopped(giveBack(current, item)), {
            type: 'session.ended',
            sessionId: '',
            reason: 'cancelled'
          })
          if (composed || queued || !asked) {
            return ended
          }
          // It has no other place to go back to, so the transcript says what became of it, and Retry sends it.
          const { earlier, goal } = asked
          return { ...withNotesAfter(ended, item, [NOT_SENT]), recovery: { draft, earlier, goal, pause: null } }
        },
        { activeAt: now() }
      )
      if (composed) {
        returnToDraft(id, draft, item)
      }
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
    turns.set(id, { provider: find(id)?.provider ?? null, stopped: false })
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
    const problem = rewinding.has(id)
      ? GOING_BACK
      : (missing(chatState(state, thread), 'compact', 'compacting') ?? (thread.running ? BUSY_TURN : null))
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
    const problem = rewinding.has(id)
      ? GOING_BACK
      : objective && !paused
        ? newGoalProblem(sender, draft)
        : missing(sender.state, 'goals', 'goals')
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
        request: null
      }))
    }
    // The end of the session can arrive as an event first, and a queued message may have started by then.
    const settled = (current: ChatState): ChatState =>
      holds && current.changingGoal ? { ...current, status: 'idle', changingGoal: false } : current
    // The messages that waited can depend on the change that failed, so the user decides about them.
    const refused = (current: ChatState): ChatState =>
      holds && current.changingGoal ? { ...settled(current), paused: pausedAfter(current) } : current
    const before = sender.state.goal
    const requested = objective ? { objective, status: paused ? 'paused' : 'active' } : null
    control(id, { type: 'goal', objective, paused }, refused, (current) =>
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

  /** The user sent this message again, so it is not offered once more. */
  function markResent(id: string, item: ChatText): void {
    updateChat(id, (current) => ({
      ...current,
      items: current.items.map((other) => (other === item ? { ...item, delivery: 'resent' } : other))
    }))
  }

  /**
   * Goes on after a turn that ended early. The choice is the one that the picker shows. Without it, the thread keeps its
   * own, which the vendor may not offer any more.
   */
  function goOn(id: string, choice?: ModelChoice | null, atReset = false): boolean {
    const thread = find(id)
    const recovery = state.live[id]?.recovery ?? (thread ? savedRecovery(thread) : null)
    if (!thread || thread.running || !recovery || awaitsResend(thread)) {
      return false
    }
    const { earlier, goal } = recovery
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
    return post(id, draft, { choice, earlier, goal, atReset, again })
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

  function take(message: ChatEvent): void {
    const { chatId, event } = message
    const thread = find(chatId)
    if (!thread) {
      return
    }
    if (event.type === 'chat.released') {
      if (!released) {
        released = true
        options.onReleased()
      }
    } else if (held.has(chatId) || (event.type === 'session.ended' && state.waiting.includes(chatId))) {
      held.set(chatId, [...(held.get(chatId) ?? []), message])
    } else if (event.type === 'chat.started') {
      const { provider, runId, branch, checkpointId }: ChatStartedEvent = event
      const turn = turns.get(chatId)
      if (turn) {
        turn.provider = provider
      }
      nameProvider(thread, provider)
      update(chatId, (current) => ({ ...current, runId, branch, review: undefined }))
      if (turn && checkpointId) {
        turn.checkpoint = { id: checkpointId, runId }
        markCheckpoint(chatId)
      }
    } else if (event.type === 'chat.delegated') {
      addChild(chatId, event.child)
    } else if (thread.running || WITHOUT_TURN.includes(event.type)) {
      if (event.type === 'session.started') {
        nameProvider(thread, event.provider)
      }
      // A turn that was stopped when the project was left can still send events after the user came back. A warning is
      // always shown, because a host that restarts sends one to the threads whose turn is over.
      const apply = (): void => {
        updateChat(chatId, (current) => applyChatEvent(current, event), changesFrom(thread, event))
        const asks = event.type === 'permission' || event.type === 'question'
        if (asks && thread.delegated && thread.parentId !== null) {
          // The list shows a child only through its parent.
          update(thread.parentId, (parent) => ({ ...parent, snoozedUntil: null }))
        }
        advance(chatId)
      }
      if (event.type === 'request.resolved') {
        autoAnswered.delete(`${chatId} ${event.requestId}`)
      }
      if (event.type !== 'permission' || !isAllowed(chatId, event)) {
        apply()
        return
      }
      const turn = turns.get(chatId)
      const key = `${chatId} ${event.requestId}`
      autoAnswered.add(key)
      request(
        chatId,
        chat.answer({ chatId, requestId: event.requestId, decision: 'allow' }),
        () => {
          // The user can still answer it, unless the agent took it back or its turn is over.
          if (autoAnswered.delete(key) && find(chatId)?.running && turns.get(chatId) === turn) {
            apply()
          }
        },
        () => autoAnswered.delete(key)
      )
    }
  }

  /** What is always allowed in the current mode of the thread. The mode of a child can also change with its parent. */
  function allowedKeys(thread: Thread): Set<string> | undefined {
    const allowed = alwaysAllowed.get(thread.id)
    return allowed?.mode === wantedMode(thread) ? allowed.keys : undefined
  }

  /** The user chose Always allow for this request before. */
  function isAllowed(id: string, ask: PermissionAsk): boolean {
    if (ask.delegate) {
      return options.delegatesAllowed()
    }
    const thread = find(id)
    const key = permissionKey(ask)
    return thread !== undefined && key !== null && allowedKeys(thread)?.has(key) === true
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
    const draft = { ...EMPTY_MESSAGE, text: prompt }
    const item = sentItem(draft, null)
    turns.set(id, { provider, stopped: false, promptId: item.id })
    set({ threads: [...state.threads, withChoice(thread, choice)] })
    updateChat(id, (current) => ({
      // The host already took the message, so nothing can give it back.
      ...taken(startTurn(current, item, { draft, earlier: [] }), item),
      turnChoice: choice
    }))
    updateChat(parentId, (current) =>
      withItem(current, { kind: 'note', text: 'The agent started a child thread.', threads: [{ id, title }] })
    )
    findAgent(id)
  }

  function childrenOf(id: string): Thread[] {
    return state.threads.filter((thread) => thread.delegated && thread.parentId === id)
  }

  /** Stops the turn of a thread and the child threads that it started, also after that turn is over. */
  function stopWithChildren(id: string, by: 'user' | 'urgent'): void {
    // A child that waits for a usage limit must not go on by itself either.
    childrenOf(id).forEach((child) => (child.running ? stopTurn(child.id, 'user') : markStopped(child.id)))
    stopTurn(id, by)
  }

  /** What an event means for the place of its thread in the list. */
  function changesFrom(thread: Thread, event: ChatEvent['event']): Partial<Thread> {
    if (event.type === 'permission' || event.type === 'question') {
      return { snoozedUntil: null, settledAt: null }
    }
    if (event.type === 'context-usage' || event.type === 'usage-limits') {
      const provider = state.live[thread.id]?.agent?.provider ?? thread.provider
      if (!provider) {
        return {}
      }
      // The numbers of another agent do not belong together with these.
      const known = thread.usage?.provider === provider ? thread.usage : { context: null, limits: null }
      const reported =
        event.type === 'context-usage'
          ? { context: { usedTokens: event.usedTokens, maxTokens: event.maxTokens } }
          : { limits: event.windows }
      return { usage: { ...known, ...reported, provider, at: now() } }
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
    const provider = turn?.provider ?? null
    // Only the user turns the resume for a limit on again. A limit that the turn reaches after it did some work is
    // another one, unless it holds since the last reset.
    const staysOff = turn?.staysOff === true && (stillHolds || !state.live[thread.id]?.began)
    // The user can pick another provider for the next message while the turn runs. That one has not reached a limit. A
    // turn that the user stopped can still reach one before it ends.
    const action =
      wanted === 'resume' && (provider !== thread.provider || turn?.stopped || staysOff) ? 'ask' : wanted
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
      tabs: state.tabs.includes(main.id) ? state.tabs : [...state.tabs, main.id],
      sideId: kept?.id ?? null,
      subagent: side === null && main.id === state.openId ? state.subagent : null,
      // The user can be at work in the side chat that takes the place of the thread.
      wide: state.wide && isSameSide,
      // An unused draft that nobody looks at has nothing to come back for, unless files are on their way to it.
      threads: state.threads.filter(
        (entry) =>
          entry.id === main.id || entry.id === kept?.id || state.reading[entry.id] || !isUnused(state.threads, entry)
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

  /** Closes only the tab. The thread stays in the list, and its work goes on. */
  function closeTab(id: string): void {
    const shown = openTabs(state).map((thread) => thread.id)
    const at = shown.indexOf(id)
    if (at < 0) {
      return
    }
    const tabs = shown.filter((entry) => entry !== id)
    set({ tabs })
    if (id !== state.openId) {
      return
    }
    // The next tab takes the place of the closed one, or the one before it when that was the last.
    const next = tabs[at] ?? tabs.at(-1)
    if (next === undefined) {
      openDraft()
    } else {
      open(next)
    }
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
    if (done) {
      pauseQueues(id)
    }
    undoable(label, () => {
      apply({ pinned, settledAt, snoozedUntil, archivedAt }, (entry) => stopped.get(entry.limit) ?? entry.limit)
    })
  }

  /**
   * The thread is settled or archived now, so what waits in its queue and in those of its side chats and child threads
   * needs Resume or Send now, as after Stop.
   */
  function pauseQueues(id: string): void {
    for (const thread of state.threads.filter((entry) => entry.id === id || entry.parentId === id)) {
      setLive(thread.id, { paused: true })
    }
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
        ...(from.parentId === null ? {} : { forkOf: { id: from.id } }),
        context: historyOf(from),
        mode: copiedMode(from),
        draft: asks ? EMPTY_DRAFT : draft
      }),
      choice ?? choiceOf(from)
    )
    set({ threads: [...state.threads, side] })
    open(side.id)
    if (asks) {
      dispatch(side.id, messageOf(draft), 'queue')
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
    // While the thread goes back, the message stays in the composer.
    if (question === null && (!canSendDraft(draft) || rewinding.has(id))) {
      return
    }
    history = [...history, own]
    if (question !== null) {
      update(id, (current) => ({ ...current, draft: EMPTY_DRAFT }))
      startSide(id, { ...draft, text: question }, picked)
      return
    }
    const message = messageOf(draft)
    // A thread at work has nothing for the user yet, unless a side chat or child thread of it needs an answer. With one
    // that is put away the user is done.
    const order = threadSections(state)
      .flatMap(({ threads }) => threads)
      .filter(
        (entry) =>
          entry.archivedAt === null &&
          entry.snoozedUntil === null &&
          entry.settledAt === null &&
          (entry.pinned !== null || dotOf(state, entry) === 'needs-you' || listStatusOf(state, entry) !== 'working')
      )
    // A fork that has not sent anything yet is the start of each of the threads.
    const start: Partial<Thread> =
      isDraft(thread) && thread.context.length > 0
        ? {
            context: thread.context,
            mode: thread.mode,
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
      post(entry.id, withoutModel(message), { composed: true })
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

  /** Whether the open thread has a conversation. A draft has none yet, also when the user is writing in it. */
  function hasSession(): boolean {
    const thread = find(state.openId)
    return thread !== undefined && !isDraft(thread)
  }

  /**
   * Sends a request for briefs to the open thread or to a new one. What the user is writing stays where it is. The
   * request never waits in the queue. Returns false when nothing was sent, and 'busy' when that is because the thread
   * works, goes back to an earlier message or has messages that wait. The caller shows that reason, because a note would
   * split the reply that the agent is writing. Without a permission mode, a note in the thread says so.
   */
  function askForBriefs(prompt: string, startNew: boolean): boolean | 'busy' {
    if (disposed || (!startNew && !hasSession())) {
      return false
    }
    const shown = find(state.openId)
    if (startNew && !(shown && isUnused(state.threads, shown))) {
      openDraft()
    }
    const thread = find(state.openId)
    if (!thread) {
      return false
    }
    const draft: Draft = { ...EMPTY_MESSAGE, text: prompt }
    open(thread.id)
    if (thread.running || rewinding.has(thread.id) || chatState(state, thread).queue.length > 0) {
      return 'busy'
    }
    if (!effectiveMode(wantedMode(thread), recipientOf(senderOf(thread), draft).taker)) {
      note(thread.id, 'The request for briefs was not sent. Choose a permission mode first, then ask again.')
      return false
    }
    if (isDraft(thread)) {
      // A fixed title is not sent to the title model.
      update(thread.id, (current) => ({ ...current, title: 'Update briefs', titleFixed: true }))
    }
    return post(thread.id, draft, modelFor(senderOf(thread), draft))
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
      const settled = swept.filter(({ settledAt }, index) => settledAt !== null && state.threads[index]?.settledAt === null)
      set({ threads: swept })
      settled.forEach(({ id }) => pauseQueues(id))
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
    const threads = saved.threads.map(withMessageIds).map((entry) => {
      // An earlier version saved side chat results without an id.
      const undelivered = entry.undelivered.map((message) => ({ sourceId: crypto.randomUUID(), ...message }))
      const thread = undelivered.length > 0 ? { ...entry, undelivered } : entry
      if (thread.running) {
        const items: ThreadItem[] = [...stopCalls(thread.items), { kind: 'note', text: CUT_OFF }]
        // A thread is saved without what went along once the agent began.
        return settleRest({ ...thread, running: false, items }, false)
      }
      return thread.parentId === null && isEmptyDraft(thread) ? renewDraft(thread) : thread
    })
    set({ ready: true, threads, tabs: saved.tabs ?? [] })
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
      const { pages = {} } = loaded
      for (const [id, html] of Object.entries(pages)) {
        pageIds.set(html, id)
        savedPages.add(id)
      }
      const toHtml = (page: ThreadPage): ThreadPage => {
        const html = page.pageId !== undefined && Object.hasOwn(pages, page.pageId) ? pages[page.pageId] : undefined
        return html === undefined ? page : { html }
      }
      const threads = loaded.store.threads.map((thread) => ({
        ...thread,
        items: thread.items.map((item) => withPages(item, toHtml))
      }))
      threads.forEach((thread) => savedThreads.set(thread.id, thread))
      loaded.notices.forEach(notice)
      start({ ...loaded.store, threads })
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
    closeTab,
    hasSession,
    askForBriefs,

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

    stop: (id: string): void => stopWithChildren(id, 'user'),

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
        stopWithChildren(id, 'urgent')
      }
      advance(id)
    },
    /** Sends a message of the transcript again, for which it is not known if the agent got it. */
    resend: (id: string, item: ChatText): void => {
      const thread = find(id)
      if (!thread || (!thread.running && !modeOf(id)) || item.delivery !== 'unknown' || !thread.items.includes(item)) {
        return
      }
      if (rewinding.has(id)) {
        return
      }
      const recovery = state.live[id]?.recovery
      markResent(id, item)
      if (!thread.running && recovery?.lost === item) {
        // The transcript does not have everything that went with the message, such as its goal.
        const { draft, earlier, goal } = recovery
        post(id, draft, { ...modelFor(senderOf(thread), draft), earlier, goal, again: true })
      } else {
        dispatch(id, draftOfItem(item), 'steer')
      }
    },
    /** Opening another message first saves the open one. If that cannot be saved, it stays open. */
    editQueued: (id: string, entryId: string | null): void => {
      updateChat(id, (current) => {
        if (entryId === null) {
          return { ...current, editing: null }
        }
        const entry = current.queue.find((other) => other.id === entryId)
        const saved = entry && current.editing !== entryId ? saveEdit(current) : null
        return entry && saved ? { ...saved, editing: entryId, editingText: entry.draft.text } : current
      })
      advance(id)
    },
    /** The open edit is saved with the draft of the thread, so this has to change the thread. */
    typeQueued: (id: string, text: string): void =>
      updateChat(id, (current) => ({ ...current, editingText: text })),
    saveQueued: (id: string): void => {
      updateChat(id, (current) => saveEdit(current) ?? current)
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
      update(id, (thread) => ({ ...thread, ...broughtBack() }))
      setLive(id, { paused: false })
      advance(id)
    },

    compact,
    setGoal,
    note,
    /** Opens an empty thread with this draft. A fork keeps the model and the mode, and its agent gets the conversation. */
    clear: (id: string, draft: Draft, fork = false): void => {
      const from = find(id)
      if (!from) {
        return
      }
      const context = fork ? historyOf(from) : []
      const { quote, citations, comments } = from.draft
      // The draft held the command.
      update(id, (thread) => ({ ...thread, draft: EMPTY_DRAFT }))
      openDraft()
      const next = state.openId ?? ''
      update(next, (thread) => ({
        ...(fork ? { ...withChoice(thread, choiceOf(from)), context, mode: copiedMode(from) } : thread),
        ...(context.length > 0 ? { forkOf: { id } } : {}),
        draft: { ...thread.draft, quote, citations, comments }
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

    /** The user ends a run on its card, and the host then cancels the turn that works in it and its child threads. */
    markRunStopped: (runId: string): void =>
      state.threads
        .filter((thread) => thread.running && thread.runId === runId)
        .flatMap((thread) => [thread, ...childrenOf(thread.id)])
        .forEach(({ id }) => markStopped(id)),

    findAgent,
    agentOf,
    modeOf,
    /** The widest mode of a child thread. Undefined for a thread that can use any mode. */
    modeLimit: (id: string): PermissionMode | undefined => {
      const thread = find(id)
      return thread && modeLimit(thread)
    },
    setMode: (id: string, value: PermissionMode) => {
      // The user decides anew what the agent may do. The mode also limits the child threads.
      alwaysAllowed.delete(id)
      childrenOf(id).forEach((child) => alwaysAllowed.delete(child.id))
      update(id, (thread) => ({ ...thread, mode: { value, folder: options.folder() } }))
    },
    /** Takes what the model picker shows, so the agent and the mode of the open thread belong to it. */
    follow: (target: ChatTarget): void => {
      set({ target })
      // Another agent can change the mode of a child thread. What was allowed must not come back with the old mode.
      for (const [id, { mode }] of alwaysAllowed) {
        const thread = find(id)
        if (!thread || wantedMode(thread) !== mode) {
          alwaysAllowed.delete(id)
        }
      }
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
      // The agent has a message that joined a running turn as a part of that turn, so its session does not end before it.
      const joined = message.messageId ? kept.findLast((item) => isPrompt(item) && !item.messageId) : undefined
      rewinding.add(id)
      const result = await chat
        .rewind({
          chatId: id,
          root,
          ...(checkpoint ? { checkpointId: checkpoint.id, runId: checkpoint.runId } : {}),
          ...(thread.runId ? { threadRunId: thread.runId } : {}),
          // Only the threads use the ids.
          history: historyOf({ ...thread, items: kept }).map(({ id: _id, ...entry }): ChatMessage => entry),
          keptCheckpoints: kept.flatMap((item) =>
            isPrompt(item) && item.checkpoint && item !== joined ? [item.checkpoint.id] : []
          ),
          revertFiles
        })
        .catch(() => ({ ok: false as const, error: 'The host did not answer.' }))
      rewinding.delete(id)
      if (disposed || !find(id)) {
        return result.ok
      }
      if (!result.ok) {
        updateChat(id, (current) => withItem(current, { kind: 'error', text: result.error }))
        advance(id)
        return false
      }
      turns.delete(id)
      resumedAtReset.delete(id)
      // The agent got these results with a message that is gone now, or not at all.
      const pending = kept
        .slice(kept.findLastIndex(isPrompt) + 1)
        .flatMap((item) =>
          item.kind === 'side'
            ? [{ ...sideResult(item.text, item.delegated), sourceId: item.id ?? crypto.randomUUID() }]
            : []
        )
      /** What the messages that stay refer to. The rest of anything else has nothing to go on from. */
      const sources = kept.flatMap((item) => ('threads' in item ? (item.threads ?? []).map((link) => link.id) : []))
      update(id, ({ draft: typed, leftOut, ...current }) => {
        const rest = leftOut?.filter((entry) => sources.includes(entry.id)) ?? []
        return {
          ...current,
          items: result.note ? [...kept, { kind: 'note', text: result.note }] : kept,
          undelivered: pending,
          ...(rest.length > 0 ? { leftOut: rest } : {}),
          limit: null,
          activeAt: now(),
          title: kept.length === 0 && !current.titleFixed ? '' : current.title,
          draft: joinDrafts(sourceOf(draftOfItem(message)), typed)
        }
      })
      // The agent and the queue stay. What the host knew about the last turn goes with that turn.
      setLive(id, { request: null, began: false, unsent: [], outcome: null, recovery: null, suggestion: null, context: null })
      findAgent(id)
      advance(id)
      return true
    },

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

    /** Allows this request and the very same one later in the thread, also when that already waits. */
    alwaysAllow: (id: string, ask: PermissionAsk): void => {
      const thread = find(id)
      const key = permissionKey(ask)
      if (!thread || key === null) {
        return
      }
      alwaysAllowed.set(id, { mode: wantedMode(thread), keys: new Set(allowedKeys(thread)).add(key) })
      for (const waiting of state.live[id]?.asks ?? []) {
        if (waiting.type === 'permission' && permissionKey(waiting) === key) {
          manager.answer(id, waiting, { decision: 'allow' })
        }
      }
    },

    /** Does what the page of an MCP server asks for. The host asks the user first when that is needed. */
    useApp: async (id: string, server: string, action: McpAppAction): Promise<ChatAppResult> => {
      const over = { ok: false as const, error: 'The session is not running.' }
      if (!find(id)?.running) {
        return over
      }
      const turn = turns.get(id)
      const result = await chat
        .app({ chatId: id, server, action })
        .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }))
      if (result.ok && action.type === 'message') {
        // The user allowed it for this turn and not for a new one, so it never waits in the queue.
        const thread = find(id)
        if (disposed || !thread?.running || turns.get(id) !== turn) {
          return over
        }
        const draft = { ...EMPTY_MESSAGE, text: action.text }
        const sender = senderOf(thread)
        // The model in the picker is for the next message of the user.
        if (!takesSteer({ ...sender, picked: sender.state.turnChoice }, draft)) {
          return { ok: false, error: 'The agent takes no message right now, so it was not sent.' }
        }
        return new Promise((resolve) =>
          steer(id, { id: crypto.randomUUID(), draft }, (refused) =>
            resolve(refused === null ? result : { ok: false, error: refused })
          )
        )
      }
      return result
    },

    /** Declines a request with the message that the user is writing. */
    decline: (id: string, ask: ChatAsk, draft: Draft): void => {
      const { requestId } = ask
      const written = find(id)?.draft
      const { answering } = state.live[id] ?? NOT_LIVE
      if (answering.includes(requestId)) {
        return
      }
      const declineWith = (catalog: ChatCatalog): void => {
        const message = { ...draft, text: withComments(draft.text, written?.comments) }
        const reply = { decision: 'deny' as const, feedback: toReply(message, catalog.skills) }
        manager.answer(id, ask, reply, leftOutNotes(draft.text, catalog), written)
      }
      const reading = readSkillsFor(draft.text)
      if (!reading) {
        declineWith(state.catalog)
        return
      }
      // The request takes no other answer while the skills are read.
      setLive(id, { answering: [...answering, requestId] })
      void reading.then((catalog) => {
        if (disposed) {
          return
        }
        const current = state.live[id] ?? NOT_LIVE
        setLive(id, { answering: current.answering.filter((entry) => entry !== requestId) })
        // The turn can end while the skills are read, and the request goes away with it.
        if (current.asks.some((entry) => entry.requestId === requestId)) {
          declineWith(catalog)
        }
      })
    },

    /**
     * Answers a request. The feedback of a denial is the message that the user wrote, so it takes the citations of
     * `written` along. The transcript shows the notes below it.
     */
    answer: (
      id: string,
      ask: ChatAsk,
      reply: ChatReply,
      notes: string[] = [],
      written: ThreadDraft = find(id)?.draft ?? EMPTY_DRAFT
    ): void => {
      const { requestId } = ask
      const { answering } = state.live[id] ?? NOT_LIVE
      if (answering.includes(requestId)) {
        return
      }
      const typed = 'decision' in reply ? (reply.feedback ?? '') : ''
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
              { kind: 'agent', text: ask.prompt, id: crypto.randomUUID(), asked: true },
              {
                kind: 'user',
                text: answerText(ask, reply.answer),
                id: crypto.randomUUID(),
                asked: true,
                ...(files.length > 0 ? { files } : {})
              }
            ]
          : feedback
            ? [
                { kind: 'user', text: feedback, id: crypto.randomUUID(), asked: true, messageId: requestId },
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
                citations: draft.citations?.filter((citation) => !citations.includes(citation)),
                comments: draft.comments?.filter((comment) => !sent.comments?.includes(comment))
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
    /** Remembers for the list what the user did with the edits of a run. */
    noteReview: (runId: string, result: 'accepted' | 'discarded'): void => {
      if (state.threads.some((thread) => thread.runId === runId)) {
        set({
          threads: state.threads.map((thread) =>
            thread.runId === runId ? { ...thread, review: { result, at: now() } } : thread
          )
        })
      }
    },
    /** Takes the thread out of the archive, the snoozed and the settled ones. The week of inactivity starts again. */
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
      show({
        sideId: null,
        wide: false,
        ...(side && isEmptyDraft(side) ? { threads: state.threads.filter((thread) => thread !== side) } : {})
      })
    },
    openSubagent: (threadId: string, id: string) => show({ subagent: { threadId, id }, wide: false }),
    closeSubagent: () => show({ subagent: null, wide: false }),
    /** Says whether the chat is closed. What ended in the meantime counts as read when it opens again. */
    setHidden: (next: boolean): void => {
      if (next !== hidden) {
        hidden = next
        show({})
      }
    },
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
      const id = crypto.randomUUID()
      const item: ThreadItem = { kind: 'side', text: result.text, id, ...(delegated ? { delegated } : {}) }
      updateChat(parent.id, (current) => withItem(current, item), {
        // Going back to an earlier message finds the result by the item, so both have one id.
        undelivered: [...parent.undelivered, { ...sideResult(result.text, delegated), sourceId: id }],
        activeAt: now(),
        settledAt: null,
        snoozedUntil: null,
        archivedAt: null
      })
    },

    /**
     * Whether this piece of the added context that did not fit goes with the next message. Neither this nor a dismissal
     * is possible while a message of the thread waits for its answer, because that can change the pieces.
     */
    setSendLeftOut: (id: string, sourceId: string, send: boolean): void => {
      if (state.waiting.includes(id)) {
        return
      }
      update(id, (thread) => {
        const shown = thread.leftOut?.find((entry) => entry.id === sourceId)
        if (!shown) {
          return thread
        }
        const choose = (entries?: ThreadLeftOut[]): ThreadLeftOut[] | undefined =>
          entries?.map((entry) => (isSamePiece(entry, shown) ? { ...entry, send } : entry))
        // What went with the running turn can come back. The user's latest choice is also about that when it is the same
        // text. Other text of the same source is not what the user saw, so it keeps its own choice.
        return { ...thread, leftOut: choose(thread.leftOut), sentRest: choose(thread.sentRest) }
      })
    },
    /** What the notice does not show can still come back when the running turn ends early. */
    dismissLeftOut: (id: string): void => {
      if (state.waiting.includes(id)) {
        return
      }
      update(id, ({ leftOut = [], ...thread }) => {
        const sentRest = thread.sentRest?.filter((entry) => !leftOut.some((dismissed) => containsPiece(dismissed, entry)))
        return { ...thread, sentRest: sentRest?.length ? sentRest : undefined }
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
          items: stopCalls(thread.items.slice(0, itemIndex + 1)).map(withoutCheckpoint),
          forkOf: { id }
        }),
        choiceOf(thread)
      )
      set({ threads: [fork, ...state.threads] })
      open(fork.id)
    },

    resume: (id: string, choice?: ModelChoice | null) => goOn(id, choice),
    setResumeAtReset: (id: string, resume: boolean): void => {
      const thread = find(id)
      if (!thread?.limit || (resume && !canResumeAtReset(thread))) {
        return
      }
      const turn = turns.get(id)
      if (turn && thread.running) {
        turn.staysOff = !resume
      }
      update(id, (current) => ({ ...current, limit: current.limit && { ...current.limit, resume } }))
    },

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
  return manager
}
