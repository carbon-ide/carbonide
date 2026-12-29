import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RunWorkspace } from './agent-runs'
import {
  changedPaths,
  check,
  isRegular,
  objectSizes,
  READ_BATCH_BYTES,
  readEntries,
  readObjects,
  runGit,
  sameEntry,
  withRecordedModes,
  writeEntries,
  type Entries,
  type Entry
} from './run-entries'
import { gitBytes } from './run-git'
import { lfsPointers } from './run-lfs'
import { asCommitted, type StartDifference } from './start-differences'

const UNREADABLE = 'The changes could not be read.'
const OID = /^[0-9a-f]{40,64}$/

/**
 * A commit that came from outside, and the ones that its changes are compared with. It has more than one when it merged
 * commits of the agent that do not lead to each other, and none when it has no commit in common with the worktree.
 */
type Pulled = { bases: string[]; tip: string }

/** `title` is the one of the commit, and `subject` says how HEAD came to it. */
type Move = { oid: string; title: string; subject: string }

/** What the worktree did with HEAD, the newest first. Each worktree has a list of its own. */
function movesOf(run: RunWorkspace): Move[] {
  const listed = runGit(run, ['reflog', 'show', '-z', '--format=%H%x00%s%x00%gs', 'HEAD'])
  const fields = listed.stdout.split('\0')
  const moves: Move[] = []
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [oid = '', title = '', subject = ''] = fields.slice(index, index + 3)
    moves.push({ oid, title, subject })
  }
  return moves
}

/** True when git only went to a commit that was there already. Everything else made a new commit in this worktree. */
function onlyMoves({ title, subject }: Move): boolean {
  // These end with the message of the commit, which can say anything.
  if (/^(commit|am|revert)\b|\((pick|reword|edit|squash|fixup|continue)\)/.test(subject)) {
    return false
  }
  if (subject.startsWith('cherry-pick')) {
    return subject === 'cherry-pick: fast-forward' && title !== 'fast-forward'
  }
  // A rebase that makes a merge again also ends with its message, so the step is only what comes before the first colon
  // with a space. The colon in the address of a remote has none.
  const [step = ''] = subject.split(': ', 1)
  const result = subject.slice(step.length + 2)
  // Git writes the rename of a branch with a capital. A result that is also the title of the commit is most likely the
  // message of a merge that was made again.
  return (
    /^(checkout|reset|clone|[Bb]ranch)\b|^(pull|rebase)\b.*\((start|reset|finish|abort)\)$/.test(step) ||
    (/^fast-forward$/i.test(result) && result !== title)
  )
}

/** The commits that were fetched last. A pull with a conflict leaves no other trace of them. */
function fetched(run: RunWorkspace): string[] {
  const path = runGit(run, ['rev-parse', '--git-path', 'FETCH_HEAD'])
  try {
    return readFileSync(resolve(run.folder, path.stdout), 'utf8')
      .split('\n')
      .map((line) => line.split('\t')[0] ?? '')
      .filter((oid) => OID.test(oid))
  } catch {
    return []
  }
}

/**
 * The commits that a pull brought in between two places of HEAD, the oldest first. A commit counts only when it is known
 * to come from a remote and was not made in this worktree, so nothing that the agent did is taken for a pull.
 */
function pulledCommits(run: RunWorkspace, before: string, after: string): Pulled[] {
  const moves = movesOf(run)
  // Without the whole list, a commit of the agent would look like a pulled one.
  if (![before, after].every((commit) => moves.some(({ oid }) => oid === commit))) {
    return []
  }
  const own = new Set(moves.filter((move) => !onlyMoves(move)).map(({ oid }) => oid))
  const pulls = moves.filter(({ subject }) => /^pull\b/.test(subject))
  const sources = [
    ...pulls.filter(onlyMoves).map(({ oid }) => oid),
    // The other parents of a merge that a pull made.
    ...pulls.filter((move) => !onlyMoves(move) && /: merge made/i.test(move.subject)).map(({ oid }) => `${oid}^2`),
    ...fetched(run)
  ]
  const lines = (args: string[]): string[] =>
    check(runGit(run, ['rev-list', '--topo-order', ...args]), UNREADABLE).split('\n').filter(Boolean)
  const parents = new Map(
    lines(['--parents', after, '--not', before]).map((line) => {
      const [oid = '', ...others] = line.split(' ')
      return [oid, others]
    })
  )
  const local = new Set(lines(['--ignore-missing', after, '--not', before, '--remotes', ...new Set(sources)]))
  const isForeign = (oid: string): boolean => parents.has(oid) && !local.has(oid) && !own.has(oid)

  /** The commits that lead to one, for as long as `passes` lets the walk go on. */
  const ancestors = (from: string, passes: (oid: string) => boolean): Set<string> => {
    const seen = new Set<string>()
    const left = [...(parents.get(from) ?? [])]
    for (let oid = left.pop(); oid !== undefined; oid = left.pop()) {
      if (!seen.has(oid) && passes(oid)) {
        seen.add(oid)
        left.push(...(parents.get(oid) ?? []))
      }
    }
    return seen
  }
  const order = [...parents.keys()]
  const covered = new Set<string>()
  const pulled: Pulled[] = []
  for (const tip of order.filter(isForeign)) {
    if (covered.has(tip)) {
      continue
    }
    ancestors(tip, isForeign).forEach((oid) => covered.add(oid))
    // The agent can have pushed a commit that comes back with later work on it. Only that later work was pulled.
    const earlier = ancestors(tip, (oid) => parents.has(oid))
    const bases: string[] = []
    const included = new Set<string>()
    // A commit comes before the ones that lead to it, so only the last commit of each branch is a base.
    for (const oid of order.filter((commit) => earlier.has(commit) && !isForeign(commit))) {
      if (!included.has(oid)) {
        bases.push(oid)
        ancestors(oid, (commit) => parents.has(commit)).forEach((commit) => included.add(commit))
      }
    }
    if (bases.length === 0) {
      const base = runGit(run, ['merge-base', before, tip])
      bases.push(...(base.ok ? [base.stdout] : []))
    }
    pulled.unshift({ bases, tip })
  }
  return pulled
}

function withoutCr(content: Buffer): Buffer {
  return content.includes(13) ? Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1') : content
}

/** The contents by their object, with the line endings of a commit. The large ones are left out. */
function readContents(run: RunWorkspace, entries: Array<Entry | undefined>): Map<string, Buffer> {
  const oids = [...new Set(entries.flatMap((entry) => (entry ? [entry.oid] : [])))]
  const objects = objectSizes(run, oids, UNREADABLE).filter(({ size }) => size <= READ_BATCH_BYTES)
  const contents = new Map<string, Buffer>()
  readObjects(run, objects, UNREADABLE, (oid, content) => contents.set(oid, withoutCr(content)))
  return contents
}

/**
 * Puts the lines that `theirs` changed into a file that already had other edits. Where both changed the same lines, the
 * result is null, or has the ones of `mine` when `mineWins`.
 */
function mergeContents(
  run: RunWorkspace,
  versions: [mine: Buffer, base: Buffer, theirs: Buffer],
  mineWins: boolean
): string | null {
  const folder = mkdtempSync(join(run.runDir, 'merge-'))
  try {
    const files = versions.map((content, index) => {
      const file = join(folder, String(index))
      writeFileSync(file, content)
      return file
    })
    // Git ends with the number of conflicts, so there is no output then.
    const merged = gitBytes(run.folder, ['merge-file', '-p', ...(mineWins ? ['--ours'] : []), ...files], '')
    const stored = merged && runGit(run, ['hash-object', '-w', '--stdin', '--no-filters'], merged)
    return stored?.ok ? stored.stdout : null
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/**
 * The files that a pulled commit is compared with. Several commits of the agent are put together here and not with
 * `git merge-tree`, which would run a merge command that the project names. `unclear` has the files that they changed in
 * ways that do not fit together. What the pull did with those cannot be told apart from the work of the agent.
 */
function readBase(run: RunWorkspace, bases: string[]): { files: Entries; unclear: Set<string> } {
  const files: Entries = bases[0] === undefined ? new Map() : readEntries(run, bases[0])
  const unclear = new Set<string>()
  for (const [index, commit] of bases.entries()) {
    if (index === 0) {
      continue
    }
    const common = runGit(run, ['merge-base', commit, ...bases.slice(0, index)])
    const old: Entries = common.ok ? readEntries(run, common.stdout) : new Map()
    const theirs = readEntries(run, commit)
    const changed = changedPaths(old, theirs).filter((path) => !sameEntry(files.get(path), theirs.get(path)))
    const both = new Set(changed.filter((path) => !sameEntry(files.get(path), old.get(path))))
    const versionsOf = (path: string): Array<Entry | undefined> => [files, old, theirs].map((entries) => entries.get(path))
    const contents = readContents(run, [...both].flatMap(versionsOf).filter(isRegular))
    for (const path of changed) {
      const [mine, before, after] = versionsOf(path)
      if (!both.has(path)) {
        if (after) {
          files.set(path, after)
        } else {
          files.delete(path)
        }
        continue
      }
      const [own, from, to] = [mine, before, after].map((entry) => isRegular(entry) && contents.get(entry.oid))
      const oid = own && from && to ? mergeContents(run, [own, from, to], false) : null
      if (oid === null) {
        unclear.add(path)
      } else {
        files.set(path, { mode: mine!.mode === before!.mode ? after!.mode : mine!.mode, oid })
      }
    }
  }
  return { files, unclear }
}

/** The pulled file with the permissions that git gives it. The ones from before stay when the pull did not change them. */
function withMergedMode(mine: Entry, base: Entry | undefined, pulled: Entry | undefined): Entry | undefined {
  const keepsMine = isRegular(mine) && isRegular(base) && isRegular(pulled) && base.mode === pulled.mode
  return keepsMine ? { mode: mine.mode, oid: pulled.oid } : pulled
}

/**
 * The files that a pulled commit renamed although they already had other edits, each as its old and its new path. Git
 * takes the edits along to the new path.
 */
function editedRenames(
  run: RunWorkspace,
  { bases, tip }: Pulled,
  [mine, old, pulled]: [mine: Entries, old: Entries, pulled: Entries],
  unclear: Set<string>
): Array<[source: string, target: string]> {
  const changed = new Set(changedPaths(old, pulled).filter((path) => !unclear.has(path)))
  const isEdited = (path: string): boolean => isRegular(mine.get(path)) && !sameEntry(mine.get(path), old.get(path))
  if (bases[0] === undefined || ![...changed].some((path) => !pulled.has(path) && isEdited(path))) {
    return []
  }
  const base = bases.length === 1 ? bases[0] : writeEntries(run, old, UNREADABLE, true)
  // This compares contents, which a partial clone can lack. The two paths then count as different files.
  const listed = runGit(run, ['diff-tree', '-r', '-z', '-M', '--diff-filter=R', '--name-status', base, tip])
  const fields = listed.ok ? listed.stdout.split('\0') : []
  const renames: Array<[string, string]> = []
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [source = '', target = ''] = fields.slice(index + 1, index + 3)
    if (changed.has(source) && changed.has(target) && isEdited(source) && !mine.has(target)) {
      renames.push([source, target])
    }
  }
  return renames
}

function withRenames(entries: Entries, renames: Array<[source: string, target: string]>): Entries {
  const result = new Map(entries)
  for (const [source, target] of renames) {
    result.set(target, entries.get(source)!)
    result.delete(source)
  }
  return result
}

/** The files at the start of a turn as if they already had one pulled commit. Notes the paths that it changed. */
function applyPulled(run: RunWorkspace, start: Entries, commit: Pulled, paths: Set<string>): Entries {
  const { files: committed, unclear } = readBase(run, commit.bases)
  const pulled = readEntries(run, commit.tip)
  const renames = editedRenames(run, commit, [start, committed, pulled], unclear)
  renames.flat().forEach((path) => paths.add(path))
  const [from, old] = [withRenames(start, renames), withRenames(committed, renames)]
  const result = new Map(from)
  const take = (path: string, entry: Entry | undefined): void => {
    paths.add(path)
    if (entry) {
      result.set(path, entry)
    } else {
      result.delete(path)
    }
  }
  const edited: string[] = []
  for (const path of changedPaths(old, pulled).filter((changed) => !unclear.has(changed))) {
    const mine = from.get(path)
    if (sameEntry(mine, old.get(path)) || sameEntry(mine, pulled.get(path))) {
      take(path, pulled.get(path))
    } else if (isRegular(mine)) {
      edited.push(path)
    }
  }
  // An earlier pull can have downloaded a git-lfs file, and the commits have only its pointer.
  const pointers = lfsPointers(run, from, edited)
  const isDownload = (path: string): boolean => {
    const pointer = pointers.get(path)
    return pointer !== undefined && [old, pulled].some((entries) => entries.get(path)?.oid === pointer)
  }
  // The downloaded files can be large, and only the other ones need their content.
  const contents = readContents(
    run,
    edited
      .filter((path) => !isDownload(path))
      .flatMap((path) => [from, old, pulled].map((entries) => entries.get(path)).filter(isRegular))
  )
  for (const path of edited) {
    const mine = from.get(path)!
    const theirs = withMergedMode(mine, old.get(path), pulled.get(path))
    if (isDownload(path)) {
      take(path, theirs)
      continue
    }
    const [own, before, after] = [mine, old.get(path), pulled.get(path)].map(
      (entry) => entry && isRegular(entry) && contents.get(entry.oid)
    )
    if (!own || (!before && !after)) {
      continue
    }
    if ((before && own.equals(before)) || (after && own.equals(after))) {
      take(path, theirs)
    } else if (theirs && before && after) {
      const oid = mergeContents(run, [own, before, after], true)
      if (oid !== null) {
        take(path, { mode: theirs.mode, oid })
      }
    }
  }
  return result
}

/**
 * Takes what a pull brought in during a turn out of its changes. The start of the turn gets it too, so only the edits of
 * the agent on top of it are left. `end` is null while the turn runs. `excluded` has the files that git left out of the
 * copy at the end. Returns the paths that the pull changed.
 */
export function withoutPulled(
  run: RunWorkspace,
  [start, end]: [start: string, end: string | null],
  [from, to]: [from: Entries, to: Entries],
  differences: StartDifference[],
  excluded: Set<string> | undefined
): { from: Entries; to: Entries; paths: Set<string> } {
  const paths = new Set<string>()
  // A checkpoint of an older version does not say where HEAD was.
  const headOf = (commit: string): string | null => {
    const found = runGit(run, ['rev-parse', '--verify', '--quiet', commit])
    return found.ok && OID.test(found.stdout) ? found.stdout : null
  }
  const before = headOf(`${start}^1`)
  const after = headOf(end === null ? 'HEAD^{commit}' : `${end}^1`)
  const commits = before && after && before !== after ? pulledCommits(run, before, after) : []
  if (!before || !after || commits.length === 0) {
    return { from, to, paths }
  }
  // A file that git calls unchanged takes the pulled version, also when its bytes differ from the commit.
  const [headBefore, headAfter] = [readEntries(run, before), readEntries(run, after)]
  let started = withRecordedModes(run, asCommitted(from, headBefore, differences), headBefore)
  for (const commit of commits) {
    started = applyPulled(run, started, commit, paths)
  }
  const ended = withRecordedModes(run, asCommitted(to, headAfter, differences, excluded), headAfter, started)
  const replace = (entries: Entries, source: Entries): Entries => {
    const result = new Map(entries)
    for (const path of paths) {
      const entry = source.get(path)
      if (entry) {
        result.set(path, entry)
      } else {
        result.delete(path)
      }
    }
    return result
  }
  return { from: replace(from, started), to: replace(to, ended), paths }
}
