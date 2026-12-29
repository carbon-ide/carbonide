import { isUtf8 } from 'node:buffer'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join, posix, relative, resolve, sep } from 'node:path'
import type { FileKind, WorkspaceCall, WorkspaceFile, WorkspaceRequest, WorkspaceResult } from '../shared/workspace'
import { folderIgnoredByGit, type AgentRunHost, type RunWorkspace } from './agent-runs'
import type { Checkpoints } from './checkpoints'
import { readDiff, readHistory } from './run-diffs'
import { canonicalPath, followInside, placeInside, RUN_SKIP_DIRS, type LinkRoot } from './run-files'
import { git } from './run-git'
import { MAX_ZIP_ENTRIES, readZipEntries } from './zip'

const MAX_TEXT_BYTES = 2 * 1024 * 1024
const MAX_FILE_BYTES = 50 * 1024 * 1024
const MAX_LISTED = 20_000
const LIST_TIMEOUT_MS = 20_000
const RUN_GONE = 'This run is not available any more.'
const NO_PROJECT = 'Open a project first.'

const KINDS: Record<string, FileKind> = {
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.json': 'json',
  '.html': 'html',
  '.htm': 'html',
  '.csv': 'csv',
  '.pdf': 'pdf',
  '.zip': 'zip'
}

/** Reads the changes and the files of runs and of the open project. It never changes a file. */
export type WorkspaceHost = {
  handle: (call: WorkspaceCall) => WorkspaceResult
}

export type WorkspaceHostOptions = {
  agentRuns: AgentRunHost
  checkpoints: Checkpoints
  /** The folder of the open project, with every link resolved. */
  projectRoot: () => string | null
  /** The same folder by the path that the user opened. */
  openedRoot: () => string | null
}

function failed(error: unknown, fallback: string): { ok: false; error: string } {
  return { ok: false, error: error instanceof Error ? error.message : typeof error === 'string' ? error : fallback }
}

function isMissing(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException | null)?.code ?? '')
}

/**
 * Reads a file but no device or pipe, which could block forever. Null when it is too large. The path must have no links
 * any more, so one that was put there since then is not followed.
 */
function readBytes(path: string, limit: number): Buffer | null {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) {
      throw new Error('That path is not a file.')
    }
    return stat.size > limit ? null : readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function isTextContent(content: Buffer): boolean {
  return !content.includes(0) && isUtf8(content)
}

function toSlashes(path: string): string {
  return path.split(sep).join('/')
}

/** The repository around a folder can ignore it. Git then lists nothing, and a run works in a plain copy. */
function isIgnoredFolder(root: string): boolean {
  const top = git(root, ['rev-parse', '--show-toplevel'])
  return top.ok && top.stdout !== '' && folderIgnoredByGit(canonicalPath(top.stdout), canonicalPath(root))
}

/** Lists what git would add, or the files of a folder that git does not manage until there are more than the limit. */
function listFiles(root: string): string[] {
  const listed = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], LIST_TIMEOUT_MS)
  if (listed.ok && !isIgnoredFolder(root)) {
    // Git also lists the tracked files of a folder that is a link by now. A look at them would follow that link.
    const folders = new Map([['.', true]])
    const isFolder = (path: string): boolean => {
      const known =
        folders.get(path) ??
        (isFolder(posix.dirname(path)) &&
          lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory() === true)
      folders.set(path, known)
      return known
    }
    return [...new Set(listed.stdout.split('\0').filter(Boolean))]
      .filter((path) => !path.split('/').some((part) => RUN_SKIP_DIRS.has(part)))
      .filter((path) => isFolder(posix.dirname(path)))
      .filter((path) => lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile())
  }
  const found: string[] = []
  const folders = [root]
  for (let folder = folders.shift(); folder !== undefined && found.length <= MAX_LISTED; folder = folders.shift()) {
    let entries
    try {
      entries = readdirSync(folder, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !RUN_SKIP_DIRS.has(entry.name)) {
        folders.push(join(folder, entry.name))
      } else if (entry.isFile()) {
        found.push(toSlashes(relative(root, join(folder, entry.name))))
      }
    }
  }
  return found
}

export function createWorkspaceHost(options: WorkspaceHostOptions): WorkspaceHost {
  const { agentRuns, checkpoints, projectRoot, openedRoot } = options

  /** The run, but only for the project it belongs to. */
  function runFor(runId: string): RunWorkspace | null {
    const root = projectRoot()
    return root !== null && agentRuns.relation(runId, root) !== 'other' ? agentRuns.workspace(runId, root) : null
  }

  /**
   * Where a file to read is, and the path that names it from now on. It reads only the text of the path. A run also
   * reads the rest of its copy and the open project. Null for every other place.
   */
  function locate(
    run: RunWorkspace | null,
    project: string,
    named: string
  ): { absolute: string; path: string; inProject: boolean } | null {
    // A relative path of a run always starts in its own folder.
    const target = run ? resolve(run.cwd, named) : named
    for (const root of run ? [run.cwd, run.folder] : []) {
      const place = placeInside([root], target)
      if (run && place !== null) {
        const absolute = join(root, place)
        return { absolute, path: toSlashes(relative(run.cwd, absolute)), inProject: false }
      }
    }
    const opened = openedRoot()
    const place = placeInside(opened === null ? [project] : [project, opened], target)
    if (place === null) {
      return null
    }
    const absolute = join(project, place)
    // Next to a run, a relative path would name the file of the copy.
    return { absolute, path: toSlashes(run ? absolute : place), inProject: true }
  }

  function readFile({ runId, path }: WorkspaceRequest<'read'>): WorkspaceResult<'read'> {
    const run = runId === null ? null : runFor(runId)
    const project = projectRoot()
    if (project === null || (runId !== null && !run)) {
      return failed(runId === null ? NO_PROJECT : RUN_GONE, RUN_GONE)
    }
    const place = locate(run, project, path)
    if (place === null) {
      return failed(`${path} is outside the workspace, so it cannot be opened here.`, '')
    }
    const gone = { ok: false, error: `${path} does not exist.`, missing: true } as const
    let absolute: string
    let content: Buffer | null
    try {
      // Links may lead into the copy of the run, and into the open project, also by the path that the user opened.
      const opened = openedRoot()
      const roots: LinkRoot[] = [
        ...(run && !place.inProject ? [{ folder: run.folder }] : []),
        { folder: project, names: opened === null ? [] : [opened] }
      ]
      const found = followInside(roots, place.absolute)
      if (!found.ok) {
        const reason = found.reason === 'loop' ? 'leads through too many links' : 'is behind a link to a place outside the workspace'
        return failed(`${path} ${reason}, so it cannot be opened here.`, '')
      }
      if (found.missing) {
        return gone
      }
      absolute = found.path
      content = readBytes(absolute, MAX_FILE_BYTES)
    } catch (error) {
      return isMissing(error) ? gone : failed(error, `${path} could not be read.`)
    }
    if (!content) {
      return failed(`${path} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB, so it cannot be shown.`, '')
    }
    const known = KINDS[extname(absolute).toLowerCase()] ?? 'text'
    const base = { path: place.path, note: null }
    if (known === 'pdf') {
      return { ok: true, file: { ...base, kind: 'pdf', data: content.toString('base64') } }
    }
    if (known === 'zip') {
      const entries = readZipEntries(content)
      const note = !entries
        ? 'The list of files in this archive could not be read.'
        : entries.length === MAX_ZIP_ENTRIES
          ? `Only the first ${MAX_ZIP_ENTRIES} files are listed.`
          : null
      return { ok: true, file: { ...base, kind: entries ? 'zip' : 'binary', entries: entries ?? [], note } }
    }
    if (!isTextContent(content)) {
      return { ok: true, file: { ...base, kind: 'binary', note: 'This is a binary file, so there is no preview.' } }
    }
    const file: WorkspaceFile = { ...base, kind: known, text: content.toString('utf8') }
    if (content.length > MAX_TEXT_BYTES) {
      const text = content.toString('utf8', 0, MAX_TEXT_BYTES)
      return { ok: true, file: { ...file, kind: 'text', text, note: 'Only the first 2 MB of this file are shown.' } }
    }
    return { ok: true, file }
  }

  function withRun<Result>(runId: string, work: (run: RunWorkspace) => Result): Result | { ok: false; error: string } {
    const run = runFor(runId)
    return run ? work(run) : failed(RUN_GONE, RUN_GONE)
  }

  function handle(call: WorkspaceCall): WorkspaceResult {
    switch (call.method) {
      case 'diff': {
        const { runId, scope, hideWhitespace } = call.request
        return withRun(runId, (run) => readDiff(run, checkpoints, scope, hideWhitespace))
      }
      case 'history':
        return withRun(call.request.runId, readHistory)
      case 'files': {
        const { runId } = call.request
        const root = runId === null ? projectRoot() : (runFor(runId)?.cwd ?? null)
        if (root === null) {
          return failed(runId === null ? NO_PROJECT : RUN_GONE, RUN_GONE)
        }
        if (runId !== null && !existsSync(root)) {
          return failed('The opened folder is missing in the isolated copy of this run, so it has no files to list.', '')
        }
        const paths = listFiles(root).sort()
        return { ok: true, paths: paths.slice(0, MAX_LISTED), ...(paths.length > MAX_LISTED ? { cut: true } : {}) }
      }
      case 'read':
        return readFile(call.request)
    }
  }

  return {
    handle: (call) => {
      try {
        return handle(call)
      } catch (error) {
        return failed(error, 'The files of this run could not be read.')
      }
    }
  }
}
