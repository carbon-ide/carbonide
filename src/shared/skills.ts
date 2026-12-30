/** Messages about the brief skills that Carbonide can add to the opened project. */

/** The files that belong to Carbonide alone. `AGENTS.md` is not one of them, because it can have other text. */
export const SKILL_PATHS = {
  script: '.carbon/skills/update/scripts/briefs.mjs',
  update: '.carbon/skills/update/SKILL.md',
  initialize: '.carbon/skills/initialize/SKILL.md',
  rule: '.claude/rules/carbonide-briefs.md'
} as const

/** The files that an agent needs to write briefs. */
export const NEEDED_SKILL_FILES: readonly string[] = [SKILL_PATHS.initialize, SKILL_PATHS.update, SKILL_PATHS.script]

/** `edit` changes only Carbonide's block in a file that can have other text. The others are for the whole file. */
const SKILL_ACTIONS = ['create', 'overwrite', 'edit', 'delete'] as const

/** One change as the user saw it. Add and Remove send the list back, and the host works only if it is still the same. */
export type SkillApproval = {
  /** Below the project root. For a linked `AGENTS.md` this is the file it leads to. */
  path: string
  action: (typeof SKILL_ACTIONS)[number]
  /** The SHA-256 of the file as it is now, or null when it is missing. */
  hash: string | null
}

export type SkillFileChange = SkillApproval & {
  /** Whether this replaces Carbonide's own older text. */
  older: boolean
  /** Exactly what is written. For `AGENTS.md` this is only the marked block. */
  text: string
}

export type SkillFileRemoval = SkillApproval & {
  /** Whether the file, or the block, has another text than the one that this version of Carbonide adds. */
  differs: boolean
}

/** The text that the user can paste into the file at `path`, and why Carbonide does not change `AGENTS.md`. */
export type SkillPaste = { path: string; reason: string; text: string }

export type AgentsLocked = {
  reason: string
  /** The file that has or can get the text. Null when there is none in the project. */
  textIn: string | null
}

export type SkillsState = {
  root: string
  /** The folder that `root` led to when the files were read. `root` can be a link that is changed later. */
  folder: string
  /** The version of the skills in this Carbonide. */
  version: number
  offer: 'add' | 'update' | 'none'
  changes: SkillFileChange[]
  paste: SkillPaste | null
  /** Why `AGENTS.md` is left alone, also when its text is up to date. */
  agentsLocked: AgentsLocked | null
  /** The files that Remove deletes or takes the block out of, in that order. */
  removals: SkillFileRemoval[]
  /** What keeps an agent from seeing the text, and what Carbonide leaves alone. */
  notices: string[]
  /** Set when git could not be read. Add and Remove are both refused for this reason, and nothing is offered. */
  gitError?: string
  /** Why an agent cannot write briefs for this project, also after everything in `changes` was added. */
  askRefusal?: string
}

/** The `gitError` of a check, and the error of Add and Remove, when git could not be read. */
export const GIT_UNREADABLE =
  'Carbonide could not read git for this project, so it changes nothing. Check that git works here and try again.'

/** Why there is no answer about the files of the open project. */
export type SkillsRefusal = { error: string }

/** The error when the host did not answer a check. */
export const SKILLS_CHECK_FAILED = 'The brief skills could not be checked.'

/** `ask` is false once the user said "Not now". */
export type SkillsCheck = SkillsState & { ask: boolean }

/** `changed` names the files that were written or removed, also when a later one failed. */
export type SkillsResult = { ok: true; changed: string[] } | { ok: false; changed: string[]; error: string }

export type SkillsApi = {
  /** Null when that project is not open. */
  check: (root: string) => Promise<SkillsCheck | SkillsRefusal | null>
  /** Works only in the `folder` the user was asked about, and only if `changes` is still what there is to do. */
  add: (root: string, folder: string, changes: SkillApproval[]) => Promise<SkillsResult>
  /** Has the same limits as `add`. */
  remove: (root: string, folder: string, changes: SkillApproval[]) => Promise<SkillsResult>
  /** Remembers the answer for the `folder` the user was asked about, and for this version of the skills. */
  notNow: (folder: string, version: number) => Promise<void>
}

export type SkillsHostRequest =
  | { type: 'skills.check'; root: string }
  | { type: 'skills.add' | 'skills.remove'; root: string; folder: string; changes: SkillApproval[] }

/** Only what the user approves, without the texts. */
export function approvalsOf(changes: readonly SkillApproval[]): SkillApproval[] {
  return changes.map(({ path, action, hash }) => ({ path, action, hash }))
}

export function isSkillApprovals(value: unknown): value is SkillApproval[] {
  return (
    Array.isArray(value) &&
    value.every((change: Partial<SkillApproval> | null) => {
      const { path, action, hash } = change ?? {}
      return (
        typeof path === 'string' &&
        SKILL_ACTIONS.some((known) => known === action) &&
        (hash === null || typeof hash === 'string')
      )
    })
  )
}

export function isSkillsHostRequest(value: unknown): value is SkillsHostRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as SkillsHostRequest
  return (
    typeof request.root === 'string' &&
    request.root.length > 0 &&
    (request.type === 'skills.check' ||
      ((request.type === 'skills.add' || request.type === 'skills.remove') &&
        typeof request.folder === 'string' &&
        isSkillApprovals(request.changes)))
  )
}
