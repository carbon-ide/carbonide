import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { devNull } from 'node:os'
import { basename, join, posix } from 'node:path'
import type { DiffFile } from '../shared/diff'
import type { DiffScope, WorkspaceResult } from '../shared/workspace'
import { startCopyRoot } from './accept'
import type { RunWorkspace } from './agent-runs'
import { endOf, quotedPath, refuseHooks, repositoryArgs, type Checkpoints } from './checkpoints'
import { readContainedBytes, type ContainedBytes } from './contained-file'
import { hashRegularFile, RUN_SKIP_DIRS } from './run-files'
import { git, gitUntrimmed, type GitResult } from './run-git'

const TIMEOUT_MS = 60_000
const MAX_COMMITS = 50
/** A longer patch of one file is not read by anyone, and it would make the window slow. */
const MAX_FILE_PATCH = 1_000_000
const MAX_PATCH = 20_000_000
/** A larger file is not compared with the one that the run started with. */
const MAX_FILE_BYTES = 16 * 1024 * 1024
const NO_GIT = 'This run is a copy of a folder without git, so only the changes of a turn can be shown.'

type RawChange = {
  path: string
  status: DiffFile['status']
  /** The object of the file before the change. */
  oid: string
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
    const [before = '', after = '', oid = '', , status] = parts[index]!.split(' ')
    const path = parts[index + 1]!
    if (before === ':160000' || after === '160000') {
      submodules.push(path)
    } else if (!path.split('/').some((part) => RUN_SKIP_DIRS.has(part))) {
      changes.push({
        path,
        oid,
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
  let total = 0
  return changes.flatMap((change) => {
    const shown = shownPath(run.prefix, change.path)
    const section = sections.get(headerOf(change.path))
    const file = describeFile(change, shown, section, hideWhitespace || againstCommit)
    if (!file) {
      return []
    }
    total += file.patch?.length ?? 0
    return [total > MAX_PATCH ? { ...file, patch: null, note: 'There are too many changes to show this one.' } : file]
  })
}

/** The full names of the branches, sorted, so a local branch comes before one of a remote. */
function baseRefs(run: RunWorkspace): string[] {
  return read(run, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], 'The branches could not be read.')
    .split('\n')
    .filter((ref) => ref && !ref.endsWith('/HEAD'))
}

function shortName(ref: string): string {
  return ref.replace(/^refs\/(heads|remotes)\//, '')
}

function defaultBase(run: RunWorkspace, bases: string[]): string | null {
  const head = git(run.folder, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
  const named = head.ok ? [head.stdout.replace(/^refs\/remotes\//, '')] : []
  return [...named, 'origin/main', 'origin/master', 'main', 'master'].find((name) => bases.includes(name)) ?? null
}

/** The commit where the worktree left the base branch, so later commits on the base do not count as changes here. */
function branchPoint(run: RunWorkspace, wanted: string | undefined): string {
  const refs = baseRefs(run)
  const base = wanted ?? defaultBase(run, refs.map(shortName))
  // Git would take a tag before a branch with the same short name.
  const ref = refs.find((name) => shortName(name) === base)
  if (base === null || ref === undefined) {
    throw new Error(base === null ? 'Choose a branch to compare with.' : `The branch ${base} no longer exists.`)
  }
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

/** Compares copies of what was read, because git would open the paths again and they can lead somewhere else by then. */
function diffCopies(run: RunWorkspace, name: string, sides: ContainedBytes[], hideWhitespace: boolean): GitResult {
  const folder = mkdtempSync(join(run.runDir, 'diff-'))
  try {
    const files = sides.map((side, index) => {
      if (side.status !== 'ok') {
        return devNull
      }
      mkdirSync(join(folder, String(index)))
      // The name stays, because the user's own settings for git can depend on it.
      const file = join(folder, String(index), name)
      // Git only looks at whether the owner can run the file.
      writeFileSync(file, side.bytes, { flag: 'wx', mode: side.mode & 0o100 ? 0o700 : 0o600 })
      return file
    })
    return gitUntrimmed(
      // Outside the project, so its settings for git do not count.
      run.runDir,
      [
        'diff',
        '--no-index',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        ...(hideWhitespace ? ['--ignore-all-space'] : []),
        '--',
        ...files
      ],
      TIMEOUT_MS
    )
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** Compares one file with the copy that was made of it when the run started. Accept compares with the same copy. */
function diffFile(run: RunWorkspace, path: string, hideWhitespace: boolean): DiffFile[] {
  const side = (root: string): ContainedBytes =>
    readContainedBytes(root, join(root, path), { maxBytes: MAX_FILE_BYTES, refuseLink: true })
  const start = side(startCopyRoot(run.runDir))
  const now = side(run.cwd)
  if (start.status === 'missing' && now.status === 'missing') {
    return []
  }
  const status = start.status === 'missing' ? 'added' : now.status === 'missing' ? 'deleted' : 'edited'
  const file: DiffFile = { path, status, added: 0, removed: 0, patch: null, note: null }
  if (start.status === 'too-large' || now.status === 'too-large') {
    return [{ ...file, note: 'This change is too large to show.' }]
  }
  if (start.status === 'unreadable' || now.status === 'unreadable') {
    return [{ ...file, note: 'This file cannot be compared.' }]
  }
  const compared = diffCopies(run, basename(path), [start, now], hideWhitespace)
  // Git ends with 1 when the files differ.
  if (compared.status !== 0 && compared.status !== 1) {
    throw new Error(compared.stderr || 'The changes could not be read.')
  }
  if (!compared.stdout) {
    return status === 'edited' ? [] : [{ ...file, note: 'An empty file.' }]
  }
  const section = compared.stdout.slice(compared.stdout.indexOf('\n') + 1)
  const described = describeFile({ path, status, oid: '', modeChanged: false }, path, section, hideWhitespace)
  return described ? [described] : []
}

function treesFor(
  run: RunWorkspace,
  checkpoints: Checkpoints,
  scope: Exclude<DiffScope, { type: 'run' }>
): [from: string, to: string] {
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
    if (scope.type === 'run') {
      return { ok: true, files: diffFile(run, scope.path, hideWhitespace) }
    }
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
    const bases = baseRefs(run).map(shortName)
    return { ok: true, git: true, commits, bases, base: defaultBase(run, bases) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'The commits could not be read.' }
  }
}
