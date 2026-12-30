import type { BriefStatus } from '../../shared/briefs'

/** One place that can have a brief. Nodes that share a brief share its place, and so its mark. */
export type MarkPlace = {
  key: string
  /**
   * `unknown` when the brief file was left alone, so nobody can tell whether there is a brief, or when
   * git failed to give the code the brief was written for, so nobody can tell whether it changed.
   * `unreadable` when there is a brief, but its file cannot be read now. Groups never have this status.
   */
  status: BriefStatus | 'unknown' | 'unreadable'
  /** The file that has to stay unchanged. A group has none. */
  path: string | null
  /** Changes when the place itself changes in a way no single file shows, such as the members of a group. */
  version: string
}

export type GitState = {
  /** False while an update is in progress. */
  settled: boolean
  /** The branch and commit of HEAD. Null without a repository, or when git could not tell. */
  head: string | null
}

export type BriefMarks = {
  /** Paths below the project root that were just changed, added or removed. */
  filesChanged: (paths: readonly string[]) => void
  /** The places to mark, and how long until another one can be due. */
  update: (places: readonly MarkPlace[], git: GitState) => { marked: ReadonlySet<string>; wait: number | null }
}

type Seen = Pick<MarkPlace, 'status' | 'version'> & {
  changedAt: number | null
  /** The newest change of the place or its file that was known when `marked` was decided. */
  lastChange: number | null
  marked: boolean
}

/**
 * Decides when a stale or missing brief is worth a mark: once its code was left alone for `quietMs`,
 * so cards do not flicker while an agent edits.
 *
 * A brief that was missing all along is not marked. Something has to happen first: its file changes,
 * the brief goes away, or git finishes an update. A mark that is already there stays until its own
 * code changes, so a commit does not make every mark blink.
 *
 * A place that is unknown is never marked. What was known about it before is kept until its brief file
 * or its old code can be read again. The same goes for a place whose code is unreadable, but there the
 * mark of a stale brief stays. Nothing tells when a file can be read again, so it is worth another look
 * after `quietMs`.
 */
export function createBriefMarks(quietMs: number): BriefMarks {
  const openedAt = clock()
  const fileChanges = new Map<string, number>()
  /** Null until the first update, which shows how the project was found. */
  let seen: Map<string, Seen> | null = null
  let head: string | null = null
  let gitFinishedAt: number | null = null
  /** The last time git was seen in the middle of an update, or done with it. This only delays marks. */
  let busyAt: number | null = null
  let wasBusy = false

  return {
    filesChanged: (paths) => {
      const now = clock()
      for (const path of paths) {
        fileChanges.set(path, now)
      }
    },
    update: (places, git) => {
      const now = clock()
      // The first HEAD is where the project was found, also when that is in the middle of an update.
      head ??= git.head
      if (git.settled && git.head !== null && git.head !== head) {
        head = git.head
        gitFinishedAt = now
      }
      if (!git.settled) {
        busyAt = now
        wasBusy = true
      } else if (wasBusy) {
        busyAt = now
        wasBusy = false
      }

      // A place can leave the graph and come back unchanged, as a stylesheet does with its import.
      const next = new Map<string, Seen>(seen)
      const marked = new Set<string>()
      let wait: number | null = null
      for (const { key, status, path, version } of places) {
        const before = seen?.get(key)
        if (status === 'unknown' || status === 'unreadable') {
          const changedAt = seen === null ? null : now
          next.set(key, before ?? { status: 'unknown', version, changedAt, lastChange: changedAt, marked: false })
          if (status === 'unreadable') {
            if (before?.marked && before.status === 'stale') {
              marked.add(key)
            }
            wait = Math.min(wait ?? Infinity, quietMs)
          }
          continue
        }
        const isNewStatus =
          before !== undefined && before.status !== 'unknown' && before.status !== status && status !== 'current'
        const isChange = seen !== null && (!before || before.version !== version || isNewStatus)
        const changedAt = isChange ? now : (before?.changedAt ?? null)
        const lastChange = newest(changedAt, path === null ? null : (fileChanges.get(path) ?? null))
        let mark = false
        if (status !== 'current') {
          // An update can come late, so a change since the last one counts even when it is older than `quietMs`.
          const keeps = before?.marked === true && lastChange === before.lastChange
          const cause = newest(lastChange, gitFinishedAt) ?? (status === 'stale' ? openedAt : null)
          const left = cause === null ? null : Math.max(cause, busyAt ?? cause) + quietMs - now
          mark = keeps || (left !== null && left <= 0)
          if (!mark && left !== null) {
            wait = Math.min(wait ?? Infinity, left)
          }
        }
        if (mark) {
          marked.add(key)
        }
        next.set(key, { status, version, changedAt, lastChange, marked: mark })
      }
      seen = next
      return { marked, wait }
    }
  }
}

/** Milliseconds that never go back, also when the user or the network sets the time of the computer. */
function clock(): number {
  return Math.floor(performance.now())
}

function newest(left: number | null, right: number | null): number | null {
  return left === null || right === null ? (left ?? right) : Math.max(left, right)
}
