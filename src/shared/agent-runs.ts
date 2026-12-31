export const AGENT_RUN_ISOLATIONS = ['worktree', 'copy'] as const

export type AgentRunIsolation = (typeof AGENT_RUN_ISOLATIONS)[number]

export const AGENT_RUN_STATUSES = ['running', 'review'] as const

export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number]

export const NON_GIT_WARNING =
  'This folder is not a git repository. Carbonide copied the files the agent may edit.'

export const GIT_MISSING_WARNING =
  'Git is not installed, so Carbonide copied the files instead of creating a worktree.'

export const NO_COMMITS_WARNING =
  'This git repository has no commits, so Carbonide could not create a worktree. Carbonide copied the files the agent may edit.'

export const IGNORED_FOLDER_WARNING =
  'This folder is ignored by the enclosing git repository, so Carbonide could not create a worktree. Carbonide copied the files the agent may edit.'

export const SAME_FOLDER_WARNING =
  'The git repository of this folder changed since this conversation started. So that the conversation can go on in its folder, Carbonide copied the files the agent may edit instead of creating a worktree.'

/** The answer to an action on a run that the host does not have. It can have finished an Accept of it by itself. */
export const RUN_NOT_AVAILABLE =
  'This agent run is no longer available. Its edits may already have been applied, so check the project.'

const IGNORED_FILES_PREFIX = 'These ignored files will not be copied:'

export function ignoredFilesWarning(paths: string[]): string | null {
  if (paths.length === 0) {
    return null
  }
  const shown = paths.slice(0, 5).join(', ')
  const rest = paths.length > 5 ? ` and ${paths.length - 5} more` : ''
  return `${IGNORED_FILES_PREFIX} ${shown}${rest}.`
}

export type AgentRunChangeKind = 'added' | 'edited' | 'deleted'

export type AgentRunChange = {
  path: string
  kind: AgentRunChangeKind
  /** How many lines the run added and removed. Absent for a file that cannot be counted, such as an image. */
  lines?: ChangedLines
}

export type ChangedLines = { added: number; removed: number }

function isChangedLines(value: unknown): value is ChangedLines {
  const { added, removed } = (value && typeof value === 'object' ? value : {}) as Partial<ChangedLines>
  return [added, removed].every((count) => typeof count === 'number' && Number.isInteger(count) && count >= 0)
}

export type AgentRunSnapshot = {
  id: string
  projectRoot: string
  cwd: string
  isolation: AgentRunIsolation
  warning: string | null
  status: AgentRunStatus
  changed: string[]
  changes: AgentRunChange[]
  /** Another one for each review of the edits, also when the list of changes stays the same. */
  reviewId?: string
  canonicalRoot: string
  settled: 'accepted' | 'discarded' | null
  /** The run is finished, but its isolated copy is still there. */
  copyLeft: boolean
  /** The copy stays because it holds edits that were not accepted. Otherwise it could not be removed completely. */
  copyKept?: boolean
  /** Checkpoint refs of the finished run stay in the user's repository. The warning names them. */
  refsKept?: boolean
  /** Files in which the agent's version replaced someone else's change. The warning says where the backups are. */
  backups: string[]
  /** The project folder is gone, so the run can only be discarded until it is back. */
  projectMissing: boolean
  /** An Accept was started, but its saved state cannot be read. The run can only be discarded. */
  acceptUnreadable?: boolean
  /** An Accept was started, finished or not. A host that starts again can finish it, so the edits can get applied. */
  acceptStarted?: boolean
  /** Going back to a message with its files did not finish, so the run waits until that works. */
  restoreUnfinished?: boolean
  /** An action on the run was refused with the offer of a restart, and the agent has not ended since then. */
  needsRestart?: boolean
}

export type AgentRunList = {
  runs: AgentRunSnapshot[]
}

export type AgentRunStartResult =
  | { ok: true; run: AgentRunSnapshot }
  | { ok: false; error: string }

export type AgentRunActionResult =
  | { ok: true; run: AgentRunSnapshot | null }
  /**
   * `asksAboutCopy` marks the question that Remove copy asks before it deletes edits that were not accepted.
   * `restartToken` is set when only a restart of the background process is sure to end the agent of the run. It names
   * that background process, and the window sends it back with the restart.
   * `discardToken` is set when the error warns about what Discard does. The window sends it back with Discard.
   */
  | { ok: false; error: string; asksAboutCopy?: boolean; restartToken?: string; discardToken?: string }

export function isAgentRunIsolation(value: unknown): value is AgentRunIsolation {
  return typeof value === 'string' && (AGENT_RUN_ISOLATIONS as readonly string[]).includes(value)
}

export function isAgentRunStatus(value: unknown): value is AgentRunStatus {
  return typeof value === 'string' && (AGENT_RUN_STATUSES as readonly string[]).includes(value)
}

export function isAgentRunSnapshot(value: unknown): value is AgentRunSnapshot {
  if (!value || typeof value !== 'object') {
    return false
  }
  const run = value as AgentRunSnapshot
  return (
    typeof run.id === 'string' &&
    run.id.length > 0 &&
    typeof run.projectRoot === 'string' &&
    run.projectRoot.length > 0 &&
    typeof run.cwd === 'string' &&
    run.cwd.length > 0 &&
    isAgentRunIsolation(run.isolation) &&
    (run.warning === null || typeof run.warning === 'string') &&
    isAgentRunStatus(run.status) &&
    Array.isArray(run.changed) &&
    run.changed.every((path) => typeof path === 'string') &&
    Array.isArray(run.changes) &&
    run.changes.every(
      (change) =>
        change &&
        typeof change.path === 'string' &&
        (change.kind === 'added' || change.kind === 'edited' || change.kind === 'deleted') &&
        (change.lines === undefined || isChangedLines(change.lines))
    ) &&
    (run.reviewId === undefined || typeof run.reviewId === 'string') &&
    typeof run.canonicalRoot === 'string' &&
    run.canonicalRoot.length > 0 &&
    (run.settled === null || run.settled === 'accepted' || run.settled === 'discarded') &&
    typeof run.copyLeft === 'boolean' &&
    (run.copyKept === undefined || typeof run.copyKept === 'boolean') &&
    (run.refsKept === undefined || typeof run.refsKept === 'boolean') &&
    Array.isArray(run.backups) &&
    run.backups.every((path) => typeof path === 'string') &&
    typeof run.projectMissing === 'boolean' &&
    (run.acceptUnreadable === undefined || typeof run.acceptUnreadable === 'boolean') &&
    (run.acceptStarted === undefined || typeof run.acceptStarted === 'boolean') &&
    (run.restoreUnfinished === undefined || typeof run.restoreUnfinished === 'boolean') &&
    (run.needsRestart === undefined || typeof run.needsRestart === 'boolean')
  )
}

export function isAgentRunList(value: unknown): value is AgentRunList {
  if (!value || typeof value !== 'object') {
    return false
  }
  const list = value as AgentRunList
  return Array.isArray(list.runs) && list.runs.every(isAgentRunSnapshot)
}
