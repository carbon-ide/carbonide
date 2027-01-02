import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { loadProject } from './compilers/next/load'
import type { LoadStep } from './load-log'
import { serveMapWork, type MapThreadData } from './map-messages'
import { createMapStore } from './map-store'
import { createMapWork } from './map-work'

/**
 * The thread for tests. It loads like the real one, and does what the file next to the project says once the load comes to
 * a step, such as `hold parse`:
 * - `hold` keeps the thread busy until the file is gone.
 * - `hang` keeps it busy for good.
 * - `throw` and `fill` end the thread with an error, or because it has no memory left.
 * - `throw-later` ends it shortly after the load.
 */
const ordersOf = (root: string): string => `${root}.orders`
const reachedOf = (root: string): string => `${root}.reached`

const sleep = (): unknown => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)

function readOrder(root: string): string[] {
  try {
    return readFileSync(ordersOf(root), 'utf8').split(' ')
  } catch {
    return []
  }
}

/** A small project could be done before the error comes. */
let isFailing = false

function fail(): void {
  throw new Error('This code is broken.')
}

function obey(root: string, step: LoadStep): void {
  const [order, at] = readOrder(root)
  if (at !== step) {
    return
  }
  writeFileSync(reachedOf(root), '')
  if (order === 'hold') {
    while (readOrder(root)[1] === step) {
      sleep()
    }
    return
  }
  rmSync(ordersOf(root))
  if (order === 'throw') {
    isFailing = true
    setImmediate(fail)
  } else if (order === 'throw-later') {
    setTimeout(fail, 100)
  } else if (order === 'fill') {
    for (const kept: number[][] = []; ; ) {
      kept.push(Array.from({ length: 100_000 }, (_, index) => index + 0.5))
    }
  } else {
    for (;;) {
      sleep()
    }
  }
}

const { maps } = workerData as MapThreadData
serveMapWork(
  parentPort!,
  createMapWork({
    maps: maps ? createMapStore({ ...maps, delayMs: 0 }) : undefined,
    load: async (root, report, reuse, options) => {
      const loaded = await loadProject(
        root,
        (step, done, total) => {
          report?.(step, done, total)
          obey(root, step)
        },
        reuse,
        options
      )
      return isFailing ? new Promise(() => undefined) : loaded
    }
  })
)
