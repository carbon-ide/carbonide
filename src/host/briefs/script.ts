/**
 * The script that coding agents run to read and write briefs. `npm run build:skills` bundles it to
 * `.carbon/skills/update/scripts/briefs.mjs`, so everything it imports must work in plain Node.
 */
import { lstatSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCode, shouldSkipDirectory } from '../graph/discover'
import {
  BRIEFS_DIR,
  CARBON_DIR,
  applyDrafts,
  briefPath,
  briefStatus,
  copyDoc,
  fileInputHash,
  groupInputHash,
  isEmptyDoc,
  isHumanBrief,
  targetName,
  type AppliedDrafts,
  type Brief,
  type BriefDrafts,
  type BriefTarget
} from './format'
import { checkGitBusy, findGitDir, waitForIndexLock } from './git'
import { declaresSymbol } from './names'
import { checkFolders, readBriefDoc, updateBriefDoc, type UpdateResult } from './store'

const USAGE = `Usage:
  node briefs.mjs status <files>       List the version and saved briefs of source files.
  node briefs.mjs write <draft.json>   Check a draft, save its briefs, and delete the draft.
Write source paths from the project root, and put them in quotes.`

const SCRIPT_FOLDER = `${CARBON_DIR}/skills/update/scripts`

type Source = { ok: true; hash: string; text: string } | { ok: false; error: string }

type Job = {
  target: BriefTarget
  drafts: BriefDrafts
  inputHash: string
  hasSymbol: (symbol: string) => boolean
}

class Refused extends Error {
  constructor(readonly problems: readonly string[]) {
    super(problems.join('\n'))
  }
}

async function main(args: readonly string[]): Promise<void> {
  const [command, ...rest] = args
  if (command === 'status' && rest.length > 0) {
    status(findRoot(), rest)
  } else if (command === 'write' && rest.length === 1 && rest[0]) {
    await write(findRoot(), rest[0])
  } else {
    throw new Refused([USAGE])
  }
}

// Commands

function status(root: string, paths: readonly string[]): void {
  for (const path of new Set(paths.map((name) => fromCommandLine(root, name)))) {
    const source = readSource(root, path)
    const read = readBriefDoc(root, { kind: 'file', path })
    if (!source.ok || !read.ok) {
      fail(!source.ok ? source.error : read.ok ? '' : read.error)
      continue
    }
    print(`${path}: version ${source.hash}`)
    if (!read.doc || isEmptyDoc(read.doc)) {
      print(`${path}: no saved briefs`)
      continue
    }
    const { brief, symbols } = read.doc
    if (brief) {
      print(`${path}: ${describeBrief(brief, source.hash)}`)
    }
    for (const [symbol, saved] of symbols) {
      print(`${path} ${symbol}: ${describeBrief(saved, source.hash)}`)
    }
  }
}

function describeBrief(brief: Brief, inputHash: string): string {
  const state = briefStatus(brief, inputHash) === 'current' ? 'current' : 'out of date'
  return `${isHumanBrief(brief) ? 'edited by a person, ' : ''}${state} - ${brief.line}`
}

async function write(root: string, draftPath: string): Promise<void> {
  const { jobs, problems } = readJobs(root, parseDraft(draftPath))
  for (const job of jobs) {
    const { applied, result } = save(root, job, true)
    if (!applied.ok) {
      const file = job.target.kind === 'file' ? `${job.target.path}: ` : ''
      problems.push(...applied.errors.map((error) => `${file}${error}`))
    } else if (!result.ok) {
      problems.push(result.error)
    }
  }
  if (problems.length > 0) {
    throw new Refused(['Nothing was saved. Fix these entries:', ...problems])
  }

  await refuseWhileGitIsBusy(root)

  // The lines describe the code from the start, so an edit since then would get the wrong hash.
  const changed = jobs.flatMap(({ target, inputHash }) => {
    if (target.kind === 'group') {
      return []
    }
    const source = readSource(root, target.path)
    return source.ok && source.hash === inputHash ? [] : [`${target.path} changed while its briefs were checked.`]
  })
  if (changed.length > 0) {
    throw new Refused(['Nothing was saved. Read the code again, then run this again:', ...changed])
  }

  let allSaved = true
  for (const job of jobs) {
    const { applied, result } = save(root, job)
    const file = `${BRIEFS_DIR}/${briefPath(job.target)}`
    if (!result.ok || !applied.ok) {
      fail(result.ok ? `${file} changed while it was saved. Run this again.` : result.error)
      allSaved = false
      continue
    }
    print(`${result.changed ? 'Saved' : 'Already up to date:'} ${file}`)
    for (const name of applied.kept) {
      const place = name === targetName(job.target) ? name : `${targetName(job.target)} ${name}`
      print(`Kept ${place}: a person edited this line, so it was not replaced. If it still holds, confirm it.`)
    }
  }
  if (allSaved) {
    deleteDraft(draftPath)
  }
}

/** A changed brief file can stop git from continuing a merge or rebase, so the app does not write then either. */
async function refuseWhileGitIsBusy(root: string): Promise<void> {
  const gitDir = await findGitDir(root)
  if (!gitDir) {
    return
  }
  await waitForIndexLock(gitDir)
  const { busy, updating } = await checkGitBusy(root, gitDir)
  if (busy) {
    const reason = updating
      ? 'A git operation, such as a merge or rebase, is not finished.'
      : 'Git could not check the project for conflicts.'
    throw new Refused([`Nothing was saved. ${reason}`])
  }
}

/** Agents often may run only this script, so it cleans up for them. The briefs are saved either way. */
function deleteDraft(path: string): void {
  try {
    rmSync(path)
  } catch {
    print(`The draft ${path} could not be deleted. The briefs are saved.`)
  }
}

function save(root: string, job: Job, dryRun = false): { applied: AppliedDrafts; result: UpdateResult } {
  let applied: AppliedDrafts = { ok: true, doc: copyDoc(null), kept: [] }
  const result = updateBriefDoc(
    root,
    job.target,
    (current) => {
      applied = applyDrafts(current, job.target, job.inputHash, job.drafts, job.hasSymbol)
      return applied.ok ? applied.doc : copyDoc(current)
    },
    dryRun
  )
  return { applied, result }
}

// Drafts

function parseDraft(path: string): Record<string, unknown> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new Refused([`Nothing was saved. The draft ${path} could not be read.`])
  }
  let value: unknown
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error'
    throw new Refused([`Nothing was saved. The draft is not valid JSON: ${reason}`])
  }
  const unknown = isRecord(value) ? unknownKeys(value, ['files', 'groups']) : []
  if (!isRecord(value) || unknown.length > 0) {
    const extra = unknown.length > 0 ? `, not ${unknown.join(', ')}` : ''
    throw new Refused([`Nothing was saved. The draft must be an object with only files and groups${extra}.`])
  }
  return value
}

function readJobs(root: string, draft: Record<string, unknown>): { jobs: Job[]; problems: string[] } {
  const problems: string[] = []
  const jobs: Job[] = []
  for (const [path, entry] of entriesOf(draft.files, 'files', problems)) {
    const source = readSource(root, path)
    const problem = source.ok
      ? (entryProblem(entry, ['version', 'brief', 'symbols']) ?? versionProblem(entry, source.hash))
      : source.error
    if (problem !== null || !source.ok) {
      problems.push(source.ok ? `${path}: ${problem}` : source.error)
      continue
    }
    const { version: _version, ...drafts } = entry as BriefDrafts & { version?: string }
    const hasSymbol = (symbol: string): boolean => isCode(path) && declaresSymbol(source.text, symbol)
    jobs.push({ target: { kind: 'file', path }, drafts, inputHash: source.hash, hasSymbol })
  }
  for (const [id, entry] of entriesOf(draft.groups, 'groups', problems)) {
    const problem = /^(?:cap|feat):./s.test(id)
      ? (entryProblem(entry, ['brief', 'members']) ?? membersProblem(root, entry))
      : 'is not a capability or feature that Carbonide names.'
    if (problem !== null) {
      problems.push(`${id}: ${problem}`)
      continue
    }
    const { members, ...drafts } = entry as BriefDrafts & { members: string[] }
    jobs.push({ target: { kind: 'group', id }, drafts, inputHash: groupInputHash(members), hasSymbol: () => false })
  }
  if (problems.length === 0 && jobs.length === 0) {
    problems.push('The draft names no files or groups.')
  }
  return { jobs, problems }
}

function entriesOf(value: unknown, name: string, problems: string[]): Array<[string, unknown]> {
  if (value === undefined) {
    return []
  }
  if (!isRecord(value)) {
    problems.push(`The draft's ${name} must be an object.`)
    return []
  }
  return Object.entries(value)
}

function entryProblem(entry: unknown, allowed: readonly string[]): string | null {
  if (!isRecord(entry)) {
    return `must be an object with ${allowed.join(' and ')}.`
  }
  const unknown = unknownKeys(entry, allowed)
  if (unknown.length > 0) {
    return `has fields that drafts do not use: ${unknown.join(', ')}.`
  }
  const symbols = isRecord(entry.symbols) ? Object.keys(entry.symbols).length : entry.symbols
  return entry.brief === undefined && !symbols ? 'has no briefs.' : null
}

/** The version is what `status` printed before the agent read the code, so any edit since then shows. */
function versionProblem(entry: unknown, hash: string): string | null {
  const version = isRecord(entry) ? entry.version : undefined
  return version === undefined || version === hash
    ? null
    : 'is not at the version in the draft. Run status, read the code again, and correct the lines.'
}

function membersProblem(root: string, entry: unknown): string | null {
  const members = isRecord(entry) ? entry.members : undefined
  if (!Array.isArray(members) || members.length === 0 || !members.every((path) => typeof path === 'string')) {
    return "needs the members from Carbonide's request."
  }
  for (const path of members as string[]) {
    const source = readSource(root, path)
    if (!source.ok) {
      return `has a member that cannot be used. ${source.error}`
    }
  }
  return null
}

function unknownKeys(value: object, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Files

/** The project of this copy of the script, unless it is run from another checkout, such as a worktree. */
function findRoot(): string {
  const cwd = process.cwd()
  const checkout = nearest(cwd, '.git')
  const own = ownRoot()
  if (own && (checkout === null || checkout === nearest(own, '.git'))) {
    return own
  }
  const found = nearest(cwd, CARBON_DIR, checkout)
  if (!found) {
    throw new Refused([`No ${CARBON_DIR} folder was found from ${cwd} up. Run this inside the project.`])
  }
  return found
}

function ownRoot(): string | null {
  const folder = dirname(fileURLToPath(import.meta.url))
  const root = resolve(folder, '../../../..')
  return relative(root, folder).replace(/\\/g, '/') === SCRIPT_FOLDER ? root : null
}

/** The closest folder from `start` up that holds `name`. Looks no higher than `top`. */
function nearest(start: string, name: string, top: string | null = null): string | null {
  for (let folder = start; ; folder = dirname(folder)) {
    if (lstatSync(join(folder, name), { throwIfNoEntry: false })) {
      return folder
    }
    if (folder === top || folder === dirname(folder)) {
      return null
    }
  }
}

function fromCommandLine(root: string, name: string): string {
  const path = process.platform === 'win32' ? name.replace(/\\/g, '/') : name
  const base = `${process.platform === 'win32' ? root.replace(/\\/g, '/') : root}/`
  return path.startsWith(base) ? path.slice(base.length) : path.replace(/^\.\//, '')
}

function readSource(root: string, path: string): Source {
  if (!briefPath({ kind: 'file', path })) {
    return { ok: false, error: `${path} is not a path inside the project.` }
  }
  const names = path.split('/')
  const folders = names.slice(0, -1)
  const skipped = folders.some((name, depth) => shouldSkipDirectory(name, depth === 0))
  if (skipped || names.some((name) => name.startsWith('.env'))) {
    return { ok: false, error: `${path} is not a source file that Carbonide shows.` }
  }
  const folder = checkFolders(root, folders)
  if (folder.status === 'refused') {
    return { ok: false, error: `${path} cannot be used, because ${folder.path} ${folder.error}.` }
  }
  const full = join(root, path)
  try {
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat) {
      return { ok: false, error: `${path} does not exist in ${root}.` }
    }
    if (!stat.isFile()) {
      return { ok: false, error: `${path} ${stat.isSymbolicLink() ? 'is a symlink' : 'is not a file'}.` }
    }
    const bytes = readFileSync(full)
    return { ok: true, hash: fileInputHash(bytes), text: bytes.toString('utf8') }
  } catch {
    return { ok: false, error: `${path} could not be read.` }
  }
}

// Output

/** Names come from files, so a line break in one must not start a new line here. */
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029]/gu, ' ')
}

function print(line: string): void {
  console.log(oneLine(line))
}

function fail(line: string): void {
  console.error(oneLine(line))
  process.exitCode = 1
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  if (!(error instanceof Refused)) {
    throw error
  }
  for (const problem of error.problems.flatMap((text) => (text === USAGE ? text.split('\n') : [text]))) {
    fail(problem)
  }
}
