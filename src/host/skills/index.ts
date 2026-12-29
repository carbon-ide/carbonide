/** Adds the brief skills, and the pointers to them, to a project, and takes them out again. Never runs git to write. */
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  GIT_UNREADABLE,
  NEEDED_SKILL_FILES,
  approvalsOf,
  type SkillApproval,
  type SkillFileChange,
  type SkillFileRemoval,
  type SkillPaste,
  type SkillsResult,
  type SkillsState
} from '../../shared/skills'
import { BRIEFS_DIR } from '../briefs/format'
import {
  gitIgnoredPaths,
  gitLinkAsFile,
  gitRunsUseWorktree,
  gitTopFolder,
  type GitLink,
  type GitLinkAnswer,
  type IgnoredPaths
} from '../briefs/git'
import { checkFolders, readSmallFile } from '../briefs/store'
import { containedPath, readContainedFile } from '../contained-file'
import { canonicalRoot } from '../project-teardown'
import { RUN_SKIP_DIRS } from '../run-files'
import {
  AGENTS_FILE,
  OWNED_FILES,
  POINTER_BLOCK,
  RULE_FILE,
  SKILLS_VERSION,
  UPDATE_SKILL,
  addBlock,
  findBlock,
  plainEndings,
  removeBlock,
  statedVersion,
  type FoundBlock,
  type OwnedFile
} from './content'

const OVERRIDE_FILE = 'AGENTS.override.md'
const MAX_AGENTS_BYTES = 1024 * 1024
/** Codex reads no more than this of the project's instructions by default. */
const CODEX_MAX_BYTES = 32 * 1024
/** As many links in a row as Linux follows. */
const MAX_LINKS = 40
/** Stands for any brief when git is asked what it ignores. */
const BRIEF_PROBE = `${BRIEFS_DIR}/files/probe.ts.json`
const NEVER_EDITED =['claude.md', 'claude.local.md']

type Agents = {
  /** Below the project root. For a link this is the file it leads to. */
  path: string
  /** Every byte as one character. Null when there is no file, or when it was not read. Always the text of `textIn`. */
  text: string | null
  linked: boolean
  /** Why Carbonide leaves the file alone. */
  locked: string | null
  /** The file that has or can get the block. Null when there is none in the project. */
  textIn: string | null
}

type Owned = {
  file: OwnedFile
  /** `unknown` is a script with another text, and no update skill that could be read and tells its version. */
  found: 'missing' | 'present' | 'unknown' | 'refused'
  /** What is in the file, or null when it is missing or refused. */
  text: string | null
  version: number | null
  hash: string | null
  error: string
}

type Inspection = Omit<SkillsState, 'root' | 'folder' | 'version'> & {
  agents: Agents
  /** Why nothing may be added or removed. */
  refusal: string | null
  /** Why nothing may be added, although what is there may be removed. */
  addRefusal: string | null
}

const NEWER_PROJECT =
  'This project has brief skills from a newer Carbonide, so this version leaves them alone. Update Carbonide.'

const COPY_UNKNOWN =
  'Git could not tell whether the copy that an agent works in would have the brief skills. Check that git works here, then ask again.'

const runningLinks =new Map<string, Promise<GitLinkAnswer>>()
const runningIgnored = new Map<string, Promise<IgnoredPaths>>()

/** Joins the same question to git while that still runs, so checks do not pile up processes when git hangs. */
function joinRunning<T>(running: Map<string, Promise<T>>, key: string, ask: () => Promise<T>): Promise<T> {
  const found = running.get(key)
  if (found) {
    return found
  }
  const asked = ask().finally(() => running.delete(key))
  running.set(key, asked)
  return asked
}

/**
 * Tells when git records `AGENTS.md` as a link but has no links on disk here. The functions below need the answer.
 * They do not ask git themselves, so nothing can change between the caller's checks of the folder and their own work.
 */
export function agentsLinkInGit(folder: string): Promise<GitLinkAnswer> {
  return gitLinkAsFile(folder, AGENTS_FILE)
}

/** The same for a check, which writes nothing and so can take the answer that another check is waiting for. */
export function agentsLinkForCheck(folder: string): Promise<GitLinkAnswer> {
  return joinRunning(runningLinks, folder, () => agentsLinkInGit(folder))
}

/** Does not run git. `addIgnoredNotice` completes the answer. */
export function checkSkills(root: string, linkInGit: GitLinkAnswer): SkillsState {
  const folder = canonicalRoot(root)
  if (linkInGit === 'unknown') {
    const nothing = { offer: 'none' as const, changes: [], paste: null, agentsLocked: null, removals: [] }
    return { root, folder, version: SKILLS_VERSION, ...nothing, notices: [GIT_UNREADABLE], gitError: GIT_UNREADABLE }
  }
  const { agents, refusal, addRefusal, notices, ...state } = inspect(root, linkInGit)
  const absent = NEEDED_SKILL_FILES.filter(
    (path) => !existsSync(join(root, path)) && !state.changes.some((change) => change.path === path)
  )
  const askRefusal =
    absent.length === 0
      ? {}
      : { askRefusal: [`An agent needs ${absent.join(', ')} to write briefs, and Carbonide cannot add that.`, ...notices].join(' ') }
  return { root, folder, version: SKILLS_VERSION, ...state, notices, ...askRefusal }
}

/**
 * The full paths of the links on the way to the file, as an agent's copy has them, and of the file that they lead to. No
 * path has a link above it, so git can answer for each of them. Empty when there are no links.
 */
function linkedEntries(folder: string, path: string): string[] {
  const entries: string[] = []
  const names = path.split('/')
  let full = folder
  try {
    for (let name = names.shift(); name !== undefined; name = names.shift()) {
      const next = resolve(full, name)
      if (!lstatSync(next).isSymbolicLink()) {
        full = next
        continue
      }
      entries.push(next)
      const target = readlinkSync(next)
      if (!isOutside(folder, next) || isAbsolute(target) || entries.length > MAX_LINKS) {
        // A run makes each link in the project, and each absolute one, lead right to the real place, so the links after
        // it do not count. Other links in the repository stay as they are committed.
        full = realpathSync(next)
      } else {
        names.unshift(...target.split(sep === '/' ? '/' : /[\\/]/))
      }
    }
  } catch {
    // There is no such file.
    return []
  }
  return entries.length === 0 ? [] : [...entries, full]
}

/** Whether the path is not below `top`. Does not follow links. */
function isOutside(top: string, full: string): boolean {
  const path = relative(top, full)
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
}

/**
 * Why the copy that an agent works in would lack the skills, or lose the new briefs. Null when it would not. The second
 * argument is what git said about the needed files. It always has `failed` set for a project without git, where that is
 * no problem.
 */
async function copyRefusal(folder: string, { ignored, failed }: IgnoredPaths): Promise<string | null> {
  const lost = ignored
    .filter((path) => path === BRIEF_PROBE || NEEDED_SKILL_FILES.includes(path))
    .map((path) => (path === BRIEF_PROBE ? BRIEFS_DIR : path))
  const links = new Map(NEEDED_SKILL_FILES.map((path) => [path, linkedEntries(folder, path)]))
  const linked = [...new Set([...links.values()].flat())]
  if (lost.length === 0 && linked.length === 0 && !failed) {
    return null
  }
  const useWorktree = await gitRunsUseWorktree(folder)
  if (useWorktree === null) {
    return COPY_UNKNOWN
  }
  let top = folder
  if (useWorktree && linked.length > 0) {
    // A worktree has the whole repository, so a link to another folder of it still works there.
    const found = await gitTopFolder(folder)
    if (found === null) {
      return COPY_UNKNOWN
    }
    top = canonicalRoot(found)
  }
  const behindLink = (isLeftOut: (full: string) => boolean): string[] =>
    NEEDED_SKILL_FILES.filter((path) => links.get(path)?.some(isLeftOut))
  const left = behindLink((full) => isOutside(top, full))
  if (left.length > 0) {
    return `An agent needs ${left.join(', ')} to write briefs, but a link leads from there out of the project, and the copy that an agent works in leaves out such links. Put the files in the project instead of the link, then ask again.`
  }
  // No run copies what is in these folders now. A worktree has what is committed there, but that can be older, so one rule
  // counts for every kind of copy.
  const inToolFolder = behindLink((full) => relative(folder, full).split(sep).some((name) => RUN_SKIP_DIRS.has(name)))
  if (inToolFolder.length > 0) {
    return `An agent needs ${inToolFolder.join(', ')} to write briefs, but a link leads from there into a folder that belongs to a tool, such as node_modules, and the copy that an agent works in can lack the files in such folders. Put the files in the project instead of the link, then ask again.`
  }
  if (!useWorktree) {
    return null
  }
  let linksFailed = false
  if (linked.length > 0) {
    // Git does not look below a link, so it is asked about the link itself and about where the files really are.
    const answer = await gitIgnoredPaths(top, linked.map((full) => relative(top, full).replaceAll(sep, '/')))
    lost.push(...answer.ignored.map((path) => relative(folder, join(top, path)).replaceAll(sep, '/')))
    linksFailed = answer.failed
  }
  if (lost.length > 0) {
    // A needed file can be a link itself, and then it is in both answers.
    return `Git ignores ${[...new Set(lost)].join(', ')}, so the skills or the new briefs would be missing in the copy of the project that an agent works in, or lost when you accept. Change the git ignore rules first, then ask again.`
  }
  return failed || linksFailed ? COPY_UNKNOWN : null
}

/**
 * Completes the state with what needs git: a notice about ignored files, and the reason why agents cannot write briefs.
 * Asks git in the folder that was checked, also when the project path leads to another one by now.
 */
export async function addIgnoredNotice(state: SkillsState): Promise<SkillsState> {
  const { folder, removals, changes, notices } = state
  if (state.gitError) {
    return state
  }
  const texts = new Set([...removals, ...changes].map(({ path }) => path))
  const paths = [...new Set([...texts, ...NEEDED_SKILL_FILES, BRIEF_PROBE])]
  const key = JSON.stringify([folder, ...paths])
  const answer = await joinRunning(runningIgnored, key, () => gitIgnoredPaths(folder, paths))
  const ignoredTexts = answer.ignored.filter((path) => texts.has(path))
  const result =
    ignoredTexts.length === 0
      ? state
      : {
          ...state,
          notices: [
            ...notices,
            `Git ignores ${ignoredTexts.join(', ')}, so teammates and isolated agent runs will not get this text.`
          ]
        }
  if (state.askRefusal) {
    return result
  }
  const askRefusal = await copyRefusal(folder, answer)
  return askRefusal === null ? result : { ...result, askRefusal }
}

/** Whether the user saw exactly these changes, for files that are still what they were then. */
function isApproved(changes: readonly SkillApproval[], approved: readonly SkillApproval[]): boolean {
  return JSON.stringify(approvalsOf(changes)) === JSON.stringify(approvalsOf(approved))
}

/** Writes what is missing or older, but only if that is exactly what the user approved. */
export function addSkills(root: string, approved: readonly SkillApproval[], linkInGit: GitLinkAnswer): SkillsResult {
  if (linkInGit === 'unknown') {
    return { ok: false, changed: [], error: GIT_UNREADABLE }
  }
  const { agents, changes, refusal, addRefusal } = inspect(root, linkInGit)
  const changed: string[] = []
  const refused = refusal ?? addRefusal
  if (refused) {
    return { ok: false, changed, error: refused }
  }
  if (!isApproved(changes, approved)) {
    return { ok: false, changed, error: 'The files changed in the meantime, so nothing was added. Look at them again.' }
  }
  for (const { path, text, hash } of changes) {
    try {
      if (path === agents.path) {
        replaceFile(root, path, hash, Buffer.from(addBlock(agents.text, text), 'latin1'))
      } else {
        replaceFile(root, path, hash, text)
      }
      changed.push(path)
    } catch (error) {
      const done = changed.length > 0 ? `These were added: ${changed.join(', ')}.` : 'Nothing was added.'
      return { ok: false, changed, error: `${path} could not be written: ${reasonOf(error)}. ${done}` }
    }
  }
  return { ok: true, changed }
}

/** Takes out the block and the files that belong to Carbonide, if the user approved exactly that. The briefs stay. */
export function removeSkills(root: string, approved: readonly SkillApproval[], linkInGit: GitLinkAnswer): SkillsResult {
  if (linkInGit === 'unknown') {
    return { ok: false, changed: [], error: GIT_UNREADABLE }
  }
  const { agents, removals, refusal } = inspect(root, linkInGit)
  const changed: string[] = []
  if (refusal) {
    return { ok: false, changed, error: refusal }
  }
  if (!isApproved(removals, approved)) {
    return { ok: false, changed, error: 'The files changed in the meantime, so nothing was removed. Look at them again.' }
  }
  for (const { path, action, hash } of removals) {
    try {
      if (action === 'edit') {
        replaceFile(root, path, hash, Buffer.from(removeBlock(agents.text ?? '') ?? '', 'latin1'))
      } else {
        const full = insidePath(root, path)
        expectUnchanged(root, full, hash)
        rmSync(full)
        removeEmptyFolders(root, dirname(path))
      }
      changed.push(path)
    } catch (error) {
      const done = changed.length > 0 ? `These were removed: ${changed.join(', ')}.` : 'Nothing was removed.'
      return { ok: false, changed, error: `${path} could not be removed: ${reasonOf(error)}. ${done}` }
    }
  }
  return { ok: true, changed }
}

// What is there

function inspect(root: string, linkInGit: GitLink | null): Inspection {
  const agents = readAgents(root, linkInGit)
  const block = findBlock(agents.text ?? '')
  const damaged = block.status === 'damaged' ? 'its Carbonide markers are damaged, so delete what is left of them first' : null
  const reason = agents.locked ?? damaged
  const agentsLocked = reason === null ? null : { reason, textIn: agents.textIn }
  const owned = readAllOwned(root)
  const removals = [...agentsRemoval(agents, block), ...ownedRemovals(owned)]

  const notices = owned
    .filter(({ found }) => found === 'refused')
    .map(({ file, error }) => `Carbonide leaves ${file.path} alone: ${error}.`)
  const result: Inspection = {
    agents,
    agentsLocked,
    refusal: null,
    addRefusal: null,
    removals,
    notices,
    paste: null,
    changes: [],
    offer: 'none'
  }

  const own = ownFileBehindAgents(root, linkInGit)
  if (own !== null) {
    // The block and the file would be written to the same place, and one would destroy the other.
    const refusal = `${AGENTS_FILE} is a link to ${own}, which is one of Carbonide's own files, so Carbonide adds and removes nothing. Change the link first.`
    return { ...result, refusal, removals: [], notices: [refusal] }
  }

  const versions = owned.flatMap(({ version }) => version ?? [])
  const newest = Math.max(0, ...versions, versionOf(block))
  if (newest > SKILLS_VERSION) {
    notices.push(NEWER_PROJECT)
    return { ...result, refusal: NEWER_PROJECT, removals: [] }
  }

  const changes = ownedChanges(owned)
  // A pointer must not lead to a skill that Carbonide cannot write.
  if (owned.some(({ file, found }) => found === 'refused' && file.path !== RULE_FILE)) {
    return result
  }

  const upToDate = block.status === 'found' && block.version === SKILLS_VERSION
  let paste: SkillPaste | null = null
  if (!upToDate && agentsLocked?.textIn) {
    paste = { path: agentsLocked.textIn, reason: agentsLocked.reason, text: POINTER_BLOCK }
  } else if (!upToDate && agentsLocked) {
    notices.push(`Carbonide leaves ${AGENTS_FILE} alone, because ${agentsLocked.reason}.`)
  } else if (!upToDate) {
    if (addBlock(agents.text, POINTER_BLOCK).length > MAX_AGENTS_BYTES) {
      // Carbonide could not read the file afterwards, so Remove would leave the block in it.
      const addRefusal = `${agents.path} would be larger than 1 MiB with the text of Carbonide, and Carbonide could not read it again to remove that text. So nothing is added. Make the file smaller first.`
      return { ...result, addRefusal, notices: [...notices, addRefusal] }
    }
    const action = agents.text === null ? 'create' : 'edit'
    const older = block.status === 'found'
    changes.push({ path: agents.path, action, hash: hashOf(agents.text), older, text: POINTER_BLOCK })
  }

  const used = removals.length > 0 || changes.length > 0
  if (used && isThere(join(root, OVERRIDE_FILE))) {
    notices.push(`Codex reads ${OVERRIDE_FILE} instead of ${AGENTS_FILE}, so it will not see this text there.`)
  } else if (used && !agentsLocked &&blockEnd(agents.text) > CODEX_MAX_BYTES) {
    notices.push(`${agents.path} is longer than the 32 KiB that Codex reads by default, so Codex will not see all of this text.`)
  }

  const offer = changes.length === 0 ? 'none' : changes.some(({ older }) => older) ? 'update' : 'add'
  return { ...result, paste, changes, offer }
}

function versionOf(block: FoundBlock): number {
  return block.status === 'found' ? block.version : 0
}

/** The text has every byte as one character. */
function hashOf(text: string | null): string | null {
  return text === null ? null : createHash('sha256').update(text, 'latin1').digest('hex')
}

/** The pointers come before the skills, so none is left that leads to a skill that is gone. */
function agentsRemoval({ path, text, linked, locked }: Agents, block: FoundBlock): SkillFileRemoval[] {
  if (block.status !== 'found' || locked || text === null) {
    return []
  }
  // A link must not be left without its file.
  const action = linked || removeBlock(text) !== null ? 'edit' : 'delete'
  const differs = plainEndings(text.slice(block.start, block.end)) !== POINTER_BLOCK
  return [{ path, action, hash: hashOf(text), differs }]
}

/**
 * The rule comes first, because it is a pointer. The update skill goes last, because its version tells that the script
 * is Carbonide's own. So a removal that failed at the script can be done again.
 */
function ownedRemovals(owned: readonly Owned[]): SkillFileRemoval[] {
  const present = owned.filter(({ found }) => found === 'present').reverse()
  const isLast = ({ file }: Owned): boolean => file.path === UPDATE_SKILL
  return [...present.filter((entry) => !isLast(entry)), ...present.filter(isLast)].map((entry) => ({
    path: entry.file.path,
    action: 'delete',
    hash: entry.hash,
    differs: differsFromOwn(entry)
  }))
}

function ownedChanges(owned: readonly Owned[]): SkillFileChange[] {
  // The script has no version of its own. It belongs to the update skill, whatever the other files say.
  const skillIsOlder = owned.some(({ file, version }) => file.path === UPDATE_SKILL && isOlder(version))
  return owned.flatMap(({ file, found, version, hash }): SkillFileChange[] => {
    const change = { path: file.path, hash, text: file.text }
    if (found === 'missing') {
      return [{ ...change, action: 'create', older: false }]
    }
    if (found === 'unknown') {
      return [{ ...change, action: 'overwrite', older: false }]
    }
    const older = file.versionOf ? isOlder(version) : skillIsOlder
    return found === 'present' && older ? [{ ...change, action: 'overwrite', older }] : []
  })
}

function isOlder(version: number | null): boolean {
  return version !== null && version < SKILLS_VERSION
}

function readAllOwned(root: string): Owned[] {
  const all = OWNED_FILES.map((file) => readOwned(root, file))
  const skill = all.find(({ file }) => file.path === UPDATE_SKILL)?.text ?? null
  if (skill !== null && statedVersion(skill) !== null) {
    return all
  }
  // Without the version in the skill, only its text tells whether the script is Carbonide's own.
  return all.map((owned): Owned => {
    return !owned.file.versionOf && differsFromOwn(owned) ? { ...owned, found: 'unknown' } : owned
  })
}

/** Git can check out the same text with other line endings. */
function differsFromOwn({ file, text }: Owned): boolean {
  return text !== null && plainEndings(text) !== file.text
}

function readOwned(root: string, file: OwnedFile): Owned {
  const nothing = { file, text: null, version: null, hash: null }
  const refused = (error: string): Owned => ({ ...nothing, found: 'refused', error })
  const folder = checkFolders(root, dirname(file.path).split('/'))
  if (folder.status === 'refused') {
    return refused(`${folder.path} ${folder.error}`)
  }
  // The hash is for the bytes of the file, and not all of them have to be UTF-8.
  const read = readSmallFile(join(root, file.path), 'latin1')
  if (!read.ok) {
    return refused(`it ${read.error}`)
  }
  if (read.text === null) {
    return { ...nothing, found: 'missing', error: '' }
  }
  const text = Buffer.from(read.text, 'latin1').toString('utf8')
  return { file, found: 'present', text, version: file.versionOf?.(text) ?? null, hash: hashOf(read.text), error: '' }
}

function readAgents(root: string, linkInGit: GitLink | null): Agents {
  const full = join(root, AGENTS_FILE)
  if (linkInGit && !lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return lockedByGit(root, linkInGit)
  }
  const textIn = AGENTS_FILE
  const locked = (reason: string, linked = false): Agents => ({ path: AGENTS_FILE, text: null, linked, locked: reason, textIn })
  let path = AGENTS_FILE
  let linked = false
  try {
    linked = lstatSync(full).isSymbolicLink()
    if (linked) {
      const target = containedPath(root, full)
      if (!target) {
        return locked('it is a link to a file outside the project', true)
      }
      // Only Windows separates folders with a backslash. Elsewhere it belongs to the name of a file.
      path = relative(realpathSync(root), target).replaceAll(sep, '/')
    }
  } catch (error) {
    if (!linked && isMissing(error)) {
      return { path, text: null, linked, locked: null, textIn }
    }
    return locked(linked ? 'it is a link to a file that cannot be found' : 'it could not be read', linked)
  }
  const read = readContainedFile(root, full, { maxBytes: MAX_AGENTS_BYTES, encoding: 'latin1' })
  if (read.status !== 'ok') {
    return locked(read.status === 'too-large' ? 'it is too large' : 'it could not be read', linked)
  }
  if (read.text.includes('\0')) {
    return locked('it is not plain text', linked)
  }
  const names = path.toLowerCase().split('/')
  if (NEVER_EDITED.includes(names.at(-1) ?? '') || names.includes('.git') || names.includes('node_modules')) {
    return { path, text: read.text, linked, locked: `it is a link to ${path}, which Carbonide never changes`, textIn }
  }
  return { path, text: read.text, linked, locked: null, textIn }
}

/** The file of Carbonide that `AGENTS.md` is a link to, on disk or in git, also when that file is missing. */
function ownFileBehindAgents(root: string, linkInGit: GitLink | null): string | null {
  const onDisk = lstatSync(join(root, AGENTS_FILE), { throwIfNoEntry: false })?.isSymbolicLink()
  const start = onDisk ? AGENTS_FILE : linkInGit?.target
  const end = start ? linkEnd(root, start)?.toLowerCase() : undefined
  // Some disks ignore case, and there a link in other case leads to the same file.
  return OWNED_FILES.find(({ path }) => path.toLowerCase() === end)?.path ?? null
}

/** Where the path leads, below the project root. The file there can be missing. Null when that cannot be told. */
function linkEnd(root: string, path: string): string | null {
  try {
    const top = realpathSync(root)
    let full = join(top, path)
    for (let turn = 0; turn < MAX_LINKS && lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink(); turn += 1) {
      full = resolve(realpathSync(dirname(full)), readlinkSync(full))
    }
    let existing = full
    while (!isThere(existing) && dirname(existing) !== existing) {
      existing = dirname(existing)
    }
    // A folder on the way can be a link too.
    return relative(top, join(realpathSync(existing), relative(existing, full))).replaceAll(sep, '/')
  } catch {
    return null
  }
}

/** Git would commit any text in `AGENTS.md` as the target of the link, so the block belongs where the link leads. */
function lockedByGit(root: string, { target }: GitLink): Agents {
  const read =
    target === null ? null : readContainedFile(root, join(root, target), { maxBytes: MAX_AGENTS_BYTES, encoding: 'latin1' })
  const textIn = read?.status === 'ok' || read?.status === 'too-large' ? target : null
  const text = read?.status === 'ok' ? read.text : null
  const link = textIn === null ? 'a link' : `a link to ${textIn}`
  let locked = `git records it as ${link}, and in this checkout any text in it would become the target of that link`
  if (findBlock(text ?? '').status === 'damaged') {
    locked += `. The Carbonide markers in ${textIn} are damaged, so delete what is left of them first`
  }
  return { path: AGENTS_FILE, text, linked: false, locked, textIn }
}

/** Where the block ends in AGENTS.md, in bytes, once it is added. */
function blockEnd(text: string | null): number {
  const block = findBlock(addBlock(text, POINTER_BLOCK))
  return block.status === 'found' ? block.end : 0
}

// Files

/**
 * The full path of a file that is written or removed. Throws when it leads out of the project, also through a link, and
 * when the project is gone.
 */
function insidePath(root: string, path: string): string {
  const top = resolve(root)
  const full = join(top, path)
  let existing = full
  // The root can be gone too. On Windows its drive can be gone with it, and then no folder above it exists either.
  while (existing !== top && !isThere(existing)) {
    existing = dirname(existing)
  }
  if (existing === top) {
    // Throws when it is not there.
    statSync(top)
  } else if (!containedPath(top, existing)) {
    throw new Error('it leads out of the project')
  }
  return full
}

/**
 * Throws when the file is not the one that the user approved, because an editor or git can change it during the work.
 * No file system call ties this to the write on all platforms, so the caller must write or delete right after it.
 */
function expectUnchanged(root: string, full: string, approved: string | null): void {
  const read = readContainedFile(root, full, { maxBytes: MAX_AGENTS_BYTES, refuseLink: true, encoding: 'latin1' })
  // A link to nothing also reads as a missing file.
  const same = read.status === 'ok' ? hashOf(read.text) === approved : approved === null && !isThere(full)
  if (!same) {
    throw new Error('it changed in the meantime, so it and the files after it were left alone')
  }
}

/**
 * Writes a new file next to the old one and swaps them, so a failed write leaves the old one or nothing. `approved` is
 * the hash of the old one, or null when there must be none.
 */
function replaceFile(root: string, path: string, approved: string | null, content: string | Buffer): void {
  const full = insidePath(root, path)
  const temp = `${full}.${process.pid}.${randomUUID()}.tmp`
  const made: string[] = []
  try {
    makeFolders(root, dirname(path), made)
    const old = statSync(full, { throwIfNoEntry: false })
    if (old) {
      // Swapping would get around a file that is write-protected.
      accessSync(full, constants.W_OK)
    }
    // Created with the old mode, so nobody can read the copy who could not read the file. The umask can take bits away.
    writeFileSync(temp, content, { flag: 'wx', mode: old ? old.mode & 0o777 : 0o666 })
    if (old) {
      try {
        chmodSync(temp, old.mode)
      } catch {
        // Keep the content even if this disk cannot store the mode.
      }
    }
    expectUnchanged(root, full, approved)
    renameSync(temp, full)
  } catch (error) {
    rmSync(temp, { force: true })
    removeWhileEmpty(made.reverse())
    throw error
  }
}

/** Never makes the project root, also when it is gone since the path was checked. */
function makeFolders(root: string, folder: string, made: string[]): void {
  if (folder === '.') {
    return
  }
  let full = root
  for (const name of folder.split('/')) {
    full = join(full, name)
    if (!isThere(full)) {
      mkdirSync(full)
      made.push(full)
    }
  }
}

/** Goes up from `folder` to the project root. */
function removeEmptyFolders(root: string, folder: string): void {
  const folders: string[] = []
  for (let path = folder; path !== '.'; path = dirname(path)) {
    folders.push(join(root, path))
  }
  removeWhileEmpty(folders)
}

/** The deepest folder comes first. */
function removeWhileEmpty(folders: readonly string[]): void {
  for (const folder of folders) {
    try {
      rmdirSync(folder)
    } catch {
      // Something else is in it.
      return
    }
  }
}

function isThere(full: string): boolean {
  return lstatSync(full, { throwIfNoEntry: false }) !== undefined
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/** Node adds the path, and here that can be the name of the temporary file. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message.replace(/, \w+ '.*$/s, '') : 'unknown error'
}
