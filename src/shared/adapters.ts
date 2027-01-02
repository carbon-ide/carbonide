import { isMcpApp, type McpApp, type McpCall, type McpToolResult } from './mcp-apps'
import { isVisual, type Visual } from './visual'

export const ADAPTER_PROVIDERS =['claude', 'codex', 'cursor', 'fake'] as const

export type AdapterProvider = (typeof ADAPTER_PROVIDERS)[number]

export const VENDOR_PROVIDERS = ['claude', 'codex', 'cursor'] as const

export type VendorProvider = (typeof VENDOR_PROVIDERS)[number]

export const PERMISSION_MODES = ['supervised', 'accept-edits', 'auto', 'full-access'] as const

export type PermissionMode = (typeof PERMISSION_MODES)[number]

/** Whether `mode` lets an agent do more without asking than `limit` does. The modes go from strict to open. */
export function isWiderMode(mode: PermissionMode, limit: PermissionMode): boolean {
  return PERMISSION_MODES.indexOf(mode) > PERMISSION_MODES.indexOf(limit)
}

/** The most open of the modes that is not wider than `limit`. */
export function widestMode(modes: PermissionMode[], limit: PermissionMode): PermissionMode | undefined {
  return PERMISSION_MODES.filter((mode) => modes.includes(mode) && !isWiderMode(mode, limit)).at(-1)
}

export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  supervised: 'Supervised',
  'accept-edits': 'Auto-accept edits',
  auto: 'Auto',
  'full-access': 'Full access'
}

/** The effort levels Claude knows. Other vendors name their own in `AdapterModel.efforts`. */
export const ADAPTER_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export type AdapterEffort = (typeof ADAPTER_EFFORTS)[number]

export type AdapterServiceTier = { id: string; label: string }

export type AdapterModel = {
  id: string
  label: string
  /** Effort levels this model accepts. Absent when the model takes none. */
  efforts?: string[]
  defaultEffort?: string
  /** Speeds the vendor offers for this model. Absent when there is only one. */
  serviceTiers?: AdapterServiceTier[]
}

export type AdapterCapabilities = {
  permissionModes: PermissionMode[]
  models: AdapterModel[]
  steer: boolean
  /** A running turn takes a message only without images. Other files are text for it, see `isSentAsImage`. */
  steerTextOnly?: boolean
  attachments: boolean
  rewind: boolean
  questions: boolean
  resume: boolean
  subagents: boolean
  mcpServers: boolean
  effort?: boolean
  compact?: boolean
  goals?: boolean
  plans?: boolean
  usageLimits?: boolean
  /** The vendor takes a model that is not in `models`. */
  customModels?: boolean
}

const OPTIONAL_CAPABILITIES = [
  'steerTextOnly',
  'effort',
  'compact',
  'goals',
  'plans',
  'usageLimits',
  'customModels'
] as const

/** File contents the caller already holds, or a file on this computer named by its absolute path. */
export type AdapterAttachment =
  | {
      name: string
      mimeType: string
      /** Base64 file contents, without a data URL prefix. */
      data: string
    }
  | { kind: 'image' | 'file'; path: string }

/** A path attachment can carry `data: undefined`, so checking only that the key exists is not enough. */
export function isInlineAttachment(
  attachment: AdapterAttachment
): attachment is Extract<AdapterAttachment, { data: string }> {
  return 'data' in attachment && attachment.data !== undefined
}

export type AdapterMcpServer =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | {
      type: 'http' | 'sse'
      url: string
      headers?: Record<string, string>
      /**
       * Carbonide's own server, which asks the user itself, so the adapter does not ask before its tools run. Only the
       * host sets this, and a request that sets it is refused.
       */
      trusted?: true
    }

export type AdapterMcpServers = Record<string, AdapterMcpServer>

/** A skill that the user hid, with the absolute path of its `SKILL.md`. */
export type HiddenSkill = { name: string; path: string }

/** `not-added`: the software of the agent is not there, so there is nothing to sign in to yet. */
export type AdapterLoginState = 'ready' | 'missing' | 'unavailable' | 'not-added'

export const NOT_ADDED_HINT = 'Not added to Carbonide yet.'

export type AdapterLoginStatus = {
  provider: VendorProvider
  state: AdapterLoginState
  hint: string | null
  /** Codex says if its login is a ChatGPT plan. Another one, such as a saved API key, can be billed by the token. */
  plan?: boolean
}

export type AdapterDescriptor = {
  provider: AdapterProvider
  available: boolean
  capabilities: AdapterCapabilities
  login: AdapterLoginStatus | null
}

export type InstructionFile = {
  path: string
  text: string
}

export type AdapterTurnOptions = {
  model?: string
  effort?: string
  serviceTier?: string
  attachments?: AdapterAttachment[]
  /** Plan first, without changing the project. */
  plan?: boolean
  goal?: string
}

export type AdapterStartRequest = AdapterTurnOptions & {
  provider: AdapterProvider
  cwd: string
  prompt: string
  permissionMode: PermissionMode
  /** Servers for this session only. They are never written to the vendor's config files. */
  mcpServers?: AdapterMcpServers
  /** The agent does not load these. An adapter whose vendor cannot leave a skill out ignores them. */
  hiddenSkills?: HiddenSkill[]
  /** Set only after the user says they trust the project. Its own settings can run commands without asking. */
  trustProject?: boolean
}

export type AdapterResumeRequest = AdapterTurnOptions & {
  sessionId: string
  prompt: string
  /** Skills, plugins, or MCP servers changed, so the agent is told about its skills again. */
  reloaded?: boolean
  /** For this turn and the later ones. Without it the session keeps its mode. */
  permissionMode?: PermissionMode
  /** The model, effort and service tier replace the earlier ones, also when they are absent. */
  replaceModel?: true
}

/**
 * Rewind drops turns from the conversation. It does not change files. An adapter that sends
 * `checkpoint` events goes back to one of those instead.
 */
export type AdapterControl =
  | { type: 'compact' }
  | { type: 'rewind'; turns: number }
  /** Null clears the goal. A paused goal is kept, but the agent does not work on it. */
  | { type: 'goal'; objective: string | null; paused?: boolean }

export type AdapterPlanStep = {
  step: string
  status: 'pending' | 'in-progress' | 'completed'
}

export type AdapterUsageWindow = {
  label: string
  usedPercent: number
  windowMinutes: number | null
  /** Unix seconds. */
  resetsAt: number | null
}

export type AdapterQuestionOption = {
  label: string
  description: string
}

const SUBAGENT_STATUSES = ['running', 'completed', 'error', 'stopped'] as const

export type SubagentStatus = (typeof SUBAGENT_STATUSES)[number]

export type PermissionDecision = 'allow' | 'deny'

const TOOL_RESULTS = ['completed', 'error'] as const

export type ToolResult = (typeof TOOL_RESULTS)[number]

/** Set when a turn ended because the account has no usage left. The time is in Unix seconds, or null when unknown. */
export type AdapterUsagePause = { resetsAt: number | null }

export type AdapterEvent =
  | { type: 'session.started'; sessionId: string; provider: AdapterProvider; cwd: string }
  /** The vendor began a turn. Only an adapter whose session can go on to another turn by itself sends it. */
  | { type: 'turn.started'; sessionId: string; turnId: string }
  /** With a `subagentId`, a subagent wrote it. It belongs to the timeline of that subagent, not to the answer. */
  | { type: 'text'; sessionId: string; text: string; subagentId?: string }
  /** What the model thinks before it answers. It streams like `text`, and only some vendors send it. */
  | { type: 'reasoning'; sessionId: string; text: string; subagentId?: string }
  /** Something the user should know about the session that does not stop it. It comes from the host, not the agent. */
  | {
      type: 'warning'
      sessionId: string
      message: string
      /** What the user wrote with a denial, when the agent did not get it. The denial itself still counts. */
      unsent?: string
      /** The message of the user that this is about. A reply with a denial has the id of the permission request. */
      messageId?: string
      /** The message with `messageId` went out, but nothing says if the agent got it. */
      unknown?: true
    }
  | {
      type: 'tool'
      sessionId: string
      /** A later event with the same id replaces this one. Absent when the adapter reports a call without its result. */
      callId?: string
      name: string
      target: string | null
      /** The subagent that made the call, when the vendor names it. */
      subagentId?: string
      /** Set for a tool of an MCP server. It is only for the host, and the window does not get it. */
      mcp?: McpCall
    }
  /** More output of a call that still runs. */
  | { type: 'tool.output'; sessionId: string; callId: string; text: string }
  | {
      type: 'tool.ended'
      sessionId: string
      callId: string
      status: ToolResult
      /** The whole output. It replaces what `tool.output` sent. Absent when there is nothing to add to that. */
      output?: string
      exitCode?: number
      /** What the call changed in files, as a unified diff. */
      diff?: string
      /** What the MCP server answered. Like `mcp` of the call, it is only for the host. */
      result?: McpToolResult
    }
  /** The MCP server has a page for this call. It can come after the end of the turn. */
  | { type: 'app'; sessionId: string; callId: string; app: McpApp }
  | {
      type: 'subagent'
      sessionId: string
      subagentId: string
      status: SubagentStatus
      /** Null when the vendor reports only a new status. */
      description: string | null
    }
  | {
      type: 'permission'
      sessionId: string
      requestId: string
      tool: string
      /** Everything that the user approves, as one text. */
      detail: string
      /** The same, with the command or path on its own. Absent for other requests, and when the detail is cut. */
      subject?: PermissionSubject
      /** The name of the subagent that asks. Absent when the main agent asks, or when the vendor does not say. */
      subagent?: string
      /** Carbonide asks whether the agent may start a child thread. */
      delegate?: true
      /** What the page of an MCP server wants to do, such as "save a file". `tool` is then the name of the server. */
      app?: string
    }
  | {
      type: 'question'
      sessionId: string
      requestId: string
      prompt: string
      options?: AdapterQuestionOption[]
      multiSelect?: boolean
      secret?: boolean
      /** An empty answer leaves the question out. Every other question needs one. */
      optional?: boolean
      /** The answer is free text, so it can also name files for the agent to read. */
      files?: boolean
      /** Questions with the same id are answered together. */
      setId?: string
    }
  /** The vendor withdrew a permission request or question, or a cancel dropped it. It no longer takes an answer. */
  | { type: 'request.resolved'; sessionId: string; requestId: string }
  | { type: 'instructions'; sessionId: string; files: string[] }
  /** A plan written as text arrives in `explanation`, without steps. */
  | { type: 'plan'; sessionId: string; explanation: string | null; steps: AdapterPlanStep[] }
  /** An image or video the agent made or looked at. The path can be relative to the session's folder. */
  | { type: 'media'; sessionId: string; path: string }
  /** A page that the agent published with the tool of Carbonide. */
  | ({ type: 'visual'; sessionId: string } & Visual)
  /** What the user may want to ask next. */
  | { type: 'suggestion'; sessionId: string; text: string }
  | { type: 'goal'; sessionId: string; objective: string | null; status: string | null }
  | { type: 'usage-limits'; sessionId: string; windows: AdapterUsageWindow[] }
  /** How full the context window of the running model is. */
  | { type: 'context-usage'; sessionId: string; usedTokens: number; maxTokens: number }
  | { type: 'checkpoint'; sessionId: string; checkpointId: string }
  /** `trigger` is absent when the vendor does not say what started it. */
  | { type: 'compacted'; sessionId: string; trigger?: 'manual' | 'auto' }
  | {
      type: 'session.ended'
      sessionId: string
      reason: 'completed' | 'cancelled' | 'error'
      error?: string
      /** Set when the turn failed because the account reached its usage limit. */
      usagePause?: AdapterUsagePause
    }

export const EMPTY_CAPABILITIES: AdapterCapabilities = {
  permissionModes: [],
  models: [],
  steer: false,
  attachments: false,
  rewind: false,
  questions: false,
  resume: false,
  subagents: false,
  mcpServers: false
}

export const FAKE_CAPABILITIES: AdapterCapabilities = {
  permissionModes: ['supervised', 'accept-edits', 'auto', 'full-access'],
  models: [{ id: 'fake-model', label: 'Fake model' }],
  steer: false,
  attachments: false,
  rewind: false,
  questions: true,
  resume: true,
  subagents: false,
  mcpServers: false
}

export const VENDOR_LOGIN_HINTS: Record<VendorProvider, string> = {
  claude: 'Sign in with the Claude vendor tool, then try again.',
  codex: 'Run `codex login`, then try again.',
  cursor: 'Sign in with the Cursor vendor tool, then try again.'
}

export function isAdapterProvider(value: unknown): value is AdapterProvider {
  return typeof value === 'string' && (ADAPTER_PROVIDERS as readonly string[]).includes(value)
}

export function isVendorProvider(value: unknown): value is VendorProvider {
  return typeof value === 'string' && (VENDOR_PROVIDERS as readonly string[]).includes(value)
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value)
}

export function isPermissionDecision(value: unknown): value is PermissionDecision {
  return value === 'allow' || value === 'deny'
}

export function isAdapterEffort(value: unknown): value is AdapterEffort {
  return typeof value === 'string' && (ADAPTER_EFFORTS as readonly string[]).includes(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  )
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === 'number'
}

export function isUsageWindows(value: unknown): value is AdapterUsageWindow[] {
  return (
    Array.isArray(value) &&
    value.every(
      (window: Partial<AdapterUsageWindow> | null) =>
        !!window &&
        typeof window.label === 'string' &&
        typeof window.usedPercent === 'number' &&
        isNullableNumber(window.windowMinutes) &&
        isNullableNumber(window.resetsAt)
    )
  )
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Also takes a Windows network path, such as `\\server\share\shot.png`. */
export function isAbsoluteAttachmentPath(value: unknown): value is string {
  return isAbsoluteAdapterCwd(value) || (typeof value === 'string' && /^\\\\[^\\/]+[\\/][^\\/]+/.test(value))
}

export function isAdapterAttachment(value: unknown): value is AdapterAttachment {
  if (!value || typeof value !== 'object') {
    return false
  }
  const attachment = value as Record<string, unknown>
  if (attachment.data === undefined) {
    return (attachment.kind === 'image' || attachment.kind === 'file') && isAbsoluteAttachmentPath(attachment.path)
  }
  return (
    typeof attachment.name === 'string' &&
    typeof attachment.mimeType === 'string' &&
    attachment.mimeType.length > 0 &&
    typeof attachment.data === 'string' &&
    attachment.data.length > 0
  )
}

export function isLoopbackUrl(value: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname)
  } catch {
    return false
  }
}

/** The host refuses a whole message for one server that fails this. `new URL` also takes `https:/example.com`. */
export function isMcpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) && URL.canParse(value)
}

/** Headers often carry credentials, so they may only leave this computer over https. */
export function mcpHeadersStayPrivate(server: AdapterMcpServer): boolean {
  if (server.type === 'stdio' || Object.keys(server.headers ?? {}).length === 0) {
    return true
  }
  return /^https:/i.test(server.url) || isLoopbackUrl(server.url)
}

function isAdapterMcpServer(value: unknown): value is AdapterMcpServer {
  if (!value || typeof value !== 'object') {
    return false
  }
  const server = value as AdapterMcpServer
  if (server.type === 'stdio') {
    return (
      isNonEmptyString(server.command) &&
      (server.args === undefined || isStringArray(server.args)) &&
      (server.env === undefined || isStringRecord(server.env))
    )
  }
  return (
    (server.type === 'http' || server.type === 'sse') &&
    typeof server.url === 'string' &&
    server.trusted === undefined &&
    isMcpUrl(server.url) &&
    (server.headers === undefined || isStringRecord(server.headers))
  )
}

/** The names of the servers whose tools run without a question from the adapter. */
export function trustedServers(servers: AdapterMcpServers = {}): string[] {
  return Object.entries(servers).flatMap(([name, server]) => (server.type !== 'stdio' && server.trusted ? [name] : []))
}

/** The servers as a vendor takes them, without what is only for Carbonide. */
export function vendorServers(servers: AdapterMcpServers | undefined): AdapterMcpServers | undefined {
  return (
    servers &&
    Object.fromEntries(
      Object.entries(servers).map(([name, server]) => {
        if (server.type === 'stdio') {
          return [name, server]
        }
        const { trusted: _trusted, ...rest } = server
        return [name, rest]
      })
    )
  )
}

export function isAdapterMcpServers(value: unknown): value is AdapterMcpServers {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(([name, server]) => name.length > 0 && isAdapterMcpServer(server))
  )
}

export function isAdapterTurnOptions(value: AdapterTurnOptions): boolean {
  return (
    (value.model === undefined || typeof value.model === 'string') &&
    (value.effort === undefined || isNonEmptyString(value.effort)) &&
    (value.serviceTier === undefined || isNonEmptyString(value.serviceTier)) &&
    (value.attachments === undefined ||
      (Array.isArray(value.attachments) && value.attachments.every(isAdapterAttachment))) &&
    (value.plan === undefined || typeof value.plan === 'boolean') &&
    (value.goal === undefined || isNonEmptyString(value.goal))
  )
}

export function isAdapterControl(value: unknown): value is AdapterControl {
  if (!value || typeof value !== 'object') {
    return false
  }
  const control = value as AdapterControl
  if (control.type === 'compact') {
    return true
  }
  if (control.type === 'rewind') {
    return Number.isInteger(control.turns) && control.turns >= 1
  }
  return (
    control.type === 'goal' &&
    (control.objective === null || isNonEmptyString(control.objective)) &&
    (control.paused === undefined || typeof control.paused === 'boolean')
  )
}

export function isAdapterCapabilities(value: unknown): value is AdapterCapabilities {
  if (!value || typeof value !== 'object') {
    return false
  }
  const capabilities = value as AdapterCapabilities
  return (
    Array.isArray(capabilities.permissionModes) &&
    capabilities.permissionModes.every(isPermissionMode) &&
    Array.isArray(capabilities.models) &&
    capabilities.models.every(
      (model) =>
        !!model &&
        typeof model === 'object' &&
        typeof model.id === 'string' &&
        model.id.length > 0 &&
        typeof model.label === 'string' &&
        (model.efforts === undefined || isStringArray(model.efforts)) &&
        (model.defaultEffort === undefined || typeof model.defaultEffort === 'string') &&
        (model.serviceTiers === undefined ||
          (Array.isArray(model.serviceTiers) &&
            model.serviceTiers.every(
              (tier) => !!tier && isNonEmptyString(tier.id) && typeof tier.label === 'string'
            )))
    ) &&
    typeof capabilities.steer === 'boolean' &&
    typeof capabilities.attachments === 'boolean' &&
    typeof capabilities.rewind === 'boolean' &&
    typeof capabilities.questions === 'boolean' &&
    typeof capabilities.resume === 'boolean' &&
    typeof capabilities.subagents === 'boolean' &&
    typeof capabilities.mcpServers === 'boolean' &&
    OPTIONAL_CAPABILITIES.every(
      (key) => capabilities[key] === undefined || typeof capabilities[key] === 'boolean'
    )
  )
}

export function isAdapterLoginStatus(value: unknown): value is AdapterLoginStatus {
  if (!value || typeof value !== 'object') {
    return false
  }
  const status = value as AdapterLoginStatus
  return (
    isVendorProvider(status.provider) &&
    ['ready', 'missing', 'unavailable', 'not-added'].includes(status.state) &&
    (status.hint === null || typeof status.hint === 'string') &&
    (status.plan === undefined || typeof status.plan === 'boolean')
  )
}

export function isAdapterDescriptor(value: unknown): value is AdapterDescriptor {
  if (!value || typeof value !== 'object') {
    return false
  }
  const descriptor = value as AdapterDescriptor
  return (
    isAdapterProvider(descriptor.provider) &&
    typeof descriptor.available === 'boolean' &&
    isAdapterCapabilities(descriptor.capabilities) &&
    (descriptor.login === null || isAdapterLoginStatus(descriptor.login))
  )
}

/** The most text of one output or diff that the window gets. */
export const MAX_TOOL_TEXT = 100_000
/** The host puts these before an output and a diff that it cut. */
export const CUT_OUTPUT_NOTE = `Only the last ${MAX_TOOL_TEXT} characters are shown.\n`
export const CUT_DIFF_NOTE = `Only the first ${MAX_TOOL_TEXT} characters are shown.\n`

const SUBJECT_KINDS = ['command', 'edit', 'delete', 'read'] as const

export type PermissionSubject = {
  kind: (typeof SUBJECT_KINDS)[number]
  /** The whole command, or the paths with one on each line. */
  text: string
  /** Everything else that the user approves. Empty when that is all. */
  rest: string
  /**
   * The access that the request itself asks for on top of that. `rest` shows it too, but next to a reason that the agent
   * wrote, which can look just like it.
   */
  grant?: string
  /** The folder a command runs in, when `rest` shows it next to such a reason. */
  folder?: string
  /** `rest` does not show everything, so a later request that looks the same can differ. */
  cut?: true
}

function isPermissionSubject(value: unknown): value is PermissionSubject {
  const subject = (value && typeof value === 'object' ? value : {}) as Partial<PermissionSubject>
  const { kind, text, rest, grant, folder, cut } = subject
  return (
    kind !== undefined &&
    SUBJECT_KINDS.includes(kind) &&
    isNonEmptyString(text) &&
    typeof rest === 'string' &&
    (grant === undefined || typeof grant === 'string') &&
    (folder === undefined || typeof folder === 'string') &&
    (cut === undefined || cut === true)
  )
}

export function isAdapterEvent(value: unknown): value is AdapterEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const event = value as AdapterEvent
  if (typeof event.sessionId !== 'string' || event.sessionId.length === 0) {
    return false
  }
  if (event.type === 'session.started') {
    return isAdapterProvider(event.provider) && typeof event.cwd === 'string' && event.cwd.length > 0
  }
  if (event.type === 'turn.started') {
    return typeof event.turnId === 'string' && event.turnId.length > 0
  }
  if (event.type === 'text' || event.type === 'reasoning') {
    return (
      typeof event.text === 'string' && (event.subagentId === undefined || typeof event.subagentId === 'string')
    )
  }
  if (event.type === 'tool.output') {
    return isNonEmptyString(event.callId) && typeof event.text === 'string'
  }
  if (event.type === 'tool.ended') {
    return (
      isNonEmptyString(event.callId) &&
      TOOL_RESULTS.includes(event.status) &&
      (event.output === undefined || typeof event.output === 'string') &&
      (event.exitCode === undefined || typeof event.exitCode === 'number') &&
      (event.diff === undefined || typeof event.diff === 'string')
    )
  }
  if (event.type === 'warning') {
    return (
      typeof event.message === 'string' &&
      (event.unsent === undefined || typeof event.unsent === 'string') &&
      (event.messageId === undefined || isNonEmptyString(event.messageId)) &&
      (event.unknown === undefined || (event.unknown === true && event.messageId !== undefined))
    )
  }
  if (event.type === 'tool') {
    return (
      (event.callId === undefined || (typeof event.callId === 'string' && event.callId.length > 0)) &&
      typeof event.name === 'string' &&
      (event.target === null || typeof event.target === 'string') &&
      (event.subagentId === undefined || typeof event.subagentId === 'string')
    )
  }
  if (event.type === 'subagent') {
    return (
      typeof event.subagentId === 'string' &&
      event.subagentId.length > 0 &&
      SUBAGENT_STATUSES.includes(event.status) &&
      isNullableString(event.description)
    )
  }
  if (event.type === 'permission') {
    return (
      typeof event.requestId === 'string' &&
      event.requestId.length > 0 &&
      typeof event.tool === 'string' &&
      typeof event.detail === 'string' &&
      (event.subject === undefined || isPermissionSubject(event.subject)) &&
      (event.subagent === undefined || typeof event.subagent === 'string') &&
      (event.delegate === undefined || event.delegate === true) &&
      (event.app === undefined || isNonEmptyString(event.app))
    )
  }
  if (event.type === 'question') {
    return (
      typeof event.requestId === 'string' &&
      event.requestId.length > 0 &&
      typeof event.prompt === 'string' &&
      (event.options === undefined ||
        (Array.isArray(event.options) &&
          event.options.every(
            (option) => !!option && typeof option.label === 'string' && typeof option.description === 'string'
          ))) &&
      (event.multiSelect === undefined || typeof event.multiSelect === 'boolean') &&
      (event.secret === undefined || typeof event.secret === 'boolean') &&
      (event.optional === undefined || typeof event.optional === 'boolean') &&
      (event.files === undefined || typeof event.files === 'boolean') &&
      (event.setId === undefined || typeof event.setId === 'string')
    )
  }
  if (event.type === 'request.resolved') {
    return typeof event.requestId === 'string' && event.requestId.length > 0
  }
  if (event.type === 'instructions') {
    return isStringArray(event.files)
  }
  if (event.type === 'plan') {
    return (
      isNullableString(event.explanation) &&
      Array.isArray(event.steps) &&
      event.steps.every(
        (step) =>
          !!step &&
          typeof step.step === 'string' &&
          (step.status === 'pending' || step.status === 'in-progress' || step.status === 'completed')
      )
    )
  }
  if (event.type === 'media') {
    return typeof event.path === 'string' && event.path.length > 0
  }
  if (event.type === 'app') {
    return isNonEmptyString(event.callId) && isMcpApp(event.app)
  }
  if (event.type === 'visual') {
    return isVisual(event)
  }
  if (event.type === 'suggestion') {
    return typeof event.text === 'string' && event.text.length > 0
  }
  if (event.type === 'goal') {
    return isNullableString(event.objective) && isNullableString(event.status)
  }
  if (event.type === 'usage-limits') {
    return isUsageWindows(event.windows)
  }
  if (event.type === 'context-usage') {
    return Number.isFinite(event.usedTokens) && Number.isFinite(event.maxTokens) && event.maxTokens > 0
  }
  if (event.type === 'checkpoint') {
    return typeof event.checkpointId === 'string' && event.checkpointId.length > 0
  }
  if (event.type === 'compacted') {
    return event.trigger === undefined || event.trigger === 'manual' || event.trigger === 'auto'
  }
  if (event.type === 'session.ended') {
    return (
      (event.reason === 'completed' || event.reason === 'cancelled' || event.reason === 'error') &&
      (event.error === undefined || typeof event.error === 'string') &&
      (event.usagePause === undefined || (!!event.usagePause && isNullableNumber(event.usagePause.resetsAt)))
    )
  }
  return false
}

export function isAbsoluteAdapterCwd(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value))
}

export function capabilityAllows(capabilities: AdapterCapabilities, mode: PermissionMode): boolean {
  return capabilities.permissionModes.includes(mode)
}
