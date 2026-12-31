import { lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  EMPTY_THREAD_STORE,
  THREADS_VERSION,
  isEmptyDraft,
  isThread,
  isThreadsIndex,
  withPages,
  type Thread,
  type ThreadsChange,
  type ThreadsLoad
} from '../shared/threads'
import { folderHash, pathExists, setAside, writeJsonFile } from './layout'

const UNREADABLE = 'Saved threads could not be read.'

/** Holds one file for each thread of the project, and the index. */
export function threadsFolder(userDataDir: string, key: string): string {
  return join(userDataDir, 'threads', key)
}

export function threadsIndexPath(folder: string): string {
  return join(folder, 'index.json')
}

export function threadFilePath(folder: string, id: string): string {
  return join(folder, `thread-${id}.json`)
}

/** The HTML of a long page, as JSON. It never changes, and several calls and threads can refer to it. */
export function pageFilePath(folder: string, id: string): string {
  return join(folder, `page-${id}.json`)
}

function pagesOf(threads: Thread[]): Set<string> {
  const ids = new Set<string>()
  for (const item of threads.flatMap(({ items }) => items)) {
    withPages(item, (page) => {
      if (page.pageId !== undefined) {
        ids.add(page.pageId)
      }
      return page
    })
  }
  return ids
}

/**
 * Removes the pages that no file of the folder names. The window can bring back a thread that it removed, so this runs
 * only before it gets the threads.
 */
function removeUnusedPages(folder: string, used: Set<string>): void {
  try {
    const names = readdirSync(folder)
    const unused = names.flatMap((name) => /^page-([\w-]+)\.json$/.exec(name)?.[1] ?? []).filter((id) => !used.has(id))
    if (unused.length === 0) {
      return
    }
    // A thread that was set aside is not loaded, but it still needs its pages.
    const texts = names.filter((name) => !name.startsWith('page-')).map((name) => readFileSync(join(folder, name), 'utf8'))
    for (const id of unused.filter((entry) => !texts.some((text) => text.includes(entry)))) {
      rmSync(pageFilePath(folder, id), { force: true })
    }
  } catch {
    // A page that stays only takes space.
  }
}

/** `projectFolder` is the resolved path of the project. It is not resolved again. */
export function readProjectThreads(userDataDir: string, projectFolder: string): ThreadsLoad {
  const key = folderHash(projectFolder)
  const folder = threadsFolder(userDataDir, key)
  const indexPath = threadsIndexPath(folder)
  const notices: string[] = []
  let writable = true
  const report = (notice: string): void => {
    console.error(notice)
    notices.push(notice)
  }
  const setDamagedAside = (path: string): void => {
    const aside = setAside(path)
    writable &&= aside !== null
    report(
      aside === 'missing'
        ? `${UNREADABLE} The damaged file at ${path} is no longer there.`
        : aside
          ? `${UNREADABLE} The damaged file was set aside at ${aside}.`
          : `${UNREADABLE} The damaged file at ${path} could not be set aside. Changes to threads will not be saved.`
    )
  }

  const saved = pathExists(indexPath) ? readJson(indexPath) : null
  const version = (saved as { version?: unknown } | null | undefined)?.version
  if (typeof version === 'number' && Number.isInteger(version) && version > THREADS_VERSION) {
    report(
      `Saved threads use a newer format and were left unchanged at ${folder}. Changes to threads will not be saved.`
    )
    return { key, store: EMPTY_THREAD_STORE, notices, writable: false }
  }
  const index = isThreadsIndex(saved) ? saved : null
  if (!index && pathExists(indexPath)) {
    setDamagedAside(indexPath)
  }

  const threads = (index?.threads ?? savedIds(folder)).flatMap((id): Thread[] => {
    const path = threadFilePath(folder, id)
    if (!pathExists(path)) {
      report(`${UNREADABLE} The file at ${path} is missing.`)
      return []
    }
    const thread = readJson(path)
    if (isThread(thread) && thread.id === id) {
      return [thread]
    }
    setDamagedAside(path)
    return []
  })
  if (!index) {
    // The threads are still there without their index. Only their order is lost.
    threads.sort((left, right) => right.createdAt - left.createdAt)
  }
  const loaded = new Set(threads.map((thread) => thread.id))
  // A side chat can be reached only through its parent, so one that lost its parent becomes a thread of its own. An
  // unused one is left out, because it would pass as a new thread and still have the parent's conversation.
  const reachable = threads.flatMap((thread): Thread[] => {
    if (thread.parentId === null || loaded.has(thread.parentId)) {
      return [thread]
    }
    return isEmptyDraft(thread) ? [] : [{ ...thread, parentId: null }]
  })
  const pages: Record<string, string> = {}
  const used = pagesOf(threads)
  for (const id of used) {
    const path = pageFilePath(folder, id)
    const html = pathExists(path) ? readJson(path) : undefined
    if (typeof html === 'string') {
      pages[id] = html
    } else {
      report(`A page in a thread could not be read. The file at ${path} is missing or damaged.`)
    }
  }
  if (index && writable) {
    removeUnusedPages(folder, used)
  }
  return {
    key,
    store: {
      version: THREADS_VERSION,
      openThreadId: index?.openThreadId ?? null,
      ...(index?.tabs ? { tabs: index.tabs } : {}),
      threads: reachable
    },
    ...(used.size > 0 ? { pages } : {}),
    notices,
    writable
  }
}

/** Writes the pages, then the changed threads, and then the index, so none of them names a file that is not saved. */
export function writeProjectThreads(
  userDataDir: string,
  key: string,
  { index, changed, pages = {} }: ThreadsChange
): void {
  const folder = threadsFolder(userDataDir, key)
  const indexPath = threadsIndexPath(folder)
  for (const [id, html] of Object.entries(pages)) {
    writeJsonFile(pageFilePath(folder, id), JSON.stringify(html))
  }
  for (const thread of changed) {
    writeJsonFile(threadFilePath(folder, thread.id), JSON.stringify(thread))
  }
  const previous = pathExists(indexPath) ? readJson(indexPath) : null
  if (JSON.stringify(previous) === JSON.stringify(index)) {
    return
  }
  writeJsonFile(indexPath, JSON.stringify(index))
  const kept = new Set(index.threads)
  for (const id of isThreadsIndex(previous) ? previous.threads : []) {
    if (!kept.has(id)) {
      try {
        rmSync(threadFilePath(folder, id), { force: true })
      } catch {
        // The index does not name the thread any more, so a file that stays is not read.
      }
    }
  }
}

function savedIds(folder: string): string[] {
  return pathExists(folder)
    ? readdirSync(folder).flatMap((name) => /^thread-([\w-]+)\.json$/.exec(name)?.[1] ?? [])
    : []
}

/**
 * The text of every saved thread of every project, also of the ones that were set aside. Throws when one is missing or
 * damaged, because nobody can tell what it said.
 */
export function savedThreadTexts(userDataDir: string): string[] {
  const root = join(userDataDir, 'threads')
  // The system can leave hidden files of its own in any folder.
  const namesIn = (folder: string): string[] => readdirSync(folder).filter((name) => !name.startsWith('.'))
  if (!pathExists(root)) {
    return []
  }
  return namesIn(root).flatMap((key) => {
    const folder = threadsFolder(userDataDir, key)
    const indexPath = threadsIndexPath(folder)
    const index = pathExists(indexPath) ? readJson(indexPath) : null
    const lost = isThreadsIndex(index) ? index.threads.find((id) => !pathExists(threadFilePath(folder, id))) : undefined
    if (lost !== undefined) {
      throw new Error(`The file at ${threadFilePath(folder, lost)} is missing.`)
    }
    // A write that was cut off leaves a `.tmp` file next to the one that it was meant to replace.
    const names = namesIn(folder).filter((name) => !name.endsWith('.tmp'))
    return names.map((name) => {
      const path = join(folder, name)
      if (readJson(path) === undefined) {
        throw new Error(`The file at ${path} could not be read.`)
      }
      return readFileSync(path, 'utf8')
    })
  })
}

/** Undefined when the file is not a plain file with JSON in it. */
function readJson(path: string): unknown {
  if (!lstatSync(path).isFile()) {
    return undefined
  }
  const text = readFileSync(path, 'utf8')
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}
