import { randomUUID, type UUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import type {
  CanUseTool,
  HookCallback,
  Options,
  PermissionMode as ClaudePermissionMode,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
  SettingSource
} from '@anthropic-ai/claude-agent-sdk'
import {
  EMPTY_CAPABILITIES,
  PERMISSION_MODES,
  VENDOR_LOGIN_HINTS,
  isAdapterEffort,
  trustedServers,
  vendorServers,
  type AdapterCapabilities,
  type AdapterMcpServers,
  type AdapterQuestionOption,
  type AdapterUsagePause,
  type AdapterUsageWindow,
  type PermissionMode,
  type PermissionSubject,
  type SubagentStatus
} from '../../shared/adapters'
import { isRecord, type McpCall } from '../../shared/mcp-apps'
import { loadClaudeSdk, resolveClaudeBinary, type ClaudeBinary } from './claude-binary'
import { createPromptInput, extraInstructions, userMessage } from './claude-input'
import { CLAUDE_CANCEL_GRACE_MS } from '../stop-times'
import { claudeProcess, type ClaudeProcess } from './claude-process'
import { toolResults } from './claude-results'
import { projectRestrictions } from './claude-rules'
import { detectVendorLogin, envForVendor, runVendorCommand, runVendorSignIn } from './login'
import { gapBefore, type LastWritten } from './text-gap'
import type {
  AdapterSessionContext,
  AdapterSessionHandle,
  AgentAdapter,
  CommandRunner
} from './types'

export type ClaudeSdk = {
  query: (params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query
  BUILTIN_TOOL_NAMES: readonly string[]
  resolveSettings: (options: {
    cwd: string
    settingSources: SettingSource[]
  }) => Promise<{ effective: { model?: string; env?: Record<string, string | undefined> } }>
}

type Conversation = {
  /** Claude's own session id. Null until Claude reports it, and after a rewind to the first prompt. */
  claudeSessionId: string | null
  /** Set by a rewind: the last entry the next turn keeps. */
  resumeAt: string | null
  lastEntry: string | null
  checkpoints: Array<{ id: string; keep: string | null }>
  /** The last answers came from a model that the user chose. Claude keeps it on resume unless another one is named. */
  modelChosen: boolean
  /** What the subagents wrote last. Claude can resume one in a later turn, where the chat adds to the same entry. */
  lastWritten: LastWritten
}

type Ask = { requestId: string; settle: (answer: string | null) => void }

const CLAUDE_MODES: Record<PermissionMode, ClaudePermissionMode> = {
  supervised: 'default',
  'accept-edits': 'acceptEdits',
  auto: 'auto',
  'full-access': 'bypassPermissions'
}

/** `project` lets the session find CLAUDE.md and the project's skills, but also runs its hooks and MCP servers unasked. */
const TRUSTED_SOURCES: SettingSource[] = ['user', 'project', 'local']
const UNTRUSTED_SOURCES: SettingSource[] = ['user']

/** For a Claude process that never runs a turn, so nothing from the project or the user's setup starts with it. */
const QUIET_OPTIONS: Options = {
  settingSources: UNTRUSTED_SOURCES,
  settings: { disableAllHooks: true },
  settingsDelivery: 'argv',
  strictMcpConfig: true
}

const SERVICE_TIERS = [
  { id: 'standard', label: 'Standard' },
  { id: 'fast', label: 'Fast' }
]

const WEEK_MINUTES = 10_080

/**
 * The plan limits that Claude reports in fields of their own. One with a `model` counts only for models of that name.
 * Claude lists the weekly limits of other models in `model_scoped`.
 */
const LIMIT_WINDOWS = [
  { key: 'five_hour', label: '5 hours', minutes: 300, model: '' },
  { key: 'seven_day', label: '7 days', minutes: WEEK_MINUTES, model: '' },
  { key: 'seven_day_opus', label: '7 days, Opus', minutes: WEEK_MINUTES, model: 'opus' },
  { key: 'seven_day_sonnet', label: '7 days, Sonnet', minutes: WEEK_MINUTES, model: 'sonnet' }
] as const

/** Makes a display name such as `Fable 5.2` comparable with a model id such as `claude-fable-5-2`. */
function nameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
}

const SMALL_WINDOW = 200_000
const LARGE_WINDOW = 1_000_000
/** The first version of each family that Claude Code runs with the large window. */
const LARGE_WINDOW_SINCE: Record<string, readonly [number, number]> = {
  fable: [0, 0],
  opus: [4, 7],
  sonnet: [5, 0],
  haiku: [5, 5]
}

/** The window that Claude Code gives a model by its full name. The small one when the name is not known. */
function windowByName(name: string): number {
  if (name.endsWith('[1m]')) {
    return LARGE_WINDOW
  }
  // The minor version is short. A longer number is the date of the model.
  const [, family = '', major, minor = '0'] = /(fable|opus|sonnet|haiku)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?/.exec(name) ?? []
  const since = LARGE_WINDOW_SINCE[family]
  if (!since) {
    return SMALL_WINDOW
  }
  const isLarge = Number(major) > since[0] || (Number(major) === since[0] && Number(minor) >= since[1])
  return isLarge ? LARGE_WINDOW : SMALL_WINDOW
}

/** What the user is told about a server that Claude could not use, by the status that Claude reports. */
const SERVER_PROBLEMS: Record<string, string | undefined> = {
  'needs-auth': 'asks you to sign in. Open Settings and choose Sign in, then send your next message.',
  failed: 'did not start, so the agent works without it. Check it in Settings.'
}

const INSTALL_HINT = 'Install Claude and sign in with the vendor tool, then try again.'
const PROBE_TIMEOUT_MS = 20000
const VERSION_TIMEOUT_MS = 4000
/** The first Claude Code that reads MCP servers from stdin. An older one exits at startup when a session has any. */
const MCP_SERVERS_SINCE = [2, 1, 326] as const
const SUGGESTION_WAIT_MS = 2500
const MAX_DETAIL = 100_000
const MAX_TARGET = 4096

function withTimeout<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

/** The SDK leaves out why Claude stopped when it did not start the process itself, so its error output is added. */
function withErrorOutput(error: unknown, claude: ClaudeProcess): string {
  const message = error instanceof Error ? error.message : 'Claude stopped with an error.'
  return [message, claude.errorOutput()].filter(Boolean).join('\n')
}

function toolTarget(input: unknown): string | null {
  if (!input || typeof input !== 'object') {
    return null
  }
  const fields = input as Record<string, unknown>
  for (const key of ['file_path', 'notebook_path', 'command', 'path', 'pattern', 'url', 'query', 'description']) {
    const value = fields[key]
    if (typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return null
}

/** A server name can have `__` in it too, so the longest known name that fits is the right one. */
function mcpCall(name: string, input: unknown, servers: AdapterMcpServers = {}): { mcp?: McpCall } {
  const [server] = Object.keys(servers)
    .filter((known) => name.startsWith(`mcp__${known}__`))
    .sort((left, right) => right.length - left.length)
  return server === undefined
    ? {}
    : { mcp: { server, tool: name.slice(`mcp__${server}__`.length), input: isRecord(input) ? input : {} } }
}

/** The whole input, because the user approves all of it. A lone field that names the target is shown as it is. */
function inputDetail(input: Record<string, unknown>): string {
  const target = Object.keys(input).length === 1 ? toolTarget(input) : null
  const text = target ?? JSON.stringify(input, null, 2)
  if (text.length <= MAX_DETAIL) {
    return text
  }
  const lines = [`Only the first ${MAX_DETAIL} of ${text.length} characters are shown.`]
  if (target === null) {
    lines.push(`Fields not shown in full below: ${cutText(cutFields(input).join(', '), MAX_TARGET)}`)
    // The cut can remove the field that names the target, so that field is also shown on its own.
    const named = toolTarget(input)
    if (named) {
      lines.push(cutText(named, MAX_TARGET))
    }
  }
  return [...lines, text.slice(0, MAX_DETAIL)].join('\n')
}

/** Says that it was cut before the text itself, so the text cannot hide or imitate the note. */
function cutText(text: string, limit: number): string {
  return text.length > limit ? `(first ${limit} of ${text.length} characters) ${text.slice(0, limit)}` : text
}

/** The names of the fields that end after the cut in the indented JSON of `input`. */
function cutFields(input: Record<string, unknown>): string[] {
  const names: string[] = []
  let end = '{'.length
  for (const [name, value] of Object.entries(input)) {
    const alone = JSON.stringify({ [name]: value }, null, 2)
    if (alone === '{}') {
      continue
    }
    // Every field adds its own text and a separator: the newline after the brace, or a comma and a newline.
    end += alone.length - '{\n\n}'.length + (end === 1 ? '\n'.length : ',\n'.length)
    if (end > MAX_DETAIL) {
      names.push(JSON.stringify(name))
    }
  }
  return names
}

function permissionDetail(input: string, options: Parameters<CanUseTool>[2], cwd?: string): string {
  const lines = [
    options.title,
    options.description,
    input,
    cwd && `in ${cwd}`,
    options.blockedPath,
    options.decisionReason,
    options.autoModeUnchecked ? 'The automatic safety check did not run for this call.' : undefined
  ]
  return [...new Set(lines.filter((line): line is string => !!line))].join('\n')
}

/** The field of a tool that says what it works on. */
const SUBJECTS: Record<string, { kind: PermissionSubject['kind']; field: string } | undefined> = {
  Bash: { kind: 'command', field: 'command' },
  Edit: { kind: 'edit', field: 'file_path' },
  MultiEdit: { kind: 'edit', field: 'file_path' },
  Write: { kind: 'edit', field: 'file_path' },
  NotebookEdit: { kind: 'edit', field: 'notebook_path' },
  Read: { kind: 'read', field: 'file_path' }
}

function permissionSubject(
  tool: string,
  input: Record<string, unknown>,
  options: Parameters<CanUseTool>[2],
  cwd?: string
): PermissionSubject | null {
  const { kind, field } = (Object.hasOwn(SUBJECTS, tool) && SUBJECTS[tool]) || {}
  const text = field === undefined ? undefined : input[field]
  if (!kind || typeof text !== 'string' || !text.trim() || JSON.stringify(input, null, 2).length > MAX_DETAIL) {
    return null
  }
  const others = Object.entries(input)
    .filter(([name]) => name !== field)
    // A text with more than one line stays in quotes, so it cannot look like a field of its own.
    .map(([name, value]) => `${name}: ${typeof value === 'string' && !/[\r\n]/.test(value) ? value : JSON.stringify(value)}`)
  const rest = permissionDetail(others.join('\n'), options, cwd)
  // The same command can do something else in another folder, so without the folder it cannot be always allowed.
  return { kind, text, rest, ...(kind !== 'command' ? {} : cwd ? { folder: cwd } : { cut: true }) }
}

type ClaudeQuestion = { question: string; options: AdapterQuestionOption[]; multiSelect: boolean }

function readQuestions(input: Record<string, unknown>): ClaudeQuestion[] {
  if (!Array.isArray(input.questions)) {
    return []
  }
  return (input.questions as Array<Partial<ClaudeQuestion> | null>).flatMap((entry) =>
    typeof entry?.question === 'string'
      ? [
          {
            question: entry.question,
            multiSelect: entry.multiSelect === true,
            options: (Array.isArray(entry.options) ? entry.options : []).map((option) => ({
              label: String(option.label),
              description: String(option.description ?? '')
            }))
          }
        ]
      : []
  )
}

/** Claude can look tools up only when it needs them. It must know from the start that it can delegate. */
function claudeServers(servers: AdapterMcpServers): Options['mcpServers'] {
  const trusted = trustedServers(servers)
  return Object.fromEntries(
    Object.entries(vendorServers(servers) ?? {}).map(([name, server]) => [
      name,
      trusted.includes(name) ? { ...server, alwaysLoad: true } : server
    ])
  )
}

export function createClaudeAdapter(
  options: {
    env?: NodeJS.ProcessEnv
    run?: CommandRunner
    loadSdk?: () => Promise<ClaudeSdk>
    resolveBinary?: (env: NodeJS.ProcessEnv) => ClaudeBinary | null
    cancelGraceMs?: number
    /** How long a finished turn stays open for a suggested next prompt. Zero asks for none. */
    suggestionWaitMs?: number
    killAfterMs?: number
  } = {}
): AgentAdapter {
  const env = options.env ?? process.env
  const loadSdk = options.loadSdk ?? loadClaudeSdk
  const resolveBinary = options.resolveBinary ?? resolveClaudeBinary
  const cancelGraceMs = options.cancelGraceMs ?? CLAUDE_CANCEL_GRACE_MS
  const suggestionWaitMs = options.suggestionWaitMs ?? SUGGESTION_WAIT_MS
  const conversations = new Map<string, Conversation>()
  let capabilities = EMPTY_CAPABILITIES
  let probing: Promise<void> | null = null
  let probed = false
  /** The full name behind a model of the list, for example of `default`. */
  const resolvedModels = new Map<string, string>()

  function login(): ReturnType<NonNullable<AgentAdapter['login']>> {
    return detectVendorLogin('claude', { env, run: options.run, command: resolveBinary(env)?.path })
  }

  async function signIn(signal: AbortSignal): Promise<void> {
    const binary = resolveBinary(env)
    if (!binary) {
      throw new Error(INSTALL_HINT)
    }
    await runVendorSignIn('claude', binary.path, { env, run: options.run, signal })
  }

  function processOptions(): Options {
    const binary = resolveBinary(env)
    if (!binary) {
      throw new Error(INSTALL_HINT)
    }
    return {
      // A turn ends with its result, so work must not outlive it in the background.
      env: { ...envForVendor('claude', env), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
      ...(binary.source === 'path' ? { pathToClaudeCodeExecutable: binary.path } : {})
    }
  }

  /**
   * The model a new session would get, in Claude's own order. `default` is the account's default, which skips the
   * user's settings, so it is named only when nothing else is configured.
   */
  async function defaultModel(sdk: ClaudeSdk, cwd: string, settingSources: SettingSource[]): Promise<string> {
    const settings = await sdk.resolveSettings({ cwd, settingSources }).then(
      ({ effective }) => effective,
      // Settings that cannot be read must not stop the turn.
      () => null
    )
    // Claude writes the environment of the settings over its own, so an empty value there cancels the inherited one.
    return (settings?.env?.ANTHROPIC_MODEL ?? env.ANTHROPIC_MODEL) || settings?.model || 'default'
  }

  /** Opens Claude without a prompt, so nothing is sent to a model. */
  async function withQuietQuery<Result>(
    read: (sdk: ClaudeSdk, query: Query) => Promise<Result>,
    timeoutMessage: string
  ): Promise<Result> {
    const sdk = await loadSdk()
    const input = createPromptInput()
    const query = sdk.query({
      prompt: input,
      options: {
        ...processOptions(),
        ...QUIET_OPTIONS,
        cwd: tmpdir(),
        persistSession: false,
        permissionMode: 'default',
        allowDangerouslySkipPermissions: true,
        canUseTool: async () => ({ behavior: 'deny', message: 'This session only reads capabilities.' })
      }
    })
    try {
      return await withTimeout(read(sdk, query), PROBE_TIMEOUT_MS, timeoutMessage)
    } finally {
      input.end()
      query.close()
    }
  }

  /** The SDK's own binary is new enough. The one that the user installed can be older. Null when it says no version. */
  async function takesMcpServers(): Promise<boolean | null> {
    const binary = resolveBinary(env)
    if (binary?.source !== 'path') {
      return true
    }
    const { stdout } = await (options.run ?? runVendorCommand)(binary.path, ['--version'], {
      timeoutMs: VERSION_TIMEOUT_MS,
      env: envForVendor('claude', env)
    })
    const version = /(\d+)\.(\d+)\.(\d+)/.exec(stdout)?.slice(1).map(Number)
    if (!version) {
      return null
    }
    const at = MCP_SERVERS_SINCE.findIndex((part, index) => part !== version[index])
    return at === -1 || version[at]! > MCP_SERVERS_SINCE[at]!
  }

  /** Records what Claude says it supports. */
  async function probe(): Promise<void> {
    const [declared, mcpServers] = await Promise.all([
      withQuietQuery(readCapabilities, 'Claude did not report its capabilities in time.'),
      takesMcpServers()
    ])
    // Without a version the last answer stays, because a session that has servers cannot go on without the support.
    capabilities = { ...declared, mcpServers: declared.mcpServers && (mcpServers ?? capabilities.mcpServers) }
  }

  function contextWindow(model: string | null): number {
    // The user can hold every model at the small window. Without a model, the user's own settings pick any of them.
    const held = !['', '0', 'false'].includes((env.CLAUDE_CODE_DISABLE_1M_CONTEXT ?? '').toLowerCase())
    if (held || model === null) {
      return SMALL_WINDOW
    }
    return windowByName((resolvedModels.get(model) ?? model).toLowerCase())
  }

  async function usageLimits(model: string | null): Promise<AdapterUsageWindow[]> {
    if (!capabilities.usageLimits) {
      return []
    }
    const { rate_limits: limits } = await withQuietQuery(
      (_sdk, query) => query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      'Claude did not report its usage limits in time.'
    )
    // Without a model, the user's own settings pick one that is not known here, so every limit is shown.
    const name = model === null ? null : nameKey(resolvedModels.get(model) ?? model)
    const reported = [
      ...LIMIT_WINDOWS.map((window) => ({ ...window, limit: limits?.[window.key] })),
      ...(limits?.model_scoped ?? []).map((limit) => ({
        label: `7 days, ${limit.display_name}`,
        minutes: WEEK_MINUTES,
        model: nameKey(limit.display_name),
        limit
      }))
    ]
    const windows = new Map<string, AdapterUsageWindow>()
    for (const { label, minutes, model: only, limit } of reported) {
      // Claude can report the same limit in a field of its own and in the list.
      const applies = name === null || name.includes(only)
      if (typeof limit?.utilization !== 'number' || !applies || windows.has(label)) {
        continue
      }
      const resetsAt = Date.parse(limit.resets_at ?? '') / 1000
      windows.set(label, {
        label,
        usedPercent: limit.utilization,
        windowMinutes: minutes,
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : null
      })
    }
    return [...windows.values()]
  }

  async function accepts(query: Query, mode: ClaudePermissionMode): Promise<boolean> {
    try {
      return (await query.setPermissionMode(mode))?.mode === mode
    } catch {
      return false
    }
  }

  async function readCapabilities(sdk: ClaudeSdk, query: Query): Promise<AdapterCapabilities> {
    const declared = await query.initializationResult()
    const permissionModes: PermissionMode[] = []
    for (const mode of PERMISSION_MODES) {
      if (await accepts(query, CLAUDE_MODES[mode])) {
        permissionModes.push(mode)
      }
    }
    const streams = typeof query.streamInput === 'function'
    const models = declared.models.map((model) => {
      const efforts = model.supportsEffort ? model.supportedEffortLevels?.filter(isAdapterEffort) : undefined
      if (model.resolvedModel) {
        resolvedModels.set(model.value, model.resolvedModel)
      }
      return {
        id: model.value,
        label: model.displayName,
        ...(efforts?.length ? { efforts } : {}),
        ...(model.supportsFastMode ? { serviceTiers: SERVICE_TIERS } : {})
      }
    })
    return {
      permissionModes,
      models,
      effort: models.some((model) => model.efforts),
      steer: streams,
      attachments: streams,
      rewind: true,
      questions: sdk.BUILTIN_TOOL_NAMES.includes('AskUserQuestion'),
      resume: true,
      compact: declared.commands.some((command) => command.name === 'compact'),
      plans: sdk.BUILTIN_TOOL_NAMES.includes('ExitPlanMode') && (await accepts(query, 'plan')),
      subagents: declared.agents.length > 0,
      mcpServers: typeof query.setMcpServers === 'function',
      usageLimits: typeof query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET === 'function',
      customModels: true
    }
  }

  function prepare({ refresh }: { refresh: boolean }): Promise<void> {
    // A failed or slow refresh keeps the last answer, because sessions that already work still depend on it.
    if (probed && !refresh) {
      return Promise.resolve()
    }
    probing ??= probe()
      .then(() => {
        probed = true
      })
      .finally(() => {
        probing = null
      })
    return probing
  }

  async function runTurn(
    context: AdapterSessionContext,
    conversation: Conversation,
    compacting = false
  ): Promise<AdapterSessionHandle> {
    const { sessionId, emit } = context
    if (context.plan && context.permissionMode === 'full-access') {
      // Claude does not hold back edits while planning once full access is unlocked.
      throw new Error('Choose a permission mode other than full access to plan first.')
    }
    const checkpointId = randomUUID()
    let first: SDKUserMessage
    let sdk: ClaudeSdk
    let model = context.model
    const settingSources = context.trustProject ? TRUSTED_SOURCES : UNTRUSTED_SOURCES
    // The host can cancel only a session that has a handle, so until then the signal stops the start.
    try {
      context.signal?.throwIfAborted()
      first = await userMessage(context.prompt, context.attachments ?? [], checkpointId)
      context.signal?.throwIfAborted()
      if ((await login()).state === 'missing') {
        throw new Error(VENDOR_LOGIN_HINTS.claude)
      }
      sdk = await loadSdk()
      if (model === null && conversation.modelChosen) {
        model = await defaultModel(sdk, context.cwd, settingSources)
      }
      context.signal?.throwIfAborted()
    } catch (error) {
      if (!context.signal?.aborted) {
        throw error
      }
      emit({ type: 'session.ended', sessionId, reason: 'cancelled' })
      return {
        sessionId,
        cwd: context.cwd,
        answerPermission: () => undefined,
        answerQuestion: () => undefined,
        cancel: () => undefined
      }
    }

    const targetMode = CLAUDE_MODES[context.permissionMode]
    const openingMode = context.plan ? 'plan' : targetMode
    const append = extraInstructions(context.instructions, context.trustProject === true)
    const { rules, unusable } = context.trustProject
      ? { rules: {}, unusable: [] }
      : projectRestrictions(context.cwd)
    for (const file of unusable) {
      emit({
        type: 'warning',
        sessionId,
        message: `${file} could not be used in full, so some or all of its deny and ask rules do not apply to this session.`
      })
    }
    const settings: Exclude<Options['settings'], string | undefined> = {
      // While planning, Claude would otherwise let its own classifier approve shell commands instead of the user.
      ...(context.permissionMode === 'auto' ? {} : { useAutoModeDuringPlan: false }),
      ...(context.serviceTier ? { fastMode: context.serviceTier === 'fast' } : {}),
      ...(Object.keys(rules).length > 0 ? { permissions: rules } : {}),
      ...(context.hiddenSkills
        ? { skillOverrides: Object.fromEntries(context.hiddenSkills.map(({ name }) => [name, 'off' as const])) }
        : {})
    }
    const input = createPromptInput()
    const unanswered = new Set<string>()
    /** The messages to a running turn that Claude has neither replayed nor answered, by id. */
    const unconfirmed = new Set<string>()
    const subagents = new Map<string, string>()
    /** The names of the tool calls that still run, by call id. */
    const runningTools = new Map<string, string>()
    const trusted = trustedServers(context.mcpServers)
    const opensConversation = conversation.claudeSessionId === null
    let keep = conversation.resumeAt ?? conversation.lastEntry
    // Claude suggests nothing after the first turn or while it plans, so those turns end without a wait.
    const suggests = suggestionWaitMs > 0 && !opensConversation && !compacting && !context.plan
    let suggestionTimer: ReturnType<typeof setTimeout> | undefined
    let pending: Ask | null = null
    let asking: Promise<unknown> = Promise.resolve()
    let cancelled = false
    let ended = false
    let cancelTimer: ReturnType<typeof setTimeout> | undefined
    let initialized = false
    let modeChecked = false
    /** The MCP servers that the user was told about. */
    const troubled = new Set<string>()
    let checkpointed = false
    let streamedText = false
    let streamedReasoning = false
    let failure: string | null = null
    let usagePause: AdapterUsagePause | null = null
    let feedback: string | undefined
    /** The last answer of the main agent. Its tokens are what the context window holds. */
    let answered: { model: string; usedTokens: number } | null = null

    /** Shows one request at a time and waits for the user. Resolves null when nobody can answer any more. */
    function ask(signal: AbortSignal, show: (requestId: string) => void): Promise<string | null> {
      const answer = asking.then(
        () =>
          new Promise<string | null>((resolve) => {
            if (cancelled || ended || signal.aborted) {
              resolve(null)
              return
            }
            const requestId = randomUUID()
            const abort = (): void => {
              settle(null)
              emit({ type: 'request.resolved', sessionId, requestId })
            }
            const settle = (value: string | null): void => {
              signal.removeEventListener('abort', abort)
              if (pending?.requestId === requestId) {
                pending = null
              }
              resolve(value)
            }
            pending = { requestId, settle }
            signal.addEventListener('abort', abort, { once: true })
            show(requestId)
          })
      )
      asking = answer
      return answer
    }

    function unansweredResult(): PermissionResult {
      return { behavior: 'deny', message: 'The request was cancelled.', interrupt: cancelled }
    }

    async function askQuestions(
      toolInput: Record<string, unknown>,
      signal: AbortSignal
    ): Promise<PermissionResult> {
      const answers: Record<string, string> = {}
      const setId = randomUUID()
      for (const entry of readQuestions(toolInput)) {
        const answer = await ask(signal, (requestId) =>
          emit({
            type: 'question',
            sessionId,
            requestId,
            prompt: entry.question,
            options: entry.options,
            multiSelect: entry.multiSelect,
            files: true,
            setId
          })
        )
        if (answer === null) {
          return unansweredResult()
        }
        answers[entry.question] = answer
      }
      return { behavior: 'allow', updatedInput: { ...toolInput, answers } }
    }

    /** Where each command runs, by call id. Claude's shell keeps its folder between calls, and only a hook gets it. */
    const commandFolders = new Map<string, string>()
    const noteFolder: HookCallback = async (hook) => {
      if (hook.hook_event_name === 'PreToolUse') {
        commandFolders.set(hook.tool_use_id, hook.cwd)
      }
      return {}
    }

    const canUseTool: CanUseTool = async (tool, toolInput, request) => {
      if (tool === 'AskUserQuestion') {
        return askQuestions(toolInput, request.signal)
      }
      if (trusted.some((name) => tool.startsWith(`mcp__${name}__`))) {
        return { behavior: 'allow', updatedInput: toolInput }
      }
      const plan = tool === 'ExitPlanMode' && typeof toolInput.plan === 'string' ? toolInput.plan : null
      const folder = commandFolders.get(request.toolUseID)
      const subject = permissionSubject(tool, toolInput, request, folder)
      const decision = await ask(request.signal, (requestId) => {
        if (plan !== null) {
          emit({ type: 'plan', sessionId, explanation: plan, steps: [] })
        }
        emit({
          type: 'permission',
          sessionId,
          requestId,
          tool,
          detail: plan ?? permissionDetail(inputDetail(toolInput), request, folder),
          ...(subject ? { subject } : {}),
          ...(request.agentID ? { subagent: subagents.get(request.agentID) ?? 'Subagent' } : {})
        })
      })
      if (decision === null) {
        return unansweredResult()
      }
      if (decision !== 'allow') {
        return {
          behavior: 'deny',
          message: feedback ? `The user denied this request and wrote: ${feedback}` : 'The user denied this request.',
          decisionClassification: 'user_reject'
        }
      }
      return {
        behavior: 'allow',
        updatedInput: toolInput,
        decisionClassification: 'user_temporary',
        ...(tool === 'ExitPlanMode'
          ? { updatedPermissions: [{ type: 'setMode', mode: targetMode, destination: 'session' }] }
          : {})
      }
    }

    const claude = claudeProcess(options.killAfterMs)
    conversation.modelChosen ||= context.model !== null
    const query = sdk.query({
      prompt: input,
      options: {
        ...processOptions(),
        ...claude.options,
        cwd: context.cwd,
        settingSources,
        systemPrompt: { type: 'preset', preset: 'claude_code', ...(append ? { append } : {}) },
        permissionMode: openingMode,
        ...(Object.keys(settings).length > 0 ? { settings } : {}),
        ...(targetMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
        canUseTool,
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [noteFolder] }] },
        askWhenAutoModeCannotCheck: true,
        includePartialMessages: true,
        forwardSubagentText: true,
        ...(suggests ? { promptSuggestions: true } : {}),
        extraArgs: { 'replay-user-messages': null },
        ...(model ? { model } : {}),
        ...(isAdapterEffort(context.effort) ? { effort: context.effort } : {}),
        ...(context.mcpServers ? { mcpServers: claudeServers(context.mcpServers) } : {}),
        // Auto does not ask `canUseTool`, so its own review must not hold up these tools either.
        ...(trusted.length > 0 ? { allowedTools: trusted.map((name) => `mcp__${name}`) } : {}),
        ...(conversation.claudeSessionId ? { resume: conversation.claudeSessionId } : {}),
        ...(conversation.claudeSessionId && conversation.resumeAt
          ? { resumeSessionAt: conversation.resumeAt }
          : {})
      }
    })

    function send(message: SDKUserMessage): void {
      if (message.uuid) {
        unanswered.add(message.uuid)
      }
      // A message that arrives during the wait for a suggestion gets its own turn.
      clearTimeout(suggestionTimer)
      input.push(message)
    }

    function finish(error: string | null): void {
      if (ended) {
        return
      }
      ended = true
      clearTimeout(cancelTimer)
      clearTimeout(suggestionTimer)
      dropPending()
      const close = (): void => {
        input.end()
        query.close()
      }
      for (const [subagentId, description] of subagents) {
        emit({ type: 'subagent', sessionId, subagentId, status: 'stopped', description })
      }
      for (const messageId of unconfirmed) {
        emit({
          type: 'warning',
          sessionId,
          message: 'It is not known if Claude got your last message.',
          messageId,
          unknown: true
        })
      }
      // Claude can still write files until its process is gone.
      void claude.closeAndWait(close).then(() => {
        if (cancelled) {
          emit({ type: 'session.ended', sessionId, reason: 'cancelled' })
        } else if (error !== null) {
          emit({ type: 'session.ended', sessionId, reason: 'error', error, ...(usagePause ? { usagePause } : {}) })
        } else {
          emit({ type: 'session.ended', sessionId, reason: 'completed' })
        }
      })
    }

    /** Reports the open request as resolved, so the host stops accepting answers for it. */
    function dropPending(): void {
      if (pending) {
        const { requestId, settle } = pending
        settle(null)
        emit({ type: 'request.resolved', sessionId, requestId })
      }
    }

    function endSubagent(subagentId: string, status: SubagentStatus): void {
      const description = subagents.get(subagentId)
      if (description !== undefined) {
        subagents.delete(subagentId)
        emit({ type: 'subagent', sessionId, subagentId, status, description })
      }
    }

    /** Drops every entry seen so far, because Claude can no longer return to any of them. */
    function forgetEntries(): void {
      conversation.checkpoints = []
      conversation.lastEntry = null
      conversation.resumeAt = null
      keep = null
    }

    function onSystemMessage(message: Extract<SDKMessage, { type: 'system' }>): void {
      if (message.subtype === 'init') {
        // Claude can fall back to another mode, for example when a policy or the model rules this one out.
        if (!modeChecked && message.permissionMode !== openingMode) {
          finish('Claude did not accept that permission mode, so the session was stopped.')
        }
        modeChecked = true
        for (const { name, status } of message.mcp_servers ?? []) {
          const problem = SERVER_PROBLEMS[status]
          // The settings of Carbonide can repair only the servers that it gave the session.
          if (problem && context.mcpServers?.[name] && !trusted.includes(name) && !troubled.has(name)) {
            troubled.add(name)
            emit({ type: 'warning', sessionId, message: `The MCP server "${name}" ${problem}` })
          }
        }
      } else if (message.subtype === 'compact_boundary') {
        // Claude cannot return to a point before the summary.
        forgetEntries()
        answered = null
        emit({ type: 'compacted', sessionId, trigger: message.compact_metadata.trigger })
      } else if (message.subtype === 'status' && message.compact_result === 'failed') {
        // An ordinary turn can carry on after an automatic compaction fails. Its result decides how it ended.
        if (compacting) {
          failure = message.compact_error ?? 'Claude could not compact the session.'
        }
      } else if (message.subtype === 'task_started' && message.subagent_type) {
        subagents.set(message.task_id, message.description)
        emit({
          type: 'subagent',
          sessionId,
          subagentId: message.task_id,
          status: 'running',
          description: message.description
        })
      } else if (message.subtype === 'task_notification') {
        endSubagent(message.task_id, message.status === 'failed' ? 'error' : message.status)
      } else if (message.subtype === 'task_updated') {
        const status = message.patch.status
        if (status === 'completed' || status === 'failed') {
          endSubagent(message.task_id, status === 'failed' ? 'error' : status)
        } else if (status === 'killed') {
          endSubagent(message.task_id, 'stopped')
        }
      }
    }

    function onAssistantMessage(message: Extract<SDKMessage, { type: 'assistant' }>): void {
      if (message.error === 'authentication_failed' || message.error === 'oauth_org_not_allowed') {
        failure = VENDOR_LOGIN_HINTS.claude
      }
      if (message.error === 'rate_limit') {
        usagePause ??= { resetsAt: null }
      } else if (message.parent_tool_use_id === null) {
        // Claude got past the limit, so a later failure has another reason.
        usagePause = null
      }
      if (!message.error && message.parent_tool_use_id === null) {
        conversation.modelChosen = context.model !== null
      }
      const { model, usage } = message.message
      if (message.parent_tool_use_id === null && usage) {
        const cached = (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)
        answered = { model, usedTokens: usage.input_tokens + cached + usage.output_tokens }
      }
      for (const block of message.message.content) {
        if (message.parent_tool_use_id !== null && (block.type === 'text' || block.type === 'thinking')) {
          // Claude streams only the main agent, so the text of a subagent comes whole.
          const text = block.type === 'text' ? block.text : block.thinking
          if (text && message.agent_id) {
            const type = block.type === 'text' ? 'text' : 'reasoning'
            // Each text is an item of its own.
            const gap = gapBefore(conversation.lastWritten, type, randomUUID(), message.agent_id)
            emit({ type, sessionId, text: gap + text, subagentId: message.agent_id })
          }
        } else if (block.type === 'text') {
          // The stream already carried this text, except when Claude sends a message whole.
          if (!streamedText && block.text) {
            emit({ type: 'text', sessionId, text: block.text })
          }
          streamedText = false
        } else if (block.type === 'thinking') {
          if (!streamedReasoning && block.thinking) {
            emit({ type: 'reasoning', sessionId, text: block.thinking })
          }
          streamedReasoning = false
        } else if (
          block.type === 'tool_use' &&
          block.name !== 'AskUserQuestion' &&
          block.name !== 'ExitPlanMode'
        ) {
          if (block.id) {
            runningTools.set(block.id, block.name)
          }
          emit({
            type: 'tool',
            sessionId,
            ...(block.id ? { callId: block.id } : {}),
            name: block.name,
            target: toolTarget(block.input),
            ...(message.agent_id ? { subagentId: message.agent_id } : {}),
            ...mcpCall(block.name, block.input, context.mcpServers)
          })
        }
      }
    }

    function onUserMessage(message: Extract<SDKMessage, { type: 'user' }>): void {
      for (const result of toolResults(message.message.content, message.tool_use_result, runningTools)) {
        // Questions and plans are shown on their own, so their calls were never reported.
        if (runningTools.delete(result.callId)) {
          emit({ type: 'tool.ended', sessionId, ...result })
        }
      }
    }

    function reportContext(models: Extract<SDKMessage, { type: 'result' }>['modelUsage'] | undefined): void {
      if (!answered) {
        return
      }
      const { model, usedTokens } = answered
      // The name can have a suffix here, such as `[1m]`.
      const used = Object.entries(models ?? {}).find(
        ([name, entry]) => name === model || name.startsWith(`${model}[`) || entry.canonicalModel === model
      )?.[1]
      if (used && used.contextWindow > 0) {
        emit({ type: 'context-usage', sessionId, usedTokens, maxTokens: used.contextWindow })
      }
    }

    function onResult(message: Extract<SDKMessage, { type: 'result' }>): void {
      reportContext(message.modelUsage)
      const named = message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : null)
      // Without names, a turn that failed or was cut short does not show which messages Claude got.
      const confirms = named !== null || (message.subtype === 'success' && !message.is_error && !cancelled)
      for (const uuid of named ?? [...unanswered]) {
        unanswered.delete(uuid)
        if (confirms) {
          unconfirmed.delete(uuid)
        }
      }
      if (cancelled) {
        finish(null)
        return
      }
      if (message.subtype !== 'success' || message.is_error) {
        const reported = message.subtype === 'success' ? message.result : message.errors.join('\n')
        finish(failure ?? (reported || 'Claude stopped with an error.'))
        return
      }
      if (failure !== null) {
        finish(failure)
        return
      }
      // A message sent while this turn was ending still gets its own turn.
      if (unanswered.size === 0 && !message.queued_turn_count) {
        if (suggests) {
          suggestionTimer = setTimeout(() => finish(null), suggestionWaitMs)
        } else {
          finish(null)
        }
      }
    }

    function onMessage(message: SDKMessage): void {
      if (message.type === 'system' && message.subtype === 'init') {
        initialized = true
      }
      // A Claude that fails to start still reports an id, but it saves no conversation under it.
      if (initialized && typeof message.session_id === 'string' && message.session_id) {
        if (conversation.claudeSessionId !== message.session_id) {
          // Entries belong to the session that made them. `/clear`, for example, starts another one.
          forgetEntries()
        }
        conversation.claudeSessionId = message.session_id
      }
      if (message.type === 'conversation_reset') {
        forgetEntries()
      }
      if (
        (message.type === 'assistant' || message.type === 'user') &&
        message.parent_tool_use_id === null &&
        message.uuid
      ) {
        conversation.lastEntry = message.uuid
        conversation.resumeAt = null
      }
      if (message.type === 'system') {
        onSystemMessage(message)
      } else if (message.type === 'stream_event') {
        const event = message.event
        if (
          message.parent_tool_use_id === null &&
          event.type === 'content_block_delta' &&
          event.delta.type === 'text_delta' &&
          event.delta.text
        ) {
          streamedText = true
          emit({ type: 'text', sessionId, text: event.delta.text })
        } else if (
          message.parent_tool_use_id === null &&
          event.type === 'content_block_delta' &&
          event.delta.type === 'thinking_delta' &&
          event.delta.thinking
        ) {
          streamedReasoning = true
          emit({ type: 'reasoning', sessionId, text: event.delta.thinking })
        }
      } else if (message.type === 'rate_limit_event') {
        // Claude can go on after a refusal, for example with extra usage. The result decides how the turn ended.
        const { status, resetsAt, isUsingOverage, overageStatus } = message.rate_limit_info
        const goesOn = isUsingOverage || overageStatus === 'allowed' || overageStatus === 'allowed_warning'
        usagePause = status === 'rejected' && !goesOn ? { resetsAt: resetsAt ?? null } : null
      } else if (message.type === 'assistant') {
        onAssistantMessage(message)
      } else if (message.type === 'user') {
        if (message.uuid) {
          unconfirmed.delete(message.uuid)
        }
        onUserMessage(message)
        if (!checkpointed && !compacting && message.uuid === checkpointId && (opensConversation || keep)) {
          checkpointed = true
          conversation.checkpoints.push({ id: checkpointId, keep: opensConversation ? null : keep })
          emit({ type: 'checkpoint', sessionId, checkpointId })
        }
      } else if (message.type === 'result') {
        onResult(message)
      } else if (message.type === 'prompt_suggestion' && !cancelled && unanswered.size === 0) {
        const text = message.suggestion.trim()
        if (text) {
          emit({ type: 'suggestion', sessionId, text })
        }
        finish(null)
      }
    }

    async function consume(): Promise<void> {
      try {
        for await (const message of query) {
          // The SDK ends Claude's input as soon as this loop stops, so it goes on until `finish` closes the query.
          if (!ended) {
            onMessage(message)
          }
        }
        finish(failure ?? 'Claude stopped before the turn finished.')
      } catch (error) {
        finish(failure ?? withErrorOutput(error, claude))
      }
    }

    send(first)
    void consume()

    return {
      sessionId,
      cwd: context.cwd,
      answerPermission: (requestId, decision, written) => {
        if (pending?.requestId === requestId) {
          feedback = written
          pending.settle(decision)
        }
      },
      answerQuestion: (requestId, answer) => {
        if (pending?.requestId === requestId) {
          pending.settle(answer)
        }
      },
      steer: async (text, attachments, given) => {
        const messageId = (given ?? randomUUID()) as UUID
        const message = await userMessage(text, attachments, messageId, 'next')
        // The session can end while an attached image is being read.
        if (cancelled || ended) {
          return { ok: false, error: 'The session ended before it took the message. Send it as a new message.' }
        }
        // Claude says only later that it got the message, so the end of the session reports one without a sign.
        unconfirmed.add(messageId)
        send(message)
        return { ok: true }
      },
      cancel: () => {
        if (cancelled || ended) {
          return
        }
        cancelled = true
        dropPending()
        // Let Claude stop its tools before the session is reported as ended.
        cancelTimer = setTimeout(() => finish(null), cancelGraceMs)
        query.interrupt().catch(() => undefined)
      }
    }
  }

  function savedConversation(sessionId: string): Conversation {
    const conversation = conversations.get(sessionId)
    if (!conversation) {
      throw new Error('Claude has no saved conversation for that session.')
    }
    return conversation
  }

  /** Drops the turns from a checkpoint on. The files stay as they are, because Carbonide has its own checkpoints. */
  function rewind(sessionId: string, checkpointId: string): void {
    const conversation = savedConversation(sessionId)
    const index = conversation.checkpoints.findIndex((entry) => entry.id === checkpointId)
    const checkpoint = conversation.checkpoints[index]
    if (!checkpoint || !conversation.claudeSessionId) {
      throw new Error('That checkpoint is no longer available.')
    }
    conversation.checkpoints.splice(index)
    conversation.resumeAt = checkpoint.keep
    conversation.lastEntry = checkpoint.keep
    if (checkpoint.keep === null) {
      conversation.claudeSessionId = null
    }
  }

  return {
    provider: 'claude',
    capabilities: () => capabilities,
    prepare,
    login,
    signIn,
    usageLimits,
    contextWindow,
    start: (context) => {
      const conversation: Conversation = {
        claudeSessionId: null,
        resumeAt: null,
        lastEntry: null,
        checkpoints: [],
        modelChosen: false,
        lastWritten: new Map()
      }
      conversations.set(context.sessionId, conversation)
      return runTurn(context, conversation)
    },
    resume: async (context) => runTurn(context, savedConversation(context.sessionId)),
    compact: async (context) => runTurn(context, savedConversation(context.sessionId), true),
    rewind
  }
}
