import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir, uptime } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  GIT_MISSING_WARNING,
  IGNORED_FOLDER_WARNING,
  NO_COMMITS_WARNING,
  NON_GIT_WARNING,
  RUN_NOT_AVAILABLE,
  SAME_FOLDER_WARNING,
  ignoredFilesWarning,
  isAgentRunIsolation,
  isAgentRunStatus,
  type AgentRunChange,
  type AgentRunIsolation,
  type AgentRunSnapshot,
  type AgentRunStatus,
  type ChangedLines
} from '../shared/agent-runs'
import {
  ACCEPT_PROGRESS_NAME,
  ACCEPT_STATE_NAME,
  changedInProject,
  findBackups,
  finishAccept,
  planAccept,
  readAcceptState,
  removeTemps,
  saveAcceptState,
  startCopyRoot,
  type AcceptBackup,
  type AcceptRun,
  type AcceptState
} from './accept'
import {
  createCheckpoints,
  removeCheckpointRefs,
  unfinishedRestore,
  type Checkpoints,
  type SameTurns
} from './checkpoints'
import { readContainedFile } from './contained-file'
import { canMergeLines, countChangedLines } from './merge'
import {
  canonicalPath,
  caseInsensitiveMatch,
  copyFile,
  ensureParent,
  exactEntry,
  flushFolder,
  folderIdentity,
  hashContent,
  hashFile,
  isFolderIdentity,
  isInside,
  isSameFolder,
  pathExistsExact,
  pathPresent,
  removeEmptyParents,
  removeFileOrLink,
  RUN_SKIP_DIRS,
  sameDirectoryEntry,
  writeJson,
  type FolderIdentity
} from './run-files'
import { git, localGitFilters } from './run-git'
import { saveStartDifferences } from './start-differences'

/** Tools can write thousands of files here, so warnings name only the folder. */
const GENERATED_DIRS = new Set(['node_modules', '.git', '.next'])

/** How a run belongs to an open folder. `moved` is the run's project at a new path, `missing` has no folder left. */
export type AgentRunRelation = 'own' | 'moved' | 'missing' | 'other'

/** `discardToken` is set when the error warns about what Discard does. */
type AgentRunFailure = { ok: false; error: string; discardToken?: string }

export type AgentRunAcceptResult =
  | { ok: true; run: AgentRunSnapshot | null; changed: string[] }
  | AgentRunFailure

/** What the checkpoints, the diffs and the file pane need to know about a run. */
export type RunWorkspace = {
  id: string
  /** The private folder of the run. It is deleted with the run. */
  runDir: string
  /** The whole isolated copy, with the rest of a monorepo. */
  folder: string
  /** The opened folder inside the copy, and its path there. */
  cwd: string
  prefix: string
  isolation: AgentRunIsolation
  /** Why the files cannot be changed any more, or null when they can. */
  locked: string | null
  /** The files that a review of the run reads, from the whole copy. Throws when one of them cannot be read. */
  readTree: () => TreeWalk
}

export type AgentRunHost = {
  /**
   * `canonicalRoot` is the folder that was opened. Without it, the path is resolved again. Only `renew` names an
   * `earlier` run, whose id and working folder the new one gets.
   */
  start: (
    projectRoot: string,
    canonicalRoot?: string,
    earlier?: { id: string; cwd: string }
  ) => { ok: true; run: AgentRunSnapshot } | { ok: false; error: string }
  /** With the open folder, a run whose project was moved there can still read its git data. */
  stop: (runId: string, openRoot?: string | null) => { ok: true; run: AgentRunSnapshot } | { ok: false; error: string }
  /**
   * Sets a reviewed run back to running, so an agent can go on in the same folder. A `finished` run never can. One with
   * an unfinished restore cannot until that is over, and `keepMessage` then keeps the message for later.
   */
  resume: (
    runId: string
  ) => { ok: true; run: AgentRunSnapshot } | { ok: false; error: string; finished: boolean; keepMessage?: true }
  /**
   * Removes a reviewed run that certainly holds nothing new, also outside the opened folder and in ignored files. False
   * when the run stays, and its warning then says why. While `isBusy`, an agent can still write in the copy.
   */
  clear: (runId: string, isBusy?: boolean) => boolean
  /**
   * Makes the copy of a cleared run again, at the same path, because a session can go on only in the folder that it
   * started in. Null when this host did not clear the run, or when it belongs to another project.
   */
  renew: (
    runId: string,
    projectRoot: string,
    canonicalRoot?: string
  ) => { ok: true; run: AgentRunSnapshot } | { ok: false; error: string } | null
  /** The run changed nothing, so this host removed it. With a checkpoint, also that `renew` brings that one back. */
  isCleared: (runId: string, checkpointId?: string) => boolean
  list: () => AgentRunSnapshot[]
  /** Runs from before this launch that could not be read, so they are not listed. Null when none could be read. */
  unreadable: () => string[] | null
  relation: (runId: string, openRoot: string) => AgentRunRelation | null
  /** The folder the run's agent works in, including the rest of a monorepo. */
  folder: (runId: string) => string | null
  /** The folders of all runs that belong to a project. */
  foldersOf: (projectRoot: string) => string[]
  /**
   * Null when the run is not listed or its copy is gone. With the open folder, git also works after a move, as in `stop`.
   * The opened subfolder can be missing in the copy, because an agent can rename or delete it. A restore puts it back.
   */
  workspace: (runId: string, openRoot?: string | null) => RunWorkspace | null
  /** Why the run waits until going back to a message with its files works, or null. */
  unfinishedRestore: (runId: string) => string | null
  /** Reads the edits again after the user put back the files of a run that is ready for review. */
  refreshReview: (runId: string) => void
  /** Why no agent can work in a folder, because its run is finished or its Accept was interrupted. Null when one can. */
  blocksAgents: (folder: string) => string | null
  /** Returns the run when it stays listed, so its backups can be shown. */
  accept: (runId: string, openRoot: string | null) => AgentRunAcceptResult
  /**
   * Deletes a kept copy with edits that were not accepted only when the user could see the question about it. Deletes
   * originals and backups only when `discardToken`, from the warning that the user could see, is the current one.
   */
  discard: (
    runId: string,
    copyQuestionShown?: boolean,
    discardToken?: string,
    /** The open folder, so a run whose project was moved there also leaves nothing in its repository. */
    openRoot?: string | null
  ) => { ok: true; run: null } | (AgentRunFailure & { asksAboutCopy?: boolean })
}

type RunRecord = {
  id: string
  projectRoot: string
  canonicalRoot: string
  rootIdentity: FolderIdentity | null
  cwd: string
  isolation: AgentRunIsolation
  warning: string | null
  status: AgentRunStatus
  gitRoot: string | null
  worktreeRoot: string | null
  snapshot: Record<string, string>
  worktreeSnapshot: Record<string, string> | null
  startLinks: Record<string, string>
  worktreeStartLinks: Record<string, string> | null
  reviewSnapshot: Record<string, string> | null
  outsideChanges: string[] | null
  /** Folders end with a slash, except in a list that an older version saved. */
  ignoredFiles: string[] | null
  /** Files in tool folders, which are never reviewed or accepted: at the start, and the new ones at the review. */
  startSkippedFiles: string[]
  /** The same at the start for the whole worktree. Null without an opened subfolder, and for a run of an older version. */
  worktreeStartSkippedFiles: string[] | null
  skippedFiles: string[] | null
  ownerPid: number | null
  startedAt: number | null
  starting: boolean
  settled: 'accepted' | 'discarded' | null
  /** Why the isolated copy of an accepted run is kept. Only the user removes it then. */
  keptCopy: keyof typeof KEPT_COPY | null
  /** The name of the checkpoint refs that stayed in the user's repository. The run is listed until the user read that. */
  keptRefs: string | null
  /** Set when the user read that. The run is not listed any more, but each start tries to delete the refs again. */
  dismissed: boolean
  trackedIgnoredAtStart: string[]
  keptDeletedPaths: string[] | null
  /** Set by an older version while its Accept wrote to the project. This version keeps a separate record for that. */
  applying: boolean
  accept: AcceptState | null
  /** Why the saved Accept cannot be used. `accept` then has only the backups that were found on the disk. */
  acceptUnreadable: keyof typeof ACCEPT_UNREADABLE | null
  /** Why a run without listed edits stays, when nothing else in its warning says so. It is not saved. */
  keptReason: string | null
}

type TreeWalk = {
  files: string[]
  links: Record<string, string>
}

const META_NAME = 'run.json'
const BACKUPS_NAME = 'backups'
const RUN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const ACCEPT_UNREADABLE = {
  damaged:
    'The saved state of the Accept for this run cannot be read, so the open project can have some of the edits already. Check the project, then discard the run.',
  unreadable:
    'The saved state of the Accept for this run cannot be read right now, so the open project can have some of the edits already. Restart Carbonide first to try again. If you still see this message, check the project, then discard the run.'
}
const KEPT_COPY = {
  newer: 'The isolated copy holds newer edits that were not accepted.',
  unchecked: 'The isolated copy could not be compared with the review, so it can hold newer edits that were not accepted.'
}
const RUNS_DIR_MODE = 0o700
const OUTSIDE_WARNING_PREFIX = 'This run also edited files outside the opened folder:'
const SKIPPED_PATHS_PREFIX = 'These paths were left out of the isolated copy:'
const TRACKED_SKIPPED_PREFIX = 'Git tracks files in tool folders that runs do not carry over:'
const GIT_STATUS_TIMEOUT_MS = 60_000
const STILL_WORKING = 'An agent still works in the isolated copy, so the copy stays until that ends.'
const OTHER_INSTANCE = 'Another running app instance started this run, so its isolated copy stays.'

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function ownerStillRunning(record: RunRecord): boolean {
  if (typeof record.ownerPid !== 'number' || record.ownerPid === process.pid || !processIsAlive(record.ownerPid)) {
    return false
  }
  // A PID saved before this boot cannot belong to the app that started the run.
  if (typeof record.startedAt === 'number' && record.startedAt < Date.now() - uptime() * 1000 - 2000) {
    return false
  }
  return true
}

function shouldSkipRunEntry(name: string): boolean {
  return RUN_SKIP_DIRS.has(name)
}

function pathSkipped(relativePath: string): boolean {
  return relativePath.split('/').some((part) => shouldSkipRunEntry(part))
}

/**
 * Throws when it is unknown if the entry exists. A wrong list of ignored files can hide edits, and the isolated copy would
 * then be deleted with them.
 */
function entryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    // ENOTDIR means that a file is where a parent folder would be.
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return false
    }
    throw error
  }
}

function insideNestedGit(repoRoot: string, relativePath: string): boolean {
  let current = dirname(join(repoRoot, relativePath))
  const root = resolve(repoRoot)
  while (resolve(current) !== root && resolve(current).startsWith(`${root}${sep}`)) {
    if (entryExists(join(current, '.git'))) {
      return true
    }
    current = dirname(current)
  }
  return false
}

function withoutSlash(path: string): string {
  return path.replace(/\/+$/, '')
}

/** The paths as git prints them, so a folder ends with a slash. */
function gitEntryList(repoCwd: string, args: string[]): string[] {
  const listed = git(repoCwd, args, GIT_STATUS_TIMEOUT_MS)
  if (!listed.ok) {
    throw new Error(listed.stderr || 'Ignored files could not be listed.')
  }
  return listed.stdout.split('\0').filter(Boolean)
}

function gitPathList(repoCwd: string, args: string[]): string[] {
  return gitEntryList(repoCwd, args).map(withoutSlash)
}

/** Folders keep their slash, so that the list saved at the review still tells what each entry was. */
function ignoredRepoPaths(worktreeRoot: string, nestedRoot: string, trackedIgnoredAtStart: string[]): string[] {
  const kept = new Set(trackedIgnoredAtStart)
  const listed = [
    ...gitEntryList(worktreeRoot, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']),
    ...gitPathList(worktreeRoot, ['ls-files', '-z', '-c', '-i', '--exclude-standard'])
  ]
  const expanded: string[] = []
  for (const entry of listed) {
    const path = withoutSlash(entry)
    const coversKept = [...kept].some((keptPath) => keptPath === path || keptPath.startsWith(`${path}/`))
    // A staged file can sit inside an ignored folder. The folder name alone would hide that file.
    if (coversKept && !kept.has(path)) {
      expanded.push(
        ...gitPathList(worktreeRoot, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', path]),
        ...gitPathList(worktreeRoot, ['ls-files', '-z', '-c', '-i', '--exclude-standard', '--', path])
      )
      continue
    }
    expanded.push(entry)
  }
  return [
    ...new Set(expanded.filter((path) => path && !kept.has(withoutSlash(path)) && !insideNestedGit(nestedRoot, path)))
  ].sort()
}

function submoduleIgnoredRepoPaths(gitRoot: string, treeRoot: string, prefix = ''): string[] {
  const ignored: string[] = []
  let submodules: string[] = []
  try {
    submodules = checkedOutSubmodulePaths(gitRoot)
  } catch {
    // The copy already left an unreadable submodule out. Do not fail the run for the same checkout.
    return ignored
  }
  for (const submodule of submodules) {
    const checkout = join(gitRoot, submodule)
    const copy = join(treeRoot, submodule)
    const repoPrefix = prefix ? `${prefix}/${submodule}` : submodule
    // An uninitialised submodule is an empty folder. Git then answers from the parent repo.
    if (!entryExists(checkout) || !entryExists(copy) || !entryExists(join(checkout, '.git'))) {
      continue
    }
    ignored.push(...submoduleIgnoredRepoPaths(checkout, copy, repoPrefix))
    let files: string[] = []
    try {
      const walked = walkTree(copy, copy, { files: [], links: {} })
      files = [...walked.files, ...Object.keys(walked.links)]
    } catch {
      continue
    }
    let nested: string[] = []
    try {
      nested = checkedOutSubmodulePaths(checkout)
    } catch {
      continue
    }
    files = files.filter(
      (path) =>
        !nested.some((entry) => path === entry || path.startsWith(`${entry}/`)) &&
        !checkoutParentIsLink(checkout, path)
    )
    if (files.length === 0) {
      continue
    }
    const listed = git(
      checkout,
      ['check-ignore', '-z', '--stdin'],
      GIT_STATUS_TIMEOUT_MS,
      `${files.join('\0')}\0`
    )
    if (listed.status === 1) {
      continue
    }
    if (!listed.ok) {
      throw new Error(listed.stderr || 'Ignored files could not be listed.')
    }
    for (const path of listed.stdout.split('\0').filter(Boolean)) {
      ignored.push(`${repoPrefix}/${path.replace(/\/+$/, '')}`)
    }
  }
  return ignored
}

function checkoutParentIsLink(checkout: string, relativePath: string): boolean {
  const parts = relativePath.split('/').filter(Boolean)
  let current = checkout
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) {
        return true
      }
    } catch {
      return false
    }
  }
  return false
}

function trackedIgnoredPaths(gitRoot: string): string[] {
  return gitPathList(gitRoot, ['ls-files', '-z', '-c', '-i', '--exclude-standard'])
}

function pathIsIgnored(relativePath: string, ignored: string[]): boolean {
  return ignored.some((entry) => {
    const path = withoutSlash(entry)
    return relativePath === path || relativePath.startsWith(`${path}/`)
  })
}

/** Runs use a plain copy of such a folder. */
export function folderIgnoredByGit(gitRoot: string, projectRoot: string): boolean {
  const relativePath = relative(gitRoot, projectRoot).split(sep).join('/')
  if (!relativePath || relativePath.startsWith('..')) {
    return false
  }
  if (git(gitRoot, ['check-ignore', '-q', '--', relativePath]).ok) {
    return true
  }
  if (!existsSync(join(projectRoot, 'package.json'))) {
    return false
  }
  return git(gitRoot, ['check-ignore', '-q', '--', `${relativePath}/package.json`]).ok
}

function gitFailureIsMissingRepo(stderr: string): boolean {
  const text = stderr.toLowerCase()
  return text.includes('not a git repository') || text.includes('not a git work tree')
}

function gitRootFor(
  projectRoot: string
): { root: string; hasHead: boolean; prefix: string } | null | { missing: true } {
  const inside = git(projectRoot, ['rev-parse', '--is-inside-work-tree'])
  if (inside.missing) {
    return { missing: true }
  }
  if (!inside.ok || inside.stdout !== 'true') {
    if (!inside.ok && inside.stderr && !gitFailureIsMissingRepo(inside.stderr)) {
      throw new Error(inside.stderr)
    }
    return null
  }
  const top = git(projectRoot, ['rev-parse', '--show-toplevel'])
  if (!top.ok || top.stdout.length === 0) {
    throw new Error(top.stderr || 'The git repository root could not be read.')
  }
  const prefix = git(projectRoot, ['rev-parse', '--show-prefix'])
  const head = git(projectRoot, ['rev-parse', '--verify', 'HEAD'])
  const root = canonicalPath(top.stdout)
  return {
    root,
    hasHead: head.ok,
    prefix: prefix.ok ? onDiskRelativePath(root, prefix.stdout.replace(/\/+$/, ''), new Map()) : ''
  }
}

function walkTree(
  root: string,
  current = root,
  found: TreeWalk = { files: [], links: {} },
  strict = false,
  skipPath?: (relativePath: string) => boolean,
  unreadable?: string[]
): TreeWalk {
  let entries
  try {
    entries = readdirSync(current, { withFileTypes: true })
  } catch (error) {
    if (strict) {
      throw error instanceof Error ? error : new Error('The isolated copy could not be read.')
    }
    const relativePath = relative(root, current).split(sep).join('/')
    if (relativePath) {
      unreadable?.push(relativePath)
    }
    return found
  }
  for (const entry of entries) {
    const absolute = join(current, entry.name)
    let stat
    try {
      stat = lstatSync(absolute)
    } catch (error) {
      if (strict) {
        throw error instanceof Error ? error : new Error('The isolated copy could not be read.')
      }
      unreadable?.push(relative(root, absolute).split(sep).join('/'))
      continue
    }
    if ((stat.isDirectory() || stat.isSymbolicLink()) && shouldSkipRunEntry(entry.name)) {
      continue
    }
    if (!stat.isDirectory() && entry.name === '.git') {
      continue
    }
    const relativePath = relative(root, absolute).split(sep).join('/')
    if (skipPath?.(relativePath)) {
      continue
    }
    if (stat.isSymbolicLink()) {
      try {
        found.links[relativePath] = readlinkSync(absolute)
      } catch (error) {
        if (strict) {
          throw error instanceof Error ? error : new Error('The isolated copy could not be read.')
        }
      }
      continue
    }
    if (stat.isDirectory()) {
      walkTree(root, absolute, found, strict, skipPath, unreadable)
      continue
    }
    if (stat.isFile()) {
      found.files.push(relativePath)
    }
  }
  return found
}

function snapshotTree(root: string, strict = false, skip?: (relativePath: string) => boolean): Record<string, string> {
  const snapshot: Record<string, string> = {}
  for (const relativePath of walkTree(root, root, { files: [], links: {} }, strict, skip).files) {
    if (skip?.(relativePath)) {
      continue
    }
    const hash = hashFile(join(root, relativePath))
    if (!hash) {
      if (strict) {
        throw new Error(`The isolated copy could not read ${relativePath}.`)
      }
      continue
    }
    snapshot[relativePath] = hash
  }
  return snapshot
}

function sameSnapshot(left: Record<string, string>, right: Record<string, string>): boolean {
  const names = new Set([...Object.keys(left), ...Object.keys(right)])
  return [...names].every((path) => left[path] === right[path])
}

function removeSymlinkAncestors(root: string, relativePath: string): void {
  const parts = relativePath.split('/').filter(Boolean)
  let current = root
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) {
        removeFileOrLink(current)
      }
    } catch {
      return
    }
  }
}


function resolvedLinkTarget(root: string, relativePath: string, target: string): string {
  return isAbsolute(target) ? resolve(target) : resolve(dirname(join(root, relativePath)), target)
}

function rebaseLinkTarget(sourceRoot: string, destRoot: string, relativePath: string, target: string): string {
  const resolved = resolvedLinkTarget(sourceRoot, relativePath, target)
  const sourceCanonical = canonicalPath(sourceRoot)
  const targetCanonical = canonicalPath(resolved)
  if (!isInside(sourceCanonical, targetCanonical)) {
    throw new Error(`The project link ${relativePath} points outside the opened folder.`)
  }
  const relativeTarget = relative(sourceCanonical, targetCanonical)
  const destTarget = relativeTarget ? join(destRoot, relativeTarget) : destRoot
  const fromDir = dirname(join(destRoot, relativePath))
  return relative(fromDir, destTarget) || '.'
}

/** Some Node versions leave a link to nothing in place when `rmSync` should remove it. */
function removeEntry(path: string): void {
  if (!entryExists(path)) {
    return
  }
  if (lstatSync(path).isSymbolicLink()) {
    removeFileOrLink(path)
  } else {
    rmSync(path, { recursive: true, force: true })
  }
}

function copyLink(fromRoot: string, toRoot: string, relativePath: string): void {
  removeSymlinkAncestors(toRoot, relativePath)
  const to = join(toRoot, relativePath)
  ensureParent(to)
  try {
    removeEntry(to)
  } catch {
    // Replace any existing path with the isolated link.
  }
  const rebased = rebaseLinkTarget(fromRoot, toRoot, relativePath, readlinkSync(join(fromRoot, relativePath)))
  symlinkSync(rebased, to)
}


function removeDestinationPath(root: string, relativePath: string): void {
  removeEntry(join(root, relativePath))
  removeEmptyParents(root, relativePath)
}

function shortPathList(paths: string[]): string {
  const unique = [...new Set(paths)].sort()
  const shown = unique.slice(0, 5).join(', ')
  return unique.length > 5 ? `${shown} and ${unique.length - 5} more` : shown
}

function skippedPathsWarning(paths: string[]): string | null {
  return paths.length === 0 ? null : `${SKIPPED_PATHS_PREFIX} ${shortPathList(paths)}.`
}

// Snapshots never enter these folders, so a committed file inside one cannot be reviewed or accepted.
function trackedSkippedWarning(gitRoot: string): string | null {
  const paths = gitPathList(gitRoot, ['ls-files', '-z']).filter((path) => pathSkipped(dirname(path)))
  return paths.length === 0
    ? null
    : `${TRACKED_SKIPPED_PREFIX} ${shortPathList(paths)}. The isolated copy has the committed version, and edits to these files are not reviewed or accepted.`
}

function syncTree(from: string, to: string, lenient = false): string[] {
  mkdirSync(to, { recursive: true })
  const skipped: string[] = []
  const unreadable: string[] = []
  const source = walkTree(from, from, { files: [], links: {} }, !lenient, undefined, lenient ? unreadable : undefined)
  skipped.push(...unreadable)
  const sourceFiles = new Set(source.files)
  const sourceLinks = new Set(Object.keys(source.links))
  const destination = walkTree(to)
  for (const relativePath of destination.files) {
    if (!sourceFiles.has(relativePath)) {
      removeDestinationPath(to, relativePath)
    }
  }
  for (const relativePath of Object.keys(destination.links)) {
    if (!sourceLinks.has(relativePath)) {
      removeDestinationPath(to, relativePath)
    }
  }
  for (const relativePath of source.files) {
    removeSymlinkAncestors(to, relativePath)
    const destPath = join(to, relativePath)
    try {
      const stat = lstatSync(destPath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        removeDestinationPath(to, relativePath)
      }
    } catch {
      // Create the file when the destination path is missing.
    }
    try {
      copyFile(join(from, relativePath), destPath)
    } catch (error) {
      if (!lenient) {
        throw error
      }
      skipped.push(relativePath)
    }
  }
  for (const relativePath of sourceLinks) {
    try {
      copyLink(from, to, relativePath)
    } catch {
      skipped.push(relativePath)
    }
  }
  return skipped
}

/** `dirty` has every path that `git status` lists, by the name in git and by the one on the disk. */
function overlayWorkingTree(
  gitRoot: string,
  destRoot: string,
  prefix: string
): { skipped: string[]; dirty: Set<string> } {
  const skipped: string[] = []
  const dirty = new Set<string>()
  const listings = new Map<string, string[]>()
  rebaseEscapedLinks(gitRoot, destRoot, skipped)
  if (prefix) {
    matchDiskSpelling(gitRoot, destRoot, prefix, listings)
  }
  copyTrackedWorkingFiles(gitRoot, destRoot, prefix, skipped, listings)
  const status = git(
    gitRoot,
    ['status', '--porcelain', '-z', '-uall', '--no-renames', '--ignore-submodules=dirty'],
    GIT_STATUS_TIMEOUT_MS
  )
  if (!status.ok) {
    throw new Error(status.stderr || 'The working tree could not be read.')
  }
  const entries = status.stdout.split('\0').filter(Boolean)
  for (const entry of entries) {
    const relativePath = entry.slice(3)
    if (!relativePath || pathSkipped(relativePath)) {
      continue
    }
    const diskPath = onDiskRelativePath(gitRoot, relativePath, listings)
    dirty.add(relativePath).add(diskPath)
    matchDiskSpelling(gitRoot, destRoot, diskPath, listings)
    overlayExistingPath(gitRoot, destRoot, diskPath, skipped)
  }
  copyCheckedOutSubmodules(gitRoot, destRoot, skipped)
  rebaseEscapedLinks(gitRoot, destRoot, skipped)
  return { skipped, dirty }
}

function overlayExistingPath(gitRoot: string, destRoot: string, relativePath: string, skipped: string[]): void {
  const source = join(gitRoot, relativePath)
  try {
    const stat = lstatSync(source)
    if (stat.isFile() || stat.isSymbolicLink()) {
      overlayPath(gitRoot, destRoot, relativePath, skipped)
      return
    }
    if (stat.isDirectory()) {
      if (existsSync(join(source, '.git')) && !isCheckedOutSubmodule(gitRoot, relativePath)) {
        skipped.push(relativePath.replace(/\/+$/, ''))
        return
      }
      removeSymlinkAncestors(destRoot, relativePath)
      const destPath = join(destRoot, relativePath)
      try {
        const destStat = lstatSync(destPath)
        if (!destStat.isDirectory() || destStat.isSymbolicLink()) {
          removeDestinationPath(destRoot, relativePath)
        }
      } catch {
        // Create the folder when the isolated copy does not have it yet.
      }
      mkdirSync(destPath, { recursive: true })
      return
    }
  } catch {
    // A missing path was deleted in the working tree.
  }
  removeDestinationPath(destRoot, relativePath)
}

function isCheckedOutSubmodule(gitRoot: string, relativePath: string): boolean {
  const listed = git(gitRoot, ['ls-files', '-z', '-s', '--', relativePath.replace(/\/+$/, '')])
  if (!listed.ok) {
    return false
  }
  return listed.stdout.split('\0').some((entry) => entry.startsWith('160000 '))
}

function copyTrackedWorkingFiles(
  gitRoot: string,
  destRoot: string,
  prefix: string,
  skipped: string[],
  listings = new Map<string, string[]>()
): void {
  // Git can record the opened folder in another case, and a plain pathspec would then match nothing.
  const args = prefix ? ['ls-files', '-z', '--', `:(icase,literal)${prefix}`] : ['ls-files', '-z']
  const listed = git(gitRoot, args, GIT_STATUS_TIMEOUT_MS)
  if (!listed.ok) {
    throw new Error(listed.stderr || 'The tracked files could not be read.')
  }
  // On a disk that keeps both spellings, the other one is a separate folder outside the opened one.
  const tracked = listed.stdout
    .split('\0')
    .filter((path) => path && (!prefix || insideOpenedFolder(prefix, onDiskRelativePath(gitRoot, path, listings))))
  if (prefix) {
    // The checkout runs without the LFS filter, so LFS files outside the opened folder would stay pointer text.
    tracked.push(...gitPathList(gitRoot, ['ls-files', '-z', '--', ':(attr:filter=lfs)']))
  }
  for (const relativePath of new Set(tracked)) {
    if (pathSkipped(relativePath)) {
      continue
    }
    const source = join(gitRoot, relativePath)
    try {
      if (lstatSync(source).isDirectory()) {
        continue
      }
    } catch {
      // A missing tracked path is removed below.
    }
    const diskPath = onDiskRelativePath(gitRoot, relativePath, listings)
    if (diskPath !== relativePath) {
      matchDiskSpelling(gitRoot, destRoot, diskPath, listings)
    }
    overlayExistingPath(gitRoot, destRoot, diskPath, skipped)
  }
}

// The checkout uses git's spelling even when the project folder was renamed on a disk that ignores case.
// Accept compares exact names, so the isolated copy must start with the project's spelling.
function matchDiskSpelling(
  sourceRoot: string,
  destRoot: string,
  diskPath: string,
  listings: Map<string, string[]>
): void {
  let source = sourceRoot
  let current = destRoot
  for (const part of diskPath.split('/').filter(Boolean)) {
    const wanted = join(current, part)
    let entries: string[] = []
    try {
      entries = readdirSync(current)
    } catch {
      return
    }
    for (const other of entries) {
      if (other === part || other.toLowerCase() !== part.toLowerCase()) {
        continue
      }
      const sameInCopy = !entries.includes(part) && sameDirectoryEntry(join(current, other), wanted)
      // The runs disk can keep both spellings while the project disk has a single entry for them.
      const sameInProject =
        exactEntry(source, part, listings) !== null &&
        exactEntry(source, other, listings) === null &&
        pathPresent(join(source, other))
      if (sameInCopy || sameInProject) {
        mergeSpelling(join(current, other), wanted)
      }
    }
    try {
      if (!lstatSync(wanted).isDirectory()) {
        return
      }
    } catch {
      return
    }
    source = join(source, part)
    current = wanted
  }
}

function mergeSpelling(from: string, to: string): void {
  if (!pathPresent(to) || sameDirectoryEntry(from, to)) {
    const temp = join(dirname(to), `.carbonide-rename-${randomUUID()}`)
    renameSync(from, temp)
    renameSync(temp, to)
    return
  }
  if (lstatSync(from).isDirectory() && lstatSync(to).isDirectory()) {
    for (const name of readdirSync(from)) {
      mergeSpelling(join(from, name), join(to, name))
    }
  }
  rmSync(from, { recursive: true, force: true })
}

// A deleted path keeps git's spelling from the first missing part. On Linux another spelling could be a different file.
function onDiskRelativePath(root: string, relativePath: string, listings: Map<string, string[]>): string {
  const parts = relativePath.split('/').filter(Boolean)
  let current = root
  const resolved: string[] = []
  for (const [index, part] of parts.entries()) {
    const exact = exactEntry(current, part, listings)
    if (!exact && !pathPresent(join(current, part))) {
      resolved.push(...parts.slice(index))
      break
    }
    const name = exact ?? caseInsensitiveMatch(current, part, listings) ?? part
    resolved.push(name)
    current = join(current, name)
  }
  return resolved.join('/')
}

function checkedOutSubmodulePaths(gitRoot: string): string[] {
  const listed = git(gitRoot, ['ls-files', '-z', '-s'])
  if (!listed.ok) {
    throw new Error(listed.stderr || 'The tracked files could not be read.')
  }
  const paths: string[] = []
  for (const entry of listed.stdout.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    if (tab < 0 || !entry.startsWith('160000 ')) {
      continue
    }
    const relativePath = entry.slice(tab + 1).replace(/\/+$/, '')
    if (!relativePath || relativePath === '.' || pathSkipped(relativePath)) {
      continue
    }
    paths.push(relativePath)
  }
  return paths
}

function copyListedCheckout(sourceRoot: string, destRoot: string, skipped: string[], prefix: string): void {
  mkdirSync(destRoot, { recursive: true })
  let listed: string[] = []
  try {
    listed = gitPathList(sourceRoot, ['ls-files', '-z', '-c', '-o', '--exclude-standard'])
  } catch {
    skipped.push(prefix || '.')
    return
  }
  let nested = new Set<string>()
  try {
    nested = new Set(checkedOutSubmodulePaths(sourceRoot))
  } catch {
    skipped.push(prefix || '.')
    return
  }
  for (const relativePath of listed) {
    if (!relativePath || pathSkipped(relativePath) || nested.has(relativePath)) {
      continue
    }
    if ([...nested].some((entry) => relativePath.startsWith(`${entry}/`))) {
      continue
    }
    const source = join(sourceRoot, relativePath)
    const label = prefix ? `${prefix}/${relativePath}` : relativePath
    try {
      const stat = lstatSync(source)
      if (stat.isSymbolicLink()) {
        try {
          copyLink(sourceRoot, destRoot, relativePath)
        } catch {
          skipped.push(label)
        }
        continue
      }
      if (stat.isFile()) {
        copyFile(source, join(destRoot, relativePath))
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      // A tracked file deleted in the working tree is absent from the copy. It was not left out.
      if (code === 'ENOENT') {
        removeDestinationPath(destRoot, relativePath)
        continue
      }
      skipped.push(label)
    }
  }
  for (const relativePath of nested) {
    const source = join(sourceRoot, relativePath)
    try {
      if (!lstatSync(source).isDirectory()) {
        continue
      }
    } catch {
      continue
    }
    const childPrefix = prefix ? `${prefix}/${relativePath}` : relativePath
    copyListedCheckout(source, join(destRoot, relativePath), skipped, childPrefix)
  }
}

function copyCheckedOutSubmodules(gitRoot: string, destRoot: string, skipped: string[]): void {
  for (const relativePath of checkedOutSubmodulePaths(gitRoot)) {
    const source = join(gitRoot, relativePath)
    try {
      if (!lstatSync(source).isDirectory()) {
        continue
      }
    } catch {
      continue
    }
    copyListedCheckout(source, join(destRoot, relativePath), skipped, relativePath)
  }
}

function rebaseEscapedLinks(gitRoot: string, destRoot: string, skipped: string[]): void {
  const links = walkTree(destRoot, destRoot, { files: [], links: {} }, true).links
  for (const [relativePath, target] of Object.entries(links)) {
    if (!isAbsolute(target)) {
      continue
    }
    const resolved = resolvedLinkTarget(destRoot, relativePath, target)
    const linkPath = join(destRoot, relativePath)
    if (isInside(gitRoot, canonicalPath(resolved))) {
      const rebased = rebaseLinkTarget(gitRoot, destRoot, relativePath, target)
      removeFileOrLink(linkPath)
      symlinkSync(rebased, linkPath)
      continue
    }
    removeFileOrLink(linkPath)
    skipped.push(relativePath)
  }
}

function overlayPath(gitRoot: string, destRoot: string, relativePath: string, skipped: string[]): void {
  const source = join(gitRoot, relativePath)
  removeSymlinkAncestors(destRoot, relativePath)
  try {
    const stat = lstatSync(source)
    if (stat.isSymbolicLink()) {
      try {
        copyLink(gitRoot, destRoot, relativePath)
      } catch {
        skipped.push(relativePath)
      }
      return
    }
    if (stat.isFile()) {
      const destPath = join(destRoot, relativePath)
      try {
        const destStat = lstatSync(destPath)
        if (!destStat.isFile() || destStat.isSymbolicLink()) {
          removeDestinationPath(destRoot, relativePath)
        }
      } catch {
        // Create the destination file when it is missing.
      }
      copyFile(source, destPath)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code && code !== 'ENOENT') {
      skipped.push(relativePath)
    }
  }
}

function changedPaths(
  root: string,
  snapshot: Record<string, string>,
  strict = false,
  skip?: (relativePath: string) => boolean
): string[] {
  return changedPathsFromSnapshots(snapshot, snapshotTree(root, strict, skip))
}

function changedPathsFromSnapshots(snapshot: Record<string, string>, current: Record<string, string>): string[] {
  const names = new Set([...Object.keys(snapshot), ...Object.keys(current)])
  return [...names].filter((path) => snapshot[path] !== current[path]).sort()
}

function linkChanges(root: string, startLinks: Record<string, string>, skip?: (relativePath: string) => boolean): string[] {
  const current = walkTree(root, root, { files: [], links: {} }, true, skip).links
  const names = new Set([...Object.keys(startLinks), ...Object.keys(current)])
  return [...names].filter((path) => startLinks[path] !== current[path]).sort()
}

function worktreePrefix(record: RunRecord): string {
  if (!record.worktreeRoot) {
    return ''
  }
  return relative(record.worktreeRoot, record.cwd).split(sep).join('/')
}

function insideOpenedFolder(prefix: string, path: string): boolean {
  return !prefix || prefix === '.' || path === prefix || path.startsWith(`${prefix}/`)
}

/** The folder in the repository that holds git's data for a worktree, as the worktree itself names it. */
function worktreeEntry(worktreeRoot: string): string | null {
  try {
    const link = /^gitdir: (.+)$/m.exec(readFileSync(join(worktreeRoot, '.git'), 'utf8'))
    return link?.[1] === undefined ? null : resolve(worktreeRoot, link[1].trim())
  } catch {
    return null
  }
}

/** In a new clone, the worktree of a later run can have the same name. Its entry must not be used or changed. */
function entryBelongsTo(entry: string, worktreeRoot: string): boolean {
  try {
    const gitFile = resolve(entry, readFileSync(join(entry, 'gitdir'), 'utf8').trim())
    return sameDirectoryEntry(gitFile, join(worktreeRoot, '.git'))
  } catch {
    return false
  }
}

/** False once the project was moved or cloned again, because the worktree still points at the old repository. */
function gitKnowsWorktree(worktreeRoot: string): boolean {
  const entry = worktreeEntry(worktreeRoot)
  return entry !== null && entryBelongsTo(entry, worktreeRoot)
}

/** Connects the isolated copy to its repository again after the project folder was moved. A new clone never had it. */
function repairWorktree(record: RunRecord, projectRoot: string): void {
  if (record.isolation !== 'worktree' || !record.worktreeRoot) {
    return
  }
  try {
    const probed = gitRootFor(projectRoot)
    const name = basename(worktreeEntry(record.worktreeRoot) ?? '')
    if (!probed || 'missing' in probed || !name) {
      return
    }
    const common = git(probed.root, ['rev-parse', '--git-common-dir'])
    const entry = join(resolve(probed.root, common.stdout), 'worktrees', name)
    if (common.ok && entryBelongsTo(entry, record.worktreeRoot)) {
      record.gitRoot = probed.root
      // Before 2.47, `git worktree repair <path>` changes the entry that the old link names, which can be another run's.
      // Without a path it changes the links of the user's own worktrees too. Only this one link is wrong.
      const temp = join(dirname(record.worktreeRoot), `.carbonide-link-${randomUUID()}`)
      writeFileSync(temp, `gitdir: ${entry.split(sep).join('/')}\n`)
      renameSync(temp, join(record.worktreeRoot, '.git'))
    }
  } catch {
    // A saved review can be accepted without git.
  }
}

function ignoredEntriesFor(record: RunRecord, root: 'cwd' | 'worktree'): string[] {
  if (record.isolation !== 'worktree' || !record.worktreeRoot) {
    return []
  }
  if (!gitKnowsWorktree(record.worktreeRoot)) {
    if (root === 'cwd' && record.ignoredFiles) {
      return record.ignoredFiles
    }
    throw new Error('Git can no longer read the isolated copy, because its repository was moved or replaced.')
  }
  const repoIgnored = [
    ...ignoredRepoPaths(
      record.worktreeRoot,
      record.gitRoot ?? record.worktreeRoot,
      record.trackedIgnoredAtStart
    ),
    ...submoduleIgnoredRepoPaths(record.gitRoot ?? record.worktreeRoot, record.worktreeRoot)
  ]
  if (root === 'worktree') {
    return [...new Set(repoIgnored)].sort()
  }
  const prefix = worktreePrefix(record)
  if (!prefix || prefix === '.') {
    return [...new Set(repoIgnored)].sort()
  }
  return [...new Set(repoIgnored)]
    .filter((path) => path === prefix || path.startsWith(`${prefix}/`))
    .map((path) => (path === prefix ? '' : path.slice(prefix.length + 1)))
    .filter(Boolean)
    .sort()
}

function repoRelativePath(record: RunRecord, relativePath: string, root: 'cwd' | 'worktree'): string {
  if (root === 'worktree') {
    return relativePath
  }
  const prefix = worktreePrefix(record)
  if (!prefix || prefix === '.') {
    return relativePath
  }
  return `${prefix}/${relativePath}`
}

function deletedPathsStillIgnored(record: RunRecord, paths: string[], root: 'cwd' | 'worktree'): Set<string> {
  if (!record.worktreeRoot || paths.length === 0) {
    return new Set()
  }
  const repoPaths = paths.map((path) => repoRelativePath(record, path, root))
  const listed = git(
    record.worktreeRoot,
    ['check-ignore', '-z', '--stdin', '--no-index'],
    GIT_STATUS_TIMEOUT_MS,
    `${repoPaths.join('\0')}\0`
  )
  // check-ignore exits 1 when none of the paths are ignored.
  if (listed.status === 1) {
    return new Set()
  }
  if (!listed.ok) {
    throw new Error(listed.stderr || 'Ignored files could not be listed.')
  }
  const ignoredRepo = new Set(
    listed.stdout
      .split('\0')
      .filter(Boolean)
      .map((path) => path.replace(/\/+$/, ''))
  )
  return new Set(paths.filter((path, index) => ignoredRepo.has(repoPaths[index] ?? path)))
}

function ignoredChanges(record: RunRecord, paths: string[], root: 'cwd' | 'worktree'): string[] {
  if (record.isolation !== 'worktree' || !record.worktreeRoot || paths.length === 0) {
    return []
  }
  const ignored = root === 'cwd' && record.ignoredFiles ? record.ignoredFiles : ignoredEntriesFor(record, root)
  const kept = new Set(record.keptDeletedPaths ?? [])
  const candidates = paths.filter((path) => pathIsIgnored(path, ignored))
  const deleted = candidates.filter((path) => {
    const base = root === 'cwd' ? record.cwd : record.worktreeRoot
    const snapshot = root === 'cwd' ? record.snapshot : record.worktreeSnapshot
    return Boolean(snapshot?.[path] && base && !pathExistsExact(base, path))
  })
  const stillIgnored = record.keptDeletedPaths && root === 'cwd'
    ? new Set(deleted.filter((path) => !kept.has(path)))
    : deletedPathsStillIgnored(record, deleted, root)
  return candidates.filter((path) => !deleted.includes(path) || stillIgnored.has(path))
}

function keptDeletedPathsFor(record: RunRecord, paths: string[]): string[] {
  if (record.worktreeRoot && record.keptDeletedPaths && !gitKnowsWorktree(record.worktreeRoot)) {
    return record.keptDeletedPaths
  }
  const ignored = ignoredEntriesFor(record, 'cwd')
  const deleted = paths.filter(
    (path) => pathIsIgnored(path, ignored) && record.snapshot[path] && !pathExistsExact(record.cwd, path)
  )
  const stillIgnored = deletedPathsStillIgnored(record, deleted, 'cwd')
  return deleted.filter((path) => !stillIgnored.has(path))
}

function visibleChanges(record: RunRecord, paths: string[], root: 'cwd' | 'worktree'): string[] {
  const ignored = new Set(ignoredChanges(record, paths, root))
  return paths.filter((path) => !ignored.has(path))
}

function snapshotRecordTree(record: RunRecord, rootPath: string, root: 'cwd' | 'worktree', strict = false): Record<string, string> {
  if (record.isolation !== 'worktree') {
    return snapshotTree(rootPath, strict)
  }
  const ignored = ignoredEntriesFor(record, root)
  return snapshotTree(rootPath, strict, (relativePath) => pathIsIgnored(relativePath, ignored))
}

function ignoredFilesInCopy(record: RunRecord): string[] {
  if (record.ignoredFiles) {
    return record.ignoredFiles.map(withoutSlash)
  }
  if (record.isolation !== 'worktree' || !existsSync(record.cwd)) {
    return []
  }
  return ignoredEntriesFor(record, 'cwd').map(withoutSlash)
}

function extraWorktreeChanges(record: RunRecord): string[] {
  if (!record.worktreeRoot || !record.worktreeSnapshot || lookUpCopy(record) === 'gone') {
    return []
  }
  const prefix = worktreePrefix(record)
  if (!prefix || prefix === '.') {
    return []
  }
  if (record.outsideChanges && !gitKnowsWorktree(record.worktreeRoot)) {
    return record.outsideChanges
  }
  const ignored = ignoredEntriesFor(record, 'worktree')
  return visibleChanges(record, changedOutside(record, (path) => pathIsIgnored(path, ignored)), 'worktree')
}

/** Everything outside the opened folder that differs from the start of the run. It does not need git. */
function changedOutside(record: RunRecord, skip?: (relativePath: string) => boolean): string[] {
  const prefix = worktreePrefix(record)
  if (!record.worktreeRoot || !record.worktreeSnapshot || !prefix || prefix === '.') {
    return []
  }
  const changed = [
    ...changedPaths(record.worktreeRoot, record.worktreeSnapshot, true, skip),
    ...(record.worktreeStartLinks ? linkChanges(record.worktreeRoot, record.worktreeStartLinks, skip) : [])
  ]
  return [...new Set(changed)].filter((path) => !insideOpenedFolder(prefix, path)).sort()
}

function isolatedLinkChanges(record: RunRecord): string[] {
  if (record.isolation === 'worktree') {
    record.ignoredFiles = ignoredEntriesFor(record, 'cwd')
  }
  const ignored = record.ignoredFiles ?? []
  const changed = linkChanges(record.cwd, record.startLinks, (path) => pathIsIgnored(path, ignored))
  return visibleChanges(record, changed, 'cwd')
}

function copyFolder(record: RunRecord): string {
  return record.worktreeRoot ?? record.cwd
}

/** Only a missing entry shows that the copy is gone. After any other error it can still hold edits. */
function lookUpCopy(record: RunRecord): 'present' | 'gone' | 'unknown' {
  try {
    lstatSync(copyFolder(record))
    return 'present'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unknown'
  }
}

/** True when git cannot read the copy any more, so only the lists from the review are left. */
function isStaleCopy(record: RunRecord): boolean {
  return record.worktreeRoot !== null && !gitKnowsWorktree(record.worktreeRoot)
}

/**
 * Submodule ignore rules come from the project, so an Accept that changes them also changes what is ignored in the copy.
 * Files that were reviewed still count then, and files that were ignored at the review still do not. The folders in the
 * saved list are left out, because git also names a folder that only happened to hold ignored files. A file added there
 * later can be a newer edit, and so can a file that replaced the folder.
 */
function skipUnreviewedIgnored(record: RunRecord, reviewed: Record<string, string>): (path: string) => boolean {
  const listed = ignoredEntriesFor(record, 'cwd')
  const savedFiles = (record.ignoredFiles ?? []).filter(
    // What is a folder only now is left out too: an older version saved no slash, and a folder that replaced a file can
    // hold newer edits.
    (path) => !path.endsWith('/') && !lstatSync(join(record.cwd, path), { throwIfNoEntry: false })?.isDirectory()
  )
  // Without its repository, the list above is the saved one too.
  const ignored = isStaleCopy(record) ? savedFiles : [...listed, ...savedFiles]
  const kept = new Set<string>()
  for (const path of Object.keys(reviewed)) {
    // The folders of a reviewed file must be read too.
    for (let current = path; current !== '.' && !kept.has(current); current = dirname(current)) {
      kept.add(current)
    }
  }
  return (path) => !kept.has(path) && pathIsIgnored(path, ignored)
}

/** An unfinished Accept applies only what was reviewed. Edits made after that would be deleted with the copy. */
function reasonToKeepCopy(record: RunRecord): RunRecord['keptCopy'] {
  const found = lookUpCopy(record)
  if (found !== 'present') {
    return found === 'gone' ? null : 'unchecked'
  }
  try {
    const reviewed = record.reviewSnapshot ?? {}
    const skip = skipUnreviewedIgnored(record, reviewed)
    const isReviewed =
      linkChanges(record.cwd, record.startLinks, skip).every(skip) &&
      sameSnapshot(snapshotTree(record.cwd, true, skip), reviewed) &&
      extraWorktreeChanges(record).length === 0
    // Without its repository, the ignored folders are not known, and the list of changes outside the opened folder is the
    // one from the review. A file that differs now can be a newer edit or an ignored file.
    if (isStaleCopy(record)) {
      return isReviewed && changedOutside(record).length === 0 ? null : 'unchecked'
    }
    return isReviewed ? null : 'newer'
  } catch {
    return 'unchecked'
  }
}

/** Says why the copy is kept and where it is, or returns null when it can be removed. */
function keptCopyText(record: RunRecord): string | null {
  const isKept = record.settled === 'accepted' && record.keptCopy && lookUpCopy(record) !== 'gone'
  return isKept && record.keptCopy ? `${KEPT_COPY[record.keptCopy]} It is in ${copyFolder(record)}.` : null
}

function outsideWarning(paths: string[]): string | null {
  if (paths.length === 0) {
    return null
  }
  return `${OUTSIDE_WARNING_PREFIX} ${paths.join(', ')}. Accept is blocked until those edits are restored or discarded.`
}

function mergeWarning(base: string | null, extra: string | null): string | null {
  if (!extra || base?.includes(extra)) {
    return base
  }
  if (!base) {
    return extra
  }
  if (base.includes(OUTSIDE_WARNING_PREFIX)) {
    return `${base.split(OUTSIDE_WARNING_PREFIX)[0]?.trim() ?? ''} ${extra}`.trim()
  }
  return `${base} ${extra}`
}

function isAccepting(record: RunRecord): record is RunRecord & { accept: AcceptState } {
  return Boolean(record.accept?.files.length)
}

function unfinishedText(state: AcceptState): string {
  const left = state.left.length > 0 ? `Still to apply: ${state.left.join(', ')}. ` : ''
  return `${left}Accept again to finish, or discard the run.`
}

function backupsText(backups: AcceptBackup[], backupRoot: string): string {
  const paths = [...new Set(backups.map((backup) => backup.path))].sort()
  return `The agent's version replaced other changes in ${paths.join(', ')}. The backups are in ${backupRoot}.`
}

function filesInSkippedFolders(root: string, current = root, skipped = false, found: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(current, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const absolute = join(current, entry.name)
    const relativePath = relative(root, absolute).split(sep).join('/')
    if (entry.isDirectory() && !GENERATED_DIRS.has(entry.name)) {
      filesInSkippedFolders(root, absolute, skipped || shouldSkipRunEntry(entry.name), found)
    } else if (skipped || entry.isDirectory()) {
      found.push(relativePath)
    }
  }
  return found
}

function newSkippedFiles(record: RunRecord): string[] {
  const started = new Set(record.startSkippedFiles)
  return filesInSkippedFolders(record.cwd).filter((path) => !started.has(path))
}

/**
 * The new files in tool folders of a monorepo outside the opened folder. A run that an older version started has no list
 * of the earlier ones, so all of them count, because an edit of the agent can be among them.
 */
function newSkippedOutside(record: RunRecord): string[] {
  const prefix = worktreePrefix(record)
  if (!record.worktreeRoot || !prefix) {
    return []
  }
  const started = new Set(record.worktreeStartSkippedFiles)
  return filesInSkippedFolders(record.worktreeRoot).filter(
    (path) => !insideOpenedFolder(prefix, path) && !started.has(path)
  )
}

/**
 * The uncommitted edits of files in tool folders that git tracks, in the whole copy. They were there at the start in their
 * committed version, and no snapshot has them.
 */
function editedToolFiles(record: RunRecord): string[] {
  if (!record.worktreeRoot) {
    return []
  }
  // A filter can be added after the start, and `git status` would run its command in the host.
  if (localGitFilters(record.worktreeRoot).length > 0) {
    throw new Error("The project's own git config now defines a git filter, hook, or conditional include.")
  }
  const status = git(
    record.worktreeRoot,
    ['status', '--porcelain', '-z', '-uno', '--no-renames', '--ignore-submodules=dirty'],
    GIT_STATUS_TIMEOUT_MS
  )
  if (!status.ok) {
    throw new Error(status.stderr || 'The files in tool folders could not be compared.')
  }
  return status.stdout
    .split('\0')
    .map((entry) => entry.slice(3))
    .filter((path) => path && pathSkipped(path))
}

function skippedFilesWarning(record: RunRecord): string | null {
  const folders = new Map<string, string[]>()
  for (const path of record.skippedFiles ?? newSkippedFiles(record)) {
    const parts = path.split('/')
    const folder = parts.slice(0, parts.findIndex(shouldSkipRunEntry) + 1).join('/')
    folders.set(folder, [...(folders.get(folder) ?? []), path])
  }
  // A folder that is new as a whole is named once, so a build cache does not hide the other files.
  const names = [...folders].flatMap(([folder, files]) =>
    files.length > 5 && !pathHasEntry(record.startSkippedFiles, folder) ? [`${folder} (${files.length} files)`] : files
  )
  return names.length === 0
    ? null
    : `The run created these in tool folders. Accept leaves them out, and they are deleted with the isolated copy: ${names.sort().join(', ')}.`
}

/** The commits that only the isolated copy has are lost with it, also when its files are the same as at the start. */
function hasOwnCommits(record: RunRecord): boolean {
  if (!record.worktreeRoot || !record.gitRoot) {
    return false
  }
  const base = git(record.gitRoot, ['rev-parse', '--verify', 'HEAD'])
  const own = git(record.worktreeRoot, [
    'rev-list',
    '--max-count=1',
    'HEAD',
    '--not',
    '--branches',
    '--tags',
    '--remotes',
    ...(base.ok ? [base.stdout] : [])
  ])
  if (!own.ok) {
    throw new Error(own.stderr || 'The commits of the isolated copy could not be read.')
  }
  return own.stdout !== ''
}

function unreadText(error: unknown): string {
  const reason = error instanceof Error && error.message ? `: ${error.message}` : '.'
  return `The changes of this run could not be read, so its isolated copy stays${reason}`
}

/** Whether a reviewed run holds anything new. The reason is null when its files or its warning already say it. */
function findNew(record: RunRecord): { found: boolean; reason: string | null } {
  const { reviewSnapshot } = record
  if (!reviewSnapshot || !existsSync(record.cwd)) {
    return { found: true, reason: null }
  }
  try {
    const changed = changedPathsFromSnapshots(record.snapshot, reviewSnapshot)
    if (changed.length > 0) {
      const isListed = visibleChanges(record, changed, 'cwd').length > 0
      return { found: true, reason: isListed ? null : `This run changed files that git ignores: ${shortPathList(changed)}.` }
    }
    const links = linkChanges(record.cwd, record.startLinks)
    if (links.length > 0) {
      return { found: true, reason: `This run changed symbolic links: ${shortPathList(links)}.` }
    }
    if (extraWorktreeChanges(record).length > 0 || newSkippedFiles(record).length > 0) {
      return { found: true, reason: null }
    }
    const outside = newSkippedOutside(record)
    if (outside.length > 0) {
      const reason = `The isolated copy has files in tool folders outside the opened folder: ${shortPathList(outside)}. Accept leaves them out, and they are deleted with the copy.`
      return { found: true, reason }
    }
    const edited = editedToolFiles(record)
    if (edited.length > 0) {
      const reason = `This run changed committed files in tool folders: ${shortPathList(edited)}. Accept leaves them out, and they are deleted with the isolated copy.`
      return { found: true, reason }
    }
    const ignored = ignoredEntriesFor(record, 'worktree')
    if (ignored.length > 0) {
      const isListed = ignoredFilesInCopy(record).some((path) => !pathSkipped(path))
      return { found: true, reason: isListed ? null : `The isolated copy has files that git ignores: ${shortPathList(ignored)}.` }
    }
    return hasOwnCommits(record)
      ? { found: true, reason: 'This run made commits that are on no branch. They are deleted with the isolated copy.' }
      : { found: false, reason: null }
  } catch (error) {
    return { found: true, reason: unreadText(error) }
  }
}

function pathHasEntry(paths: string[], folder: string): boolean {
  return paths.some((path) => path === folder || path.startsWith(`${folder}/`))
}

function isHashMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  return Object.values(value).every((entry) => typeof entry === 'string')
}

function readMeta(runsDir: string, folderName: string): RunRecord | null {
  const runDir = join(runsDir, folderName)
  try {
    const raw = JSON.parse(readFileSync(join(runDir, META_NAME), 'utf8')) as Partial<RunRecord>
    if (!raw || typeof raw !== 'object') {
      return null
    }
    if (typeof raw.id !== 'string' || raw.id !== folderName) {
      return null
    }
    if (typeof raw.projectRoot !== 'string' || raw.projectRoot.length === 0) {
      return null
    }
    if (typeof raw.cwd !== 'string' || !isInside(runDir, raw.cwd)) {
      return null
    }
    if (!isAgentRunIsolation(raw.isolation) || !isAgentRunStatus(raw.status)) {
      return null
    }
    if (raw.warning !== null && typeof raw.warning !== 'string') {
      return null
    }
    if (!isHashMap(raw.snapshot)) {
      return null
    }
    if (raw.worktreeSnapshot !== null && raw.worktreeSnapshot !== undefined && !isHashMap(raw.worktreeSnapshot)) {
      return null
    }
    if (raw.isolation === 'worktree') {
      if (typeof raw.worktreeRoot !== 'string' || !isInside(runDir, raw.worktreeRoot)) {
        return null
      }
      if (typeof raw.gitRoot !== 'string' || raw.gitRoot.length === 0) {
        return null
      }
    }
    return {
      id: raw.id,
      projectRoot: raw.projectRoot,
      cwd: raw.cwd,
      isolation: raw.isolation,
      warning: raw.warning ?? null,
      status: raw.status,
      gitRoot: typeof raw.gitRoot === 'string' ? raw.gitRoot : null,
      worktreeRoot: typeof raw.worktreeRoot === 'string' ? raw.worktreeRoot : null,
      snapshot: raw.snapshot,
      worktreeSnapshot: raw.worktreeSnapshot ?? null,
      startLinks: isHashMap(raw.startLinks) ? raw.startLinks : existsSync(raw.cwd) ? walkTree(raw.cwd).links : {},
      worktreeStartLinks: isHashMap(raw.worktreeStartLinks) ? raw.worktreeStartLinks : null,
      canonicalRoot: typeof raw.canonicalRoot === 'string' && raw.canonicalRoot.length > 0
        ? raw.canonicalRoot
        : canonicalPath(raw.projectRoot),
      rootIdentity: isFolderIdentity(raw.rootIdentity) ? raw.rootIdentity : null,
      reviewSnapshot: isHashMap(raw.reviewSnapshot) ? raw.reviewSnapshot : null,
      outsideChanges: Array.isArray(raw.outsideChanges) && raw.outsideChanges.every((path) => typeof path === 'string')
        ? raw.outsideChanges
        : null,
      ignoredFiles: Array.isArray(raw.ignoredFiles) && raw.ignoredFiles.every((path) => typeof path === 'string')
        ? raw.ignoredFiles
        : null,
      ownerPid: typeof raw.ownerPid === 'number' ? raw.ownerPid : null,
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : null,
      starting: raw.starting === true,
      settled: raw.settled === 'accepted' || raw.settled === 'discarded' ? raw.settled : null,
      keptCopy: raw.keptCopy === 'newer' || raw.keptCopy === 'unchecked' ? raw.keptCopy : null,
      keptRefs: typeof raw.keptRefs === 'string' ? raw.keptRefs : null,
      dismissed: raw.dismissed === true,
      trackedIgnoredAtStart: Array.isArray(raw.trackedIgnoredAtStart) && raw.trackedIgnoredAtStart.every((path) => typeof path === 'string')
        ? raw.trackedIgnoredAtStart
        : [],
      startSkippedFiles: Array.isArray(raw.startSkippedFiles) && raw.startSkippedFiles.every((path) => typeof path === 'string')
        ? raw.startSkippedFiles
        : [],
      worktreeStartSkippedFiles:
        Array.isArray(raw.worktreeStartSkippedFiles) && raw.worktreeStartSkippedFiles.every((path) => typeof path === 'string')
          ? raw.worktreeStartSkippedFiles
          : null,
      skippedFiles: Array.isArray(raw.skippedFiles) && raw.skippedFiles.every((path) => typeof path === 'string')
        ? raw.skippedFiles
        : null,
      keptDeletedPaths: Array.isArray(raw.keptDeletedPaths) && raw.keptDeletedPaths.every((path) => typeof path === 'string')
        ? raw.keptDeletedPaths
        : null,
      applying: raw.applying === true,
      accept: null,
      acceptUnreadable: null,
      keptReason: null
    }
  } catch {
    return null
  }
}

/** A run that is finished loses its record first, so a folder without one is only left over. */
function mayHaveRecord(runDir: string): boolean {
  try {
    return lstatSync(join(runDir, META_NAME), { throwIfNoEntry: false }) !== undefined
  } catch {
    return true
  }
}

function runDirFor(runsDir: string, record: RunRecord): string {
  return join(runsDir, record.id)
}

function removeRegisteredWorktree(gitRoot: string, worktreeRoot: string): void {
  git(gitRoot, ['worktree', 'remove', '--force', '--force', worktreeRoot])
  if (existsSync(worktreeRoot)) {
    rmSync(worktreeRoot, { recursive: true, force: true })
    git(gitRoot, ['worktree', 'remove', '--force', '--force', worktreeRoot])
  }
}

/** Removes the rest of a run whose record is already deleted. Only a folder with the name of a run can be one. */
function removeLeftover(runsDir: string, name: string): void {
  const runDir = join(runsDir, name)
  try {
    if (!RUN_ID.test(name) || !lstatSync(runDir).isDirectory()) {
      return
    }
    const tree = join(runDir, 'tree')
    const entry = worktreeEntry(tree)
    if (entry !== null && entryBelongsTo(entry, tree)) {
      // The entry is in the `worktrees` folder of the repository's own git folder.
      const repository = dirname(dirname(entry))
      if (removeCheckpointRefs(repository, name) !== null) {
        // Only the copy still knows the repository, so it stays for the next launch.
        return
      }
      removeRegisteredWorktree(repository, tree)
    }
    rmSync(runDir, { recursive: true, force: true })
  } catch {
    // The next launch tries again.
  }
}

/**
 * Removes the isolated copy and everything else of the run. `keepRecord` leaves what is needed to list it. The checkpoint
 * refs must be gone before.
 */
function removeWorktree(runsDir: string, record: RunRecord, keepRecord = false): void {
  const runDir = runDirFor(runsDir, record)
  if (!isInside(runsDir, runDir)) {
    throw new Error('That agent run record is not valid.')
  }
  if (record.isolation === 'worktree' && record.gitRoot && record.worktreeRoot && isInside(runDir, record.worktreeRoot)) {
    removeRegisteredWorktree(record.gitRoot, record.worktreeRoot)
  }
  if (!existsSync(runDir)) {
    return
  }
  for (const name of readdirSync(runDir)) {
    // A discarded run has no backups any more, so its Accept has nothing left to say.
    const isAcceptState = record.settled !== 'discarded' && [ACCEPT_STATE_NAME, ACCEPT_PROGRESS_NAME].includes(name)
    if (name === META_NAME || (keepRecord && isAcceptState)) {
      continue
    }
    rmSync(join(runDir, name), { recursive: true, force: true })
  }
  if (keepRecord) {
    return
  }
  rmSync(join(runDir, META_NAME), { force: true })
  rmSync(runDir, { recursive: true, force: true })
}

/** Larger files are listed without their line counts. */
const MAX_COUNT_BYTES = 1024 * 1024
/** Comparing files takes time, and the list is sent often, so a change is counted once and only so many in a list are. */
const MAX_COUNTED_CHANGES = 1000
const countedLines = new WeakMap<RunRecord, Map<string, ChangedLines | null>>()

/**
 * The version of a file that has this hash, or an empty one without a hash. Null when it is too large to count.
 * Undefined when the file is another version by now, or when its path leads out of `root`.
 */
function readVersion(root: string, path: string, hash: string | undefined): Buffer | null | undefined {
  if (hash === undefined) {
    return Buffer.alloc(0)
  }
  const file = join(root, path)
  const read = readContainedFile(root, file, { maxBytes: MAX_COUNT_BYTES, refuseLink: true, encoding: 'latin1' })
  if (read.status !== 'ok') {
    return read.status === 'too-large' ? null : undefined
  }
  const content = Buffer.from(read.text, 'latin1')
  const mode = lstatSync(file, { throwIfNoEntry: false })?.mode
  return mode !== undefined && hashContent(content, mode) === hash ? content : undefined
}

function countLines(start: Buffer, agent: Buffer): ChangedLines | null {
  if (!canMergeLines(start) || !canMergeLines(agent)) {
    return null
  }
  const count = countChangedLines(start, agent)
  return count && { added: count.added, removed: count.total - count.added }
}

/**
 * The changes with their line counts, for as far as they can be counted. The copy can change after the review was saved,
 * so only the reviewed version of a file is counted.
 */
function withLines(
  record: RunRecord,
  runDir: string,
  reviewed: Record<string, string>,
  changes: AgentRunChange[]
): AgentRunChange[] {
  const counted = countedLines.get(record) ?? new Map<string, ChangedLines | null>()
  countedLines.set(record, counted)
  const keyOf = (path: string): string => JSON.stringify([path, record.snapshot[path], reviewed[path]])
  // The versions of earlier turns must not use up the limit.
  const listed = new Set(changes.map(({ path }) => keyOf(path)))
  for (const key of counted.keys()) {
    if (!listed.has(key)) {
      counted.delete(key)
    }
  }
  return changes.map((change) => {
    const { path } = change
    const key = keyOf(path)
    if (!counted.has(key) && counted.size < MAX_COUNTED_CHANGES) {
      // A run saved by an older version has no starting files.
      const start = readVersion(startCopyRoot(runDir), path, record.snapshot[path])
      const agent = start && readVersion(record.cwd, path, reviewed[path])
      if (start === null || agent === null) {
        counted.set(key, null)
      } else if (start && agent) {
        counted.set(key, countLines(start, agent))
      }
    }
    const lines = counted.get(key)
    return lines ? { ...change, lines } : change
  })
}

/** Each review makes a new object, so an id for the object tells the reviews apart. */
const reviewIds = new WeakMap<Record<string, string>, string>()

function reviewIdOf(reviewed: Record<string, string>): string {
  const id = reviewIds.get(reviewed) ?? randomUUID()
  reviewIds.set(reviewed, id)
  return id
}

function toSnapshot(record: RunRecord, runDir: string, backupRoot: string, copyLeft: boolean): AgentRunSnapshot {
  let changes: AgentRunChange[] = []
  let ignored: string[] = []
  let warning = record.settled ? null : record.warning
  if (record.status === 'review' && !record.settled && existsSync(record.cwd)) {
    try {
      // A run without a saved review is read again here. Both the list and the kinds must come from that same read.
      const reviewed = record.reviewSnapshot ?? snapshotRecordTree(record, record.cwd, 'cwd', true)
      const raw = changedPathsFromSnapshots(record.snapshot, reviewed)
      const ignoredSet = new Set(ignoredChanges(record, raw, 'cwd'))
      changes = withLines(
        record,
        runDir,
        reviewed,
        raw
          .filter((path) => !ignoredSet.has(path))
          .map((path) => ({
            path,
            kind: !record.snapshot[path] ? 'added' : !reviewed[path] ? 'deleted' : 'edited'
          }))
      )
      ignored = ignoredFilesInCopy(record).filter((path) => !pathSkipped(path))
    } catch {
      changes = []
      warning = mergeWarning(warning, 'The changed files could not be listed.')
    }
  }
  if (!record.settled) {
    warning = mergeWarning(warning, record.keptReason)
  }
  const backups = record.accept?.backups ?? []
  const keptCopy = keptCopyText(record)
  const copyText = keptCopy ? ` ${keptCopy}` : copyLeft ? ' The isolated copy still needs to be removed.' : ''
  const refsText = record.keptRefs
    ? ` Git could not remove the hidden references of this run, ${record.keptRefs}, from the repository ${record.gitRoot}. Carbonide tries again when it starts, and when you dismiss this message.`
    : ''
  if (record.settled === 'accepted') {
    warning = `The edits were applied.${copyText}${refsText}`
  } else if (record.settled === 'discarded') {
    warning = `This run was discarded.${copyText}${refsText}`
  } else if (record.acceptUnreadable) {
    warning = mergeWarning(warning, ACCEPT_UNREADABLE[record.acceptUnreadable])
  } else if (isAccepting(record)) {
    warning = mergeWarning(
      warning,
      `Accept is not finished: ${record.accept.problem ?? 'it was interrupted.'} ${unfinishedText(record.accept)}`
    )
  } else if (record.status === 'review' && !existsSync(record.cwd)) {
    warning = mergeWarning(warning, 'The isolated copy for this run no longer exists.')
  }
  if (backups.length > 0) {
    warning = mergeWarning(warning, backupsText(backups, backupRoot))
  }
  const projectMissing = !existsSync(record.canonicalRoot)
  if (projectMissing && !record.settled) {
    warning = mergeWarning(warning, `The project folder ${record.canonicalRoot} is missing.`)
  }
  if (record.status === 'review' && !record.settled) {
    try {
      warning = mergeWarning(warning, ignoredFilesWarning(ignored))
      warning = mergeWarning(warning, skippedFilesWarning(record))
      const outside = record.outsideChanges ?? extraWorktreeChanges(record)
      warning = mergeWarning(warning, outsideWarning(outside))
    } catch {
      warning = mergeWarning(warning, 'The isolated worktree could not be fully read.')
    }
  }
  return {
    id: record.id,
    projectRoot: record.projectRoot,
    canonicalRoot: record.canonicalRoot,
    cwd: record.cwd,
    isolation: record.isolation,
    warning,
    status: record.status,
    changed: changes.map((change) => change.path),
    changes,
    ...(record.reviewSnapshot && !record.settled ? { reviewId: reviewIdOf(record.reviewSnapshot) } : {}),
    settled: record.settled,
    copyLeft: copyLeft || keptCopy !== null,
    ...(keptCopy ? { copyKept: true } : {}),
    ...(record.keptRefs ? { refsKept: true } : {}),
    backups: [...new Set(backups.map((backup) => backup.path))].sort(),
    projectMissing,
    ...(record.acceptUnreadable && !record.settled ? { acceptUnreadable: true } : {}),
    acceptStarted: record.accept !== null || record.acceptUnreadable !== null || record.settled === 'accepted'
  }
}

export function defaultAgentRunsDir(): string {
  return join(tmpdir(), 'carbonide-agent-runs')
}

/** With the `checkpoints` of the chat, the first one does not store the files again that the start of a run stored. */
export function createAgentRunHost(options: { runsDir?: string; checkpoints?: Checkpoints } = {}): AgentRunHost {
  const { checkpoints = createCheckpoints() } = options
  let runsDir = options.runsDir ?? defaultAgentRunsDir()
  try {
    mkdirSync(runsDir, { recursive: true, mode: RUNS_DIR_MODE })
    chmodSync(runsDir, RUNS_DIR_MODE)
  } catch {
    // start() reports a folder that cannot be created. Windows may ignore POSIX modes.
  }
  runsDir = canonicalPath(runsDir)
  const runs = new Map<string, RunRecord>()
  /** A host that starts can apply files again, so a warning from an earlier host does not count as shown. */
  const hostId = randomUUID()
  /** The new project folder the user was last asked about, by run. */
  const askedFolders = new Map<string, FolderIdentity & { path: string }>()
  /** Finished runs whose isolated copy could not be removed completely. */
  const copiesLeft = new Set<string>()
  /** The runs that `clear` removed, with the turns that started and ended with the files that the copy had then. */
  const cleared = new Map<string, { record: RunRecord; turns: SameTurns }>()

  let unreadable: string[] | null = []

  function loadExisting(): void {
    let entries: string[] = []
    try {
      entries = readdirSync(runsDir)
    } catch {
      unreadable = null
      return
    }
    for (const name of entries) {
      const record = readMeta(runsDir, name)
      if (!record) {
        if (mayHaveRecord(join(runsDir, name))) {
          unreadable?.push(name)
        } else {
          removeLeftover(runsDir, name)
        }
        continue
      }
      if (record.starting) {
        // loadExisting runs once, before this host starts a run. Any unfinished start is from an earlier session.
        try {
          removeWorktree(runsDir, record)
        } catch {
          // Leave a start that cannot be removed. The next launch tries again.
        }
        continue
      }
      if (record.applying && !record.settled) {
        try {
          keepOldOriginals(record)
        } catch {
          // Accept and Discard would delete the original files, so the run is not offered. The next launch tries again.
          unreadable?.push(name)
          continue
        }
      }
      const saved = readAcceptState(runDirFor(runsDir, record))
      if (typeof saved === 'string') {
        record.acceptUnreadable = saved
        try {
          record.accept = {
            finished: false,
            files: [],
            backups: findBackups(backupRootFor(record)),
            left: [],
            problem: null,
            progress: null
          }
        } catch {
          // Discard could not name the backups before it deletes them, so the run is not offered.
          unreadable?.push(name)
          continue
        }
      } else {
        record.accept = saved
      }
      if (!record.settled && isAccepting(record) && finishAccept(acceptRun(record), record.accept, false).ok) {
        // When this cannot be saved, the run stays listed as an Accept that is not finished.
        markAccepted(record, record.accept)
      }
      if (record.settled) {
        runs.set(record.id, record)
        try {
          removeSettled(record)
        } catch {
          // The run stays listed, so the user can remove the copy.
        }
        continue
      }
      if (record.status === 'running' && ownerStillRunning(record)) {
        record.keptReason = OTHER_INSTANCE
      }
      let rewritten = false
      // This host has not started a run yet. A saved pid can also be reused, or Windows Fast Startup can keep the old uptime.
      if (record.status === 'running') {
        record.status = 'review'
        rewritten = true
      }
      if (record.status === 'review' && !record.reviewSnapshot && existsSync(record.cwd)) {
        try {
          takeReview(record)
          rewritten = true
        } catch (error) {
          record.reviewSnapshot = null
          record.keptReason = unreadText(error)
        }
      }
      if (rewritten) {
        try {
          persist(record)
        } catch {
          // Keep the in-memory review state even if the record cannot be rewritten.
        }
      }
      runs.set(record.id, record)
    }
  }

  loadExisting()

  /** Moves the originals of an older version's unfinished Accept out of the run folder, which is deleted with the run. */
  function keepOldOriginals(record: RunRecord): void {
    const from = join(runDirFor(runsDir, record), 'accept-backup')
    const to = join(runsDir, BACKUPS_NAME, `${record.id}-originals`)
    if (pathPresent(from)) {
      ensureParent(to)
      renameSync(from, to)
    }
    if (pathPresent(to)) {
      record.warning = mergeWarning(
        record.warning?.replaceAll(from, to) ?? null,
        `An older version of Carbonide stopped while it applied this run, so the open project can have some of the edits already. The original files are in ${to}. Accept and Discard keep them there.`
      )
    }
    record.applying = false
    try {
      persist(record)
    } catch {
      // The next launch finds the moved files and adds the warning again.
    }
  }

  function persist(record: RunRecord): void {
    // The Accept has its own small record, which changes much more often.
    const { accept: _accept, acceptUnreadable: _unreadable, keptReason: _reason, ...saved } = record
    writeJson(join(runDirFor(runsDir, record), META_NAME), saved)
  }

  function takeReview(record: RunRecord): void {
    const reviewed = existsSync(record.cwd) ? snapshotRecordTree(record, record.cwd, 'cwd', true) : null
    record.outsideChanges = extraWorktreeChanges(record)
    record.ignoredFiles = existsSync(record.cwd) ? ignoredEntriesFor(record, 'cwd') : []
    record.skippedFiles = newSkippedFiles(record)
    record.keptDeletedPaths = reviewed
      ? keptDeletedPathsFor(record, changedPathsFromSnapshots(record.snapshot, reviewed))
      : []
    record.reviewSnapshot = reviewed
  }

  /** Says why an action on a run that is not listed did nothing. */
  function missingRunText(runId: string): string {
    // The id comes from the window, so it is used in a path only when it has the format of a run id.
    if (!RUN_ID.test(runId)) {
      return RUN_NOT_AVAILABLE
    }
    const runDir = join(runsDir, runId)
    // When the folder of all runs could not be read, no run was read. One with a record is still there.
    const kept = unreadable === null ? mayHaveRecord(runDir) : unreadable.includes(runId)
    return kept
      ? `Carbonide could not read this agent run, so nothing was done. The run is kept in ${runDir}. Restart Carbonide to try again.`
      : RUN_NOT_AVAILABLE
  }

  function backupRootFor(record: RunRecord): string {
    return join(runsDir, BACKUPS_NAME, record.id)
  }

  function acceptRun(record: RunRecord): AcceptRun {
    return {
      root: record.canonicalRoot,
      rootIdentity: record.rootIdentity,
      runDir: runDirFor(runsDir, record),
      backupRoot: backupRootFor(record),
      started: record.snapshot,
      reviewed: record.reviewSnapshot ?? {}
    }
  }

  function workspaceOf(record: RunRecord): RunWorkspace {
    const prefix = worktreePrefix(record)
    const folder = copyFolder(record)
    return {
      id: record.id,
      runDir: runDirFor(runsDir, record),
      folder,
      cwd: record.cwd,
      prefix: prefix === '.' ? '' : prefix,
      isolation: record.isolation,
      locked: record.settled
        ? `This run was already ${record.settled}, so its files can no longer be changed.`
        : record.acceptUnreadable || isAccepting(record)
          ? 'The Accept of this run is not finished, so its files cannot be changed. Finish the Accept or discard the run first.'
          : null,
      readTree: () => {
        const ignored = ignoredEntriesFor(record, 'worktree')
        return walkTree(folder, folder, { files: [], links: {} }, true, (path) => pathIsIgnored(path, ignored))
      }
    }
  }

  function snapshotOf(record: RunRecord): AgentRunSnapshot {
    const snapshot = toSnapshot(record, runDirFor(runsDir, record), backupRootFor(record), copiesLeft.has(record.id))
    return waitsForRestore(record) === null ? snapshot : { ...snapshot, restoreUnfinished: true }
  }

  /** A settled run, or one whose copy is gone, takes no messages anyway, so nothing waits for its files. */
  function waitsForRestore(record: RunRecord): string | null {
    return record.settled || !existsSync(record.cwd) ? null : unfinishedRestore(runDirFor(runsDir, record))
  }

  /**
   * The saved state decides what the next launch does, so it is written before anything is removed. Returns why it could
   * not be saved. The run is then not settled. Accept keeps all of it so the user can try again, and Discard deletes the
   * record instead.
   */
  function markSettled(record: RunRecord, settled: 'accepted' | 'discarded'): string | null {
    const before = record.settled
    record.settled = settled
    try {
      persist(record)
      return null
    } catch (error) {
      record.settled = before
      const reason = error instanceof Error ? error.message : 'The run record could not be written'
      return reason.endsWith('.') ? reason : `${reason}.`
    }
  }

  function markAccepted(record: RunRecord, state: AcceptState): string | null {
    record.keptCopy = reasonToKeepCopy(record)
    const failed = markSettled(record, 'accepted')
    if (failed === null) {
      return null
    }
    // The run list shows this instead of the problem of an earlier try.
    state.left = []
    state.problem = `The edits were applied, but the run could not be saved as accepted: ${failed}`
    return state.problem
  }

  /**
   * Removes the isolated copy, unless it holds edits that were not accepted. An accepted run with such a copy, or with
   * backups, stays listed until the user dismisses it. So does every run whose checkpoint refs could not be removed.
   */
  function removeSettled(record: RunRecord, dismissed = false): void {
    if (!dismissed && keptCopyText(record) !== null) {
      return
    }
    // This stays set when anything below throws.
    copiesLeft.add(record.id)
    if (record.settled === 'discarded') {
      // A power cut must not bring the earlier record back after the files it needs to recover are gone.
      flushFolder(runDirFor(runsDir, record))
      if (record.accept) {
        // A leftover temporary file shows that its project file was not written, so it stays until the run is settled.
        removeTemps(acceptRun(record), record.accept)
      }
      const backups = backupRootFor(record)
      if (existsSync(backups) && canonicalPath(backups) === backups) {
        rmSync(backups, { recursive: true, force: true })
      }
    }
    if (record.isolation === 'worktree' && record.gitRoot) {
      // Only a dismissal after the run said that refs stay takes it out of the list.
      const isRead = dismissed && record.keptRefs !== null
      record.keptRefs = removeCheckpointRefs(record.gitRoot, record.id)
      if (record.keptRefs !== null) {
        record.dismissed ||= isRead
        // Without this record, nothing would know the repository once the copy is gone, so a failure here keeps the copy.
        persist(record)
      }
    }
    const hasBackups =
      record.settled === 'accepted' && !dismissed && !record.dismissed && Boolean(record.accept?.backups.length)
    const keep = hasBackups || record.keptRefs !== null
    removeWorktree(runsDir, record, keep)
    copiesLeft.delete(record.id)
    if (record.settled === 'discarded') {
      record.accept = null
    }
    if (!keep || record.dismissed) {
      runs.delete(record.id)
    }
  }

  function relationTo(record: RunRecord, openRoot: string): AgentRunRelation {
    const opened = canonicalPath(openRoot)
    if (opened === record.canonicalRoot) {
      return 'own'
    }
    if (isSameFolder(opened, record.rootIdentity) && !isSameFolder(record.canonicalRoot, record.rootIdentity)) {
      return 'moved'
    }
    return existsSync(record.canonicalRoot) ? 'other' : 'missing'
  }

  /**
   * Repairs the link of the isolated copy when the project was moved, or is back at its first path after the link was
   * repaired for the other one. The look at the link runs no git. Accept still asks before it writes to a new path.
   * When no project is open, the project can still be at the path that the run knows.
   */
  function repairLink(record: RunRecord, openRoot: string | null | undefined): void {
    const root = openRoot || (existsSync(record.canonicalRoot) ? record.canonicalRoot : null)
    if (!root) {
      return
    }
    const relation = relationTo(record, root)
    const isBroken = relation === 'own' && record.worktreeRoot !== null && !gitKnowsWorktree(record.worktreeRoot)
    if (relation === 'moved' || isBroken) {
      const before = record.gitRoot
      repairWorktree(record, canonicalPath(root))
      if (record.gitRoot !== before) {
        try {
          // The link is right after a restart, so nothing would correct an old path in the saved record.
          persist(record)
        } catch {
          // This host still uses the right path.
        }
      }
    }
  }

  /** Returns what keeps this Accept from writing to the open folder. A new folder needs a second Accept to confirm it. */
  function checkProject(record: RunRecord, openRoot: string | null): string | null {
    const relation = openRoot ? relationTo(record, openRoot) : 'other'
    if (relation === 'missing') {
      return `The project folder ${record.canonicalRoot} is missing. Put it back and open it to accept this run, or discard the run.`
    }
    if (!openRoot || relation === 'other') {
      return 'Open the project that this run belongs to before accepting.'
    }
    const path = canonicalPath(openRoot)
    if (relation === 'own' && isSameFolder(path, record.rootIdentity)) {
      return null
    }
    const identity = folderIdentity(path)
    if (!identity) {
      return `The project folder ${path} could not be read.`
    }
    const asked = askedFolders.get(record.id)
    if (asked?.path !== path || !isSameFolder(path, asked)) {
      askedFolders.set(record.id, { ...identity, path })
      return relation === 'moved'
        ? `The project folder was moved to ${path} after this run started. Choose Accept again to apply the edits there.`
        : `${path} is not the same folder as when this run started. It may have been deleted and cloned again. Choose Accept again to apply the edits to it.`
    }
    askedFolders.delete(record.id)
    if (relation !== 'moved' && record.accept) {
      // Nothing was applied to this folder yet, even if an unfinished Accept already changed the old one.
      record.accept.finished = false
      for (const file of record.accept.files) {
        file.applied = null
        file.writing = null
        file.asked = null
      }
      saveAcceptState(runDirFor(runsDir, record), record.accept)
    }
    record.projectRoot = openRoot
    record.canonicalRoot = path
    record.rootIdentity = identity
    persist(record)
    return null
  }

  /**
   * What the user must know before Discard: the project files that keep the agent's edits while their originals are
   * deleted, and the backups that are deleted. Null when there is nothing to warn about. The token changes with any of
   * this, also when it is no longer known which files have the edits.
   */
  function discardWarning(record: RunRecord): { text: string; token: string } | null {
    const changed = record.accept ? changedInProject(acceptRun(record), record.accept).sort() : []
    const applied = record.acceptUnreadable ? null : changed
    const backups = record.accept?.backups ?? []
    const originals = startCopyRoot(runDirFor(runsDir, record))
    let text = ''
    if (applied === null) {
      text += ` The saved state of the Accept cannot be read, so it is unknown which files in the open project already have the agent's edits. Discard does not undo them, and deletes the original files in ${originals}.`
    } else if (applied.length > 0) {
      text += ` The open project already has the agent's edits in ${applied.join(', ')}. Discard does not undo them, and deletes the original files in ${originals}.`
    }
    if (backups.length > 0) {
      text += ` ${backupsText(backups, backupRootFor(record))} Discard deletes these backups too.`
    }
    if (!text) {
      return null
    }
    const effects = JSON.stringify([originals, applied, backups.map((backup) => backup.file)])
    return { text, token: `${hostId}:${createHash('sha256').update(effects).digest('hex')}` }
  }

  function withDiscardWarning(record: RunRecord, error: string): AgentRunFailure {
    const warning = discardWarning(record)
    return warning
      ? { ok: false, error: `${error}${warning.text}`, discardToken: warning.token }
      : { ok: false, error }
  }

  function completeAccept(record: RunRecord, state: AcceptState): AgentRunAcceptResult {
    const finished = finishAccept(acceptRun(record), state, true)
    if (!finished.ok) {
      return withDiscardWarning(
        record,
        `The edits could not all be applied: ${finished.error} ${unfinishedText(state)}`
      )
    }
    const failed = markAccepted(record, state)
    if (failed !== null) {
      return withDiscardWarning(record, `${failed} ${unfinishedText(state)}`)
    }
    try {
      removeSettled(record)
    } catch (error) {
      const reason = error instanceof Error ? `: ${error.message}` : '.'
      return {
        ok: false,
        error: `The edits were applied, but the isolated copy could not be removed${reason}${
          state.backups.length > 0 ? ` ${backupsText(state.backups, backupRootFor(record))}` : ''
        }`
      }
    }
    return {
      ok: true,
      run: runs.has(record.id) ? snapshotOf(record) : null,
      changed: state.files.map((file) => file.path).sort()
    }
  }

  /** Removes a run that holds nothing new. False when it stays. */
  function clearRun(record: RunRecord): boolean {
    if (record.settled || record.status !== 'review' || record.accept || record.acceptUnreadable) {
      return false
    }
    // This host lists the run of another instance as reviewed, but an agent can still work in its copy there.
    if (ownerStillRunning(record)) {
      record.keptReason = OTHER_INSTANCE
      return false
    }
    const unfinished = waitsForRestore(record)
    const { found, reason } = unfinished === null ? findNew(record) : { found: true, reason: unfinished }
    record.keptReason = reason
    if (found) {
      return false
    }
    let turns: SameTurns = { ids: [], files: '' }
    try {
      turns = checkpoints.sameAsNow(workspaceOf(record))
    } catch {
      // The earlier turns then say that their checkpoint is gone.
    }
    // When the copy cannot be removed, the run stays listed as discarded, and says what is left.
    if (!host.discard(record.id).ok || runs.has(record.id)) {
      return false
    }
    cleared.set(record.id, { record, turns })
    return true
  }

  /** Clears a run from an earlier start of the app. Something can have written in its copy after the review was saved. */
  function clearEarlier(record: RunRecord): void {
    const { reviewSnapshot } = record
    if (
      record.settled ||
      isAccepting(record) ||
      record.keptReason !== null ||
      !reviewSnapshot ||
      !sameSnapshot(record.snapshot, reviewSnapshot) ||
      !existsSync(record.cwd)
    ) {
      return
    }
    // An earlier start of this app can have saved the run of another instance as reviewed.
    if (ownerStillRunning(record)) {
      record.keptReason = OTHER_INSTANCE
      return
    }
    const before = { ...record }
    try {
      takeReview(record)
    } catch (error) {
      Object.assign(record, before, { keptReason: unreadText(error) })
      return
    }
    clearRun(record)
  }

  const host: AgentRunHost = {
    start: (projectRoot, canonicalRoot = projectRoot, earlier) => {
      const id = earlier?.id ?? randomUUID()
      const runDir = join(runsDir, id)
      const canonicalProject = canonicalPath(canonicalRoot)
      const probed = gitRootFor(canonicalProject)
      const gitInfo = probed && !('missing' in probed) ? probed : null
      const record: RunRecord = {
        id,
        projectRoot,
        canonicalRoot: canonicalProject,
        rootIdentity: folderIdentity(canonicalProject),
        cwd: earlier?.cwd ?? join(runDir, 'workspace'),
        isolation: 'copy',
        warning: probed && 'missing' in probed ? GIT_MISSING_WARNING : NON_GIT_WARNING,
        status: 'running',
        gitRoot: null,
        worktreeRoot: null,
        snapshot: {},
        worktreeSnapshot: null,
        startLinks: {},
        worktreeStartLinks: null,
        reviewSnapshot: null,
        outsideChanges: null,
        ignoredFiles: null,
        startSkippedFiles: [],
        worktreeStartSkippedFiles: null,
        skippedFiles: null,
        ownerPid: process.pid,
        startedAt: Date.now(),
        starting: true,
        settled: null,
        keptCopy: null,
        keptRefs: null,
        dismissed: false,
        trackedIgnoredAtStart: [],
        keptDeletedPaths: null,
        applying: false,
        accept: null,
        acceptUnreadable: null,
        keptReason: null
      }

      try {
        mkdirSync(runDir, { recursive: true, mode: RUNS_DIR_MODE })
        try {
          chmodSync(runDir, RUNS_DIR_MODE)
        } catch {
          // Keep going if the platform ignores POSIX modes.
        }
        let skipped: string[] = []
        let dirty = new Set<string>()
        const ignoredFolder = Boolean(gitInfo?.hasHead && folderIgnoredByGit(gitInfo.root, canonicalProject))
        const tree = join(runDir, 'tree')
        const treeCwd = gitInfo?.prefix ? join(tree, ...gitInfo.prefix.split('/').filter(Boolean)) : tree
        // The project can have become a git repository, or part of another one, since the earlier run. A worktree would
        // then have the working folder at another path, but a plain copy can be anywhere.
        const isMoved = earlier !== undefined && earlier.cwd !== treeCwd
        if (gitInfo?.hasHead && !ignoredFolder && !isMoved) {
          record.isolation = 'worktree'
          record.warning = null
          record.gitRoot = gitInfo.root
          record.worktreeRoot = tree
          record.cwd = treeCwd
          persist(record)
          if (localGitFilters(gitInfo.root).length > 0) {
            throw new Error(
              'This repository defines a git filter, hook, or conditional include in its own config, so a run cannot start until that config is removed.'
            )
          }
          const added = git(
            gitInfo.root,
            ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', tree, 'HEAD'],
            120_000
          )
          if (!added.ok) {
            throw new Error(added.stderr || 'The agent worktree could not be created.')
          }
          if (!isInside(tree, record.cwd)) {
            throw new Error('The agent worktree path is not inside the isolated copy.')
          }
          mkdirSync(record.cwd, { recursive: true })
          const overlay = overlayWorkingTree(gitInfo.root, tree, gitInfo.prefix)
          skipped = overlay.skipped
          dirty = overlay.dirty
          record.trackedIgnoredAtStart = trackedIgnoredPaths(gitInfo.root)
        } else {
          if (ignoredFolder) {
            record.warning = IGNORED_FOLDER_WARNING
          } else if (gitInfo && !gitInfo.hasHead) {
            record.warning = NO_COMMITS_WARNING
          } else if (gitInfo) {
            record.warning = SAME_FOLDER_WARNING
          }
          persist(record)
          mkdirSync(record.cwd, { recursive: true })
          skipped = syncTree(canonicalProject, record.cwd, true)
        }

        record.warning = mergeWarning(record.warning, skippedPathsWarning(skipped))
        record.warning = mergeWarning(record.warning, record.gitRoot ? trackedSkippedWarning(record.gitRoot) : null)
        record.startLinks = walkTree(record.cwd, record.cwd, { files: [], links: {} }, true).links
        record.startSkippedFiles = filesInSkippedFolders(record.cwd)
        record.snapshot = snapshotRecordTree(record, record.cwd, 'cwd', true)
        if (record.worktreeRoot && gitInfo?.prefix && gitInfo.prefix !== '.') {
          record.worktreeStartLinks = walkTree(record.worktreeRoot, record.worktreeRoot, { files: [], links: {} }, true).links
          record.worktreeSnapshot = snapshotRecordTree(record, record.worktreeRoot, 'worktree', true)
          record.worktreeStartSkippedFiles = filesInSkippedFolders(record.worktreeRoot)
        }
        // Accept compares against these copies. They also hold the edits that were not committed when the run started.
        for (const path of Object.keys(record.snapshot)) {
          copyFile(join(record.cwd, path), join(startCopyRoot(runDir), path))
        }
        if (record.isolation === 'worktree') {
          try {
            const run = workspaceOf(record)
            saveStartDifferences(run, checkpoints.tree(run), dirty)
          } catch {
            // The run works without it. Its comparisons with a commit can then list files that nobody changed.
          }
        }
        record.starting = false
        persist(record)
        runs.set(id, record)
        return { ok: true, run: snapshotOf(record) }
      } catch (error) {
        try {
          if (record.gitRoot && record.worktreeRoot) {
            removeRegisteredWorktree(record.gitRoot, record.worktreeRoot)
          }
          rmSync(runDir, { recursive: true, force: true })
        } catch {
          // Keep the start failure even if the partial run folder cannot be removed.
        }
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The agent run could not be isolated.'
        }
      }
    },
    stop: (runId, openRoot) => {
      const record = runs.get(runId)
      if (!record) {
        return { ok: false, error: missingRunText(runId) }
      }
      const ownedByOtherLiveProcess = record.status === 'running' && ownerStillRunning(record)
      if (ownedByOtherLiveProcess) {
        return { ok: false, error: 'Another running app instance owns this run.' }
      }
      if (record.settled || isAccepting(record)) {
        return { ok: true, run: snapshotOf(record) }
      }
      repairLink(record, openRoot)
      record.keptReason = null
      try {
        takeReview(record)
      } catch (error) {
        record.keptReason = unreadText(error)
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The isolated copy could not be read.'
        }
      }
      record.status = 'review'
      persist(record)
      return { ok: true, run: snapshotOf(record) }
    },
    resume: (runId) => {
      const record = runs.get(runId)
      if (!record || record.settled || isAccepting(record) || record.acceptUnreadable) {
        return { ok: false, error: 'That agent run is finished.', finished: true }
      }
      if (!existsSync(record.cwd)) {
        return {
          ok: false,
          error: `The folder that the agent works in is missing: ${record.cwd}. Put it back and try again, or discard the run to go on without its edits.`,
          finished: false
        }
      }
      // A checkpoint of an incomplete copy would lack the same files, and going back to it would look like a repair.
      const unfinished = unfinishedRestore(runDirFor(runsDir, record))
      if (unfinished !== null) {
        return { ok: false, error: unfinished, finished: false, keepMessage: true }
      }
      if (record.status === 'running') {
        return { ok: true, run: snapshotOf(record) }
      }
      const { ownerPid, startedAt, reviewSnapshot } = record
      // Without the old review, the next launch reads the folder again if this host does not get to it.
      Object.assign(record, { status: 'running', ownerPid: process.pid, startedAt: Date.now(), reviewSnapshot: null })
      record.keptReason = null
      try {
        persist(record)
      } catch (error) {
        Object.assign(record, { status: 'review', ownerPid, startedAt, reviewSnapshot })
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The run record could not be written.',
          finished: false
        }
      }
      return { ok: true, run: snapshotOf(record) }
    },
    clear: (runId, isBusy = false) => {
      const record = runs.get(runId)
      if (record && isBusy) {
        record.keptReason = STILL_WORKING
      }
      return record !== undefined && !isBusy && clearRun(record)
    },
    renew: (runId, projectRoot, canonicalRoot = projectRoot) => {
      const earlier = cleared.get(runId)
      if (!earlier || relationTo(earlier.record, canonicalRoot) !== 'own') {
        return null
      }
      const started = host.start(projectRoot, canonicalRoot, earlier.record)
      const record = runs.get(runId)
      if (started.ok && record) {
        cleared.delete(runId)
        try {
          checkpoints.repeat(workspaceOf(record), earlier.turns)
        } catch {
          // The earlier turns then say that their checkpoint is gone. That is also so when the project changed since the
          // cleanup, because this copy then does not have their files.
        }
      }
      return started
    },
    isCleared: (runId, checkpointId) => {
      const earlier = cleared.get(runId)
      return earlier !== undefined && (checkpointId === undefined || earlier.turns.ids.includes(checkpointId))
    },
    list: () => [...runs.values()].map(snapshotOf),
    unreadable: () => unreadable,
    relation: (runId, openRoot) => {
      const record = runs.get(runId)
      return record ? relationTo(record, openRoot) : null
    },
    folder: (runId) => {
      const record = runs.get(runId)
      return record ? (record.worktreeRoot ?? record.cwd) : null
    },
    foldersOf: (projectRoot) =>
      [...runs.values()]
        .filter((record) => ['own', 'moved'].includes(relationTo(record, projectRoot)))
        .map((record) => record.worktreeRoot ?? record.cwd),
    workspace: (runId, openRoot = null) => {
      const record = runs.get(runId)
      if (!record || !existsSync(copyFolder(record))) {
        return null
      }
      repairLink(record, openRoot)
      return workspaceOf(record)
    },
    unfinishedRestore: (runId) => {
      const record = runs.get(runId)
      return record ? waitsForRestore(record) : null
    },
    refreshReview: (runId) => {
      const record = runs.get(runId)
      if (record && record.status === 'review' && !record.settled && !isAccepting(record)) {
        record.keptReason = null
        takeReview(record)
        persist(record)
      }
    },
    blocksAgents: (folder) => {
      const record = [...runs.values()].find((run) => isInside(runDirFor(runsDir, run), folder))
      if (!record) {
        return null
      }
      if (record.settled) {
        // Its isolated copy can still be there, but edits in it could never be accepted.
        return `This run was already ${record.settled}, so no agent can work in it. Start a new run instead.`
      }
      if (record.acceptUnreadable) {
        return `No agent can work in this run. ${ACCEPT_UNREADABLE[record.acceptUnreadable]}`
      }
      return isAccepting(record)
        ? 'The Accept of this run is not finished, so no agent can work in it. Finish the Accept or discard the run first.'
        : null
    },
    accept: (runId, openRoot) => {
      const record = runs.get(runId)
      if (!record) {
        return { ok: false, error: missingRunText(runId) }
      }
      repairLink(record, openRoot)
      if (record.settled === 'accepted') {
        try {
          removeSettled(record)
          return { ok: true, run: runs.has(runId) ? snapshotOf(record) : null, changed: [] }
        } catch (error) {
          return {
            ok: false,
            error:
              error instanceof Error
                ? `The edits were applied, but the isolated copy could not be removed: ${error.message}`
                : 'The edits were applied, but the isolated copy could not be removed.'
          }
        }
      }
      if (record.settled === 'discarded') {
        return { ok: false, error: 'This run was discarded. Remove the isolated copy before starting another accept.' }
      }
      if (record.acceptUnreadable) {
        return { ok: false, error: ACCEPT_UNREADABLE[record.acceptUnreadable] }
      }
      const blocked = checkProject(record, openRoot)
      if (blocked) {
        return { ok: false, error: blocked }
      }
      if (isAccepting(record)) {
        // It has its own copies of the reviewed files, so later edits in the isolated copy do not change what is applied.
        return completeAccept(record, record.accept)
      }
      if (record.status !== 'review') {
        return { ok: false, error: 'Stop this run and review its edits before accepting.' }
      }
      if (!existsSync(record.cwd)) {
        return { ok: false, error: 'The isolated copy for this run no longer exists.' }
      }
      let changed: string[]
      try {
        // A file that a restore took away looks like one that the agent deleted, and an older one looks like an edit.
        const unfinished = unfinishedRestore(runDirFor(runsDir, record))
        if (unfinished !== null) {
          return { ok: false, error: unfinished }
        }
        const isolatedLinks = isolatedLinkChanges(record)
        if (isolatedLinks.length > 0) {
          return {
            ok: false,
            error: `This run changed a symbolic link (${isolatedLinks[0]}). Discard it or restore the file before accepting.`
          }
        }
        const current = snapshotRecordTree(record, record.cwd, 'cwd', true)
        const differing = changedPathsFromSnapshots(record.snapshot, current)
        record.keptDeletedPaths = keptDeletedPathsFor(record, differing)
        changed = visibleChanges(record, differing, 'cwd')
        if (!record.reviewSnapshot || !sameSnapshot(current, record.reviewSnapshot)) {
          takeReview(record)
          persist(record)
          return {
            ok: false,
            error: 'The isolated edits changed after this run was reviewed. Check the updated list, then accept again.'
          }
        }
        const extra = extraWorktreeChanges(record)
        if (extra.length > 0) {
          return {
            ok: false,
            error: `This run edited files outside the opened folder: ${extra.join(', ')}.`
          }
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The isolated copy could not be read.'
        }
      }
      try {
        record.accept = planAccept(acceptRun(record), record.cwd, changed)
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'The edits could not be prepared.'
        return { ok: false, error: `${reason} The open project is unchanged.` }
      }
      return completeAccept(record, record.accept)
    },
    discard: (runId, copyQuestionShown = false, discardToken, openRoot = null) => {
      const record = runs.get(runId)
      if (!record) {
        return { ok: false, error: missingRunText(runId) }
      }
      if (!isInside(runDirFor(runsDir, record), record.cwd)) {
        return { ok: false, error: 'That agent run record is not valid.' }
      }
      // A run that is already discarded has nothing left to ask about.
      if (record.settled === null) {
        const warning = discardWarning(record)
        if (warning && discardToken !== warning.token) {
          return {
            ok: false,
            error: `This run was not discarded yet.${warning.text} Discard again to delete them.`,
            discardToken: warning.token
          }
        }
        const failed = markSettled(record, 'discarded')
        if (failed !== null) {
          // Deleting needs no free space. The next launch does not list a run without run.json, and removes the rest of it.
          try {
            rmSync(join(runDirFor(runsDir, record), META_NAME), { force: true })
          } catch {
            // This message replaces the warning in the window, so it repeats it. The next Discard is then a retry.
            return withDiscardWarning(
              record,
              `This run was not discarded, because that could not be saved: ${failed} Discard again to retry.`
            )
          }
          record.settled = 'discarded'
        }
      }
      const keptCopy = keptCopyText(record)
      if (keptCopy !== null) {
        if (!copyQuestionShown) {
          return {
            ok: false,
            error: `${keptCopy} Choose Remove copy again to delete it with these edits.`,
            asksAboutCopy: true
          }
        }
        record.keptCopy = null
        try {
          persist(record)
        } catch {
          // When the copy cannot be removed now either, the next launch keeps it and asks again.
        }
      }
      // The checkpoints and the entry of the worktree are in the repository at the open path.
      repairLink(record, openRoot)
      try {
        removeSettled(record, true)
        return { ok: true, run: null }
      } catch (error) {
        const done = record.settled === 'accepted' ? 'The edits were applied' : 'This run was discarded'
        return {
          ok: false,
          error:
            error instanceof Error
              ? `${done}, but the isolated copy could not be removed: ${error.message}`
              : `${done}, but the isolated copy could not be removed.`
        }
      }
    }
  }

  for (const record of [...runs.values()]) {
    clearEarlier(record)
  }
  return host
}
