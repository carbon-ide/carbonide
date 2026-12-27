import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Stats
} from 'node:fs'
import { join } from 'node:path'
import type { RunWorkspace } from './agent-runs'
import {
  copyFile,
  ensureParent,
  exactEntry,
  hashFile,
  removeEmptyParents,
  removeFileOrLink,
  writeJson
} from './run-files'
import { git, gitBytes, gitToFile, localGitFilters, type GitResult } from './run-git'

const REFS = 'refs/carbonide/checkpoints'
const TIMEOUT_MS = 120_000
/** How many files are read from git at once while a checkpoint is restored. */
const RESTORE_BATCH = 100
/** How much of them is in memory at once. Git writes a larger file straight to the disk. */
const RESTORE_BATCH_BYTES = 16 * 1024 * 1024
const UNREADABLE_FILE = 'A file of the checkpoint could not be read.'
/** Git does not say whether the read or the write failed, and a full disk is what the user can do something about. */
const UNWRITTEN_FILE = 'A large file of the checkpoint could not be copied. Check that the disk has enough free space.'
/** What decides how git converts a file, apart from the settings in its config. */
const CONVERSION_ATTRIBUTES = ['text', 'crlf', 'eol', 'ident', 'filter', 'working-tree-encoding']
/** Only the runs that were used last keep their list of known files. */
const MAX_CACHED = 8
/** Git needs a name for every commit, and the user's own name does not belong on these. */
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Carbonide',
  GIT_AUTHOR_EMAIL: 'carbonide@localhost',
  GIT_COMMITTER_NAME: 'Carbonide',
  GIT_COMMITTER_EMAIL: 'carbonide@localhost'
}

type FileEntry = {
  mode: '100644' | '100755' | '120000'
  oid: string
  /** The exact permissions of a file. Git keeps only whether it can be run. */
  access: number | null
}

export type CheckpointResult = { ok: true } | { ok: false; error: string }

export type Checkpoints = {
  /** Saves the files of a run under a hidden ref, so no branch of the user gets a commit. */
  save: (run: RunWorkspace, id: string) => CheckpointResult
  has: (run: RunWorkspace, id: string) => boolean
  /**
   * Puts the files of the run back as they were. Tool folders and the files that the rules of the checkpoint ignore stay
   * as they are. Newer files that only a newer rule ignores are deleted. A run in a plain copy has no ignore rules,
   * so there the files that .gitignore lists are put back or deleted like all others.
   */
  restore: (run: RunWorkspace, id: string) => CheckpointResult
  /** The commit of a checkpoint, or null when it is gone. */
  commit: (run: RunWorkspace, id: string) => string | null
  /**
   * The files as they are now, as a tree of git. A tree to compare with commits of the user needs `converted`, which
   * applies the project's rules for line endings as a commit would. `since` names the checkpoint that the tree is
   * compared with.
   */
  tree: (run: RunWorkspace, converted?: boolean, since?: string) => string
}

const END = '-end'

/** The end of a turn is saved next to the checkpoint before it. */
export function endOf(checkpointId: string): string {
  return `${checkpointId}${END}`
}

/** Arguments that lead git to the repository that holds the checkpoints of a run. */
export function repositoryArgs(run: RunWorkspace): string[] {
  return run.isolation === 'worktree' ? [] : [`--git-dir=${privateRepository(run)}`]
}

/** A project without git gets a repository of its own inside the run folder, which is deleted with the run. */
function privateRepository(run: RunWorkspace): string {
  return join(run.runDir, 'checkpoints.git')
}

/** Deletes the checkpoints of a run from the user's repository. */
export function removeCheckpointRefs(repository: string, runId: string): void {
  const listed = git(repository, ['for-each-ref', '--format=%(refname)', `${REFS}/${runId}`])
  if (!listed.ok || !listed.stdout) {
    return
  }
  const commands = listed.stdout.split('\n').map((ref) => `delete ${ref}\n`)
  git(repository, ['update-ref', '--stdin'], TIMEOUT_MS, commands.join(''))
}

/** Writes a path the way git does when it has special characters. */
export function quotedPath(path: string): string | null {
  if (!/[\u0000-\u001f\u007f"\\]/.test(path)) {
    return null
  }
  const names: Record<string, string> = {
    '\u0007': '\\a',
    '\b': '\\b',
    '\t': '\\t',
    '\n': '\\n',
    '\u000b': '\\v',
    '\f': '\\f',
    '\r': '\\r',
    '"': '\\"',
    '\\': '\\\\'
  }
  const quoted = [...path].map((char) => {
    const code = char.charCodeAt(0)
    return names[char] ?? (code < 0x20 || code === 0x7f ? `\\${code.toString(8).padStart(3, '0')}` : char)
  })
  return `"${quoted.join('')}"`
}

function check(result: GitResult, fallback: string): string {
  if (!result.ok) {
    throw new Error(result.missing ? 'Git is not installed.' : result.stderr || fallback)
  }
  return result.stdout
}

function reasonOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

/** Git refuses these names, so one such file must not stop the checkpoint of all the others. */
function isGitName(path: string): boolean {
  return path.split('/').some((part) => ['.git', 'git~1'].includes(part.toLowerCase()))
}

/** Undefined when nothing is there, also when a file is in the place of a parent folder. */
function entryAt(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return undefined
    }
    throw error
  }
}

/** True also when that cannot be read. */
function canBeAt(path: string): boolean {
  try {
    return entryAt(path) !== undefined
  } catch {
    return true
  }
}

/**
 * What the copy itself has at a path. Undefined for a path behind a link, which leads to another file, and for a name
 * that has another case on the disk. A disk that ignores case also finds a renamed file under its old name.
 */
function ownEntry(root: string, path: string, listings: Map<string, string[]>): Stats | undefined {
  let folder = root
  let stat: Stats | undefined
  for (const part of path.split('/')) {
    if (stat && !stat.isDirectory()) {
      return undefined
    }
    stat = entryAt(join(folder, part))
    if (!stat || exactEntry(folder, part, listings) === null) {
      return undefined
    }
    folder = join(folder, part)
  }
  return stat
}

function isIgnoreRules(path: string): boolean {
  return path === '.gitignore' || path.endsWith('/.gitignore')
}

/** How many folders a path is in. */
function depthOf(path: string): number {
  return path.split('/').length - 1
}

export function createCheckpoints(): Checkpoints {
  /** The object of each file that git already has, by the hash of the file. */
  const known = new Map<string, Map<string, string>>()

  function knownObjects(run: RunWorkspace, converted: boolean): Map<string, string> {
    const key = `${run.id}:${converted}`
    const objects = known.get(key) ?? new Map<string, string>()
    known.delete(key)
    known.set(key, objects)
    while (known.size > MAX_CACHED) {
      known.delete([...known.keys()][0]!)
    }
    return objects
  }

  function runGit(run: RunWorkspace, args: string[], input?: string, env?: NodeJS.ProcessEnv): GitResult {
    return git(run.folder, [...repositoryArgs(run), ...args], TIMEOUT_MS, input, env)
  }

  function prepareRepository(run: RunWorkspace): void {
    const repository = privateRepository(run)
    if (run.isolation === 'copy' && !existsSync(repository)) {
      check(git(run.runDir, ['init', '--quiet', '--bare', '--template=', repository]), 'Git could not be prepared.')
    }
  }

  /**
   * The files that the review of the run reads. With the commit of an earlier checkpoint, also its files that a newer
   * rule ignores, because they would look deleted while they are still there.
   */
  function listFiles(run: RunWorkspace, since: string | null): ReturnType<RunWorkspace['readTree']> {
    const { files, links } = run.readTree()
    const listed = { files: [...files], links: { ...links } }
    if (since === null) {
      return listed
    }
    const found = new Set([...files, ...Object.keys(links)])
    const earlier = check(
      runGit(run, ['ls-tree', '-r', '-z', '--name-only', since]),
      'The checkpoint could not be read.'
    )
    const listings = new Map<string, string[]>()
    for (const path of earlier.split('\0').filter((name) => name && !found.has(name))) {
      const stat = ownEntry(run.folder, path, listings)
      if (stat?.isFile()) {
        listed.files.push(path)
      } else if (stat?.isSymbolicLink()) {
        listed.links[path] = readlinkSync(join(run.folder, path))
      }
    }
    return listed
  }

  /** The rules by which git converts each file. They can change while the file itself stays the same. */
  function conversionRules(run: RunWorkspace, paths: string[]): Map<string, string> {
    const config = runGit(run, ['config', '-z', '--get-regexp', '^core\\.(autocrlf|eol)$'])
    // Git exits with 1 when none of them is set.
    const settings = config.status === 1 ? '' : check(config, 'The rules for line endings could not be read.')
    // `hash-object` does not use the rules in the index, so this gets the name of an index that does not exist.
    const env = { GIT_INDEX_FILE: join(run.runDir, `checkpoint-${randomUUID()}.index`) }
    const names = paths.map((path) => `${path}\0`).join('')
    const fields = check(
      runGit(run, ['check-attr', '-z', '--stdin', ...CONVERSION_ATTRIBUTES], names, env),
      'The rules for line endings could not be read.'
    ).split('\0')
    const rules = new Map<string, string>()
    // Three fields for each attribute: the path, the name of the attribute and the value.
    for (let index = 0; index + 2 < fields.length; index += 3) {
      const path = fields[index]!
      rules.set(path, `${rules.get(path) ?? settings}\0${fields[index + 2]}`)
    }
    return rules
  }

  /** Reads the files, and stores the ones that git does not have yet. */
  function readFiles(run: RunWorkspace, converted: boolean, since: string | null): Map<string, FileEntry> {
    prepareRepository(run)
    const objects = knownObjects(run, converted)
    // A run starts only without filters, but one can be added later, and the conversion would run its command.
    if (converted && localGitFilters(run.folder).some((entry) => /^\w+\tfilter\./.test(entry))) {
      throw new Error(
        'This repository now defines a git filter in its own config, so these changes cannot be shown until that config is removed.'
      )
    }
    const walked = listFiles(run, since)
    const rules = converted ? conversionRules(run, walked.files) : null
    const keyOf = (path: string): string | null => {
      const hash = hashFile(join(run.folder, path))
      return hash !== null && rules ? `${hash}:${path}:${rules.get(path)}` : hash
    }
    const files = walked.files
      .filter((path) => !isGitName(path))
      .map((path) => {
        const key = keyOf(path)
        if (key === null) {
          throw new Error(`${path} could not be read.`)
        }
        return { path, key, access: lstatSync(join(run.folder, path)).mode & 0o777 }
      })
    const missing = files.filter(({ key }) => !objects.has(key))
    const stored = new Map<string, string>()
    if (missing.length > 0) {
      const args = ['hash-object', '-w', '--stdin-paths', ...(converted ? [] : ['--no-filters'])]
      const names = missing.map(({ path }) => quotedPath(path) ?? path)
      const ids = check(runGit(run, args, `${names.join('\n')}\n`), 'The files could not be saved.').split('\n')
      missing.forEach(({ path, key }, index) => {
        stored.set(path, ids[index]!)
        // An agent at work can write the file before git reads it, and the object is then not the one of this hash.
        if (keyOf(path) === key) {
          objects.set(key, ids[index]!)
        }
      })
    }
    const entries = new Map<string, FileEntry>()
    for (const { path, key, access } of files) {
      const oid = stored.get(path) ?? objects.get(key)!
      entries.set(path, { mode: access & 0o111 ? '100755' : '100644', oid, access })
    }
    for (const [path, target] of Object.entries(walked.links)) {
      if (isGitName(path)) {
        continue
      }
      const key = `link:${target}`
      if (!objects.has(key)) {
        objects.set(key, check(runGit(run, ['hash-object', '-w', '--stdin'], target), 'A link could not be saved.'))
      }
      entries.set(path, { mode: '120000', oid: objects.get(key)!, access: null })
    }
    return entries
  }

  function writeTree(run: RunWorkspace, entries: Map<string, FileEntry>): string {
    // An index of its own, so the one of the worktree and what is staged there do not change.
    const env = { GIT_INDEX_FILE: join(run.runDir, `checkpoint-${randomUUID()}.index`) }
    try {
      const lines = [...entries].map(([path, { mode, oid }]) => `${mode} ${oid}\t${path}\0`)
      check(
        runGit(run, ['update-index', '-z', '--index-info'], lines.join(''), env),
        'The files could not be saved.'
      )
      return check(runGit(run, ['write-tree'], undefined, env), 'The files could not be saved.')
    } finally {
      rmSync(env.GIT_INDEX_FILE, { force: true })
    }
  }

  function currentTree(
    run: RunWorkspace,
    converted: boolean,
    since: string | null = null
  ): { tree: string; entries: Map<string, FileEntry> } {
    for (let attempt = 0; ; attempt += 1) {
      const entries = readFiles(run, converted, since)
      try {
        return { tree: writeTree(run, entries), entries }
      } catch (error) {
        // Git can have cleaned up an object that no checkpoint used, so everything is stored again once.
        known.delete(`${run.id}:${converted}`)
        if (attempt > 0) {
          throw error
        }
      }
    }
  }

  function accessFile(run: RunWorkspace, id: string): string {
    return join(run.runDir, 'checkpoints', `${id}.json`)
  }

  function commitOf(run: RunWorkspace, id: string): string | null {
    if (run.isolation === 'copy' && !existsSync(privateRepository(run))) {
      return null
    }
    const found = runGit(run, ['rev-parse', '--verify', '--quiet', `${REFS}/${run.id}/${id}^{commit}`])
    return found.ok && found.stdout ? found.stdout : null
  }

  function saveFiles(run: RunWorkspace, id: string): void {
    const since = id.endsWith(END) ? commitOf(run, id.slice(0, -END.length)) : null
    const { tree, entries } = currentTree(run, false, since)
    const commit = check(
      runGit(run, ['commit-tree', tree, '-m', 'Carbonide checkpoint'], undefined, IDENTITY),
      'The checkpoint could not be saved.'
    )
    const access = [...entries].flatMap(([path, entry]) => (entry.access === null ? [] : [[path, entry.access]]))
    mkdirSync(join(run.runDir, 'checkpoints'), { recursive: true })
    writeJson(accessFile(run, id), Object.fromEntries(access))
    check(runGit(run, ['update-ref', `${REFS}/${run.id}/${id}`, commit]), 'The checkpoint could not be saved.')
  }

  /**
   * A turn has no end when Carbonide closed during it or its end could not be saved. It ends where the next one starts, so
   * its diff does not show the edits of later turns. Each end is a tree of its own, because it also has the files of its
   * own start that a newer rule ignores.
   */
  function endEarlierTurns(run: RunWorkspace, id: string): void {
    if (id.endsWith(END)) {
      return
    }
    const prefix = `${REFS}/${run.id}/`
    const listed = runGit(run, ['for-each-ref', '--format=%(refname)', prefix])
    if (!listed.ok) {
      return
    }
    const saved = new Set(listed.stdout.split('\n').map((ref) => ref.slice(prefix.length)))
    const open = [...saved].filter((name) => name && name !== id && !name.endsWith(END) && !saved.has(endOf(name)))
    for (const name of open) {
      try {
        saveFiles(run, endOf(name))
      } catch {
        // The next checkpoint tries again.
      }
    }
  }

  function readCheckpoint(run: RunWorkspace, id: string, commit: string): Map<string, FileEntry> {
    let access: Record<string, number> = {}
    try {
      access = JSON.parse(readFileSync(accessFile(run, id), 'utf8')) as Record<string, number>
    } catch {
      // Git still says which files can be run.
    }
    const listed = check(runGit(run, ['ls-tree', '-r', '-z', commit]), 'The checkpoint could not be read.')
    const entries = new Map<string, FileEntry>()
    for (const line of listed.split('\0').filter(Boolean)) {
      const tab = line.indexOf('\t')
      const [mode, , oid] = line.slice(0, tab).split(' ') as [FileEntry['mode'], string, string]
      const path = line.slice(tab + 1)
      const saved = access[path]
      entries.set(path, {
        mode,
        oid,
        access: mode === '120000' ? null : typeof saved === 'number' ? saved : mode === '100755' ? 0o755 : 0o644
      })
    }
    return entries
  }

  function objectSizes(run: RunWorkspace, oids: string[]): Array<{ oid: string; size: number }> {
    if (oids.length === 0) {
      return []
    }
    const listed = check(runGit(run, ['cat-file', '--batch-check'], `${oids.join('\n')}\n`), UNREADABLE_FILE).split('\n')
    return oids.map((oid, index) => {
      const size = /^[0-9a-f]+ blob (\d+)$/.exec(listed[index] ?? '')?.[1]
      if (size === undefined) {
        throw new Error(UNREADABLE_FILE)
      }
      return { oid, size: Number(size) }
    })
  }

  /** Writes the objects to a folder first, so a read that fails changes no file of the run. */
  function stageObjects(run: RunWorkspace, oids: string[], folder: string): void {
    mkdirSync(folder, { recursive: true })
    const batches: string[][] = []
    let batchBytes = 0
    for (const { oid, size } of objectSizes(run, oids)) {
      if (size > RESTORE_BATCH_BYTES) {
        const file = join(folder, oid)
        const written = gitToFile(run.folder, [...repositoryArgs(run), 'cat-file', 'blob', oid], file)
        if (!written || lstatSync(file).size !== size) {
          throw new Error(UNWRITTEN_FILE)
        }
        continue
      }
      const last = batches.at(-1)
      if (last && last.length < RESTORE_BATCH && batchBytes + size <= RESTORE_BATCH_BYTES) {
        last.push(oid)
        batchBytes += size
      } else {
        batches.push([oid])
        batchBytes = size
      }
    }
    for (const batch of batches) {
      const output = gitBytes(run.folder, [...repositoryArgs(run), 'cat-file', '--batch'], `${batch.join('\n')}\n`)
      let offset = 0
      for (const oid of batch) {
        const headerEnd = output?.indexOf('\n', offset) ?? -1
        const header = headerEnd < 0 ? '' : output!.toString('utf8', offset, headerEnd)
        const size = Number(/^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1] ?? NaN)
        if (!output || Number.isNaN(size)) {
          throw new Error(UNREADABLE_FILE)
        }
        writeFileSync(join(folder, oid), output.subarray(headerEnd + 1, headerEnd + 1 + size))
        offset = headerEnd + 1 + size + 1
      }
    }
  }

  /** The first entry in a folder that a restore would have to delete without having a copy of it. */
  function keptEntry(run: RunWorkspace, folder: string, known: Set<string>): string | null {
    for (const entry of readdirSync(join(run.folder, folder), { withFileTypes: true })) {
      const path = `${folder}/${entry.name}`
      const kept = entry.isDirectory() ? keptEntry(run, path, known) : known.has(path) ? null : path
      if (kept) {
        return kept
      }
    }
    return null
  }

  function applyCheckpoint(run: RunWorkspace, id: string, commit: string, changes: FileChanges): void {
    const target = readCheckpoint(run, id, commit)
    const { entries: current } = currentTree(run, false)
    const same = (left: FileEntry | undefined, right: FileEntry | undefined): boolean =>
      left?.mode === right?.mode && left?.oid === right?.oid && left?.access === right?.access
    const changed = [...target].filter(([path, entry]) => !same(current.get(path), entry))
    const objects = join(changes.folder, 'objects')
    stageObjects(run, [...new Set(changed.map(([, { oid }]) => oid))], objects)
    changes.begin()

    /** `known` has the files that a review sees. Everything else in the folder is ignored and has to stay. */
    const replace = (known: Set<string>, part: (path: string) => boolean): void => {
      const written = changed.filter(([path]) => part(path))
      for (const [path] of written) {
        const kept = entryAt(join(run.folder, path))?.isDirectory() ? keptEntry(run, path, known) : null
        if (kept) {
          throw new Error(`${path} was a file, and now it is a folder with the ignored file ${kept}. Move that file first.`)
        }
      }
      for (const path of known) {
        if (part(path) && !target.has(path)) {
          changes.take(path)
          removeEmptyParents(run.folder, path)
        }
      }
      for (const [path, { mode, oid, access }] of written) {
        changes.clearWay(path, known)
        changes.take(path)
        changes.write(path, (absolute) => {
          if (mode === '120000') {
            ensureParent(absolute)
            symlinkSync(readFileSync(join(objects, oid), 'utf8'), absolute)
          } else {
            copyFile(join(objects, oid), absolute)
            chmodSync(absolute, access ?? 0o644)
          }
        })
      }
    }

    const listKnown = (): Set<string> => {
      const { files, links } = run.readTree()
      return new Set([...files, ...Object.keys(links)].filter((path) => !isGitName(path)))
    }

    // The rules of the checkpoint decide what is ignored, so they go back before the other files. A file that they do not
    // ignore and that is not in the checkpoint is newer than it. The rules of a folder can also ignore the .gitignore
    // files below it, so the outer ones go first and the files are listed again after each level.
    let known = new Set(current.keys())
    let done = -1
    for (;;) {
      const wrong = [...changed.map(([path]) => path), ...[...known].filter((path) => !target.has(path))]
      const depths = wrong.filter(isIgnoreRules).map(depthOf).filter((depth) => depth > done)
      if (depths.length === 0) {
        break
      }
      const level = depths.reduce((least, depth) => Math.min(least, depth))
      replace(known, (path) => isIgnoreRules(path) && depthOf(path) === level)
      known = listKnown()
      done = level
    }
    replace(known, (path) => !isIgnoreRules(path))
  }

  return {
    save: (run, id) => {
      try {
        saveFiles(run, id)
        endEarlierTurns(run, id)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: reasonOf(error, 'The checkpoint could not be saved.') }
      }
    },
    has: (run, id) => commitOf(run, id) !== null,
    restore: (run, id) => {
      const commit = commitOf(run, id)
      if (commit === null) {
        return { ok: false, error: 'The checkpoint of this message no longer exists, so no file was changed.' }
      }
      const changes = trackChanges(run)
      try {
        applyCheckpoint(run, id, commit, changes)
        // All files are as the checkpoint has them, so an earlier restore that failed does not matter any more. While a
        // mark exists the run takes no message, so the checkpoint is older than that restore and lacks none of its files.
        removeMarks(run.runDir)
        changes.forget()
        return { ok: true }
      } catch (error) {
        const reason = `The files could not be reverted: ${reasonOf(error, 'they could not be read.')}`
        const { lost, left } = changes.undo()
        if (lost.length > 0 || left.length > 0) {
          const problems = [
            ...lost.map(({ path, kept }) => `${path} could not be put back and is kept at ${kept}.`),
            ...left.map((path) => `${path} could not be deleted again.`)
          ]
          return { ok: false, error: `${reason} ${problems.join(' ')} ${refusal(run.runDir)}` }
        }
        changes.forget()
        return { ok: false, error: reason }
      }
    },
    commit: commitOf,
    tree: (run, converted = false, since) =>
      currentTree(run, converted, since === undefined ? null : commitOf(run, since)).tree
  }
}

type FileChanges = {
  /** A folder of its own next to the isolated copy, on the same disk. */
  folder: string
  /** Marks the restore as unfinished. This comes before the first change of a file. */
  begin: () => void
  /** Moves what is at a path out of the copy. */
  take: (path: string) => void
  /** Takes away a link or a known file that is in the place of a parent folder. */
  clearWay: (path: string, known: Set<string>) => void
  write: (path: string, work: (absolute: string) => void) => void
  /**
   * Puts everything back as it was. Returns the files where that failed, with the place where each one is kept, and the
   * files of the restore that could not be deleted.
   */
  undo: () => { lost: Array<{ path: string; kept: string }>; left: string[] }
  /** Ends the restore and deletes what was taken. */
  forget: () => void
}

const RESTORE_PREFIX = 'restore-'
const TAKEN = 'taken'

/**
 * Is in the folder of a restore until it worked or was undone, so it also stays when the app is killed in between. After
 * an undo that failed, it has the paths of the files that could not be deleted, as JSON.
 */
const MARK = 'unfinished'

function refusal(runDir: string): string {
  const hasKept = keptFolders(runDir).length > 0
  const discard = hasKept ? 'Discard also ends this, but deletes the kept files.' : 'Discard also ends this.'
  return `Accept and new messages are refused until you go back to a message again with its files and that works. ${discard}`
}

function restoreFolders(runDir: string): string[] {
  return readdirSync(runDir)
    .filter((name) => name.startsWith(RESTORE_PREFIX))
    .map((name) => join(runDir, name))
}

function removeMarks(runDir: string): void {
  for (const folder of restoreFolders(runDir)) {
    try {
      rmSync(join(folder, MARK), { force: true })
    } catch {
      // Accept stays refused, and the next restore that works tries again.
    }
  }
}

/** An undo moves the files back, but leaves the empty folders that they were in. */
function hasFile(folder: string): boolean {
  return (
    existsSync(folder) && readdirSync(folder, { recursive: true, withFileTypes: true }).some((entry) => !entry.isDirectory())
  )
}

/** The folders of the restores that did not finish. */
function markedFolders(runDir: string): string[] {
  return restoreFolders(runDir).filter((folder) => existsSync(join(folder, MARK)))
}

/** Where files are kept that no restore put back. An earlier restore can have some that the last one never saw. */
function keptFolders(runDir: string): string[] {
  return markedFolders(runDir)
    .map((folder) => join(folder, TAKEN))
    .filter(hasFile)
}

/** The files that a restore wrote and its undo could not delete. */
function leftFiles(folder: string): string[] {
  try {
    return JSON.parse(readFileSync(join(folder, MARK), 'utf8')) as string[]
  } catch {
    // The app was killed before the undo ended, or the list could not be written.
    return []
  }
}

/**
 * Why Accept and new messages have to wait, or null. The isolated copy can have missing or older files after an
 * unfinished restore.
 */
export function unfinishedRestore(runDir: string): string | null {
  const folders = markedFolders(runDir)
  if (folders.length === 0) {
    return null
  }
  const kept = keptFolders(runDir)
  const left = folders.filter((folder) => !hasFile(join(folder, TAKEN))).flatMap(leftFiles)
  const place = kept.length > 0 ? ` The files that it took out of the copy are kept in ${kept.join(' and ')}.` : ''
  const extra = left.length > 0 ? ` It could not delete these files again: ${[...new Set(left)].join(', ')}.` : ''
  return `Going back to a message did not finish, so files in the isolated copy can be missing or too old.${place}${extra} ${refusal(runDir)}`
}

/** Nothing is deleted before all files of a restore are in place, so a restore that fails can be undone. */
function trackChanges(run: RunWorkspace): FileChanges {
  const id = randomUUID()
  const folder = join(run.runDir, `${RESTORE_PREFIX}${id}`)
  const taken = join(folder, TAKEN)
  /** `kept` is where the earlier file is, or null for a file that the restore wrote. */
  const steps: Array<{ path: string; kept: string | null }> = []

  function take(path: string): void {
    const absolute = join(run.folder, path)
    if (!entryAt(absolute)) {
      return
    }
    const kept = join(taken, String(steps.length), path)
    ensureParent(kept)
    renameSync(absolute, kept)
    steps.push({ path, kept })
  }

  return {
    folder,
    begin: () => writeFileSync(join(folder, MARK), ''),
    take,
    clearWay: (path, known) => {
      const parts = path.split('/')
      for (let length = 1; length < parts.length; length += 1) {
        const parent = parts.slice(0, length).join('/')
        const stat = entryAt(join(run.folder, parent))
        // A file is never written through a link, because that can lead out of the isolated copy.
        if (stat?.isSymbolicLink() || (stat?.isFile() && known.has(parent))) {
          take(parent)
        }
      }
    },
    write: (path, work) => {
      steps.push({ path, kept: null })
      work(join(run.folder, path))
    },
    undo: () => {
      const lost: Array<{ path: string; kept: string }> = []
      const left = new Set<string>()
      for (const { path, kept } of steps.reverse()) {
        const absolute = join(run.folder, path)
        try {
          if (kept === null) {
            removeFileOrLink(absolute)
            removeEmptyParents(run.folder, path)
          } else {
            ensureParent(absolute)
            renameSync(kept, absolute)
            // The earlier file has replaced the one that could not be deleted.
            left.delete(path)
          }
        } catch {
          if (kept !== null) {
            lost.push({ path, kept })
          } else if (canBeAt(absolute)) {
            left.add(path)
          }
        }
      }
      if (left.size > 0) {
        try {
          writeFileSync(join(folder, MARK), JSON.stringify([...left]))
        } catch {
          // The mark is there either way. Only the names are missing in the message.
        }
      }
      return { lost, left: [...left] }
    },
    forget: () => {
      try {
        // First and on its own, because a file that is in use can keep the folder from being renamed or deleted.
        rmSync(join(folder, MARK), { force: true })
      } catch {
        // Accept stays refused when the folder cannot be renamed or deleted either.
      }
      let unused = join(run.runDir, `unused-${id}`)
      try {
        // By another name first, so a folder that cannot be deleted now does not look like one that is needed.
        renameSync(folder, unused)
      } catch {
        unused = folder
      }
      try {
        rmSync(unused, { recursive: true, force: true })
      } catch {
        // The folder is deleted with the run.
      }
    }
  }
}
