import { getHeapStatistics } from 'node:v8'
import { Worker } from 'node:worker_threads'
import type { LoadResult } from './compilers'
import type { SourceHashes } from './graph/sourceHash'

export type GraphWorkerRequest = { id: number; root: string }

/** The result of a load without its functions, which cannot leave the thread. The hashes follow in their own message. */
export type GraphWorkerLoaded =
  | Omit<Extract<LoadResult, { ok: true }>, 'hashes' | 'hashNext' | 'hashesLater'>
  | Extract<LoadResult, { ok: false }>

export type GraphWorkerMessage =
  | { id: number; type: 'loaded'; result: GraphWorkerLoaded }
  | { id: number; type: 'hashes'; hashes: SourceHashes }

export type GraphLoader = {
  load(root: string): Promise<LoadResult>
  /** Ends the thread. A load that runs fails. */
  close(): Promise<void>
}

type Load = { root: string; finish: (result: LoadResult) => void }
type HashWait = { id: number; finish: (hashes: SourceHashes | null) => void }

const STOPPED = 'The project graph could not be loaded, because its thread stopped.'

/**
 * Loads project graphs in a thread of their own. A load is one long piece of work, and the host could not answer
 * anything else while it runs. The thread stays for the next load, so a save does not wait until TypeScript is read.
 */
export function createGraphLoader(workerPath: string): GraphLoader {
  let worker: Worker | null = null
  let lastId = 0
  const loads = new Map<number, Load>()
  /** The hashes of the last graph that could be loaded, until the thread has sent them. */
  let hashWait: HashWait | null = null

  function endHashWait(hashes: SourceHashes | null): void {
    hashWait?.finish(hashes)
    hashWait = null
  }

  /** Lets go of the thread. Whoever still waits for it gets an answer, and the next load starts another one. */
  function drop(error: string): Worker | null {
    const dropped = worker
    worker = null
    const waiting = [...loads.values()]
    loads.clear()
    waiting.forEach(({ finish }) => finish({ ok: false, error }))
    endHashWait(null)
    return dropped
  }

  function take(message: GraphWorkerMessage): void {
    if (message.type === 'hashes') {
      if (hashWait?.id === message.id) {
        endHashWait(message.hashes)
      }
      return
    }
    const load = loads.get(message.id)
    loads.delete(message.id)
    if (!load || !message.result.ok) {
      // The graph from before stays, and so does the wait for its hashes.
      load?.finish(message.result)
      return
    }
    endHashWait(null)
    const hashesLater = new Promise<SourceHashes | null>((finish) => {
      hashWait = { id: message.id, finish }
    })
    load.finish({ ...message.result, hashesLater })
  }

  function start(): Worker {
    const started = new Worker(workerPath, {
      // As much memory as the host may use. The default for a thread is less, which a very large project can exceed.
      resourceLimits: { maxOldGenerationSizeMb: Math.floor(getHeapStatistics().heap_size_limit / 1024 / 1024) }
    })
    const lost = (error: string): void => {
      if (worker === started) {
        drop(error)
      }
    }
    started.on('message', (message: GraphWorkerMessage) => {
      if (worker === started) {
        take(message)
      }
    })
    // For example when the project needs more memory than a thread can have. The host itself goes on.
    started.on('error', (error) => {
      console.error('The thread for the project graph failed.', error)
      lost(`The project graph could not be loaded. ${error.message}`)
    })
    started.on('exit', () => lost(STOPPED))
    // The thread alone must not keep the host running.
    started.unref()
    return started
  }

  return {
    load: (root) =>
      new Promise((finish) => {
        // Nobody waits for the graph of a project that was left, and the new one would only start after it.
        if ([...loads.values()].some((load) => load.root !== root)) {
          void drop(STOPPED)?.terminate()
        }
        worker ??= start()
        lastId += 1
        loads.set(lastId, { root, finish })
        worker.postMessage({ id: lastId, root } satisfies GraphWorkerRequest)
      }),
    close: async () => {
      await drop(STOPPED)?.terminate()
    }
  }
}
