import { spawn } from 'node:child_process'
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { BRIEFS_DIR, fileInputHash } from './format'
import { readSmallFile } from './store'

const GIT_TIMEOUT_MS = 30000
/** Windows limits the length of a command line. */
const PATHS_PER_COMMAND = 100
const BLOBS_PER_READ = 100
const LOCK_WAIT_MS = 50
const LOCK_WAITS = 6
/** A link can lead to other links, and also back to itself. */
const MAX_LINKS = 10
/** No path is longer. A file that replaced a link can be, and git takes all its text as the target. */
const MAX_LINK_BYTES = 4096

/** These would point git at another repository than the folder it runs in. Git sets some of them for hooks. */
export const REPOSITORY_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES'
]

/** A version of a file by the hash its briefs have. The path is where the briefs say it is. */
export type FileVersion = { id: string; path: string }

/** `unknown` holds the versions git could not look for, which does not mean that they are gone. */
export type CommittedVersions = { found: ReadonlySet<string>; unknown: ReadonlySet<string> }

/** Files and folders git keeps in the git directory until the operation is finished or aborted. */
const OPERATION_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'sequencer'
]

/**
 * Windows looks for a bare command name in the working folder before `PATH`, and that folder is the
 * opened project. So git is looked up here, only in absolute `PATH` folders. Null when it is not there.
 */
export function resolveGit(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform !== 'win32') {
    return 'git'
  }
  for (const entry of (env.PATH ?? env.Path ?? '').split(';')) {
    const folder = entry.trim().replace(/^"(.*)"$/, '$1')
    if (!win32.isAbsolute(folder)) {
      continue
    }
    for (const name of ['git.exe', 'git.com']) {
      if (existsSync(join(folder, name))) {
        return join(folder, name)
      }
    }
  }
  return null
}

function startGit(
  root: string,
  args: readonly string[],
  timeoutMs = GIT_TIMEOUT_MS,
  errors: 'pipe' | 'ignore' = 'ignore'
): ReturnType<typeof spawn> | null {
  const command = resolveGit()
  if (!command) {
    return null
  }
  // `NO_REPOSITORY` needs the messages in English.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' }
  for (const name of REPOSITORY_VARIABLES) {
    delete env[name]
  }
  // Both settings can make git run a program, and the opened project has its own git config.
  return spawn(command, ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', ...args], {
    cwd: root,
    env,
    stdio: ['pipe', 'pipe', errors],
    timeout: timeoutMs,
    windowsHide: true
  })
}

/**
 * What git says when it looked in every folder it may and found no repository. It exits with 128 then,
 * as it does for a repository it refuses or cannot use, but those messages are different.
 */
const NO_REPOSITORY = /^fatal: not a git repository \(or any /m

type GitResult = {
  /** Null when git could not run or was stopped. */
  code: number | null
  output: Buffer
  /** Git ran and answered that the folder is in no repository. */
  noRepository: boolean
}

/** Runs a git command that only reads. */
function runGit(
  root: string,
  args: readonly string[],
  input = '',
  timeoutMs = GIT_TIMEOUT_MS
): Promise<GitResult> {
  return new Promise((resolve) => {
    const failed: GitResult = { code: null, output: Buffer.alloc(0), noRepository: false }
    let child: ReturnType<typeof startGit> = null
    try {
      child = startGit(root, args, timeoutMs, 'pipe')
    } catch {
      // Node throws for some errors, such as a command line that is too long, and emits `error` for others.
    }
    if (!child) {
      resolve(failed)
      return
    }
    const chunks: Buffer[] = []
    const errors: Buffer[] = []
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk))
    child.on('error', () => resolve(failed))
    child.on('close', (code) => {
      const noRepository = code === 128 && NO_REPOSITORY.test(Buffer.concat(errors).toString('utf8'))
      resolve({ code, output: Buffer.concat(chunks), noRepository })
    })
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(input)
  })
}

function firstLine({ code, output }: GitResult): string | null {
  return code === 0 ? output.toString('utf8').replace(/\r?\n$/, '') : null
}

/** The git directory of this checkout. A worktree has its own. Null when the project does not use git. */
export async function findGitDir(root: string): Promise<string | null> {
  const result = await runGit(root, ['rev-parse', '--absolute-git-dir'])
  // Git stops at limits that the search on disk does not know, such as another disk or `GIT_CEILING_DIRECTORIES`.
  return result.noRepository ? null : (firstLine(result) ?? findGitDirOnDisk(root))
}

/** Git may be missing or refuse to run. The project can still be in the middle of an operation. */
function findGitDirOnDisk(root: string): string | null {
  for (let folder = root; ; folder = dirname(folder)) {
    const entry = join(folder, '.git')
    try {
      // Git follows a `.git` that is a symlink, but the helper refuses one, so it gets the real path.
      const link = statSync(entry).isFile() ? /^gitdir: (.+)/.exec(readText(realpathSync(entry))) : null
      const gitDir = link?.[1] ? resolvePath(folder, link[1].trim()) : entry
      if (existsSync(join(gitDir, 'HEAD'))) {
        return gitDir
      }
    } catch {
      // No git directory here, so look in the folder above.
    }
    if (dirname(folder) === folder) {
      return null
    }
  }
}

export function gitOperationInProgress(gitDir: string): boolean {
  return OPERATION_MARKERS.some((name) => existsSync(join(gitDir, name)))
}

/**
 * Conflicts anywhere in the checkout. `merge --squash` and `stash pop` leave no other trace, so null,
 * when git could not tell, must not be read as no conflicts.
 */
export async function gitHasConflicts(root: string): Promise<boolean | null> {
  const { code, output } = await runGit(root, ['ls-files', '--unmerged', '-z', '--', ':/'])
  return code === 0 ? output.length > 0 : null
}

/**
 * The reftable format keeps these refs in its tables, so there is no file to look for. Null when git
 * could not tell.
 */
export async function gitPickInProgress(root: string, gitDir: string): Promise<boolean | null> {
  if (!existsSync(join(gitDir, 'reftable'))) {
    return false
  }
  let failed = false
  for (const name of ['CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    const { code } = await runGit(root, ['rev-parse', '--verify', '--quiet', name])
    if (code === 0) {
      return true
    }
    // Git answers 1 when there is no such ref.
    failed ||= code !== 1
  }
  return failed ? null : false
}

/** Git holds this lock while it updates the index and the files of a checkout. */
export function gitIndexLocked(gitDir: string): boolean {
  return existsSync(join(gitDir, 'index.lock'))
}

/** `git status` and `git commit` hold the index for a moment. That is not worth reporting. */
export async function waitForIndexLock(gitDir: string): Promise<void> {
  for (let turn = 0; turn < LOCK_WAITS && gitIndexLocked(gitDir); turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_MS))
  }
}

/**
 * Whether briefs must not be written now. `updating` means that an update was really seen. `failed`
 * means that git could not answer a check, and that alone only counts as busy. `conflicts` is null when
 * it was the check for conflicts.
 */
export async function checkGitBusy(
  root: string,
  gitDir: string
): Promise<{ busy: boolean; updating: boolean; failed: boolean; conflicts: boolean | null }> {
  const conflicts = await gitHasConflicts(root)
  const picking = await gitPickInProgress(root, gitDir)
  // The checks of files come last, so they are as fresh as they can be when the caller writes.
  const updating =
    conflicts === true || picking === true || gitOperationInProgress(gitDir) || gitIndexLocked(gitDir)
  const failed = conflicts === null || picking === null
  return { busy: updating || failed, updating, failed, conflicts }
}

/**
 * Changes when an operation starts or ends, and when HEAD moves for any reason. Conflicts are
 * resolved in the index only, so the index counts while there are any.
 */
export function gitSignature(gitDir: string, conflicts: boolean): string {
  const index = conflicts ? fileStamps(gitDir, ['index']) : ''
  return [gitOperationInProgress(gitDir), gitIndexLocked(gitDir), gitHeadStamp(gitDir), index].join('|')
}

/** The branch and commit that HEAD points to. Null when git could not tell. */
export async function gitHead(root: string): Promise<string | null> {
  const results = await Promise.all([
    runGit(root, ['symbolic-ref', '--quiet', 'HEAD']),
    runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  ])
  // Git answers 1 for a detached HEAD, and for a branch without commits.
  if (results.some(({ code }) => code !== 0 && code !== 1)) {
    return null
  }
  return results.map(({ output }) => output.toString('utf8').trim()).join(' ')
}

/** The branch that is checked out, without starting git. Null for a detached HEAD, or when git keeps it elsewhere. */
export function checkedOutBranch(gitDir: string): string | null {
  const branch = /^ref: refs\/heads\/(\S+)/.exec(readText(join(gitDir, 'HEAD')))?.[1]
  // With the reftable format this file only holds a name that git does not allow.
  return branch && branch !== '.invalid' ? branch : null
}

/**
 * Changes when HEAD moves for any reason. It can also change when HEAD stays, such as after a stash,
 * a hard reset or, with the reftable format, a fetch. `gitHead` tells whether it really moved.
 */
export function gitHeadStamp(gitDir: string): string {
  // `core.logAllRefUpdates` can turn the log off, so HEAD and the branch it names count as well.
  const head = readText(join(gitDir, 'HEAD'))
  const branch = /^ref: (refs\/.+)/.exec(head)?.[1]?.trim()
  // The branches of a worktree are in the main git directory, in both ref formats.
  const commonDir = resolvePath(gitDir, readText(join(gitDir, 'commondir')).trim())
  const tables = 'reftable/tables.list'
  // These are small and their size stays the same, and two commits can share a timestamp, so the text counts.
  return [
    fileStamps(gitDir, ['logs/HEAD']),
    head.trim(),
    readText(join(gitDir, tables)),
    readText(join(commonDir, tables)),
    // Git allows no `..` in a name. Here it would lead out of the git directory.
    branch && !branch.includes('..') ? readText(join(commonDir, branch)) : ''
  ].join('|')
}

/** Empty when there is no such file, or when it is not one that is safe to read. */
function readText(file: string): string {
  const read = readSmallFile(file)
  return read.ok ? (read.text ?? '') : ''
}

function fileStamps(gitDir: string, names: readonly string[]): string {
  const stamps = names.map((name) => {
    try {
      const stat = statSync(join(gitDir, name))
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      // The log can be missing, and so can the index.
      return ''
    }
  })
  return stamps.join('|')
}

export async function gitIgnoresBriefs(root: string): Promise<boolean> {
  const { code } = await runGit(root, ['check-ignore', '-q', '--', `${BRIEFS_DIR}/files/probe.ts.json`])
  return code === 0
}

/** `failed` means that git did not answer for every path, so more of them can be ignored. */
export type IgnoredPaths = { ignored: string[]; failed: boolean }

/**
 * The paths that git rules ignore. A file that is committed anyway is not ignored. A file in a submodule follows the
 * rules of that submodule. Paths below a link are never named, because git does not look there.
 */
export async function gitIgnoredPaths(root: string, paths: readonly string[]): Promise<IgnoredPaths> {
  if (paths.length === 0) {
    return { ignored: [], failed: false }
  }
  // Without the index, git does not know submodules. One path below a link makes it refuse the whole list.
  const submodules = await submodulePaths(root)
  if (!submodules) {
    return { ignored: [], failed: true }
  }
  const own: string[] = []
  const inside = new Map<string, string[]>()
  const links = new Map<string, boolean>()
  for (const path of paths) {
    if (isBelowLink(root, path, links)) {
      continue
    }
    const submodule = submodules.find((folder) => path.startsWith(`${folder}/`))
    if (submodule === undefined) {
      own.push(path)
      continue
    }
    const files = inside.get(submodule) ?? []
    files.push(path.slice(submodule.length + 1))
    inside.set(submodule, files)
  }
  // With the index, git compares every path with every entry of it, which is slow in a large repository. So only the few
  // paths that match a rule are asked about again that way, to leave out the ones that are committed. A sparse checkout
  // can have a `.gitignore` only in the index, so there the first question needs it too. In cone mode, the ones that count
  // are on disk.
  const needIndex = await rulesNeedIndex(root)
  if (needIndex === null) {
    return { ignored: [], failed: true }
  }
  const matching = await checkIgnore(root, own, needIndex ? [] : ['--no-index'])
  const result = matching.failed ? matching : await checkIgnore(root, matching.ignored)
  for (const [submodule, files] of inside) {
    const checkout = join(root, submodule)
    // Without a `.git` of its own, this repository would answer again.
    if (!existsSync(join(checkout, '.git'))) {
      continue
    }
    const nested = await gitIgnoredPaths(checkout, files)
    result.ignored.push(...nested.ignored.map((path) => `${submodule}/${path}`))
    result.failed ||= nested.failed
  }
  return result
}

/** `failed` means that git did not answer for every folder, so more of the paths can be nested. */
export type NestedPaths = { nested: string[]; failed: boolean }

/**
 * The paths in other git repositories inside this one or its submodules that are not submodules themselves, such as a
 * cloned library. Git never lists their files, so a worktree does not get them.
 */
export async function gitNestedPaths(root: string, paths: readonly string[]): Promise<NestedPaths> {
  const folders = new Set<string>()
  for (const path of paths) {
    for (let folder = dirname(path); folder !== '.' && !folders.has(folder); folder = dirname(folder)) {
      folders.add(folder)
    }
  }
  const checkouts = [...folders].filter((folder) => existsSync(join(root, folder, '.git')))
  if (checkouts.length === 0) {
    return { nested: [], failed: false }
  }
  // A folder with a `.git` can also be a submodule, or have files that this repository tracks. Git names only the other
  // ones as a whole, with a slash at the end.
  const { code, output } = await runGit(root, ['ls-files', '--others', '--exclude-standard', '-z'])
  if (code !== 0) {
    return { nested: [], failed: true }
  }
  const others = output.toString('utf8').split('\0').filter((entry) => entry.endsWith('/'))
  const nested = paths.filter((path) => others.some((folder) => path.startsWith(folder)))
  // Git does not look inside submodules here, so each one is asked itself.
  const submodules = await submodulePaths(root)
  if (!submodules) {
    return { nested, failed: true }
  }
  const result: NestedPaths = { nested, failed: false }
  for (const submodule of submodules.filter((folder) => checkouts.includes(folder))) {
    const prefix = `${submodule}/`
    const files = paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length))
    const inside = await gitNestedPaths(join(root, submodule), files)
    result.nested.push(...inside.nested.map((path) => `${prefix}${path}`))
    result.failed ||= inside.failed
  }
  return result
}

/** Whether a `.gitignore` that counts here can be missing on disk. Null when git could not tell. */
async function rulesNeedIndex(root: string): Promise<boolean | null> {
  const sparse = await isSet(root, 'core.sparseCheckout')
  if (!sparse) {
    return sparse
  }
  const cone = await isSet(root, 'core.sparseCheckoutCone')
  return cone === null ? null : !cone
}

/** Null when git could not tell. */
async function isSet(root: string, setting: string): Promise<boolean | null> {
  const result = await runGit(root, ['config', '--type=bool', '--get', setting])
  // Git answers 1 without the setting.
  return result.code === 0 || result.code === 1 ? firstLine(result) === 'true' : null
}

async function checkIgnore(root: string, paths: readonly string[], options: readonly string[] = []): Promise<IgnoredPaths> {
  if (paths.length === 0) {
    return { ignored: [], failed: false }
  }
  const input = paths.map((path) => `${path}\0`).join('')
  const { code, output } = await runGit(root, ['check-ignore', '-z', ...options, '--stdin'], input)
  const ignored = code === 0 ? output.toString('utf8').split('\0').filter(Boolean) : []
  // Git answers 1 when it ignores none of them.
  return { ignored, failed: code !== 0 && code !== 1 }
}

/** The submodules below this folder, as git's index has them. Null when git could not tell. */
async function submodulePaths(root: string): Promise<string[] | null> {
  const { code, output } = await runGit(root, ['ls-files', '--stage', '-z'])
  if (code !== 0) {
    return null
  }
  // `<mode> <id> <stage>\t<path>`
  const entries = output.toString('utf8').split('\0').filter((entry) => entry.startsWith('160000 '))
  return entries.map((entry) => entry.slice(entry.indexOf('\t') + 1))
}

/** Whether a folder on the way to the path is a link. `known` keeps the answer for each folder. */
function isBelowLink(root: string, path: string, known: Map<string, boolean>): boolean {
  const folder = dirname(path)
  if (folder === '.') {
    return false
  }
  const answer = known.get(folder) ?? (isBelowLink(root, folder, known) || isLink(join(root, folder)))
  known.set(folder, answer)
  return answer
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    // Nothing is there, or a file is in the place of a folder above it.
    return false
  }
}

/**
 * Whether an agent run gets a git worktree, which leaves out what git ignores. Without commits, or when git ignores the
 * project folder itself, a run copies the whole folder instead. `agent-runs.ts` decides that by the same rules. Null when
 * the project uses git and git could not tell.
 */
export async function gitRunsUseWorktree(root: string): Promise<boolean | null> {
  const result = await runGit(root, ['rev-parse', '--show-prefix', '--verify', '--quiet', 'HEAD'])
  const prefix = firstLine(result)?.split(/\r?\n/)[0]
  if (prefix === undefined) {
    // Git answers 1 when there are no commits.
    return result.code === 1 || result.noRepository || !hasGitEntry(root) ? false : null
  }
  if (prefix === '') {
    return true
  }
  const { ignored, failed } = await gitIgnoredPaths(root, ['package.json'])
  return ignored.length > 0 ? false : failed ? null : true
}

/** The top folder of the checkout. Null when git could not tell. */
export async function gitTopFolder(root: string): Promise<string | null> {
  return firstLine(await runGit(root, ['rev-parse', '--show-toplevel'])) || null
}

/** `target` is where the link leads, below the folder git was asked in. Null when it leads out of it or is unclear. */
export type GitLink = { target: string | null }

/** Null when the path is not such a link. `unknown` when the project uses git and git could not tell. */
export type GitLinkAnswer = GitLink | null | 'unknown'

/**
 * The path as a link, when git records it as one but `core.symlinks` is false. Git then keeps a plain file on disk, and
 * commits all text in it as the target of the link.
 */
export async function gitLinkAsFile(root: string, path: string): Promise<GitLinkAnswer> {
  let link = await recordedLink(root, path)
  if (!link || link === 'unknown') {
    return link
  }
  const setting = await runGit(root, ['config', '--type=bool', 'core.symlinks'])
  // Git answers 1 without the setting, and then links work.
  if (setting.code !== 0 && setting.code !== 1) {
    return 'unknown'
  }
  if (firstLine(setting) !== 'false') {
    return null
  }
  for (let turn = 0; turn < MAX_LINKS && link.target !== null; turn += 1) {
    const next = await recordedLink(root, link.target)
    if (!next || next === 'unknown') {
      return next ?? link
    }
    link = next
  }
  return { target: null }
}

/** Whether this folder or one above it has a `.git`, also one that git cannot use. */
function hasGitEntry(root: string): boolean {
  for (let folder = root; ; folder = dirname(folder)) {
    if (lstatSync(join(folder, '.git'), { throwIfNoEntry: false })) {
      return true
    }
    if (dirname(folder) === folder) {
      return false
    }
  }
}

/** Where git's index says that the path leads. Null when it records no link there. */
async function recordedLink(root: string, path: string): Promise<GitLinkAnswer> {
  const { code, output, noRepository } = await runGit(root, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', path])
  if (code !== 0) {
    return noRepository || !hasGitEntry(root) ? null : 'unknown'
  }
  // `<mode> <id> <stage>\t<path>`, more than once during a conflict.
  const entries = output.toString('utf8').split('\0').filter((entry) => entry.endsWith(`\t${path}`))
  const [id, ...others] = new Set(entries.flatMap((entry) => /^120000 ([0-9a-f]+) /.exec(entry)?.[1] ?? []))
  if (!id) {
    return null
  }
  // The size comes first, because a project can record a blob of any size as a link.
  const size = others.length === 0 ? await blobSize(root, id) : 0
  if (size === null) {
    return 'unknown'
  }
  if (size === 0 || size > MAX_LINK_BYTES) {
    return { target: null }
  }
  const { blobs, complete } = await readBlobs(root, [id])
  const blob = blobs.get(id)
  if (!complete || !blob) {
    return 'unknown'
  }
  if (blob.includes(0)) {
    return { target: null }
  }
  const text = blob.toString('utf8')
  const target = relative(root, resolvePath(root, dirname(path), text)).replaceAll(sep, '/')
  const outside = target === '' || target === '..' || target.startsWith('../') || isAbsolute(target)
  return { target: outside ? null : target }
}

/** The size in bytes, without reading the content. Null when git failed or cannot find the blob. */
async function blobSize(root: string, id: string): Promise<number | null> {
  const { code, output } = await runGit(root, ['cat-file', '--batch-check'], `${id}\n`)
  if (code !== 0) {
    return null
  }
  const size = /^[0-9a-f]+ blob (\d+)$/m.exec(output.toString('utf8'))?.[1]
  return size === undefined ? null : Number(size)
}

/**
 * Finds old versions of files by the hash their briefs have. Only versions in the history of HEAD
 * count. A version that was staged but never committed exists in one clone only, and clones must agree.
 */
export function createGitHistory(root: string, timeoutMs = GIT_TIMEOUT_MS): {
  committed: (versions: Iterable<FileVersion>) => Promise<CommittedVersions>
  /** A version that is left out could not be read. */
  read: (ids: Iterable<string>) => Promise<Map<string, string>>
  /** Whether the walk failed for this HEAD, so it is not repeated until HEAD moves. */
  gaveUp: () => boolean
} {
  /** The blobs of versions that git stores under another id than the brief has. */
  const blobs = new Map<string, string>()
  let head: string | null = null
  let known = new Map<string, boolean>()
  /** The walk ran out of time for this HEAD. Doing it again would hold up every update of the briefs. */
  let walkFailed = false

  /** Forgets what was found for another HEAD. Null when there are no commits, or no git directory. */
  async function currentHead(): Promise<string | null | 'unknown'> {
    const { code, output, noRepository } = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    if (code !== 0) {
      // Git answers 1 when there are no commits. Without either answer it did not run or refused the folder.
      return code === 1 || noRepository || findGitDirOnDisk(root) === null ? null : 'unknown'
    }
    const current = output.toString('utf8').trim()
    if (current !== head) {
      head = current
      known = new Map()
      walkFailed = false
    }
    return current
  }

  return {
    committed: async (versions) => {
      const list = [...versions]
      const wanted = new Set(list.map(({ id }) => id))
      if (wanted.size === 0) {
        return { found: wanted, unknown: new Set() }
      }
      const current = await currentHead()
      if (current === 'unknown') {
        return { found: new Set(), unknown: wanted }
      }
      if (!current) {
        return { found: new Set(), unknown: new Set() }
      }
      const answer = (): CommittedVersions => ({
        found: new Set([...wanted].filter((id) => known.get(id))),
        unknown: new Set([...wanted].filter((id) => !known.has(id)))
      })
      const open = new Set([...wanted].filter((id) => !known.has(id)))
      if (open.size > 0 && !walkFailed) {
        // An id that is not in this clone would make the walk go through the whole history for nothing.
        const local = await findLocal(root, open)
        if (!local) {
          return answer()
        }
        if (local.size > 0) {
          const { found, complete } = await findInHistory(root, current, local, timeoutMs)
          walkFailed = !complete
          for (const id of found) {
            known.set(id, true)
          }
        }
      }
      const rest = list.filter(({ id }) => !known.has(id))
      if (rest.length > 0 && !walkFailed) {
        const { found, complete } = await findStoredDifferently(root, current, rest, timeoutMs)
        walkFailed = !complete
        for (const [id, blob] of found) {
          blobs.set(id, blob)
          known.set(id, true)
        }
      }
      if (!walkFailed) {
        for (const { id } of rest) {
          known.set(id, known.has(id))
        }
      }
      return answer()
    },
    read: async (ids) => {
      const list = [...new Set(ids)]
      const { blobs: contents } = await readBlobs(root, list.map((id) => blobs.get(id) ?? id))
      return new Map(
        list.flatMap((id): Array<[string, string]> => {
          const content = contents.get(blobs.get(id) ?? id)
          return content ? [[id, content.toString('utf8')]] : []
        })
      )
    },
    gaveUp: () => walkFailed
  }
}

/** Reads blobs by id. Ids without a blob are left out. */
async function readBlobs(
  root: string,
  ids: readonly string[]
): Promise<{ blobs: Map<string, Buffer>; complete: boolean }> {
  const blobs = new Map<string, Buffer>()
  const list = [...new Set(ids)]
  if (list.length === 0) {
    return { blobs, complete: true }
  }
  const { code, output } = await runGit(root, ['cat-file', '--batch'], `${list.join('\n')}\n`)
  let offset = 0
  // Git answers in the order of the ids, with one line and then the content if there is any.
  for (const id of list) {
    const end = output.indexOf(0x0a, offset)
    if (end < 0) {
      break
    }
    const header = /^[0-9a-f]+ (\w+) (\d+)$/.exec(output.toString('utf8', offset, end))
    offset = end + 1
    if (!header) {
      continue
    }
    const length = Number(header[2])
    if (header[1] === 'blob' && offset + length <= output.length) {
      blobs.set(id, output.subarray(offset, offset + length))
    }
    offset += length + 1
  }
  return { blobs, complete: code === 0 }
}

/**
 * A brief's hash is the SHA-1 blob id of the text with plain line endings, so every clone gets the
 * same one. Git has another id for that text when it was committed with Windows line endings, or
 * when the repository uses SHA-256. Those versions are found by hashing what git stored for the file.
 */
async function findStoredDifferently(
  root: string,
  head: string,
  versions: readonly FileVersion[],
  timeoutMs: number
): Promise<{ found: Map<string, string>; complete: boolean }> {
  const found = new Map<string, string>()
  // The line endings in this commit say nothing about older ones, so no file is left out.
  const paths = [...new Set(versions.map(({ path }) => path))]
  const ids = new Set(versions.map(({ id }) => id))
  for (let start = 0; start < paths.length; start += PATHS_PER_COMMAND) {
    const { code, output } = await runGit(
      root,
      [
        '--literal-pathspecs',
        'log',
        '--format=',
        '--raw',
        '--no-abbrev',
        '--no-renames',
        '-m',
        head,
        '--',
        ...paths.slice(start, start + PATHS_PER_COMMAND)
      ],
      '',
      timeoutMs
    )
    if (code !== 0) {
      return { found, complete: false }
    }
    // `:<old mode> <new mode> <old id> <new id> <status>`, newest first. A deleted file has no new id.
    const stored = [...output.toString('utf8').matchAll(/^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) /gm)]
      .map((match) => match[1] ?? '')
      .filter((id) => !/^0*$/.test(id))
    const unread = [...new Set(stored)]
    for (let read = 0; read < unread.length && found.size < ids.size; read += BLOBS_PER_READ) {
      const { blobs, complete } = await readBlobs(root, unread.slice(read, read + BLOBS_PER_READ))
      if (!complete) {
        return { found, complete: false }
      }
      for (const [blob, content] of blobs) {
        const id = fileInputHash(content)
        if (ids.has(id) && !found.has(id)) {
          found.set(id, blob)
        }
      }
    }
  }
  return { found, complete: true }
}

/** Null when git could not tell. */
async function findLocal(root: string, ids: ReadonlySet<string>): Promise<Set<string> | null> {
  const { code, output } = await runGit(root, ['cat-file', '--batch-check'], `${[...ids].join('\n')}\n`)
  if (code !== 0) {
    return null
  }
  const lines = output.toString('utf8').split('\n').map((line) => line.split(' '))
  return new Set(lines.flatMap(([id, type]) => (id && type === 'blob' && ids.has(id) ? [id] : [])))
}

function findInHistory(
  root: string,
  head: string,
  ids: ReadonlySet<string>,
  timeoutMs: number
): Promise<{ found: Set<string>; complete: boolean }> {
  return new Promise((resolve) => {
    const child = startGit(root, ['rev-list', '--objects', '--no-object-names', head], timeoutMs)
    const found = new Set<string>()
    if (!child) {
      resolve({ found, complete: false })
      return
    }
    let code: number | null = null
    child.stdin?.on('error', () => undefined)
    child.stdin?.end()
    child.on('error', () => resolve({ found, complete: false }))
    if (!child.stdout) {
      return
    }
    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      if (ids.has(line)) {
        found.add(line)
        if (found.size === ids.size) {
          child.kill()
        }
      }
    })
    const linesDone = new Promise<void>((done) => lines.once('close', done))
    child.on('close', (exitCode) => {
      code = exitCode
      void linesDone.then(() => resolve({ found, complete: code === 0 || found.size === ids.size }))
    })
  })
}
