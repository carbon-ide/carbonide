import { getHeapStatistics } from 'node:v8'
import { Worker } from 'node:worker_threads'
import type { PageParts } from '../shared/graph'
import type { SourceHashes } from './graph/sourceHash'
import { receiveGraph, type FromMapThread, type MapThreadData, type ToMapThread } from './map-messages'
import type { MapLoadOptions, MapLoadResult, MapRest, MapWork } from './map-work'
import { StoppedError } from './turns'

export type MapThreadOptions = {
  /** The built file of `map-thread.ts`. */
  path: string
  maps: MapThreadData['maps']
  /** Gets the reason when a map could not be saved. */
  onUnsaved?: (root: string, reason: string) => void
  /** Gets the reason when the thread ended while no load was running. Otherwise, the load fails with it. */
  onFailure?: (reason: string) => void
  /** How much memory the thread may use. Without it, as much as this process. */
  memoryLimitMb?: number
  /** How long a thread that has to stop may be silent before it is ended. */
  silenceMs?: number
}

const MEGABYTE = 1024 * 1024
/** The same time after which a load without progress counts as failed. */
const SILENCE_MS = 20_000
/** A thread that was silent for long still gets this long to stop. */
const STOP_MS = 1000
/** How long the thread may take to stop a save when the app closes. */
const CLOSE_MS = 500

type Ask = { about: 'read' | 'hashes' } | { about: 'parts'; page: string }
type RunningLoad = { options: MapLoadOptions; settle: (result: MapLoadResult) => void }

/**
 * Does the map work in a thread, so this process can answer meanwhile. A thread that failed does not harm this process, and
 * the next load starts a new one.
 */
export function createMapThread(options: MapThreadOptions): MapWork {
  type Thread = ReturnType<typeof startThread>
  let lastId = 0
  let isClosed = false
  let thread: Thread | null = null

  function startThread() {
    const loads = new Map<number, RunningLoad>()
    const answers = new Map<number, (answer: PageParts | SourceHashes | null) => void>()
    let heardAt = performance.now()
    let hasEnded = false
    const worker = new Worker(options.path, {
      workerData: { maps: options.maps } satisfies MapThreadData,
      // The default of a thread is lower than that of a process, and large projects need more.
      resourceLimits: {
        maxOldGenerationSizeMb: options.memoryLimitMb ?? Math.round(getHeapStatistics().heap_size_limit / MEGABYTE)
      }
    })

    function send(message: ToMapThread): void {
      if (!hasEnded) {
        worker.postMessage(message)
      }
    }

    function end(error: string): void {
      if (hasEnded) {
        return
      }
      hasEnded = true
      if (thread === self) {
        thread = null
      }
      void worker.terminate()
      const failed = [...loads.values()]
      loads.clear()
      answers.forEach((resolve) => resolve(null))
      answers.clear()
      if (!isClosed && failed.every(({ options: { signal } }) => signal.aborted)) {
        options.onFailure?.(error)
      }
      failed.forEach(({ options: { signal }, settle }) =>
        settle({ ok: false, error, ...(signal.aborted || isClosed ? { isStopped: true as const } : {}) })
      )
    }

    async function take(id: number, { result }: Extract<FromMapThread, { type: 'loaded' }>): Promise<void> {
      const running = loads.get(id)
      if (!result.ok) {
        loads.delete(id)
        running?.settle(result)
        return
      }
      const { graph: sent, ...facts } = result
      try {
        const graph = await receiveGraph(sent, () => {
          if (!running || running.options.signal.aborted || hasEnded) {
            throw new StoppedError('The load was stopped.')
          }
        })
        running?.settle({ ...facts, graph, rest: restOf(id) })
      } catch (error) {
        send({ type: 'drop', load: id })
        const message = error instanceof Error ? error.message : 'The project graph could not be loaded.'
        running?.settle({ ok: false, error: message, ...(error instanceof StoppedError ? { isStopped: true as const } : {}) })
      } finally {
        loads.delete(id)
      }
    }

    function restOf(load: number): MapRest {
      const ask = (question: Ask): Promise<PageParts | SourceHashes | null> =>
        new Promise((resolve) => {
          if (hasEnded) {
            resolve(null)
            return
          }
          const call = ++lastId
          answers.set(call, resolve)
          send({ type: 'ask', load, call, ...question })
        })
      let reading: Promise<void> | null = null
      return {
        show: () => send({ type: 'show', load }),
        drop: () => send({ type: 'drop', load }),
        readParts: () => (reading ??= ask({ about: 'read' }).then(() => undefined)),
        parts: (page) => ask({ about: 'parts', page }) as Promise<PageParts | null>,
        hashes: () => ask({ about: 'hashes' }) as Promise<SourceHashes | null>
      }
    }

    worker.on('message', (message: FromMapThread) => {
      heardAt = performance.now()
      if (message.type === 'progress') {
        const running = loads.get(message.load)
        if (running && !running.options.signal.aborted) {
          running.options.report(message.step, message.done, message.total)
        }
      } else if (message.type === 'loaded') {
        void take(message.load, message)
      } else if (message.type === 'answer') {
        answers.get(message.call)?.(message.answer)
        answers.delete(message.call)
      } else {
        options.onUnsaved?.(message.root, message.reason)
      }
    })
    worker.on('error', (error: NodeJS.ErrnoException) =>
      end(
        error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? 'The thread that reads the code ran out of memory.'
          : `The thread that reads the code failed: ${error instanceof Error ? error.message : String(error)}`
      )
    )
    const exited = new Promise<void>((resolve) => {
      worker.on('exit', () => {
        end('The thread that reads the code ended.')
        resolve()
      })
    })

    const self = {
      send,
      load: (root: string, loadOptions: MapLoadOptions): Promise<MapLoadResult> =>
        new Promise((resolve) => {
          const id = ++lastId
          const { signal } = loadOptions
          let timer: ReturnType<typeof setTimeout> | undefined
          const stop = (): void => {
            send({ type: 'stop', load: id })
            // A step that never ends would hold up every load after it.
            const wait = Math.max(STOP_MS, (options.silenceMs ?? SILENCE_MS) - (performance.now() - heardAt))
            timer = setTimeout(() => end('The thread that reads the code did not stop in time.'), wait)
          }
          loads.set(id, {
            options: loadOptions,
            settle: (result) => {
              clearTimeout(timer)
              signal.removeEventListener('abort', stop)
              resolve(result)
            }
          })
          send({ type: 'load', load: id, root, isReload: loadOptions.isReload })
          signal.addEventListener('abort', stop)
        }),
      async close(): Promise<void> {
        send({ type: 'close' })
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, CLOSE_MS)))])
        clearTimeout(timer)
        end('The app was closed.')
      }
    }
    return self
  }

  // It takes a moment until the thread has its code, so it starts before a project opens.
  thread = startThread()

  return {
    async load(root, loadOptions) {
      if (isClosed || loadOptions.signal.aborted) {
        return { ok: false, error: 'The load was stopped.', isStopped: true }
      }
      thread ??= startThread()
      return thread.load(root, loadOptions)
    },
    clear: () => thread?.send({ type: 'clear' }),
    async close() {
      isClosed = true
      await thread?.close()
    }
  }
}
