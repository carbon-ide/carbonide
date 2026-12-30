import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RunWorkspace } from './agent-runs'
import { changedPaths, check, parentsOf, readEntries, runGit, sameEntry, type Entries, type Entry } from './run-entries'
import { writeJson } from './run-files'

/**
 * A file that differed from the commit when the run started, although git called it unchanged in the project. Git can
 * ignore permissions, convert line endings and leave files out, and the isolated copy writes some links another way.
 */
export type StartDifference = {
  path: string
  /** The file in the isolated copy, or null when it was missing there. */
  copy: Entry | null
  /** The file in the commit, or null when the commit does not have it. */
  commit: Entry | null
  /** The same file by the other case of its name, on a disk that ignores case. Both count only together. */
  other?: string
}

const FILE_NAME = 'start-differences.json'

/** `dirty` has the paths that `git status` lists in the project. */
export function findStartDifferences(commit: Entries, copy: Entries, dirty: Set<string>): StartDifference[] {
  const found = changedPaths(commit, copy)
    .filter((path) => !dirty.has(path))
    .map((path): StartDifference => ({ path, copy: copy.get(path) ?? null, commit: commit.get(path) ?? null }))
  const added = new Map(found.flatMap((item) => (item.commit === null ? [[item.path.toLowerCase(), item]] : [])))
  for (const item of found.filter(({ copy: inCopy }) => inCopy === null)) {
    const other = added.get(item.path.toLowerCase())
    if (other) {
      item.other = other.path
      other.other = item.path
    }
  }
  return found
}

/** `tree` has the files of the copy before the agent got it. */
export function saveStartDifferences(run: RunWorkspace, tree: string, dirty: Set<string>): void {
  const found = findStartDifferences(readEntries(run, 'HEAD'), readEntries(run, tree), dirty)
  writeJson(join(run.runDir, FILE_NAME), found)
}

/** Empty for a run that an older version started. */
export function readStartDifferences(run: RunWorkspace): StartDifference[] {
  try {
    return JSON.parse(readFileSync(join(run.runDir, FILE_NAME), 'utf8')) as StartDifference[]
  } catch {
    return []
  }
}

/**
 * The files that git leaves out of the isolated copy now, because they are outside of its sparse checkout. A file that
 * the copy had at the start is not one of them, so it shows when it is gone.
 */
export function readExcluded(run: RunWorkspace, differences: StartDifference[]): Set<string> {
  const listed = check(runGit(run, ['ls-files', '-t', '-z']), 'The changes could not be read.')
  const marked = listed.split('\0').flatMap((line) => (line.startsWith('S ') ? [line.slice(2)] : []))
  if (marked.length === 0) {
    return new Set()
  }
  const missing = new Set(differences.flatMap(({ path, copy }) => (copy === null ? [path] : [])))
  // The first entry is the commit that the worktree was made with.
  const moves = runGit(run, ['reflog', 'show', '--format=%H', 'HEAD'])
  const first = moves.ok ? moves.stdout.split('\n').at(-1) : undefined
  const started = first ? readEntries(run, first) : null
  return new Set(marked.filter((path) => missing.has(path) || (started !== null && !started.has(path))))
}

/**
 * The files of the copy, but each one that is still as it was at the start is as the commit `head` has it. A file counts
 * only while both sides are as they were, so every edit of the run and every commit that has the file show. `excluded`
 * has the files that git left out when the copy was read, also ones that came later with a commit. Without it, every file
 * that was missing from the start counts as one of them.
 */
export function asCommitted(
  copy: Entries,
  head: Entries,
  differences: StartDifference[],
  excluded?: Set<string>
): Entries {
  const byPath = new Map(differences.map((item) => [item.path, item]))
  const isLeftOut = (item: StartDifference): boolean =>
    item.copy === null && item.other === undefined && (excluded === undefined || excluded.has(item.path))
  const isUntouched = (item: StartDifference | undefined): boolean =>
    item !== undefined &&
    sameEntry(copy.get(item.path), item.copy) &&
    // A file that git leaves out says nothing about a commit that the agent pulled since then. One that is there by the
    // other case of its name does, and so does one that the agent checked out and deleted.
    (isLeftOut(item) || sameEntry(head.get(item.path), item.commit))
  const result = new Map(copy)
  let folders: Set<string> | null = null
  /** True when the run put a file in the place of a folder or the other way round, so the old file is gone. */
  const isReplaced = (path: string): boolean => {
    folders ??= new Set([...copy.keys()].flatMap(parentsOf))
    return folders.has(path) || parentsOf(path).some((parent) => copy.has(parent))
  }
  for (const item of differences) {
    const { path, other } = item
    if (!isUntouched(item) || (other !== undefined && !isUntouched(byPath.get(other)))) {
      continue
    }
    const committed = head.get(path)
    if (!committed) {
      result.delete(path)
      continue
    }
    if (item.copy !== null || !isReplaced(path)) {
      result.set(path, committed)
    }
  }
  for (const path of excluded ?? []) {
    const committed = head.get(path)
    if (committed && !copy.has(path) && !byPath.has(path) && !isReplaced(path)) {
      result.set(path, committed)
    }
  }
  return result
}
