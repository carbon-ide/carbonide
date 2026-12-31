import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type Stats
} from 'node:fs'
import * as nodePath from 'node:path'
import { basename, dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from 'node:path'
import { isFolderIdentity, type FolderIdentity } from '../shared/folder'

export { isFolderIdentity, type FolderIdentity }

/** Folders that belong to tools. Runs never review them, and Accept never writes into them. */
export const RUN_SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.carbonide', '.turbo', '.vercel'])

export function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    if (parent !== path) {
      return join(canonicalPath(parent), basename(path))
    }
    return resolve(path)
  }
}

export function isInside(parent: string, child: string): boolean {
  const from = canonicalPath(parent)
  const to = canonicalPath(child)
  const contained = relative(from, to)
  return contained === '' || (contained !== '..' && !contained.startsWith(`..${sep}`) && !isAbsolute(contained))
}

/**
 * Where a path is inside one of the folders, or null when it is in none. It reads only the text. On Windows, a mere look
 * at a path such as `//host/share` connects to that host and sends it the login of the user.
 */
export function placeInside(
  roots: string[],
  named: string,
  paths: Pick<typeof nodePath, 'isAbsolute' | 'parse' | 'relative' | 'resolve' | 'sep'> = nodePath
): string | null {
  const driveOf = (path: string): string => paths.parse(path).root.toLowerCase()
  for (const root of roots) {
    const target = paths.resolve(root, named)
    const inside = paths.relative(root, target)
    // `relative` ignores leading backslashes, so it can take a network path for one on a drive.
    if (
      driveOf(root) === driveOf(target) &&
      inside !== '..' &&
      !inside.startsWith(`..${paths.sep}`) &&
      !paths.isAbsolute(inside)
    ) {
      return inside
    }
  }
  return null
}

/** A folder that links may lead into. `names` are other paths that lead to it, as the text of a link can have them. */
export type LinkRoot = { folder: string; names?: string[] }

export type FollowedPath =
  /** `path` has no links any more. */
  | { ok: true; path: string; missing: boolean }
  | { ok: false; reason: 'outside' | 'loop' }

/** As many as Linux follows in one path. */
const MAX_LINKS = 40

/**
 * Follows the links in a path, but none that leads out of the roots. Each step is checked as text before anything looks at
 * it, because on Windows a mere look at a network path sends the login of the user to that host. A `..` in the target of a
 * link goes up from the folder that the steps before it really led to, as on the disk.
 */
export function followInside(roots: LinkRoot[], path: string): FollowedPath {
  const outside: FollowedPath = { ok: false, reason: 'outside' }
  const start = startInside(roots, path)
  if (!start) {
    return outside
  }
  let at = start.folder
  let rest = start.parts
  /** The folder itself is looked at too, because an agent can also replace it. */
  let isNew = true
  /** Set while the last steps are outside of the roots, where nothing can tell whether one of them is a link. */
  let unknown = false
  let links = 0
  for (;;) {
    if (isNew) {
      const stat = entryAt(at)
      if (!stat || (stat.isFile() && rest.length > 0)) {
        return { ok: true, path: join(at, ...rest), missing: true }
      }
      if (stat.isSymbolicLink()) {
        links += 1
        if (links > MAX_LINKS) {
          return { ok: false, reason: 'loop' }
        }
        const target = readlinkSync(at)
        // On Windows, a target such as `D:folder` also has a root, although it is not absolute.
        if (parse(target).root) {
          const next = startAtRoot(roots, target)
          if (!next) {
            return outside
          }
          at = next.folder
          rest = [...next.parts, ...rest]
          continue
        }
        at = dirname(at)
        rest = [...partsOf(target), ...rest]
      }
      isNew = false
    }
    const [part, ...others] = rest
    if (part === undefined) {
      return isInRoots(roots, at) ? { ok: true, path: at, missing: false } : outside
    }
    rest = others
    if (part === '..') {
      if (unknown) {
        return outside
      }
      at = dirname(at)
      continue
    }
    const next = join(at, part)
    const root = roots.find(({ folder, names = [] }) => [folder, ...names].some((name) => placeInside([name], next) === ''))
    at = root?.folder ?? next
    isNew = isInRoots(roots, at)
    unknown = !isNew
  }
}

function isInRoots(roots: LinkRoot[], path: string): boolean {
  return placeInside(roots.map(({ folder }) => folder), path) !== null
}

/** Undefined when nothing is there, also when a file is in the place of a parent folder. */
export function entryAt(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return undefined
    }
    throw error
  }
}

/**
 * Says whether a folder of the project, with slashes in its path, is a real folder and in no link. It looks at each folder
 * once.
 */
export function realFolders(root: string): (path: string) => boolean {
  const folders = new Map([['.', true]])
  const isFolder = (path: string): boolean => {
    const known =
      folders.get(path) ?? (isFolder(posix.dirname(path)) && entryAt(join(root, path))?.isDirectory() === true)
    folders.set(path, known)
    return known
  }
  return isFolder
}

function partsOf(path: string): string[] {
  return path.split(sep === '\\' ? /[\\/]/ : sep).filter((part) => part !== '' && part !== '.')
}

/**
 * The names that lead to a root. The text of the folders is tried first, because their real path needs a look at the disk.
 * The folder itself can be a link by now, so only the path to it is followed.
 */
const ROOT_NAMES = [
  ({ folder, names = [] }: LinkRoot) => [folder, ...names],
  ({ folder }: LinkRoot) => [join(canonicalPath(dirname(folder)), basename(folder))]
]

function startInside(roots: LinkRoot[], path: string): { folder: string; parts: string[] } | null {
  for (const namesOf of ROOT_NAMES) {
    for (const root of roots) {
      const place = placeInside(namesOf(root), path)
      if (place !== null) {
        return { folder: root.folder, parts: place.split(sep).filter(Boolean) }
      }
    }
  }
  return null
}

/** Like `startInside`, for the target of a link. It keeps each `..`, because the folder before it can be a link too. */
function startAtRoot(roots: LinkRoot[], target: string): { folder: string; parts: string[] } | null {
  const { root: top } = parse(target)
  const parts = partsOf(target.slice(top.length))
  const up = parts.indexOf('..')
  for (const namesOf of ROOT_NAMES) {
    for (const root of roots) {
      for (let length = 0; length <= (up < 0 ? parts.length : up); length += 1) {
        if (placeInside(namesOf(root), join(top, ...parts.slice(0, length))) === '') {
          return { folder: root.folder, parts: parts.slice(length) }
        }
      }
    }
  }
  return null
}

// The device number is left out because it can change when the computer restarts or a drive is mounted again.
export function folderIdentity(path: string): FolderIdentity | null {
  try {
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isDirectory()) {
      return null
    }
    // Disks without a creation time report zero or the last change time, which does not identify the folder.
    const hasBirthtime = stat.birthtimeNs > 0n && stat.birthtimeNs !== stat.ctimeNs
    return { ino: String(stat.ino), birthtime: hasBirthtime ? String(stat.birthtimeNs) : null }
  } catch {
    return null
  }
}

export function isSameFolder(path: string, saved: FolderIdentity | null): boolean {
  if (!saved) {
    return false
  }
  try {
    const stat = lstatSync(path, { bigint: true })
    return (
      stat.isDirectory() &&
      String(stat.ino) === saved.ino &&
      (saved.birthtime === null || String(stat.birthtimeNs) === saved.birthtime)
    )
  } catch {
    return false
  }
}

/** True when two names lead to one file or folder. Windows file numbers are too large for a plain number. */
export function sameDirectoryEntry(left: string, right: string): boolean {
  try {
    const leftStat = lstatSync(left, { bigint: true })
    const rightStat = lstatSync(right, { bigint: true })
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino
  } catch {
    return false
  }
}

export function hashContent(content: Buffer, mode: number): string {
  return createHash('sha256').update(`mode:${mode & 0o777}\n`).update(content).digest('hex')
}

/** Hashes a file with its own mode, with another mode, or with `null` for its content alone. */
export function hashFile(path: string, mode?: number | null): string | null {
  let fd: number | undefined
  try {
    const hash = createHash('sha256')
    if (mode !== null) {
      hash.update(`mode:${(mode ?? lstatSync(path).mode) & 0o777}\n`)
    }
    fd = openSync(path, 'r')
    addContent(hash, fd)
    return hash.digest('hex')
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

/**
 * The hash of `hashFile` and the id that git has for the same bytes, from one read. Two reads could see two versions of a
 * file that is written in between.
 */
export function hashFileAndBlob(path: string, algorithm: 'sha1' | 'sha256'): { hash: string; oid: string } | null {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const { mode, size } = fstatSync(fd)
    const hash = createHash('sha256').update(`mode:${mode & 0o777}\n`)
    const blob = createHash(algorithm).update(`blob ${size}\0`)
    addContent({ update: (chunk) => [hash, blob].forEach((each) => each.update(chunk)) }, fd)
    return { hash: hash.digest('hex'), oid: blob.digest('hex') }
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

/** Returns the size of the content. */
function addContent(hash: { update: (chunk: Buffer) => unknown }, fd: number): number {
  const buffer = Buffer.alloc(64 * 1024)
  let size = 0
  for (;;) {
    const bytes = readSync(fd, buffer, 0, buffer.length, null)
    if (bytes === 0) {
      return size
    }
    hash.update(buffer.subarray(0, bytes))
    size += bytes
  }
}

/**
 * Hashes the content of a regular file, and returns null for anything else. An agent can put a link or a device in the
 * place of a file. A device can have no end, and on Windows a link can lead to a host that then gets the user's login.
 */
export function hashRegularFile(path: string): { hash: string; size: number } | null {
  let fd: number | undefined
  try {
    // Windows has no flag against links, so the path is checked before it is opened.
    if (!lstatSync(path).isFile()) {
      return null
    }
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    // Another file can be there since the check.
    if (!fstatSync(fd).isFile()) {
      return null
    }
    const hash = createHash('sha256')
    const size = addContent(hash, fd)
    return { hash: hash.digest('hex'), size }
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

export function pathPresent(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function directoryEntries(dir: string, listings?: Map<string, string[]>): string[] {
  const cached = listings?.get(dir)
  if (cached) {
    return cached
  }
  const entries = readdirSync(dir)
  listings?.set(dir, entries)
  return entries
}

export function exactEntry(dir: string, name: string, listings?: Map<string, string[]>): string | null {
  try {
    return directoryEntries(dir, listings).find((entry) => entry === name) ?? null
  } catch {
    return null
  }
}

export function caseInsensitiveMatch(dir: string, name: string, listings?: Map<string, string[]>): string | null {
  try {
    const lower = name.toLowerCase()
    return directoryEntries(dir, listings).find((entry) => entry.toLowerCase() === lower) ?? null
  } catch {
    return null
  }
}

export function pathExistsExact(root: string, relativePath: string): boolean {
  const parts = relativePath.split('/').filter(Boolean)
  let current = root
  for (const part of parts) {
    const match = exactEntry(current, part)
    if (!match) {
      return false
    }
    current = join(current, match)
    try {
      if (lstatSync(current).isSymbolicLink()) {
        return false
      }
    } catch {
      return false
    }
  }
  return existsSync(current)
}

// Some Node versions make a non-recursive rmSync follow a link to a folder and throw. unlinkSync never follows it.
export function removeFileOrLink(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
}

export function removeEmptyParents(root: string, relativePath: string): void {
  let current = dirname(join(root, relativePath))
  const resolvedRoot = resolve(root)
  while (resolve(current).startsWith(`${resolvedRoot}${sep}`)) {
    try {
      rmdirSync(current)
    } catch (error) {
      // An interruption can leave the outer folders of a path whose inner folders are already gone.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return
      }
    }
    current = dirname(current)
  }
}

export function ensureParent(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
}

export function copyFile(from: string, to: string): void {
  ensureParent(to)
  try {
    if (lstatSync(to).isSymbolicLink() || lstatSync(to).isDirectory()) {
      rmSync(to, { recursive: true, force: true })
    }
  } catch {
    // The destination may not exist yet.
  }
  const temp = join(dirname(to), `.carbonide-copy-${randomUUID()}`)
  try {
    // Disks that can share blocks make the copy without using more space.
    copyFileSync(from, temp, constants.COPYFILE_FICLONE)
    try {
      chmodSync(temp, lstatSync(from).mode)
    } catch {
      // Keep the copied bytes even if the mode cannot be restored.
    }
    renameSync(temp, to)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

/** Makes sure the content is on the disk, so a power cut cannot leave an empty file behind a finished rename. */
export function flushFile(path: string): void {
  let fd: number
  try {
    fd = openSync(path, process.platform === 'win32' ? 'r+' : 'r')
  } catch {
    // A read-only file on Windows cannot be opened for this.
    return
  }
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Makes sure the names in a folder are on the disk. A flushed file can still lose its new name in a power cut. */
export function flushFolder(path: string): void {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    // Windows cannot open a folder for this.
    return
  }
  try {
    fsyncSync(fd)
  } catch (error) {
    // Some disks do not support this for folders. A disk that failed to write is another matter.
    if (['EIO', 'ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw error
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * Throws only when nothing was saved, so the earlier file is still there. The caller flushes the folder, because the disk
 * can report a failed flush only once.
 */
export function replaceJson(path: string, value: unknown): void {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
    flushFile(temp)
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

/** Throws only when nothing was saved, so the earlier file is still there. */
export function writeJson(path: string, value: unknown): void {
  replaceJson(path, value)
  try {
    flushFolder(dirname(path))
  } catch {
    // The new file is already in place.
  }
}
