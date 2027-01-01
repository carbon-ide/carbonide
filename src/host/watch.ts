import { existsSync, type Stats } from 'node:fs'
import { join } from 'node:path'
import { watch, type FSWatcher } from 'chokidar'
import { ignoredFolders } from './graph/ignored'
import { WATCH_DEBOUNCE_MS, isBriefsWatchPath, isSkippedWatchPath, projectRelativePath } from './project'

/** How long after its start the watcher can still report files that were there before. */
const START_MS = 60_000
/** Some drives store times only to two seconds. */
const TIME_MARGIN_MS = 3000

/** `forMap` has the changes that count for the map, which leaves out the folders that git ignores. */
export type ProjectChangeListener = (paths: string[], forMap?: string[]) => void

export type ProjectWatcher = {
  ready: Promise<void>
  failed: () => boolean
  close: () => Promise<void>
}

export function watchProject(
  root: string,
  onChange: ProjectChangeListener,
  debounceMs = WATCH_DEBOUNCE_MS,
  onError?: (error: Error) => void
): ProjectWatcher {
  const startedAt = Date.now()
  /** Files that were removed, and folders that came into the project, while old files can still be reported. */
  const removed = new Set<string>()
  const arrived = new Set<string>()
  let isStarting = true
  const startTimer = setTimeout(() => {
    isStarting = false
    removed.clear()
    arrived.clear()
  }, START_MS)
  startTimer.unref()
  /** The changed files, with whether each one is new since the last report. */
  const pending = new Map<string, boolean>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let settled = false
  let failed = false
  let ignored = ignoredFolders(root)

  // The map leaves out the folders that git ignores, so a build that writes into one must not read the project again.
  // The rules are read each time, because a folder or a rule can be new.
  const withoutIgnored = (changes: ReadonlyMap<string, boolean>): string[] => {
    const paths = [...changes.keys()]
    if (paths.every((path) => isBriefsWatchPath(root, path))) {
      return paths
    }
    const wasIgnored = ignored
    ignored = ignoredFolders(root)
    for (const folder of wasIgnored) {
      // Git does not list a folder that is gone, but its files can still be reported, also in a later group.
      if (!existsSync(join(root, folder))) {
        ignored.add(folder)
      }
    }
    // A folder that loses its last tracked file can become an ignored one. The map still has the files that were in it.
    const isLeftOut = (folder: string, isNew: boolean): boolean =>
      ignored.has(folder) && (isNew || wasIgnored.has(folder))
    return paths.filter((path) => {
      const isNew = changes.get(path) ?? false
      return isBriefsWatchPath(root, path) || !foldersOf(root, path).some((folder) => isLeftOut(folder, isNew))
    })
  }

  const flush = (): void => {
    timer = null
    if (pending.size === 0) {
      return
    }
    // The open files and the list of files also show what git ignores.
    const paths = [...pending.keys()]
    const forMap = withoutIgnored(pending)
    pending.clear()
    onChange(paths, forMap)
  }

  const watcher: FSWatcher = watch(root, {
    ignoreInitial: true,
    followSymlinks: false,
    ignorePermissionErrors: true,
    ignored: (filePath: string) => isSkippedWatchPath(root, filePath),
    awaitWriteFinish: {
      stabilityThreshold: 50,
      pollInterval: 20
    }
  })

  const ready = new Promise<void>((resolve, reject) => {
    watcher.once('ready', () => {
      settled = true
      resolve()
    })
    watcher.on('error', (error: unknown) => {
      const failure = error instanceof Error ? error : new Error('Project watch failed')
      failed = true
      if (!settled) {
        settled = true
        reject(failure)
      }
      onError?.(failure)
    })
  })

  const enqueue = (filePath: string, isNew = false): void => {
    if (isSkippedWatchPath(root, filePath)) {
      return
    }
    pending.set(filePath, pending.get(filePath) ?? isNew)
    if (timer) {
      clearTimeout(timer)
    }
    timer = setTimeout(flush, debounceMs)
  }

  // In a large project, the watcher can report an old file as added right after its start. A new graph for that would
  // read the whole project a second time.
  const isOld = (stats: Stats | undefined): boolean =>
    // On Windows, chokidar gives the times of a link as BigInt, whatever its types say.
    stats !== undefined && Math.max(Number(stats.ctimeMs), Number(stats.mtimeMs)) < startedAt - TIME_MARGIN_MS
  const wasThere = (filePath: string, stats: Stats | undefined): boolean =>
    isStarting &&
    isOld(stats) &&
    !removed.has(filePath) &&
    !foldersOf(root, filePath).some((folder) => arrived.has(folder))

  // Moving a folder changes its own times, but not the ones of the files in it. The folder is reported before them.
  watcher.on('addDir', (folderPath, stats) => {
    const folder = projectRelativePath(root, folderPath)
    if (isStarting && folder && !isOld(stats)) {
      arrived.add(folder)
    }
  })

  watcher.on('add', (filePath, stats) => {
    if (!wasThere(filePath, stats)) {
      enqueue(filePath, true)
    }
  })
  watcher.on('change', (filePath) => enqueue(filePath))
  watcher.on('unlink', (filePath) => {
    if (isStarting) {
      removed.add(filePath)
    }
    enqueue(filePath)
  })

  return {
    ready,
    failed: () => failed,
    close: async () => {
      clearTimeout(startTimer)
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      flush()
      await watcher.close()
    }
  }
}

/** Each folder above a file, from the project root down, without the root. */
function foldersOf(root: string, filePath: string): string[] {
  const segments = (projectRelativePath(root, filePath) ?? '').split('/')
  return segments.slice(1).map((_, index) => segments.slice(0, index + 1).join('/'))
}
