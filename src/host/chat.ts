import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PERMISSION_MODE_LABELS,
  VENDOR_PROVIDERS,
  isWiderMode,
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
  type ChatAgent,
  type ChatAgentResult,
  type ChatAnswerRequest,
  type ChatEvent,
  type ChatMessage,
  type ChatResult,
  type ChatRewindRequest,
  type ChatRewindResult,
  type ChatSendRequest,
  type ModelChoice
} from '../shared/chat'
import type { SessionHost } from './adapters/session'
import type { AgentRunHost } from './agent-runs'
import { gitHead } from './briefs/git'
import { endOf, type Checkpoints } from './checkpoints'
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
import { canonicalRoot } from './project-teardown'
import { isSameFolder, type FolderIdentity } from './run-files'
import type { WorkspaceHost } from './workspace'

export type ChatHost = {
  /** Resolves when the turn has started, or with the reason why it did not. */
  send: (request: ChatSendRequest) => Promise<ChatResult>
  stop: (chatId: string) => ChatResult
  answer: (request: ChatAnswerRequest) => ChatResult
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
  workspace: Pick<WorkspaceHost, 'turnEnded' | 'forget'>
  project:() => { root: string; canonicalRoot: string } | null
  /** Runs work in turn with project and run requests, so none of them changes a run halfway. */
  inProjectQueue: <T>(work: () => T) => Promise<T>
  publish: (event: ChatEvent) => void
  publishRuns: () => void
  /** How long a delegate tool waits for its task before the agent has to ask again. */
  delegateWaitMs?: number
}

/** The vendor of a chat with the model that its last turn asked for. */
type Agent = ChatAgent & ModelChoice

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
  id: string
  chat: Chat
  /** Null until the session is registered, which happens after the login check. */
  sessionId: string | null
  runId: string | null
  /** The files before the message. Null when they could not be saved. */
  checkpointId: string | null
  /** The vendor's own checkpoint, when it reports one. */
  vendorCheckpoint: string | null
  cancelled: boolean
  /** The agent sent an event of this turn, so the turn began even if its start reports a failure. */
  answered: boolean
  /** The message that the agent is writing. Null when its next text starts a new one. */
  reply: HistoryMessage | null
  /** The tool calls of subagents. The output and the end of a call do not name the subagent. */
  subagentCalls: Set<string>
  /** The questions that the agent asked, by request id. */
  questions: Map<string, Question>
  /** How many files the answers of each set of questions had so far. */
  files: Map<string, number>
  permissionMode: PermissionMode
  /** The models that the user named for child threads. */
  delegateTo: ModelChoice[]
}

type Started = {
  sessionId: string
  runId: string
  resuming: boolean
  /** What this turn added to the history of the chat. */
  request: HistoryMessage[]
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

const HISTORY_NOTE =
  'These are the earlier messages of this conversation. You are in a new session, so the files can differ from what they say.'

function failed(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

/** The earlier and the added messages as text. Each stays under the character limit, and both together in `room` tokens. */
function transcripts(history: HistoryMessage[], added: HistoryMessage[], room: number): [string, string] {
  const select = (
    earlier: HistoryMessage[],
    extra: HistoryMessage[],
    limit: number,
    unit: 'characters' | 'tokens'
  ): [string, string] => {
    const leftOut = (): string => '(Earlier messages were left out.)'
    const { lines, addedLines } = selectMessages(earlier, { limit, unit, added: extra, leftOut })
    return [lines.join('\n\n'), addedLines.join('\n\n')]
  }
  const [earlier] = select(history, [], MAX_HISTORY_LENGTH, 'characters')
  const [, extra] = select([], added, MAX_HISTORY_LENGTH, 'characters')
  if (estimateTokens(earlier + extra) <= room) {
    return [earlier, extra]
  }
  const fitting = select(history, added, room, 'tokens')
  // Tokens hold more characters of some scripts than of others, so another choice of messages can be longer.
  return fitting.every((text) => text.length <= MAX_HISTORY_LENGTH)
    ? fitting
    : select(history, added, Math.min(room, tokensWithin(MAX_HISTORY_LENGTH)), 'tokens')
}

/** The prompt with what its agent has not seen. `room` is how many tokens that may take. */
function fullPrompt({ prompt, added = [] }: ChatSendRequest, history: ChatMessage[] = [], room = Infinity): string {
  const [earlier, extra] = transcripts(toHistory(history), toHistory(added), room)
  return [
    ...(history.length === 0
      ? []
      : [`<earlier_messages>\n${HISTORY_NOTE}\n\n${earlier}\n</earlier_messages>`]),
    ...(added.length > 0 ? [`<added_context>\n${extra}\n</added_context>`] : []),
    prompt
  ].join('\n\n')
}

function toHistory(messages: ChatMessage[]): HistoryMessage[] {
  return messages.map(({ from, text, linked }) => ({ role: from, text, ...(linked ? { linked } : {}) }))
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
  const { sessions, agentRuns, checkpoints, workspace, project, inProjectQueue, publish, publishRuns } = options
  const chats = new Map<string, Chat>()
  /** The running turns by session id. */
  const turns = new Map<string, Turn>()
  /** The last turn that got each run. Only that one may make the run ready for review. */
  const owners = new Map<string, Turn>()
  /** The context window of each model that has reported it. */
  const windows = new Map<string, number>()

  const delegation = createDelegation({
    waitMs: options.delegateWaitMs,
    turnOf: (chatId) => {
      const chat = chats.get(chatId)
      const { turn, agent } = chat ?? {}
      return chat && agent && turn?.sessionId && !turn.cancelled
        ? { ...turn, sessionId: turn.sessionId, root: chat.root, folder: chat.folder, agent: choiceOf(agent) }
        : null
    },
    describe: (provider) => sessions.describe(provider),
    publish,
    start: async (request) => {
      const starting = send(request)
      // A turn that does not start is gone from its chat when `send` resolves.
      const turn = chats.get(request.chatId)?.turn
      return { result: await starting, stopped: turn?.cancelled === true }
    },
    stop: (chatId) => stopTurn(chatId),
    lastReply: (chatId) => chats.get(chatId)?.history.filter(({ role }) => role === 'agent').at(-1)?.text ?? null
  })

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
  ): Promise<ChatAgentResult> {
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
        return { ok: true, agent: { provider, label, permissionModes, resume } }
      }
      problems.push(available ? `${label} allows no permission mode that chat can use.` : `${label} is not available.`)
    }
    return failed(`No agent is ready. ${problems.join(' ')}`)
  }

  /** The run of the earlier turns, or a new one when that run was accepted, discarded, or belongs elsewhere. */
  function openRun(
    chat: Chat,
    openedRoot: string,
    savedRunId: string | undefined
  ): { ok: true; id: string; cwd: string; reused: boolean } | Extract<ChatResult, { ok: false }> {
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
        return { ok: true, id: previous, cwd: reopened.run.cwd, reused: true }
      }
      if (!reopened.finished) {
        // The run still has the earlier edits, so the chat keeps it and the user can try again.
        return { ...failed(reopened.error), ...(reopened.keepMessage ? { keepMessage: true } : {}) }
      }
    }
    const started = agentRuns.start(chat.root, openedRoot)
    return started.ok ? { ok: true, id: started.run.id, cwd: started.run.cwd, reused: false } : started
  }

  /** Saves the files before the agent gets the message. Without it the turn still runs, but cannot be reverted. */
  function saveCheckpoint(runId: string): { id: string | null; problem: string | null } {
    const run = agentRuns.workspace(runId)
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
    agent: Agent,
    branch: string | null,
    permissionMode: PermissionMode,
    turn: Turn,
    mcpServers: AdapterMcpServers | undefined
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
    publishRuns()
    const { history: earlier = [], attachments, original } = request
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
        fullPrompt(request),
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
    const options = { model, effort, serviceTier, attachments }
    const passesHistory = !resuming && !handingOff && earlier.length > 0
    // A session that cannot be resumed knows nothing about the request that the prompt goes on with.
    const asked = original && !resuming ? `${original}\n\n${request.prompt}` : request.prompt
    // A new session has the whole window for it. A handoff adds its history after this, so it keeps a quarter.
    const room = Math.floor(windowRoom(asked, windowOf(agent)) * (handingOff ? 1 - HANDOFF_SHARE : 1))
    let text = fullPrompt(
      { ...request, prompt: asked },
      passesHistory ? earlier : [],
      resuming ? undefined : room
    )
    if (handingOff) {
      try {
        text = withHistory(chat, text, agent)
      } catch {
        void reviewRun(run.id, turn, !run.reused)
        return failed('The earlier messages could not be saved for the agent, so the prompt was not sent.')
      }
    }
    // After a restart of the host the history can lack the request too, and a later handoff needs it.
    const recorded = chat.history.some(({ role, text }) => role === 'user' && text === original)
    const messages: HistoryMessage[] = [
      { role: 'user', text: recorded ? request.prompt : asked, ...(attachments ? { attachments } : {}) },
      ...toHistory(request.added ?? [])
    ]
    const checkpoint = saveCheckpoint(run.id)
    turn.sessionId = sessionId
    turn.runId = run.id
    turn.checkpointId = checkpoint.id
    turns.set(sessionId, turn)
    chat.turns.push(turn)
    chat.agent = agent
    chat.session = {
      id: sessionId,
      runId: run.id,
      answered: resuming,
      handedOff: handingOff || passesHistory || asked !== request.prompt,
      usedTokens: resuming ? previous.usedTokens : null
    }
    chat.history.push(...messages)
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
    }
    if (turn.delegateTo.length > 0 && !mcpServers) {
      note(`${PROVIDER_LABELS[provider]} cannot start child threads here, so it cannot delegate to the model you named.`)
    }
    const starting = resuming
      ? // The agent can support the delegate tool only since the session started, for example after an update.
        sessions.resume({ sessionId, prompt: text, permissionMode, ...options, mcpServers, replaceModel: true })
      : sessions.start({ provider, permissionMode, ...options, mcpServers, cwd: run.cwd, prompt: text }, sessionId)
    return {
      ok: true,
      sessionId,
      runId: run.id,
      resuming,
      request: messages,
      previous: { agent: before, session: previous },
      starting
    }
  }

  /** Saves what the turn left behind, and asks about files that the user and the agent both changed. */
  function endTurn(runId: string, { chat, sessionId, checkpointId }: Turn): void {
    const run = agentRuns.workspace(runId)
    if (run && !run.locked && checkpointId) {
      // Without this, the diff of the turn compares with the start of the next one, or with the files as they are now.
      checkpoints.save(run, endOf(checkpointId))
    }
    const paths = workspace.turnEnded(runId).map(({ path }) => path)
    if (paths.length > 0 && sessionId && !chat.released) {
      const message = `You and the agent both changed ${paths.join(', ')}. Open Changes to choose which text to keep.`
      publish({ chatId: chat.id, event: { type: 'warning', sessionId, message } })
    }
  }

  /** Puts the files of a run back to a checkpoint. Runs in the project queue. */
  function revertFiles({ chatId, root, runId, checkpointId }: ChatRewindRequest): ChatResult {
    if (!runId || !checkpointId) {
      return failed('The files were not saved before this message, so they cannot be reverted.')
    }
    const relation = agentRuns.relation(runId, root)
    const run = relation === 'own' || relation === 'moved' ? agentRuns.workspace(runId) : null
    if (!run) {
      return failed('The edits of this message were already accepted or discarded, so its files cannot be reverted.')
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
    if (restored.ok) {
      workspace.forget(runId)
    }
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
    if (!session?.answered || index < 1 || !ownsAll) {
      return false
    }
    const checkpoint = dropped[0]?.vendorCheckpoint
    if (checkpoint) {
      return sessions.rewind(session.id, checkpoint).ok
    }
    return (await sessions.control(session.id, { type: 'rewind', turns: dropped.length })).ok
  }

  async function rewindChat(request: ChatRewindRequest): Promise<ChatRewindResult> {
    const chat = chats.get(request.chatId)
    if (chat?.turn || chat?.rewinding) {
      return failed('Wait for the current turn to finish, or stop it first.')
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
          .map((runId) => (runId ? agentRuns.unfinishedRestore(runId) : null))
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
      const lastCheckpoint = chat.turns.at(-1)?.checkpointId
      if (index < 0 && chat.session && lastCheckpoint && request.keptCheckpoints?.includes(lastCheckpoint)) {
        // The agent never got the message or anything after it, so its conversation already ends before it.
        return { ok: true, note: null }
      }
      const sessionKept = await rewindSession(chat, index)
      const hadSession = chat.session !== null
      chat.session = sessionKept && chat.session ? { ...chat.session, usedTokens: null } : null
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
      if (chat) {
        chat.rewinding = false
      }
    }
  }

  /** Reads the edits of a turn that ended, so the user can accept or discard them. */
  async function reviewRun(runId: string, turn: Turn, discardUnchanged = false): Promise<void> {
    await inProjectQueue(() => {
      if (owners.get(runId) !== turn) {
        // Another turn got the run while this waited, and its agent is at work there.
        return
      }
      const reviewed = agentRuns.stop(runId, project()?.root)
      if (discardUnchanged && reviewed.ok && agentRuns.unchanged(runId)) {
        agentRuns.discard(runId)
      } else {
        endTurn(runId, turn)
      }
      publishRuns()
    }).catch(() => {
      // The run stays listed as running, and its own Stop can try again.
    })
  }

  async function runTurn(request: ChatSendRequest, turn: Turn): Promise<ChatResult> {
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
    const [branch, mcpServers] = await Promise.all([
      projectBranch(chat.root),
      request.delegates && sessions.takesMcpServers(next.provider)
        ? // The turn goes on without the tool when its server cannot start.
          delegation.serversFor(chat.id).catch(() => undefined)
        : undefined
    ])
    const started = await inProjectQueue(() => startTurn(request, next, branch, permissionMode, turn, mcpServers))
    if (!started.ok) {
      return started
    }
    const forgetRequest = (): void => {
      chat.history = chat.history.filter((message) => !started.request.includes(message))
    }
    const result = await started.starting
    if (result.ok) {
      // A session that was cancelled while it started may have nothing to resume. The vendor may also confirm a start
      // before it saved anything, so a session that got a handoff or the original request counts only once the agent
      // did something.
      if (!turn.cancelled && chat.session?.id === started.sessionId && !chat.session.handedOff) {
        chat.session.answered = true
      }
      // An adapter that is stopped while it starts ends the turn itself, without having sent the message.
      const endedUnsent = turn.cancelled && !turn.answered && chat.turn !== turn
      if (endedUnsent) {
        forgetRequest()
        chat.turns = chat.turns.filter((other) => other !== turn)
        return failed(STOPPED)
      }
      return { ok: true }
    }
    const began = started.resuming || turn.answered
    const { previous } = started
    if (!turn.answered) {
      forgetRequest()
      chat.turns = chat.turns.filter((other) => other !== turn)
    }
    if (!began && chat.session?.id === started.sessionId) {
      // After a failed switch the earlier session can still go on. Without one, the next turn checks the login again.
      chat.session = previous.session?.answered || previous.session?.handedOff ? previous.session : null
      chat.agent = chat.session ? previous.agent : null
    }
    turns.delete(started.sessionId)
    // An empty run goes away, unless the chat still goes on in it.
    void reviewRun(started.runId, turn, !began && chat.session?.runId !== started.runId)
    // An agent that did something has the prompt. Otherwise the sender must know that nothing was received.
    return turn.answered ? { ok: true } : failed(turn.cancelled ? STOPPED : result.error)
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

  async function send(request: ChatSendRequest): Promise<ChatResult> {
    const chat = chatFor(request)
    if (!chat) {
      return failed(OTHER_PROJECT)
    }
    if (chat.turn) {
      return failed('Wait for the current turn to finish, or stop it first.')
    }
    if (chat.rewinding) {
      return failed('The thread is still going back to an earlier message. Send this again in a moment.')
    }
    const turn: Turn = {
      id: randomUUID(),
      chat,
      sessionId: null,
      runId: null,
      checkpointId: null,
      vendorCheckpoint: null,
      cancelled: false,
      answered: false,
      reply: null,
      subagentCalls: new Set(),
      questions: new Map(),
      files: new Map(),
      permissionMode: request.permissionMode ?? DEFAULT_MODE,
      delegateTo: request.delegateTo ?? []
    }
    chat.turn = turn
    let result: ChatResult
    try {
      result = await runTurn(request, turn)
    } catch (error) {
      result = failed(error instanceof Error ? error.message : 'The turn could not be started.')
    }
    if (!result.ok && chat.turn === turn) {
      chat.turn = null
    }
    if (!result.ok && !chat.session && !chat.turn) {
      // Nothing started, so the next turn can go to another vendor.
      chat.agent = null
    }
    return result
  }

  return {
    agent: async (chatId) => {
      const chosen = chats.get(chatId)?.agent
      if (chosen) {
        const { provider, label, permissionModes, resume } = chosen
        return { ok: true, agent: { provider, label, permissionModes, resume } }
      }
      return chooseAgent(undefined, null).catch((error: unknown) =>
        failed(error instanceof Error ? error.message : 'The agents could not be checked.')
      )
    },
    send,
    stop: (chatId) => {
      // The child work can go on after the turn that started it, and Stop ends that too.
      const stopped = [stopTurn(chatId), delegation.stopTasks(chatId)]
      return stopped.includes(true) ? { ok: true } : failed('No turn is running.')
    },
    answer: (request) => {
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
        return failed('No turn is running.')
      }
      const { chat, reply, sessionId } = turn
      const { requestId } = request
      const noted = answerMessages(request, turn.questions.get(requestId))
      if (noted.length > 0) {
        // The agent can react before the call returns, and its reaction comes after the answer.
        chat.history.push(...noted)
        turn.reply = null
      }
      const result =
        'decision' in request
          ? sessions.answerPermission(sessionId, requestId, request.decision, request.feedback?.trim())
          : answerQuestion(turn, sessionId, requestId, request.answer, request.files ?? [])
      if (result.ok) {
        turn.questions.delete(requestId)
      } else if (noted.length > 0) {
        // A refused answer never reached the agent.
        chat.history = chat.history.filter((message) => !noted.includes(message))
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
      if (!SILENT_EVENTS.has(event.type)) {
        turn.answered = true
        if (chat.session?.id === event.sessionId) {
          chat.session.answered = true
        }
      }
      if (event.type === 'warning' && event.unsent) {
        forgetReply(chat, event.unsent)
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
        if (turn.runId) {
          void reviewRun(turn.runId, turn)
        }
      }
      if (!chat.released) {
        publish({ chatId: chat.id, event })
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
      for (const chat of chats.values()) {
        forgetHistory(chat)
      }
    }
  }
}
