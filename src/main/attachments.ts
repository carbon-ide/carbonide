import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync } from 'node:fs'
import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import {
  MAX_ATTACHMENTS,
  fileProblem,
  mediaKind,
  pathProblem,
  replaceControlCharacters,
  type ChatFile,
  type FilesResult
} from '../shared/chat'
import { pathExists } from './layout'
import { reachesNetwork } from './links'
import { savedThreadTexts } from './threads'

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

async function describeFile(
  path: string,
  bases: string[],
  moreBases: () => Promise<string[]>
): Promise<ChatFile | string> {
  const full = path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path
  if (!isAbsolute(full)) {
    return `${path} is not a full path.`
  }
  const refused = pathProblem(full)
  if (refused) {
    return refused
  }
  const name = basename(full) || full
  if ((await reachesNetwork(full, bases)) && (await reachesNetwork(full, [...bases, ...(await moreBases())]))) {
    return `${name} was not attached, because its path leads to another computer or cannot be followed.`
  }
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

/**
 * `bases` gives access to network folders, so it may hold only folders that this process knows the user opened. The same
 * goes for `findMore`, which can be slow. It is asked at most once, and only when `bases` do not allow a path.
 */
export async function describeFiles(
  paths: string[],
  bases: string[] = [],
  findMore: () => Promise<string[]> = async () => []
): Promise<FilesResult> {
  let more: Promise<string[]> | undefined
  const moreBases = (): Promise<string[]> => (more ??= findMore())
  const described = await Promise.all(
    paths.slice(0, MAX_ATTACHMENTS).map((path) => describeFile(path, bases, moreBases))
  )
  const errors = described.filter((entry): entry is string => typeof entry === 'string')
  if (paths.length > MAX_ATTACHMENTS) {
    errors.push(`Only the first ${MAX_ATTACHMENTS} files were attached.`)
  }
  return { files: described.filter((entry): entry is ChatFile => typeof entry !== 'string'), errors }
}

/** The user chose these in a dialog of the system, which already opened their folders. A link in there can lead away. */
export function describePicked(paths: string[]): Promise<FilesResult> {
  return describeFiles(paths, paths.map((path) => dirname(path)))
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
  // The profile of the user can be on a network share.
  return describeFiles([join(dir, fileName)], [dir])
}

/** The names of the saved folders that are older than the limit. */
function oldFolders(root: string, now: number): string[] {
  return pathExists(root)
    ? readdirSync(root).filter((name) => now - lstatSync(join(root, name)).mtimeMs > KEEP_MS)
    : []
}

/**
 * Removes old saved attachments that no thread and no stash names. A saved thread also has its draft and the messages
 * that waited in its queue. `stashed` is the text of every stash, or null when one could not be read. Nothing is removed
 * unless everything could be read.
 */
export async function removeOldAttachments(
  userDataDir: string,
  stashed: string[] | null,
  now = Date.now()
): Promise<void> {
  if (stashed === null) {
    return
  }
  const root = savedDir(userDataDir)
  let unused: string[]
  try {
    // Nothing here waits, so a draft cannot move between a thread and the stash while they are read.
    unused = oldFolders(root, now)
    if (unused.length > 0) {
      // Each folder has a random name, so a text without that name has no path into the folder, in whatever form.
      const texts = [...stashed, ...savedThreadTexts(userDataDir)].map((text) => text.toLowerCase())
      unused = unused.filter((name) => !texts.some((text) => text.includes(name.toLowerCase())))
    }
  } catch (error) {
    console.error('Old attachments were kept, because it is not known which ones are still used.', error)
    return
  }
  for (const name of unused) {
    await rm(join(root, name), { recursive: true, force: true }).catch(() => undefined)
  }
}
