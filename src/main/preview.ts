import { constants } from 'node:fs'
import { open, realpath, type FileHandle } from 'node:fs/promises'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import { MAX_FILE_BYTES, type FilePreview, type PreviewRequest, type PreviewResult } from '../shared/chat'
import { isInside, reachesNetwork } from './links'

const MAX_TEXT_BYTES = 1024 * 1024
const MAX_ZIP_ENTRIES = 2000
const MAX_READ_PART = 1024 * 1024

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

/** Reads in parts, so a read that nobody needs any more can end between them. */
async function readStart(file: FileHandle, bytes: number, signal?: AbortSignal): Promise<Buffer<ArrayBuffer>> {
  signal?.throwIfAborted()
  const buffer = Buffer.alloc(bytes)
  let offset = 0
  while (offset < bytes) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(buffer, offset, Math.min(bytes - offset, MAX_READ_PART), offset)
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

/**
 * `bases` gives access to network folders, so it may hold only folders that this process knows the user opened. After
 * `signal`, the answer is an error, because nobody waits for the file any more.
 */
export async function readPreview({ path, bases }: PreviewRequest, signal?: AbortSignal): Promise<PreviewResult> {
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
      return { ok: true, preview: { ...about, ...binary, data: new Uint8Array(await readStart(file, size, signal)) } }
    }
    if (extension === '.zip') {
      const listed = zipEntries(await readStart(file, size, signal))
      const preview: FilePreview = listed
        ? { ...about, kind: 'zip', ...listed }
        : { ...about, kind: 'unsupported', reason: 'This ZIP file could not be read.' }
      return { ok: true, preview }
    }
    const start = await readStart(file, Math.min(size, MAX_TEXT_BYTES), signal)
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
