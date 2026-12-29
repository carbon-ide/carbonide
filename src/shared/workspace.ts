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
  /** One file since the run started, which is what Accept takes. Works for every run, also without git. */
  | { type: 'run'; path: string }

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
  /** Why the file is not shown, or not in full. */
  note: string | null
}

export type WorkspaceFailure = { ok: false; error: string }

/** No call changes a file. */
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
  /** Without a run, `files` and `read` use the open project. */
  files: {
    request: { runId: string | null }
    /** `cut` is set when there are more files than the list has. */
    result: { ok: true; paths: string[]; cut?: true } | WorkspaceFailure
  }
  read: {
    request: { runId: string | null; path: string }
    result: { ok: true; file: WorkspaceFile } | (WorkspaceFailure & { missing?: true })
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

export const WORKSPACE_METHODS: WorkspaceMethod[] = ['diff', 'history', 'files', 'read']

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
    (scope.type === 'run' && isPath(scope.path)) ||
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
  const { runId, path, scope, hideWhitespace } = call.request as Record<string, unknown>
  if (method === 'files' || method === 'read') {
    return (runId === null || isText(runId)) && (method === 'files' || isPath(path))
  }
  if (!isText(runId)) {
    return false
  }
  if (method === 'diff') {
    return isDiffScope(scope) && (hideWhitespace === undefined || typeof hideWhitespace === 'boolean')
  }
  return method === 'history'
}
