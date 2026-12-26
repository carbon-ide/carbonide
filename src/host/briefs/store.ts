import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import {
  BRIEFS_DIR,
  briefPath,
  briefTarget,
  isEmptyDoc,
  parseBriefDoc,
  serializeBriefDoc,
  type BriefDoc,
  type BriefTarget
} from './format'

const MAX_FILE_BYTES =1024 * 1024
const READ_CHUNK_BYTES = 64 * 1024
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

export type StoredDoc = { target: BriefTarget; doc: BriefDoc }

export type StoredBriefs = {
  /** Keyed by the path below `.carbon/briefs`. */
  docs: Map<string, StoredDoc>
  /** What is wrong with each path that was left alone. */
  problems: Map<string, string>
}

export type UpdateResult = { ok: true; changed: boolean } | { ok: false; error: string }

export type ReadResult = { ok: true; doc: BriefDoc | null } | { ok: false; error: string }

export function readAllBriefs(root: string): StoredBriefs {
  const stored: StoredBriefs = { docs: new Map(), problems: new Map() }
  const folder = checkFolders(root, BRIEFS_DIR.split('/'))
  if (folder.status === 'ok') {
    for (const name of ['files', 'groups']) {
      walk(root, name, stored)
    }
  } else if (folder.status === 'refused') {
    stored.problems.set('', folder.error)
  }
  return stored
}

function walk(root: string, path: string, stored: StoredBriefs): void {
  const full = join(root, BRIEFS_DIR, path)
  let entries
  try {
    const stat = lstatSync(full)
    if (!stat.isDirectory()) {
      stored.problems.set(path, stat.isSymbolicLink() ? 'is a symlink' : 'is not a folder')
      return
    }
    entries = readdirSync(full, { withFileTypes: true })
  } catch (error) {
    if (!isMissing(error)) {
      stored.problems.set(path, 'could not be read')
    }
    return
  }
  for (const entry of entries) {
    const child = `${path}/${entry.name}`
    if (entry.isDirectory()) {
      walk(root, child, stored)
      continue
    }
    if (!entry.name.endsWith('.json')) {
      // It can stand for a folder with briefs, which are not read, so that must not look like no briefs.
      if (entry.isSymbolicLink()) {
        stored.problems.set(child, 'is a symlink')
      }
      continue
    }
    const target = briefTarget(child)
    if (!target) {
      stored.problems.set(child, 'does not belong to a source file or group')
      continue
    }
    const read = readDoc(root, child, target)
    if (!read.ok) {
      stored.problems.set(child, read.error)
    } else if (read.doc) {
      stored.docs.set(child, { target, doc: read.doc })
    }
  }
}

/** The saved briefs of one file or group, or null when there are none. */
export function readBriefDoc(root: string, target: BriefTarget): ReadResult {
  const path = briefPath(target)
  if (!path) {
    return { ok: false, error: 'That path cannot have briefs.' }
  }
  const folder = checkFolders(root, briefFolders(path))
  if (folder.status === 'refused') {
    return { ok: false, error: `${folder.path} ${folder.error}.` }
  }
  const read: ReadResult =
    folder.status === 'missing' ? { ok: true, doc: null } : readDoc(root, path, target)
  return read.ok ? read : { ok: false, error: `${BRIEFS_DIR}/${path} ${read.error}.` }
}

function briefFolders(path: string): string[] {
  return `${BRIEFS_DIR}/${path}`.split('/').slice(0, -1)
}

/**
 * Applies `change` to the newest briefs on disk and writes them back only when they differ. A file
 * with other formatting but the same briefs is left alone. A file without briefs is removed.
 * With `dryRun` it only tells what would happen.
 */
export function updateBriefDoc(
  root: string,
  target: BriefTarget,
  change: (current: BriefDoc | null) => BriefDoc,
  dryRun = false
): UpdateResult {
  const path = briefPath(target)
  if (!path) {
    return { ok: false, error: 'That path cannot have briefs.' }
  }
  const folders = briefFolders(path)
  const read = readBriefDoc(root, target)
  if (!read.ok) {
    return read
  }
  const next = change(read.doc)
  const text = serializeBriefDoc(next)
  if (read.doc ? serializeBriefDoc(read.doc) === text : isEmptyDoc(next)) {
    return { ok: true, changed: false }
  }
  // A larger file would be written but never read again.
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
    return { ok: false, error: `${BRIEFS_DIR}/${path} would be too large.` }
  }
  if (dryRun) {
    return { ok: true, changed: true }
  }
  const full = join(root, BRIEFS_DIR, path)
  try {
    if (isEmptyDoc(next)) {
      rmSync(full)
      removeEmptyFolders(root, folders)
    } else {
      makeFolders(root, folders)
      writeSafely(full, text)
    }
    return { ok: true, changed: true }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error'
    return { ok: false, error: `${BRIEFS_DIR}/${path} could not be written: ${reason}` }
  }
}

/** Renames a brief file whose new path differs only in case. A folder can differ too, so each part is renamed. */
export function renameBriefCase(root: string, from: BriefTarget, to: BriefTarget): UpdateResult {
  const [before, after] = [briefPath(from), briefPath(to)]
  if (!before || !after || before.toLowerCase() !== after.toLowerCase()) {
    return { ok: false, error: 'That path cannot have briefs.' }
  }
  const folder = checkFolders(root, `${BRIEFS_DIR}/${before}`.split('/').slice(0, -1))
  if (folder.status === 'refused') {
    return { ok: false, error: `${folder.path} ${folder.error}.` }
  }
  const names = after.split('/')
  let parent = join(root, BRIEFS_DIR)
  try {
    for (const [depth, old] of before.split('/').entries()) {
      const name = names[depth] ?? old
      if (name !== old) {
        // On a disk that knows case, the other name can be another file. That one must stay.
        if (existsSync(join(parent, name)) && !isSameFile(join(parent, old), join(parent, name))) {
          return { ok: false, error: `${BRIEFS_DIR}/${after} already exists.` }
        }
        renameSync(join(parent, old), join(parent, name))
      }
      parent = join(parent, name)
    }
    return { ok: true, changed: true }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error'
    return { ok: false, error: `${BRIEFS_DIR}/${before} could not be renamed: ${reason}` }
  }
}

/** Two paths that lead to one file, as names in other case do on a disk that ignores case. */
export function isSameFile(left: string, right: string): boolean {
  try {
    const [first, second] = [left, right].map((path) => lstatSync(path, { bigint: true }))
    return !!first && !!second && first.ino !== 0n && first.ino === second.ino && first.dev === second.dev
  } catch {
    return false
  }
}

function readDoc(root: string, path: string, target: BriefTarget): ReadResult {
  const read = readSmallFile(join(root, BRIEFS_DIR, path))
  if (!read.ok) {
    return read
  }
  if (read.text === null) {
    return { ok: true, doc: null }
  }
  const parsed = parseBriefDoc(read.text, target)
  return parsed.ok ? { ok: true, doc: parsed.doc } : { ok: false, error: parsed.detail }
}

/**
 * Reads a file that the opened project controls. A symlink, a pipe, a device or a large file is
 * refused, so the read cannot block the host or fill its memory. The text is null without a file.
 * `latin1` keeps every byte as one character.
 */
export function readSmallFile(
  full: string,
  encoding: 'utf8' | 'latin1' = 'utf8'
): { ok: true; text: string | null } | { ok: false; error: string } {
  let fd: number | undefined
  try {
    if (lstatSync(full).isSymbolicLink()) {
      return { ok: false, error: 'is a symlink' }
    }
    fd = openSync(full, READ_FLAGS)
    if (!fstatSync(fd).isFile()) {
      return { ok: false, error: 'is not a file' }
    }
    const text = readBounded(fd)?.toString(encoding) ?? null
    return text === null ? { ok: false, error: 'is too large' } : { ok: true, text }
  } catch (error) {
    return isMissing(error) ? { ok: true, text: null } : { ok: false, error: 'could not be read' }
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

/** Null when there is more than the limit. The reported size is not used, as files in `/proc` can report 0. */
function readBounded(fd: number): Buffer | null {
  const chunks: Buffer[] = []
  let total = 0
  while (total <= MAX_FILE_BYTES) {
    const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, MAX_FILE_BYTES + 1 - total))
    const bytes = readSync(fd, chunk, 0, chunk.length, null)
    if (bytes === 0) {
      return Buffer.concat(chunks)
    }
    chunks.push(chunk.subarray(0, bytes))
    total += bytes
  }
  return null
}

type FolderCheck =
  | { status: 'ok' }
  | { status: 'missing' }
  | { status: 'refused'; path: string; error: string }

/** Checks every folder below the project root, so a symlink cannot lead out of the project. */
export function checkFolders(root: string, folders: readonly string[]): FolderCheck {
  for (let depth = 1; depth <= folders.length; depth += 1) {
    const path = folders.slice(0, depth).join('/')
    try {
      const stat = lstatSync(join(root, path))
      if (!stat.isDirectory()) {
        const error = stat.isSymbolicLink() ? 'is a symlink' : 'is not a folder'
        return { status: 'refused', path, error }
      }
    } catch (error) {
      return isMissing(error)
        ? { status: 'missing' }
        : { status: 'refused', path, error: 'could not be read' }
    }
  }
  return { status: 'ok' }
}

function makeFolders(root: string, folders: readonly string[]): void {
  for (let depth = 1; depth <= folders.length; depth += 1) {
    const full = join(root, ...folders.slice(0, depth))
    try {
      mkdirSync(full)
    } catch (error) {
      if (errorCode(error) !== 'EEXIST' || !lstatSync(full).isDirectory()) {
        throw error
      }
    }
  }
}

function removeEmptyFolders(root: string, folders: readonly string[]): void {
  // `.carbon/briefs/files` and `.carbon/briefs/groups` stay.
  for (let depth = folders.length; depth > 3; depth -= 1) {
    try {
      rmdirSync(join(root, ...folders.slice(0, depth)))
    } catch {
      return
    }
  }
}

function writeSafely(full: string, text: string): void {
  const temp = `${full}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, text, { encoding: 'utf8', flag: 'wx' })
    renameSync(temp, full)
  } catch (error) {
    rmSync(temp, { force: true })
    // Node adds `, open '<path>'`. The random name in it would make each failure look like a new one.
    if (error instanceof Error) {
      error.message = error.message.replace(/, \w+ '.*$/s, '')
    }
    throw error
  }
}

function isMissing(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined
}
