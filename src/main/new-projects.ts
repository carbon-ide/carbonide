import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import {
  isFolderName,
  readRepositoryAddress,
  type CloneProgress,
  type FolderPlan,
  type NewProjectsFolder,
  type RecentProject
} from '../shared/start'
import { readProgress, runGit } from './git'
import { readSettings, updateSettings } from './persist'

/** The name of the copy of the sample project. */
const SAMPLE_NAME = 'bike-depot'
const MAX_TRIES = 1000
/** Each wait is longer than the last one, about 5 seconds in all. */
const RENAME_TRIES = 10
const RENAME_DELAY_MS = 100
const TAKEN = 'already has files, so nothing was created. Choose another place or name.'
const BUSY = 'Another project is still being created. Wait for it, or cancel it first.'
const NOT_PLANNED = 'That folder is not the one that was shown, so nothing was created. Try again.'

export type NewFolderResult = { ok: true; path: string } | { ok: false; canceled: true } | { ok: false; canceled: false; error: string }

function hasCode(error: unknown, ...codes: string[]): boolean {
  return codes.includes((error as NodeJS.ErrnoException | null)?.code ?? '')
}

function textOf(error: unknown): string {
  return error instanceof Error ? error.message : 'The folder could not be created.'
}

/** Whether a new project can be put here: nothing is at the path, or an empty folder. */
async function isFree(path: string): Promise<boolean> {
  try {
    // A link to an empty folder is not free, because the project would replace the link.
    return (await lstat(path)).isDirectory() && (await readdir(path)).length === 0
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return true
    }
    throw error
  }
}

async function freeFolder(parent: string, name: string): Promise<string> {
  for (let count = 1; count <= MAX_TRIES; count += 1) {
    const path = join(parent, count === 1 ? name : `${name}-${count}`)
    if (await isFree(path)) {
      return path
    }
  }
  throw new Error(`Too many folders in ${parent} are called ${name}.`)
}

/** Creates the folder with the ones above it. The result removes those that are new and still empty. */
async function makeFolders(path: string): Promise<() => Promise<void>> {
  const first = await mkdir(path, { recursive: true })
  return async () => {
    for (let at = path; first !== undefined && at.length >= first.length; at = dirname(at)) {
      try {
        await rmdir(at)
      } catch {
        return
      }
    }
  }
}

/** Windows refuses the rename while another program, such as a virus scanner, has one of the new files open. */
async function renameFolder(from: string, to: string, signal?: AbortSignal): Promise<void> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await rename(from, to)
    } catch (error) {
      if (process.platform !== 'win32' || tries === RENAME_TRIES || !hasCode(error, 'EPERM', 'EACCES', 'EBUSY')) {
        throw error
      }
    }
    await setTimeout(tries * RENAME_DELAY_MS)
    signal?.throwIfAborted()
  }
}

/**
 * Fills a new folder next to `target` and then renames it, so `target` is never half done. After a failure or an abort,
 * only that new folder is removed, so no file of the user can be lost.
 */
export async function buildFolder(
  target: string,
  fill: (folder: string) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  if (!(await isFree(target))) {
    throw new Error(`${target} ${TAKEN}`)
  }
  const removeParents = await makeFolders(dirname(target))
  const folder = join(dirname(target), `.carbonide-new-${randomUUID()}`)
  try {
    await mkdir(folder)
    await fill(folder)
    signal?.throwIfAborted()
    if (!(await isFree(target))) {
      throw new Error(`${target} ${TAKEN}`)
    }
    if (process.platform === 'win32') {
      // Windows does not rename over an empty folder. This refuses to remove one that has files.
      await rmdir(target).catch((error: unknown) => {
        if (!hasCode(error, 'ENOENT')) {
          throw error
        }
      })
    }
    await renameFolder(folder, target, signal).catch((error: unknown) => {
      // Files can arrive at any time, and the system then refuses the rename.
      throw hasCode(error, 'ENOTEMPTY', 'EEXIST', 'ENOTDIR') ? new Error(`${target} ${TAKEN}`) : error
    })
  } catch (error) {
    // The user has to know when something is left.
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
      throw new Error(`${textOf(error)} The unfinished folder ${folder} could not be removed.`)
    })
    await removeParents()
    throw error
  }
}

/** Writes new files instead of copying their modes, because the app's own copy can be read-only. */
async function copyFiles(from: string, to: string): Promise<void> {
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)]
    if (entry.isDirectory()) {
      await mkdir(target)
      await copyFiles(source, target)
    } else if (entry.isFile()) {
      await writeFile(target, await readFile(source))
    }
  }
}

export async function recentProjects(userDataDir: string): Promise<RecentProject[]> {
  const { recentProjects: paths, projectsOpenedAt } = readSettings(userDataDir)
  return Promise.all(
    paths.map(async (path) => ({
      path,
      openedAt: projectsOpenedAt[path] ?? null,
      // A folder that cannot be read now, for example without permission, is not gone.
      missing: await stat(path).then(
        (found) => !found.isDirectory(),
        (error: unknown) => hasCode(error, 'ENOENT', 'ENOTDIR')
      )
    }))
  )
}

export type NewProjects = {
  folder: () => NewProjectsFolder
  setFolder: (path: string) => void
  plan: (name: unknown) => Promise<FolderPlan>
  create: (path: unknown) => Promise<NewFolderResult>
  clone: (address: unknown, path: unknown, onProgress: (progress: CloneProgress) => void) => Promise<NewFolderResult>
  sample: () => Promise<NewFolderResult>
  /** Stops what is being made. Resolves when it is gone. */
  cancel: () => Promise<void>
}

export function createNewProjects({
  userDataDir,
  home,
  samplePath,
  gitEnv
}: {
  userDataDir: string
  home: string
  /** The app's own copy of the sample project. */
  samplePath: string
  /** Added to the environment of Git, for tests. */
  gitEnv?: NodeJS.ProcessEnv
}): NewProjects {
  let job: { abort: AbortController; done: Promise<unknown> } | null = null

  const parent = (): string => readSettings(userDataDir).newProjectsFolder ?? join(home, 'projects')

  /** The window can only name a folder that `plan` could have shown. */
  const isPlanned = (path: unknown): path is string =>
    typeof path === 'string' && isFolderName(basename(path)) && path === join(parent(), basename(path))

  async function make(
    target: () => string | Promise<string>,
    fill: (folder: string, signal: AbortSignal) => Promise<void>
  ): Promise<NewFolderResult> {
    if (job) {
      return { ok: false, canceled: false, error: BUSY }
    }
    const abort = new AbortController()
    const { signal } = abort
    const work = async (): Promise<NewFolderResult> => {
      try {
        const path = await target()
        await buildFolder(path, (folder) => fill(folder, signal), signal)
        return { ok: true, path }
      } catch (error) {
        return error === signal.reason && signal.aborted
          ? { ok: false, canceled: true }
          : { ok: false, canceled: false, error: textOf(error) }
      }
    }
    const done = work()
    job = { abort, done }
    try {
      return await done
    } finally {
      job = null
    }
  }

  const refuse = (error: string): NewFolderResult => ({ ok: false, canceled: false, error })

  return {
    folder: () => {
      const path = parent()
      const inHome = path === home || path.startsWith(home.endsWith(sep) ? home : home + sep)
      return { path, label: inHome ? `~${path.slice(home.length)}` : path }
    },
    setFolder: (path) => {
      updateSettings(userDataDir, { newProjectsFolder: path })
    },
    plan: async (name) => {
      if (!isFolderName(name)) {
        return { ok: false, error: 'A folder cannot have that name.' }
      }
      try {
        return { ok: true, path: await freeFolder(parent(), name) }
      } catch (error) {
        return { ok: false, error: textOf(error) }
      }
    },
    create: async (path) =>
      isPlanned(path)
        ? make(
            () => path,
            (folder, signal) => runGit(['init', '--quiet'], { cwd: folder, signal, env: gitEnv })
          )
        : refuse(NOT_PLANNED),
    clone: async (address, path, onProgress) => {
      const read = readRepositoryAddress(typeof address === 'string' ? address : '')
      if (!read.ok) {
        return refuse(read.error)
      }
      if (!isPlanned(path)) {
        return refuse(NOT_PLANNED)
      }
      return make(
        () => path,
        (folder, signal) =>
          // Nothing after `--` can be an option.
          runGit(['clone', '--progress', '--', read.address, folder], {
            cwd: dirname(folder),
            signal,
            env: gitEnv,
            onLine: (line) => {
              const progress = readProgress(line)
              if (progress) {
                onProgress(progress)
              }
            }
          })
      )
    },
    sample: () =>
      make(
        () => freeFolder(parent(), SAMPLE_NAME),
        (folder) => copyFiles(samplePath, folder)
      ),
    cancel: async () => {
      job?.abort.abort()
      await job?.done
    }
  }
}
