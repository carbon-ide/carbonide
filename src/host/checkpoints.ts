import { createHash, randomUUID } from 'node:crypto'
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
  check,
  objectSizes,
  privateRepository,
  READ_BATCH_BYTES,
  readObjects,
  repositoryArgs,
  runGit,
  writeEntries
} from './run-entries'
import {
  copyFile,
  ensureParent,
  entryAt,
  exactEntry,
  hashFile,
  hashFileAndBlob,
  removeEmptyParents,
  removeFileOrLink,
  writeJson
} from './run-files'
import { git, gitToFile, localGitFilters } from './run-git'
import { readExcluded, readStartDifferences } from './start-differences'

const REFS = 'refs/carbonide/checkpoints'
const TIMEOUT_MS = 120_000
const UNREADABLE_FILE = 'A file of the checkpoint could not be read.'
/** Git does not say whether the read or the write failed, and a full disk is what the user can do something about. */
const UNWRITTEN_FILE = 'A large file of the checkpoint could not be copied. Check that the disk has enough free space.'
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
   * The commit of the end of a turn, or null while the turn has no end. Throws when the end could not be saved, because the
   * files as they are now can have later edits.
   */
  end: (run: RunWorkspace, id: string) => string | null
  /**
   * The files that git left out of the isolated copy at the end of a turn. Undefined when that is not known, as for an
   * end that an older version saved.
   */
  excludedAtEnd: (run: RunWorkspace, id: string) => Set<string> | undefined
  /**
   * The files as they are now, as a tree of git. It has their exact bytes, because git can run a command of the project
   * to convert them. `since` names the checkpoint that the tree is compared with.
   */
  tree: (run: RunWorkspace, since?: string) => string
  /**
   * The turns that started and ended with the files as they are now, by their checkpoint. The exact permissions count only
   * at the start, because nothing goes back to an end. Throws when git cannot tell.
   */
  sameAsNow: (run: RunWorkspace) => SameTurns
  /**
   * Saves the files as they are now as the start and the end of these turns. Throws when that fails, or when the files are
   * not the ones that the turns had.
   */
  repeat: (run: RunWorkspace, turns: SameTurns) => void
}

/** Turns by their checkpoint, and a hash of the files that all of them started and ended with. */
export type SameTurns = { ids: string[]; files: string }

const END = '-end'

/** The end of a turn is saved next to the checkpoint before it. */
export function endOf(checkpointId: string): string {
  return `${checkpointId}${END}`
}

function definesHook(folder: string): boolean {
  return localGitFilters(folder).some((entry) => /^\w+\thook\./.test(entry))
}

/**
 * Throws when the project's own git config names a hook, because git would run its command in the host. A run starts only
 * without one, but it can be added later, and `core.hooksPath` turns off only the hooks in a folder.
 */
export function refuseHooks(run: RunWorkspace): void {
  // The repository of a plain copy is Carbonide's own.
  if (run.isolation === 'worktree' && definesHook(run.folder)) {
    throw new Error("The project's own git config now defines a hook. Remove its hook entries, then try again.")
  }
}

/**
 * Deletes the checkpoints of a run from the user's repository. They stay when git would run a hook for that, or cannot
 * delete them. Returns the name that they are under then, or null.
 */
export function removeCheckpointRefs(repository: string, runId: string): string | null {
  const refs = `${REFS}/${runId}`
  const listed = git(repository, ['for-each-ref', '--format=%(refname)', refs])
  if (!listed.ok) {
    return refs
  }
  if (!listed.stdout) {
    return null
  }
  let hooked = true
  try {
    hooked = definesHook(repository)
  } catch {
    // It is not known whether there is a hook. The run must still end.
  }
  if (hooked) {
    return refs
  }
  const commands = listed.stdout.split('\n').map((ref) => `delete ${ref}\n`)
  return git(repository, ['update-ref', '--stdin'], TIMEOUT_MS, commands.join('')).ok ? null : refs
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

/** The same for two copies only when all files have the same bytes and permissions. */
function hashEntries(entries: Map<string, FileEntry>): string {
  const files = [...entries].map(([path, { mode, oid, access }]) => JSON.stringify([path, mode, oid, access])).sort()
  return createHash('sha256').update(files.join('\n')).digest('hex')
}

function reasonOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

/** Git refuses these names, so one such file must not stop the checkpoint of all the others. */
function isGitName(path: string): boolean {
  return path.split('/').some((part) => ['.git', 'git~1'].includes(part.toLowerCase()))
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
 * that has another case on the disk. A disk that ignores case also finds a renamed file under its old name. Without
 * `listings`, that file counts too.
 */
function ownEntry(root: string, path: string, listings?: Map<string, string[]>): Stats | undefined {
  let folder = root
  let stat: Stats | undefined
  for (const part of path.split('/')) {
    if (stat && !stat.isDirectory()) {
      return undefined
    }
    stat = entryAt(join(folder, part))
    if (!stat || (listings && exactEntry(folder, part, listings) === null)) {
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

/** Removes the folders that a file left empty, but never the opened folder or one above it. */
function removeEmptyFolders(run: RunWorkspace, path: string): void {
  const opened = run.prefix.split('/')
  const parts = path.split('/')
  let shared = 0
  while (shared < parts.length - 1 && parts[shared] === opened[shared]) {
    shared += 1
  }
  removeEmptyParents(join(run.folder, ...parts.slice(0, shared)), parts.slice(shared).join('/'))
}

export function createCheckpoints(): Checkpoints {
  /** The object of each file that git already has, by the hash of the file. */
  const known = new Map<string, Map<string, string>>()
  /** By the file that notes the same for the next host. */
  const unsavedEnds = new Map<string, string | null>()

  function knownObjects(run: RunWorkspace): Map<string, string> {
    const objects = known.get(run.id) ?? new Map<string, string>()
    known.delete(run.id)
    known.set(run.id, objects)
    while (known.size > MAX_CACHED) {
      known.delete([...known.keys()][0]!)
    }
    return objects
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

  /** Reads the files, and stores the ones that git does not have yet. */
  function readFiles(run: RunWorkspace, since: string | null): Map<string, FileEntry> {
    prepareRepository(run)
    const objects = knownObjects(run)
    const walked = listFiles(run, since)
    const files = walked.files
      .filter((path) => !isGitName(path))
      .map((path) => {
        const key = hashFile(join(run.folder, path))
        if (key === null) {
          throw new Error(`${path} could not be read.`)
        }
        return { path, key, access: lstatSync(join(run.folder, path)).mode & 0o777 }
      })
    const missing = files.filter(({ key }) => !objects.has(key))
    const stored = new Map<string, string>()
    if (missing.length > 0) {
      const args = ['hash-object', '-w', '--stdin-paths', '--no-filters']
      const names = missing.map(({ path }) => quotedPath(path) ?? path)
      const ids = check(runGit(run, args, `${names.join('\n')}\n`), 'The files could not be saved.').split('\n')
      missing.forEach(({ path, key }, index) => {
        const oid = ids[index]!
        stored.set(path, oid)
        // An agent at work can write the file before git reads it, and put it back after. The object is then not the one of
        // this hash, so it is remembered only when one read of the file gives both.
        const found = hashFileAndBlob(join(run.folder, path), oid.length === 64 ? 'sha256' : 'sha1')
        if (found?.hash === key && found.oid === oid) {
          objects.set(key, oid)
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

  function currentTree(run: RunWorkspace, since: string | null = null): { tree: string; entries: Map<string, FileEntry> } {
    for (let attempt = 0; ; attempt += 1) {
      const entries = readFiles(run, since)
      try {
        return { tree: writeEntries(run, entries, 'The files could not be saved.'), entries }
      } catch (error) {
        // Git can have cleaned up an object that no checkpoint used, so everything is stored again once.
        known.delete(run.id)
        if (attempt > 0) {
          throw error
        }
      }
    }
  }

  function accessFile(run: RunWorkspace, id: string): string {
    return join(run.runDir, 'checkpoints', `${id}.json`)
  }

  function excludedFile(run: RunWorkspace, id: string): string {
    return join(run.runDir, 'checkpoints', `${id}.excluded`)
  }

  /** The sparse checkout can change after the turn, so its end keeps what git left out then. */
  function saveExcluded(run: RunWorkspace, id: string): void {
    try {
      writeJson(excludedFile(run, id), [...readExcluded(run, readStartDifferences(run))])
    } catch {
      // The checkpoint works without it. The turn can then list pulled files that git left out as deleted.
    }
  }

  function readExcludedAtEnd(run: RunWorkspace, turnId: string): Set<string> | undefined {
    try {
      return new Set(JSON.parse(readFileSync(excludedFile(run, endOf(turnId)), 'utf8')) as string[])
    } catch {
      return undefined
    }
  }

  function commitOf(run: RunWorkspace, id: string): string | null {
    if (run.isolation === 'copy' && !existsSync(privateRepository(run))) {
      return null
    }
    const found = runGit(run, ['rev-parse', '--verify', '--quiet', `${REFS}/${run.id}/${id}^{commit}`])
    return found.ok && found.stdout ? found.stdout : null
  }

  function saveFiles(run: RunWorkspace, id: string): void {
    let commit: string | null = null
    try {
      refuseHooks(run)
      const since = id.endsWith(END) ? commitOf(run, id.slice(0, -END.length)) : null
      const { tree, entries } = currentTree(run, since)
      // The parent tells later which commits the agent pulled during a turn, and keeps git from deleting them.
      const head = run.isolation === 'worktree' ? runGit(run, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) : null
      const parent = head?.ok ? ['-p', head.stdout] : []
      commit = check(
        runGit(run, ['commit-tree', tree, ...parent, '-m', 'Carbonide checkpoint'], undefined, IDENTITY),
        'The checkpoint could not be saved.'
      )
      const access = [...entries].flatMap(([path, entry]) => (entry.access === null ? [] : [[path, entry.access]]))
      mkdirSync(join(run.runDir, 'checkpoints'), { recursive: true })
      writeJson(accessFile(run, id), Object.fromEntries(access))
      if (run.isolation === 'worktree' && id.endsWith(END)) {
        saveExcluded(run, id)
      }
      saveRef(run, id, commit)
    } catch (error) {
      if (id.endsWith(END)) {
        noteUnsavedEnd(run, id, commit)
      }
      throw error
    }
  }

  function saveRef(run: RunWorkspace, id: string, commit: string): void {
    check(runGit(run, ['update-ref', `${REFS}/${run.id}/${id}`, commit]), 'The checkpoint could not be saved.')
  }

  function unsavedFile(run: RunWorkspace, id: string): string {
    return join(run.runDir, 'checkpoints', `${id}.unsaved`)
  }

  /** The files change after the turn, so a later try must not save them as its end. */
  function noteUnsavedEnd(run: RunWorkspace, id: string, commit: string | null): void {
    unsavedEnds.set(unsavedFile(run, id), commit)
    try {
      mkdirSync(join(run.runDir, 'checkpoints'), { recursive: true })
      writeFileSync(unsavedFile(run, id), commit ?? '')
    } catch {
      // This host still knows it. After a restart, the turn ends where the next one starts.
    }
  }

  /** The commit of an end whose ref could not be written, null when there is no commit, or undefined for every other end. */
  function unsavedEnd(run: RunWorkspace, id: string): string | null | undefined {
    const file = unsavedFile(run, id)
    if (!unsavedEnds.has(file) && existsSync(file)) {
      unsavedEnds.set(file, readFileSync(file, 'utf8') || null)
    }
    return unsavedEnds.get(file)
  }

  function endOfTurn(run: RunWorkspace, turnId: string): string | null {
    const id = endOf(turnId)
    const saved = commitOf(run, id)
    const unsaved = saved === null ? unsavedEnd(run, id) : undefined
    if (unsaved === undefined) {
      return saved
    }
    // Git deletes a commit without a ref after some weeks.
    if (unsaved === null || !runGit(run, ['cat-file', '-e', `${unsaved}^{commit}`]).ok) {
      throw new Error('The end of this turn could not be saved, so its changes cannot be told apart from later ones.')
    }
    try {
      saveRef(run, id, unsaved)
    } catch {
      // The next look tries again.
    }
    return unsaved
  }

  /**
   * A turn has no end when Carbonide closed during it. It ends where the next one starts, so its diff does not show the
   * edits of later turns. Each end is a tree of its own, because it also has the files of its own start that a newer rule
   * ignores. When Carbonide was there at the end but could not save it, only that end is tried again.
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
        if (endOfTurn(run, name) === null) {
          saveFiles(run, endOf(name))
        }
      } catch {
        // The diff of that turn says that its end is missing.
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

  /** Writes the objects to a folder first, so a read that fails changes no file of the run. */
  function stageObjects(run: RunWorkspace, oids: string[], folder: string): void {
    mkdirSync(folder, { recursive: true })
    const objects = objectSizes(run, oids, UNREADABLE_FILE)
    // Git writes a large file straight to the disk, so it is never in memory as a whole.
    for (const { oid, size } of objects.filter((object) => object.size > READ_BATCH_BYTES)) {
      const file = join(folder, oid)
      const written = gitToFile(run.folder, [...repositoryArgs(run), 'cat-file', 'blob', oid], file)
      if (!written || lstatSync(file).size !== size) {
        throw new Error(UNWRITTEN_FILE)
      }
    }
    const small = objects.filter(({ size }) => size <= READ_BATCH_BYTES)
    readObjects(run, small, UNREADABLE_FILE, (oid, content) => writeFileSync(join(folder, oid), content))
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
    refuseHooks(run)
    const target = readCheckpoint(run, id, commit)
    const { entries: current } = currentTree(run)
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
        // A link in the place of a parent folder is still there. It goes away below, and nothing looks behind it.
        const kept = ownEntry(run.folder, path)?.isDirectory() ? keptEntry(run, path, known) : null
        if (kept) {
          throw new Error(`${path} was a file, and now it is a folder with the ignored file ${kept}. Move that file first.`)
        }
      }
      for (const path of known) {
        if (part(path) && !target.has(path)) {
          changes.take(path)
          removeEmptyFolders(run, path)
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
        // When a mark stays, this restore fails too. After one that worked, the message with the only way out would be gone.
        removeMarks(run.runDir, changes)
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
    end: endOfTurn,
    excludedAtEnd: readExcludedAtEnd,
    tree: (run, since) => currentTree(run, since === undefined ? null : commitOf(run, since)).tree,
    sameAsNow: (run) => {
      if (run.isolation === 'copy' && !existsSync(privateRepository(run))) {
        return { ids: [], files: '' }
      }
      const prefix = `${REFS}/${run.id}/`
      const listed = check(
        runGit(run, ['for-each-ref', '--format=%(refname) %(tree)', prefix]),
        'The checkpoints could not be read.'
      )
      const trees = new Map(
        listed
          .split('\n')
          .filter(Boolean)
          .map((line) => line.slice(prefix.length).split(' ') as [string, string])
      )
      if (trees.size === 0) {
        return { ids: [], files: '' }
      }
      const { tree, entries } = currentTree(run)
      // A tree has only whether a file can be run. `repeat` would replace the other permissions that going back restores.
      const hasSameAccess = (id: string): boolean => {
        try {
          const access = JSON.parse(readFileSync(accessFile(run, id), 'utf8')) as Record<string, number>
          return [...entries].every(([path, entry]) => entry.access === null || access[path] === entry.access)
        } catch {
          return false
        }
      }
      const endsAsNow = (id: string): boolean => {
        const saved = trees.get(endOf(id))
        if (saved !== undefined) {
          return saved === tree
        }
        try {
          const end = endOfTurn(run, id)
          return end === null || check(runGit(run, ['rev-parse', `${end}^{tree}`]), UNREADABLE_FILE) === tree
        } catch {
          // The end was lost, so the turn can have had changes.
          return false
        }
      }
      const ids = [...trees.keys()].filter(
        (id) => !id.endsWith(END) && trees.get(id) === tree && hasSameAccess(id) && endsAsNow(id)
      )
      return { ids, files: hashEntries(entries) }
    },
    repeat: (run, { ids, files }) => {
      const [first] = ids
      if (first === undefined) {
        return
      }
      if (hashEntries(readFiles(run, null)) !== files) {
        throw new Error('The files are not the ones that these turns had.')
      }
      saveFiles(run, first)
      const commit = check(
        runGit(run, ['rev-parse', '--verify', `${REFS}/${run.id}/${first}^{commit}`]),
        'The checkpoint could not be saved.'
      )
      const names = ids.flatMap((id) => [id, endOf(id)])
      for (const name of names.slice(1)) {
        copyFile(accessFile(run, first), accessFile(run, name))
      }
      if (run.isolation === 'worktree') {
        ids.forEach((id) => saveExcluded(run, endOf(id)))
      }
      // One command for all of them, because a long thread can have many turns without changes.
      const updates = names.map((name) => `update ${REFS}/${run.id}/${name} ${commit}\n`).join('')
      check(runGit(run, ['update-ref', '--stdin'], updates), 'The checkpoint could not be saved.')
    }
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
  /** Marks the restore as finished, or throws when that fails and it can still be undone. */
  end: () => void
  /** Makes `forget` leave the folder with its mark, because the mark of an earlier restore that failed is lost. */
  keepMark: () => void
  /** Deletes what was taken, after the restore ended or was undone. */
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

/** Deletes the marks of all restores, the one of `last` at the end. When one cannot be deleted, the others are put back. */
function removeMarks(runDir: string, last: FileChanges): void {
  const removed: Array<{ mark: string; text: string }> = []
  try {
    for (const folder of markedFolders(runDir).filter((marked) => marked !== last.folder)) {
      const mark = join(folder, MARK)
      const text = readFileSync(mark, 'utf8')
      try {
        rmSync(mark, { force: true })
      } catch (error) {
        const reason = reasonOf(error, 'it is in use.')
        throw new Error(`the mark of an earlier restore that failed, ${mark}, could not be deleted: ${reason}`)
      }
      removed.push({ mark, text })
    }
    last.end()
  } catch (error) {
    for (const { mark, text } of removed) {
      try {
        writeFileSync(mark, text)
      } catch {
        // The undo makes the files incomplete again, so the mark of this restore has to keep the run from being accepted.
        last.keepMark()
      }
    }
    throw error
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
  const unused = join(run.runDir, `unused-${id}`)
  const taken = join(folder, TAKEN)
  /** `kept` is where the earlier file is, or null for a file that the restore wrote. */
  const steps: Array<{ path: string; kept: string | null }> = []
  let markNeeded = false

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

  function end(): void {
    try {
      // On its own, because a file that is in use can keep the folder from being renamed or deleted.
      rmSync(join(folder, MARK), { force: true })
    } catch {
      renameSync(folder, unused)
    }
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
        if (stat?.isSymbolicLink() || stat?.isFile()) {
          if (!known.has(parent)) {
            const kind = stat.isFile() ? 'file' : 'link'
            throw new Error(`${parent} was a folder, and now it is a ${kind} that git ignores. Move that ${kind} first.`)
          }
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
            removeEmptyFolders(run, path)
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
    end,
    keepMark: () => {
      markNeeded = true
    },
    forget: () => {
      if (markNeeded) {
        return
      }
      try {
        end()
      } catch {
        // Accept stays refused when the folder cannot be deleted either.
      }
      try {
        // By another name first, so a folder that cannot be deleted now does not look like one that is needed.
        renameSync(folder, unused)
      } catch {
        // It is deleted by its own name, or it already has the other one.
      }
      for (const left of [unused, folder]) {
        try {
          rmSync(left, { recursive: true, force: true })
        } catch {
          // The folder is deleted with the run.
        }
      }
    }
  }
}
