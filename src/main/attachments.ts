import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import {
  MAX_ATTACHMENTS,
  fileProblem,
  mediaKind,
  pathProblem,
  replaceControlCharacters,
  type ChatFile,
  type FilesResult
} from '../shared/chat'

const KEEP_MS = 30 * 24 * 60 * 60 * 1000
/** Linux allows at most 255 bytes for a file name. */
const MAX_NAME_BYTES = 200

function savedDir(userDataDir: string): string {
  return join(userDataDir, 'chat-attachments')
}

/** The start of the text that fits into the limit, without cutting a character. */
function cutToBytes(text: string, limit: number): string {
  let bytes = 0
  let end = 0
  for (const character of text) {
    bytes += Buffer.byteLength(character)
    if (bytes > limit) {
      break
    }
    end += character.length
  }
  return text.slice(0, end)
}

/** A name that every system accepts, without a way out of its folder. */
export function safeFileName(name: string): string {
  const cleaned = replaceControlCharacters(basename(name.replace(/\\/g, '/')), '_')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/^\.+|[. ]+$/g, '')
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(cleaned)?.[0] ?? ''
  const stem = cleaned.slice(0, cleaned.length - extension.length)
  return cutToBytes(stem, MAX_NAME_BYTES - extension.length) + extension || 'attachment'
}

async function describeFile(path: string): Promise<ChatFile | string> {
  const full = path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path
  if (!isAbsolute(full)) {
    return `${path} is not a full path.`
  }
  const refused = pathProblem(full)
  if (refused) {
    return refused
  }
  const name = basename(full) || full
  try {
    const stats = await stat(full)
    if (stats.isDirectory()) {
      return { kind: 'folder', path: full, name, size: 0 }
    }
    if (!stats.isFile()) {
      return `${name} is not a file or a folder.`
    }
    const file: ChatFile = { kind: mediaKind(full) ?? 'file', path: full, name, size: stats.size }
    return fileProblem(file) ?? file
  } catch {
    return `${name} could not be read.`
  }
}

export async function describeFiles(paths: string[]): Promise<FilesResult> {
  const described = await Promise.all(paths.slice(0, MAX_ATTACHMENTS).map(describeFile))
  const errors = described.filter((entry): entry is string => typeof entry === 'string')
  if (paths.length > MAX_ATTACHMENTS) {
    errors.push(`Only the first ${MAX_ATTACHMENTS} files were attached.`)
  }
  return { files: described.filter((entry): entry is ChatFile => typeof entry !== 'string'), errors }
}

/** Each file gets a folder of its own, so two pasted images can both be called `image.png`. */
export async function saveAttachment(userDataDir: string, name: string, data: Uint8Array): Promise<FilesResult> {
  const fileName = safeFileName(name)
  const problem = fileProblem({ kind: mediaKind(fileName) ?? 'file', name: fileName, size: data.byteLength })
  if (problem) {
    return { files: [], errors: [problem] }
  }
  const dir = join(savedDir(userDataDir), randomUUID())
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, fileName), data, { mode: 0o600 })
  } catch {
    return { files: [], errors: [`${fileName} could not be saved.`] }
  }
  return describeFiles([join(dir, fileName)])
}

/** Removes saved attachments that no recent conversation can still use. */
export async function removeOldAttachments(userDataDir: string, now = Date.now()): Promise<void> {
  const root = savedDir(userDataDir)
  const names = await readdir(root).catch(() => [])
  for (const name of names) {
    const dir = join(root, name)
    const stats = await stat(dir).catch(() => null)
    if (stats && now - stats.mtimeMs > KEEP_MS) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
