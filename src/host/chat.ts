import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PERMISSION_MODE_LABELS,
  VENDOR_PROVIDERS,
  isWiderMode,
  type AdapterCapabilities,
  type AdapterEvent,
  type AdapterMcpServers,
  type AdapterProvider,
  type PermissionMode
} from '../shared/adapters'
import {
  MAX_ANSWER_FILES,
  PROVIDER_LABELS,
  TOO_MANY_FILES,
  allowsChat,
  answerText,
  describeLeftOut,
  type ChatAgent,
  type ChatAgentEvent,
  type ChatAgentResult,
  type ChatAnswerRequest,
  type ChatControlRequest,
  type ChatEvent,
  type ChatMessage,
  type ChatPrompt,
  type ChatResult,
  type ChatRewindRequest,
  type ChatRewindResult,
  type ChatSendRequest,
  type ChatSendResult,
  type ChatSetup,
  type ChatSteerRequest,
  type LeftOutContext,
  type ModelChoice
} from '../shared/chat'
import { OWN_MCP_SERVER } from '../shared/mcp'
import type { ChatAppRequest, ChatAppResult } from '../shared/mcp-apps'
import { visualMessage } from '../shared/visual'
import type { SessionHost } from './adapters/session'
import type { AgentRunHost } from './agent-runs'
import { agentSetup, loadsProjectServers, projectSetup, type ProjectSetup } from './agent-setup'
import { gitHead } from './briefs/git'
import { hiddenSkillFiles } from './chat-catalog'
import { prepareMessage, type PreparedMessage } from './chat-message'
import { endOf, type Checkpoints } from './checkpoints'
import type { ToolReply } from './delegate-server'
import { createDelegation } from './delegation'
import {
  buildHandoff,
  estimateTokens,
  fitsWindow,
  historyBudget,
  renderHistory,
  selectMessages,
  tokensWithin,
  windowRoom,
  type HistoryMessage
} from './handoff'
import { createMcpApps } from './mcp-apps'
import { connectMcp, type ConnectMcp } from './mcp-client'
import { isNewRepository, isNextProject } from './compilers/next/project'
import { canonicalRoot } from './project-teardown'
import { isSameFolder, type FolderIdentity } from './run-files'
import { buildVisual, type VisualInput } from './visuals'

export type ChatHost = {
  /** Resolves when the turn has started, or with the reason why it did not. */
  send: (request: ChatSendRequest) => Promise<ChatSendResult>
  steer: (request: ChatSteerRequest) => Promise<ChatResult>
  control: (request: ChatControlRequest) => Promise<ChatResult>
  stop: (chatId: string) => ChatResult
  answer: (request: ChatAnswerRequest) => ChatResult
  /** Does what the page of an MCP server asks for. Resolves when it is done, which can wait for the user. */
  app: (request: ChatAppRequest) => Promise<ChatAppResult>
  /** The agent of the chat, or the one its first turn would use. */
  agent: (chatId: string) => Promise<ChatAgentResult>
  /** Goes back to before a message. The agent keeps its session when it can rewind it, and gets a new one otherwise. */
  rewind: (request: ChatRewindRequest) => Promise<ChatRewindResult>
  /** Handles an event of a chat's session. Returns false when no chat owns that session. */
  take: (event: AdapterEvent) => boolean
  /** Forgets the chats of every project but the open one and says so. Whatever their sessions still send is dropped. */
  releaseOthers: (openCanonicalRoot: string | null) => void
  /** Removes the saved histories. The host is about to exit. */
  close: () => void
}

export type ChatHostOptions = {
  sessions: SessionHost
  agentRuns: AgentRunHost
  checkpoints: Checkpoints
  project:() => { root: string; canonicalRoot: string } | null
  /** Runs work in turn with project and run requests, so none of them changes a run halfway. */
  inProjectQueue: <T>(work: () => T) => Promise<T>
  publish: (event: ChatEvent) => void
  publishRuns: () => void
  /** The home folder with the user's own skills and MCP servers. */
  home?: string
  /** How long a delegate tool waits for its task before the agent has to ask again. */
  delegateWaitMs?: number
  connectMcp?: ConnectMcp
  /** The settings as they are now, with renewed logins. Null when they cannot be read. */
  readSetup: (root: string) => Promise<ChatSetup | null>
}

type ReadyAgent = ChatAgent & { capabilities: AdapterCapabilities }

/** The vendor of a chat with the model that its last turn asked for. */
type Agent = ReadyAgent & ModelChoice

/**
 * What the skills, plugins, and MCP servers looked like for the last turn that the agent took: the ones that the agent
 * loads, and the ones in the project, which can differ from its copy.
 */
type Setup = {
  agent: string
  project: ProjectSetup
  /** The MCP servers and the hidden skills from the settings of Carbonide. */
  settings: string
  /** The agent was told to build a Next.js app. */
  askedForNext: boolean
}

type Question = Extract<AdapterEvent, { type: 'question' }>

type Session = {
  id: string
  runId: string
  /** False until the agent started or did something. Before that a vendor may have nothing to resume. */
  answered: boolean
  /**
   * The session got the earlier messages or the original request as text, so one that replaces it before it answered
   * needs them too.
   */
  handedOff: boolean
  /** What its context window holds, when the vendor reports it. */
  usedTokens: number | null
  setup: Setup
}

type Chat = {
  id: string
  root: string
  canonicalRoot: string
  /** The folder that the user saw at the first message. When it is null, no folder at the path is taken for it. */
  folder: FolderIdentity | null
  agent: Agent | null
  session: Session | null
  /** The visible messages, for a session that has to go on without the earlier one. */
  history: HistoryMessage[]
  /** A private folder outside the project, once a session needed the whole history. */
  historyDir: string | null
  /** The subagents that events have named. One can go on in a later turn. */
  subagents: Set<string>
  turn: Turn | null
  /** The turns that the agent got, in order. A rewind counts them. */
  turns: Turn[]
  rewinding: boolean
  /** Why the last checkpoint could not be saved, so the user is told only once. */
  checkpointProblem: string | null
  released: boolean
}

type Turn = {
  /** Stays the same when the agent goes on to another turn by itself, so its child threads still belong to it. */
  key: string
  chat: Chat
  /** What a steered message has to name. It changes when the agent goes on to another turn by itself. */
  id: string
  /** The turn that the vendor reported last, when it reports them. */
  vendorTurn: string | null
  /** How many turns the vendor reported. It can go on by itself, for example to reach a goal. */
  vendorTurns: number
  /** Null until the session is registered, which happens after the login check. */
  sessionId: string | null
  runId: string | null
  /** The files before the message. Null when they could not be saved. */
  checkpointId: string | null
  /** The vendor's own checkpoint, when it reports one. */
  vendorCheckpoint: string | null
  /** A command such as `/compact` runs, and not a message. */
  control: boolean
  /** Its message told the agent to build a Next.js app, so a rewind that drops the turn drops that too. */
  askedForNext: boolean
  cancelled: boolean
  /** The agent sent an event of this turn, so the turn began even if its start reports a failure. */
  answered: boolean
  /** The session reported its start, so it also reports its end. */
  began: boolean
  /** The files that the turn left behind were saved, so later edits are not part of it. */
  ended: boolean
  /** What the request of this turn added to the history of the chat. Empty until a session gets it. */
  request: HistoryMessage[]
  /** The message that the agent is writing. Null when its next text starts a new one. */
  reply: HistoryMessage | null
  /** The tool calls of subagents. The output and the end of a call do not name the subagent. */
  subagentCalls: Set<string>
  /** The questions that the agent asked, by request id. */
  questions: Map<string, Question>
  /** How many files the answers of each set of questions had so far. */
  files: Map<string, number>
  /** What the answers of the user added to the history, by request id. */
  answers: Map<string, HistoryMessage[]>
  permissionMode: PermissionMode
  /**
   * The models that the user named for child threads, in one list for each message. The newest message is first. The list
   * of a steered message is empty until the agent took it.
   */
  delegateTo: ModelChoice[][]
  /** The servers from the settings whose pages the thread can show. */
  appServers: AdapterMcpServers
}

type Started = {
  sessionId: string
  runId: string
  resuming: boolean
  setup: Setup
  provider: AdapterProvider
  /** The added context that did not fit. */
  leftOut: LeftOutContext[]
  /** What the chat goes back to when the session does not start. */
  previous: Pick<Chat, 'agent' | 'session'>
  starting: ReturnType<SessionHost['start']>
}

/** The agent asks before it acts, unless the user chose another mode. */
const DEFAULT_MODE: PermissionMode = 'supervised'

/** Events that arrive even when the agent has not answered. */
const SILENT_EVENTS: ReadonlySet<AdapterEvent['type']> = new Set([
  'session.started',
  'session.ended',
  'warning',
  'instructions',
  'usage-limits',
  'context-usage'
])

const REPLY_NOT_READ = 'The agent did not read your reply to the declined task. Send it as a new message.'

/** The newest messages up to this length are passed on. A longer history would not fit next to the work itself. */
const MAX_HISTORY_LENGTH = 200_000
/** The part of the window that added context leaves to the history of a handoff. */
const HANDOFF_SHARE = 1 / 4

const STOPPED = 'The turn was stopped before the agent started.'
const OTHER_PROJECT = 'Another project was opened before the turn started, so it was not sent.'
const STILL_STOPPING =
  'The earlier turn of this thread is still stopping in its copy of the project, so the message was not sent. Send it again in a moment.'
const NEW_SESSION =
  'The edits of the earlier turns were accepted or discarded, so the agent starts again without the earlier messages.'
const NEW_SESSION_WITH_HISTORY =
  'The edits of the earlier turns were accepted or discarded, so the agent starts a new session in a new copy of the project. It gets the earlier messages as text.'
const NO_TURN ='No turn is running.'
const OTHER_TURN = 'The agent went on to another turn before it got the message.'
const CONTROL_RUNNING = 'The agent takes no message while it runs a command such as /compact.'
const TURN_RUNNING = 'Wait for the current turn to finish, or stop it first.'
const GOING_BACK = 'The thread is still going back to an earlier message. Send this again in a moment.'

const HISTORY_NOTE =
  'These are the earlier messages of this conversation. You are in a new session, so the files can differ from what they say.'

/**
 * Says what the agent loads again. Cursor gets no plugins or MCP servers from the setup of the user or the project, only
 * from the settings of Carbonide.
 */
function reloadedNote(provider: AdapterProvider, settingsChanged: boolean): string {
  const changed =
    provider !== 'cursor' ? 'Skills, plugins, or MCP servers' : settingsChanged ? 'Skills or MCP servers' : 'Skills'
  return `${changed} changed, so the agent restarts with them. It keeps the conversation.`
}

function projectNote(changed: string[]): string {
  return `The project's ${changed.join(' and ')} changed. The agent works in its own copy of the project, so it can use them only after you accept or discard its edits, or in a new chat.`
}

function failed(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

/** Without this, the agent can choose something that Carbonide refuses to open after the user accepts it. */
const NEW_PROJECT_NOTE = [
  '<carbonide_note>',
  'This project is not a Next.js app yet. Carbonide only opens Next.js apps, so build this as a Next.js app.',
  'Put its package.json, with next in the dependencies, in the root of the project and not in a subfolder.',
  '</carbonide_note>'
].join('\n')

/** A command such as `/review`, and not a message that begins with a path such as `/home/me/spec.md`. */
const COMMAND = /^\/[^\s/]+(?:\s|$)/

/** The project has no code, and neither the project nor the edits in the copy make it a Next.js app. */
function lacksNextApp(root: string, copy: string): boolean {
  return isNewRepository(root) && (isNewRepository(copy) || !isNextProject(copy))
}

/** The message as the user sees it, for a session that goes on without the earlier one. */
function visibleMessage({ prompt, context, attachments = [] }: ChatPrompt): HistoryMessage {
  return {
    role: 'user',
    text: [prompt, context].filter(Boolean).join('\n\n'),
    // The handoff only says how many there were.
    attachments: attachments.map(({ path }) => ({ kind: 'file', path }))
  }
}

function agentEvent({ provider, label, capabilities }: Agent): ChatAgentEvent {
  return { type: 'chat.agent', provider, label, capabilities }
}

type Transcripts = { earlier: string; extra: string; /** What `extra` lacks. */ leftOut: LeftOutContext[] }

/** The earlier and the added messages as text. Each stays under the character limit, and both together in `room` tokens. */
function transcripts(history: HistoryMessage[], added: HistoryMessage[], room: number): Transcripts {
  const select = (
    earlier: HistoryMessage[],
    extra: HistoryMessage[],
    limit: number,
    unit: 'characters' | 'tokens'
  ): Transcripts => {
    const { lines, addedLines, leftOut } = selectMessages(earlier, {
      limit,
      unit,
      added: extra,
      leftOut: () => '(Earlier messages were left out.)'
    })
    return { earlier: lines.join('\n\n'), extra: addedLines.join('\n\n'), leftOut }
  }
  const { earlier } = select(history, [], MAX_HISTORY_LENGTH, 'characters')
  const { extra, leftOut } = select([], added, MAX_HISTORY_LENGTH, 'characters')
  if (estimateTokens(earlier + extra) <= room) {
    return { earlier, extra, leftOut }
  }
  const fitting = select(history, added, room, 'tokens')
  // Tokens hold more characters of some scripts than of others, so another choice of messages can be longer.
  return Math.max(fitting.earlier.length, fitting.extra.length) <= MAX_HISTORY_LENGTH
    ? fitting
    : select(history, added, Math.min(room, tokensWithin(MAX_HISTORY_LENGTH)), 'tokens')
}

/**
 * The prompt with what its agent has not seen. `room` is how many tokens that may take. `leftOut` is what did not fit of
 * the added context.
 */
function fullPrompt(
  { prompt, added = [] }: ChatSendRequest,
  history: ChatMessage[] = [],
  room = Infinity
): { text: string; leftOut: LeftOutContext[] } {
  const { earlier, extra, leftOut } = transcripts(toHistory(history), toHistory(added), room)
  const text = [
    ...(history.length === 0
      ? []
      : [`<earlier_messages>\n${HISTORY_NOTE}\n\n${earlier}\n</earlier_messages>`]),
    ...(added.length > 0 ? [`<added_context>\n${extra}\n</added_context>`] : []),
    prompt
  ].join('\n\n')
  return { text, leftOut }
}

function toHistory(messages: ChatMessage[]): HistoryMessage[] {
  return messages.map(({ from, text, linked, rest, sourceId }) => ({
    role: from,
    text,
    ...(linked ? { linked } : {}),
    ...(rest ? { rest } : {}),
    ...(sourceId ? { sourceId } : {})
  }))
}

/**
 * Changes with every change to what the user set up for the sessions, also to a secret value. The token of a login does
 * not count, because Carbonide renews it by itself.
 */
function settingsKey({ mcpServers = {}, mcpLogins = [], hiddenSkills = [] }: ChatSendRequest): string {
  const servers = Object.entries(mcpServers)
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([name, server]) =>
      server.type !== 'stdio' && mcpLogins.includes(name)
        ? [name, { ...server, headers: { ...server.headers, Authorization: null } }]
        : [name, server]
    )
  return createHash('sha256').update(JSON.stringify([servers, [...hiddenSkills].sort()])).digest('hex')
}

/** The servers of the user that the vendor takes, and why it does not get the others. */
function offeredServers(
  { mcpServers = {} }: ChatSendRequest,
  { provider, label }: Agent,
  takesServers: boolean
): { servers: AdapterMcpServers; problems: string[] } {
  const entries = Object.entries(mcpServers)
  if (!takesServers) {
    const problem = `${label} takes no MCP servers here, so it works without the ones from Settings.`
    return { servers: {}, problems: entries.length > 0 ? [problem] : [] }
  }
  const refused = entries.filter(([, { type }]) => provider === 'codex' && type === 'sse').map(([name]) => name)
  return {
    servers: Object.fromEntries(entries.filter(([name]) => !refused.includes(name))),
    problems: refused.map((name) => `Codex does not support SSE, so it works without the MCP server "${name}".`)
  }
}

/** The window gets the input and the result of an MCP call only together with a page that shows them. */
function withoutMcpData(event: AdapterEvent): AdapterEvent {
  if (event.type === 'tool') {
    const { mcp: _mcp, ...rest } = event
    return rest
  }
  if (event.type === 'tool.ended') {
    const { result: _result, ...rest } = event
    return rest
  }
  return event
}

/** Null for a detached HEAD, and without git. */
async function projectBranch(root: string): Promise<string | null> {
  return /^refs\/heads\/(\S+)/.exec((await gitHead(root)) ?? '')?.[1] ?? null
}

/** What an answer adds to the visible messages. A later session has to know what the user decided. */
function answerMessages(request: ChatAnswerRequest, question: Question | undefined): HistoryMessage[] {
  if ('decision' in request) {
    const feedback = request.feedback?.trim()
    return feedback ? [{ role: 'user', text: feedback }] : []
  }
  if (!question) {
    return []
  }
  const { answer, files = [] } = request
  const attachments = files.map((path) => ({ kind: 'file' as const, path }))
  const text = files.length > 0 && !question.secret ? answer : answerText(question, answer)
  return [
    { role: 'agent', text: question.prompt },
    { role: 'user', text, attachments }
  ]
}

function choiceOf({ provider, model, effort, serviceTier }: ModelChoice): ModelChoice {
  return {
    provider,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(serviceTier ? { serviceTier } : {})
  }
}

function modelKey({ provider, model = '' }: ModelChoice): string {
  return `${provider}:${model}`
}

export function createChatHost(options: ChatHostOptions): ChatHost {
  const { sessions, agentRuns, checkpoints, project, inProjectQueue, publish, publishRuns, home, readSetup } = options
  const chats = new Map<string, Chat>()
  /** The running turns by session id. */
  const turns = new Map<string, Turn>()
  /** The last turn that got each run. Only that one may make the run ready for review. */
  const owners = new Map<string, Turn>()
  /** The turns that ended, by run, while an agent is still open there and can write in the run. */
  const openRuns = new Map<string, Turn>()
  /** The context window of each model that has reported it. */
  const windows = new Map<string, number>()
  /** What the settings gave the last message. A child thread gets the same when they cannot be read again. */
  let lastSetup: ChatSetup = {}

  sessions.onWorkChanged(() => {
    for (const [runId, turn] of [...openRuns]) {
      const folder = agentRuns.folder(runId)
      if (!folder || !sessions.worksIn(folder)) {
        openRuns.delete(runId)
        // Reads the run again, because the agent can have written to it since the turn ended.
        void reviewRun(runId, turn)
      }
    }
  })

  function publishTurn({ chat, id }: Turn): void {
    if (!chat.released) {
      publish({ chatId: chat.id, event: { type: 'chat.turn', turnId: id } })
    }
  }

  const delegation = createDelegation({
    waitMs: options.delegateWaitMs,
    turnOf: (chatId) => {
      const chat = chats.get(chatId)
      const { turn, agent } = chat ?? {}
      return chat && agent && turn?.sessionId && !turn.cancelled
        ? {
            ...turn,
            id: turn.key,
            sessionId: turn.sessionId,
            root: chat.root,
            folder: chat.folder,
            agent: choiceOf(agent),
            delegateTo: turn.delegateTo.flat()
          }
        : null
    },
    describe: (provider) => sessions.describe(provider),
    publish,
    start: async (request) => {
      // The logins of the parent can end while it works.
      const starting = send(request, async () => (await readSetup(request.root)) ?? lastSetup)
      // A turn that does not start is gone from its chat when `send` resolves.
      const turn = chats.get(request.chatId)?.turn
      return { result: await starting, stopped: turn?.cancelled === true }
    },
    stop: (chatId) => stopTurn(chatId),
    lastReply: (chatId) => chats.get(chatId)?.history.filter(({ role }) => role === 'agent').at(-1)?.text ?? null,
    show: showVisual
  })

  const apps = createMcpApps({
    connect: options.connectMcp ?? connectMcp,
    turnOf: (chatId) => {
      const turn = chats.get(chatId)?.turn
      const cwd = turn?.runId ? agentRuns.folder(turn.runId) : null
      return turn?.sessionId && !turn.cancelled && cwd
        ? { key: turn.key, sessionId: turn.sessionId, cwd, servers: turn.appServers }
        : null
    },
    publish: (event) => {
      // A page can arrive after its turn, and then the project may be closed.
      if (chats.has(event.chatId)) {
        publish(event)
      }
    }
  })

  /** The agent waits for the reply, so it hears at once which images are missing. */
  function showVisual(chatId: string, input: VisualInput): ToolReply {
    const turn = chats.get(chatId)?.turn
    const folder = turn?.runId ? agentRuns.folder(turn.runId) : null
    if (!turn?.sessionId || turn.cancelled || !folder) {
      return { text: 'The turn that shows the visual is over.', isError: true }
    }
    const built = buildVisual(input, folder)
    if (!built.ok) {
      return { text: built.error, isError: true }
    }
    host.take({ type: 'visual', sessionId: turn.sessionId, ...built.visual })
    return { text: ['The user sees the visual now.', ...built.problems].join('\n') }
  }

  function stopTurn(chatId: string): boolean {
    const turn = chats.get(chatId)?.turn
    if (!turn) {
      return false
    }
    const again = turn.cancelled
    turn.cancelled = true
    if (turn.sessionId && !again) {
      sessions.cancel(turn.sessionId)
    }
    return true
  }

  /** The agent refused these messages. */
  function takeBack(chat: Chat, refused: HistoryMessage[]): void {
    chat.history = chat.history.filter((message) => !refused.includes(message))
  }

  /** The agent took a message of the user, so `reply`, which it was writing then, is over. A newer one goes on. */
  function endReply(turn: Turn, reply: HistoryMessage | null): void {
    if (turn.reply === reply) {
      turn.reply = null
    }
  }

  /** The agent did not get this reply, and the user is told to send it again. */
  function forgetReply(chat: Chat, reply: string): void {
    const lost = chat.history.filter(({ role, text }) => role === 'user' && text === reply).at(-1)
    chat.history = chat.history.filter((message) => message !== lost)
  }

  /** Undefined when it is not known, so the handoff assumes a small one. */
  function windowOf(agent: Agent): number | undefined {
    return windows.get(modelKey(agent)) ?? sessions.contextWindow(agent.provider, agent.model ?? null)
  }

  /** Another folder was put at the path, so the chat and its permission mode do not belong to it. */
  function isReplaced({ canonicalRoot: path, folder }: Chat): boolean {
    return existsSync(path) && !isSameFolder(path, folder)
  }

  /** Null when the request would replace a chat for a project that is not open. The chat stays, so it can be stopped. */
  function chatFor(request: ChatSendRequest): Chat | null {
    const known = chats.get(request.chatId)
    if (known?.root === request.root) {
      return known
    }
    const open = project()
    if (known && open?.root !== request.root) {
      return null
    }
    if (known?.turn) {
      // The same folder was opened by another path, so the turn still runs.
      return known
    }
    const chat: Chat = {
      id: request.chatId,
      root: request.root,
      canonicalRoot: open?.root === request.root ? open.canonicalRoot : canonicalRoot(request.root),
      // While a project opens, the path can already lead to another folder than the one the user chose the mode for.
      folder: request.folder,
      agent: null,
      session: null,
      history: [],
      historyDir: null,
      subagents: new Set(),
      turn: null,
      turns: [],
      rewinding: false,
      checkpointProblem: null,
      released: false
    }
    if (known) {
      forgetHistory(known)
    }
    chats.set(chat.id, chat)
    return chat
  }

  function forgetHistory(chat: Chat): void {
    if (chat.historyDir) {
      try {
        rmSync(chat.historyDir, { recursive: true, force: true })
      } catch {
        // Another process can hold the file open on Windows. A leftover file must not stop a project change or the exit.
      }
      chat.historyDir = null
    }
  }

  /** Puts the earlier messages before the prompt. What does not fit stays readable in a file. */
  function withHistory(chat: Chat, prompt: string, agent: Agent): string {
    // The project stays unchanged, and only this user can read the folder.
    chat.historyDir ??= mkdtempSync(join(tmpdir(), 'carbonide-history-'))
    const path = join(chat.historyDir, 'history.txt')
    const { text, shortened } = buildHandoff(chat.history, historyBudget(prompt, windowOf(agent)), path)
    if (shortened) {
      writeFileSync(path, renderHistory(chat.history), { mode: 0o600 })
    }
    return `${text}\n\n${prompt}`
  }

  /** Asks each vendor for its own login state. Carbonide never reads or passes on a credential. */
  async function chooseAgent(
    requested: AdapterProvider | undefined,
    turn: Turn | null
  ): Promise<{ ok: true; agent: ReadyAgent } | { ok: false; error: string }> {
    const problems: string[] = []
    for (const provider of requested ? [requested] : VENDOR_PROVIDERS) {
      const { available, login, capabilities } = await sessions.describe(provider)
      if (turn?.cancelled) {
        return failed(STOPPED)
      }
      const label = PROVIDER_LABELS[provider]
      if (login && login.state !== 'ready') {
        problems.push(`${label}: ${login.hint ?? 'The login could not be checked.'}`)
        continue
      }
      const { permissionModes, resume } = capabilities
      // The user can ask for a vendor that allows only Auto or Full access, but it is never picked for them.
      if (available && (requested ? permissionModes.length > 0 : allowsChat(capabilities))) {
        return { ok: true, agent: { provider, label, permissionModes, resume, capabilities } }
      }
      problems.push(available ? `${label} allows no permission mode that chat can use.` : `${label} is not available.`)
    }
    return failed(`No agent is ready. ${problems.join(' ')}`)
  }

  /**
   * The run of the earlier turns, or a new one when that run was accepted, discarded, or belongs elsewhere. A run that was
   * cleared because it changed nothing is `renewed` in the same folder, so the session of the chat can go on there.
   */
  function openRun(
    chat: Chat,
    openedRoot: string,
    savedRunId: string | undefined
  ):
    | { ok: true; id: string; cwd: string; reused: boolean; renewed: boolean }
    | Extract<ChatResult, { ok: false }> {
    // Two chats must never edit the same copy.
    const taken = [...chats.values()].some((other) => other !== chat && other.session?.runId === savedRunId)
    const previous = chat.session?.runId ?? (taken ? undefined : savedRunId)
    const relation = previous ? agentRuns.relation(previous, chat.root) : null
    if (previous && (relation === 'own' || relation === 'moved')) {
      // A project change does not wait for a slow agent, so the turn of a chat that is gone can still write here.
      const folder = agentRuns.folder(previous)
      if (folder && sessions.worksIn(folder)) {
        return failed(STILL_STOPPING)
      }
      const reopened = agentRuns.resume(previous)
      if (reopened.ok) {
        return { ok: true, id: previous, cwd: reopened.run.cwd, reused: true, renewed: false }
      }
      if (!reopened.finished) {
        // The run still has the earlier edits, so the chat keeps it and the user can try again.
        return { ...failed(reopened.error), ...(reopened.keepMessage ? { keepMessage: true } : {}) }
      }
    }
    const again = previous ? agentRuns.renew(previous, chat.root, openedRoot) : null
    const started = again ?? agentRuns.start(chat.root, openedRoot)
    const renewed = again !== null
    return started.ok ? { ok: true, id: started.run.id, cwd: started.run.cwd, reused: renewed, renewed } : started
  }

  /** Saves the files before the agent gets the message. Without it the turn still runs, but cannot be reverted. */
  function saveCheckpoint(root: string, runId: string): { id: string | null; problem: string | null } {
    const run = agentRuns.workspace(runId, root)
    if (!run) {
      return { id: null, problem: null }
    }
    const id = randomUUID()
    const saved = checkpoints.save(run, id)
    return saved.ok ? { id, problem: null } : { id: null, problem: saved.error }
  }

  /** Runs in the project queue. The session is registered before this returns, so leaving the project stops it. */
  function startTurn(
    request: ChatSendRequest,
    { prompt, attachments }: PreparedMessage,
    agent: Agent,
    branch: string | null,
    permissionMode: PermissionMode,
    turn: Turn,
    mcpServers: AdapterMcpServers | undefined,
    problems: string[]
  ): ({ ok: true } & Started) | Extract<ChatResult, { ok: false }> {
    const { chat } = turn
    if (turn.cancelled) {
      return failed(STOPPED)
    }
    const open = project()
    if (chat.released || open?.root !== chat.root) {
      return failed(OTHER_PROJECT)
    }
    if (!existsSync(chat.root)) {
      return failed(`The project folder ${chat.root} is missing. Put it back, then try again.`)
    }
    if (canonicalRoot(chat.root) !== open.canonicalRoot || isReplaced(chat)) {
      return failed('The project path now leads to another folder, so the turn was not sent. Open the project again.')
    }
    const run = openRun(chat, open.canonicalRoot, request.runId)
    if (!run.ok) {
      return run
    }
    owners.set(run.id, turn)
    const { history: earlier = [], original } = request
    if (chat.history.length === 0) {
      // The conversation can be older than this host or this chat, for example after a restart or in a fork.
      chat.history = toHistory(earlier)
    }
    const { agent: before, session: previous } = chat
    const switched = before !== null && before.provider !== agent.provider
    // The vendor takes the whole conversation along to another of its models, so that has to fit.
    const tooSmall =
      before !== null &&
      previous?.answered === true &&
      modelKey(before) !== modelKey(agent) &&
      !fitsWindow(
        previous.usedTokens ?? estimateTokens(renderHistory(chat.history)),
        fullPrompt({ ...request, prompt }).text,
        windowOf(agent)
      )
    // A resumed session can keep the model it was saved with when none is sent. Cursor gets one with every turn. Null
    // asks for the default in the same session, and the adapter then names it.
    const dropsModel =
      request.model !== null &&
      previous?.answered === true &&
      !switched &&
      before?.model !== undefined &&
      agent.model === undefined &&
      agent.provider !== 'cursor'
    const resuming = run.reused && previous?.answered === true && !switched && !tooSmall && !dropsModel
    const handingOff =
      chat.history.length > 0 &&
      (switched || ((tooSmall || dropsModel) && run.reused) || (previous?.handedOff === true && !previous.answered))
    const sessionId = resuming ? previous.id : randomUUID()
    const { provider, model, effort, serviceTier } = agent
    const options = { model, effort, serviceTier, attachments, goal: request.goal }
    const passesHistory = !resuming && !handingOff && earlier.length > 0
    // A session that cannot be resumed knows nothing about the request that the prompt goes on with.
    const asked = original && !resuming ? `${original}\n\n${prompt}` : prompt
    // A new session has the whole window for it. A handoff adds its history after this, so it keeps a quarter.
    const room = Math.floor(windowRoom(asked, windowOf(agent)) * (handingOff ? 1 - HANDOFF_SHARE : 1))
    const full = fullPrompt(
      { ...request, prompt: asked },
      passesHistory ? earlier : [],
      resuming ? undefined : room
    )
    const { leftOut } = full
    let { text } = full
    if (handingOff) {
      try {
        text = withHistory(chat, text, agent)
      } catch {
        void reviewRun(run.id, turn)
        return failed('The earlier messages could not be saved for the agent, so the prompt was not sent.')
      }
    }
    const knowsNext = resuming && previous.setup.askedForNext
    // Text after a command would become a part of that command, so the next message gets the note instead.
    const asksForNext = !knowsNext && !COMMAND.test(prompt) && lacksNextApp(chat.root, run.cwd)
    if (asksForNext) {
      text = `${text}\n\n${NEW_PROJECT_NOTE}`
    }
    // After a restart of the host the history can lack the request too, and a later handoff needs it.
    const recorded = chat.history.some(({ role, text }) => role === 'user' && text === original)
    const visible = visibleMessage(
      original && !resuming && !recorded ? { ...request, prompt: `${original}\n\n${request.prompt}` } : request
    )
    const checkpoint = saveCheckpoint(chat.root, run.id)
    turn.sessionId = sessionId
    turn.runId = run.id
    turn.checkpointId = checkpoint.id
    turn.askedForNext = asksForNext
    turns.set(sessionId, turn)
    chat.turns.push(turn)
    const offered = projectSetup(chat.root)
    const setup: Setup = {
      agent: agentSetup(provider, run.cwd, home, chat.root),
      // A new session in the same copy still lacks what changed in the project, so the next turn has to say so.
      project: handingOff && run.reused && !run.renewed && previous ? previous.setup.project : offered,
      settings: settingsKey(request),
      askedForNext: knowsNext || asksForNext
    }
    const settingsChanged = resuming && previous.setup.settings !== setup.settings
    const reloaded = resuming && (settingsChanged || previous.setup.agent !== setup.agent)
    const hiddenSkills = request.hiddenSkills && hiddenSkillFiles(request.hiddenSkills, run.cwd, home)
    // Also when it is the same one, because a window that was loaded again does not know it.
    publish({ chatId: chat.id, event: agentEvent(agent) })
    chat.agent = agent
    chat.session = {
      id: sessionId,
      runId: run.id,
      answered: resuming,
      handedOff: handingOff || passesHistory || asked !== prompt,
      usedTokens: resuming ? previous.usedTokens : null,
      // A resumed agent knows the new setup only once it took the turn. Until then, a retry has to tell it again.
      setup: resuming ? { ...previous.setup, ...(run.renewed ? { project: offered } : {}) } : setup
    }
    // The history got the whole of a message when its first part was sent.
    turn.request = [visible, ...toHistory((request.added ?? []).filter(({ rest }) => !rest))]
    chat.history.push(...turn.request)
    publish({
      chatId: chat.id,
      event: {
        type: 'chat.started',
        runId: run.id,
        provider,
        branch,
        ...(checkpoint.id ? { checkpointId: checkpoint.id } : {})
      }
    })
    // After the event that names its thread, so the window never shows it as a run without one.
    publishRuns()
    const note = (text: string): void =>
      publish({ chatId: chat.id, event: { type: 'warning', sessionId, message: text } })
    if (checkpoint.problem && checkpoint.problem !== chat.checkpointProblem) {
      note(`The files could not be saved before this message, so they cannot be reverted to it. ${checkpoint.problem}`)
    }
    chat.checkpointProblem = checkpoint.problem
    if (handingOff) {
      const label = PROVIDER_LABELS[provider]
      note(
        switched
          ? `${label} goes on from here in a new session. It gets the first request and the last messages, without tool output and attached files.`
          : tooSmall
            ? `${label} goes on in a new session, because the conversation may not fit the chosen model. It gets the first request and the last messages.`
            : dropsModel
              ? `${label} goes on in a new session, because the last one could keep the model that was chosen for it. It gets the first request and the last messages.`
              : `${label} starts again in a new session, because the last one ended before the agent answered. It gets the first request and the last messages.`
      )
    } else if (previous?.answered && !run.reused) {
      note(passesHistory ? NEW_SESSION_WITH_HISTORY : NEW_SESSION)
    } else if (resuming) {
      // Both can change before the same turn, and each has its own effect.
      if (reloaded) {
        note(reloadedNote(provider, settingsChanged))
      }
      // A copy that was made again has them as they are in the project now.
      const { skills, servers } = run.renewed ? offered : previous.setup.project
      const changed = [
        ...(skills !== offered.skills ? ['skills'] : []),
        ...(servers !== offered.servers && loadsProjectServers(provider, run.cwd, home, chat.root)
          ? ['MCP servers']
          : [])
      ]
      if (changed.length > 0) {
        note(projectNote(changed))
      }
    }
    if (leftOut.length > 0) {
      note(describeLeftOut(leftOut))
    }
    problems.forEach(note)
    if (turn.delegateTo.flat().length > 0 && !(request.delegates && mcpServers?.[OWN_MCP_SERVER])) {
      note(`${PROVIDER_LABELS[provider]} cannot start child threads here, so it cannot delegate to the model you named.`)
    }
    // Every turn starts the vendor's own process, so a resumed turn already loads what changed. The agent can also support
    // the delegate tool only since the session started, for example after an update.
    const starting = resuming
      ? sessions.resume({
          sessionId,
          prompt: text,
          permissionMode,
          ...options,
          mcpServers,
          hiddenSkills,
          replaceModel: true,
          reloaded
        })
      : sessions.start(
          { provider, permissionMode, ...options, mcpServers, hiddenSkills, cwd: run.cwd, prompt: text },
          sessionId
        )
    return {
      ok: true,
      sessionId,
      runId: run.id,
      resuming,
      setup,
      provider,
      leftOut,
      previous: { agent: before, session: previous },
      starting
    }
  }

  /** Saves what the turn left behind. */
  function endTurn(runId: string, { checkpointId }: Turn): void {
    const run = agentRuns.workspace(runId)
    if (run && !run.locked && checkpointId) {
      // Without this, the diff of the turn compares with the start of the next one, or with the files as they are now.
      checkpoints.save(run, endOf(checkpointId))
    }
  }

  /** A run of another project says nothing about itself here, because its messages name folders and files. */
  function belongsTo(root: string, runId: string): boolean {
    const relation = agentRuns.relation(runId, root)
    return relation === 'own' || relation === 'moved'
  }

  /** Puts the files of a run back to a checkpoint. Runs in the project queue. */
  function revertFiles({ chatId, root, runId, checkpointId }: ChatRewindRequest): ChatResult {
    if (!runId || !checkpointId) {
      return failed('The files were not saved before this message, so they cannot be reverted.')
    }
    const isKnown = belongsTo(root, runId)
    const run = isKnown ? agentRuns.workspace(runId, root) : null
    if (agentRuns.isCleared(runId)) {
      // The next copy starts with the files of these turns, so there is nothing to put back.
      return agentRuns.isCleared(runId, checkpointId)
        ? { ok: true }
        : failed('The checkpoint of this message no longer exists, so no file was changed.')
    }
    if (!run) {
      return failed(
        isKnown
          ? 'The isolated copy of this run no longer exists, so its files cannot be reverted.'
          : 'The edits of this message were already accepted or discarded, so its files cannot be reverted.'
      )
    }
    if (run.locked) {
      return failed(run.locked)
    }
    if ([...chats.values()].some((other) => other.id !== chatId && other.session?.runId === runId)) {
      return failed('Another thread works in the same copy of the project, so its files were not reverted.')
    }
    if (sessions.worksIn(run.folder)) {
      return failed('An agent still works in this copy of the project. Try again in a moment.')
    }
    const restored = checkpoints.restore(run, checkpointId)
    try {
      agentRuns.refreshReview(runId)
    } catch {
      // Accept reads the files again and then asks for a new review.
    }
    publishRuns()
    return restored
  }

  /** Drops the turns in the vendor's own conversation. False when it cannot, so a new session has to take over. */
  async function rewindSession(chat: Chat, index: number): Promise<boolean> {
    const dropped = chat.turns.slice(index)
    const session = chat.session
    // The first turn of a session can hold the messages before it as text, so the session goes with it.
    const ownsAll = [chat.turns[index - 1], ...dropped].every((turn) => turn?.sessionId === session?.id && turn?.answered)
    // A command such as `/compact` is no turn that the vendor can count back over.
    if (!session?.answered || index < 1 || !ownsAll || dropped.some(({ control }) => control)) {
      return false
    }
    const copy = await renewCopy(chat)
    if (!copy.ok) {
      return false
    }
    try {
      const checkpoint = dropped[0]?.vendorCheckpoint
      if (checkpoint) {
        return sessions.rewind(session.id, checkpoint).ok
      }
      const count = dropped.reduce((sum, { vendorTurns }) => sum + Math.max(vendorTurns, 1), 0)
      return (await sessions.control(session.id, { type: 'rewind', turns: count })).ok
    } finally {
      if (copy.runId) {
        await clearIdle(copy.runId)
      }
    }
  }

  async function rewindChat(request: ChatRewindRequest): Promise<ChatRewindResult> {
    const chat = chats.get(request.chatId)
    if (chat?.turn || chat?.rewinding) {
      return failed(TURN_RUNNING)
    }
    if (project()?.root !== request.root) {
      return failed('Open the project of this thread first.')
    }
    if (chat) {
      chat.rewinding = true
    }
    try {
      if (request.revertFiles) {
        // The files go first. When they cannot be reverted, the conversation must not go back without them.
        const reverted = await inProjectQueue(() => revertFiles(request))
        if (!reverted.ok) {
          return reverted
        }
      } else {
        // The thread can lose its last checkpoint here, and only a checkpoint can end an unfinished restore.
        const unfinished = [request.runId, request.threadRunId, chat?.session?.runId]
          .map((runId) => (runId && belongsTo(request.root, runId) ? agentRuns.unfinishedRestore(runId) : null))
          .find((error) => error !== null)
        if (unfinished) {
          return failed(unfinished)
        }
      }
      if (!chat) {
        return { ok: true, note: null }
      }
      const index = request.checkpointId
        ? chat.turns.findIndex(({ checkpointId }) => checkpointId === request.checkpointId)
        : -1
      const lastCheckpoint = chat.turns.filter(({ control }) => !control).at(-1)?.checkpointId
      if (index < 0 && chat.session && lastCheckpoint && request.keptCheckpoints?.includes(lastCheckpoint)) {
        // The agent never got the message or anything after it, so its conversation already ends before it.
        return { ok: true, note: null }
      }
      const sessionKept = await rewindSession(chat, index)
      const hadSession = chat.session !== null
      if (sessionKept && chat.session) {
        const { setup } = chat.session
        const askedForNext = setup.askedForNext && !chat.turns.slice(index).some((turn) => turn.askedForNext)
        chat.session = { ...chat.session, usedTokens: null, setup: { ...setup, askedForNext } }
      } else {
        chat.session = null
      }
      chat.history = toHistory(request.history)
      chat.turns = chat.turns.slice(0, Math.max(index, 0))
      const label = chat.agent?.label ?? 'The agent'
      return {
        ok: true,
        note:
          hadSession && !sessionKept && request.history.length > 0
            ? `${label} starts a new session from here. It gets the messages that you kept as text.`
            : null
      }
    } finally {
      if (request.revertFiles && request.runId && belongsTo(request.root, request.runId)) {
        // Going back can leave a run without edits.
        await clearIdle(request.runId)
      }
      if (chat) {
        chat.rewinding = false
      }
    }
  }

  /**
   * Reads the edits of a turn that ended, so the user can accept or discard them. A run without edits goes away, but only
   * once no agent is open in it any more.
   */
  async function reviewRun(runId: string, turn: Turn): Promise<void> {
    await inProjectQueue(() => {
      if (owners.get(runId) !== turn) {
        // Another turn got the run while this waited, and its agent is at work there.
        return
      }
      let reviewed: ReturnType<AgentRunHost['stop']>
      try {
        reviewed = agentRuns.stop(runId, project()?.root)
      } finally {
        // The turn is over also when the review could not be saved, and its diff must not get later edits.
        if (!turn.ended) {
          turn.ended = true
          endTurn(runId, turn)
        }
      }
      if (reviewed.ok && isBusy(runId)) {
        openRuns.set(runId, turn)
      }
      if (reviewed.ok) {
        agentRuns.clear(runId, isBusy(runId))
      }
      publishRuns()
    }).catch(() => {
      // The run stays listed as running, and its own Stop can try again.
    })
  }

  function isBusy(runId: string): boolean {
    const folder = agentRuns.folder(runId)
    return folder !== null && sessions.worksIn(folder)
  }

  /** Removes a run that no turn works in, when it has no edits. */
  async function clearIdle(runId: string): Promise<void> {
    await inProjectQueue(() => {
      if (agentRuns.stop(runId, project()?.root).ok) {
        agentRuns.clear(runId, isBusy(runId))
      }
      publishRuns()
    }).catch(() => {
      // The run stays listed, and its own buttons can try again.
    })
  }

  /**
   * Makes the copy of the chat again when it was cleared, because a vendor also needs the folder of its session to change
   * the conversation. Resolves with the run when it did.
   */
  async function renewCopy(chat: Chat): Promise<{ ok: true; runId: string | null } | { ok: false; error: string }> {
    const runId = chat.session?.runId
    if (!runId || !agentRuns.isCleared(runId)) {
      return { ok: true, runId: null }
    }
    return inProjectQueue(() => {
      const open = project()
      if (chat.released || open?.root !== chat.root || isReplaced(chat)) {
        return failed(OTHER_PROJECT)
      }
      const renewed = agentRuns.renew(runId, chat.root, open.canonicalRoot)
      publishRuns()
      return renewed && !renewed.ok ? renewed : { ok: true, runId: renewed && runId }
    })
  }

  async function runTurn(request: ChatSendRequest, turn: Turn): Promise<ChatSendResult> {
    const { chat } = turn
    const { provider, effort, serviceTier } = request
    const model = request.model ?? undefined
    let agent = chat.agent
    if (!agent || (provider && provider !== agent.provider)) {
      const chosen = await chooseAgent(provider, turn)
      if (!chosen.ok) {
        return chosen
      }
      agent = { ...chosen.agent, model, effort, serviceTier }
    } else if (provider || request.model === null) {
      agent = { ...agent, model, effort, serviceTier }
    }
    const next = agent
    const { permissionMode } = turn
    const limit = request.maxMode ?? delegation.startedMode(chat.id)
    if (limit && isWiderMode(permissionMode, limit)) {
      return failed(
        `A child thread cannot use ${PERMISSION_MODE_LABELS[permissionMode]}, because its parent uses ${PERMISSION_MODE_LABELS[limit]}. Choose another permission mode.`
      )
    }
    if (!next.permissionModes.includes(permissionMode)) {
      return failed(
        `${next.label} does not offer ${PERMISSION_MODE_LABELS[permissionMode]}. Choose another permission mode.`
      )
    }
    const prepared = prepareMessage(request, next.capabilities.attachments)
    if (!prepared.ok) {
      return prepared
    }
    const takesServers = sessions.takesMcpServers(next.provider)
    const offered = offeredServers(request, next, takesServers)
    // Only these two say which server a call went to and what it got back.
    turn.appServers = next.provider === 'claude' || next.provider === 'codex' ? offered.servers : {}
    const [branch, ownServers] = await Promise.all([
      projectBranch(chat.root),
      (request.delegates || request.visuals || request.themesFolder) && takesServers
        ? // The turn goes on without the tools when their server cannot start.
          delegation
            .serversFor(chat.id, {
              delegates: request.delegates === true,
              visuals: request.visuals === true,
              themesFolder: request.themesFolder
            })
            .catch(() => undefined)
        : undefined
    ])
    // An empty object takes the servers of the last turn away, and undefined keeps them.
    const mcpServers =
      ownServers || (request.mcpServers && takesServers) ? { ...offered.servers, ...ownServers } : undefined
    const problems = [...(request.setupProblems ?? []), ...offered.problems]
    const started = await inProjectQueue(() =>
      startTurn(request, prepared, next, branch, permissionMode, turn, mcpServers, problems)
    )
    if (!started.ok) {
      return started
    }
    const received: ChatSendResult = { ok: true, ...(started.leftOut.length > 0 ? { leftOut: started.leftOut } : {}) }
    const result = await started.starting
    if (result.ok) {
      if (chat.turn === turn) {
        // Not earlier, because the session refuses a steered message until its start is confirmed.
        publishTurn(turn)
      }
      // A session that was cancelled while it started may have nothing to resume. The vendor may also confirm a start
      // before it saved anything, so a session that got a handoff or the original request counts only once the agent
      // did something.
      if (!turn.cancelled && chat.session?.id === started.sessionId && !chat.session.handedOff) {
        chat.session.answered = true
        chat.session.setup = started.setup
      }
      // An adapter that is stopped while it starts ends the turn itself, without having sent the message.
      const endedUnsent = turn.cancelled && !turn.answered && chat.turn !== turn
      if (endedUnsent) {
        chat.turns = chat.turns.filter((other) => other !== turn)
        return failed(STOPPED)
      }
      return received
    }
    const began = started.resuming || turn.answered
    const { previous } = started
    if (!turn.answered) {
      chat.turns = chat.turns.filter((other) => other !== turn)
    }
    if (!began && chat.session?.id === started.sessionId) {
      // After a failed switch the earlier session can still go on. Without one, the next turn checks the login again.
      chat.session = previous.session?.answered || previous.session?.handedOff ? previous.session : null
      chat.agent = chat.session ? previous.agent : null
      if (chat.agent && chat.agent.provider !== started.provider && !chat.released) {
        // The rail already heard that the other agent answers.
        publish({ chatId: chat.id, event: agentEvent(chat.agent) })
      }
    }
    // A session that ended with an event already told the user why. The rail still has to know whether the agent got the
    // message, because a queued one stays in the queue when it did not.
    const reported = !turns.delete(started.sessionId)
    void reviewRun(started.runId, turn)
    return reported && turn.answered ? received : failed(turn.cancelled ? STOPPED : result.error)
  }

  /** Only a command names its session here. A message gets one when its turn starts. */
  function newTurn(chat: Chat, sessionId: string | null = null, request?: ChatSendRequest): Turn {
    const turn: Turn = {
      key: randomUUID(),
      chat,
      id: randomUUID(),
      vendorTurn: null,
      vendorTurns: 0,
      sessionId,
      runId: null,
      checkpointId: null,
      vendorCheckpoint: null,
      control: sessionId !== null,
      askedForNext: false,
      cancelled: false,
      answered: false,
      began: false,
      ended: false,
      request: [],
      reply: null,
      subagentCalls: new Set(),
      questions: new Map(),
      files: new Map(),
      answers: new Map(),
      permissionMode: request?.permissionMode ?? DEFAULT_MODE,
      delegateTo: [request?.delegateTo ?? []],
      appServers: {}
    }
    chat.turn = turn
    return turn
  }

  /** Holds the chat while the vendor works without a prompt, so no message starts next to it and Stop can end it. */
  async function controlIdle(chat: Chat, sessionId: string, control: ChatControlRequest['control']): Promise<ChatResult> {
    const turn = newTurn(chat, sessionId)
    turns.set(sessionId, turn)
    if (control.type === 'compact') {
      // Going back over a compaction needs a new session, so it has a place between the messages.
      chat.turns.push(turn)
    }
    publishTurn(turn)
    let result: ChatResult
    try {
      // Claude connects to its servers again to compact, also a long time after the last message.
      const setup = control.type === 'compact' ? await readSetup(chat.root) : null
      const logins = Object.entries(setup?.mcpServers ?? {}).filter(([name]) => setup?.mcpLogins?.includes(name))
      const copy = await renewCopy(chat)
      if (copy.ok && copy.runId) {
        // The end of this turn then removes the copy again.
        turn.runId = copy.runId
        owners.set(copy.runId, turn)
      }
      result = !copy.ok
        ? copy
        : turn.cancelled || chat.released
          ? failed(STOPPED)
          : await sessions.control(sessionId, control, Object.fromEntries(logins))
    } catch (error) {
      result = failed(error instanceof Error ? error.message : 'The session could not be changed.')
    }
    if (turns.get(sessionId) !== turn) {
      // The session ended with an event, which already told the user how it went.
      return { ok: true }
    }
    if (result.ok && turn.began) {
      return result
    }
    turns.delete(sessionId)
    if (turn.runId) {
      void reviewRun(turn.runId, turn)
    }
    if (chat.turn === turn) {
      chat.turn = null
    }
    if (control.type !== 'compact' || (!result.ok && !turn.cancelled)) {
      return result
    }
    if (!chat.released) {
      // Some vendors compact without a session of their own, so nothing else reports the end.
      const reason = turn.cancelled ? 'cancelled' : 'completed'
      publish({ chatId: chat.id, event: { type: 'session.ended', sessionId, reason } })
    }
    return { ok: true }
  }

  /** Puts the files in the text, because no vendor takes attachments in the answer to a question. */
  function answerQuestion(
    turn: Turn,
    sessionId: string,
    requestId: string,
    answer: string,
    files: string[]
  ): ChatResult {
    if (files.length === 0) {
      return sessions.answerQuestion(sessionId, requestId, answer)
    }
    const question = turn.questions.get(requestId)
    if (!question?.files) {
      return failed('This question does not take files.')
    }
    const setId = question.setId ?? requestId
    const total = (turn.files.get(setId) ?? 0) + files.length
    if (total > MAX_ANSWER_FILES) {
      return failed(TOO_MANY_FILES)
    }
    const text = [answer, ...files.map((path) => `Attached file: ${path}`)].filter(Boolean).join('\n')
    const result = sessions.answerQuestion(sessionId, requestId, text)
    if (result.ok) {
      turn.files.set(setId, total)
    }
    return result
  }

  /** The turn exists while `setup` is read, so Stop can end it by then. */
  async function send(message: ChatSendRequest, setup?: () => Promise<ChatSetup>): Promise<ChatSendResult> {
    const chat = chatFor(message)
    if (!chat) {
      return failed(OTHER_PROJECT)
    }
    if (chat.turn) {
      return failed(TURN_RUNNING)
    }
    if (chat.rewinding) {
      return failed(GOING_BACK)
    }
    const turn = newTurn(chat, null, message)
    let result: ChatSendResult
    try {
      const request = setup ? { ...message, ...(await setup()) } : message
      const { mcpServers, mcpLogins, hiddenSkills, visuals, themesFolder } = request
      lastSetup = {
        ...(mcpServers ? { mcpServers } : {}),
        ...(mcpLogins ? { mcpLogins } : {}),
        ...(hiddenSkills ? { hiddenSkills } : {}),
        ...(visuals ? { visuals } : {}),
        ...(themesFolder ? { themesFolder } : {})
      }
      result = await runTurn(request, turn)
    } catch (error) {
      result = failed(error instanceof Error ? error.message : 'The turn could not be started.')
    }
    if (!result.ok) {
      // The agent did not get the message, so no later session may hear of it.
      chat.history = chat.history.filter((message) => !turn.request.includes(message))
      if (chat.turn === turn) {
        chat.turn = null
      }
      apps.ended(chat.id, turn.key)
    }
    if (!result.ok && !chat.session && !chat.turn) {
      // Nothing started, so the next turn can go to another vendor.
      chat.agent = null
    }
    return result
  }

  const host: ChatHost = {
    steer: async (request) => {
      const chat = chats.get(request.chatId)
      const turn = chat?.turn
      if (!chat?.agent || !turn?.sessionId) {
        return failed(NO_TURN)
      }
      if (request.turnId !== turn.id) {
        return failed(OTHER_TURN)
      }
      if (turn.control) {
        // The session still has the mode of its last turn, and the user may have picked another one since then.
        return failed(CONTROL_RUNNING)
      }
      const prepared = prepareMessage(request, chat.agent.capabilities.attachments)
      if (!prepared.ok) {
        return prepared
      }
      // A later session has to know this message too. Until the agent takes it, new text goes on in the earlier reply.
      const visible = visibleMessage(request)
      const { reply } = turn
      chat.history.push(visible)
      // The answers can come in another order than the messages, so this message gets its place now.
      const named: ModelChoice[] = []
      turn.delegateTo.unshift(named)
      const result = await sessions.steer(turn.sessionId, prepared.prompt, prepared.attachments, request.messageId)
      if (result.ok && request.delegateTo) {
        named.push(...request.delegateTo)
      }
      // The agent may have a message without an answer, so a later session hears of it.
      if (result.ok || result.unknown) {
        endReply(turn, reply)
      } else {
        takeBack(chat, [visible])
      }
      return result
    },
    control: async ({ chatId, control }) => {
      const chat = chats.get(chatId)
      if (chat?.turn) {
        return control.type === 'goal' && chat.turn.sessionId
          ? sessions.control(chat.turn.sessionId, control)
          : failed(TURN_RUNNING)
      }
      if (chat?.rewinding) {
        return failed(GOING_BACK)
      }
      return chat?.session?.answered
        ? controlIdle(chat, chat.session.id, control)
        : failed('Send a message first. The agent has no conversation yet.')
    },
    agent: async (chatId) => {
      try {
        const known = chats.get(chatId)?.agent
        const chosen = known ? { ok: true as const, agent: known } : await chooseAgent(undefined, null)
        if (!chosen.ok) {
          return chosen
        }
        const { provider, label, permissionModes, resume } = chosen.agent
        return { ok: true, agent: { provider, label, permissionModes, resume } }
      } catch (error) {
        return failed(error instanceof Error ? error.message : 'The agents could not be checked.')
      }
    },
    send: (request) => send(request),
    stop: (chatId) => {
      // The child work can go on after the turn that started it, and Stop ends that too.
      const stopped = [stopTurn(chatId), delegation.stopTasks(chatId)]
      return stopped.includes(true) ? { ok: true } : failed(NO_TURN)
    },
    app: apps.run,
    answer: (request) => {
      const forApp = apps.answer(request)
      if (forApp) {
        return forApp
      }
      const asking = chats.get(request.chatId)
      const delegated = delegation.answer(request)
      if (delegated) {
        const noted = delegated.ok ? answerMessages(request, undefined) : []
        if (asking && noted.length > 0) {
          asking.history.push(...noted)
          if (asking.turn) {
            asking.turn.reply = null
          }
        }
        return delegated
      }
      const turn = asking?.turn
      if (!turn?.sessionId) {
        return failed(NO_TURN)
      }
      const { chat, reply, sessionId } = turn
      const { requestId } = request
      const noted = answerMessages(request, turn.questions.get(requestId))
      if (noted.length > 0) {
        chat.history.push(...noted)
        turn.answers.set(requestId, noted)
        // The agent can write during the call below, and that text comes after the answer.
        turn.reply = null
      }
      const result =
        'decision' in request
          ? sessions.answerPermission(sessionId, requestId, request.decision, request.feedback?.trim())
          : answerQuestion(turn, sessionId, requestId, request.answer, request.files ?? [])
      if (result.ok) {
        turn.questions.delete(requestId)
      } else {
        // A refused answer never reached the agent, so the earlier reply goes on.
        takeBack(chat, noted)
        turn.reply = reply
      }
      return result
    },
    rewind: async (request) => {
      try {
        return await rewindChat(request)
      } catch (error) {
        return failed(error instanceof Error ? error.message : 'The thread could not go back to that message.')
      }
    },
    take: (event) => {
      const turn = turns.get(event.sessionId)
      if (!turn) {
        return false
      }
      const { chat } = turn
      if (event.type === 'turn.started') {
        // The first one is the turn that the message started.
        if (turn.vendorTurn !== null && turn.vendorTurn !== event.turnId) {
          turn.id = randomUUID()
          publishTurn(turn)
        }
        if (turn.vendorTurn !== event.turnId) {
          turn.vendorTurns += 1
        }
        turn.vendorTurn = event.turnId
        return true
      }
      turn.began ||= event.type === 'session.started'
      if (!SILENT_EVENTS.has(event.type)) {
        turn.answered = true
        if (chat.session?.id === event.sessionId) {
          chat.session.answered = true
        }
      }
      if (event.type === 'warning' && event.unsent && event.messageId) {
        // The agent did not get this reply, and the user is told to send it again.
        const lost = turn.answers.get(event.messageId) ?? []
        chat.history = chat.history.filter((message) => !lost.includes(message))
      }
      if (event.type === 'session.ended') {
        // The window decides at the end of the turn what can be sent again, so it has to know this before.
        for (const unsent of delegation.takeUnread(chat.id)) {
          forgetReply(chat, unsent)
          if (!chat.released) {
            const { sessionId } = event
            publish({ chatId: chat.id, event: { type: 'warning', sessionId, message: REPLY_NOT_READ, unsent } })
          }
        }
      }
      if (event.type === 'tool' && event.subagentId && event.callId) {
        turn.subagentCalls.add(event.callId)
      }
      const subagentId = 'subagentId' in event ? event.subagentId : undefined
      const fromSubagent =
        event.type === 'tool.output' || event.type === 'tool.ended'
          ? turn.subagentCalls.has(event.callId)
          : event.type === 'subagent'
            ? // Only a new subagent takes a place of its own in the conversation.
              chat.subagents.has(event.subagentId)
            : Boolean(subagentId)
      if (subagentId) {
        chat.subagents.add(subagentId)
      }
      if (fromSubagent) {
        // The work of a subagent is not part of the conversation, and the agent can be writing next to it.
      } else if (event.type === 'text' || (event.type === 'plan' && event.explanation && event.steps.length === 0)) {
        const text = event.type === 'text' ? event.text : (event.explanation ?? '')
        if (turn.reply && event.type === 'text') {
          turn.reply.text += text
        } else {
          // An adapter can put a blank line before a message to keep it apart from the last one.
          const message: HistoryMessage = { role: 'agent', text: text.replace(/^\n+/, '') }
          chat.history.push(message)
          turn.reply = event.type === 'text' ? message : null
        }
      } else if (event.type === 'visual') {
        // A later session cannot see the page, but it can know what the page said.
        chat.history.push({ role: 'agent', text: visualMessage(event.text) })
        turn.reply = null
      } else if (!SILENT_EVENTS.has(event.type)) {
        turn.reply = null
      }
      if (event.type === 'checkpoint') {
        turn.vendorCheckpoint ??= event.checkpointId
      }
      if (event.type === 'question') {
        turn.questions.set(event.requestId, event)
      }
      if (event.type === 'context-usage' && chat.session?.id === event.sessionId) {
        chat.session.usedTokens = event.usedTokens
        if (chat.agent) {
          windows.set(modelKey(chat.agent), event.maxTokens)
        }
      }
      if (event.type === 'compacted' && chat.session?.id === event.sessionId) {
        chat.session.usedTokens = null
      }
      if (event.type === 'session.ended') {
        // Leaving the project cancels a session without a Stop from the user.
        turn.cancelled ||= event.reason === 'cancelled'
        turns.delete(event.sessionId)
        if (chat.turn === turn) {
          chat.turn = null
        }
        apps.ended(chat.id, turn.key)
        if (turn.runId) {
          void reviewRun(turn.runId, turn)
        }
      }
      if (event.type === 'tool' || event.type === 'tool.ended') {
        apps.follow(chat.id, event)
      }
      if (!chat.released) {
        publish({ chatId: chat.id, event: withoutMcpData(event) })
      }
      if (event.type === 'session.ended') {
        delegation.ended(chat.id, event)
      }
      return true
    },
    releaseOthers: (openRoot) => {
      for (const chat of [...chats.values()]) {
        const replaced = isReplaced(chat)
        if (replaced && chat.turn) {
          // The path did not change, so nothing else stops the turn, and no rail could after this.
          chat.turn.cancelled = true
          if (chat.turn.sessionId) {
            sessions.cancel(chat.turn.sessionId)
          }
        }
        if (replaced || chat.canonicalRoot !== openRoot) {
          chat.released = true
          chats.delete(chat.id)
          delegation.forget(chat.id)
          forgetHistory(chat)
          publish({ chatId: chat.id, event: { type: 'chat.released' } })
        }
      }
    },
    close: () => {
      delegation.close()
      apps.close()
      for (const chat of chats.values()) {
        forgetHistory(chat)
      }
    }
  }
  return host
}
