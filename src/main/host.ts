import { MessageChannelMain, utilityProcess, type MessagePortMain, type UtilityProcess } from 'electron'
import { randomUUID } from 'node:crypto'
import {
  HOST_MESSAGE,
  isAdapterDescriptor,
  isBriefSnapshot,
  isAgentRunList,
  isChatEvent,
  isGraphFailedEvent,
  isGraphSnapshot,
  isHeartbeatPayload,
  isProjectChangedEvent,
  type AdapterDescriptor,
  type AdapterUsageWindow,
  type BriefConfirmResult,
  type BriefSnapshot,
  type AgentRunActionResult,
  type AgentRunList,
  type AgentRunStartResult,
  type ChatAgentResult,
  type ChatAnswerRequest,
  type ChatCatalog,
  type ChatControlRequest,
  type ChatEvent,
  type ChatLimitsRequest,
  type ChatResult,
  type ChatSendRequest,
  type ChatSendResult,
  type ChatSetup,
  type ChatSteerRequest,
  type FolderRequest,
  type GraphFailedEvent,
  type GraphSnapshot,
  type HeartbeatPayload,
  type HostEvent,
  type HostRequest,
  type HostResponse,
  type ProjectChangedEvent,
  type ProjectSnapshot
} from '../shared/ipc'
import { isVendorProvider, type VendorProvider } from '../shared/adapters'
import type { AgentResult } from '../shared/agents'
import { RUN_NOT_AVAILABLE } from '../shared/agent-runs'
import type { ChatRewindRequest, ChatRewindResult, FolderListing } from '../shared/chat'
import type { PagePartsAnswer } from '../shared/graph'
import type { ChatAppRequest, ChatAppResult } from '../shared/mcp-apps'
import {
  HOST_TAG,
  LONGEST_LIST_MS,
  type EndResult,
  type ProcessRoot,
  type ProcessTarget,
  type ProcessTree
} from '../host/process-tree'
import { CLOSE_LIMIT_MS, CRASH_END_MS, HOST_STOP_TIMEOUT_MS, LEFTOVER_END_MS } from '../host/stop-times'
import {
  crashLine,
  readFatalError,
  readHostOutput,
  writeCrashFile,
  type FatalError,
  type HostOutput
} from './host-crash'
import {
  SKILLS_CHECK_FAILED,
  type SkillApproval,
  type SkillsHostRequest,
  type SkillsRefusal,
  type SkillsResult,
  type SkillsState
} from '../shared/skills'
import type { SearchRequest, SearchResult } from '../shared/search'
import type { WorkspaceCall, WorkspaceResult } from '../shared/workspace'

export type HostChild = {
  stdout?: NodeJS.ReadableStream | null
  stderr?: NodeJS.ReadableStream | null
  postMessage: (message: unknown, transfer?: MessagePortMain[]) => void
  on: {
    (event: 'exit', listener: (code: number) => void): unknown
    (event: 'message', listener: (message: unknown) => void): unknown
    (event: 'error', listener: (type: 'FatalError', location: string, report: string) => void): unknown
  }
  kill: () => boolean
}

export type HostOpenResult =
  | { ok: true; root: string; folder?: ProjectSnapshot['folder'] }
  | { ok: false; error: string; code?: string }

export type HostRuntime = {
  start: () => void
  /**
   * Asks the host to end its agents and exit, and kills it and them if it does not. Also tries once more to end the
   * agents of earlier hosts. Resolves after that.
   */
  stop: () => Promise<void>
  /**
   * Stops the host with all of its agents and starts a new one. Unlike after a crash, the new one only starts once every
   * process is known to be gone, because the user asks for this to unblock a run. When the processes cannot be listed
   * at all, the end of the host itself has to do. Resolves after that.
   *
   * `restartToken` comes from the action that offered the restart. If its host has been replaced since then, the agent
   * went with it, so the host that runs now goes on with its work. Resolves with false then, because an agent of that
   * host can still hold back the run.
   */
  restart: (restartToken: string) => Promise<boolean>
  heartbeat: () => Promise<HeartbeatPayload>
  /**
   * `onTimeout` runs before the open rejects because the Host took too long. The Host can still finish it: `late` gives
   * the opened root then, and null once the Host has refused the open or is gone.
   */
  openProject: (
    path: string,
    onTimeout?: (late: Promise<string | null>) => void
  ) => Promise<HostOpenResult>
  /** Ends the agents of the open project and closes it. A host that restarts later does not open it again. */
  closeProject: () => Promise<void>
  /** Waits for the answer for `timeoutMs`, or else for 5 seconds. */
  getProject: (timeoutMs?: number) => Promise<ProjectSnapshot>
  /** Where the path led when the host last opened it as a project. Null when the host did not open it. */
  openedFolder: (root: string) => string | null
  onHeartbeat: (listener: (payload: HeartbeatPayload) => void) => void
  /** Gets a line for the console panel about the host itself, for example why it crashed. */
  onNotice: (listener: (text: string) => void) => void
  onProjectChanged: (listener: (event: ProjectChangedEvent) => void) => void
  getGraph: () => Promise<GraphSnapshot | null>
  /** The parts of one page of the open project. Null when it has no such page. */
  getPageParts: (page: string) => Promise<PagePartsAnswer | null>
  /** A project is being opened. This always comes before its first map. */
  onGraphOpening: (listener: () => void) => void
  onGraphUpdated: (listener: (snapshot: GraphSnapshot) => void) => void
  onGraphFailed: (listener: (event: GraphFailedEvent) => void) => void
  getBriefs: () => Promise<BriefSnapshot | null>
  confirmBrief: (
    root: string,
    id: string,
    line: string,
    revision: number,
    hostId: string
  ) => Promise<BriefConfirmResult>
  onBriefsUpdated: (listener: (snapshot: BriefSnapshot) => void) => void
  /** Null when that project is not open. */
  checkSkills: (root: string) => Promise<SkillsState | SkillsRefusal | null>
  /** Refused when `folder` is not the folder that is open, or when `changes` is not what there is to do. */
  addSkills: (root: string, folder: string, changes: SkillApproval[]) => Promise<SkillsResult>
  /** Refused for the same reasons as `addSkills`. */
  removeSkills: (root: string, folder: string, changes: SkillApproval[]) => Promise<SkillsResult>
  startAgentRun: () => Promise<AgentRunStartResult>
  stopAgentRun: (runId: string) => Promise<AgentRunActionResult>
  listAgentRuns: () => Promise<AgentRunList>
  acceptAgentRun: (runId: string) => Promise<AgentRunActionResult>
  discardAgentRun: (
    runId: string,
    copyQuestionShown?: boolean,
    discardToken?: string
  ) => Promise<AgentRunActionResult>
  onAgentRunsUpdated: (listener: (list: AgentRunList) => void) => void
  /** The vendors with their login and models. */
  chatOptions: () => Promise<AdapterDescriptor[]>
  /** Runs the sign-in of the vendor. Never rejects. */
  signIn: (provider: VendorProvider) => Promise<AgentResult>
  cancelSignIn: (provider: VendorProvider) => Promise<void>
  chatLimits: (request: ChatLimitsRequest) => Promise<AdapterUsageWindow[]>
  /** `setup` adds to the request what takes a while to find out. The chat can be stopped during that time too. */
  sendChat: (request: ChatSendRequest, setup?: () => Promise<Partial<ChatSendRequest>>) => Promise<ChatSendResult>
  steerChat: (request: ChatSteerRequest) => Promise<ChatResult>
  controlChat: (request: ChatControlRequest) => Promise<ChatResult>
  getChatCatalog: (root: string) => Promise<ChatCatalog>
  getProjectFolder: (request: FolderRequest) => Promise<FolderListing>
  listAgents: () => Promise<AdapterDescriptor[]>
  stopChat: (chatId: string) => Promise<ChatResult>
  /** Stops every turn. A window that closes or reloads takes the chat with it, so nobody could answer or stop them. */
  stopAllChats: () => void
  answerChat: (request: ChatAnswerRequest) => Promise<ChatResult>
  useChatApp: (request: ChatAppRequest) => Promise<ChatAppResult>
  chatAgent: (chatId: string) => Promise<ChatAgentResult>
  rewindChat: (request: ChatRewindRequest) => Promise<ChatRewindResult>
  workspace: (call: WorkspaceCall) => Promise<WorkspaceResult>
  /** Searches the open project. The answer to a search that another one replaced says that it was canceled. */
  findText: (request: SearchRequest) => Promise<SearchResult>
  cancelSearch: () => Promise<void>
  onChatEvent: (listener: (event: ChatEvent) => void) => void
  /** `read` gives the settings to work that the host starts without a message, such as a child thread. */
  provideChatSetup: (read: (root: string) => Promise<ChatSetup>) => void
}

type Pending = {
  resolve: (value: HostResponse) => void
  reject: (error: Error) => void
}

const REQUEST_TIMEOUT_MS = 5000
/** Long enough for a full read of a project, which keeps the host busy. */
export const GRAPH_TIMEOUT_MS = 30000
const HOST_EXITED = 'Host process exited'
const CHAT_FORGOTTEN =
  'The host restarted, so the next message starts a new agent session. The agent gets the earlier messages as text and goes on with the edits that were not accepted or discarded.'
const STOPPED = 'The turn was stopped before the agent started.'
const HOST_RESTART_TRIES = 3
/** How long the crash file may hold up the next host. */
const CRASH_FILE_WAIT_MS = 2000
/** How long a restart waits before it looks again for processes that are left. */
const RESTART_PAUSE_MS = 1000
const RESTART_WAITS =
  'The background process has not started again yet, because an old agent is still running. Carbonide keeps trying to end it.'
/** The pauses between the looks for old agents after a restart. Later, only an action looks for them. */
const WRITER_LOOK_PAUSES_MS = [1000, 5000, 15_000, 30_000, 60_000]
/** More names than this would hide the rest of the message. */
const MAX_NAMED_PROCESSES = 3
const oldAgentWrites = (writers: HostProcesses[], result: string): string =>
  `An agent from before the background process restarted can still be writing in the folder of its run, so ${result}. Try again in a moment. If this message stays, end ${processNames(writers)} yourself. The number of its process can also belong to another program by now. Restarting Carbonide releases this hold.`
const RESTART_UNSURE =
  'The background process was restarted, but Carbonide could not list the running processes. An agent from before can still be working in the folder of its run.'

/** What a host started, as it last reported it. */
type HostProcesses = {
  tag: string
  host: ProcessRoot | null
  agents: ProcessRoot[]
  /** The ids of the runs that existed when the host went away. Its agents can write in no other run. */
  runs: Set<string>
  /** When the exit of the host was reported. */
  exitedAt?: number
  /** The window was told that the turns of this host ended, so nothing more from it is passed on. */
  released: boolean
  tree: HostTree | null
}

type HostTree = Pick<ProcessTree, 'remember' | 'end' | 'left' | 'shown'>

/** What is known to be left, so that the user can find and end it. */
function processNames(hosts: HostProcesses[]): string {
  const shown = hosts.flatMap(({ tree }) => tree?.shown() ?? [])
  if (shown.length === 0) {
    return 'the process of that agent'
  }
  const names = shown
    .slice(0, MAX_NAMED_PROCESSES)
    .map(({ name, pid }) => (name ? `${name} (process ${pid})` : `process ${pid}`))
  const more = shown.length - names.length
  return `${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

function isProcessRoot(value: unknown): value is ProcessRoot {
  const root = value as ProcessRoot | null | undefined
  return (
    typeof root?.pid === 'number' &&
    typeof root.startedAt === 'number' &&
    (root.started === undefined || typeof root.started === 'string') &&
    (root.oursUntil === undefined || typeof root.oursUntil === 'number')
  )
}

export function createHostRuntime(options: {
  /** The tag goes into the environment of the host, and everything that the host starts gets it from there. */
  fork: (tag: string) => HostChild
  createChannel?: () => { port1: MessagePortMain; port2: MessagePortMain }
  /**
   * Kills the agents that a host left behind when it crashed or did not stop in time. Each host gets one tree, so a
   * later round of a restart still knows what an earlier one found through a parent that is gone by now.
   */
  processTree?: (target: () => ProcessTarget) => HostTree
  /** The folder for the crash files. */
  logsDir?: string
  /** The last lines about the memory, for the crash file. */
  memoryLines?: () => string[]
  /** Gets what each host writes, from its start on. */
  onOutput?: (output: NodeJS.ReadableStream | null | undefined) => void
}): HostRuntime {
  let child: HostChild | null = null
  let port: MessagePortMain | null = null
  let stopped = false
  let stopping: Promise<void> = Promise.resolve()
  /** Set after a crash, while the agents of the last host are ended and before the next host starts. */
  let restarting: Promise<void> | null = null
  /** The last restart that the user asked for. */
  let askedRestart: { token: string; work: Promise<void> } | null = null
  let processes: HostProcesses = { tag: '', host: null, agents: [], runs: new Set(), released: false, tree: null }
  /**
   * Earlier hosts with agents that can still write, and how long the next look for them may take. The running host
   * does not know these agents, so everything that touches a run from before is held back here.
   */
  const oldWriters = new Map<HostProcesses, number>()
  let checkingWriters: Promise<void> | null = null
  /** Counts the restarts, so that only the last one looks for old agents in the background. */
  let writerWatch = 0
  let openRoot: string | null = null
  /** Where each opened path led at that time, by path. */
  const openedFolders = new Map<string, string>()
  const pending = new Map<string, Pending>()
  /** Opens that timed out here but that the Host may still finish, by request id. */
  const lateOpens = new Map<string, (root: string | null) => void>()
  const heartbeatListeners = new Set<(payload: HeartbeatPayload) => void>()
  const noticeListeners = new Set<(text: string) => void>()
  const changedListeners = new Set<(event: ProjectChangedEvent) => void>()
  const graphOpeningListeners = new Set<() => void>()
  const graphUpdatedListeners = new Set<(snapshot: GraphSnapshot) => void>()
  const graphFailedListeners = new Set<(event: GraphFailedEvent) => void>()
  const briefsUpdatedListeners = new Set<(snapshot: BriefSnapshot) => void>()
  const agentRunListeners = new Set<(list: AgentRunList) => void>()
  const chatListeners = new Set<(event: ChatEvent) => void>()
  let readChatSetup: ((root: string) => Promise<ChatSetup>) | null = null
  /** The session of each chat turn that is running, by chat id. */
  const chatTurns = new Map<string, string>()
  /** The last session of each chat that the running host knows, by chat id. */
  const knownChats = new Map<string, string>()
  /**
   * How many sends of each chat the host has not answered, for example while the login is checked. The next send can
   * begin before the last one is answered.
   */
  const startingChats = new Map<string, number>()
  /** The sends among them that still wait for their setup, so the host does not know them yet. */
  const settingUp = new Set<{ chatId: string; stopped: boolean }>()
  /** The messages that wait for the look for old agents. A stop takes them out, because no host has them yet. */
  const heldMessages = new Set<{ chatId: string; stop: () => void }>()
  /** The runs of the last list that a host sent. */
  let lastRuns: AgentRunList['runs'] = []
  /** Every host that went away since the last list. A host can crash before it sends one. */
  const goneSinceList = new Set<HostProcesses>()
  /** The run of each Accept without an answer. The last list can be older than such an Accept. */
  const openAccepts = new Set<{ runId: string }>()

  const createChannel =
    options.createChannel ??
    (() => {
      const channel = new MessageChannelMain()
      return { port1: channel.port1, port2: channel.port2 }
    })

  function rejectPending(error: Error): void {
    for (const waiter of pending.values()) {
      waiter.reject(error)
    }
    pending.clear()
    lateOpens.forEach((finish) => finish(null))
    lateOpens.clear()
  }

  function publishChat(payload: ChatEvent): void {
    const { chatId, event } = payload
    if (event.type === 'session.started') {
      chatTurns.set(chatId, event.sessionId)
      knownChats.set(chatId, event.sessionId)
    } else if (event.type === 'chat.released') {
      knownChats.delete(chatId)
    } else if (event.type === 'session.ended') {
      chatTurns.delete(chatId)
    }
    for (const listener of chatListeners) {
      listener(payload)
    }
  }

  /** A host that exits cannot report the end of its turns, and the chat would wait for it forever. */
  function endChatTurns(): void {
    for (const [chatId, sessionId] of [...chatTurns]) {
      publishChat({
        chatId,
        event: {
          type: 'session.ended',
          sessionId,
          reason: 'error',
          error: 'The host stopped before the turn finished. The edits so far are in the run list.'
        }
      })
    }
  }

  /** The next host knows none of these chats, but the window still shows their messages. */
  function noteForgottenChats(): void {
    for (const [chatId, sessionId] of knownChats) {
      publishChat({ chatId, event: { type: 'warning', sessionId, message: CHAT_FORGOTTEN } })
    }
    knownChats.clear()
  }

  /** A host lists the runs of all projects, first when it starts and then after each change. */
  function takeRuns(runs: AgentRunList['runs']): void {
    lastRuns = runs
    // The first list only has runs from before that host, also one that an earlier host could not report any more.
    goneSinceList.forEach((gone) => runs.forEach(({ id }) => gone.runs.add(id)))
    goneSinceList.clear()
  }

  function handleHostMessage(message: unknown): void {
    if (!message || typeof message !== 'object') {
      return
    }

    const envelope = message as Record<string, unknown>
    if (envelope.type === HOST_MESSAGE.event) {
      const event = envelope.event as HostEvent | undefined
      if (event?.type === 'heartbeat' && isHeartbeatPayload(event.payload)) {
        for (const listener of heartbeatListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'project.changed' && isProjectChangedEvent(event.payload)) {
        for (const listener of changedListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'graph.opening') {
        for (const listener of graphOpeningListeners) {
          listener()
        }
      }
      if (event?.type === 'graph.updated' && isGraphSnapshot(event.payload)) {
        for (const listener of graphUpdatedListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'graph.failed' && isGraphFailedEvent(event.payload)) {
        for (const listener of graphFailedListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'briefs.updated' && isBriefSnapshot(event.payload)) {
        for (const listener of briefsUpdatedListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'agent-run.updated' && isAgentRunList(event.payload)) {
        takeRuns(event.payload.runs)
        for (const listener of agentRunListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'chat.event' && isChatEvent(event.payload)) {
        publishChat(event.payload)
      }
      if (event?.type === 'chat.setup-wanted') {
        void answerSetup(event.payload)
      }
      return
    }

    if (typeof envelope.id === 'string') {
      const answer = envelope as HostResponse
      if ((answer.type === 'project.opened' || answer.type === 'project.state') && answer.root && answer.canonicalRoot) {
        openedFolders.set(answer.root, answer.canonicalRoot)
      }
      if (answer.type === 'agent-run.state') {
        takeRuns(answer.runs)
      }
      const waiter = pending.get(envelope.id)
      if (waiter) {
        pending.delete(envelope.id)
        waiter.resolve(envelope as HostResponse)
        return
      }
      const finishLateOpen = lateOpens.get(envelope.id)
      if (finishLateOpen) {
        lateOpens.delete(envelope.id)
        const response = envelope as HostResponse
        // The Host answers opens in order, so a late reply never replaces a newer open.
        if (response.type === 'project.opened') {
          openRoot = response.root
          finishLateOpen(response.root)
        } else {
          finishLateOpen(null)
        }
      }
    }
  }

  /** What a host started, as it is known now. The exit of the host can be reported while its processes are ended. */
  function targetOf({ tag, host, agents, exitedAt }: HostProcesses): ProcessTarget {
    const exited = exitedAt !== undefined
    // The host is a child of this process, which holds it until its exit is reported.
    const roots: ProcessRoot[] = host ? [{ ...host, ended: exited, held: !exited }] : []
    return {
      // The host saw when an agent ended before it. Nobody saw the end of the others, so the exit of the host counts.
      roots: [...roots, ...agents].map((root) => ({ ...root, oursUntil: root.oursUntil ?? exitedAt })),
      tags: [`${HOST_TAG}=${tag}`]
    }
  }

  /**
   * An agent runs on when its host is gone, so it is ended here. After the first try, other programs can have the
   * numbers of its processes, so each `later` one only ends what surely belongs to an agent.
   */
  async function endLeftovers({ tree }: HostProcesses, timeoutMs: number, later = false): Promise<EndResult> {
    if (!tree) {
      return 'gone'
    }
    const result = await tree.end(timeoutMs, { later }).catch((): EndResult => 'unknown')
    if (result !== 'gone') {
      console.error('Carbonide could not confirm that every agent of the last host has ended.')
    }
    return result
  }

  /** Each look has more time than the last one, for a computer that is slow to list its processes. */
  function noteWriters(left: HostProcesses, gone: boolean, lastMs: number): void {
    if (gone) {
      oldWriters.delete(left)
    } else {
      oldWriters.set(left, Math.min(lastMs * 2, LONGEST_LIST_MS))
    }
  }

  /** Tries again to end the agents of earlier hosts. */
  function endOldWriters(): Promise<void> {
    checkingWriters ??= Promise.all(
      [...oldWriters].map(async ([left, timeoutMs]) => {
        const result = await endLeftovers(left, timeoutMs, true)
        // Without a process list, the end of the processes that are known by number has to do.
        const gone = result === 'gone' || (result === 'unknown' && left.tree?.left().length === 0)
        noteWriters(left, gone, timeoutMs)
      })
    ).then(() => {
      checkingWriters = null
    })
    return checkingWriters
  }

  /** Finds out that old agents are gone while no other program has their numbers yet. */
  async function watchOldWriters(): Promise<void> {
    writerWatch += 1
    const watch = writerWatch
    for (const pause of WRITER_LOOK_PAUSES_MS) {
      if (oldWriters.size === 0) {
        return
      }
      await new Promise((resolve) => setTimeout(resolve, pause))
      if (stopped || watch !== writerWatch) {
        return
      }
      await endOldWriters()
    }
  }

  /** The earlier hosts whose agents can still write in the folder of this run. */
  function writersIn(runId: string): HostProcesses[] {
    return [...oldWriters.keys()].filter(({ runs }) => runs.has(runId))
  }

  /** The same for a message. One without a run, or with a finished or removed one, starts a new run. */
  function writersBefore({ runId }: ChatSendRequest): HostProcesses[] {
    const goesOn = lastRuns.some(({ id, settled }) => id === runId && settled === null)
    return runId !== undefined && goesOn ? writersIn(runId) : []
  }

  /** Looks for the agents in the way, and resolves with the hosts whose agents can still write. */
  async function writersLeft(inTheWay: () => HostProcesses[]): Promise<HostProcesses[]> {
    do {
      // After a crash it is only known who can still write once the processes were looked for.
      await restarting
      if (inTheWay().length > 0) {
        // A look that takes longer goes on in the background, so the next try can use what it finds.
        await atMost(CRASH_END_MS, endOldWriters())
      }
    } while (restarting)
    return inTheWay()
  }

  function notice(text: string): void {
    for (const listener of noticeListeners) {
      listener(text)
    }
  }

  /**
   * Saves why the host crashed. Resolves with the line for the console, and never fails. The next host waits for this,
   * so a slow folder gets only a short time. The line then names no file, although it can still be written.
   */
  async function reportCrash(code: number, output: HostOutput, fatal: FatalError | null): Promise<string> {
    const at = new Date()
    const memory = options.memoryLines?.()
    await output.finish()
    const text = [...(fatal ? [`${fatal.details}\n\n`] : []), output.text()].join('')
    let path = null as string | null
    if (options.logsDir) {
      const written = writeCrashFile(options.logsDir, { at, code, output: text, memory })
      await atMost(
        CRASH_FILE_WAIT_MS,
        written.then((file) => {
          path = file
        })
      )
    }
    return crashLine(code, fatal?.message ?? output.lastError(), path)
  }

  /** Lets go of a host that is gone or has to go. The window gets no more answers from it. */
  function release(): void {
    child = null
    port = null
    processes.released = true
    processes.runs = new Set(lastRuns.map(({ id }) => id))
    goneSinceList.add(processes)
    rejectPending(new Error(HOST_EXITED))
    endChatTurns()
    noteForgottenChats()
  }

  function restart(restartToken: string): Promise<boolean> {
    if (child && !stopped && restartToken === processes.tag) {
      const [ending, left] = [child, processes]
      release()
      restarting = stopHost(ending, left).then(async (first) => {
        let result = first
        // Closing the app during the rounds below ends these too.
        noteWriters(left, result === 'gone', CRASH_END_MS)
        // Without a process list, the end of the host itself is all that can be known.
        const canStart = (): boolean => result === 'gone' || (result === 'unknown' && left.exitedAt !== undefined)
        if (!canStart() && !stopped) {
          notice(RESTART_WAITS)
        }
        // Each round has more time, for a computer that is slow to list its processes.
        for (let round = CRASH_END_MS; !canStart() && !stopped; round = Math.min(round * 2, LONGEST_LIST_MS)) {
          await new Promise((resolve) => setTimeout(resolve, RESTART_PAUSE_MS))
          result = await endLeftovers(left, round, true)
        }
        if (result === 'unknown' && !stopped) {
          notice(RESTART_UNSURE)
        }
        noteWriters(left, result === 'gone', CRASH_END_MS)
        startNext()
      })
      askedRestart = { token: restartToken, work: restarting }
      return restarting.then(() => !stopped)
    }
    // The same question can be confirmed twice while its restart runs.
    const isAsked = askedRestart?.token === restartToken && askedRestart.work === restarting
    return (restarting ?? Promise.resolve()).then(() => isAsked && !stopped)
  }

  function startNext(): void {
    restarting = null
    if (stopped) {
      return
    }
    spawn()
    void watchOldWriters()
    const root = openRoot
    if (root) {
      void openProject(root).catch(() => {
        // openProject already syncs openRoot with the host when it can.
      })
    }
  }

  function spawn(): void {
    const tag = randomUUID()
    const nextChild = options.fork(tag)
    const started: HostProcesses = { tag, host: null, agents: [], runs: new Set(), released: false, tree: null }
    started.tree = options.processTree?.(() => targetOf(started)) ?? null
    processes = started
    const output = readHostOutput(nextChild)
    options.onOutput?.(nextChild.stdout)
    let fatal: FatalError | null = null
    // Comes before the exit. Without a listener it would be an uncaught error in this process.
    nextChild.on('error', (_type, location, report) => {
      fatal = readFatalError(location, report)
    })
    nextChild.on('message', (message) => {
      const report = message as { type?: unknown; host?: unknown; agents?: unknown } | null | undefined
      if (report?.type === HOST_MESSAGE.processes && isProcessRoot(report.host) && Array.isArray(report.agents)) {
        started.host = report.host
        started.agents = report.agents.filter(isProcessRoot)
      }
    })
    const channel = createChannel()
    child = nextChild
    port = channel.port2
    port.on('message', (event) => {
      // A released host can still end its turns, but the window has already been told that they ended. A host that stops
      // because the app closes is not released, so the window still gets the last output and the end of its turns.
      if (processes === started && !started.released) {
        handleHostMessage(event.data)
      }
    })
    port.start()
    nextChild.postMessage({ type: 'carbonide.host.port' }, [channel.port1])
    nextChild.on('exit', (code) => {
      started.exitedAt = Date.now()
      // A stop that was asked for has already let go of the child.
      if (child !== nextChild) {
        return
      }
      const reported = reportCrash(code, output, fatal)
      release()
      if (started.tree) {
        // The next host lets the user accept and discard these runs, so no agent may still write in them. When that is
        // not certain, both are refused until it is. An app that closes now also waits for the crash file.
        restarting = Promise.all([endLeftovers(started, CRASH_END_MS), reported]).then(([result]) => {
          noteWriters(started, result === 'gone', CRASH_END_MS)
          startNext()
        })
      } else {
        startNext()
      }
      void Promise.all([reported, restarting]).then(([line]) => {
        if (!stopped) {
          notice(line)
        }
      })
    })
  }

  /** Returns what is known about the end of the host and of everything that it started. */
  async function stopHost(ending: HostChild, left: HostProcesses): Promise<EndResult> {
    // The host ends the agents first. If it then hangs before it reports what is left, nothing connects that to an agent
    // any more, so it is looked for while the agents still run.
    const deadline = Date.now() + HOST_STOP_TIMEOUT_MS
    const remembered = atMost(HOST_STOP_TIMEOUT_MS, left.tree?.remember().catch(() => undefined) ?? Promise.resolve())
    let hasExited = false
    const exited = new Promise<number>((resolve) => {
      ending.on('exit', (exitCode) => {
        hasExited = true
        resolve(exitCode)
      })
    })
    if (process.platform === 'darwin') {
      // `ps` reads the processes one after the other there, so an agent that ends in the meantime can be missing in the
      // list. The host is therefore only told once the list is complete. Both have to fit into the same time.
      await Promise.race([remembered, exited])
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      const timeLeft = deadline - Date.now()
      if (timeLeft > 0) {
        timer = setTimeout(() => resolve(null), timeLeft)
      } else {
        resolve(null)
      }
    })
    if (!hasExited) {
      ending.postMessage({ type: HOST_MESSAGE.shutdown })
    }
    const code = await Promise.race([exited, late])
    clearTimeout(timer)
    if (code !== 0) {
      await remembered
    }
    // A host exits with 0 only when it saw that all of its processes are gone.
    const result = code === 0 ? 'gone' : await endLeftovers(left, LEFTOVER_END_MS)
    if (code === null) {
      ending.kill()
    }
    return result
  }

  /** Waits for the work, but not longer than this. The work itself goes on. */
  async function atMost(limitMs: number, work: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, limitMs)
    })
    await Promise.race([work, limit])
    clearTimeout(timer)
  }

  function timeoutFor(type: HostRequest['type']): number | null {
    if (type === 'project.open' || type === 'graph.get' || type === 'graph.parts') {
      return GRAPH_TIMEOUT_MS
    }
    if (
      type.startsWith('agent-run.') ||
      type.startsWith('chat.') ||
      type.startsWith('skills.') ||
      type.startsWith('search.') ||
      type === 'briefs.confirm' ||
      type === 'project.close' ||
      type === 'workspace'
    ) {
      // The host carries on with these however long they take, so a timeout would report a failure that is not one.
      // The request still ends when the host exits.
      return null
    }
    // Listing the agents starts each vendor's own program.
    return type === 'adapter.list' ? GRAPH_TIMEOUT_MS : REQUEST_TIMEOUT_MS
  }

  function request(payload: HostRequest, timeoutMs = timeoutFor(payload.type)): Promise<HostResponse> {
    if (!port) {
      return restarting
        ? restarting.then(() => request(payload, timeoutMs))
        : Promise.reject(new Error('Host process is not running'))
    }

    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              pending.delete(payload.id)
              reject(new Error('Host request timed out'))
            }, timeoutMs)

      pending.set(payload.id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        }
      })

      port?.postMessage({ type: HOST_MESSAGE.request, request: payload })
    })
  }

  async function readProject(timeoutMs?: number): Promise<ProjectSnapshot> {
    const response = await request({ id: randomUUID(), type: 'project.get' }, timeoutMs)
    return response.type === 'project.state'
      ? { root: response.root, folder: response.folder, branch: response.branch }
      : { root: null }
  }

  async function requestChat(payload: Extract<HostRequest, { type: `chat.${string}` }>): Promise<ChatSendResult> {
    const response = await request(payload)
    return response.type === 'chat.done' ? response.result : { ok: false, error: 'The host could not answer the chat.' }
  }

  /** Sends a message. When the host exits before it answers, the agent could have the message by then. */
  async function deliverChat(work: Promise<ChatSendResult>): Promise<ChatSendResult> {
    try {
      return await work
    } catch (error) {
      if (error instanceof Error && error.message === HOST_EXITED) {
        return { ok: false, error: HOST_EXITED, unknown: true }
      }
      throw error
    }
  }

  /** Until the host answers, the work has no session here that a closing window could stop. */
  async function whileStarting(chatId: string, work: () => Promise<ChatSendResult>): Promise<ChatSendResult> {
    startingChats.set(chatId, (startingChats.get(chatId) ?? 0) + 1)
    try {
      return await work()
    } finally {
      const left = (startingChats.get(chatId) ?? 1) - 1
      if (left > 0) {
        startingChats.set(chatId, left)
      } else {
        startingChats.delete(chatId)
      }
    }
  }

  /**
   * A message that goes on in an existing run must not put a second agent next to an old one. During a restart every
   * message waits here, so that a stop can take it back at once.
   */
  async function sendMessage(chat: ChatSendRequest): Promise<ChatSendResult> {
    if (restarting || writersBefore(chat).length > 0) {
      const held = { chatId: chat.chatId, stop: (): void => undefined }
      const stop = new Promise<HostProcesses[]>((resolve) => {
        held.stop = () => resolve([])
      })
      heldMessages.add(held)
      const writers = await Promise.race([stop, writersLeft(() => writersBefore(chat))])
      if (!heldMessages.delete(held)) {
        return { ok: false, error: STOPPED }
      }
      if (writers.length > 0) {
        return { ok: false, error: oldAgentWrites(writers, 'the message was not sent') }
      }
    }
    return deliverChat(requestChat({ ...chat, id: randomUUID(), type: 'chat.send' }))
  }

  async function changeSkills(payload: SkillsHostRequest): Promise<SkillsResult> {
    const response = await request({ ...payload, id: randomUUID() })
    return response.type === 'skills.done'
      ? response.result
      : { ok: false, changed: [], error: 'The host could not change the files.' }
  }

  async function sendChat(
    chat: ChatSendRequest,
    setup?: () => Promise<Partial<ChatSendRequest>>
  ): Promise<ChatSendResult> {
    if (!setup) {
      return sendMessage(chat)
    }
    const waiting = { chatId: chat.chatId, stopped: false }
    settingUp.add(waiting)
    let added: Partial<ChatSendRequest>
    try {
      added = await setup()
    } finally {
      settingUp.delete(waiting)
    }
    // The look for old agents comes after the setup, because the host can also crash while the setup is read.
    return waiting.stopped ? { ok: false, error: STOPPED } : sendMessage({ ...chat, ...added })
  }

  /** Always answers, because a chat in the host waits for it. */
  async function answerSetup({ id, root }: { id: string; root: string }): Promise<void> {
    let setup: ChatSetup | null = null
    try {
      setup = (await readChatSetup?.(root)) ?? null
    } catch {
      // The host goes on with the settings of the last message.
    }
    await request({ id, type: 'chat.setup', setup }).catch(() => {
      // The host is gone, and its chats with it.
    })
  }

  async function stopChat(chatId: string): Promise<ChatResult> {
    const waiting = [...settingUp].filter((send) => send.chatId === chatId)
    for (const send of waiting) {
      send.stopped = true
    }
    const held = [...heldMessages].filter((message) => message.chatId === chatId)
    for (const message of held) {
      heldMessages.delete(message)
      message.stop()
    }
    // The host knows nothing about these, so it would say that no turn is running.
    const unsent = waiting.length + held.length
    if (unsent > 0 && unsent === startingChats.get(chatId) && !chatTurns.has(chatId)) {
      return { ok: true }
    }
    const result = await requestChat({ id: randomUUID(), type: 'chat.stop', chatId })
    return held.length > 0 ? { ok: true } : result
  }

  async function listAgentRuns(): Promise<AgentRunList> {
    const response = await request({ id: randomUUID(), type: 'agent-run.list' })
    return { runs: response.type === 'agent-run.state' ? response.runs : [] }
  }

  /**
   * Accept and Discard are saved before they change anything, and a restarted host finishes them. So when the
   * host exits before it answers, its new run list says what happened.
   */
  async function settleAgentRun(
    work:
      | { type: 'agent-run.accept' }
      | { type: 'agent-run.discard'; copyQuestionShown: boolean; discardToken?: string },
    runId: string
  ): Promise<AgentRunActionResult> {
    const action = work.type === 'agent-run.accept' ? 'accept' : 'discard'
    if (restarting || writersIn(runId).length > 0) {
      const writers = await writersLeft(() => writersIn(runId))
      if (writers.length > 0) {
        return { ok: false, error: oldAgentWrites(writers, 'nothing was changed') }
      }
    }
    try {
      const response = await request({ ...work, id: randomUUID(), runId })
      if (response.type === 'agent-run.accepted') {
        return { ok: true, run: response.run }
      }
      if (response.type === 'agent-run.discarded') {
        return { ok: true, run: null }
      }
      if (response.type === 'agent-run.rejected') {
        const { error, asksAboutCopy, asksToRestart, discardToken } = response
        return {
          ok: false,
          error,
          ...(asksAboutCopy ? { asksAboutCopy: true } : {}),
          ...(asksToRestart ? { restartToken: processes.tag } : {}),
          ...(discardToken ? { discardToken } : {})
        }
      }
      return { ok: false, error: `The host could not ${action} the agent run.` }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== HOST_EXITED) {
        throw error
      }
    }
    // The new host has not sent a list yet, so this is what was known before the exit.
    const lastRun = lastRuns.find((entry) => entry.id === runId)
    const wasSettled = lastRun?.settled === 'accepted' || lastRun?.settled === 'discarded'
    const noAcceptStarted =
      lastRun?.acceptStarted === false && ![...openAccepts].some((accept) => accept.runId === runId)
    for (let tries = 0; tries < HOST_RESTART_TRIES && !stopped; tries += 1) {
      let response: HostResponse
      try {
        response = await request({ id: randomUUID(), type: 'agent-run.list' })
      } catch {
        continue
      }
      if (response.type !== 'agent-run.state') {
        break
      }
      const run = response.runs.find((entry) => entry.id === runId)
      if (!run && (response.unreadable === null || response.unreadable.includes(runId))) {
        return {
          ok: false,
          error: `The host restarted and could not read this run, so it is not known if the ${action} finished. Check the project, and restart Carbonide to try again.`
        }
      }
      if (!run) {
        // The new host can also have finished an Accept of this run, and the edits are then in the project.
        // When the run was already settled, only its removal was left, so nothing is unknown.
        return action === 'accept' || wasSettled || noAcceptStarted
          ? { ok: true, run: null }
          : { ok: false, error: RUN_NOT_AVAILABLE }
      }
      if (action === 'discard' && run.settled === 'accepted') {
        const next =
          run.backups.length === 0
            ? run.refsKept && !run.copyLeft
              ? 'Choose Dismiss to remove it from the list.'
              : 'Choose Remove copy to remove the isolated copy.'
            : `Choose ${run.copyKept ? 'Remove copy' : 'Dismiss'} to remove it from the list. This keeps the backups.`
        return { ok: false, error: `The edits of this run were already applied, so it was not discarded. ${next}` }
      }
      if (run.settled === (action === 'accept' ? 'accepted' : 'discarded')) {
        // A copy with newer edits is kept on purpose, and the run list says so.
        if (!run.copyLeft || run.copyKept) {
          return { ok: true, run }
        }
        const done = action === 'accept' ? 'The edits were applied' : 'This run was discarded'
        const retry =
          action === 'accept' && run.backups.length > 0
            ? 'Choose Dismiss to try again. This keeps the backups.'
            : 'Choose Remove copy to try again.'
        return { ok: false, error: `${done}, but the isolated copy could not be removed. ${retry}` }
      }
      if (action === 'accept' && run.acceptUnreadable) {
        return {
          ok: false,
          error:
            'The host restarted before it finished this accept, and the saved state of the Accept cannot be read. The open project can have some of the edits already. The message on the run says what to do next.'
        }
      }
      return {
        ok: false,
        error: `The host restarted before it finished this ${action}. The run is still here, so you can choose ${action === 'accept' ? 'Accept' : 'Discard'} again.`
      }
    }
    return {
      ok: false,
      error: `The host stopped before it finished this ${action}. It continues when the host starts again. Check the run list before you try again.`
    }
  }

  async function openProject(
    path: string,
    onTimeout?: (late: Promise<string | null>) => void
  ): Promise<HostOpenResult> {
    // A restart can take longer than an open may, so the deadline only counts from when a host can get the request.
    while (restarting) {
      await restarting
    }
    const id = randomUUID()
    try {
      const response = await request({
        id,
        type: 'project.open',
        path,
        deadline: Date.now() + GRAPH_TIMEOUT_MS
      })
      if (response.type === 'project.opened') {
        openRoot = response.root
        return { ok: true, root: response.root, folder: response.folder }
      }
      if (response.type === 'project.rejected') {
        try {
          openRoot = (await readProject()).root
        } catch {
          // Keep the remembered root if the host cannot say what is still open.
        }
        return response.code
          ? { ok: false, error: response.error, code: response.code }
          : { ok: false, error: response.error }
      }
      return { ok: false, error: 'Host could not open the project' }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'Host request timed out') {
        throw error
      }
      onTimeout?.(new Promise((resolve) => lateOpens.set(id, resolve)))
      try {
        openRoot = (await readProject()).root
      } catch {
        // Keep the remembered root if the follow-up lookup also fails.
      }
      throw error
    }
  }

  async function closeProject(): Promise<void> {
    const response = await request({ id: randomUUID(), type: 'project.close' })
    if (response.type !== 'project.closed') {
      throw new Error('The host gave an unexpected answer.')
    }
    openRoot = null
  }

  return {
    start: () => {
      stopped = false
      if (!child && !restarting) {
        spawn()
      }
    },
    stop: () => {
      if (stopped) {
        return stopping
      }
      stopped = true
      const ending = child
      child = null
      port = null
      rejectPending(new Error('Host process stopped'))
      // A look that runs already can take longer than the app has now, so each tree gets another one.
      const old = [...oldWriters.keys()].map((left) => endLeftovers(left, CLOSE_LIMIT_MS, true))
      stopping = Promise.all([
        ending ? stopHost(ending, processes) : undefined,
        // A later round of a restart can take longer than closing the app may take.
        atMost(CLOSE_LIMIT_MS, Promise.all([restarting, ...old]))
      ]).then(() => undefined)
      return stopping
    },
    restart,
    heartbeat: async () => {
      const response = await request({ id: randomUUID(), type: 'heartbeat' })
      if (response.type !== 'heartbeat') {
        throw new Error('Host heartbeat returned an unexpected response')
      }
      return response.payload
    },
    openProject,
    closeProject,
    getProject: readProject,
    openedFolder: (root) => openedFolders.get(root) ?? null,
    onHeartbeat: (listener) => {
      heartbeatListeners.add(listener)
    },
    onNotice: (listener) => {
      noticeListeners.add(listener)
    },
    onProjectChanged: (listener) => {
      changedListeners.add(listener)
    },
    getGraph: async () => {
      const response = await request({ id: randomUUID(), type: 'graph.get' })
      return response.type === 'graph.state' ? response.snapshot : null
    },
    getPageParts: async (page) => {
      const response = await request({ id: randomUUID(), type: 'graph.parts', page })
      return response.type === 'graph.parts' ? response.answer : null
    },
    onGraphOpening: (listener) => {
      graphOpeningListeners.add(listener)
    },
    onGraphUpdated: (listener) => {
      graphUpdatedListeners.add(listener)
    },
    onGraphFailed: (listener) => {
      graphFailedListeners.add(listener)
    },
    getBriefs: async () => {
      const response = await request({ id: randomUUID(), type: 'briefs.get' })
      return response.type === 'briefs.state' && isBriefSnapshot(response.snapshot) ? response.snapshot : null
    },
    confirmBrief: async (root, id, line, revision, hostId) => {
      const brief = { root, node: id, line, revision, hostId }
      const response = await request({ ...brief, id: randomUUID(), type: 'briefs.confirm' })
      return response.type === 'briefs.confirmed'
        ? response.result
        : { ok: false, error: 'The host could not save the brief.' }
    },
    onBriefsUpdated: (listener) => {
      briefsUpdatedListeners.add(listener)
    },
    checkSkills: async (root) => {
      const response = await request({ id: randomUUID(), type: 'skills.check', root })
      return response.type === 'skills.state' ? response.state : { error: SKILLS_CHECK_FAILED }
    },
    addSkills: (root, folder, changes) => changeSkills({ type: 'skills.add', root, folder, changes }),
    removeSkills: (root, folder, changes) => changeSkills({ type: 'skills.remove', root, folder, changes }),
    startAgentRun: async () => {
      const response = await request({ id: randomUUID(), type: 'agent-run.start' })
      if (response.type === 'agent-run.started') {
        return { ok: true, run: response.run }
      }
      if (response.type === 'agent-run.rejected') {
        return { ok: false, error: response.error }
      }
      return { ok: false, error: 'The host could not start the agent run.' }
    },
    stopAgentRun: async (runId) => {
      const response = await request({ id: randomUUID(), type: 'agent-run.stop', runId })
      if (response.type === 'agent-run.updated') {
        return { ok: true, run: response.run }
      }
      if (response.type === 'agent-run.rejected') {
        const { error, asksToRestart } = response
        return { ok: false, error, ...(asksToRestart ? { restartToken: processes.tag } : {}) }
      }
      return { ok: false, error: 'The host could not stop the agent run.' }
    },
    listAgentRuns,
    acceptAgentRun: async (runId) => {
      const accept = { runId }
      openAccepts.add(accept)
      try {
        return await settleAgentRun({ type: 'agent-run.accept' }, runId)
      } finally {
        openAccepts.delete(accept)
      }
    },
    discardAgentRun: (runId, copyQuestionShown = false, discardToken) =>
      settleAgentRun({ type: 'agent-run.discard', copyQuestionShown, discardToken }, runId),
    onAgentRunsUpdated: (listener) => {
      agentRunListeners.add(listener)
    },
    chatOptions: async () => {
      const response = await request({ id: randomUUID(), type: 'chat.options' })
      const adapters = response.type === 'chat.options' ? response.adapters.filter(isAdapterDescriptor) : []
      // The test agent is not a vendor, so nobody can choose it.
      return adapters.filter(({ provider }) => isVendorProvider(provider))
    },
    signIn: async (provider) => {
      const unanswered: AgentResult = { ok: false, error: 'The background process stopped during the sign-in. Try again.' }
      const response = await request({ id: randomUUID(), type: 'chat.sign-in', provider }).catch(() => null)
      return response?.type === 'chat.signed-in' ? response.result : unanswered
    },
    cancelSignIn: async (provider) => {
      // A host that is gone has no sign-in left.
      await request({ id: randomUUID(), type: 'chat.cancel-sign-in', provider }).catch(() => undefined)
    },
    chatLimits: async ({ provider, model }) => {
      const response = await request({ id: randomUUID(), type: 'chat.limits', provider, model })
      return response.type === 'chat.limits' ? response.windows : []
    },
    sendChat: (chat, setup) => whileStarting(chat.chatId, () => sendChat(chat, setup)),
    steerChat: (chat) => deliverChat(requestChat({ ...chat, id: randomUUID(), type: 'chat.steer' })),
    controlChat: (chat) =>
      whileStarting(chat.chatId, () => requestChat({ ...chat, id: randomUUID(), type: 'chat.control' })),
    getChatCatalog: async (root) => {
      const response = await request({ id: randomUUID(), type: 'chat.catalog', root })
      if (response.type !== 'chat.cataloged') {
        throw new Error(
          response.type === 'chat.catalog-rejected' ? response.error : 'The host could not read the files and skills.'
        )
      }
      return response.catalog
    },
    getProjectFolder: async ({ root, folder, limit }) => {
      const response = await request({ id: randomUUID(), type: 'chat.folder', root, folder, limit })
      if (response.type !== 'chat.folder') {
        throw new Error(
          response.type === 'chat.catalog-rejected' ? response.error : 'The host could not read the folder.'
        )
      }
      return response.listing
    },
    listAgents: async () => {
      const response = await request({ id: randomUUID(), type: 'adapter.list' })
      return response.type === 'adapter.listed' ? response.adapters : []
    },
    stopChat,
    stopAllChats: () => {
      for (const chatId of new Set([...startingChats.keys(), ...chatTurns.keys()])) {
        stopChat(chatId).catch(() => {
          // A host that is gone has no turn left to stop.
        })
      }
    },
    answerChat: (answer) => requestChat({ ...answer, id: randomUUID(), type: 'chat.answer' }),
    useChatApp: async (wish) => {
      const response = await request({ ...wish, id: randomUUID(), type: 'chat.app' })
      return response.type === 'chat.app-done'
        ? response.result
        : { ok: false, error: 'The host could not answer the app.' }
    },
    chatAgent: async (chatId) => {
      const response = await request({ id: randomUUID(), type: 'chat.agent', chatId })
      return response.type === 'chat.agent'
        ? response.result
        : { ok: false, error: 'The host could not check the agents.' }
    },
    rewindChat: async (rewind) => {
      // Without the files, a rewind changes nothing in the folder of the run.
      const runId = rewind.revertFiles ? rewind.runId : undefined
      if (runId !== undefined && (restarting || writersIn(runId).length > 0)) {
        const writers = await writersLeft(() => writersIn(runId))
        if (writers.length > 0) {
          return { ok: false, error: oldAgentWrites(writers, 'nothing was changed') }
        }
      }
      const response = await request({ ...rewind, id: randomUUID(), type: 'chat.rewind' })
      return response.type === 'chat.rewound'
        ? response.result
        : { ok: false, error: 'The host could not rewind the chat.' }
    },
    workspace: async (call) => {
      const response = await request({ id: randomUUID(), type: 'workspace', call })
      return response.type === 'workspace' ? response.result : { ok: false, error: 'The host could not read the files.' }
    },
    findText: async ({ root, text, matchCase, wholeWord }) => {
      const response = await request({ id: randomUUID(), type: 'search.find', root, text, matchCase, wholeWord })
      return response.type === 'search.done'
        ? response.result
        : { ok: false, canceled: false, error: 'The host could not search the project.' }
    },
    cancelSearch: async () => {
      await request({ id: randomUUID(), type: 'search.cancel' })
    },
    onChatEvent: (listener) => {
      chatListeners.add(listener)
    },
    provideChatSetup: (read) => {
      readChatSetup = read
    }
  }
}

export function forkUtilityHost(
  modulePath: string,
  runsDir?: string,
  env: NodeJS.ProcessEnv = process.env
): UtilityProcess {
  return utilityProcess.fork(modulePath, [], {
    serviceName: 'Carbonide Host',
    stdio: 'pipe',
    env: runsDir ? { ...env, CARBONIDE_AGENT_RUNS_DIR: runsDir } : env
  })
}
