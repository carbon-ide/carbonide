import type { DiffFile } from './diff'

/** Which changes of a run a diff shows. */
export type DiffScope =
  /** What one message changed: from its checkpoint to the end of its turn, or to now while it still runs. */
  | { type: 'turn'; checkpointId: string }
  /** Everything in the worktree that is not committed. */
  | { type: 'uncommitted' }
  /** The worktree against the commit where it left `base`. Without a base, the default branch. */
  | { type: 'branch'; base?: string }
  | { type: 'commit'; commit: string }

export type WorkspaceCommit = { id: string; title: string; /** In milliseconds. */ at: number }

export type FileKind = 'text' | 'markdown' | 'json' | 'html' | 'csv' | 'pdf' | 'zip' | 'binary'

export type ZipEntry = { path: string; size: number }

export type WorkspaceFile = {
  /** Relative to the opened folder. */
  path: string
  kind: FileKind
  /** For every kind that is text. */
  text?: string
  /** The bytes of a PDF as base64. */
  data?: string
  entries?: ZipEntry[]
  /** Names the content that was read. A save has to give it back. */
  hash: string
  editable: boolean
  /** Why the file cannot be edited or is not shown in full. */
  note: string | null
}

/**
 * The user and the agent both changed a file. A null text means that the agent deleted the file, or, with a hash, that
 * its new content is not text.
 */
export type EditConflict = { path: string; mine: string; agent: string | null; /** Names the agent's text. */ hash: string | null }

export type WorkspaceFailure = { ok: false; error: string }

type Calls = {
  diff: {
    request: { runId: string; scope: DiffScope; hideWhitespace?: boolean }
    result: { ok: true; files: DiffFile[] } | WorkspaceFailure
  }
  /** What the scopes of a diff can choose from. Both are empty for a run without git. */
  history: {
    request: { runId: string }
    result:
      | { ok: true; git: boolean; commits: WorkspaceCommit[]; bases: string[]; base: string | null }
      | WorkspaceFailure
  }
  /** Without a run, `files` and `read` use the open project, which is read-only here. */
  files: { request: { runId: string | null }; result: { ok: true; paths: string[] } | WorkspaceFailure }
  read: {
    request: { runId: string | null; path: string }
    result: { ok: true; file: WorkspaceFile } | (WorkspaceFailure & { missing?: true })
  }
  /** `base` is the hash of the text that the user edited. The file stays as it is when it has another one by now. */
  save: {
    request: { runId: string; path: string; text: string; base: string }
    result: { ok: true; hash: string } | { ok: false; conflict: EditConflict } | WorkspaceFailure
  }
  /** The files that the user saved during a turn and that lost those edits to the agent. */
  conflicts: { request: { runId: string }; result: { ok: true; conflicts: EditConflict[] } | WorkspaceFailure }
  /**
   * `hash` is the one of the conflict, so a text that the user did not see is never replaced. The answer has the hash of
   * the text that was written, which is only there for `mine`.
   */
  resolve: {
    request: { runId: string; path: string; keep: 'mine' | 'agent'; text: string; hash: string | null }
    result: { ok: true; hash?: string } | { ok: false; conflict: EditConflict } | WorkspaceFailure
  }
}

export type WorkspaceMethod = keyof Calls
export type WorkspaceRequest<Method extends WorkspaceMethod = WorkspaceMethod> = Calls[Method]['request']
export type WorkspaceResult<Method extends WorkspaceMethod = WorkspaceMethod> = Calls[Method]['result']

/** One request with the name of its method. */
export type WorkspaceCall = {
  [Method in WorkspaceMethod]: { method: Method; request: WorkspaceRequest<Method> }
}[WorkspaceMethod]

export type WorkspaceApi = {
  [Method in WorkspaceMethod]: (request: WorkspaceRequest<Method>) => Promise<WorkspaceResult<Method>>
}

export const WORKSPACE_METHODS: WorkspaceMethod[] = ['diff', 'history', 'files', 'read', 'save', 'conflicts', 'resolve']

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** The name of a file on disk never has a zero byte. */
function isPath(value: unknown): value is string {
  return isText(value) && !value.includes('\0')
}

export function isCheckpointId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
}

function isDiffScope(value: unknown): value is DiffScope {
  const scope = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return (
    scope.type === 'uncommitted' ||
    (scope.type === 'turn' && isCheckpointId(scope.checkpointId)) ||
    (scope.type === 'branch' && (scope.base === undefined || isText(scope.base))) ||
    // Only the id of a commit, so nothing can be read as an option of git.
    (scope.type === 'commit' && typeof scope.commit === 'string' && /^[0-9a-f]{40,64}$/.test(scope.commit))
  )
}

export function isWorkspaceCall(value: unknown): value is WorkspaceCall {
  const call = value as { method?: unknown; request?: unknown } | null | undefined
  if (!call?.request || typeof call.request !== 'object') {
    return false
  }
  const { method } = call
  const { runId, path, text, base, scope, hideWhitespace, keep, hash } = call.request as Record<string, unknown>
  if (method === 'files' || method === 'read') {
    return (runId === null || isText(runId)) && (method === 'files' || isPath(path))
  }
  if (!isText(runId)) {
    return false
  }
  if (method === 'diff') {
    return isDiffScope(scope) && (hideWhitespace === undefined || typeof hideWhitespace === 'boolean')
  }
  if (method === 'save') {
    return isPath(path) && typeof text === 'string' && isText(base)
  }
  if (method === 'resolve') {
    return (
      isPath(path) &&
      typeof text === 'string' &&
      (keep === 'mine' || keep === 'agent') &&
      (hash === null || isText(hash))
    )
  }
  return method === 'history' || method === 'conflicts'
}
