import type { Graph, PageParts } from '../../shared/graph'
import type { LoadReport } from '../load-log'
import type { SourceHashes } from '../graph/sourceHash'
import type { LoadMemory, Remembered } from './memory'

export const DETECT_CODE = {
  missingPackageJson: 'missing-package-json',
  invalidPackageJson: 'invalid-package-json',
  notNext: 'not-next',
  noCompiler: 'no-compiler'
} as const

export type DetectCode = (typeof DETECT_CODE)[keyof typeof DETECT_CODE] | string

export type DetectResult =
  | { ok: true }
  | { ok: false; code: DetectCode; error: string }

export type PagePartsSource = {
  /** Reads one page more. Returns false when all pages are read. */
  readNext: () => boolean
  /** The parts of a page, once all pages are read. Null when there is no such page. */
  of: (page: string) => PageParts | null
  /** For a saved map: whether the code changed before its parts were read. Then it has no parts, and the map is old. */
  isStale?: () => boolean
}

/**
 * Everything that decides a map, by path: the files that are there, with a hash of the text of each one that is read, and
 * the folders that cannot be read. Two reads with the same prints give the same map.
 */
export type FilePrints = Map<string, string>

export type LoadedMap = {
  ok: true
  graph: Graph
  unreadable: string[]
  /** Hashes the text this load read and releases it. It runs after the publish, so the graph never waits for it. */
  hashes?: () => SourceHashes
  /** Does a part of the work of `hashes`. Returns false when no part is left. */
  hashNext?: () => boolean
  /**
   * Reads the parts of the pages after the publish. It holds the source text until all pages are read. For a saved map it
   * parses the code first, so there it waits until someone asks.
   */
  parts?: PagePartsSource
  /** What the map was made from. Without it, the map is not saved. */
  files?: FilePrints
  /** What the next read can use again. It is saved with the map. */
  remembered?: Remembered
  /** How many code files were parsed. For the other ones, the earlier result was used. */
  parsed?: number
  /** For a saved map, how many files are different now. With 0 it is the same map that a full read gives. */
  changed?: number
}

/** `isStopped` says that the signal ended the load, so nothing is wrong with the project. */
export type LoadResult = LoadedMap | { ok: false; error: string; code?: DetectCode; isStopped?: true }

export type LoadOptions = {
  /** Keeps what the next load of the same project can use again. */
  memory?: LoadMemory
  /** Ends the load, because a newer one takes its place or the project was closed. */
  signal?: AbortSignal
}

/** Gives a saved map for the files that were just read, or null when they have to be parsed. */
export type ReuseMap = (files: FilePrints) => LoadedMap | null

export interface GraphCompiler {
  id: string
  detect(root: string): Promise<DetectResult>
  load(root: string, report?: LoadReport, reuse?: ReuseMap, options?: LoadOptions): Promise<LoadResult>
}
