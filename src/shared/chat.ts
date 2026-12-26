import {
  isAbsoluteAttachmentPath,
  isAdapterAttachment,
  isAdapterEvent,
  isAdapterProvider,
  isInlineAttachment,
  isPermissionDecision,
  isPermissionMode,
  isVendorProvider,
  type AdapterCapabilities,
  type AdapterDescriptor,
  type AdapterEvent,
  type AdapterProvider,
  type AdapterUsageWindow,
  type PermissionDecision,
  type PermissionMode
} from './adapters'
import { isFolderIdentity, type FolderIdentity } from './folder'

/** A file on this computer, named by its absolute path. */
export type ChatAttachment = { kind: 'image' | 'file'; path: string }

/**
 * One message as text, for an agent that does not know it. `context` came from neither the user nor the agent. `linked`
 * marks a message of another thread that the user referred to. Those threads share a part of the room. `rest` marks what
 * did not fit in an earlier prompt. The history has the whole of it already. `sourceId` names what added context comes
 * from: a side chat result has its own, and the first message of a referred thread has the id of that thread.
 */
export type ChatMessage = {
  from: 'user' | 'agent' | 'context'
  text: string
  linked?: true
  rest?: true
  sourceId?: string
}

/** How the first message of a referred thread starts. The host tells the threads apart by it. */
export const LINKED_THREAD_INTRO = 'The user refers to the thread "'
const LINKED_THREAD_ENDS = {
  whole: '". Its messages follow.',
  rest: '". The messages of it that were left out before follow.'
}

/** The first message of a referred thread. With `rest`, only what was left out before comes after it. */
export function linkedThreadIntro(title: string, part: 'whole' | 'rest' = 'whole'): string {
  return LINKED_THREAD_INTRO + title + LINKED_THREAD_ENDS[part]
}

/** The title in the first message of a referred thread. */
export function linkedThreadTitle(intro: string): string {
  const end = Object.values(LINKED_THREAD_ENDS).find((entry) => intro.endsWith(entry)) ?? ''
  return intro.slice(LINKED_THREAD_INTRO.length, intro.length - end.length)
}

/** Says who wrote a message of a referred thread. */
export const LINKED_SPEAKERS = {
  user: 'The user wrote in that thread:\n',
  agent: 'The agent wrote in that thread:\n'
}

/** These stand in the part of a message that is sent later than the other part. */
export const END_SENT = '\n(The end of this message was sent before.)'
export const START_SENT = '(The start of this message was sent before.)\n'

/** Added context that did not fit in the prompt, or only in part. */
export type LeftOutContext = {
  /** The `sourceId` of the thread or the side chat result. It stays the same when this is sent and shortened again. */
  id: string
  /** The title of the referred thread. Null for a side chat result. */
  thread: string | null
  /** The agent got nothing of it. */
  whole: boolean
  /** What the agent did not get, ready to be sent with another message. */
  messages: ChatMessage[]
}

export function leftOutName({ thread }: LeftOutContext): string {
  return thread === null ? 'a side chat result' : `the thread "${thread}"`
}

export function describeLeftOut(leftOut: LeftOutContext[]): string {
  const list = (label: string, whole: boolean): string => {
    const names = leftOut.filter((entry) => entry.whole === whole).map(leftOutName)
    return names.length > 0 ? ` ${label}: ${names.join(', ')}.` : ''
  }
  return `Not all of the added context fit in the message to the agent.${list('Shortened', false)}${list('Left out', true)}`
}

/**
 * In these modes the user still approves what goes beyond an edit in the run worktree. Auto lets the vendor approve
 * requests instead, and full access asks for nothing.
 */
const CHAT_MODES: PermissionMode[] = ['accept-edits', 'supervised']

/** Whether chat offers a vendor by itself. One that allows only Auto or Full access is skipped. */
export function allowsChat({ permissionModes }: AdapterCapabilities): boolean {
  return CHAT_MODES.some((mode) => permissionModes.includes(mode))
}

/** What the user picked for a thread. Without a model, the vendor's own configuration decides. */
export type ModelChoice = {
  provider: AdapterProvider
  model?: string
  effort?: string
  serviceTier?: string
}

/** A model that the user added because the vendor does not list it. */
export type CustomModel = { provider: AdapterProvider; id: string; label: string }

/** The chat preferences about models. Each one is absent until the user sets it. */
export type ModelPreferences = {
  /** For new threads. */
  lastChoice?: ModelChoice
  /** For new threads of one project, by its path. These come before `lastChoice`. */
  projectChoices?: Record<string, ModelChoice>
  customModels?: CustomModel[]
  /** Key combinations such as `Ctrl+Shift+ArrowUp`. */
  effortKeys?: { increase?: string; decrease?: string }
}

export type ChatSendRequest = Omit<Partial<ModelChoice>, 'model'> & {
  /** Made by the sender. Every event of the chat carries it, so a late event of another chat can be ignored. */
  chatId: string
  /** The project the user sees. The host refuses the turn when another one is open by then. */
  root: string
  /** The folder the user sees at `root`. The host refuses the turn when another one is there, or when this is null. */
  folder: FolderIdentity | null
  prompt: string
  /** The request that `prompt` goes on with. The agent gets it too when its earlier session cannot be resumed. */
  original?: string
  /**
   * With another provider than before, the chat goes on in a new session. Without one, the chat keeps its provider
   * and model, or takes the first vendor with a working login.
   */
  provider?: AdapterProvider
  /**
   * Null goes back to the vendor's default in the same session. A provider without a model means that default too, but
   * Claude and Codex then go on in a new session, which cannot keep the earlier model or effort.
   */
  model?: string | null
  attachments?: ChatAttachment[]
  /** The conversation before this prompt. The host passes it on only when it has no session to resume. */
  history?: ChatMessage[]
  /** Text that belongs to this prompt and that the agent has not seen yet. It is always passed on. */
  added?: ChatMessage[]
  /** The run that holds the edits of this chat, for a host that does not know the chat. */
  runId?: string
  /** For this turn. The host refuses a mode the agent does not enforce. Without it the turn is Supervised. */
  permissionMode?: PermissionMode
  /** The mode of the parent thread, for a message to a child thread. The host refuses a wider `permissionMode`. */
  maxMode?: PermissionMode
  /** The agent gets the tool that starts child threads. */
  delegates?: true
  /** The models that the user named in the prompt for child threads. The model of this chat stays the same. */
  delegateTo?: ModelChoice[]
}

export type ChatLimitsRequest = Pick<ModelChoice, 'provider' | 'model'>

export type ChatAnswerRequest = {
  chatId: string
  requestId: string
} & (
  | { decision: PermissionDecision; /** What the user wrote with a denial. */ feedback?: string }
  /** `files` are absolute paths. The agent gets them in the text of the answer. */
  | { answer: string; files?: string[] }
)

/** An answer to a question of the agent, as a later session may see it. A secret one is never passed on or saved. */
export function answerText({ secret }: { secret?: boolean }, answer: string): string {
  return secret ? '[This answer is secret and was left out.]' : answer || '[No answer]'
}

export type ChatResult = { ok: true } | { ok: false; error: string }

/** `leftOut` is there only when some of the added context did not fit. */
export type ChatSendResult = { ok: true; leftOut?: LeftOutContext[] } | { ok: false; error: string }

/** The agent of a chat, or the one its first turn would use. */
export type ChatAgent = {
  provider: AdapterProvider
  label: string
  /** Only the modes that this agent enforces itself. */
  permissionModes: PermissionMode[]
  /** Whether a turn that ended early can go on in the same conversation. */
  resume: boolean
}

export type ChatAgentResult = { ok: true; agent: ChatAgent } | { ok: false; error: string }

/** The host forgot the chat, because another folder was opened. It can be behind the same path. */
export type ChatReleasedEvent = { type: 'chat.released' }

/** A turn got its isolated copy. `branch` is the project's branch at that time, or null when it has none. */
export type ChatStartedEvent = {
  type: 'chat.started'
  runId: string
  provider: AdapterProvider
  branch: string | null
}

/** The agent of the chat started a child thread, whose events carry the `chatId` of the child. */
export type ChatDelegatedEvent = {
  type: 'chat.delegated'
  child: ModelChoice & {
    chatId: string
    /** Null when the agent gave none. */
    title: string | null
    prompt: string
    permissionMode: PermissionMode
  }
}

export type ChatEvent = {
  chatId: string
  event: AdapterEvent | ChatReleasedEvent | ChatStartedEvent | ChatDelegatedEvent
}

export type ChatApi = {
  /** Every vendor with its models and login. Asks the vendors again each time, which can take some seconds. */
  options: () => Promise<AdapterDescriptor[]>
  /** The usage limits that apply to a model. Starts no turn. Empty when the vendor reports none. */
  limits: (request: ChatLimitsRequest) => Promise<AdapterUsageWindow[]>
  /**
   * Resolves when the turn has started. Its output and its end arrive as events. When it is refused, the agent did not
   * get the message, and `session.ended` may already have said why.
   */
  send: (request: ChatSendRequest) => Promise<ChatSendResult>
  /** Asks the turn to stop. It has stopped when `session.ended` arrives, or when `send` is refused. */
  stop: (chatId: string) => Promise<ChatResult>
  answer: (request: ChatAnswerRequest) => Promise<ChatResult>
  agent: (chatId: string) => Promise<ChatAgentResult>
  /** Lets the user choose files for an answer. Resolves with their paths, or none when the user cancels. */
  pickFiles: () => Promise<string[]>
  onEvent: (listener: (event: ChatEvent) => void) => () => void
}

export const PROVIDER_LABELS: Record<AdapterProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  fake: 'The test agent'
}

/** Across all answers to the questions an agent asks together. */
export const MAX_ANSWER_FILES = 100

export const TOO_MANY_FILES = `One set of answers can include up to ${MAX_ANSWER_FILES} files.`

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isChatId(value: unknown): value is string {
  return isNonEmptyString(value)
}

export function isChatMessages(value: unknown): value is ChatMessage[] {
  return (
    Array.isArray(value) &&
    value.every(
      (message: ChatMessage | null) =>
        !!message &&
        (message.from === 'user' || message.from === 'agent' || message.from === 'context') &&
        typeof message.text === 'string' &&
        (message.linked === undefined || message.linked === true) &&
        (message.rest === undefined || message.rest === true) &&
        (message.sourceId === undefined || isChatId(message.sourceId))
    )
  )
}

export function isLeftOutContext(value: unknown): value is LeftOutContext {
  const entry = value as LeftOutContext | null | undefined
  return (
    !!entry &&
    isChatId(entry.id) &&
    (entry.thread === null || typeof entry.thread === 'string') &&
    typeof entry.whole === 'boolean' &&
    isChatMessages(entry.messages)
  )
}

function isChatAttachments(value: unknown): value is ChatAttachment[] {
  return Array.isArray(value) && value.every((entry) => isAdapterAttachment(entry) && !isInlineAttachment(entry))
}

function isOptionalText(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyString(value)
}

export function isModelChoice(value: unknown): value is ModelChoice {
  if (!value || typeof value !== 'object') {
    return false
  }
  const choice = value as ModelChoice
  return (
    isAdapterProvider(choice.provider) &&
    isOptionalText(choice.model) &&
    isOptionalText(choice.effort) &&
    isOptionalText(choice.serviceTier)
  )
}

export function isChatSendRequest(value: unknown): value is ChatSendRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as ChatSendRequest
  return (
    isChatId(request.chatId) &&
    isNonEmptyString(request.root) &&
    (request.folder === null || isFolderIdentity(request.folder)) &&
    isNonEmptyString(request.prompt) &&
    isOptionalText(request.original) &&
    (request.permissionMode === undefined || isPermissionMode(request.permissionMode)) &&
    (request.maxMode === undefined || isPermissionMode(request.maxMode)) &&
    (request.delegates === undefined || request.delegates === true) &&
    (request.delegateTo === undefined ||
      (Array.isArray(request.delegateTo) && request.delegateTo.every(isModelChoice))) &&
    // A model means nothing without its provider.
    (request.provider === undefined
      ? (request.model ?? undefined) === undefined && request.effort === undefined && request.serviceTier === undefined
      : isModelChoice({ ...request, model: request.model ?? undefined })) &&
    (request.attachments === undefined || isChatAttachments(request.attachments)) &&
    (request.history === undefined || isChatMessages(request.history)) &&
    (request.added === undefined || isChatMessages(request.added)) &&
    (request.runId === undefined || isNonEmptyString(request.runId))
  )
}

/** Keeps what is valid, so one damaged entry does not lose the rest. */
export function parseModelPreferences(raw: Partial<Record<keyof ModelPreferences, unknown>>): ModelPreferences {
  const isSaved = (choice: unknown): choice is ModelChoice => isModelChoice(choice) && isVendorProvider(choice.provider)
  const preferences: ModelPreferences = {}
  if (isSaved(raw.lastChoice)) {
    preferences.lastChoice = raw.lastChoice
  }
  if (raw.projectChoices && typeof raw.projectChoices === 'object') {
    preferences.projectChoices = Object.fromEntries(
      Object.entries(raw.projectChoices).filter((entry): entry is [string, ModelChoice] => isSaved(entry[1]))
    )
  }
  if (Array.isArray(raw.customModels)) {
    preferences.customModels = (raw.customModels as Array<Partial<CustomModel> | null>).filter(
      (model): model is CustomModel =>
        isVendorProvider(model?.provider) && isNonEmptyString(model.id) && isNonEmptyString(model.label)
    )
  }
  if (raw.effortKeys && typeof raw.effortKeys === 'object') {
    const { increase, decrease } = raw.effortKeys as { increase?: unknown; decrease?: unknown }
    preferences.effortKeys = {
      ...(isNonEmptyString(increase) ? { increase } : {}),
      ...(isNonEmptyString(decrease) ? { decrease } : {})
    }
  }
  return preferences
}

/** A line break in a path could pass for a line of the answer, so such a path is not taken. */
function isAnswerFile(value: unknown): value is string {
  return isAbsoluteAttachmentPath(value) && !/[\r\n]/.test(value)
}

export function isChatAnswerRequest(value: unknown): value is ChatAnswerRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as Record<string, unknown>
  if (!isChatId(request.chatId) || !isNonEmptyString(request.requestId)) {
    return false
  }
  if ('decision' in request) {
    return (
      isPermissionDecision(request.decision) &&
      (request.feedback === undefined || typeof request.feedback === 'string')
    )
  }
  const { files } = request
  return (
    typeof request.answer === 'string' && (files === undefined || (Array.isArray(files) && files.every(isAnswerFile)))
  )
}

function isChatStartedEvent(value: unknown): value is ChatStartedEvent {
  const event = value as ChatStartedEvent | null | undefined
  return (
    event?.type === 'chat.started' &&
    isNonEmptyString(event.runId) &&
    isAdapterProvider(event.provider) &&
    (event.branch === null || typeof event.branch === 'string')
  )
}

function isChatDelegatedEvent(value: unknown): value is ChatDelegatedEvent {
  const event = value as ChatDelegatedEvent | null | undefined
  if (event?.type !== 'chat.delegated' || !isModelChoice(event.child)) {
    return false
  }
  const { chatId, title, prompt, permissionMode } = event.child
  return (
    isChatId(chatId) &&
    (title === null || typeof title === 'string') &&
    isNonEmptyString(prompt) &&
    isPermissionMode(permissionMode)
  )
}

export function isChatEvent(value: unknown): value is ChatEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const { chatId, event } = value as { chatId?: unknown; event?: { type?: unknown } | null }
  return (
    isChatId(chatId) &&
    (event?.type === 'chat.released' ||
      isChatStartedEvent(event) ||
      isChatDelegatedEvent(event) ||
      isAdapterEvent(event))
  )
}
