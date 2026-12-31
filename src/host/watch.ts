import type { Stats } from 'node:fs'
import { watch, type FSWatcher } from 'chokidar'
import { WATCH_DEBOUNCE_MS, isSkippedWatchPath } from './project'

/** How long after its start the watcher can still report files that were there before. */
const START_MS = 60_000
/** Some drives store times only to two seconds. */
const TIME_MARGIN_MS = 3000

export type ProjectChangeListener = (paths: string[]) => void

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
  const removed = new Set<string>()
  const pending = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let settled = false
  let failed = false

  const flush = (): void => {
    timer = null
    const paths = [...pending]
    pending.clear()
    if (paths.length > 0) {
      onChange(paths)
    }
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

  const enqueue = (filePath: string): void => {
    if (isSkippedWatchPath(root, filePath)) {
      return
    }
    pending.add(filePath)
    if (timer) {
      clearTimeout(timer)
    }
    timer = setTimeout(flush, debounceMs)
  }

  // In a large project, the watcher can report an old file as added right after its start. A new graph for that would
  // read the whole project a second time.
  const wasThere = (filePath: string, stats: Stats | undefined): boolean =>
    stats !== undefined &&
    Date.now() - startedAt < START_MS &&
    !removed.has(filePath) &&
    Math.max(stats.ctimeMs, stats.mtimeMs) < startedAt - TIME_MARGIN_MS

  watcher.on('add', (filePath, stats) => {
    if (!wasThere(filePath, stats)) {
      enqueue(filePath)
    }
  })
  watcher.on('change', enqueue)
  watcher.on('unlink', (filePath) => {
    removed.add(filePath)
    enqueue(filePath)
  })

  return {
    ready,
    failed: () => failed,
    close: async () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      flush()
      await watcher.close()
    }
  }
}
