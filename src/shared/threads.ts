import {
  isAdapterProvider,
  isPermissionMode,
  isUsageWindows,
  type AdapterProvider,
  type AdapterUsageWindow,
  type PermissionMode,
  type SubagentStatus
} from './adapters'
import {
  isChatFile,
  isChatId,
  isChatMessages,
  isLeftOutContext,
  isModelChoice,
  parseModelPreferences,
  type ChatFile,
  type ChatMessage,
  type LeftOutContext,
  type ModelChoice,
  type ModelPreferences
} from './chat'
import { isFolderIdentity, type FolderIdentity } from './folder'
import { isMcpApp, type McpApp } from './mcp-apps'
import { MAX_VISUAL_HTML, isVisual, type Visual } from './visual'
import { isCheckpointId } from './workspace'

export const THREADS_VERSION = 1

/** Points at another thread. The title is the one it had when the link was made. */
export type ThreadLink = { id: string; title: string }

/** The files of a run as they were before a message. */
export type ThreadCheckpoint = { id: string; runId: string }

/** What the user wrote about a line, or about a whole file. */
export type ReviewComment = {
  path: string
  /** Null for the whole file. */
  line: number | null
  /** `old` is a line that the change removed. */
  side: 'old' | 'new'
  /** The line as the user saw it. */
  code: string
  text: string
}

export type ChosenModel = { provider: AdapterProvider; id: string; label: string }

const CHIP_KINDS = ['file', 'project', 'thread', 'model', 'quote', 'review'] as const

/** Something the message refers to besides its text and files. */
export type ContextChip = {
  id: string
  kind: (typeof CHIP_KINDS)[number]
  label: string
  /** What the agent reads. A model chip has none, because it only chooses who answers. */
  text?: string
  /** The path in the text, if it has one. */
  path?: string
  model?: ChosenModel
}

export type ThreadText = {
  /** `side` is a result that the user added from a side chat or a child thread. */
  kind: 'user' | 'agent' | 'reasoning' | 'plan' | 'note' | 'error' | 'side'
  text: string
  /** Names a message of the conversation. Its copy in a fork or side chat keeps it. */
  id?: string
  /** Absolute paths of the files sent with a user message. */
  files?: string[]
  /** What the composer knew about those files. */
  attached?: ChatFile[]
  chips?: ContextChip[]
  /** Names a message to a running turn, so a later warning can say what became of it. */
  messageId?: string
  /** Set when nothing says if the agent got the message. `resent` is one that the user sent again. */
  delivery?: 'unknown' | 'resent'
  threads?: ThreadLink[]
  /** The messages of those threads as they were sent, for a session that has to go on without the earlier one. */
  linked?: ChatMessage[]
  /** A question that the agent asked during a turn, or the answer to it. It is neither a prompt nor a result. */
  asked?: true
  /** Set on a message of the user, so the thread can go back to before it. */
  checkpoint?: ThreadCheckpoint
  /** The parts of the message, when it was more than the text that the user typed. */
  draft?: ThreadDraft
  /** Set on a reply that was sent again. What it goes on with, oldest first: the request, then each such reply. */
  earlier?: string[]
  /** The goal that a message of the user set, so it is set again when the message is sent again. */
  goal?: string
  /** The result comes from a child thread and not from a side chat. */
  delegated?: true
}

/**
 * The HTML of a page, or the id of the file that has it. A saved thread names a long page by its id. In the window, only
 * a page whose file could not be read still has one, so the page is there again once its file is.
 */
export type ThreadPage = { html: string; pageId?: undefined } | { html?: undefined; pageId: string }

export type ThreadApp = Omit<McpApp, 'html'> & ThreadPage

export type ThreadTool = {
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
  /** The page that the MCP server has for the call. */
  app?: ThreadApp
}

export type ThreadSubagent = {
  kind: 'subagent'
  id: string
  status: SubagentStatus
  text: string
  /** What the subagent did, as far as the vendor reports it. */
  items?: Array<ThreadText | ThreadTool>
}

/** An image or video from the agent. The text is its path. */
export type ThreadMedia = { kind: 'media'; text: string }

/** A page that the agent published. */
export type ThreadVisual = { kind: 'visual' } & Omit<Visual, 'html'> & ThreadPage

export type ThreadItem = ThreadText | ThreadMedia | ThreadVisual | ThreadTool | ThreadSubagent

/** The item with another page in its visual or app. */
export function withPages<Item extends ThreadItem>(item: Item, change: (page: ThreadPage) => ThreadPage): Item {
  // The new page can have the other one of the two fields.
  const none = { html: undefined, pageId: undefined }
  if (item.kind === 'visual') {
    return { ...item, ...none, ...change(item) }
  }
  if (item.kind === 'tool' && item.app) {
    return { ...item, app: { ...item.app, ...none, ...change(item.app) } }
  }
  return item.kind === 'subagent' && item.items
    ? { ...item, items: item.items.map((entry) => withPages(entry, change)) }
    : item
}

/** A message the user has not sent yet. */
export type ThreadDraft = {
  text: string
  /** The passage that a side chat asks about. */
  quote: string | null
  files: string[]
  /** What is known about those files. */
  attached?: ChatFile[]
  chips?: ContextChip[]
  threads: ThreadLink[]
  /** Plan texts of the agent that the message quotes. */
  citations?: string[]
  /** Review comments on files, which go at the end of the message. */
  comments?: ReviewComment[]
}

/** With `send`, it goes with the next message. */
export type ThreadLeftOut = LeftOutContext & { send: boolean }

/** The numbers as the vendor gave them. Null for what it did not report. */
export type ThreadUsage = {
  provider: AdapterProvider
  /** Unix milliseconds. */
  at: number
  context: { usedTokens: number; maxTokens: number } | null
  limits: AdapterUsageWindow[] | null
}

/** All times are Unix milliseconds. */
export type Thread = {
  /** Also the id of its chat in the host. */
  id: string
  title: string
  /** The user chose the title, so nothing else changes it. */
  titleFixed: boolean
  provider: AdapterProvider | null
  /** Null leaves the choice to the vendor. */
  model: string | null
  effort?: string
  serviceTier?: string
  /** The choice that was last sent to each vendor. */
  sent?: Partial<Record<AdapterProvider, ModelChoice>>
  /**
   * The permission mode that the user chose, or that the last message was sent with. It counts only for this folder,
   * because another one can be put at the same path. Without it, the default of the project applies.
   */
  mode?: { value: PermissionMode; folder: FolderIdentity | null }
  /** The project's branch when the last turn started. */
  branch: string | null
  /** The run whose worktree holds the edits of this thread. */
  runId: string | null
  /** What the user did with the edits of that run, and when. */
  review?: { result: 'accepted' | 'discarded'; at: number }
  items: ThreadItem[]
  /** Messages from before this thread, which its agent gets but the transcript does not show. Side chats use it. */
  context: ChatMessage[]
  /** Text added since the last message that the agent has not received. */
  undelivered: ChatMessage[]
  /** Added context that did not fit in the messages so far. There is one entry for each id. */
  leftOut?: ThreadLeftOut[]
  /**
   * The part of `leftOut` that went with the last message, by itself or in the whole of its thread. It goes back there
   * when the agent does nothing with it.
   */
  sentRest?: ThreadLeftOut[]
  draft: ThreadDraft
  createdAt: number
  activeAt: number
  /** A turn is running. A saved thread keeps it, so the next launch knows that the turn was cut off. */
  running: boolean
  unread: boolean
  /** The place among the pinned threads, or null. */
  pinned: number | null
  settledAt: number | null
  neverSettle: boolean
  snoozedUntil: number | null
  archivedAt: number | null
  /**
   * The last turn reached the usage limit of `provider`. With `resume` the thread goes on by itself when the limit
   * resets, but only with that provider.
   */
  limit: { resetsAt: number | null; resume: boolean; provider?: AdapterProvider } | null
  /** What the vendor last reported about the usage of this thread. */
  usage?: ThreadUsage
  /** Set on a side chat and on a child thread. */
  parentId: string | null
  /** The thread whose conversation this one goes on from, when `parentId` does not name it. */
  forkOf?: { id: string }
  /** The agent of the parent started this child thread. Its permission mode is never wider than that of the parent. */
  delegated?: true
}

export type ThreadStore = {
  version: typeof THREADS_VERSION
  openThreadId: string | null
  /** The threads that have a tab, in the order of the tabs. An earlier version saved none. */
  tabs?: string[]
  threads: Thread[]
}

/** What is saved next to the threads, which each have a file of their own. */
export type ThreadsIndex = {
  version: typeof THREADS_VERSION
  openThreadId: string | null
  tabs?: string[]
  /** The ids of all threads in their order. */
  threads: string[]
}

export type ThreadsChange = {
  index: ThreadsIndex
  /** The threads that are new or different since the last save. The other ones in the index stay as they are. */
  changed: Thread[]
  /** The HTML of the pages that the changed threads refer to and that were not saved before, by id. */
  pages?: Record<string, string>
}

export type ThreadsLoad = {
  /** Names the saved folder. A save uses it, because the project path can lead to another folder by then. */
  key: string
  store: ThreadStore
  /** The HTML of the pages that the threads refer to, by id. */
  pages?: Record<string, string>
  notices: string[]
  writable: boolean
}

export type ThreadTitleResult = { ok: true; title: string } | { ok: false; error: string }

export type ThreadsSaved = { ok: true } | { ok: false; error: string }

export type ThreadsApi = {
  load: (root: string) => Promise<ThreadsLoad>
  /** Resolves when the files are written, and rejects when one could not be. */
  save: (key: string, change: ThreadsChange) => Promise<void>
  /**
   * Saves before it returns, for a project or a window that is about to close. When that fails, the user is asked
   * whether to try again, so a failure means that they went on without it.
   */
  flush: (key: string, change: ThreadsChange) => ThreadsSaved
  /** Asks the title model from the settings. */
  title: (prompt: string) => Promise<ThreadTitleResult>
}

export const ON_LIMIT = ['ask', 'resume', 'snooze'] as const

export type OnLimit = (typeof ON_LIMIT)[number]

/** Titles come from the first prompt. A model writes them only when the user sets one up here. */
export type TitlePreferences = {
  instructions: string
  /** The base URL of an API that takes OpenAI-style chat completions, such as a local model server. */
  endpoint: string
  model: string
  /** The environment variable that holds the user's own key. Carbonide never saves the key itself. */
  keyVariable: string
}

export type ChatPreferences = ModelPreferences & {
  onLimit: OnLimit
  titles: TitlePreferences
}

export const DEFAULT_CHAT_PREFERENCES: ChatPreferences = {
  onLimit: 'ask',
  titles: { instructions: '', endpoint: '', model: '', keyVariable: '' }
}

export const EMPTY_DRAFT: ThreadDraft = { text: '', quote: null, files: [], threads: [] }

export const EMPTY_THREAD_STORE: ThreadStore = { version: THREADS_VERSION, openThreadId: null, threads: [] }

/** Nothing was sent yet. A command can leave a note in a thread before its first message. */
export function isDraft(thread: Thread): boolean {
  return thread.items.every((item) => item.kind === 'note')
}

/** Nobody used the thread yet. A main thread with a context is a fork, which has the conversation that it goes on from. */
export function isEmptyDraft(thread: Thread): boolean {
  const { text, quote, files, threads, chips = [], citations = [], comments = [] } = thread.draft
  const attached = files.length + threads.length + chips.length + citations.length + comments.length
  const isFork = thread.parentId === null && thread.context.length > 0
  return isDraft(thread) && !isFork && !text.trim() && quote === null && attached === 0
}

const TEXT_KINDS: readonly unknown[] = [
  'user',
  'agent',
  'reasoning',
  'plan',
  'note',
  'error',
  'side'
] satisfies ThreadText['kind'][]

const CALL_STATUSES: readonly unknown[] = ['running', 'completed', 'error', 'stopped'] satisfies ThreadTool['status'][]

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isTimeOrNull(value: unknown): value is number | null {
  return value === null || isTime(value)
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isLinks(value: unknown): value is ThreadLink[] {
  return (
    Array.isArray(value) &&
    value.every((link) => isRecord(link) && isChatId(link.id) && typeof link.title === 'string')
  )
}

function isThreadCheckpoint(value: unknown): value is ThreadCheckpoint {
  return isRecord(value) && isCheckpointId(value.id) && typeof value.runId === 'string'
}

function isReviewComment(value: unknown): value is ReviewComment {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    (value.line === null || typeof value.line === 'number') &&
    (value.side === 'old' || value.side === 'new') &&
    typeof value.code === 'string' &&
    typeof value.text === 'string'
  )
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function isChatFiles(value: unknown): value is ChatFile[] {
  return Array.isArray(value) && value.every(isChatFile)
}

function isChips(value: unknown): value is ContextChip[] {
  return (
    Array.isArray(value) &&
    value.every(
      (chip) =>
        isRecord(chip) &&
        typeof chip.id === 'string' &&
        CHIP_KINDS.some((kind) => kind === chip.kind) &&
        typeof chip.label === 'string' &&
        isOptionalString(chip.text) &&
        isOptionalString(chip.path) &&
        (chip.model === undefined ||
          (isRecord(chip.model) &&
            isAdapterProvider(chip.model.provider) &&
            typeof chip.model.id === 'string' &&
            typeof chip.model.label === 'string'))
    )
  )
}

/** Checks a visual or an app that has its HTML or the id of its page, but not both. */
function hasPage(value: unknown, isWhole: (value: unknown) => boolean): boolean {
  if (!isRecord(value) || value.pageId === undefined) {
    return isWhole(value)
  }
  const { html, pageId } = value
  return html === undefined && typeof pageId === 'string' && isFileId(pageId) && isWhole({ ...value, html: '-' })
}

function isThreadItem(value: unknown): value is ThreadItem {
  if (!isRecord(value)) {
    return false
  }
  if (value.kind === 'media') {
    return typeof value.text === 'string'
  }
  if (value.kind === 'visual') {
    return hasPage(value, isVisual)
  }
  if (value.kind === 'tool') {
    return (
      isTextOrNull(value.callId) &&
      typeof value.name === 'string' &&
      isTextOrNull(value.target) &&
      isTextOrNull(value.subagentId) &&
      CALL_STATUSES.includes(value.status) &&
      typeof value.output === 'string' &&
      (value.exitCode === null || typeof value.exitCode === 'number') &&
      isTextOrNull(value.diff) &&
      (value.app === undefined || hasPage(value.app, isMcpApp))
    )
  }
  if (value.kind === 'subagent') {
    return (
      typeof value.id === 'string' &&
      CALL_STATUSES.includes(value.status) &&
      typeof value.text === 'string' &&
      (value.items === undefined ||
        (Array.isArray(value.items) &&
          value.items.every((item) => isThreadItem(item) && item.kind !== 'subagent')))
    )
  }
  return (
    TEXT_KINDS.includes(value.kind) &&
    typeof value.text === 'string' &&
    isOptionalString(value.id) &&
    (value.files === undefined || isStrings(value.files)) &&
    (value.attached === undefined || isChatFiles(value.attached)) &&
    (value.chips === undefined || isChips(value.chips)) &&
    isOptionalString(value.messageId) &&
    (value.delivery === undefined || value.delivery === 'unknown' || value.delivery === 'resent') &&
    (value.threads === undefined || isLinks(value.threads)) &&
    (value.linked === undefined || isChatMessages(value.linked)) &&
    (value.asked === undefined || value.asked === true) &&
    (value.checkpoint === undefined || isThreadCheckpoint(value.checkpoint)) &&
    (value.draft === undefined || isThreadDraft(value.draft)) &&
    (value.earlier === undefined || isStrings(value.earlier)) &&
    isOptionalString(value.goal) &&
    (value.delegated === undefined || value.delegated === true)
  )
}

function isThreadDraft(value: unknown): value is ThreadDraft {
  return (
    isRecord(value) &&
    typeof value.text === 'string' &&
    isTextOrNull(value.quote) &&
    isStrings(value.files) &&
    (value.attached === undefined || isChatFiles(value.attached)) &&
    (value.chips === undefined || isChips(value.chips)) &&
    isLinks(value.threads) &&
    (value.citations === undefined || isStrings(value.citations)) &&
    (value.comments === undefined || (Array.isArray(value.comments) && value.comments.every(isReviewComment)))
  )
}

function isThreadLimit(value: unknown): value is Thread['limit'] {
  return (
    value === null ||
    (isRecord(value) &&
      isTimeOrNull(value.resetsAt) &&
      typeof value.resume === 'boolean' &&
      (value.provider === undefined || isAdapterProvider(value.provider)))
  )
}

function isThreadUsage(value: unknown): value is ThreadUsage {
  return (
    isRecord(value) &&
    isAdapterProvider(value.provider) &&
    isTime(value.at) &&
    (value.context === null ||
      (isRecord(value.context) && isTime(value.context.usedTokens) && isTime(value.context.maxTokens))) &&
    (value.limits === null || isUsageWindows(value.limits))
  )
}

function isThreadMode(value: unknown): value is NonNullable<Thread['mode']> {
  return isRecord(value) && isPermissionMode(value.value) && (value.folder === null || isFolderIdentity(value.folder))
}

function isThreadReview(value: unknown): value is NonNullable<Thread['review']> {
  return isRecord(value) && (value.result === 'accepted' || value.result === 'discarded') && isTime(value.at)
}

function isLeftOut(value: unknown): value is ThreadLeftOut[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => isRecord(entry) && typeof entry.send === 'boolean' && isLeftOutContext(entry))
  )
}

export function isThread(value: unknown): value is Thread {
  return (
    isRecord(value) &&
    isChatId(value.id) &&
    typeof value.title === 'string' &&
    typeof value.titleFixed === 'boolean' &&
    (value.provider === null || isAdapterProvider(value.provider)) &&
    isTextOrNull(value.model) &&
    (value.effort === undefined || typeof value.effort === 'string') &&
    (value.serviceTier === undefined || typeof value.serviceTier === 'string') &&
    (value.sent === undefined || (isRecord(value.sent) && Object.values(value.sent).every(isModelChoice))) &&
    (value.mode === undefined || isThreadMode(value.mode)) &&
    isTextOrNull(value.branch) &&
    isTextOrNull(value.runId) &&
    (value.review === undefined || isThreadReview(value.review)) &&
    Array.isArray(value.items) &&
    value.items.every(isThreadItem) &&
    isChatMessages(value.context) &&
    isChatMessages(value.undelivered) &&
    (value.leftOut === undefined || isLeftOut(value.leftOut)) &&
    (value.sentRest === undefined || isLeftOut(value.sentRest)) &&
    isThreadDraft(value.draft) &&
    isTime(value.createdAt) &&
    isTime(value.activeAt) &&
    typeof value.running === 'boolean' &&
    typeof value.unread === 'boolean' &&
    isTimeOrNull(value.pinned) &&
    isTimeOrNull(value.settledAt) &&
    typeof value.neverSettle === 'boolean' &&
    isTimeOrNull(value.snoozedUntil) &&
    isTimeOrNull(value.archivedAt) &&
    isThreadLimit(value.limit) &&
    (value.usage === undefined || isThreadUsage(value.usage)) &&
    isTextOrNull(value.parentId) &&
    (value.forkOf === undefined || (isRecord(value.forkOf) && isChatId(value.forkOf.id))) &&
    (value.delegated === undefined || value.delegated === true)
  )
}

/** The id is a part of the name of a file. */
function isFileId(id: string): boolean {
  return /^[\w-]+$/.test(id)
}

function isPages(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([id, html]) => isFileId(id) && typeof html === 'string' && html.length <= MAX_VISUAL_HTML
    )
  )
}

export function isThreadsIndex(value: unknown): value is ThreadsIndex {
  return (
    isRecord(value) &&
    value.version === THREADS_VERSION &&
    isTextOrNull(value.openThreadId) &&
    (value.tabs === undefined || isStrings(value.tabs)) &&
    isStrings(value.threads) &&
    value.threads.every(isFileId) &&
    new Set(value.threads).size === value.threads.length
  )
}

export function isThreadsChange(value: unknown): value is ThreadsChange {
  if (!isRecord(value) || !isThreadsIndex(value.index) || !Array.isArray(value.changed)) {
    return false
  }
  if (value.pages !== undefined && !isPages(value.pages)) {
    return false
  }
  const ids = new Set(value.index.threads)
  return value.changed.every((thread) => isThread(thread) && ids.has(thread.id))
}

/** Reads each setting on its own, so one that is missing or wrong does not reset the others. */
export function parseChatPreferences(value: unknown): ChatPreferences {
  const raw = isRecord(value) ? value : {}
  const titles = isRecord(raw.titles) ? raw.titles : {}
  const text = (entry: unknown): string => (typeof entry === 'string' ? entry : '')
  return {
    ...parseModelPreferences(raw),
    onLimit: ON_LIMIT.find((entry) => entry === raw.onLimit) ?? DEFAULT_CHAT_PREFERENCES.onLimit,
    titles: {
      instructions: text(titles.instructions),
      endpoint: text(titles.endpoint),
      model: text(titles.model),
      keyVariable: text(titles.keyVariable)
    }
  }
}
