import { constants } from 'node:fs'
import { lstat, open, readlink, realpath, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { MAX_FILE_BYTES, type FilePreview, type PreviewRequest, type PreviewResult } from '../shared/chat'

const MAX_TEXT_BYTES = 1024 * 1024
const MAX_ZIP_ENTRIES = 2000
/** As many links as Linux follows for one path. */
const MAX_LINKS = 40

const BINARY_TYPES: Record<string, { kind: 'image' | 'video' | 'pdf'; mimeType: string }> = {
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.gif': { kind: 'image', mimeType: 'image/gif' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.bmp': { kind: 'image', mimeType: 'image/bmp' },
  '.avif': { kind: 'image', mimeType: 'image/avif' },
  '.svg': { kind: 'image', mimeType: 'image/svg+xml' },
  '.mp4': { kind: 'video', mimeType: 'video/mp4' },
  '.m4v': { kind: 'video', mimeType: 'video/mp4' },
  '.mov': { kind: 'video', mimeType: 'video/mp4' },
  '.webm': { kind: 'video', mimeType: 'video/webm' },
  '.ogv': { kind: 'video', mimeType: 'video/ogg' },
  '.pdf': { kind: 'pdf', mimeType: 'application/pdf' }
}

const TEXT_KINDS: Record<string, 'markdown' | 'html' | 'csv'> = {
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.markdown': 'markdown',
  '.html': 'html',
  '.htm': 'html',
  '.csv': 'csv',
  '.tsv': 'csv'
}

function isInside(folder: string, path: string): boolean {
  const from = relative(folder, path)
  return from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from)
}

/** Opening a path on another computer sends the user's Windows login there, and the path can come from an agent. */
function isNetworkPath(path: string): boolean {
  return /^[\\/]{2}/.test(path)
}

/**
 * The link targets that are followed on Windows wherever they lead: a full path on a drive, or a relative path. One that
 * starts with a separator can be an NT path such as `\Device\Mup`, which leads to another computer, and `readlink` does
 * not say so. Of those, only a share path inside an open folder is followed.
 */
const WINDOWS_TARGET = /^(?:[a-z]:[\\/]|(?![\\/]|[a-z]:))/i
/** Windows can store this before a full path on a drive. With `..`, the path could leave the drive again. */
const DRIVE_PREFIX = /^\\\?\?\\(?=[a-z]:[\\/])(?!.*[\\/]\.\.(?:[\\/]|$))/is

/** A server, a share and the rest, but not the `\\?\` or `\\.\` form. */
const SHARE_PATH = /^[\\/]{2}(?![?.]+[\\/])[^\\/]+[\\/](?!\.{1,2}(?:[\\/]|$))[^\\/]+(.*)$/s

/**
 * Whether this is a normal network path whose `..` never climb above its share. Node stops them at the share when it
 * normalizes a path, so one that leaves the share would look like it stays inside.
 */
function isSharePath(path: string): boolean {
  const rest = SHARE_PATH.exec(path)?.[1]
  if (rest === undefined) {
    return false
  }
  let depth = 0
  for (const name of rest.split(/[\\/]/)) {
    if (name === '..') {
      depth -= 1
    } else if (name && name !== '.') {
      depth += 1
    }
    if (depth < 0) {
      return false
    }
  }
  return true
}

/** The first link on the way from `folder` to `path`, and where the whole path leads through it. */
async function firstLink(folder: string, path: string): Promise<{ target: string; path: string } | null> {
  const names = relative(folder, path).split(sep).filter(Boolean)
  let at = folder
  for (const [index, name] of names.entries()) {
    at = join(at, name)
    const stats = await lstat(at).catch(() => null)
    if (!stats) {
      return null
    }
    if (stats.isSymbolicLink()) {
      const stored = await readlink(at)
      // Elsewhere a backslash is part of a name.
      const target = process.platform === 'win32' ? stored.replace(DRIVE_PREFIX, '') : stored
      return { target, path: resolve(dirname(at), target, ...names.slice(index + 1)) }
    }
  }
  return null
}

/**
 * Follows the links of a path by hand, because opening it or asking for its real path would already reach the other
 * computer. The user opened the folders in `bases`, so those may be on one.
 */
async function reachesNetwork(path: string, bases: string[]): Promise<boolean> {
  const baseOf = (candidate: string): string | undefined => bases.find((base) => isInside(base, candidate))
  const refused = (candidate: string): boolean => isNetworkPath(candidate) && !baseOf(candidate)
  const refusedTarget = (target: string): boolean =>
    process.platform === 'win32'
      ? !WINDOWS_TARGET.test(target) && !(isSharePath(target) && baseOf(target))
      : refused(target)
  let current = path
  for (let links = 0; links < MAX_LINKS; links += 1) {
    if (refused(current)) {
      return true
    }
    let link: Awaited<ReturnType<typeof firstLink>>
    try {
      link = await firstLink(baseOf(current) ?? parse(current).root, current)
    } catch {
      // Nobody can tell where a link leads that cannot be read.
      return true
    }
    if (!link) {
      return false
    }
    if (refusedTarget(link.target)) {
      return true
    }
    current = link.path
  }
  return true
}

/** Reads the names in a ZIP file from its table of contents. Nothing is unpacked. */
export function zipEntries(data: Buffer): { entries: Array<{ name: string; size: number }>; truncated: boolean } | null {
  const END_BYTES = 22
  let end = data.length - END_BYTES
  const lowest = Math.max(0, end - 0xffff)
  while (end >= lowest && data.readUInt32LE(end) !== 0x06054b50) {
    end -= 1
  }
  if (end < lowest) {
    return null
  }
  const entries: Array<{ name: string; size: number }> = []
  const total = data.readUInt16LE(end + 10)
  let offset = data.readUInt32LE(end + 16)
  while (entries.length < Math.min(total, MAX_ZIP_ENTRIES)) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) {
      return null
    }
    const nameLength = data.readUInt16LE(offset + 28)
    entries.push({
      name: data.toString('utf8', offset + 46, offset + 46 + nameLength),
      size: data.readUInt32LE(offset + 24)
    })
    offset += 46 + nameLength + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32)
  }
  return { entries, truncated: total > entries.length }
}

async function readStart(file: FileHandle, bytes: number): Promise<Buffer<ArrayBuffer>> {
  const buffer = Buffer.alloc(bytes)
  let offset = 0
  while (offset < bytes) {
    const { bytesRead } = await file.read(buffer, offset, bytes - offset, offset)
    if (bytesRead === 0) {
      break
    }
    offset += bytesRead
  }
  return buffer.subarray(0, offset)
}

async function openFirst(paths: string[], bases: string[]): Promise<{ file: FileHandle; path: string } | null> {
  for (const path of paths) {
    if (await reachesNetwork(path, bases)) {
      continue
    }
    try {
      // Without O_NONBLOCK, opening a named pipe would wait for a writer.
      const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
      if ((await file.stat()).isFile()) {
        return { file, path }
      }
      await file.close()
    } catch {
      // The next folder may have it.
    }
  }
  return null
}

/** `bases` gives access to network folders, so it may hold only folders that this process knows the user opened. */
export async function readPreview({ path, bases }: PreviewRequest): Promise<PreviewResult> {
  const candidates = isAbsolute(path) ? [path] : bases.map((base) => resolve(base, path))
  const opened = await openFirst(candidates, bases)
  if (!opened) {
    return { ok: false, error: `${basename(path) || path} could not be opened.` }
  }
  const { file } = opened
  try {
    const real = await realpath(opened.path).catch(() => opened.path)
    const realBases = await Promise.all(bases.map((base) => realpath(base).catch(() => base)))
    const about = {
      path: opened.path,
      name: basename(opened.path),
      outside: !realBases.some((base) => isInside(base, real))
    }
    const { size } = await file.stat()
    const extension = extname(opened.path).toLowerCase()
    const binary = BINARY_TYPES[extension]
    if ((binary || extension === '.zip') && size > MAX_FILE_BYTES) {
      const reason = `This file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MiB, so it cannot be shown here.`
      return { ok: true, preview: { ...about, kind: 'unsupported', reason } }
    }
    if (binary) {
      return { ok: true, preview: { ...about, ...binary, data: new Uint8Array(await readStart(file, size)) } }
    }
    if (extension === '.zip') {
      const listed = zipEntries(await readStart(file, size))
      const preview: FilePreview = listed
        ? { ...about, kind: 'zip', ...listed }
        : { ...about, kind: 'unsupported', reason: 'This ZIP file could not be read.' }
      return { ok: true, preview }
    }
    const start = await readStart(file, Math.min(size, MAX_TEXT_BYTES))
    if (start.includes(0)) {
      return { ok: true, preview: { ...about, kind: 'unsupported', reason: 'This type of file cannot be shown here.' } }
    }
    return {
      ok: true,
      preview: {
        ...about,
        kind: TEXT_KINDS[extension] ?? 'text',
        text: start.toString('utf8'),
        truncated: size > MAX_TEXT_BYTES
      }
    }
  } catch {
    return { ok: false, error: `${basename(path) || path} could not be read.` }
  } finally {
    await file.close()
  }
}
