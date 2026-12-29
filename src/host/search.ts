import { isUtf8 } from 'node:buffer'
import { readdir } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { MAX_SEARCH_LINES, type SearchLine, type SearchRequest, type SearchResult } from '../shared/search'
import { readContainedBytes } from './contained-file'
import { entryAt, realFolders, RUN_SKIP_DIRS } from './run-files'
import { gitInBackground } from './run-git'
import { isIgnoredFolder } from './workspace'

export type SearchQuery = Omit<SearchRequest, 'root'>

/** A file tab shows no more than this of a file. */
const MAX_FILE_BYTES = 2 * 1024 * 1024
/** How long the search works before the host can do something else, such as cancel it. */
const TURN_MS = 8
/** A longer line, as in a file made by a tool, is cut around the first match. */
const MAX_PREVIEW = 200
/** Few enough that the match is on screen in a narrow sidebar. */
const BEFORE_MATCH = 8

const WORD = '[\\p{L}\\p{M}\\p{N}_]'

/** The text itself is the only pattern. A whole word ends where the text has a letter, a digit or `_` at its end. */
function patternOf({ text, matchCase, wholeWord }: SearchQuery): RegExp {
  const exact = text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
  const starts = wholeWord && new RegExp(`^${WORD}`, 'u').test(text)
  const ends = wholeWord && new RegExp(`${WORD}$`, 'u').test(text)
  return new RegExp(`${starts ? `(?<!${WORD})` : ''}${exact}${ends ? `(?!${WORD})` : ''}`, matchCase ? 'gu' : 'giu')
}

/** The lines with a match, but not more than `limit`. */
export function matchingLines(content: string, query: SearchQuery, limit = Infinity): SearchLine[] {
  // The same lines as in a file tab.
  const text = content.includes('\r') ? content.replace(/\r\n?/g, '\n') : content
  const pattern = patternOf(query)
  const found: SearchLine[] = []
  let line = 1
  let lineStart = 0
  for (let match = pattern.exec(text); match && found.length < limit; match = pattern.exec(text)) {
    for (let end = text.indexOf('\n', lineStart); end !== -1 && end < match.index; end = text.indexOf('\n', lineStart)) {
      line += 1
      lineStart = end + 1
    }
    const nextLine = text.indexOf('\n', match.index)
    const lineEnd = nextLine === -1 ? text.length : nextLine
    const indent = /[^\S\n]*/y
    indent.lastIndex = lineStart
    const codeStart = Math.min(match.index, lineStart + (indent.exec(text)?.[0].length ?? 0))
    const start = Math.max(codeStart, match.index - BEFORE_MATCH)
    const end = Math.min(lineEnd, start + MAX_PREVIEW)
    const marks: SearchLine['marks'] = []
    for (let next: RegExpExecArray | null = match; next && next.index < end; next = pattern.exec(text)) {
      marks.push([next.index - start, Math.min(end, next.index + next[0].length) - start])
    }
    found.push({ line, text: text.slice(start, end), cut: start > codeStart, marks })
    pattern.lastIndex = lineEnd
  }
  return found
}

/** A folder in the list of the walk can be a link by the time the walk gets to it, and so can each folder around it. */
function isStillFolder(root: string, folder: string): boolean {
  try {
    return folder === '' || realFolders(root)(folder)
  } catch {
    // Closed to the user by now.
    return false
  }
}

/** The files of a folder that git does not manage, folder by folder. */
async function* walk(root: string, signal: AbortSignal): AsyncGenerator<string> {
  const folders = ['']
  for (let folder = folders.shift(); folder !== undefined; folder = folders.shift()) {
    // Folders without files give the search no other moment to stop.
    signal.throwIfAborted()
    if (!isStillFolder(root, folder)) {
      continue
    }
    const entries = await readdir(join(root, folder), { withFileTypes: true }).catch((error: unknown) => {
      // Another folder can be deleted or closed to the user. Without the project itself, there is no answer at all.
      if (folder === '') {
        throw error
      }
      return []
    })
    entries.sort((left, right) => (left.name < right.name ? -1 : 1))
    for (const entry of entries) {
      // A link is neither, so it is not followed.
      if (entry.isDirectory() && !RUN_SKIP_DIRS.has(entry.name)) {
        folders.push(posix.join(folder, entry.name))
      } else if (entry.isFile()) {
        yield posix.join(folder, entry.name)
      }
    }
  }
}

/** The files that git has or would add. Without a repository, everything but the folders of tools. */
async function* filesOf(root: string, signal: AbortSignal): AsyncGenerator<string> {
  const listed = await gitInBackground(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal)
  if (!listed.ok && !listed.missing && !/not a git (repository|work tree)/i.test(listed.stderr)) {
    // A walk would also find what git ignores.
    throw new Error(`Git could not list the files of the project. ${listed.stderr}`.trim())
  }
  if (!listed.ok || isIgnoredFolder(root)) {
    yield* walk(root, signal)
    return
  }
  // Git also lists the tracked files of a folder that is a link by now.
  const isFolder = realFolders(root)
  for (const path of [...new Set(listed.stdout.split('\0').filter(Boolean))].sort()) {
    if (!path.split('/').some((part) => RUN_SKIP_DIRS.has(part)) && isFolder(posix.dirname(path))) {
      yield path
    }
  }
}

async function search(root: string, query: SearchQuery, signal: AbortSignal): Promise<SearchResult> {
  const result: Extract<SearchResult, { ok: true }> = { ok: true, files: [], more: false, tooLarge: 0 }
  if (!entryAt(root)?.isDirectory()) {
    // A link in its place can lead anywhere.
    throw new Error('The folder of the project is not there any more.')
  }
  let room = MAX_SEARCH_LINES
  let turnStart = performance.now()
  for await (const path of filesOf(root, signal)) {
    if (performance.now() - turnStart > TURN_MS) {
      await new Promise((resolve) => setImmediate(resolve))
      turnStart = performance.now()
    }
    signal.throwIfAborted()
    const read = readContainedBytes(root, join(root, path), { maxBytes: MAX_FILE_BYTES, refuseLink: true })
    if (read.status === 'too-large') {
      result.tooLarge += 1
    }
    if (read.status !== 'ok' || read.bytes.includes(0) || !isUtf8(read.bytes)) {
      continue
    }
    // One more than there is room for tells whether there are more.
    const lines = matchingLines(read.bytes.toString('utf8'), query, room + 1)
    result.more = lines.length > room
    if (room > 0 && lines.length > 0) {
      result.files.push({ path, lines: lines.slice(0, room) })
    }
    if (result.more) {
      break
    }
    room -= lines.length
  }
  signal.throwIfAborted()
  return result
}

/** Runs one search at a time. */
export type ProjectSearch = {
  /** `root` is the folder of the project with every link resolved. Cancels the search before it. */
  find: (root: string, query: SearchQuery) => Promise<SearchResult>
  cancel: () => void
}

export function createProjectSearch(): ProjectSearch {
  let running: AbortController | null = null
  const cancel = (): void => {
    running?.abort()
    running = null
  }
  return {
    cancel,
    find: async (root, query) => {
      cancel()
      const current = new AbortController()
      running = current
      try {
        return await search(root, query, current.signal)
      } catch (error) {
        return current.signal.aborted
          ? { ok: false, canceled: true }
          : { ok: false, canceled: false, error: error instanceof Error ? error.message : 'The project could not be searched.' }
      } finally {
        if (running === current) {
          running = null
        }
      }
    }
  }
}
