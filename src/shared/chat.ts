import {
  isAbsoluteAttachmentPath,
  isAdapterCapabilities,
  isAdapterEvent,
  isAdapterMcpServers,
  isAdapterProvider,
  isPermissionDecision,
  isPermissionMode,
  isVendorProvider,
  type AdapterCapabilities,
  type AdapterDescriptor,
  type AdapterEvent,
  type AdapterMcpServers,
  type AdapterProvider,
  type AdapterUsageWindow,
  type PermissionDecision,
  type PermissionMode
} from './adapters'
import { isFolderIdentity, type FolderIdentity } from './folder'
import type { ChatAppRequest, ChatAppResult } from './mcp-apps'
import { isCheckpointId } from './workspace'

/** The longest message a user can type, in characters. */
export const MESSAGE_LIMIT = 120_000
/** Quoted files and conversations do not count as typed text, but they still need an end. */
export const CONTEXT_LIMIT = 600_000
/** A paste of this many bytes becomes a text attachment. */
export const LARGE_PASTE_BYTES = 32 * 1024
export const MAX_ATTACHMENTS = 100
const MIB = 1024 * 1024
export const MAX_IMAGE_BYTES = 10 * MIB
export const MAX_IMAGES_BYTES = 80 * MIB
export const MAX_FILE_BYTES = 50 * MIB

const ATTACHMENT_KINDS = ['image', 'video', 'file', 'folder'] as const

export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number]

export type ChatAttachment = { kind: AttachmentKind; path: string }

/** A file or folder on this computer that a message can take along. */
export type ChatFile = ChatAttachment & { name: string; size: number }

/** What the user sends in one message. */
export type ChatPrompt = {
  prompt: string
  attachments?: ChatAttachment[]
  /** What the context chips stand for. The agent reads it after the prompt. */
  context?: string
}

/**
 * One message as text, for an agent that does not know it. `context` came from neither the user nor the agent. `linked`
 * marks a message of another thread that the user referred to. Those threads share a part of the room. `rest` marks what
 * did not fit in an earlier prompt. The history has the whole of it already. The `id` is the one of the message in the
 * thread that it was written in. `sourceId` names what added context comes from: a side chat result has its own, and the
 * first message of a referred thread has the id of that thread.
 */
export type ChatMessage = {
  from: 'user' | 'agent' | 'context'
  text: string
  id?: string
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

export type ChatSendRequest = ChatPrompt & Omit<Partial<ModelChoice>, 'model'> & {
  /** Made by the sender. Every event of the chat carries it, so a late event of another chat can be ignored. */
  chatId: string
  /** The project the user sees. The host refuses the turn when another one is open by then. */
  root: string
  /** The folder the user sees at `root`. The host refuses the turn when another one is there, or when this is null. */
  folder: FolderIdentity | null
  /** The request that `prompt` goes on with. The agent gets it too when its earlier session cannot be resumed. */
  original?: string
  /**
   * With another provider than before, the chat goes on in a new session. Without one, the chat keeps its provider
   * and model, or takes the first vendor with a working login.
   */
  provider?: AdapterProvider
  goal?: string
  /**
   * Null goes back to the vendor's default in the same session. A provider without a model means that default too, but
   * Claude and Codex then go on in a new session, which cannot keep the earlier model or effort.
   */
  model?: string | null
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
  /** The agent gets the tool that shows a page in the thread. Only the main process sets this and the next five. */
  visuals?: true
  /** The folder of the theme files. The agent gets the tool that tells it how to write one there. */
  themesFolder?: string
  /** The MCP servers of the user, with their secrets. */
  mcpServers?: AdapterMcpServers
  /** The names of the servers whose `Authorization` header is a login. Carbonide renews it, so its value changes. */
  mcpLogins?: string[]
  /** The names of the skills that the agent must not get. */
  hiddenSkills?: string[]
  /** Why some servers are missing. The user is told when the turn starts. */
  setupProblems?: string[]
}

/** Takes the conversation back to before one message of the user. */
export type ChatRewindRequest = {
  chatId: string
  root: string
  /** The checkpoint before that message. Without one, only the conversation can go back. */
  checkpointId?: string
  /** The run that has the checkpoint. */
  runId?: string
  /** The run that the thread works in now. The message can be from an earlier one. */
  threadRunId?: string
  /** The messages that stay. */
  history: ChatMessage[]
  /** The checkpoints of the messages that stay. They tell the host whether a turn has to be dropped at all. */
  keptCheckpoints?: string[]
  /** Puts the files of the run back to the checkpoint too. */
  revertFiles: boolean
}

/** `note` says how the agent goes on when it cannot keep its session. */
export type ChatRewindResult = { ok: true; note: string | null } | { ok: false; error: string }

/** What the settings of Carbonide give a session. */
export type ChatSetup = Pick<
  ChatSendRequest,
  'visuals' | 'themesFolder' | 'mcpServers' | 'mcpLogins' | 'hiddenSkills' | 'setupProblems'
>

export type ChatSteerRequest = ChatPrompt & {
  chatId: string
  /** The turn that the message was written for, from `chat.turn`. The host refuses it when another one runs by then. */
  turnId: string
  /** A new UUID for each try. A later warning names the message by it. */
  messageId?: string
  /** The models that the user named in the prompt for child threads. They count once the agent took the message. */
  delegateTo?: ModelChoice[]
}

export type ChatControl =
  | { type: 'compact' }
  /** Null clears the goal. */
  | { type: 'goal'; objective: string | null; paused?: boolean }

export type ChatControlRequest = { chatId: string; control: ChatControl }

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

export type ChatResult =
  | { ok: true }
  | {
      ok: false
      error: string
      /** A message went out but no answer came, so the agent may have it. */
      unknown?: true
      /** The user has to do something else before the message can be sent, so it goes back to the composer. */
      keepMessage?: true
    }

/** `leftOut` is there only when some of the added context did not fit. */
export type ChatSendResult = { ok: true; leftOut?: LeftOutContext[] } | Extract<ChatResult, { ok: false }>

/** The agent of a chat, or the one its first turn would use. */
export type ChatAgent = {
  provider: AdapterProvider
  label: string
  /** Only the modes that this agent enforces itself. */
  permissionModes: PermissionMode[]
  /** Whether a turn that ended early can go on in the same conversation. */
  resume: boolean
  /** Whether it can work on a goal. Absent when that is not known. */
  goals?: boolean
}

export type ChatAgentResult = { ok: true; agent: ChatAgent } | { ok: false; error: string }

/** The host forgot the chat, because another folder was opened. It can be behind the same path. */
export type ChatReleasedEvent = { type: 'chat.released' }

/** Says which agent answers, before a turn starts. */
export type ChatAgentEvent = {
  type: 'chat.agent'
  provider: AdapterProvider
  label: string
  capabilities: AdapterCapabilities
}

/** Names the turn that runs now. An agent that works on a goal can go on to another one in the same session. */
export type ChatTurnEvent = { type: 'chat.turn'; turnId: string }

/** A turn got its isolated copy. `branch` is the project's branch at that time, or null when it has none. */
export type ChatStartedEvent = {
  type: 'chat.started'
  runId: string
  provider: AdapterProvider
  branch: string | null
  /** The files as they were before this message. Absent when they could not be saved. */
  checkpointId?: string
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
  event:
    | AdapterEvent
    | ChatReleasedEvent
    | ChatStartedEvent
    | ChatAgentEvent
    | ChatTurnEvent
    | ChatDelegatedEvent
}

export type ChatSkill = {
  name: string
  description: string
  /** Relative to the project, or absolute when the skill belongs to the user. */
  path: string
}

/** A skill that no message can use. The reason names its path and is safe to show. */
export type LeftOutSkill = { name: string; reason: string }

/** The files and folders of a project that are listed at most. More of them are read folder by folder. */
export const MAX_CATALOG_FILES = 10_000

/** What the composer can mention. Paths are relative to the project, and a folder ends with a slash. */
export type ChatCatalog = {
  files: string[]
  skills: ChatSkill[]
  leftOut?: LeftOutSkill[]
  /** The skills that the user hid, so no message can use them. */
  hidden?: ChatSkill[]
  /**
   * The folders in the list whose contents are missing or not complete, because the list ends at `MAX_CATALOG_FILES`.
   * An empty path is the project itself.
   */
  partial?: string[]
  /** The folders whose contents could not be read. An empty path is the project itself. */
  unreadable?: string[]
}

/** What is directly in one folder. The paths are like those of the catalog. */
export type FolderListing = {
  files: string[]
  /** The folder has more entries than were asked for. */
  more: boolean
  unreadable?: boolean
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
  /** Gives a message to the turn that runs. It is refused when the agent cannot take one now. */
  steer: (request: ChatSteerRequest) => Promise<ChatResult>
  /** Resolves when the work has started. Compacting ends with `session.ended`, like a turn. */
  control: (request: ChatControlRequest) => Promise<ChatResult>
  /** Asks the turn to stop. It has stopped when `session.ended` arrives, or when `send` is refused. */
  stop: (chatId: string) => Promise<ChatResult>
  answer: (request: ChatAnswerRequest) => Promise<ChatResult>
  /** Refused while a turn runs. When it is refused, neither the conversation nor a file went back. */
  rewind: (request: ChatRewindRequest) => Promise<ChatRewindResult>
  /** Does what the page of an MCP server asks for. It can wait for the user, who gets a permission request. */
  app: (request: ChatAppRequest) => Promise<ChatAppResult>
  catalog: (root: string) => Promise<ChatCatalog>
  /** The first `limit` entries of a folder of the project, for one that the catalog does not have completely. */
  folder: (root: string, folder: string, limit: number) => Promise<FolderListing>
  /** The agents on this computer and their models. This asks each vendor, so it can take a few seconds. */
  agents: () => Promise<AdapterDescriptor[]>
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

export type PreviewRequest = {
  /** Absolute, or relative to one of `bases`. */
  path: string
  /**
   * The folders the conversation works in. A file outside all of them is marked. The main process leaves out every
   * folder that it does not know as a project or a run.
   */
  bases: string[]
  /** Names this read, so `stopPreview` can end it. */
  id?: string
}

export type FilePreview = { path: string; name: string; outside: boolean } & (
  | { kind: 'image' | 'video' | 'pdf'; mimeType: string; data: Uint8Array<ArrayBuffer> }
  | { kind: 'markdown' | 'html' | 'csv' | 'text'; text: string; truncated: boolean }
  | { kind: 'zip'; entries: Array<{ name: string; size: number }>; truncated: boolean }
  | { kind: 'unsupported'; reason: string }
)

export type PreviewResult = { ok: true; preview: FilePreview } | { ok: false; error: string }
export type FilesResult = { files: ChatFile[]; errors: string[] }

export type FilesApi = {
  /** The path of a pasted or dropped file, or an empty string when it exists only in memory. */
  pathFor: (file: File) => string
  describe: (paths: string[]) => Promise<FilesResult>
  /** Saves contents that have no file yet, so the agent can open them by path. */
  save: (name: string, data: Uint8Array) => Promise<FilesResult>
  pick: (what: 'files' | 'folder') => Promise<FilesResult>
  /** Asks the user where to save a file from the page of an MCP server. `data` is Base64. */
  export: (name: string, data: string) => Promise<ChatResult>
  preview: (request: PreviewRequest) => Promise<PreviewResult>
  /** Ends the read with this id, because nobody needs it any more. Its `preview` still answers. */
  stopPreview: (id: string) => Promise<void>
  /**
   * Removes old saved files that nothing names any more. `stashed` is the text of every stash, which only the window can
   * read. Null when one could not be read, and then nothing is removed.
   */
  removeOld: (stashed: string[] | null) => Promise<void>
}

export function maxBytes(kind: AttachmentKind): number {
  return kind === 'image' ? MAX_IMAGE_BYTES : kind === 'folder' ? Infinity : MAX_FILE_BYTES
}

/** Line breaks, also the two that only Unicode knows, and every other control character. */
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/gu

/** The text with `replacement` for each character that `pathProblem` refuses. */
export function replaceControlCharacters(text: string, replacement: string): string {
  return text.replace(CONTROL_CHARACTERS, replacement)
}

/**
 * Why the agent cannot be given this path, or null. The agent reads each path as a part of a line, so what comes after a
 * line break could pass for words of the user.
 */
export function pathProblem(path: string): string | null {
  if (replaceControlCharacters(path, '') === path) {
    return null
  }
  const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
  const shown = replaceControlCharacters(name, '\uFFFD')
  return `${shown} has a line break or another control character in its path. Rename the file or folder to use it.`
}

/** Why one file cannot be attached, or null. */
export function fileProblem(file: Pick<ChatFile, 'kind' | 'name' | 'size'>): string | null {
  const limit = maxBytes(file.kind)
  return file.size > limit
    ? `${file.name} is too large. ${file.kind === 'image' ? 'Images' : 'Files'} can be up to ${limit / MIB} MiB.`
    : null
}

/** Why a message cannot carry these files, or null. */
export function attachmentsProblem(files: ChatFile[]): string | null {
  if (files.length > MAX_ATTACHMENTS) {
    return `A message can have up to ${MAX_ATTACHMENTS} attachments.`
  }
  const single = files.map((file) => pathProblem(file.path) ?? fileProblem(file)).find((problem) => problem !== null)
  if (single) {
    return single
  }
  const images = files.reduce((sum, file) => sum + (file.kind === 'image' ? file.size : 0), 0)
  return images > MAX_IMAGES_BYTES ? `The images of a message can be up to ${MAX_IMAGES_BYTES / MIB} MiB together.` : null
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i
const VIDEO_EXTENSIONS = /\.(mp4|m4v|webm|mov|ogv)$/i

export function mediaKind(path: string): 'image' | 'video' | null {
  return IMAGE_EXTENSIONS.test(path) ? 'image' : VIDEO_EXTENSIONS.test(path) ? 'video' : null
}

/** The image types that every vendor takes as an image. */
const SENT_AS_IMAGE = /\.(png|jpe?g|gif|webp)$/i

/**
 * The host sends this file as an image to an agent that takes attachments. Any other file is a line with its path in the
 * text, and the agent opens it itself.
 */
export function isSentAsImage({ kind, path }: ChatAttachment): boolean {
  return kind === 'image' && SENT_AS_IMAGE.test(path)
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isChatId(value: unknown): value is string {
  return isNonEmptyString(value)
}

function isChatAttachment(value: unknown): value is ChatAttachment {
  const attachment = value as ChatAttachment | null
  return (
    !!attachment &&
    typeof attachment === 'object' &&
    ATTACHMENT_KINDS.includes(attachment.kind) &&
    isAbsoluteAttachmentPath(attachment.path)
  )
}

export function isChatFile(value: unknown): value is ChatFile {
  const file = value as ChatFile | null
  return isChatAttachment(file) && typeof file.name === 'string' && typeof file.size === 'number'
}

function isChatPrompt({ prompt, attachments, context }: ChatPrompt): boolean {
  return (
    isNonEmptyString(prompt) &&
    prompt.length <= MESSAGE_LIMIT &&
    (attachments === undefined ||
      (Array.isArray(attachments) && attachments.length <= MAX_ATTACHMENTS && attachments.every(isChatAttachment))) &&
    (context === undefined || (typeof context === 'string' && context.length <= CONTEXT_LIMIT))
  )
}

export function isChatMessages(value: unknown): value is ChatMessage[] {
  return (
    Array.isArray(value) &&
    value.every(
      (message: ChatMessage | null) =>
        !!message &&
        (message.from === 'user' || message.from === 'agent' || message.from === 'context') &&
        typeof message.text === 'string' &&
        (message.id === undefined || typeof message.id === 'string') &&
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

function isOptionalTexts(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(isNonEmptyString))
}

function isOptionalChoices(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(isModelChoice))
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
    isChatPrompt(request) &&
    isOptionalText(request.goal) &&
    isOptionalText(request.original) &&
    (request.permissionMode === undefined || isPermissionMode(request.permissionMode)) &&
    (request.maxMode === undefined || isPermissionMode(request.maxMode)) &&
    (request.delegates === undefined || request.delegates === true) &&
    isOptionalChoices(request.delegateTo) &&
    isChatSetup(request) &&
    // A model means nothing without its provider.
    (request.provider === undefined
      ? (request.model ?? undefined) === undefined && request.effort === undefined && request.serviceTier === undefined
      : isModelChoice({ ...request, model: request.model ?? undefined })) &&
    (request.history === undefined || isChatMessages(request.history)) &&
    (request.added === undefined || isChatMessages(request.added)) &&
    (request.runId === undefined || isNonEmptyString(request.runId))
  )
}

export function isChatRewindRequest(value: unknown): value is ChatRewindRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as ChatRewindRequest
  return (
    isChatId(request.chatId) &&
    isNonEmptyString(request.root) &&
    (request.checkpointId === undefined || isCheckpointId(request.checkpointId)) &&
    (request.runId === undefined || isNonEmptyString(request.runId)) &&
    (request.threadRunId === undefined || isNonEmptyString(request.threadRunId)) &&
    isChatMessages(request.history) &&
    (request.keptCheckpoints === undefined ||
      (Array.isArray(request.keptCheckpoints) && request.keptCheckpoints.every(isCheckpointId))) &&
    typeof request.revertFiles === 'boolean'
  )
}

export function isChatSteerRequest(value: unknown): value is ChatSteerRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as ChatSteerRequest
  return (
    isChatId(request.chatId) &&
    isNonEmptyString(request.turnId) &&
    (request.messageId === undefined || (typeof request.messageId === 'string' && UUID.test(request.messageId))) &&
    isOptionalChoices(request.delegateTo) &&
    isChatPrompt(request)
  )
}

export function isChatSetup(value: unknown): value is ChatSetup {
  if (!value || typeof value !== 'object') {
    return false
  }
  const { visuals, themesFolder, mcpServers, mcpLogins, hiddenSkills, setupProblems } = value as ChatSetup
  return (
    (visuals === undefined || visuals === true) &&
    isOptionalText(themesFolder) &&
    (mcpServers === undefined || isAdapterMcpServers(mcpServers)) &&
    isOptionalTexts(mcpLogins) &&
    isOptionalTexts(hiddenSkills) &&
    isOptionalTexts(setupProblems)
  )
}

export function isChatControlRequest(value: unknown): value is ChatControlRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const { chatId, control } = value as Partial<ChatControlRequest>
  if (!isChatId(chatId) || !control) {
    return false
  }
  return (
    control.type === 'compact' ||
    (control.type === 'goal' &&
      (control.objective === null || isNonEmptyString(control.objective)) &&
      (control.paused === undefined || typeof control.paused === 'boolean'))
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

function isAnswerFile(value: unknown): value is string {
  return isAbsoluteAttachmentPath(value) && pathProblem(value) === null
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

export function isPreviewRequest(value: unknown): value is PreviewRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as PreviewRequest
  return (
    isNonEmptyString(request.path) &&
    Array.isArray(request.bases) &&
    request.bases.every(isAbsoluteAttachmentPath) &&
    (request.id === undefined || typeof request.id === 'string')
  )
}

function isChatAgentEvent(event: Partial<ChatAgentEvent>): boolean {
  return isAdapterProvider(event.provider) && typeof event.label === 'string' && isAdapterCapabilities(event.capabilities)
}

function isChatStartedEvent(value: unknown): value is ChatStartedEvent {
  const event = value as ChatStartedEvent | null | undefined
  return (
    event?.type === 'chat.started' &&
    isNonEmptyString(event.runId) &&
    isAdapterProvider(event.provider) &&
    (event.branch === null || typeof event.branch === 'string') &&
    (event.checkpointId === undefined || isCheckpointId(event.checkpointId))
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
  if (!isChatId(chatId)) {
    return false
  }
  if (event?.type === 'chat.turn') {
    return isNonEmptyString((event as Partial<ChatTurnEvent>).turnId)
  }
  return event?.type === 'chat.agent'
    ? isChatAgentEvent(event as Partial<ChatAgentEvent>)
    : event?.type === 'chat.released' ||
        isChatStartedEvent(event) ||
        isChatDelegatedEvent(event) ||
        isAdapterEvent(event)
}
