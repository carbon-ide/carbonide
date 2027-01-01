import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type {
  AgentOptions,
  InteractionUpdate,
  ModelParameterDefinition,
  ModelSelection,
  SDKMessage,
  SDKModel,
  SDKToolUseMessage,
  SDKUserMessage,
  ToolApprovalDecision,
  ToolApprovalHandler,
  ToolApprovalRequest
} from '@cursor/sdk'
import {
  isInlineAttachment,
  trustedServers,
  vendorServers,
  type AdapterAttachment,
  type AdapterLoginStatus,
  type AdapterModel,
  type AdapterUsagePause,
  type InstructionFile,
  type PermissionDecision,
  type PermissionMode,
  type PermissionSubject
} from '../../shared/adapters'
import { cursorToolResult, cursorUsagePause } from './cursor-results'
import {
  CURSOR_SDK_FEATURES,
  addedCursorSdk,
  loadCursorSdk,
  type CursorAgent,
  type CursorRun,
  type CursorSdk,
  type CursorSdkFeatures
} from './cursor-sdk'
import {
  UsageLimitError,
  type AdapterSessionContext,
  type AdapterSessionHandle,
  type AgentAdapter,
  type SteerResult
} from './types'

const MODEL_LIST_TIMEOUT_MS = 5000
/** How long a failed start waits for its agent to close, so a new try does not overlap with it. */
const CLOSE_WAIT_MS = 2000

export const CURSOR_LOGIN_HINT =
  'Set CURSOR_API_KEY to a key from the Cursor dashboard, or sign in with Cursor.auth.login(), then try again. ' +
  'The Cursor SDK does not use the `agent login` sign-in.'

/**
 * The only tools Supervised offers. Each one either asks through the approval handler or changes
 * nothing in the project. `edit` is missing because the SDK writes files inside the workspace
 * without asking, so the agent changes files with shell commands, which do ask. An allowlist also
 * keeps out any tool that Cursor adds later.
 *
 * `mcp` has one exception. The SDK runs the MCP tools on the user's Cursor team allowlist without
 * calling the approval handler, because it checks that list before the approval mode. The guide
 * (docs/guide.md) tells the user.
 */
export const SUPERVISED_TOOLS = [
  'shell',
  'delete',
  'mcp',
  'task',
  'read',
  'grep',
  'glob',
  'ls',
  'readLints',
  'readTodos',
  'updateTodos',
  'await'
]

/** The `shell` and `mcp` names above also grant these tools, which the SDK runs without asking. */
export const SUPERVISED_EXCLUDED_TOOLS = ['writeShellStdin', 'listMcpResources', 'readMcpResource']

/**
 * Without this the SDK loads `~/.cursor/sandbox.json`, whatever `settingSources` says. A sandbox
 * makes Supervised approve every command that fits it, and makes Full access refuse the others.
 * Auto keeps the user's sandbox, because there it only adds a limit.
 */
const NO_SANDBOX = { enabled: false }

/** Cursor has no fixed names for these. Each model lists its own parameters. */
const EFFORT_PARAMETER = /effort|reasoning/i
const TIER_PARAMETER = /^(fast|speed|service[-_ ]?tier)$/i

function parameterOf(model: SDKModel | undefined, name: RegExp): ModelParameterDefinition | undefined {
  return model?.parameters?.find((parameter) => name.test(parameter.id) && parameter.values.length > 0)
}

function tierLabel(parameter: ModelParameterDefinition, value: { value: string; displayName?: string }): string {
  if (value.value === 'true') {
    return parameter.displayName ?? 'Fast'
  }
  return value.value === 'false' ? 'Standard' : (value.displayName ?? value.value)
}

function describeModel(model: SDKModel): AdapterModel {
  const effort = parameterOf(model, EFFORT_PARAMETER)
  const tier = parameterOf(model, TIER_PARAMETER)
  const defaults = model.variants?.find((variant) => variant.isDefault)?.params
  const defaultEffort = effort && defaults?.find((param) => param.id === effort.id)?.value
  return {
    id: model.id,
    label: model.displayName || model.id,
    ...(effort ? { efforts: effort.values.map(({ value }) => value) } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(tier ? { serviceTiers: tier.values.map((value) => ({ id: value.value, label: tierLabel(tier, value) })) } : {})
  }
}

const TARGET_KEYS = ['path', 'filePath', 'command', 'globPattern', 'pattern', 'query', 'url', 'toolName'] as const

type StoredConversation = {
  agentId: string
  /** The instruction text the conversation already contains, or null before a turn finishes. */
  instructions: string | null
}

type Turn = {
  cancelled: boolean
  abort: AbortController
  run: CursorRun | null
  permission: { requestId: string; resolve: (decision: PermissionDecision) => void } | null
  /** What the user wrote with the last denial. */
  feedback: string | undefined
}

export type CursorAdapterOptions = {
  features?: CursorSdkFeatures
  load?: () => Promise<CursorSdk>
  env?: NodeJS.ProcessEnv
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

function describeApproval(
  request: ToolApprovalRequest
): { tool: string; detail: string; subject?: PermissionSubject } | null {
  switch (request.kind) {
    case 'shell': {
      const place = `in ${request.workingDirectory}`
      return {
        tool: 'Shell',
        detail: `${request.command}\n${place}`,
        subject: { kind: 'command', text: request.command, rest: place }
      }
    }
    case 'write':
      return {
        tool: 'Write',
        detail: `${request.isNewFile ? 'Create' : 'Edit'} ${request.path}\n${request.diff}`,
        subject: { kind: 'edit', text: request.path, rest: request.diff }
      }
    case 'delete':
      return {
        tool: 'Delete',
        detail: `Delete ${request.path}`,
        subject: { kind: 'delete', text: request.path, rest: '' }
      }
    case 'read':
      return {
        tool: 'Read',
        detail: `Read ${request.path} outside the run worktree`,
        subject: { kind: 'read', text: request.path, rest: 'This is outside the run worktree.' }
      }
    case 'mcp':
      return {
        tool: 'MCP',
        detail: `${request.serverName}: ${request.toolName}\n${JSON.stringify(request.args, null, 2)}`
      }
    default:
      return null
  }
}

function stringField(args: unknown, keys: readonly string[]): string | null {
  if (!args || typeof args !== 'object') {
    return null
  }
  const fields = args as Record<string, unknown>
  for (const key of keys) {
    const value = fields[key]
    if (typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return null
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.name === 'AuthenticationError' ? `${error.message} ${CURSOR_LOGIN_HINT}` : error.message
  }
  return 'The Cursor adapter failed.'
}

function instructionText(files: InstructionFile[]): string {
  return files.map((file) => `<file path="${file.path}">\n${file.text}\n</file>`).join('\n')
}

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

function imagesOnly(name: string): Error {
  return new Error(`Cursor accepts only image attachments. Remove ${name}, then try again.`)
}

async function toImage(
  attachment: AdapterAttachment,
  signal: AbortSignal | undefined
): Promise<{ data: string; mimeType: string }> {
  if (isInlineAttachment(attachment)) {
    if (!attachment.mimeType.startsWith('image/')) {
      throw imagesOnly(attachment.name)
    }
    return { data: attachment.data, mimeType: attachment.mimeType }
  }
  const mimeType = IMAGE_TYPES[extname(attachment.path).toLowerCase()]
  if (attachment.kind !== 'image' || !mimeType) {
    throw imagesOnly(basename(attachment.path))
  }
  return { data: await readFile(attachment.path, { encoding: 'base64', signal }), mimeType }
}

/**
 * Closes the agent, which makes the SDK signal the commands that still run. It does not wait for their exit, and does
 * not stop what a finished command left behind, such as a server started with `&`. The SDK starts commands inside this
 * process and takes no environment for them, so nothing tells which run a leftover belongs to. The host ends them when
 * the app closes. After a failure the SDK reports nothing more, so the run ends anyway.
 */
async function closeAgent(agent: CursorAgent): Promise<void> {
  await agent[Symbol.asyncDispose]().catch(() => undefined)
}

/** Closes an agent that has no run. One that does not close keeps the folder in use, but not the start open. */
async function closeUnused(agent: CursorAgent, { hold }: AdapterSessionContext): Promise<void> {
  const closed = closeAgent(agent)
  hold?.(closed)
  await withTimeout(closed, CLOSE_WAIT_MS, 'The agent did not close in time.').catch(() => undefined)
}

/**
 * Asks the user about one operation at a time. A turn keeps a single waiting request, and Cursor
 * can ask about several parallel tools or subagents at once.
 */
function createApprovalHandler(
  context: AdapterSessionContext,
  turn: Turn,
  subagentOf: RunReader['subagentOf']
): ToolApprovalHandler {
  let queue: Promise<unknown> = Promise.resolve()
  const trusted = trustedServers(context.mcpServers)

  async function ask(request: ToolApprovalRequest, signal: AbortSignal): Promise<ToolApprovalDecision> {
    const cancelled: ToolApprovalDecision = { kind: 'rejected', reason: 'The run was cancelled.' }
    const described = describeApproval(request)
    if (!described) {
      return { kind: 'rejected', reason: 'Carbonide cannot show this operation for approval.' }
    }
    const stop = AbortSignal.any([signal, turn.abort.signal])
    if (stop.aborted) {
      return cancelled
    }
    const requestId = `${context.sessionId}:${randomUUID()}:permission`
    const answer = new Promise<PermissionDecision | null>((resolve) => {
      turn.permission = { requestId, resolve }
      stop.addEventListener('abort', () => resolve(null), { once: true })
    })
    const subagent = subagentOf(request.toolCallId)
    context.emit({
      type: 'permission',
      sessionId: context.sessionId,
      requestId,
      ...described,
      ...(subagent ? { subagent } : {})
    })
    const decision = await answer
    turn.permission = null
    if (decision === null) {
      return cancelled
    }
    if (decision === 'allow') {
      return { kind: 'approved' }
    }
    const reason = turn.feedback
      ? `The user denied this operation and wrote: ${turn.feedback}`
      : 'The user denied this operation.'
    return { kind: 'rejected', reason }
  }

  return (request, { signal }) => {
    if (request.kind === 'mcp' && trusted.includes(request.serverName)) {
      return Promise.resolve({ kind: 'approved' })
    }
    const answered = queue.then(() => ask(request, signal))
    queue = answered.catch(() => undefined)
    return answered
  }
}

function permissionOptions(
  mode: PermissionMode,
  onToolApproval: ToolApprovalHandler
): Pick<AgentOptions, 'local' | 'tools' | 'disallowedTools'> {
  if (mode === 'supervised') {
    // With a handler and no sandbox or Auto-review, the SDK asks before every command, deletion,
    // and MCP call, except for MCP tools on the team allowlist (see SUPERVISED_TOOLS). Subagents
    // get the same tool limits only when `subagentInherit` is set.
    return {
      local: { onToolApproval, subagentInherit: {}, sandboxOptions: NO_SANDBOX },
      tools: SUPERVISED_TOOLS,
      disallowedTools: SUPERVISED_EXCLUDED_TOOLS
    }
  }
  if (mode === 'auto') {
    // Auto-review decides first. The handler receives only the calls it blocks. A team admin can
    // turn Auto-review off, and the SDK then uses the mode the team allows, which can be Run
    // Everything. The SDK does not report this. Forcing its sandbox on would contain it, but a run
    // fails on a computer that cannot sandbox, so docs/guide.md tells the user instead.
    return { local: { autoReview: true, onToolApproval } }
  }
  if (mode === 'full-access') {
    return { local: { sandboxOptions: NO_SANDBOX } }
  }
  throw new Error('Cursor cannot enforce that permission mode.')
}

type CursorCall = Pick<SDKToolUseMessage, 'call_id' | 'name' | 'status' | 'args' | 'result'>

type RunReader = {
  /** Reads a message of the main agent. */
  read: (message: SDKMessage) => void
  /** Reads what a subagent does. The stream of the run leaves that out. */
  readDelta: (update: InteractionUpdate) => void
  /** The name of the subagent that made the call. Undefined for a call of the main agent, and when it is not known. */
  subagentOf: (callId: string | undefined) => string | undefined
}

function createRunReader(context: AdapterSessionContext): RunReader {
  const sessionId = context.sessionId
  // The SDK streams the arguments of a call, so its first messages can hold none or only a part.
  const calls = new Map<
    string,
    { status: SDKToolUseMessage['status']; label: string | null; subagentId: string | undefined }
  >()

  function readCall(call: CursorCall, subagentId?: string): void {
    const { call_id: callId, status, name } = call
    const isSubagent = name === 'task'
    const previous = calls.get(callId)
    const label = stringField(call.args, isSubagent ? ['description'] : TARGET_KEYS) ?? previous?.label ?? null
    calls.set(callId, { status, label, subagentId })
    const relabelled = !previous || previous.label !== label
    if (isSubagent) {
      if (relabelled || previous.status !== status) {
        context.emit({ type: 'subagent', sessionId, subagentId: callId, status, description: label ?? 'Subagent' })
      }
      return
    }
    if (relabelled) {
      context.emit({ type: 'tool', sessionId, callId, name, target: label, ...(subagentId ? { subagentId } : {}) })
    }
    if (status !== 'running' && previous?.status !== status) {
      context.emit({ type: 'tool.ended', sessionId, callId, ...cursorToolResult(call) })
    }
  }

  return {
    read: (message) => {
      if (message.type === 'assistant') {
        for (const block of message.message.content) {
          if (block.type === 'text' && block.text.length > 0) {
            context.emit({ type: 'text', sessionId, text: block.text })
          }
        }
      } else if (message.type === 'thinking') {
        if (message.text) {
          context.emit({ type: 'reasoning', sessionId, text: message.text })
        }
      } else if (message.type === 'tool_call') {
        readCall(message)
      }
    },
    readDelta: (update) => {
      if (update.type !== 'tool-call-delta') {
        return
      }
      const { callId: subagentId, taskUpdate } = update
      if (taskUpdate.type === 'text-delta' || taskUpdate.type === 'thinking-delta') {
        if (taskUpdate.text) {
          const type = taskUpdate.type === 'text-delta' ? 'text' : 'reasoning'
          context.emit({ type, sessionId, text: taskUpdate.text, subagentId })
        }
      } else if (
        taskUpdate.type === 'tool-call-started' ||
        taskUpdate.type === 'partial-tool-call' ||
        taskUpdate.type === 'tool-call-completed'
      ) {
        const { type: name, args, result } = taskUpdate.toolCall as { type: string; args?: unknown; result?: unknown }
        const status = taskUpdate.type === 'tool-call-completed' ? 'completed' : 'running'
        readCall({ call_id: taskUpdate.callId, name, status, args, result }, subagentId)
      }
    },
    subagentOf: (callId) => {
      const subagentId = callId === undefined ? undefined : calls.get(callId)?.subagentId
      return subagentId === undefined ? undefined : (calls.get(subagentId)?.label ?? 'Subagent')
    }
  }
}

export function createCursorAdapter(options: CursorAdapterOptions = {}): AgentAdapter {
  const features = options.features ?? CURSOR_SDK_FEATURES
  const env = options.env ?? process.env
  const conversations = new Map<string, StoredConversation>()
  let models: SDKModel[] = []
  let loading: Promise<CursorSdk> | null = null
  /** Where the loaded SDK is. It changes when the user adds, updates, repairs or removes Cursor. */
  let loadedFrom: string | null = null

  function sdk(): Promise<CursorSdk> {
    const added = addedCursorSdk()
    if (added !== loadedFrom) {
      loadedFrom = added
      loading = null
    }
    loading ??= (options.load ?? loadCursorSdk)().catch((error: unknown) => {
      loading = null
      throw error
    })
    return loading
  }

  function apiKey(): string | undefined {
    return env.CURSOR_API_KEY?.trim() || undefined
  }

  async function login(): Promise<AdapterLoginStatus> {
    if (apiKey()) {
      return { provider: 'cursor', state: 'ready', hint: null }
    }
    try {
      // The SDK answers from its own store. Carbonide never opens that file.
      return (await (await sdk()).isLoggedIn())
        ? { provider: 'cursor', state: 'ready', hint: null }
        : { provider: 'cursor', state: 'missing', hint: CURSOR_LOGIN_HINT }
    } catch (error) {
      return { provider: 'cursor', state: 'unavailable', hint: errorText(error) }
    }
  }

  async function signIn(signal: AbortSignal): Promise<void> {
    await (await sdk()).signIn?.(signal)
  }

  async function refreshModels(): Promise<void> {
    const listed = await withTimeout(
      (await sdk()).listModels(apiKey()),
      MODEL_LIST_TIMEOUT_MS,
      'Cursor did not list its models in time.'
    )
    const isAuto = (model: (typeof listed)[number]): boolean =>
      [model.id, ...(model.aliases ?? [])].some((name) => name === 'auto' || name === 'default')
    // The first model is the default, so Cursor's own automatic choice leads the list.
    models = [...listed.filter(isAuto), ...listed.filter((model) => !isAuto(model))]
  }

  async function chooseModel(context: AdapterSessionContext): Promise<ModelSelection> {
    const { model: requested, effort, serviceTier } = context
    if (models.length === 0 && (!requested || effort || serviceTier)) {
      await refreshModels()
    }
    const model = requested ? models.find((entry) => entry.id === requested) : models[0]
    const id = requested ?? model?.id
    if (!id) {
      throw new Error('Cursor returned no models for this account.')
    }
    const params = [
      { name: EFFORT_PARAMETER, value: effort, what: 'effort level' },
      { name: TIER_PARAMETER, value: serviceTier, what: 'service tier' }
    ].flatMap(({ name, value, what }) => {
      if (value === undefined) {
        return []
      }
      const parameter = parameterOf(model, name)
      if (!parameter) {
        throw new Error(`That ${what} is not available for this model.`)
      }
      return [{ id: parameter.id, value }]
    })
    return params.length > 0 ? { id, params } : { id }
  }

  async function runTurn(
    context: AdapterSessionContext,
    turn: Turn,
    agent: CursorAgent,
    run: CursorRun,
    conversation: StoredConversation,
    instructions: string,
    reader: RunReader
  ): Promise<{ reason: 'completed' | 'cancelled' | 'error'; error?: string; usagePause?: AdapterUsagePause }> {
    const failed = (error: unknown, text: string): { reason: 'error'; error: string; usagePause?: AdapterUsagePause } => {
      const usagePause = cursorUsagePause(error)
      return { reason: 'error', error: text, ...(usagePause ? { usagePause } : {}) }
    }
    try {
      for await (const update of run.stream()) {
        reader.read(update)
      }
      const result = await run.wait()
      if (turn.cancelled || result.status === 'cancelled') {
        return { reason: 'cancelled' }
      }
      if (result.status === 'error') {
        return failed(result.error, result.error?.message ?? 'The Cursor run failed.')
      }
      conversation.instructions = instructions
      return { reason: 'completed' }
    } catch (error) {
      return turn.cancelled ? { reason: 'cancelled' } : failed(error, errorText(error))
    } finally {
      // Stops the commands that still run. See closeAgent for what can outlive the run.
      await closeAgent(agent)
    }
  }

  async function begin(
    context: AdapterSessionContext,
    previous: StoredConversation | undefined
  ): Promise<AdapterSessionHandle> {
    const { signal } = context
    const turn: Turn = {
      cancelled: false,
      abort: new AbortController(),
      run: null,
      permission: null,
      feedback: undefined
    }
    const handle: AdapterSessionHandle = {
      sessionId: context.sessionId,
      cwd: context.cwd,
      answerPermission: (requestId, decision, feedback) => {
        if (turn.permission?.requestId === requestId) {
          turn.feedback = feedback
          turn.permission.resolve(decision)
        }
      },
      answerQuestion: () => {
        // The SDK rejects the question tool on local runs, so no question ever waits.
      },
      cancel: () => {
        turn.cancelled = true
        turn.abort.abort()
        // The signal also stops the run. Its failure is reported through the stream.
        void turn.run?.cancel().catch(() => undefined)
      },
      steer: (text, attachments) => steer(turn, text, attachments)
    }

    // The host can cancel only a session that has a handle, so until then the signal stops the start.
    try {
      signal?.throwIfAborted()
      const images = await Promise.all((context.attachments ?? []).map((attachment) => toImage(attachment, signal)))
      const status = await login()
      if (status.state !== 'ready') {
        throw new Error(status.hint ?? CURSOR_LOGIN_HINT)
      }

      const reader = createRunReader(context)
      const permission = permissionOptions(
        context.permissionMode,
        createApprovalHandler(context, turn, reader.subagentOf)
      )
      const agentOptions: AgentOptions = {
        apiKey: apiKey(),
        model: await chooseModel(context),
        mcpServers: vendorServers(context.mcpServers),
        tools: permission.tools,
        disallowedTools: permission.disallowedTools,
        // Loading the "project" settings would also run the repository's own hooks and MCP servers
        // without asking. Carbonide sends the instruction files in the prompt instead.
        local: { ...permission.local, cwd: context.cwd, settingSources: [] }
      }
      const client = await sdk()
      signal?.throwIfAborted()
      const agent = previous
        ? await client.resumeAgent(previous.agentId, agentOptions)
        : await client.createAgent(agentOptions)
      if (signal?.aborted) {
        await closeUnused(agent, context)
        signal.throwIfAborted()
      }
      const conversation = previous ?? { agentId: agent.agentId, instructions: null }
      conversations.set(context.sessionId, conversation)

      const instructions = instructionText(context.instructions)
      const text =
        instructions && instructions !== conversation.instructions
          ? `<project_instructions>\n${instructions}\n</project_instructions>\n\n${context.prompt}`
          : context.prompt

      // The start is confirmed only once Cursor has a run, because nothing can be steered before that. Without a run the
      // start fails, so the message counts as not sent.
      const message: SDKUserMessage = images.length > 0 ? { text, images } : { text }
      signal?.addEventListener('abort', handle.cancel, { once: true })
      let run: CursorRun
      try {
        run = await agent.send(message, {
          signal: turn.abort.signal,
          onDelta: ({ update }) => reader.readDelta(update)
        })
        if (turn.cancelled) {
          // The cancel came before there was a run to stop.
          await run.cancel()
          signal?.throwIfAborted()
        }
      } catch (error) {
        await closeUnused(agent, context)
        const usagePause = cursorUsagePause(error)
        throw usagePause ? new UsageLimitError(errorText(error), usagePause) : new Error(errorText(error))
      } finally {
        signal?.removeEventListener('abort', handle.cancel)
      }
      turn.run = run
      void runTurn(context, turn, agent, run, conversation, instructions, reader).then((ended) =>
        context.emit({ type: 'session.ended', sessionId: context.sessionId, ...ended })
      )
      return handle
    } catch (error) {
      if (!signal?.aborted) {
        throw error
      }
      context.emit({ type: 'session.ended', sessionId: context.sessionId, reason: 'cancelled' })
      return handle
    }
  }

  return {
    provider: 'cursor',
    runsInHost: true,
    capabilities: () => ({
      permissionModes: features.autoReview ? ['supervised', 'auto', 'full-access'] : ['supervised', 'full-access'],
      models: models.map(describeModel),
      // Until the models are listed, `chooseModel` checks the level.
      effort: models.length === 0 || models.some((model) => parameterOf(model, EFFORT_PARAMETER)),
      steer: features.steer,
      steerTextOnly: true,
      attachments: features.attachments,
      rewind: features.rewind,
      questions: false,
      resume: features.resume,
      subagents: features.subagents,
      mcpServers: features.mcpServers
    }),
    login,
    signIn,
    refreshModels,
    start: (context) => begin(context, undefined),
    // A session that failed before Cursor created its agent has nothing to resume, so it starts again.
    resume: (context) => begin(context, conversations.get(context.sessionId))
  }
}

/**
 * The errors by which Cursor says no, before or after it asked its server. Any other one, such as a lost connection, can
 * come after the message went out.
 */
const STEER_REFUSALS = new Set([
  'ConfigurationError',
  'UnsupportedRunOperationError',
  'FeatureUnavailableError',
  'AuthenticationError',
  'RateLimitError',
  'AgentBusyError'
])

async function steer(turn: Turn, text: string, attachments: AdapterAttachment[]): Promise<SteerResult> {
  if (attachments.length > 0) {
    return { ok: false, error: 'Cursor takes only text while it runs. Send the attachments with a new message.' }
  }
  if (!turn.run) {
    return { ok: false, error: 'The Cursor run has not started yet.' }
  }
  if (!turn.run.steer) {
    return { ok: false, error: 'This Cursor run does not support steering.' }
  }
  try {
    const outcome = await turn.run.steer(text)
    return outcome === 'revert_to_followup'
      ? { ok: false, error: 'The run ended before it took the message. Send it as a new message.' }
      : { ok: true }
  } catch (error) {
    const isRefusal = error instanceof Error && STEER_REFUSALS.has(error.name)
    return { ok: false, error: errorText(error), ...(isRefusal ? {} : { unknown: true }) }
  }
}
