import type {
  AdapterAttachment,
  AdapterCapabilities,
  AdapterControl,
  AdapterEvent,
  AdapterLoginStatus,
  AdapterMcpServers,
  AdapterProvider,
  AdapterUsagePause,
  AdapterUsageWindow,
  HiddenSkill,
  InstructionFile,
  PermissionDecision,
  PermissionMode
} from '../../shared/adapters'

export type AdapterSessionContext = {
  sessionId: string
  cwd: string
  prompt: string
  permissionMode: PermissionMode
  /** Null when the request chose none, so the vendor's own configured model applies. */
  model: string | null
  instructions: InstructionFile[]
  effort?: string
  serviceTier?: string
  attachments?: AdapterAttachment[]
  plan?: boolean
  goal?: string
  /** Set on a resumed turn after skills, plugins, or MCP servers changed. */
  reloaded?: boolean
  mcpServers?: AdapterMcpServers
  hiddenSkills?: HiddenSkill[]
  trustProject?: boolean
  /** Aborts when the session is cancelled, including while it is still starting. */
  signal?: AbortSignal
  emit: (event: AdapterEvent) => void
  /** Keeps the folder in use after the session has ended, until what worked in it is gone. */
  hold?: (gone: Promise<void>) => void
}

export type AdapterControlContext = {
  sessionId: string
  cwd: string
  signal: AbortSignal
  emit: (event: AdapterEvent) => void
  /** Keeps the folder in use after the action was answered, until the process that worked in it is gone. */
  hold: (gone: Promise<void>) => void
}

/** Fails the start of a turn because a usage limit was hit, so the end of the turn can say when it resets. */
export class UsageLimitError extends Error {
  readonly usagePause: AdapterUsagePause

  constructor(message: string, usagePause: AdapterUsagePause) {
    super(message)
    this.usagePause = usagePause
  }
}

/** The agent took the message or refused it. `unknown` means that the message went out but no answer came. */
export type SteerResult = { ok: true } | { ok: false; error: string; unknown?: true }

export type AdapterSessionHandle = {
  sessionId: string
  cwd: string
  /** `feedback` is what the user wrote with a denial. It goes to the agent that asked. */
  answerPermission: (requestId: string, decision: PermissionDecision, feedback?: string) => void
  answerQuestion: (requestId: string, answer: string) => void
  /**
   * An adapter that answers before the agent took the message sends a warning with `unknown` and `messageId` when the
   * session ends without a sign that it did.
   */
  steer?: (text: string, attachments: AdapterAttachment[], messageId?: string) => Promise<SteerResult>
  setGoal?: (objective: string | null, paused?: boolean) => Promise<void>
  cancel: () => void
}

export type AdapterProbe = {
  available: boolean
  capabilities: AdapterCapabilities
  login: AdapterLoginStatus
}

export type AgentAdapter = {
  provider: AdapterProvider
  /** The agent works inside this process, so when a session does not end, only the end of this process is sure to. */
  runsInHost?: boolean
  /** What the adapter supports without asking the vendor. */
  capabilities: () => AdapterCapabilities
  /**
   * Asks the vendor for its models, its login, and the permission modes it allows. The session host
   * then does not call `prepare`, `login`, or `refreshModels` to list the adapter.
   */
  probe?: () => Promise<AdapterProbe>
  /**
   * Asks the vendor what it supports, when `capabilities` is empty until this resolves. The session
   * host also waits for it before each turn.
   */
  prepare?: (options: { refresh: boolean }) => Promise<void>
  /** Replaces the vendor command check when the adapter signs in another way. */
  login?: () => Promise<AdapterLoginStatus>
  /** Runs the sign-in of the vendor, which opens the browser. Rejects when it did not work. */
  signIn?: (signal: AbortSignal) => Promise<void>
  /** Updates the models in `capabilities`. The session host calls it only when the login is ready. */
  refreshModels?: () => Promise<void>
  start: (context: AdapterSessionContext) => Promise<AdapterSessionHandle>
  resume: (context: AdapterSessionContext) => Promise<AdapterSessionHandle>
  /** Compacts with a turn of its own, which ends with `session.ended`. */
  compact?: (context: AdapterSessionContext) => Promise<AdapterSessionHandle>
  /** Drops the turns from a checkpoint on. It must not change files. */
  rewind?: (sessionId: string, checkpointId: string) => void
  /** Asks for the account's limits that apply to a model, without a turn. Empty when none apply. */
  usageLimits?: (model: string | null) => Promise<AdapterUsageWindow[]>
  /** The context window of a model that has not run yet, when the adapter can tell. */
  contextWindow?: (model: string | null) => number
  /** Works on a session that has no turn running. */
  control?: (context: AdapterControlContext, control: AdapterControl) => Promise<void>
}

export type CommandResult = {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  missing: boolean
  /** The system refused to start the command, so it is not installed or not allowed to run. `missing` is true as well. */
  blocked?: boolean
}

export type CommandRunner = (
  command: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv; signal?: AbortSignal }
) => Promise<CommandResult>
