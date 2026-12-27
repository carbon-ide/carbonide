import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import {
  EMPTY_CAPABILITIES,
  capabilityAllows,
  isAbsoluteAdapterCwd,
  isAdapterProvider,
  isPermissionDecision,
  isPermissionMode,
  isVendorProvider,
  mcpHeadersStayPrivate,
  type AdapterAttachment,
  type AdapterControl,
  type AdapterDescriptor,
  type AdapterEvent,
  type AdapterMcpServers,
  type AdapterProvider,
  type AdapterResumeRequest,
  type AdapterRewindResult,
  type AdapterStartRequest,
  type AdapterTurnOptions,
  type AdapterUsageWindow,
  type HiddenSkill,
  type PermissionDecision,
  type PermissionMode
} from '../../shared/adapters'
import { SHUTDOWN_CANCEL_MS } from '../stop-times'
import { createFakeAdapter } from './fake'
import { loadProjectInstructions } from './instructions'
import { detectVendorLogin } from './login'
import {
  UsageLimitError,
  type AdapterSessionContext,
  type AdapterSessionHandle,
  type AgentAdapter,
  type CommandRunner,
  type SteerResult
} from './types'

export type SessionHost = {
  list: () => Promise<AdapterDescriptor[]>
  /** One adapter and its login. Only `refresh` asks again for what it already reported. */
  describe: (provider: AdapterProvider, options?: { refresh?: boolean }) => Promise<AdapterDescriptor>
  /** The usage limits that apply to a model. Empty when the vendor reports none. Starts no turn. */
  usageLimits: (provider: AdapterProvider, model: string | null) => Promise<AdapterUsageWindow[]>
  /** The context window of a model that has not run yet. Undefined when the adapter cannot tell. */
  contextWindow: (provider: AdapterProvider, model: string | null) => number | undefined
  /** Whether the sessions of an adapter take MCP servers. */
  takesMcpServers: (provider: AdapterProvider) => boolean
  /** With a new `sessionId` of its own, the caller can cancel the session while it still starts. */
  start: (
    request: AdapterStartRequest,
    sessionId?: string
  ) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>
  /**
   * Without a `model` the session keeps the one it has. Null goes back to the vendor's default. Without `mcpServers` it
   * keeps its servers, and without `hiddenSkills` it keeps those.
   */
  resume: (
    request: Omit<AdapterResumeRequest, 'model'> & {
      model?: string | null
      mcpServers?: AdapterMcpServers
      hiddenSkills?: HiddenSkill[]
    }
  ) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>
  /** `renewed` replaces the servers of the session that have the same names. */
  control: (
    sessionId: string,
    control: AdapterControl,
    renewed?: AdapterMcpServers
  ) => Promise<{ ok: true } | { ok: false; error: string }>
  /** Starts a turn that compacts, for an adapter that needs one. `control` compacts with every adapter that can. */
  compact: (sessionId: string) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>
  /** Goes back to a checkpoint and restores its files. The rewind in `control` only drops turns. */
  rewind: (
    sessionId: string,
    checkpointId: string
  ) => Promise<({ ok: true } & AdapterRewindResult) | { ok: false; error: string }>
  cancel: (sessionId: string) => { ok: true } | { ok: false; error: string }
  answerPermission: (
    sessionId: string,
    requestId: string,
    decision: PermissionDecision,
    feedback?: string
  ) => { ok: true } | { ok: false; error: string }
  answerQuestion: (
    sessionId: string,
    requestId: string,
    answer: string
  ) => { ok: true } | { ok: false; error: string }
  steer: (
    sessionId: string,
    text: string,
    attachments?: AdapterAttachment[],
    messageId?: string
  ) => Promise<SteerResult>
  onEvent: (listener: (event: AdapterEvent) => void) => void
  noteProjectChanged: (paths: string[]) => void
  startedSessionCount: () => number
  /**
   * Cancels every session and lets a rewind finish. Resolves when all are done, or after a short time if one is not.
   * The host then kills the processes that are left.
   */
  close: () => Promise<void>
  /**
   * Cancels every session that works in one of the folders, and waits for it and for any rewind there to end.
   * Returns false if one is still running after `timeoutMs`. Work from `startedBefore` on is left alone.
   */
  stopSessionsIn: (roots: string[], options: { timeoutMs: number; startedBefore?: number }) => Promise<boolean>
  /** A session, or a rewind, still works in the folder. A cancelled session counts until it has ended. */
  worksIn: (root: string) => boolean
  /** A session in the folder works inside this process, so nothing but the end of this process is sure to end it. */
  needsRestart: (root: string) => boolean
  /** Runs after a session is added, and after a session, a rewind, or an agent that outlived its session has ended. */
  onWorkChanged: (listener: () => void) => void
  nextRunId: () => number
  stopSessionsStartedIn: (marker: number, attemptedRoot: string, keptRoot: string | null) => void
}

type SessionRecord = {
  provider: AdapterProvider
  cwd: string
  canonicalCwd: string
  permissionMode: PermissionMode
  model: string | undefined
  effort: string | undefined
  serviceTier: string | undefined
  mcpServers: AdapterMcpServers | undefined
  hiddenSkills: HiddenSkill[] | undefined
  trustProject: boolean | undefined
}

type Turn = Pick<AdapterTurnOptions, 'attachments' | 'plan' | 'goal'> & {
  prompt: string
  compact?: boolean
  reloaded?: boolean
}

type LiveSession = SessionRecord & {
  runId: number
  canonicalCwd: string
  handle: AdapterSessionHandle | null
  cancelRequested: boolean
  controller: AbortController
  pendingPermissions: Set<string>
  pendingQuestions: Set<string>
}

/** A running session, or a rewind that is restoring files. */
type ActiveWork = Pick<LiveSession, 'runId' | 'canonicalCwd'>

function directoryExists(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function resolvedPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function canonicalDirectory(path: string): string {
  return resolvedPath(path)
}

function cwdBelongsTo(root: string, cwd: string): boolean {
  const contained = relative(resolvedPath(root), cwd)
  return contained === '' || (contained !== '..' && !contained.startsWith(`..${sep}`) && !isAbsolute(contained))
}

function liveSession(record: SessionRecord, runId: number): LiveSession {
  return {
    ...record,
    runId,
    handle: null,
    cancelRequested: false,
    controller: new AbortController(),
    pendingPermissions: new Set(),
    pendingQuestions: new Set()
  }
}

function cancelLive(live: LiveSession): void {
  live.cancelRequested = true
  live.controller.abort()
  live.handle?.cancel()
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

/** A command can print, and an edit can change, more than the window can show. */
const MAX_TOOL_TEXT = 100_000

function withinLimits(event: AdapterEvent): AdapterEvent {
  if (event.type === 'tool.output' && event.text.length > MAX_TOOL_TEXT) {
    return { ...event, text: event.text.slice(-MAX_TOOL_TEXT) }
  }
  if (event.type !== 'tool.ended') {
    return event
  }
  const { output = '', diff = '' } = event
  return {
    ...event,
    ...(output.length > MAX_TOOL_TEXT
      ? { output: `Only the last ${MAX_TOOL_TEXT} characters are shown.\n${output.slice(-MAX_TOOL_TEXT)}` }
      : {}),
    ...(diff.length > MAX_TOOL_TEXT
      ? { diff: `Only the first ${MAX_TOOL_TEXT} characters are shown.\n${diff.slice(0, MAX_TOOL_TEXT)}` }
      : {})
  }
}

const ATTACHMENTS_UNSUPPORTED = 'This adapter does not support attachments.'
const STILL_STARTING = 'The agent is still starting. Answer again in a moment.'

/** The reason the adapter's own capabilities rule this turn out, or null when it may run. */
function unsupported(
  adapter: AgentAdapter,
  record: SessionRecord,
  turn: Turn,
  resuming: boolean
): string | null {
  const capabilities = adapter.capabilities()
  if (!isPermissionMode(record.permissionMode) || !capabilityAllows(capabilities, record.permissionMode)) {
    return 'That permission mode is not available for this adapter.'
  }
  if (resuming && !capabilities.resume) {
    return 'This adapter cannot resume a session.'
  }
  if (turn.compact && (!capabilities.compact || !adapter.compact)) {
    return 'This adapter cannot compact a session.'
  }
  if (turn.attachments?.length && !capabilities.attachments) {
    return ATTACHMENTS_UNSUPPORTED
  }
  if (turn.plan && !capabilities.plans) {
    return 'This adapter cannot plan.'
  }
  if (turn.goal !== undefined && !capabilities.goals) {
    return 'This adapter cannot follow a goal.'
  }
  const servers = Object.entries(record.mcpServers ?? {})
  if (servers.length > 0 && !capabilities.mcpServers) {
    return 'This adapter does not support session MCP servers.'
  }
  const exposed = servers.find(([, server]) => !mcpHeadersStayPrivate(server))
  if (exposed) {
    return `The MCP server "${exposed[0]}" sends headers, so its URL must use https.`
  }
  const { effort, model, serviceTier } = record
  // An adapter that lists no models yet leaves the check to the vendor.
  if (
    serviceTier !== undefined &&
    capabilities.models.length > 0 &&
    !capabilities.models.some(
      (entry) => (!model || entry.id === model) && entry.serviceTiers?.some((tier) => tier.id === serviceTier)
    )
  ) {
    return 'That service tier is not available for this model.'
  }
  if (effort === undefined) {
    return null
  }
  if (!capabilities.models.some((entry) => entry.efforts?.length)) {
    // The adapter may know its models only after it asks the vendor, which then checks the level itself.
    return capabilities.effort ? null : 'This adapter cannot change effort.'
  }
  // With no model named, the vendor's own configuration picks one the host cannot see, so any model may match.
  const candidates = model ? capabilities.models.filter((entry) => entry.id === model) : capabilities.models
  if (candidates.some((entry) => entry.efforts?.includes(effort))) {
    return null
  }
  return model
    ? 'That effort level is not available for this model.'
    : 'That effort level is not available for this adapter.'
}

function stopLiveSessions(
  sessions: Map<string, LiveSession>,
  match: (live: LiveSession) => boolean
): void {
  for (const live of sessions.values()) {
    if (!match(live)) {
      continue
    }
    cancelLive(live)
  }
}

export function createSessionHost(
  options: {
    adapters?: AgentAdapter[]
    env?: NodeJS.ProcessEnv
    run?: CommandRunner
    /** Why no agent can work in a folder right now, or null when one can. */
    blocked?: (cwd: string) => string | null
  } = {}
): SessionHost {
  const adapters = new Map<AdapterProvider, AgentAdapter>()
  for (const adapter of options.adapters ?? [createFakeAdapter()]) {
    adapters.set(adapter.provider, adapter)
  }

  const sessions = new Map<string, LiveSession>()
  const records = new Map<string, SessionRecord>()
  const rewinding = new Map<string, ActiveWork>()
  /** Processes that outlived the action that started them. They can still write in the folder. */
  const lingering = new Set<ActiveWork & Pick<LiveSession, 'provider'>>()
  const listeners = new Set<(event: AdapterEvent) => void>()
  /** Called after a session is added, and after a session or a rewind has ended. */
  const watchers = new Set<() => void>()
  let started = 0
  let nextRunId = 1

  function activeWork(): ActiveWork[] {
    return [...sessions.values(), ...rewinding.values(), ...lingering]
  }

  function sessionsChanged(): void {
    for (const watcher of [...watchers]) {
      watcher()
    }
  }

  function hold({ runId, provider, canonicalCwd }: LiveSession, gone: Promise<void>): void {
    const work = { runId, provider, canonicalCwd }
    lingering.add(work)
    void gone.then(() => {
      lingering.delete(work)
      sessionsChanged()
    })
  }

  function release(sessionId: string): void {
    sessions.delete(sessionId)
    sessionsChanged()
  }

  /** Cancels the matching sessions and waits for them. A rewind cannot be cancelled, so it is only waited for. */
  function stopAndWait(matches: (work: ActiveWork) => boolean, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (ended: boolean): void => {
        clearTimeout(timer)
        watchers.delete(check)
        resolve(ended)
      }
      const check = (): void => {
        // A session that starts while this waits is cancelled too.
        stopLiveSessions(sessions, (live) => !live.cancelRequested && matches(live))
        if (!activeWork().some(matches)) {
          finish(true)
        }
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      watchers.add(check)
      check()
    })
  }

  function publish(event: AdapterEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
  }

  async function prepare(adapter: AgentAdapter | undefined, refresh: boolean): Promise<string | null> {
    try {
      await adapter?.prepare?.({ refresh })
      return null
    } catch (error) {
      return errorMessage(error, 'The adapter is not available.')
    }
  }

  async function describe(provider: AdapterProvider, refresh: boolean): Promise<AdapterDescriptor> {
    const adapter = adapters.get(provider)
    if (adapter?.probe) {
      return { provider, ...(await adapter.probe()) }
    }
    const [login, unavailable] = await Promise.all([
      adapter?.login
        ? adapter.login()
        : isVendorProvider(provider)
          ? detectVendorLogin(provider, { env: options.env, run: options.run })
          : null,
      prepare(adapter, refresh)
    ])
    if (!adapter || unavailable) {
      return {
        provider,
        available: false,
        capabilities: EMPTY_CAPABILITIES,
        login
      }
    }
    if (refresh && login?.state === 'ready') {
      // A failed model lookup must not hide the adapter. It keeps the models it already knew.
      await adapter.refreshModels?.().catch(() => undefined)
    }
    return {
      provider,
      available: true,
      capabilities: adapter.capabilities(),
      login
    }
  }

  async function begin(
    record: SessionRecord,
    turn: Turn,
    resumeSessionId?: string,
    newSessionId: string = randomUUID()
  ): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }> {
    if (!isAdapterProvider(record.provider)) {
      return { ok: false, error: 'Choose a supported adapter.' }
    }
    const adapter = adapters.get(record.provider)
    if (!adapter) {
      return { ok: false, error: 'That adapter is not available yet.' }
    }
    if (!isAbsoluteAdapterCwd(record.cwd) || !directoryExists(record.cwd)) {
      return { ok: false, error: 'The adapter needs an existing run worktree.' }
    }
    const canonicalCwd = canonicalDirectory(record.cwd)
    if (resumeSessionId && record.canonicalCwd !== canonicalCwd) {
      return { ok: false, error: 'That session worktree changed.' }
    }
    const blocked = options.blocked?.(canonicalCwd)
    if (blocked) {
      return { ok: false, error: blocked }
    }
    const resuming = resumeSessionId !== undefined
    if (!adapter.prepare) {
      const reason = unsupported(adapter, record, turn, resuming)
      if (reason) {
        return { ok: false, error: reason }
      }
    }
    if (typeof turn.prompt !== 'string' || turn.prompt.trim().length === 0) {
      return { ok: false, error: 'Send a prompt before starting the adapter.' }
    }

    const sessionId = resumeSessionId ?? newSessionId
    if (sessions.has(sessionId)) {
      return { ok: false, error: 'That session is already running.' }
    }
    if (rewinding.has(sessionId)) {
      return { ok: false, error: 'That session is being rewound.' }
    }

    const runId = nextRunId
    nextRunId += 1
    const live = liveSession({ ...record, canonicalCwd }, runId)
    sessions.set(sessionId, live)
    sessionsChanged()
    if (adapter.prepare) {
      // The run is already registered, so closing the project while the vendor answers still stops it.
      const reason = (await prepare(adapter, false)) ?? unsupported(adapter, record, turn, resuming)
      if (reason || live.cancelRequested) {
        release(sessionId)
        return { ok: false, error: reason ?? 'The session was cancelled before it started.' }
      }
    }
    records.set(sessionId, { ...record, canonicalCwd })

    const emitRun = (event: AdapterEvent): void => {
      const current = sessions.get(event.sessionId)
      if (!current || current.runId !== runId) {
        return
      }
      if (event.type === 'permission') {
        current.pendingPermissions.add(event.requestId)
      }
      if (event.type === 'question') {
        current.pendingQuestions.add(event.requestId)
      }
      if (event.type === 'request.resolved') {
        current.pendingPermissions.delete(event.requestId)
        current.pendingQuestions.delete(event.requestId)
      }
      if (event.type === 'session.ended') {
        release(event.sessionId)
      }
      publish(withinLimits(event))
    }

    const context: AdapterSessionContext = {
      sessionId,
      cwd: record.cwd,
      prompt: turn.prompt,
      permissionMode: record.permissionMode,
      model: record.model ?? null,
      instructions: loadProjectInstructions(record.cwd, record.hiddenSkills),
      effort: record.effort,
      serviceTier: record.serviceTier,
      attachments: turn.attachments,
      plan: turn.plan,
      goal: turn.goal,
      reloaded: turn.reloaded,
      mcpServers: record.mcpServers,
      ...(record.hiddenSkills?.length ? { hiddenSkills: record.hiddenSkills } : {}),
      trustProject: record.trustProject,
      signal: live.controller.signal,
      emit: emitRun,
      hold: (gone) => hold(live, gone)
    }

    try {
      started += 1
      emitRun({ type: 'session.started', sessionId, provider: record.provider, cwd: record.cwd })
      const handle =
        turn.compact && adapter.compact
          ? await adapter.compact(context)
          : resuming
            ? await adapter.resume(context)
            : await adapter.start(context)
      const current = sessions.get(sessionId)
      if (!current || current.runId !== runId) {
        handle.cancel()
        return { ok: true, sessionId }
      }
      current.handle = handle
      if (current.cancelRequested) {
        handle.cancel()
      }
      return { ok: true, sessionId }
    } catch (error) {
      const message = errorMessage(error, 'The adapter could not start.')
      const current = sessions.get(sessionId)
      if (!current || current.runId !== runId) {
        // The adapter already reported the end of the turn, so the turn did start.
        return { ok: true, sessionId }
      }
      release(sessionId)
      const pause = error instanceof UsageLimitError ? { usagePause: error.usagePause } : {}
      publish({ type: 'session.ended', sessionId, reason: 'error', error: message, ...pause })
      return { ok: false, error: message }
    }
  }

  async function compact(
    sessionId: string,
    renewed: AdapterMcpServers = {}
  ): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }> {
    if (sessions.has(sessionId)) {
      return { ok: false, error: 'Wait for the session to finish before compacting it.' }
    }
    const record = records.get(sessionId)
    if (!record) {
      return { ok: false, error: 'That session cannot be compacted.' }
    }
    const mcpServers =
      record.mcpServers &&
      Object.fromEntries(Object.entries(record.mcpServers).map(([name, server]) => [name, renewed[name] ?? server]))
    return begin({ ...record, mcpServers }, { prompt: '/compact', compact: true }, sessionId)
  }

  async function runControl(
    sessionId: string,
    control: AdapterControl,
    renewed?: AdapterMcpServers
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const record = records.get(sessionId)
    const adapter = record && adapters.get(record.provider)
    if (!record || !adapter) {
      return { ok: false, error: 'That session cannot be changed.' }
    }
    const capabilities = adapter.capabilities()
    const supported = {
      compact: capabilities.compact,
      rewind: capabilities.rewind,
      goal: capabilities.goals
    }
    if (!supported[control.type]) {
      return { ok: false, error: 'This adapter does not support that action.' }
    }

    const running = sessions.get(sessionId)
    if (running) {
      if (control.type !== 'goal' || !running.handle?.setGoal) {
        return { ok: false, error: 'Wait for the current turn to finish first.' }
      }
      try {
        await running.handle.setGoal(control.objective, control.paused)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: errorMessage(error, 'The goal could not be changed.') }
      }
    }
    if (control.type === 'compact' && adapter.compact) {
      const compacting = await compact(sessionId, renewed)
      return compacting.ok ? { ok: true } : compacting
    }
    if (!adapter.control) {
      return { ok: false, error: 'This adapter does not support that action.' }
    }
    if (rewinding.has(sessionId)) {
      return { ok: false, error: 'That session is being rewound.' }
    }
    if (!directoryExists(record.cwd) || canonicalDirectory(record.cwd) !== record.canonicalCwd) {
      return { ok: false, error: 'That session worktree changed.' }
    }
    const blocked = options.blocked?.(record.canonicalCwd)
    if (blocked) {
      return { ok: false, error: blocked }
    }

    // Registering the work blocks a second turn, and lets a project close stop it.
    const live = liveSession(record, nextRunId)
    nextRunId += 1
    sessions.set(sessionId, live)
    sessionsChanged()
    try {
      await adapter.control(
        {
          sessionId,
          cwd: record.cwd,
          signal: live.controller.signal,
          emit: publish,
          hold: (gone) => hold(live, gone)
        },
        control
      )
      return { ok: true }
    } catch (error) {
      return { ok: false, error: errorMessage(error, 'The session could not be changed.') }
    } finally {
      release(sessionId)
    }
  }

  return {
    list: async () => {
      const providers: AdapterProvider[] = ['claude', 'codex', 'cursor', 'fake']
      return Promise.all(providers.map((provider) => describe(provider, true)))
    },
    describe: (provider, { refresh = false } = {}) => describe(provider, refresh),
    usageLimits: async (provider, model) => {
      try {
        return (await adapters.get(provider)?.usageLimits?.(model)) ?? []
      } catch {
        // The limits are extra information, so a vendor that cannot give them blocks nothing.
        return []
      }
    },
    contextWindow: (provider, model) => adapters.get(provider)?.contextWindow?.(model),
    takesMcpServers: (provider) => adapters.get(provider)?.capabilities().mcpServers === true,
    start: (request, sessionId) =>
      begin(
        {
          provider: request.provider,
          cwd: request.cwd,
          canonicalCwd: request.cwd,
          permissionMode: request.permissionMode,
          model: request.model,
          effort: request.effort,
          serviceTier: request.serviceTier,
          mcpServers: request.mcpServers,
          hiddenSkills: request.hiddenSkills,
          trustProject: request.trustProject
        },
        request,
        undefined,
        sessionId
      ),
    resume: async (request) => {
      if (sessions.has(request.sessionId)) {
        return { ok: false, error: 'That session is already running.' }
      }
      const record = records.get(request.sessionId)
      if (!record) {
        return { ok: false, error: 'That session cannot be resumed.' }
      }
      const {
        model: requested,
        mcpServers = record.mcpServers,
        hiddenSkills = record.hiddenSkills,
        ...turn
      } = request
      const { replaceModel } = request
      const model = requested === null ? undefined : (requested ?? (replaceModel ? undefined : record.model))
      // A new model may not take the effort and tier that were chosen for the earlier one.
      const keep = !replaceModel && model === record.model
      const effort = request.effort ?? (keep ? record.effort : undefined)
      const serviceTier = request.serviceTier ?? (keep ? record.serviceTier : undefined)
      const permissionMode = request.permissionMode ?? record.permissionMode
      return begin(
        { ...record, model, effort, serviceTier, permissionMode, mcpServers, hiddenSkills },
        turn,
        request.sessionId
      )
    },
    control: runControl,
    compact,
    rewind: async (sessionId, checkpointId) => {
      if (sessions.has(sessionId) || rewinding.has(sessionId)) {
        return { ok: false, error: 'Wait for the session to finish before rewinding it.' }
      }
      const record = records.get(sessionId)
      const adapter = record && adapters.get(record.provider)
      if (!record || !adapter?.rewind || !adapter.capabilities().rewind) {
        return { ok: false, error: 'That session cannot be rewound.' }
      }
      if (!directoryExists(record.cwd) || canonicalDirectory(record.cwd) !== record.canonicalCwd) {
        return { ok: false, error: 'That session worktree changed.' }
      }
      const blocked = options.blocked?.(record.canonicalCwd)
      if (blocked) {
        return { ok: false, error: blocked }
      }
      rewinding.set(sessionId, { runId: nextRunId, canonicalCwd: record.canonicalCwd })
      nextRunId += 1
      try {
        return { ok: true, ...(await adapter.rewind({ sessionId, cwd: record.cwd, checkpointId })) }
      } catch (error) {
        return { ok: false, error: errorMessage(error, 'The session could not be rewound.') }
      } finally {
        rewinding.delete(sessionId)
        sessionsChanged()
      }
    },
    cancel: (sessionId) => {
      const live = sessions.get(sessionId)
      if (!live) {
        return { ok: false, error: 'That session is not running.' }
      }
      cancelLive(live)
      return { ok: true }
    },
    answerPermission: (sessionId, requestId, decision, feedback) => {
      const live = sessions.get(sessionId)
      if (!live) {
        return { ok: false, error: 'That session is not running.' }
      }
      if (!isPermissionDecision(decision)) {
        return { ok: false, error: 'Permission answers must be allow or deny.' }
      }
      if (!live.handle) {
        return { ok: false, error: STILL_STARTING }
      }
      if (!live.pendingPermissions.has(requestId)) {
        return { ok: false, error: 'That permission request is not waiting for an answer.' }
      }
      live.pendingPermissions.delete(requestId)
      if (decision === 'deny' && feedback) {
        live.handle.answerPermission(requestId, decision, feedback)
      } else {
        live.handle.answerPermission(requestId, decision)
      }
      return { ok: true }
    },
    answerQuestion: (sessionId, requestId, answer) => {
      const live = sessions.get(sessionId)
      if (!live) {
        return { ok: false, error: 'That session is not running.' }
      }
      if (typeof answer !== 'string') {
        return { ok: false, error: 'Question answers must be text.' }
      }
      if (!live.handle) {
        return { ok: false, error: STILL_STARTING }
      }
      if (!live.pendingQuestions.has(requestId)) {
        return { ok: false, error: 'That question is not waiting for an answer.' }
      }
      live.pendingQuestions.delete(requestId)
      live.handle.answerQuestion(requestId, answer)
      return { ok: true }
    },
    steer: async (sessionId, text, attachments = [], messageId) => {
      const live = sessions.get(sessionId)
      if (!live || live.cancelRequested) {
        return { ok: false, error: 'That session is not running.' }
      }
      if (typeof text !== 'string' || text.trim().length === 0) {
        return { ok: false, error: 'Send a message to steer the session.' }
      }
      const capabilities = adapters.get(live.provider)?.capabilities()
      if (!capabilities?.steer) {
        return { ok: false, error: 'This adapter does not support steering a running session.' }
      }
      if (attachments.length > 0 && !capabilities.attachments) {
        return { ok: false, error: ATTACHMENTS_UNSUPPORTED }
      }
      if (!live.handle?.steer) {
        return { ok: false, error: 'That session cannot be steered yet.' }
      }
      try {
        return await live.handle.steer(text, attachments, messageId)
      } catch (error) {
        return { ok: false, error: errorMessage(error, 'The adapter could not be steered.') }
      }
    },
    onEvent: (listener) => {
      listeners.add(listener)
    },
    noteProjectChanged: () => {
      // After git or any other project change, Carbonide marks files and starts no session.
    },
    startedSessionCount: () => started,
    close: async () => {
      await stopAndWait(() => true, SHUTDOWN_CANCEL_MS)
    },
    stopSessionsIn: (roots, { timeoutMs, startedBefore = Infinity }) =>
      stopAndWait(
        (work) => work.runId < startedBefore && roots.some((root) => cwdBelongsTo(root, work.canonicalCwd)),
        timeoutMs
      ),
    worksIn: (root) => activeWork().some((work) => cwdBelongsTo(root, work.canonicalCwd)),
    needsRestart: (root) =>
      [...sessions.values(), ...lingering].some(
        ({ provider, canonicalCwd }) => adapters.get(provider)?.runsInHost && cwdBelongsTo(root, canonicalCwd)
      ),
    onWorkChanged: (listener) => {
      watchers.add(listener)
    },
    nextRunId: () => nextRunId,
    stopSessionsStartedIn: (marker, attemptedRoot, keptRoot) => {
      stopLiveSessions(sessions, (live) => {
        if (live.runId < marker || !cwdBelongsTo(attemptedRoot, live.canonicalCwd)) {
          return false
        }
        return !keptRoot || !cwdBelongsTo(keptRoot, live.canonicalCwd)
      })
    }
  }
}
