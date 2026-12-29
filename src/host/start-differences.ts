import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RunWorkspace } from './agent-runs'
import { changedPaths, parentsOf, readEntries, sameEntry, type Entries, type Entry } from './run-entries'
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
 * The files of the copy, but each one that is still as it was at the start is as the commit `head` has it. A file counts
 * only while both sides are as they were, so every edit of the run and every commit that has the file show.
 */
export function asCommitted(copy: Entries, head: Entries, differences: StartDifference[]): Entries {
  const byPath = new Map(differences.map((item) => [item.path, item]))
  const isUntouched = (item: StartDifference | undefined): boolean =>
    item !== undefined &&
    sameEntry(copy.get(item.path), item.copy) &&
    // A file that was missing from the start says nothing about a commit that the agent pulled since then. One that is
    // there by the other case of its name does.
    ((item.copy === null && item.other === undefined) || sameEntry(head.get(item.path), item.commit))
  const result = new Map(copy)
  let folders: Set<string> | null = null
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
    if (item.copy === null) {
      folders ??= new Set([...copy.keys()].flatMap(parentsOf))
      // The run put a file in the place of a folder or the other way round, so the old file is gone.
      if (folders.has(path) || parentsOf(path).some((parent) => copy.has(parent))) {
        continue
      }
    }
    result.set(path, committed)
  }
  return result
}
