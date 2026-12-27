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
import { isVendorProvider } from '../shared/adapters'
import { RUN_NOT_AVAILABLE } from '../shared/agent-runs'
import type { ChatRewindRequest, ChatRewindResult, FolderListing } from '../shared/chat'
import type { ChatAppRequest, ChatAppResult } from '../shared/mcp-apps'
import { HOST_TAG, type EndResult, type ProcessRoot, type ProcessTarget } from '../host/process-tree'
import { CRASH_END_MS, HOST_STOP_TIMEOUT_MS, LEFTOVER_END_MS } from '../host/stop-times'
import {
  SKILLS_CHECK_FAILED,
  type SkillApproval,
  type SkillsHostRequest,
  type SkillsRefusal,
  type SkillsResult,
  type SkillsState
} from '../shared/skills'
import type { WorkspaceCall, WorkspaceResult } from '../shared/workspace'

export type HostChild = {
  postMessage: (message: unknown, transfer?: MessagePortMain[]) => void
  on: {
    (event: 'exit', listener: (code: number) => void): unknown
    (event: 'message', listener: (message: unknown) => void): unknown
  }
  kill: () => boolean
}

export type HostOpenResult =
  | { ok: true; root: string; folder?: ProjectSnapshot['folder'] }
  | { ok: false; error: string; code?: string }

export type HostRuntime = {
  start: () => void
  /** Asks the host to end its agents and exit, and kills it and them if it does not. Resolves after that. */
  stop: () => Promise<void>
  heartbeat: () => Promise<HeartbeatPayload>
  /** `onLateOpen` runs if the Host finishes this open after the request timed out. */
  openProject: (
    path: string,
    onLateOpen?: (root: string) => void
  ) => Promise<HostOpenResult>
  getProject: () => Promise<ProjectSnapshot>
  /** Where the path led when the host last opened it as a project. Null when the host did not open it. */
  openedFolder: (root: string) => string | null
  onHeartbeat: (listener: (payload: HeartbeatPayload) => void) => void
  onProjectChanged: (listener: (event: ProjectChangedEvent) => void) => void
  getGraph: () => Promise<GraphSnapshot | null>
  onGraphUpdated: (listener: (snapshot: GraphSnapshot) => void) => void
  onGraphFailed: (listener: (event: GraphFailedEvent) => void) => void
  getBriefs: () => Promise<BriefSnapshot | null>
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
  onChatEvent: (listener: (event: ChatEvent) => void) => void
  /** `read` gives the settings to work that the host starts without a message, such as a child thread. */
  provideChatSetup: (read: (root: string) => Promise<ChatSetup>) => void
}

type Pending = {
  resolve: (value: HostResponse) => void
  reject: (error: Error) => void
}

const REQUEST_TIMEOUT_MS = 5000
const GRAPH_TIMEOUT_MS = 30000
const HOST_EXITED = 'Host process exited'
const CHAT_FORGOTTEN =
  'The host restarted, so the next message starts a new agent session. The agent gets the earlier messages as text and goes on with the edits that were not accepted or discarded.'
const STOPPED = 'The turn was stopped before the agent started.'
const HOST_RESTART_TRIES = 3

/** What a host started, as it last reported it. */
type HostProcesses = {
  tag: string
  host: ProcessRoot | null
  agents: ProcessRoot[]
  /** The exit of the host was reported. */
  exited: boolean
}

function isProcessRoot(value: unknown): value is ProcessRoot {
  const root = value as ProcessRoot | null | undefined
  return typeof root?.pid === 'number' && typeof root.startedAt === 'number'
}

export function createHostRuntime(options: {
  /** The tag goes into the environment of the host, and everything that the host starts gets it from there. */
  fork: (tag: string) => HostChild
  createChannel?: () => { port1: MessagePortMain; port2: MessagePortMain }
  /** Kills the agents that a host left behind when it crashed or did not stop in time. */
  endProcesses?: (target: ProcessTarget, timeoutMs: number) => Promise<EndResult>
}): HostRuntime {
  let child: HostChild | null = null
  let port: MessagePortMain | null = null
  let stopped = false
  let stopping: Promise<void> = Promise.resolve()
  /** Set after a crash, while the agents of the last host are ended and before the next host starts. */
  let restarting: Promise<void> | null = null
  let processes: HostProcesses = { tag: '', host: null, agents: [], exited: false }
  let openRoot: string | null = null
  /** Where each opened path led at that time, by path. */
  const openedFolders = new Map<string, string>()
  const pending = new Map<string, Pending>()
  /** Opens that timed out here but that the Host may still finish, by request id. */
  const lateOpens = new Map<string, (root: string) => void>()
  const heartbeatListeners = new Set<(payload: HeartbeatPayload) => void>()
  const changedListeners = new Set<(event: ProjectChangedEvent) => void>()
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
  /** The runs of the last list that a host sent. */
  let lastRuns: AgentRunList['runs'] = []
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
        lastRuns = event.payload.runs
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
        lastRuns = answer.runs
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
        }
      }
    }
  }

  /** An agent runs on when its host is gone, so it is ended here. */
  async function endLeftovers(left: HostProcesses, timeoutMs: number): Promise<void> {
    if (!options.endProcesses) {
      return
    }
    // The host is a child of this process, which holds it until its exit is reported. That can happen during the call.
    const host = left.host
      ? [
          {
            ...left.host,
            get ended() {
              return left.exited
            },
            get held() {
              return !left.exited
            }
          }
        ]
      : []
    const target = { roots: [...host, ...left.agents], tags: [`${HOST_TAG}=${left.tag}`] }
    const result = await options.endProcesses(target, timeoutMs).catch((): EndResult => 'unknown')
    if (result !== 'gone') {
      console.error('Carbonide could not confirm that every agent of the last host has ended.')
    }
  }

  function restart(): void {
    if (stopped) {
      return
    }
    spawn()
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
    const started: HostProcesses = { tag, host: null, agents: [], exited: false }
    processes = started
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
      handleHostMessage(event.data)
    })
    port.start()
    nextChild.postMessage({ type: 'carbonide.host.port' }, [channel.port1])
    nextChild.on('exit', () => {
      started.exited = true
      if (child !== nextChild) {
        return
      }
      child = null
      port = null
      rejectPending(new Error(HOST_EXITED))
      endChatTurns()
      noteForgottenChats()
      if (!options.endProcesses) {
        restart()
        return
      }
      // The next host lets the user accept and discard these runs, so no agent may still write in them.
      restarting = endLeftovers(started, CRASH_END_MS).then(() => {
        restarting = null
        restart()
      })
    })
  }

  async function stopHost(ending: HostChild, left: HostProcesses): Promise<void> {
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), HOST_STOP_TIMEOUT_MS)
      ending.on('exit', (exitCode) => {
        clearTimeout(timer)
        resolve(exitCode)
      })
      ending.postMessage({ type: HOST_MESSAGE.shutdown })
    })
    // A host exits with 0 only when it saw that all of its processes are gone.
    if (code !== 0) {
      await endLeftovers(left, LEFTOVER_END_MS)
    }
    if (code === null) {
      ending.kill()
    }
  }

  function timeoutFor(type: HostRequest['type']): number | null {
    if (type === 'project.open' || type === 'graph.get') {
      return GRAPH_TIMEOUT_MS
    }
    if (
      type.startsWith('agent-run.') ||
      type.startsWith('chat.') ||
      type.startsWith('skills.') ||
      type === 'workspace'
    ) {
      // The host carries on with these however long they take, so a timeout would report a failure that is not one.
      // The request still ends when the host exits.
      return null
    }
    // Listing the agents starts each vendor's own program.
    return type === 'adapter.list' ? GRAPH_TIMEOUT_MS : REQUEST_TIMEOUT_MS
  }

  function request(payload: HostRequest): Promise<HostResponse> {
    if (!port) {
      return restarting
        ? restarting.then(() => request(payload))
        : Promise.reject(new Error('Host process is not running'))
    }

    return new Promise((resolve, reject) => {
      const timeoutMs = timeoutFor(payload.type)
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

  async function readProject(): Promise<ProjectSnapshot> {
    const response = await request({ id: randomUUID(), type: 'project.get' })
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
    const deliver = (ready: ChatSendRequest): Promise<ChatSendResult> =>
      deliverChat(requestChat({ ...ready, id: randomUUID(), type: 'chat.send' }))
    if (!setup) {
      return deliver(chat)
    }
    const waiting = { chatId: chat.chatId, stopped: false }
    settingUp.add(waiting)
    let added: Partial<ChatSendRequest>
    try {
      added = await setup()
    } finally {
      settingUp.delete(waiting)
    }
    return waiting.stopped ? { ok: false, error: STOPPED } : deliver({ ...chat, ...added })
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
    // The host knows nothing about these, so it would say that no turn is running.
    return waiting.length > 0 && waiting.length === startingChats.get(chatId) && !chatTurns.has(chatId)
      ? { ok: true }
      : requestChat({ id: randomUUID(), type: 'chat.stop', chatId })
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
    try {
      const response = await request({ ...work, id: randomUUID(), runId })
      if (response.type === 'agent-run.accepted') {
        return { ok: true, run: response.run }
      }
      if (response.type === 'agent-run.discarded') {
        return { ok: true, run: null }
      }
      if (response.type === 'agent-run.rejected') {
        const { error, asksAboutCopy, discardToken } = response
        return {
          ok: false,
          error,
          ...(asksAboutCopy ? { asksAboutCopy: true } : {}),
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
            ? 'Choose Remove copy to remove the isolated copy.'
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
    onLateOpen?: (root: string) => void
  ): Promise<HostOpenResult> {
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
      lateOpens.set(id, (root) => onLateOpen?.(root))
      try {
        openRoot = (await readProject()).root
      } catch {
        // Keep the remembered root if the follow-up lookup also fails.
      }
      throw error
    }
  }

  return {
    start: () => {
      stopped = false
      if (!child && !restarting) {
        spawn()
      }
    },
    stop: () => {
      stopped = true
      const ending = child
      child = null
      port = null
      rejectPending(new Error('Host process stopped'))
      if (ending) {
        stopping = stopHost(ending, processes)
      } else if (restarting) {
        stopping = restarting
      }
      return stopping
    },
    heartbeat: async () => {
      const response = await request({ id: randomUUID(), type: 'heartbeat' })
      if (response.type !== 'heartbeat') {
        throw new Error('Host heartbeat returned an unexpected response')
      }
      return response.payload
    },
    openProject,
    getProject: readProject,
    openedFolder: (root) => openedFolders.get(root) ?? null,
    onHeartbeat: (listener) => {
      heartbeatListeners.add(listener)
    },
    onProjectChanged: (listener) => {
      changedListeners.add(listener)
    },
    getGraph: async () => {
      const response = await request({ id: randomUUID(), type: 'graph.get' })
      return response.type === 'graph.state' ? response.snapshot : null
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
        return { ok: false, error: response.error }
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
      const response = await request({ ...rewind, id: randomUUID(), type: 'chat.rewind' })
      return response.type === 'chat.rewound'
        ? response.result
        : { ok: false, error: 'The host could not rewind the chat.' }
    },
    workspace: async (call) => {
      const response = await request({ id: randomUUID(), type: 'workspace', call })
      return response.type === 'workspace' ? response.result : { ok: false, error: 'The host could not read the files.' }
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
