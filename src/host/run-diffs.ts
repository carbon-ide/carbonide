import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { devNull } from 'node:os'
import { basename, join, posix } from 'node:path'
import type { DiffFile } from '../shared/diff'
import type { DiffScope, WorkspaceResult } from '../shared/workspace'
import { startCopyRoot } from './accept'
import type { RunWorkspace } from './agent-runs'
import { quotedPath, refuseHooks, type Checkpoints } from './checkpoints'
import { readContainedBytes, type ContainedBytes } from './contained-file'
import {
  changedPaths,
  isRegular,
  objectSizes,
  readEntries,
  repositoryArgs,
  withRecordedModes,
  writeEntries,
  type Entries,
  type Entry
} from './run-entries'
import { git, gitUntrimmed, type GitResult } from './run-git'
import { lfsPointers } from './run-lfs'
import { withoutPulled } from './run-pulls'
import { asCommitted, readExcluded, readStartDifferences } from './start-differences'

const TIMEOUT_MS = 60_000
const MAX_COMMITS = 50
/** A longer patch of one file is not read by anyone, and it would make the window slow. */
const MAX_FILE_PATCH = 1_000_000
const MAX_PATCH = 20_000_000
/**
 * How large both versions of the files in one patch can be together. A patch of short lines is about twice as long, and
 * the output of git has to fit into its limit. A file that is larger on its own gets no patch.
 */
const MAX_PATCHED_BYTES = 64 * 1024 * 1024
/** A larger file is not compared with the one that the run started with. */
const MAX_FILE_BYTES = 16 * 1024 * 1024
const NO_GIT = 'This run is a copy of a folder without git, so only the changes of a turn can be shown.'
const TOO_LARGE = 'This change is too large to show.'
const TOO_MANY = 'There are too many changes to show this one.'
const UNREADABLE = 'The changes could not be read.'

type RawChange = {
  path: string
  status: DiffFile['status']
  before: Entry | null
  after: Entry | null
  /**
   * Set when a file on the disk is compared with a commit. Git can convert line endings for a commit, so they do not
   * count then.
   */
  againstCommit: boolean
  /** Set for a downloaded git-lfs file, because its patch would compare the pointer with the real file. */
  sameContent?: boolean
}

/** The part of a patch that belongs to one file. Undefined when git printed none. */
type Patch = { section: string | undefined; tooLarge?: true }

type Comparison = {
  from: Entries
  to: Entries
  againstCommit: (path: string) => boolean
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

/** The files that differ. */
function listChanges({ from, to, againstCommit }: Comparison): RawChange[] {
  return changedPaths(from, to).map((path) => {
    const [before, after] = [from.get(path) ?? null, to.get(path) ?? null]
    const status = before === null ? 'added' : after === null ? 'deleted' : 'edited'
    return { path, status, before, after, againstCommit: againstCommit(path) }
  })
}

/**
 * Leaves out the git-lfs files that were only downloaded. The commit has a pointer for them and the isolated copy has the
 * real file, because the filter that turns one into the other is off. A file with other permissions stays in the list.
 */
function withoutDownloads(run: RunWorkspace, to: Entries, changes: RawChange[]): RawChange[] {
  const edited = changes.filter(({ status }) => status === 'edited')
  const pointers = lfsPointers(
    run,
    to,
    edited.map(({ path }) => path)
  )
  const isDownload = ({ path, before }: RawChange): boolean => before !== null && pointers.get(path) === before.oid
  return changes.flatMap((change) => {
    if (!isDownload(change)) {
      return [change]
    }
    return change.before?.mode === change.after?.mode ? [] : [{ ...change, sameContent: true }]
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

/**
 * Gives the patch of each file to `use`. Git gets only these files, and never more of them at once than its output can
 * hold. Only the patches of one such part are in memory, so `use` must not keep them.
 */
function readPatches(
  run: RunWorkspace,
  changes: RawChange[],
  flags: string[],
  use: (change: RawChange, patch: Patch) => void
): void {
  const oids = changes.flatMap(({ before, after }) =>
    before?.oid === after?.oid ? [] : [before, after].flatMap((entry) => (entry ? [entry.oid] : []))
  )
  const sizes = new Map(objectSizes(run, [...new Set(oids)], UNREADABLE).map(({ oid, size }) => [oid, size]))
  const sizeOf = ({ before, after }: RawChange): number =>
    before?.oid === after?.oid ? 0 : (sizes.get(before?.oid ?? '') ?? 0) + (sizes.get(after?.oid ?? '') ?? 0)

  const batches: RawChange[][] = []
  let batchBytes = Infinity
  for (const change of changes) {
    const size = sizeOf(change)
    if (size > MAX_PATCHED_BYTES) {
      use(change, { section: undefined, tooLarge: true })
      continue
    }
    batchBytes += size
    if (batchBytes > MAX_PATCHED_BYTES) {
      batches.push([])
      batchBytes = size
    }
    batches.at(-1)?.push(change)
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
    ...flags
  ]
  for (const batch of batches) {
    const [from, to] = (['before', 'after'] as const).map((side) => {
      const entries = batch.flatMap((change): Array<[string, Entry]> => {
        const entry = change[side]
        return entry ? [[change.path, entry]] : []
      })
      return writeEntries(run, entries, UNREADABLE, true)
    }) as [string, string]
    const sections = patchSections(read(run, [...args, from, to], UNREADABLE, gitUntrimmed))
    for (const change of batch) {
      use(change, { section: sections.get(headerOf(change.path)) })
    }
  }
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

function hunksOf(section: string | undefined): string | null {
  const start = section?.search(/^@@ /m) ?? -1
  return section === undefined || start < 0 ? null : section.slice(start).replace(/\n$/, '')
}

function isBinary(section: string | undefined): boolean {
  return section !== undefined && /^Binary files |^GIT binary patch/m.test(section)
}

/** True when only one of the two versions has a newline at its end. */
function changesLastNewline(section: string | undefined): boolean {
  const ends = { '-': false, '+': false }
  let sign = ''
  for (const line of (hunksOf(section) ?? '').split('\n')) {
    if (line.startsWith('\\') && (sign === '-' || sign === '+')) {
      ends[sign] = true
    }
    sign = line.charAt(0)
  }
  return ends['-'] !== ends['+']
}

/** True for an edit where git found nothing, although the content differs. */
function isUnexplained({ before, after, sameContent }: RawChange, { section, tooLarge }: Patch): boolean {
  const isEdit = isRegular(before) && isRegular(after) && before.oid !== after.oid
  return isEdit && !sameContent && !tooLarge && hunksOf(section) === null && !isBinary(section)
}

/** Null when only something changed that the comparison ignores. Git then prints no section for the file. */
function describeFile(
  change: RawChange,
  shown: string,
  { section, tooLarge }: Patch,
  hideWhitespace: boolean
): DiffFile | null {
  const file: DiffFile = { path: shown, status: change.status, added: 0, removed: 0, patch: null, note: null }
  // The size of a downloaded file does not matter, because its content is not compared.
  if (change.sameContent) {
    return { ...file, note: 'Only the permissions changed.' }
  }
  if (tooLarge) {
    return { ...file, note: TOO_LARGE }
  }
  const patch = hunksOf(section)
  if (patch !== null) {
    if (change.againstCommit && patch.includes('\r') && changesLastNewline(section) && !hasOtherEdits(patch)) {
      // The rest of this patch would be the line endings that git converts anyway.
      return { ...file, note: 'Only the newline at the end of the file changed.' }
    }
    const counts = countLines(patch)
    if (patch.length > MAX_FILE_PATCH) {
      return { ...file, ...counts, note: TOO_LARGE }
    }
    // A part of a string keeps the whole string in memory, which here is the output of git for many files.
    return { ...file, ...counts, patch: Buffer.from(patch).toString() }
  }
  if (isBinary(section)) {
    return { ...file, note: 'A binary file.' }
  }
  if (section !== undefined && /^old mode /m.test(section)) {
    return { ...file, note: 'Only the permissions changed.' }
  }
  if (change.status !== 'edited') {
    return { ...file, note: 'An empty file.' }
  }
  return hideWhitespace || change.againstCommit ? null : { ...file, note: 'No line changed.' }
}

/** True when the two versions differ by more than their line endings. The lines around an edit show whether one moved. */
function hasOtherEdits(patch: string): boolean {
  const linesOf = (sign: string): string =>
    patch
      .split('\n')
      .filter((line) => line.startsWith(' ') || line.startsWith(sign))
      .map((line) => line.slice(1).replace(/\r$/, ''))
      .join('\n')
  return linesOf('-') !== linesOf('+')
}

function diffEntries(run: RunWorkspace, comparison: Comparison, hideWhitespace: boolean): DiffFile[] {
  const listed = listChanges(comparison)
  const [converted, exact] = [true, false].map((wanted) => listed.filter(({ againstCommit }) => againstCommit === wanted))
  const compared = withoutDownloads(run, comparison.to, converted!)

  const files = new Map<string, DiffFile>()
  const describe = (changes: RawChange[], flags: string[], wants: (change: RawChange, patch: Patch) => boolean): void => {
    let length = 0
    readPatches(run, changes, flags, (change, patch) => {
      const file = wants(change, patch) && describeFile(change, shownPath(run.prefix, change.path), patch, hideWhitespace)
      if (file) {
        // The files before this one are also before it in the whole list, so it could not be shown there either.
        files.set(change.path, length > MAX_PATCH ? { ...file, patch: null, note: TOO_MANY } : file)
        length += file.patch?.length ?? 0
      }
    })
  }

  const space = hideWhitespace ? ['--ignore-all-space'] : []
  const unexplained: RawChange[] = []
  describe(compared, ['--ignore-cr-at-eol', ...space], (change, patch) => {
    if (!hideWhitespace && isUnexplained(change, patch)) {
      unexplained.push(change)
    }
    return true
  })
  // When git ignores the line endings, it also ignores whether the last line has one. The files where it found nothing
  // are read again without that, and the ones where only the last newline changed get that patch.
  describe(unexplained, [], (_change, { section }) => changesLastNewline(section))
  describe(exact!, space, () => true)

  let total = 0
  return listed.flatMap(({ path }) => {
    const file = files.get(path)
    if (!file) {
      return []
    }
    total += file.patch?.length ?? 0
    return [total > MAX_PATCH ? { ...file, patch: null, note: TOO_MANY } : file]
  })
}

/** The full names of the branches, sorted, so a local branch comes before one of a remote. */
function baseRefs(run: RunWorkspace): string[] {
  return read(run, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], 'The branches could not be read.')
    .split('\n')
    .filter((ref) => ref && !/^refs\/remotes\/.*\/HEAD$/.test(ref))
}

function shortName(ref: string): string {
  return ref.replace(/^refs\/(heads|remotes)\//, '')
}

/**
 * The branches to choose from, each with its full name. A local branch and one of a remote can have the same short name,
 * and both keep their full one then. So does a branch whose short name looks like the full name of another one.
 */
function listBases(run: RunWorkspace): Map<string, string> {
  const refs = baseRefs(run)
  const uses = new Map<string, number>()
  for (const name of refs.map(shortName)) {
    uses.set(name, (uses.get(name) ?? 0) + 1)
  }
  const isUnclear = (name: string): boolean => name.startsWith('refs/') || uses.get(name) !== 1
  return new Map(refs.map((ref) => [isUnclear(shortName(ref)) ? ref : shortName(ref), ref]))
}

function defaultBase(run: RunWorkspace, bases: Map<string, string>): string | null {
  const head = git(run.folder, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
  const wanted = [
    ...(head.ok ? [head.stdout] : []),
    'refs/remotes/origin/main',
    'refs/remotes/origin/master',
    'refs/heads/main',
    'refs/heads/master'
  ]
  const names = new Map([...bases].map(([name, ref]) => [ref, name]))
  const found = wanted.find((ref) => names.has(ref))
  return found === undefined ? null : names.get(found)!
}

/** The commit where the worktree left the base branch, so later commits on the base do not count as changes here. */
function branchPoint(run: RunWorkspace, wanted: string | undefined): string {
  const bases = listBases(run)
  const base = wanted ?? defaultBase(run, bases)
  // Git would take a tag before a branch with the same short name, so it always gets the full name.
  const ref = base === null ? undefined : (bases.get(base) ?? [...bases.values()].find((name) => shortName(name) === base))
  if (base === null || ref === undefined) {
    throw new Error(base === null ? 'Choose a branch to compare with.' : `The branch ${base} no longer exists.`)
  }
  const point = git(run.folder, ['merge-base', ref, 'HEAD'])
  if (!point.ok || !point.stdout) {
    throw new Error(`${base} and this worktree have no commit in common.`)
  }
  return point.stdout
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
    return [{ ...file, note: TOO_LARGE }]
  }
  if (start.status === 'unreadable' || now.status === 'unreadable') {
    return [{ ...file, note: 'This file cannot be compared.' }]
  }
  const compared = diffCopies(run, basename(path), [start, now], hideWhitespace)
  // Git ends with 1 when the files differ.
  if (compared.status !== 0 && compared.status !== 1) {
    throw new Error(compared.stderr || UNREADABLE)
  }
  if (!compared.stdout) {
    return status === 'edited' ? [] : [{ ...file, note: 'An empty file.' }]
  }
  const section = compared.stdout.slice(compared.stdout.indexOf('\n') + 1)
  const change: RawChange = { path, status, before: null, after: null, againstCommit: false }
  const described = describeFile(change, path, { section }, hideWhitespace)
  return described ? [described] : []
}

function comparisonFor(
  run: RunWorkspace,
  checkpoints: Checkpoints,
  scope: Exclude<DiffScope, { type: 'run' }>
): Comparison {
  if (scope.type === 'turn') {
    const start = checkpoints.commit(run, scope.checkpointId)
    if (start === null) {
      throw new Error('The checkpoint of this turn no longer exists.')
    }
    const end = checkpoints.end(run, scope.checkpointId)
    const from = readEntries(run, start)
    const to = readEntries(run, end ?? checkpoints.tree(run, scope.checkpointId))
    if (run.isolation !== 'worktree') {
      return { from, to, againstCommit: () => false }
    }
    const differences = readStartDifferences(run)
    const excluded = end === null ? readExcluded(run, differences) : checkpoints.excludedAtEnd(run, scope.checkpointId)
    const { paths, ...entries } = withoutPulled(run, [start, end], [from, to], differences, excluded)
    return { ...entries, againstCommit: (path) => paths.has(path) }
  }
  if (run.isolation !== 'worktree') {
    throw new Error(NO_GIT)
  }
  if (scope.type === 'commit') {
    const commit = read(run, ['rev-parse', '--verify', `${scope.commit}^{commit}`], 'That commit no longer exists.')
    const parent = git(run.folder, ['rev-parse', '--verify', '--quiet', `${commit}^1`])
    const from: Entries = parent.ok ? readEntries(run, parent.stdout) : new Map()
    return { from, to: readEntries(run, commit), againstCommit: () => false }
  }
  const head = readEntries(run, 'HEAD')
  const from = scope.type === 'branch' ? readEntries(run, branchPoint(run, scope.base)) : head
  const copy = readEntries(run, checkpoints.tree(run))
  const differences = readStartDifferences(run)
  const committed = asCommitted(copy, head, differences, readExcluded(run, differences))
  const to = withRecordedModes(run, committed, head, from)
  return { from, to, againstCommit: () => true }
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
    return { ok: true, files: diffEntries(run, comparisonFor(run, checkpoints, scope), hideWhitespace) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : UNREADABLE }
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
    return { ok: true, git: true, commits, bases: [...bases.keys()], base: defaultBase(run, bases) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'The commits could not be read.' }
  }
}
