import { parentPort, workerData } from 'node:worker_threads'
import { serveMapWork, type FromMapThread, type MapThreadData } from './map-messages'
import { createMapStore } from './map-store'
import { createMapWork } from './map-work'

/** The thread of the background process that reads, parses and connects the code. `map-client.ts` starts it. */
const { maps } = workerData as MapThreadData
const port = parentPort!

serveMapWork(
  port,
  createMapWork({
    maps: maps
      ? createMapStore({
          ...maps,
          onError: (root, reason) => port.postMessage({ type: 'unsaved', root, reason } satisfies FromMapThread)
        })
      : undefined
  })
)
