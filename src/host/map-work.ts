import type { Graph, PageParts } from '../shared/graph'
import type { GraphCompiler, LoadOptions, LoadResult, ReuseMap } from './compilers'
import { loadCompiledProject } from './compilers'
import { createLoadMemory, type LoadMemory } from './compilers/memory'
import type { LoadedMap } from './compilers/types'
import { HASH_TURN_MS, type SourceHashes } from './graph/sourceHash'
import type { LoadReport } from './load-log'
import type { MapStore } from './map-store'
import { canonicalRoot } from './project-teardown'

export type LoadMap = (root: string, report?: LoadReport, reuse?: ReuseMap, options?: LoadOptions) => Promise<LoadResult>

export type MapLoadOptions = {
  /** The project is open, so its map on the screen is newer than the saved one. */
  isReload: boolean
  report: LoadReport
  signal: AbortSignal
}

/** What is left to do for a map after its load. It holds the source text until that is done. */
export type MapRest = {
  /**
   * The map is on the screen now. It is saved, and the work for the map before it ends. With `drop` nothing of this is
   * done. One of the two has to be called for each loaded map.
   */
  show: () => void
  drop: () => void
  /**
   * Reads all pages. It also ends when another map is shown or the project is closed. Gives true when the code changed
   * after a saved map was opened. Then the map is old and has no parts.
   */
  readParts: () => Promise<boolean>
  /** The parts of a page once all pages are read, or null. */
  parts: (page: string) => Promise<PageParts | null>
  /** The hashes of the source text, or null when another map is shown by now. */
  hashes: () => Promise<SourceHashes | null>
}

export type LoadedGraph = {
  ok: true
  graph: Graph
  unreadable: string[]
  hasParts: boolean
  rest: MapRest
} & Pick<LoadedMap, 'changed' | 'parsed'>

export type MapLoadResult = LoadedGraph | Extract<LoadResult, { ok: false }>

/**
 * All that is done with the code of the open project to get its map: loading it, saving it, and reading the parts of the
 * pages. What one load found out is kept here for the next one. In the app this runs in a thread, see `map-client.ts`.
 */
export type MapWork = {
  load: (root: string, options: MapLoadOptions) => Promise<MapLoadResult>
  /** The project was closed, so nothing of it is needed any more. A save goes on. */
  clear: () => void
  close: () => Promise<void>
}

/** How often background work looks whether a load has ended. */
const LOAD_CHECK_MS = 20

export function createMapWork({ load, compilers, maps }: {
  load?: LoadMap
  compilers?: readonly GraphCompiler[]
  maps?: MapStore
}): MapWork {
  const loadMap: LoadMap =
    load ?? ((root, report, reuse, options) => loadCompiledProject(root, compilers, report, reuse, options))
  /** What the next read of the open project can use again. */
  let memory: { root: string; kept: LoadMemory } | null = null
  const loads = new Set<AbortSignal>()
  /** The map on the screen. */
  let shown: object | null = null

  /** What earlier reads of a project found out. After a start of the app, that is what was saved with its map. */
  function memoryOf(root: string): LoadMemory {
    if (memory?.root !== root) {
      memory = { root, kept: createLoadMemory(() => maps?.readRemembered(canonicalRoot(root)) ?? null) }
    }
    return memory.kept
  }

  /** Gives the saved map of a project, with the number of files that changed since. */
  function savedMap(root: string): ReuseMap | undefined {
    if (!maps) {
      return undefined
    }
    return (files) => {
      const saved = maps.read(canonicalRoot(root))
      // An empty map would say that the project has no code, and without code a full read takes no time.
      if (!saved || saved.graph.nodes.length === 0) {
        return null
      }
      const paths = new Set([...files.keys(), ...saved.files.keys()])
      const changed = [...paths].filter((path) => files.get(path) !== saved.files.get(path)).length
      return { ok: true, graph: saved.graph, unreadable: saved.unreadable, changed }
    }
  }

  /**
   * Gives background work for the shown map its turn. While it is still needed, it waits for a running load. Work for an
   * older map gets its turn at once, so it can end and let go of the source text.
   */
  function inBackground(isNeeded: () => boolean, work: () => void): void {
    setImmediate(() => {
      if (isNeeded() && [...loads].some((signal) => !signal.aborted)) {
        setTimeout(() => inBackground(isNeeded, work), LOAD_CHECK_MS)
      } else {
        work()
      }
    })
  }

  /** On its own, so nothing but this function holds the whole map. */
  function saveOf(root: string, { graph, unreadable, files, remembered }: LoadedMap): (() => void) | null {
    return files && maps ? () => maps.save(canonicalRoot(root), { graph, unreadable, files, remembered }) : null
  }

  function restOf(root: string, loaded: LoadedMap): MapRest {
    const { changed } = loaded
    const self = {}
    const isShown = (): boolean => shown === self
    let parts = loaded.parts ?? null
    let reading: Promise<boolean> | null = null
    let pending = loaded.hashes ? { hashes: loaded.hashes, hashNext: loaded.hashNext } : null
    let hashed: SourceHashes | null = null
    /** Only until the map is shown or dropped. */
    let save = saveOf(root, loaded)

    /** Hashes that are asked for before the background work is done are finished at once. */
    function finishHashes(): void {
      if (pending) {
        hashed = pending.hashes()
        pending = null
      }
    }

    /** Hashes in short turns, so the source text is released even if nobody asks for a hash. */
    function hashInBackground(): void {
      const isNeeded = (): boolean => isShown() && pending !== null
      inBackground(isNeeded, () => {
        const turnEnd = performance.now() + HASH_TURN_MS
        while (isNeeded()) {
          if (!pending?.hashNext?.()) {
            finishHashes()
          } else if (performance.now() >= turnEnd) {
            hashInBackground()
            return
          }
        }
      })
    }

    /** Reads the pages in short turns, as with the hashes, so the source text is released even if nobody asks for parts. */
    function readInBackground(): Promise<boolean> {
      return new Promise((resolve) => {
        function takeTurn(): void {
          const turnEnd = performance.now() + HASH_TURN_MS
          while (isShown()) {
            try {
              if (!parts?.readNext()) {
                break
              }
            } catch {
              // The map works without the parts, so it stays.
              parts = null
              break
            }
            if (performance.now() >= turnEnd) {
              inBackground(isShown, takeTurn)
              return
            }
          }
          resolve(parts?.isStale?.() ?? false)
        }
        inBackground(isShown, takeTurn)
      })
    }

    return {
      show() {
        shown = self
        save?.()
        save = null
        // The hashes of a saved map would parse all of the code, so they wait until someone asks.
        if (pending && changed === undefined) {
          hashInBackground()
        }
      },
      drop() {
        save = null
      },
      readParts: () => (reading ??= readInBackground()),
      parts: async (page) => (isShown() ? (parts?.of(page) ?? null) : null),
      hashes: async () => {
        if (!isShown()) {
          return null
        }
        finishHashes()
        return hashed
      }
    }
  }

  return {
    async load(root, { isReload, report, signal }) {
      loads.add(signal)
      try {
        const loaded = await loadMap(root, report, isReload ? undefined : savedMap(root), { memory: memoryOf(root), signal })
        if (!loaded.ok) {
          return loaded
        }
        const { graph, unreadable, changed, parsed } = loaded
        return { ok: true, graph, unreadable, changed, parsed, hasParts: loaded.parts !== undefined, rest: restOf(root, loaded) }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'The project graph could not be loaded.' }
      } finally {
        loads.delete(signal)
      }
    },
    clear() {
      shown = null
      memory = null
    },
    async close() {
      shown = null
      maps?.close()
    }
  }
}
