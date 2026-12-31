import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats
} from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'

const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0
/** An editor that saves by renaming can replace a file while it is read. The new file is then read instead. */
const MAX_ATTEMPTS = 3

export type ContainedFileOptions = {
  /** Largest file, in bytes, that is read. */
  maxBytes?: number
  /** Refuses a path that is a link itself, also when it leads to a file inside the root. */
  refuseLink?: boolean
  /** UTF-8 when it is left out. `latin1` keeps every byte, so the text can be written back unchanged. */
  encoding?: 'utf8' | 'latin1'
}

type Refusal =
  | { status: 'missing' }
  | { status: 'too-large' }
  /** Not readable, not a regular file, or not inside the root. */
  | { status: 'unreadable' }

export type ContainedRead = { status: 'ok'; text: string } | Refusal
export type ContainedBytes = { status: 'ok'; bytes: Buffer; mode: number } | Refusal
export type ContainedProbe = { status: 'ok'; text?: undefined } | Refusal

/** Reads a file after checking the opened file itself, so replacing its path cannot lead the read outside `root`. */
export function readContainedFile(
  root: string,
  absolutePath: string,
  options: ContainedFileOptions = {}
): ContainedRead {
  return useContainedFile<ContainedRead>(root, absolutePath, options, (fd, size) => ({
    status: 'ok',
    text: readOpenedFile(fd, size).toString(options.encoding ?? 'utf8')
  }))
}

/** Like `readContainedFile`, for the bytes and the permissions that the file had when it was checked. */
export function readContainedBytes(
  root: string,
  absolutePath: string,
  options: Omit<ContainedFileOptions, 'encoding'> = {}
): ContainedBytes {
  return useContainedFile<ContainedBytes>(root, absolutePath, options, (fd, size) => ({
    status: 'ok',
    bytes: readOpenedFile(fd, size),
    mode: fstatSync(fd).mode
  }))
}

/** Makes the same checks as `readContainedFile` without reading the file. */
export function probeContainedFile(
  root: string,
  absolutePath: string,
  options: ContainedFileOptions = {}
): ContainedProbe {
  return useContainedFile<ContainedProbe>(root, absolutePath, options, () => ({ status: 'ok' }))
}

/** The real path of `absolutePath`, or null when it leads outside `root`. */
export function containedPath(root: string, absolutePath: string): string | null {
  return containedRealPath(root, realpathSync(absolutePath))
}

export function isMissingError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return false
  }
  return error.code === 'ENOENT' || error.code === 'ENOTDIR'
}

function useContainedFile<T>(
  root: string,
  absolutePath: string,
  options: ContainedFileOptions,
  use: (fd: number, size: number) => T
): T | Refusal {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const result = tryContainedFile(root, absolutePath, options, use)
    if (result !== 'changed') {
      return result
    }
  }
  return { status: 'unreadable' }
}

function tryContainedFile<T>(
  root: string,
  absolutePath: string,
  { maxBytes, refuseLink }: ContainedFileOptions,
  use: (fd: number, size: number) => T
): T | Refusal | 'changed' {
  let fd: number | undefined
  try {
    fd = openSync(absolutePath, refuseLink ? OPEN_FLAGS | NO_FOLLOW : OPEN_FLAGS)
    // Windows has no flag that refuses a link when it is opened.
    if (refuseLink && !NO_FOLLOW && lstatSync(absolutePath).isSymbolicLink()) {
      return { status: 'unreadable' }
    }
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isFile()) {
      return { status: 'unreadable' }
    }
    const before = locateOpenedFile(root, absolutePath, fd, opened)
    if (before !== 'inside') {
      return before === 'changed' ? before : { status: 'unreadable' }
    }
    if (maxBytes !== undefined && opened.size > BigInt(maxBytes)) {
      return { status: 'too-large' }
    }
    // At most the checked size is read, so a file that grows now cannot pass the limit.
    const result = use(fd, Number(opened.size))
    const after = locateOpenedFile(root, absolutePath, fd, opened)
    if (after !== 'inside') {
      return after === 'changed' ? after : { status: 'unreadable' }
    }
    return result
  } catch (error) {
    return { status: isMissingError(error) ? 'missing' : 'unreadable' }
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

function containedRealPath(root: string, realPath: string): string | null {
  const realRoot = realpathSync(root)
  const contained = relative(realRoot, realPath)
  if (!contained || contained === '..' || contained.startsWith(`..${sep}`) || isAbsolute(contained)) {
    return null
  }
  return realPath
}

function descriptorRealPath(fd: number): string | null {
  if (process.platform !== 'linux') {
    return null
  }
  try {
    return realpathSync(`/proc/self/fd/${fd}`)
  } catch {
    return null
  }
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  if (left.dev !== 0n && right.dev !== 0n && left.dev !== right.dev) {
    return false
  }
  if (left.ino !== right.ino) {
    return false
  }
  // Some Windows network and virtual drives report no file ID.
  if (left.ino === 0n) {
    return left.size === right.size && left.mtimeNs === right.mtimeNs && left.birthtimeNs === right.birthtimeNs
  }
  return true
}

function openedFileStillNamed(fd: number, opened: BigIntStats, realPath: string): boolean {
  const named = lstatSync(realPath, { bigint: true })
  if (!named.isFile() || named.isSymbolicLink()) {
    return false
  }
  const confirm = openSync(realPath, OPEN_FLAGS)
  try {
    const confirmed = fstatSync(confirm, { bigint: true })
    const current = fstatSync(fd, { bigint: true })
    const again = lstatSync(realPath, { bigint: true })
    return (
      confirmed.isFile() &&
      sameFile(opened, confirmed) &&
      sameFile(current, confirmed) &&
      again.isFile() &&
      !again.isSymbolicLink() &&
      sameFile(confirmed, again)
    )
  } finally {
    closeSync(confirm)
  }
}

/** Tells where the opened file is, or that its path names another file by now. */
function locateOpenedFile(
  root: string,
  absolutePath: string,
  fd: number,
  opened: BigIntStats
): 'inside' | 'outside' | 'changed' {
  const descriptorPath = descriptorRealPath(fd)
  if (descriptorPath) {
    return containedRealPath(root, descriptorPath) ? 'inside' : 'outside'
  }
  const realPath = containedPath(root, absolutePath)
  if (!realPath) {
    return 'outside'
  }
  return openedFileStillNamed(fd, opened, realPath) ? 'inside' : 'changed'
}

/** Reads at most `size` bytes, so a file without an end cannot hold the read. */
export function readOpenedFile(fd: number, size: number): Buffer {
  const buffer = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const bytes = readSync(fd, buffer, offset, size - offset, offset)
    if (bytes === 0) {
      break
    }
    offset += bytes
  }
  return buffer.subarray(0, offset)
}
