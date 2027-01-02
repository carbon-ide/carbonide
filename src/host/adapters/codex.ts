import {
  PERMISSION_MODES,
  VENDOR_LOGIN_HINTS,
  isInlineAttachment,
  trustedServers,
  type AdapterAttachment,
  type AdapterCapabilities,
  type AdapterControl,
  type AdapterEvent,
  type AdapterMcpServers,
  type AdapterModel,
  type AdapterUsagePause,
  type AdapterUsageWindow,
  type PermissionMode
} from '../../shared/adapters'
import { CODEX_INTERRUPT_GRACE_MS, CODEX_STEER_GRACE_MS } from '../stop-times'
import {
  CodexMissingError,
  CodexNoAnswerError,
  CodexRpcError,
  connectCodex,
  type CodexConnection,
  type CodexHandlers,
  type CodexLaunch,
  type RpcId
} from './codex-connection'
import { createCodexPrompts } from './codex-prompts'
import {
  itemEvents,
  planSteps,
  usagePause,
  usageWindows,
  type CodexItem,
  type CodexRateLimits
} from './codex-events'
import { agentProgram } from '../agent-folder'
import { isSkillPointer } from './instructions'
import { runVendorSignIn } from './login'
import { gapBefore, type LastWritten } from './text-gap'
import type {
  AdapterControlContext,
  AdapterProbe,
  AdapterSessionContext,
  AdapterSessionHandle,
  AgentAdapter,
  SteerResult
} from './types'

const GOAL_GRACE_MS = 5000
const COMPACT_TIMEOUT_MS = 300_000

type ModeSettings = {
  approvalPolicy: 'untrusted' | 'on-request' | 'never'
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  reviewer: 'user' | 'auto_review'
}

const MODE_SETTINGS: Record<PermissionMode, ModeSettings> = {
  supervised: { approvalPolicy: 'untrusted', sandbox: 'read-only', reviewer: 'user' },
  'accept-edits': { approvalPolicy: 'on-request', sandbox: 'workspace-write', reviewer: 'user' },
  auto: { approvalPolicy: 'on-request', sandbox: 'workspace-write', reviewer: 'auto_review' },
  'full-access': { approvalPolicy: 'never', sandbox: 'danger-full-access', reviewer: 'user' }
}

const SANDBOX_POLICIES = {
  'read-only': { type: 'readOnly', networkAccess: false },
  'workspace-write': {
    type: 'workspaceWrite',
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false
  },
  'danger-full-access': { type: 'dangerFullAccess' }
} as const

export const CODEX_CAPABILITIES: AdapterCapabilities = {
  permissionModes: [...PERMISSION_MODES],
  models: [],
  steer: true,
  attachments: true,
  rewind: true,
  questions: true,
  resume: true,
  effort: true,
  compact: true,
  goals: true,
  plans: true,
  subagents: true,
  usageLimits: true,
  customModels: true,
  mcpServers: true
}

type Requirements = {
  allowedApprovalPolicies?: unknown[] | null
  allowedSandboxModes?: unknown[] | null
  allowedApprovalsReviewers?: unknown[] | null
}

type CodexModel = {
  model: string
  displayName?: string
  hidden?: boolean
  isDefault?: boolean
  supportedReasoningEfforts?: Array<{ reasoningEffort: string }>
  defaultReasoningEffort?: string
  serviceTiers?: Array<{ id: string; name?: string }>
}

type ThreadOpened = {
  thread: { id: string }
  model: string
  reasoningEffort?: string | null
  instructionSources?: string[]
}

type TurnRef = { id: string; status?: string; error?: { message?: string; codexErrorInfo?: unknown } | null }

type NotificationParams = {
  threadId?: string
  itemId?: string
  delta?: string
  requestId?: RpcId
  item?: CodexItem
  turn?: TurnRef
  thread?: { id?: string; agentNickname?: string | null; agentRole?: string | null }
  explanation?: string | null
  plan?: unknown
  goal?: { objective?: string; status?: string }
  rateLimits?: CodexRateLimits
  tokenUsage?: { last?: { totalTokens?: number }; modelContextWindow?: number | null }
}

/**
 * `firstDropped` is the oldest turn the rewind removes. `kept` is how many turns come before it.
 * `stopping` is set while the Codex process that got the rewind may still apply it.
 */
type UnconfirmedRewind = { turns: number; firstDropped: string; kept: number; stopping: boolean }

/**
 * `skills` is what the thread was told about Carbonide's skills, in a turn that Codex took. It is null when a rewind may
 * have dropped that turn. `named` is set once the thread may have been told about any skill.
 */
type StoredThread = {
  threadId: string
  planned: boolean
  skills: string | null
  named: boolean
  /** The last turn used a model that the user chose. Codex keeps it on resume unless another one is named. */
  modelChosen: boolean
  unconfirmedRewind?: UnconfirmedRewind
}

const SKILLS_REMOVED = 'The project skills that were named earlier in this conversation were removed. Do not use them.'

/** A late rewind drops the newest turns, so nothing may open the thread until the old process is gone. */
function refuseWhileStopping(stored: StoredThread): void {
  if (stored.unconfirmedRewind?.stopping) {
    throw new Error('Codex is still stopping after the earlier rewind. Wait a moment, then try again.')
  }
}

/** Codex saves a thread only once it records the first user message, which is after it answers `turn/start`. */
function neverSaved(error: unknown): boolean {
  return error instanceof CodexRpcError && error.message.startsWith('no rollout found')
}

const SILENT_HANDLERS: CodexHandlers = {
  onNotification: () => undefined,
  onRequest: () => undefined,
  onExit: () => undefined
}

async function loggedIn(connection: CodexConnection): Promise<{ ready: boolean; chatgpt: boolean }> {
  const result = await connection.request<{ account: { type?: string } | null; requiresOpenaiAuth: boolean }>(
    'account/read',
    { refreshToken: false }
  )
  return {
    ready: result.account !== null || !result.requiresOpenaiAuth,
    chatgpt: result.account?.type === 'chatgpt'
  }
}

async function allowedModes(connection: CodexConnection): Promise<PermissionMode[]> {
  let requirements: Requirements | null
  try {
    requirements = (await connection.request<{ requirements: Requirements | null }>('configRequirements/read'))
      .requirements
  } catch (error) {
    // A Codex release without this method has no managed limits to report.
    if (!(error instanceof CodexRpcError && error.unsupported)) {
      throw error
    }
    requirements = null
  }
  const allows = (list: unknown[] | null | undefined, value: string): boolean => !list || list.includes(value)
  return PERMISSION_MODES.filter((mode) => {
    const settings = MODE_SETTINGS[mode]
    return (
      allows(requirements?.allowedApprovalPolicies, settings.approvalPolicy) &&
      allows(requirements?.allowedSandboxModes, settings.sandbox) &&
      allows(requirements?.allowedApprovalsReviewers, settings.reviewer)
    )
  })
}

async function listModels(connection: CodexConnection): Promise<AdapterModel[]> {
  const models: CodexModel[] = []
  let cursor: string | null = null
  do {
    const page: { data: CodexModel[]; nextCursor?: string | null } = await connection.request('model/list', {
      cursor
    })
    models.push(...page.data)
    cursor = page.nextCursor ?? null
  } while (cursor)
  return models
    .filter((model) => !model.hidden)
    .sort((left, right) => Number(right.isDefault ?? false) - Number(left.isDefault ?? false))
    .map((model) => ({
      id: model.model,
      label: model.displayName ?? model.model,
      efforts: (model.supportedReasoningEfforts ?? []).map((effort) => effort.reasoningEffort),
      ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}),
      ...(model.serviceTiers?.length
        ? { serviceTiers: model.serviceTiers.map((tier) => ({ id: tier.id, label: tier.name ?? tier.id })) }
        : {})
    }))
}

/**
 * The model a new thread in `cwd` would get: the one in the project's or the user's config, or Codex's own default.
 * Reading writes nothing.
 */
async function defaultModel(connection: CodexConnection, cwd: string): Promise<string | null> {
  try {
    const { config } = await connection.request<{ config: { model?: string | null } }>('config/read', {
      includeLayers: false,
      cwd
    })
    if (config.model) {
      return config.model
    }
  } catch (error) {
    if (!(error instanceof CodexRpcError && error.unsupported)) {
      throw error
    }
  }
  return (await listModels(connection))[0]?.id ?? null
}

function userInput(prompt: string, attachments: AdapterAttachment[] = []): unknown[] {
  const lines = [prompt]
  const images: unknown[] = []
  for (const attachment of attachments) {
    if (isInlineAttachment(attachment)) {
      if (!attachment.mimeType.startsWith('image/')) {
        throw new Error(`Codex accepts only images as attached data. Attach ${attachment.name} by its path instead.`)
      }
      images.push({ type: 'image', url: `data:${attachment.mimeType};base64,${attachment.data}` })
    } else if (attachment.kind === 'image') {
      images.push({ type: 'localImage', path: attachment.path })
    } else {
      lines.push(`Attached file: ${attachment.path}`)
    }
  }
  return [{ type: 'text', text: lines.join('\n'), text_elements: [] }, ...images]
}

/** Session overrides only. Codex merges them over the user's own config without writing it. */
/** What this session gets on top of the user's own configuration file, which stays as it is. */
function sessionConfig({
  mcpServers,
  hiddenSkills
}: Pick<AdapterSessionContext, 'mcpServers' | 'hiddenSkills'>): Record<string, unknown> | undefined {
  const skills = hiddenSkills?.map(({ path }) => ({ path, enabled: false }))
  const config = { ...serverConfig(mcpServers), ...(skills ? { skills: { config: skills } } : {}) }
  return Object.keys(config).length > 0 ? config : undefined
}

function serverConfig(servers: AdapterMcpServers = {}): Record<string, unknown> | undefined {
  const entries = Object.entries(servers)
  if (entries.length === 0) {
    return undefined
  }
  return {
    mcp_servers: Object.fromEntries(
      entries.map(([name, server]) => {
        if (!/^[A-Za-z0-9_-]+$/.test(name)) {
          throw new Error(`Codex cannot use the MCP server name "${name}". Use only letters, digits, "_", and "-".`)
        }
        if (server.type === 'sse') {
          throw new Error(`Codex cannot use the MCP server "${name}" because Codex does not support SSE.`)
        }
        return [
          name,
          server.type === 'stdio'
            ? { command: server.command, args: server.args ?? [], env: server.env ?? {} }
            : { url: server.url, http_headers: server.headers ?? {} }
        ]
      })
    )
  }
}

export function createCodexAdapter(
  options: Partial<CodexLaunch> & { interruptGraceMs?: number } = {}
): AgentAdapter {
  const interruptGraceMs = options.interruptGraceMs ?? CODEX_INTERRUPT_GRACE_MS
  const launch: CodexLaunch = {
    // Read for each start, so a Codex that was just added is used without a restart.
    get command() {
      return options.command ?? agentProgram('codex') ?? 'codex'
    },
    args: options.args ?? ['app-server'],
    env: options.env ?? process.env
  }
  const threads = new Map<string, StoredThread>()
  /** The service tier of each session's last turn. Codex keeps it for a thread until a turn changes it. */
  const tiers = new Map<string, string>()
  /**
   * The last message and the last reasoning item of each agent, by session. A subagent can go on in a later turn, where
   * the chat adds to the same entry.
   */
  const lastItems = new Map<string, LastWritten>()

  async function usageLimits(): Promise<AdapterUsageWindow[]> {
    const connection = await connectCodex(launch, SILENT_HANDLERS)
    try {
      // Only a ChatGPT plan has limits.
      if (!(await loggedIn(connection)).chatgpt) {
        return []
      }
      const read = await connection.request<{ rateLimits: CodexRateLimits }>('account/rateLimits/read')
      return usageWindows(read.rateLimits)
    } finally {
      connection.close()
    }
  }

  async function probe(): Promise<AdapterProbe> {
    const without = (state: 'unavailable' | 'not-added', hint: string): AdapterProbe => ({
      available: false,
      capabilities: { ...CODEX_CAPABILITIES, permissionModes: [] },
      login: { provider: 'codex', state, hint }
    })
    let connection: CodexConnection | undefined
    try {
      connection = await connectCodex(launch, SILENT_HANDLERS)
      const [login, permissionModes] = await Promise.all([loggedIn(connection), allowedModes(connection)])
      return {
        available: true,
        capabilities: {
          ...CODEX_CAPABILITIES,
          permissionModes,
          models: login.ready ? await listModels(connection) : []
        },
        login: {
          provider: 'codex',
          state: login.ready ? 'ready' : 'missing',
          hint: login.ready ? null : VENDOR_LOGIN_HINTS.codex,
          ...(login.ready ? { plan: login.chatgpt } : {})
        }
      }
    } catch (error) {
      return error instanceof CodexMissingError
        ? without(error.blocked ? 'unavailable' : 'not-added', error.message)
        : without('unavailable', 'The Codex status check failed. Try again.')
    } finally {
      connection?.close()
    }
  }

  async function run(context: AdapterSessionContext, stored: StoredThread | null): Promise<AdapterSessionHandle> {
    const { sessionId, cwd } = context
    const settings = MODE_SETTINGS[context.permissionMode]
    const streamed = new Set<string>()
    /** Which text of a reasoning item is shown. Codex can stream a summary and the raw text of the same one. */
    const reasoning = new Map<string, string>()
    const lastWritten: LastWritten = lastItems.get(sessionId) ?? new Map()
    lastItems.set(sessionId, lastWritten)
    const agentNames = new Map<string, string>()
    const finishedTurns = new Set<string>()
    /** The messages to a running turn that Codex has not answered. Each entry settles one. */
    const unanswered = new Set<(result: SteerResult) => void>()
    let connection: CodexConnection | null = null
    let threadId: string | null = null
    let activeTurn: string | null = null
    /** The turn that was reported last. */
    let reportedTurn: string | null = null
    let goalActive = false
    /** Goal changes Codex has not answered yet. The session stays open until there are none. */
    let goalRequests = 0
    let cancelling = false
    /** Ends the session. Set while the end waits for the unanswered messages. */
    let ending: (() => Promise<void>) | null = null
    let ended = false
    let turnStarted = false
    let limits: CodexRateLimits = {}
    let waitTimer: ReturnType<typeof setTimeout> | undefined

    function emit(event: AdapterEvent): void {
      if (!ended) {
        context.emit(event)
      }
    }

    /** Gives a message to a turn that runs. `settled` hears once what became of it, always before the session ends. */
    function steerTurn(
      steeredThread: string,
      turnId: string,
      input: unknown[],
      settled: (result: SteerResult) => void
    ): void {
      if (!connection) {
        settled({ ok: false, error: 'Codex is not running.' })
        return
      }
      const settle = (result: SteerResult): void => {
        if (unanswered.delete(settle)) {
          settled(result)
          if (unanswered.size === 0) {
            void ending?.()
          }
        }
      }
      unanswered.add(settle)
      connection.request('turn/steer', { threadId: steeredThread, input, expectedTurnId: turnId }).then(
        () => settle({ ok: true }),
        (error: unknown) =>
          settle({
            ok: false,
            error: error instanceof Error ? error.message : 'Codex did not take the message.',
            ...(error instanceof CodexNoAnswerError ? { unknown: true } : {})
          })
      )
    }

    /** With `wait`, the messages that Codex has not answered get a moment to be answered first. */
    async function finish(
      reason: 'completed' | 'cancelled' | 'error',
      error?: string,
      pause?: AdapterUsagePause,
      wait = true
    ): Promise<void> {
      if (ended || (ending && wait)) {
        return
      }
      const end =
        ending ??
        (async (): Promise<void> => {
          ending = null
          clearTimeout(waitTimer)
          for (const settle of [...unanswered]) {
            settle({ ok: false, error: 'Codex stopped before it answered.', unknown: true })
          }
          prompts.clear()
          ended = true
          // Codex can still write files until its process is gone. One that ignores the end of its input is killed.
          connection?.close()
          await connection?.exited
          context.emit({
            type: 'session.ended',
            sessionId,
            reason,
            ...(error ? { error } : {}),
            ...(pause ? { usagePause: pause } : {})
          })
        })
      if (wait && unanswered.size > 0) {
        ending = end
        clearTimeout(waitTimer)
        waitTimer = setTimeout(end, CODEX_STEER_GRACE_MS)
        return
      }
      await end()
    }

    const prompts = createCodexPrompts({
      sessionId,
      emit,
      respond: (id, result) => connection?.respond(id, result),
      refuse: (id, message) => connection?.refuse(id, message),
      tell: (askingThread, turnId, text, requestId) =>
        steerTurn(askingThread, turnId, userInput(text), (result) => {
          if (result.ok) {
            return
          }
          emit({
            type: 'warning',
            sessionId,
            messageId: requestId,
            ...(result.unknown
              ? { message: 'It is not known if Codex got your reply.', unknown: true }
              : { message: 'Codex did not take your reply. Send it as a new message.', unsent: text })
          })
        }),
      subagentName: (askingThread) =>
        threadId && askingThread !== threadId ? (agentNames.get(askingThread) ?? 'Subagent') : null,
      trusted: trustedServers(context.mcpServers)
    })

    function finishWhenIdle(): void {
      if (ended || ending || activeTurn || goalRequests > 0 || !turnStarted) {
        return
      }
      if (cancelling) {
        finish('cancelled')
        return
      }
      if (!goalActive) {
        finish('completed')
        return
      }
      // Codex starts the next turn of an active goal itself. End here if it does not.
      clearTimeout(waitTimer)
      waitTimer = setTimeout(() => {
        // A goal change still in flight checks again when it settles.
        if (goalRequests === 0) {
          finish('completed')
        }
      }, GOAL_GRACE_MS)
    }

    /** Codex can report a turn first with its start, its end, or the reply to `turn/start`. */
    function reportTurn(turnId: string): void {
      if (reportedTurn !== turnId) {
        reportedTurn = turnId
        emit({ type: 'turn.started', sessionId, turnId })
      }
    }

    function turnCompleted(turn: TurnRef): void {
      reportTurn(turn.id)
      finishedTurns.add(turn.id)
      turnStarted = true
      if (activeTurn === turn.id) {
        activeTurn = null
      }
      if (cancelling || turn.status === 'interrupted') {
        finish('cancelled')
        return
      }
      if (turn.status === 'failed') {
        finish(
          'error',
          turn.error?.codexErrorInfo === 'unauthorized'
            ? VENDOR_LOGIN_HINTS.codex
            : (turn.error?.message ?? 'Codex could not finish the turn.'),
          turn.error?.codexErrorInfo === 'usageLimitExceeded' ? usagePause(limits) : undefined
        )
        return
      }
      finishWhenIdle()
    }

    function onReasoning(
      method: string,
      { itemId = '', delta }: NotificationParams,
      subagent: { subagentId?: string } = {}
    ): void {
      const kind = method === 'item/reasoning/textDelta' ? 'raw' : 'summary'
      if (method === 'item/reasoning/summaryPartAdded') {
        if (reasoning.get(itemId) === kind) {
          emit({ type: 'reasoning', sessionId, text: '\n\n', ...subagent })
        }
        return
      }
      if (delta && (reasoning.get(itemId) ?? kind) === kind) {
        reasoning.set(itemId, kind)
        streamed.add(itemId)
        onWritten('reasoning', itemId, delta, subagent)
      }
    }

    function onWritten(
      type: 'text' | 'reasoning',
      itemId: string,
      text: string,
      subagent: { subagentId?: string } = {}
    ): void {
      const gap = gapBefore(lastWritten, type, itemId, subagent.subagentId)
      emit({ type, sessionId, text: gap + text, ...subagent })
    }

    /** Subagents run in threads of their own. Their turns must not end this session or mix into its text. */
    function onSubagentNotification(subagentId: string, method: string, params: NotificationParams): void {
      const { item, itemId, delta } = params
      if (method === 'item/agentMessage/delta' && delta) {
        streamed.add(itemId ?? '')
        onWritten('text', itemId ?? '', delta, { subagentId })
      } else if (method.startsWith('item/reasoning/')) {
        onReasoning(method, params, { subagentId })
      } else if (method === 'item/commandExecution/outputDelta' && itemId && delta) {
        emit({ type: 'tool.output', sessionId, callId: itemId, text: delta })
      } else if ((method === 'item/started' || method === 'item/completed') && item && !streamed.has(item.id)) {
        for (const event of itemEvents(sessionId, item, method === 'item/started' ? 'started' : 'completed')) {
          if (event.type === 'text' || event.type === 'reasoning') {
            onWritten(event.type, item.id, event.text, { subagentId })
          } else if (event.type === 'tool') {
            emit({ ...event, subagentId })
          } else if (event.type === 'tool.ended' || event.type === 'subagent') {
            emit(event)
          }
        }
      }
    }

    function onNotification(method: string, raw: unknown): void {
      if (ending) {
        // The outcome is decided, and only answers to messages are still of interest.
        return
      }
      const params = (raw ?? {}) as NotificationParams
      if (method === 'account/rateLimits/updated') {
        reportLimits(params.rateLimits)
        return
      }
      if (method === 'serverRequest/resolved') {
        if (params.requestId !== undefined) {
          prompts.withdraw(params.requestId)
        }
        return
      }
      if ((method === 'item/started' || method === 'item/completed') && params.item) {
        prompts.noteItem(params.item)
      }
      if (method === 'thread/started' && params.thread?.id) {
        const name = params.thread.agentNickname || params.thread.agentRole
        if (name) {
          agentNames.set(params.thread.id, name)
        }
        return
      }
      if (!threadId || !params.threadId) {
        return
      }
      if (params.threadId !== threadId) {
        onSubagentNotification(params.threadId, method, params)
        return
      }
      if (method === 'turn/started' && params.turn) {
        activeTurn = params.turn.id
        reportTurn(activeTurn)
        turnStarted = true
        // This can arrive right after a cancel, whose timer must still stop a Codex that ignores the interrupt.
        if (!cancelling) {
          clearTimeout(waitTimer)
        }
      } else if (method === 'turn/completed' && params.turn) {
        turnCompleted(params.turn)
      } else if (method === 'item/agentMessage/delta' && params.delta) {
        streamed.add(params.itemId ?? '')
        onWritten('text', params.itemId ?? '', params.delta)
      } else if (method.startsWith('item/reasoning/')) {
        onReasoning(method, params)
      } else if (method === 'item/commandExecution/outputDelta' && params.itemId && params.delta) {
        emit({ type: 'tool.output', sessionId, callId: params.itemId, text: params.delta })
      } else if (method === 'item/started' && params.item) {
        itemEvents(sessionId, params.item, 'started').forEach(emit)
      } else if (method === 'item/completed' && params.item) {
        const { item } = params
        if (!streamed.has(item.id)) {
          for (const event of itemEvents(sessionId, item, 'completed')) {
            if (event.type === 'text' || event.type === 'reasoning') {
              onWritten(event.type, item.id, event.text)
            } else {
              emit(event)
            }
          }
        }
      } else if (method === 'turn/plan/updated') {
        emit({
          type: 'plan',
          sessionId,
          explanation: params.explanation ?? null,
          steps: planSteps(params.plan)
        })
      } else if (method === 'thread/tokenUsage/updated') {
        const usedTokens = params.tokenUsage?.last?.totalTokens
        const maxTokens = params.tokenUsage?.modelContextWindow
        if (typeof usedTokens === 'number' && maxTokens) {
          emit({ type: 'context-usage', sessionId, usedTokens, maxTokens })
        }
      } else if (method === 'thread/goal/updated' && params.goal) {
        goalActive = params.goal.status === 'active'
        emit({
          type: 'goal',
          sessionId,
          objective: params.goal.objective ?? null,
          status: params.goal.status ?? null
        })
        finishWhenIdle()
      } else if (method === 'thread/goal/cleared') {
        goalActive = false
        emit({ type: 'goal', sessionId, objective: null, status: null })
        finishWhenIdle()
      }
    }

    function reportLimits(update: CodexRateLimits | undefined): void {
      if (!update || (update.limitId && update.limitId !== 'codex')) {
        return
      }
      // Updates leave out what did not change.
      limits = { primary: update.primary ?? limits.primary, secondary: update.secondary ?? limits.secondary }
      const windows = usageWindows(limits)
      if (windows.length > 0) {
        emit({ type: 'usage-limits', sessionId, windows })
      }
    }

    async function setGoal(
      objective: string | null,
      paused = false,
      onFailure: (error: unknown) => void = (error) => {
        throw error
      }
    ): Promise<void> {
      if (!connection || !threadId || ended || ending) {
        throw new Error('That session is not running.')
      }
      goalRequests += 1
      try {
        // The goal can finish in messages that arrive with the reply, so the reply must not overwrite them.
        if (objective === null) {
          await connection.request('thread/goal/clear', { threadId }, () => {
            goalActive = false
          })
        } else {
          await connection.request('thread/goal/set', { threadId, objective, status: paused ? 'paused' : 'active' }, () => {
            goalActive = !paused
          })
        }
      } catch (error) {
        onFailure(error)
      } finally {
        goalRequests -= 1
        finishWhenIdle()
      }
    }

    const handle: AdapterSessionHandle = {
      sessionId,
      cwd,
      answerPermission: prompts.answerPermission,
      answerQuestion: prompts.answerQuestion,
      steer: async (text, attachments) => {
        if (!threadId || !activeTurn) {
          return { ok: false, error: 'Codex has no turn running to steer.' }
        }
        const [steeredThread, turnId, input] = [threadId, activeTurn, userInput(text, attachments)]
        return new Promise((resolve) => steerTurn(steeredThread, turnId, input, resolve))
      },
      setGoal,
      cancel: () => {
        if (ended || cancelling) {
          return
        }
        cancelling = true
        prompts.clear()
        if (ending) {
          // The user stopped while the end waits, so it is reported as stopped and at once.
          ending = null
          finish('cancelled', undefined, undefined, false)
          return
        }
        if (!connection || !threadId || !activeTurn) {
          finish('cancelled')
          return
        }
        clearTimeout(waitTimer)
        const stop = (): Promise<void> => finish('cancelled', undefined, undefined, false)
        waitTimer = setTimeout(stop, interruptGraceMs)
        // The interrupted turn ends the session. If Codex refuses, stopping the process does.
        connection.request('turn/interrupt', { threadId, turnId: activeTurn }).catch(stop)
      }
    }

    // While starting there is no turn to interrupt, so a cancel stops the process and the waiting request fails.
    const startup = new AbortController()
    const stopStarting = (): void => startup.abort()
    context.signal?.addEventListener('abort', stopStarting, { once: true })
    let starting = true

    try {
      context.signal?.throwIfAborted()
      // These throw for anything Codex cannot take, so they run before the process starts.
      const input = userInput(context.prompt, context.attachments)
      const config = sessionConfig(context)
      connection = await connectCodex(
        launch,
        {
          onNotification,
          onRequest: (id, method, params) => {
            // A cancel closed every open request, so nothing may ask the user again before the turn stops.
            if (cancelling || ending) {
              connection?.refuse(id, cancelling ? 'The session was cancelled.' : 'The session ended.')
            } else {
              prompts.receive(id, method, params)
            }
          },
          onExit: () => {
            // A failed start is reported by the request that was waiting.
            if (!starting) {
              // No answer can come any more.
              finish(
                cancelling ? 'cancelled' : 'error',
                cancelling ? undefined : 'Codex stopped before the session finished.',
                undefined,
                false
              )
            }
          }
        },
        { cwd, signal: startup.signal }
      )

      const [login, modes] = await Promise.all([loggedIn(connection), allowedModes(connection)])
      if (!login.ready) {
        throw new Error(VENDOR_LOGIN_HINTS.codex)
      }
      if (!modes.includes(context.permissionMode)) {
        throw new Error('Codex does not allow that permission mode.')
      }

      // Opening a thread with a writable sandbox makes Codex mark the project as trusted in the user's
      // config file. The thread opens read-only and the turn sets the sandbox, which writes nothing.
      const model = context.model ?? (stored?.modelChosen ? await defaultModel(connection, cwd) : null)
      const overrides = {
        cwd,
        ...(model ? { model } : {}),
        approvalPolicy: settings.approvalPolicy,
        approvalsReviewer: settings.reviewer,
        sandbox: 'read-only',
        config
      }
      let earlier = stored
      let opened: ThreadOpened | null = null
      if (earlier) {
        try {
          opened = await connection.request<ThreadOpened>('thread/resume', { ...overrides, threadId: earlier.threadId })
        } catch (error) {
          if (!neverSaved(error)) {
            throw error
          }
          earlier = null
        }
      }
      opened ??= await connection.request<ThreadOpened>('thread/start', overrides)
      threadId = opened.thread.id
      const pointers = context.instructions.filter(isSkillPointer)
      const skills = pointers.length > 0 ? ['Project skills:', ...pointers.map(({ text }) => text)].join('\n\n') : ''
      const told = earlier ? earlier.skills : ''
      const named = skills !== '' || (earlier?.named ?? false)
      if (skills !== told || (context.reloaded && skills)) {
        // Codex reads AGENTS.md itself, but not Carbonide's skills. The thread keeps this until they change.
        input.push({ type: 'text', text: skills || SKILLS_REMOVED, text_elements: [] })
      }
      const planned = context.plan ?? false
      // Plan mode stays on for a thread until it is changed back.
      const collaboration = planned || earlier?.planned
      threads.set(sessionId, {
        ...earlier,
        threadId,
        planned: planned || (earlier?.planned ?? false),
        skills: told,
        named,
        modelChosen: context.model !== null || (earlier?.modelChosen ?? false)
      })
      emit({ type: 'instructions', sessionId, files: opened.instructionSources ?? [] })
      if (login.chatgpt) {
        connection
          // Handled in order with the updates. After an await, this reply could replace a newer update.
          .request<{ rateLimits?: CodexRateLimits } | null>('account/rateLimits/read', {}, (result) =>
            reportLimits(result?.rateLimits)
          )
          .catch(() => {
            // Usage limits are shown only when Codex reports them.
          })
      }

      if (context.goal) {
        // The first turn can finish before its start request returns. Hold the session open for the goal.
        goalRequests += 1
      }
      const startedTurn = await connection.request<{ turn: TurnRef }>('turn/start', {
        threadId,
        input,
        cwd,
        approvalPolicy: settings.approvalPolicy,
        approvalsReviewer: settings.reviewer,
        sandboxPolicy: SANDBOX_POLICIES[settings.sandbox],
        ...(context.effort ? { effort: context.effort } : {}),
        // Null goes back to the tier of the user's own configuration.
        ...(context.serviceTier || tiers.has(sessionId) ? { serviceTier: context.serviceTier ?? null } : {}),
        ...(collaboration
          ? {
              collaborationMode: {
                mode: planned ? 'plan' : 'default',
                settings: {
                  model: opened.model,
                  reasoning_effort: context.effort ?? opened.reasoningEffort ?? null,
                  developer_instructions: null
                }
              }
            }
          : {})
      })
      threads.set(sessionId, { threadId, planned, skills, named, modelChosen: context.model !== null })
      if (context.serviceTier) {
        tiers.set(sessionId, context.serviceTier)
      } else {
        tiers.delete(sessionId)
      }
      starting = false
      if (!ended && !finishedTurns.has(startedTurn.turn.id)) {
        activeTurn = startedTurn.turn.id
        reportTurn(activeTurn)
        turnStarted = true
      }
      if (context.goal && !ended && !ending) {
        // The goal follows the turn so that Codex does not begin a goal turn before the user's message.
        void setGoal(context.goal, false, (error) => {
          emit({ type: 'goal', sessionId, objective: context.goal ?? null, status: 'failed' })
          emit({
            type: 'text',
            sessionId,
            text: `Codex did not set the goal: ${error instanceof Error ? error.message : 'unknown error'}`
          })
        })
        // setGoal counts its own request from here.
        goalRequests -= 1
      }
      return handle
    } catch (error) {
      if (context.signal?.aborted) {
        await finish('cancelled')
        return handle
      }
      if (turnStarted) {
        // The turn can begin, and even end, before the reply to its start. Then the start did not fail.
        finish('error', error instanceof Error ? error.message : 'Codex stopped before the session finished.')
        return handle
      }
      ended = true
      connection?.close()
      await connection?.exited
      throw error
    } finally {
      context.signal?.removeEventListener('abort', stopStarting)
    }
  }

  /**
   * Codex takes a relative turn count, so repeating a rewind whose reply was lost could drop more turns.
   * Each rewind is remembered until Codex confirms it, and the next one first checks whether it happened.
   */
  async function rewind(
    connection: CodexConnection,
    sessionId: string,
    stored: StoredThread,
    turns: number
  ): Promise<void> {
    const { unconfirmedRewind: earlier, ...rest } = stored
    // The dropped turns can hold the last message about skills, so the next turn has to say again what applies.
    const confirmed: StoredThread = { ...rest, skills: rest.named ? null : '' }
    const { threadId } = confirmed
    const { thread } = await connection.request<{ thread: { turns?: Array<{ id: string }> } }>('thread/read', {
      threadId,
      includeTurns: true
    })
    const turnIds = (thread.turns ?? []).map((turn) => turn.id)
    if (earlier && !thread.turns) {
      throw new Error('Codex did not list the turns, so the earlier rewind could not be checked.')
    }
    if (earlier && !turnIds.includes(earlier.firstDropped)) {
      threads.set(sessionId, confirmed)
      if (earlier.turns === turns && earlier.kept === turnIds.length) {
        return
      }
      throw new Error('The earlier rewind did happen. Rewind again only if you want to drop more turns.')
    }
    const kept = Math.max(0, turnIds.length - turns)
    const firstDropped = turnIds[kept]
    if (firstDropped === undefined) {
      throw new Error('Codex did not list any turns to rewind.')
    }
    const unconfirmedRewind: UnconfirmedRewind = { turns, firstDropped, kept, stopping: false }
    threads.set(sessionId, { ...confirmed, unconfirmedRewind })
    try {
      await connection.request('thread/rollback', { threadId, numTurns: turns })
    } catch (error) {
      if (error instanceof CodexRpcError) {
        throw error
      }
      // A process that is still stopping could apply the rewind after the next one checks for it.
      if (!(await connection.closeAndWait())) {
        unconfirmedRewind.stopping = true
        void connection.exited.then(() => {
          unconfirmedRewind.stopping = false
        })
        throw new Error(
          'Codex did not confirm the rewind and is still stopping. Wait a moment, then send the same rewind again.'
        )
      }
      throw new Error(
        'Codex did not confirm the rewind. Send the same rewind again to finish it. It will not drop more turns.'
      )
    }
    threads.set(sessionId, confirmed)
  }

  async function control(context: AdapterControlContext, action: AdapterControl): Promise<void> {
    const stored = threads.get(context.sessionId)
    if (!stored) {
      throw new Error('That Codex session cannot be changed.')
    }
    refuseWhileStopping(stored)
    const { threadId } = stored
    if (action.type === 'goal' && action.objective !== null && !action.paused) {
      throw new Error('Send the goal with a message so Codex can start working on it.')
    }

    let settleCompact: ((error?: Error) => void) | undefined
    const connection = await connectCodex(
      launch,
      {
        // Nothing here should need approval. An unanswered request is dropped when the process closes.
        ...SILENT_HANDLERS,
        onNotification: (method, raw) => {
          const params = (raw ?? {}) as NotificationParams
          if (params.threadId !== threadId) {
            return
          }
          if (method === 'item/completed' && params.item?.type === 'contextCompaction') {
            settleCompact?.()
          }
          if (method === 'turn/completed' && params.turn && params.turn.status !== 'completed') {
            settleCompact?.(new Error(params.turn.error?.message ?? 'Codex could not compact the session.'))
          }
        },
        onExit: () => settleCompact?.(new Error('Codex stopped before it finished.'))
      },
      { cwd: context.cwd, signal: context.signal }
    )
    try {
      await connection.request('thread/resume', { threadId, cwd: context.cwd, sandbox: 'read-only' })
      if (action.type === 'rewind') {
        await rewind(connection, context.sessionId, stored, action.turns)
        return
      }
      if (action.type === 'goal') {
        const { objective } = action
        await (objective === null
          ? connection.request('thread/goal/clear', { threadId })
          : connection.request('thread/goal/set', { threadId, objective, status: 'paused' }))
        const status = objective === null ? null : 'paused'
        context.emit({ type: 'goal', sessionId: context.sessionId, objective, status })
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const compacted = new Promise<void>((resolve, reject) => {
        settleCompact = (error) => (error ? reject(error) : resolve())
        timer = setTimeout(() => reject(new Error('Codex did not compact the session in time.')), COMPACT_TIMEOUT_MS)
        context.signal.addEventListener('abort', () => reject(new Error('Compacting was stopped.')), { once: true })
      })
      try {
        await Promise.all([connection.request('thread/compact/start', { threadId }), compacted])
      } finally {
        clearTimeout(timer)
      }
      context.emit({ type: 'compacted', sessionId: context.sessionId })
    } finally {
      // The session counts as busy until this returns, and its folder until the process is gone.
      if (!(await connection.closeAndWait())) {
        context.hold(connection.exited)
      }
    }
  }

  return {
    provider: 'codex',
    capabilities: () => CODEX_CAPABILITIES,
    probe,
    signIn: (signal) => runVendorSignIn('codex', launch.command, { env: launch.env, signal }),
    usageLimits,
    start: (context) => run(context, null),
    resume: async (context) => {
      const stored = threads.get(context.sessionId)
      if (!stored) {
        throw new Error('That Codex session cannot be resumed.')
      }
      refuseWhileStopping(stored)
      return run(context, stored)
    },
    control
  }
}
