import { parentPort } from 'node:worker_threads'
import { loadCompiledProject, type LoadResult } from './compilers'
import type { GraphWorkerMessage, GraphWorkerRequest } from './graph-loader'
import { HASH_TURN_MS } from './graph/sourceHash'

/** The last load with a graph. Only its hashes are of use. */
let latestId = 0

function send(message: GraphWorkerMessage): void {
  parentPort?.postMessage(message)
}

/** Hashes in short turns, so the next load does not wait for the hashes of a graph that it replaces. */
function hashInTurns(id: number, loaded: Extract<LoadResult, { ok: true }>): void {
  setImmediate(() => {
    const turnEnd = performance.now() + HASH_TURN_MS
    while (latestId === id) {
      if (!loaded.hashNext?.()) {
        if (loaded.hashes) {
          send({ id, type: 'hashes', hashes: loaded.hashes() })
        }
        return
      }
      if (performance.now() >= turnEnd) {
        hashInTurns(id, loaded)
        return
      }
    }
  })
}

async function load({ id, root }: GraphWorkerRequest): Promise<void> {
  const loaded = await loadCompiledProject(root).catch(
    (error: unknown): LoadResult => ({
      ok: false,
      error: error instanceof Error ? error.message : 'The project graph could not be loaded.'
    })
  )
  if (!loaded.ok) {
    send({ id, type: 'loaded', result: loaded })
    return
  }
  latestId = id
  send({ id, type: 'loaded', result: { ok: true, graph: loaded.graph, unreadable: loaded.unreadable } })
  hashInTurns(id, loaded)
}

parentPort?.on('message', (request: GraphWorkerRequest) => void load(request))
