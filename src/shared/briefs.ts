export const BRIEF_STATUSES = ['missing', 'current', 'stale'] as const

/** The longest line a brief may have, in characters. */
export const BRIEF_LINE_LIMIT = 60

export type BriefStatus = (typeof BRIEF_STATUSES)[number]

export type NodeBrief = {
  status: BriefStatus
  line: string | null
  /** A person wrote the line. Agents leave it alone, so it is never in a request to one. */
  edited?: true
  /** The brief or its code cannot be read now, so nobody knows whether it needs an agent. */
  blocked?: true
  /**
   * Git ignores the file, or a member of the group, or it belongs to another repository inside the project. So the copy
   * that an agent works in does not have it. Or git ignores the brief file, so Accept would leave out what the agent
   * writes.
   */
  ignored?: true
}

export type BriefConfirmResult = { ok: true } | { ok: false; error: string }

export type BriefSnapshot = {
  root: string
  hostId: string
  /** False while git is in the middle of a merge, rebase or cherry-pick. The marks can still change. */
  settled: boolean
  /**
   * Git could not tell every file that it ignores, so `ignored` can be missing. No agent is asked until a later check
   * works.
   */
  ignoredUnknown?: true
  /** Keyed by node id and group id. */
  briefs: Record<string, NodeBrief>
  /** Ids from `briefs` whose cards say that the brief is out of date or missing. */
  marks: string[]
  /** Grows with every snapshot of one host, so a late one can be told from a newer one. */
  revision: number
  /** Lines for the console, such as brief files that were left alone. */
  notices: string[]
}

/** What is wrong with a line, or null when it can be shown. */
export function briefLineProblem(line: unknown): string | null {
  if (typeof line !== 'string' || line.trim().length === 0) {
    return 'needs a line of text'
  }
  if (/[\p{Cc}\u2028\u2029]/u.test(line)) {
    return 'must be a single line'
  }
  return [...line].length > BRIEF_LINE_LIMIT ? `is longer than ${BRIEF_LINE_LIMIT} characters` : null
}

function isNodeBrief(value: unknown): value is NodeBrief {
  if (!value || typeof value !== 'object') {
    return false
  }
  const brief = value as NodeBrief
  return (
    (BRIEF_STATUSES as readonly unknown[]).includes(brief.status) &&
    (brief.status === 'missing' ? brief.line === null : briefLineProblem(brief.line) === null) &&
    [brief.edited, brief.blocked, brief.ignored].every((flag) => flag === undefined || flag === true)
  )
}

export function isBriefSnapshot(value: unknown): value is BriefSnapshot {
  if (!value || typeof value !== 'object') {
    return false
  }
  const snapshot = value as BriefSnapshot
  return (
    typeof snapshot.root === 'string' &&
    snapshot.root.length > 0 &&
    typeof snapshot.hostId === 'string' &&
    snapshot.hostId.length > 0 &&
    typeof snapshot.settled === 'boolean' &&
    (snapshot.ignoredUnknown === undefined || snapshot.ignoredUnknown === true) &&
    !!snapshot.briefs &&
    typeof snapshot.briefs === 'object' &&
    !Array.isArray(snapshot.briefs) &&
    Object.values(snapshot.briefs).every(isNodeBrief) &&
    Array.isArray(snapshot.marks) &&
    snapshot.marks.every(
      (id) =>
        typeof id === 'string' && Object.hasOwn(snapshot.briefs, id) && snapshot.briefs[id]?.status !== 'current'
    ) &&
    Number.isInteger(snapshot.revision) &&
    snapshot.revision > 0 &&
    Array.isArray(snapshot.notices) &&
    snapshot.notices.every((notice) => typeof notice === 'string')
  )
}
