import { createHash } from 'node:crypto'
import { join, posix } from 'node:path'
import type { DiffFile } from '../shared/diff'
import type { DiffScope, WorkspaceResult } from '../shared/workspace'
import type { RunWorkspace } from './agent-runs'
import { endOf, quotedPath, refuseHooks, repositoryArgs, type Checkpoints } from './checkpoints'
import { hashRegularFile, RUN_SKIP_DIRS } from './run-files'
import { git, gitBytes, gitUntrimmed } from './run-git'

const TIMEOUT_MS = 60_000
const MAX_COMMITS = 50
/** A longer patch of one file is not read by anyone, and it would make the window slow. */
const MAX_FILE_PATCH = 1_000_000
const MAX_PATCH = 20_000_000
const NEWLINE_NOTE = 'Only the newline at the end of the file changed.'
const NO_GIT = 'This run is a copy of a folder without git, so only the changes of a turn can be shown.'

type RawChange = {
  path: string
  status: DiffFile['status']
  /** The object of the file before the change. */
  oid: string
  /** The object of an edited file after the change. Null when a link took the place of a file, or the other way around. */
  editedOid: string | null
  modeChanged: boolean
  /** Set for a downloaded git-lfs file, because its patch would compare the pointer with the real file. */
  sameContent?: boolean
}

function read(run: RunWorkspace, args: string[], fallback: string, runGit = git): string {
  const result = runGit(run.folder, [...repositoryArgs(run), ...args], TIMEOUT_MS)
  if (!result.ok) {
    throw new Error(result.stderr || fallback)
  }
  return result.stdout
}

/** A path of the repository as the opened folder names it. */
function shownPath(prefix: string, path: string): string {
  return prefix ? posix.relative(prefix, path) : path
}

/** The files that differ. A run reviews neither tool folders nor the link that git keeps for a submodule. */
function listChanges(run: RunWorkspace, from: string, to: string): RawChange[] {
  const parts = read(run, ['diff-tree', '-r', '-z', '--raw', '--no-renames', from, to], 'The changes could not be read.')
    .split('\0')
    .filter(Boolean)
  const changes: RawChange[] = []
  const submodules: string[] = []
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const [before = '', after = '', oid = '', newOid = '', status] = parts[index]!.split(' ')
    const path = parts[index + 1]!
    if (before === ':160000' || after === '160000') {
      submodules.push(path)
    } else if (!path.split('/').some((part) => RUN_SKIP_DIRS.has(part))) {
      changes.push({
        path,
        oid,
        editedOid: status === 'M' ? newOid : null,
        status: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'edited',
        modeChanged: before !== `:${after}`
      })
    }
  }
  return changes.filter(({ path }) => !submodules.some((submodule) => path.startsWith(`${submodule}/`)))
}

/** The object of the pointer that git-lfs would commit for a file. Null for a link, and when it cannot be read. */
function lfsPointerId(file: string, algorithm: 'sha1' | 'sha256'): string | null {
  const content = hashRegularFile(file)
  if (content === null) {
    return null
  }
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${content.hash}\nsize ${content.size}\n`
  return createHash(algorithm).update(`blob ${pointer.length}\0${pointer}`).digest('hex')
}

/**
 * Leaves out the git-lfs files that were only downloaded. The commit has a pointer for them and the isolated copy has the
 * real file, because the filter that turns one into the other is off. A file with other permissions stays in the list.
 */
function withoutDownloads(run: RunWorkspace, changes: RawChange[]): RawChange[] {
  const edited = changes.filter(({ status }) => status === 'edited')
  if (edited.length === 0) {
    return changes
  }
  const names = edited.map(({ path }) => `${path}\0`).join('')
  const listed = git(run.folder, ['check-attr', '-z', '--stdin', 'filter'], TIMEOUT_MS, names)
  if (!listed.ok) {
    throw new Error(listed.stderr || 'The changes could not be read.')
  }
  // Three fields for each file: its path, the name of the attribute and the value.
  const fields = listed.stdout.split('\0')
  const tracked = new Set(fields.filter((_, index) => index % 3 === 0 && fields[index + 2] === 'lfs'))
  const isDownload = ({ path, oid, status }: RawChange): boolean =>
    status === 'edited' &&
    tracked.has(path) &&
    lfsPointerId(join(run.folder, path), oid.length === 64 ? 'sha256' : 'sha1') === oid
  return changes.flatMap((change) => {
    if (!isDownload(change)) {
      return [change]
    }
    // Windows does not keep whether a file can be run, so there it differs from every commit that has it.
    return change.modeChanged && process.platform !== 'win32' ? [{ ...change, sameContent: true }] : []
  })
}

/** The part of the patch that belongs to each file, by the header that git prints for it. */
function patchSections(patch: string): Map<string, string> {
  const sections = new Map<string, string>()
  // Every line of a file's content starts with a space, a sign or a backslash, so this finds only headers. The `m` flag
  // would also find a line that starts after a lone carriage return.
  for (const section of patch.split(/(?<=^|\n)(?=diff --git )/)) {
    const end = section.indexOf('\n')
    const header = end < 0 ? section : section.slice(0, end)
    // A file that became a link has two sections with one header.
    sections.set(header, `${sections.get(header) ?? ''}${end < 0 ? '' : section.slice(end + 1)}`)
  }
  return sections
}

function headerOf(path: string): string {
  const name = (prefix: string): string => quotedPath(`${prefix}/${path}`) ?? `${prefix}/${path}`
  return `diff --git ${name('a')} ${name('b')}`
}

function countLines(patch: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  let inHunk = false
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@ ')) {
      inHunk = true
    } else if (/^(old|new|deleted) (file )?mode |^index /.test(line)) {
      inHunk = false
    } else if (inHunk && line.startsWith('+')) {
      added += 1
    } else if (inHunk && line.startsWith('-')) {
      removed += 1
    }
  }
  return { added, removed }
}

const BINARY_LINE = /^Binary files .*\n?/m

function isBinarySection(section: string): boolean {
  return !/^@@ /m.test(section) && BINARY_LINE.test(section)
}

/**
 * Whether each file is the same on both sides once CRLF is LF. Git says nothing about a newline at the end of a file when
 * it ignores line endings, and does not ignore them in a file that it takes as binary. Large files are left out.
 */
function compareWithoutCr(run: RunWorkspace, changes: RawChange[]): Map<string, boolean> {
  const failure = 'The changes could not be read.'
  const pairs = changes.flatMap(({ path, oid, editedOid }) => (editedOid ? [{ path, oids: [oid, editedOid] }] : []))
  if (pairs.length === 0) {
    return new Map()
  }
  const names = `${pairs.flatMap(({ oids }) => oids).join('\n')}\n`
  const checked = git(run.folder, ['cat-file', '--batch-check=%(objectsize)'], TIMEOUT_MS, names)
  if (!checked.ok) {
    throw new Error(checked.stderr || failure)
  }
  // An object that is missing has no number, so its file is left out too.
  const sizes = checked.stdout.split('\n').map(Number)
  const isSmall = (index: number): boolean => sizes[index]! <= MAX_FILE_PATCH
  const small = pairs.filter((_, index) => isSmall(index * 2) && isSmall(index * 2 + 1))
  if (small.length === 0) {
    return new Map()
  }
  const output = gitBytes(run.folder, ['cat-file', '--batch'], `${small.flatMap(({ oids }) => oids).join('\n')}\n`)
  if (!output) {
    throw new Error(failure)
  }
  let offset = 0
  const next = (): string => {
    const start = output.indexOf('\n', offset) + 1
    const end = start + Number(output.toString('latin1', offset, start).trim().split(' ')[2])
    offset = end + 1
    return output.toString('latin1', start, end).replaceAll('\r\n', '\n')
  }
  return new Map(small.map(({ path }) => [path, next() === next()]))
}

/** Null when only something changed that the comparison ignores. Git then prints no section for the file. */
function describeFile(
  change: RawChange,
  shown: string,
  section: string | undefined,
  ignoresSpace: boolean
): DiffFile | null {
  const file: DiffFile = { path: shown, status: change.status, added: 0, removed: 0, patch: null, note: null }
  if (change.sameContent) {
    return { ...file, note: 'Only the permissions changed.' }
  }
  const start = section?.search(/^@@ /m) ?? -1
  if (section !== undefined && start >= 0) {
    const patch = section.slice(start).replace(/\n$/, '')
    const counts = countLines(patch)
    return patch.length > MAX_FILE_PATCH
      ? { ...file, ...counts, note: 'This change is too large to show.' }
      : { ...file, ...counts, patch }
  }
  if (section !== undefined && /^Binary files |^GIT binary patch/m.test(section)) {
    return { ...file, note: 'A binary file.' }
  }
  if (section !== undefined && /^old mode /m.test(section)) {
    // Windows does not keep whether a file can be run, so there it differs from every commit that has it.
    return process.platform === 'win32' ? null : { ...file, note: 'Only the permissions changed.' }
  }
  if (change.status !== 'edited') {
    return { ...file, note: 'An empty file.' }
  }
  return ignoresSpace ? null : { ...file, note: 'No line changed.' }
}

/** `againstCommit` is set when the files as they are now are compared with a commit of the user. */
function diffTrees(
  run: RunWorkspace,
  [from, to]: [from: string, to: string],
  hideWhitespace: boolean,
  againstCommit: boolean
): DiffFile[] {
  const listed = listChanges(run, from, to)
  const changes = againstCommit ? withoutDownloads(run, listed) : listed
  if (changes.length === 0) {
    return []
  }
  const args = [
    '-c',
    // Names in other scripts stay readable, and match the names in the list.
    'core.quotePath=false',
    'diff-tree',
    '-r',
    '-p',
    '--no-renames',
    '--no-color',
    // The project can name commands for these.
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    // Git can convert line endings for a commit, and the files here are compared as they are on the disk.
    ...(againstCommit ? ['--ignore-cr-at-eol'] : []),
    ...(hideWhitespace ? ['--ignore-all-space'] : [])
  ]
  const sections = patchSections(read(run, [...args, from, to], 'The changes could not be read.', gitUntrimmed))
  const isUnsure = ({ path, sameContent }: RawChange): boolean => {
    const section = sections.get(headerOf(path))
    return !sameContent && (section === undefined ? !hideWhitespace : isBinarySection(section))
  }
  const equal = againstCommit ? compareWithoutCr(run, changes.filter(isUnsure)) : new Map<string, boolean>()
  let total = 0
  return changes.flatMap((change) => {
    const shown = shownPath(run.prefix, change.path)
    const printed = sections.get(headerOf(change.path))
    // The permissions of a file with the same content can still differ.
    const section = equal.get(change.path) ? printed?.replace(BINARY_LINE, '') : printed
    const file: DiffFile | null =
      section === undefined && equal.get(change.path) === false
        ? { path: shown, status: change.status, added: 0, removed: 0, patch: null, note: NEWLINE_NOTE }
        : describeFile(change, shown, section, hideWhitespace || againstCommit)
    if (!file) {
      return []
    }
    total += file.patch?.length ?? 0
    return [total > MAX_PATCH ? { ...file, patch: null, note: 'There are too many changes to show this one.' } : file]
  })
}

function listBases(run: RunWorkspace): string[] {
  return read(run, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], 'The branches could not be read.')
    .split('\n')
    .filter((ref) => ref && !ref.endsWith('/HEAD'))
    .map((ref) => ref.replace(/^refs\/(heads|remotes)\//, ''))
}

function defaultBase(run: RunWorkspace, bases: string[]): string | null {
  const head = git(run.folder, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
  const named = head.ok ? [head.stdout.replace(/^refs\/remotes\//, '')] : []
  return [...named, 'origin/main', 'origin/master', 'main', 'master'].find((name) => bases.includes(name)) ?? null
}

/** The commit where the worktree left the base branch, so later commits on the base do not count as changes here. */
function branchPoint(run: RunWorkspace, wanted: string | undefined): string {
  const bases = listBases(run)
  const base = wanted ?? defaultBase(run, bases)
  if (base === null || !bases.includes(base)) {
    throw new Error(base === null ? 'Choose a branch to compare with.' : `The branch ${base} no longer exists.`)
  }
  const found = git(run.folder, ['rev-parse', '--symbolic-full-name', base])
  const ref = found.ok && found.stdout ? found.stdout : base
  const point = git(run.folder, ['merge-base', ref, 'HEAD'])
  if (!point.ok || !point.stdout) {
    throw new Error(`${base} and this worktree have no commit in common.`)
  }
  return point.stdout
}

function emptyTree(run: RunWorkspace): string {
  const made = git(run.folder, ['mktree'], TIMEOUT_MS, '')
  if (!made.ok) {
    throw new Error(made.stderr || 'The first commit could not be read.')
  }
  return made.stdout
}

function treesFor(run: RunWorkspace, checkpoints: Checkpoints, scope: DiffScope): [from: string, to: string] {
  if (scope.type === 'turn') {
    const from = checkpoints.commit(run, scope.checkpointId)
    if (from === null) {
      throw new Error('The checkpoint of this turn no longer exists.')
    }
    const end = checkpoints.commit(run, endOf(scope.checkpointId))
    return [from, end ?? checkpoints.tree(run, scope.checkpointId)]
  }
  if (run.isolation !== 'worktree') {
    throw new Error(NO_GIT)
  }
  if (scope.type === 'commit') {
    const commit = read(run, ['rev-parse', '--verify', `${scope.commit}^{commit}`], 'That commit no longer exists.')
    const parent = git(run.folder, ['rev-parse', '--verify', '--quiet', `${commit}^1`])
    return [parent.ok ? parent.stdout : emptyTree(run), commit]
  }
  const from = scope.type === 'branch' ? branchPoint(run, scope.base) : 'HEAD'
  return [from, checkpoints.tree(run)]
}

export function readDiff(
  run: RunWorkspace,
  checkpoints: Checkpoints,
  scope: DiffScope,
  hideWhitespace = false
): WorkspaceResult<'diff'> {
  try {
    refuseHooks(run)
    const againstCommit = scope.type === 'uncommitted' || scope.type === 'branch'
    return { ok: true, files: diffTrees(run, treesFor(run, checkpoints, scope), hideWhitespace, againstCommit) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'The changes could not be read.' }
  }
}

export function readHistory(run: RunWorkspace): WorkspaceResult<'history'> {
  if (run.isolation !== 'worktree') {
    return { ok: true, git: false, commits: [], bases: [], base: null }
  }
  try {
    // A commit that a remote has is not local any more.
    const args = ['log', '-z', '--format=%H%x1f%ct%x1f%s', '-n', String(MAX_COMMITS), 'HEAD', '--not', '--remotes']
    const commits = read(run, args, 'The commits could not be read.')
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [id = '', seconds = '', ...title] = line.split('\u001f')
        return { id, title: title.join('\u001f').trim(), at: Number(seconds) * 1000 }
      })
    const bases = listBases(run)
    return { ok: true, git: true, commits, bases, base: defaultBase(run, bases) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'The commits could not be read.' }
  }
}
