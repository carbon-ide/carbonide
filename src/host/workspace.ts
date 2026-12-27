import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, extname, join, posix, relative, resolve, sep } from 'node:path'
import type {
  EditConflict,
  FileKind,
  WorkspaceCall,
  WorkspaceFile,
  WorkspaceRequest,
  WorkspaceResult
} from '../shared/workspace'
import { folderIgnoredByGit, type AgentRunHost, type RunWorkspace } from './agent-runs'
import type { Checkpoints } from './checkpoints'
import { canMergeLines, mergeLines } from './merge'
import { readDiff, readHistory } from './run-diffs'
import { canonicalPath, ensureParent, followInside, placeInside, RUN_SKIP_DIRS, type FollowedPath, type LinkRoot } from './run-files'
import { git } from './run-git'
import { MAX_ZIP_ENTRIES, readZipEntries } from './zip'

const MAX_TEXT_BYTES = 2 * 1024 * 1024
const MAX_FILE_BYTES = 50 * 1024 * 1024
const MAX_LISTED = 20_000
const LIST_TIMEOUT_MS = 20_000
const RUN_GONE = 'This run is not available any more.'
const NO_PROJECT = 'Open a project first.'
const MIXED_LINE_ENDS = 'The lines of this file do not all end with LF or all with CRLF, so it can only be read.'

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

/** What the user saved while the agent was at work. `before` is the text that the first save replaced. */
type UserEdit = { before: string; mine: string }

/** The text is null when the content is not text. */
type DiskText = { text: string | null; hash: string }

export type WorkspaceHost = {
  handle: (call: WorkspaceCall) => WorkspaceResult
  /** The files of a run where the user has to choose a text. None for a run of another project. */
  conflicts: (runId: string) => EditConflict[]
  /** The agent of a run has stopped, so edits that are still in the files need no check any more. */
  turnEnded: (runId: string) => EditConflict[]
  /** The files were reverted or deleted, so nothing is left to choose. */
  forget: (runId: string) => void
}

export type WorkspaceHostOptions = {
  agentRuns: AgentRunHost
  checkpoints: Checkpoints
  /** The folder of the open project, with every link resolved. */
  projectRoot: () => string | null
  /** The same folder by the path that the user opened. */
  openedRoot: () => string | null
  publishRuns: () => void
}

function hashOf(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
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

/** A text area knows only one line end, so a save of a text with several would change lines that nobody touched. */
function hasOneLineEnd(text: string): boolean {
  const ends = new Set(text.match(/\r\n|\r|\n/g))
  return ends.size < 2 && !ends.has('\r')
}

/** The text on the disk, or null when there is none any more. */
function readDisk(path: string): DiskText | null {
  try {
    const content = readBytes(path, MAX_FILE_BYTES)
    if (!content) {
      throw new Error('The file is too large to edit here.')
    }
    return { text: isTextContent(content) ? content.toString('utf8') : null, hash: hashOf(content) }
  } catch (error) {
    if (isMissing(error)) {
      return null
    }
    throw error
  }
}

/** Replaces the file in one step, so the agent never reads half of it. */
function writeText(path: string, text: string): void {
  ensureParent(path)
  const mode = lstatSync(path, { throwIfNoEntry: false })?.mode
  const temp = join(dirname(path), `.carbonide-save-${randomUUID()}`)
  try {
    writeFileSync(temp, text)
    if (mode !== undefined) {
      chmodSync(temp, mode & 0o777)
    }
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

function toSlashes(path: string): string {
  return path.split(sep).join('/')
}

/** All lines of the user are in the agent's text too, so nothing was lost. */
function keepsUserEdit({ before, mine }: UserEdit, agent: string): boolean {
  const texts = [before, agent, mine].map((text) => Buffer.from(text)) as [Buffer, Buffer, Buffer]
  if (!texts.every(canMergeLines)) {
    return false
  }
  const merged = mergeLines(...texts)
  return !merged.replaced && merged.content.equals(texts[1])
}

/** The repository around a folder can ignore it. Git then lists nothing, and a run works in a plain copy. */
function isIgnoredFolder(root: string): boolean {
  const top = git(root, ['rev-parse', '--show-toplevel'])
  return top.ok && top.stdout !== '' && folderIgnoredByGit(canonicalPath(top.stdout), canonicalPath(root))
}

/** Lists what git would add, or every file of a folder that git does not manage. */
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
      .sort()
      .slice(0, MAX_LISTED)
  }
  const found: string[] = []
  const folders = [root]
  for (let folder = folders.shift(); folder !== undefined && found.length < MAX_LISTED; folder = folders.shift()) {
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
  return found.sort().slice(0, MAX_LISTED)
}

export function createWorkspaceHost(options: WorkspaceHostOptions): WorkspaceHost {
  const { agentRuns, checkpoints, projectRoot, openedRoot, publishRuns } = options
  /** The user's edits by run and by the path of the file. */
  const edits = new Map<string, Map<string, UserEdit>>()

  /** The run, but only for the project it belongs to. */
  function runFor(runId: string): RunWorkspace | null {
    const root = projectRoot()
    return root !== null && agentRuns.relation(runId, root) !== 'other' ? agentRuns.workspace(runId) : null
  }

  /** The absolute path of a file that may be edited, or why it may not. */
  function editablePath(
    run: RunWorkspace,
    named: string
  ): { ok: true; absolute: string; path: string } | { ok: false; error: string } {
    if (run.locked) {
      return { ok: false, error: run.locked }
    }
    const place = placeInside([run.cwd], named)
    const absolute = join(run.cwd, place ?? '')
    if (!place) {
      return { ok: false, error: 'This file is outside the workspace, so it can only be read.' }
    }
    const inside = toSlashes(place)
    if (inside.split('/').some((part) => RUN_SKIP_DIRS.has(part) || part.toLowerCase() === '.git')) {
      return { ok: false, error: 'This file belongs to a tool folder, so it can only be read.' }
    }
    const found = followInside([{ folder: run.folder }], absolute)
    if (!found.ok || found.path !== absolute) {
      return { ok: false, error: 'This path is a link or behind one, so it can only be read.' }
    }
    if (!found.missing && !lstatSync(absolute).isFile()) {
      return { ok: false, error: 'This path is not a file, so it can only be read.' }
    }
    return { ok: true, absolute, path: inside }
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

  /**
   * Follows the links of a path to read. They may lead into the copy of the run, and into the open project, also by the
   * path that the user opened. Nothing is written to a path from here.
   */
  function followToRead(run: RunWorkspace | null, project: string | null, path: string): FollowedPath {
    const opened = openedRoot()
    const roots: LinkRoot[] = run ? [{ folder: run.folder }] : []
    if (project !== null) {
      roots.push({ folder: project, names: opened === null ? [] : [opened] })
    }
    return followInside(roots, path)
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
      const found = followToRead(place.inProject ? null : run, project, place.absolute)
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
    const base = { path: place.path, hash: hashOf(content), editable: false, note: null }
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
    if (!run || place.inProject) {
      const note = 'This is the open project, so the file can only be read. Files of a run can be edited.'
      return { ok: true, file: { ...file, note } }
    }
    const editable = editablePath(run, path)
    const note = !editable.ok ? editable.error : hasOneLineEnd(file.text ?? '') ? null : MIXED_LINE_ENDS
    return { ok: true, file: { ...file, editable: note === null, note } }
  }

  /** Keeps what the user saved, so the agent cannot replace it unnoticed. */
  function noteEdit(run: RunWorkspace, path: string, before: string, mine: string): void {
    const edited = edits.get(run.id) ?? new Map<string, UserEdit>()
    edited.set(path, { before: edited.get(path)?.before ?? before, mine })
    edits.set(run.id, edited)
  }

  function finishSave(run: RunWorkspace, path: string, before: string, text: string): void {
    if (run.running) {
      noteEdit(run, path, before, text)
      return
    }
    // The user saved over the agent's text after the turn, so there is nothing left to choose.
    edits.get(run.id)?.delete(path)
    try {
      // The user has seen these edits, so Accept must not ask for another review of them.
      agentRuns.refreshReview(run.id)
    } catch {
      // The file is saved either way. Accept reads the files again and then asks for a new review.
    }
    publishRuns()
  }

  function save({ runId, path: named, text, base }: WorkspaceRequest<'save'>): WorkspaceResult<'save'> {
    const run = runFor(runId)
    if (!run) {
      return failed(RUN_GONE, RUN_GONE)
    }
    const target = editablePath(run, named)
    if (!target.ok) {
      return target
    }
    const { path } = target
    try {
      const current = readDisk(target.absolute)
      if (current?.hash !== base) {
        return {
          ok: false,
          conflict: { path, mine: text, agent: current?.text ?? null, hash: current?.hash ?? null }
        }
      }
      writeText(target.absolute, text)
      finishSave(run, path, current.text ?? '', text)
      return { ok: true, hash: hashOf(text) }
    } catch (error) {
      return failed(error, 'The file could not be saved.')
    }
  }

  /**
   * What is at the path of an edit now, as `readFile` shows it. Null when the file is gone, also when the agent put a
   * folder or a link out of the workspace there.
   */
  function readAgentText(run: RunWorkspace, path: string): DiskText | null {
    try {
      // A turn can end while another project is open, and its links must not lead into that one.
      const project = runFor(run.id) ? projectRoot() : null
      const found = followToRead(run, project, join(run.cwd, path))
      return found.ok && !found.missing ? readDisk(found.path) : null
    } catch {
      return null
    }
  }

  function conflicts(runId: string): EditConflict[] {
    const run = agentRuns.workspace(runId)
    const found: EditConflict[] = []
    for (const [path, edit] of run ? (edits.get(runId) ?? []) : []) {
      const current = readAgentText(run!, path)
      const agent = current?.text ?? null
      if (agent !== edit.mine && (agent === null || !keepsUserEdit(edit, agent))) {
        found.push({ path, mine: edit.mine, agent, hash: current?.hash ?? null })
      }
    }
    return found
  }

  function resolveConflict(request: WorkspaceRequest<'resolve'>): WorkspaceResult<'resolve'> {
    const { runId, keep, text, hash } = request
    const run = runFor(runId)
    if (!run) {
      return failed(RUN_GONE, RUN_GONE)
    }
    const place = placeInside([run.cwd], request.path)
    if (!place) {
      return failed('This file is outside the workspace, so it can only be read.', '')
    }
    const path = toSlashes(place)
    const target = editablePath(run, path)
    if (keep === 'mine' && !target.ok) {
      const other = readAgentText(run, path) ? 'Keep the text of the agent' : 'Leave it deleted'
      return failed(run.locked ?? `${target.error} Your text cannot be saved there. Choose "${other}" instead.`, '')
    }
    try {
      const absolute = join(run.cwd, place)
      // A file that cannot be read must not be replaced as if it were gone.
      const current = keep === 'mine' ? readDisk(absolute) : readAgentText(run, path)
      if ((current?.hash ?? null) !== hash) {
        return {
          ok: false,
          conflict: { path, mine: text, agent: current?.text ?? null, hash: current?.hash ?? null }
        }
      }
      if (keep === 'agent') {
        // This changes nothing on the disk, so it also answers for a path that is a link or a folder by now.
        edits.get(runId)?.delete(path)
        return { ok: true }
      }
      writeText(absolute, text)
      // Only now, because the text of the user is nowhere else when the write fails.
      edits.get(runId)?.delete(path)
      finishSave(run, path, current?.text ?? '', text)
      return { ok: true }
    } catch (error) {
      return failed(error, 'The file could not be saved.')
    }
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
        return root === null
          ? failed(runId === null ? NO_PROJECT : RUN_GONE, RUN_GONE)
          : { ok: true, paths: listFiles(root) }
      }
      case 'read':
        return readFile(call.request)
      case 'save':
        return save(call.request)
      case 'conflicts':
        return withRun(call.request.runId, ({ id }) => ({ ok: true as const, conflicts: conflicts(id) }))
      case 'resolve':
        return resolveConflict(call.request)
    }
  }

  return {
    handle: (call) => {
      try {
        return handle(call)
      } catch (error) {
        return failed(error, 'The files of this run could not be read.')
      }
    },
    conflicts: (runId) => (runFor(runId) ? conflicts(runId) : []),
    // A turn can also end after another project was opened, and the edits of its run have to stay correct.
    turnEnded: (runId) => {
      const open = conflicts(runId)
      const edited = edits.get(runId)
      for (const path of [...(edited?.keys() ?? [])]) {
        if (!open.some((conflict) => conflict.path === path)) {
          edited?.delete(path)
        }
      }
      return open
    },
    forget: (runId) => {
      edits.delete(runId)
    }
  }
}
