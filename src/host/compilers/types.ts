import type { Graph } from '../../shared/graph'
import type { LoadReport } from '../load-log'
import type { SourceHashes } from '../graph/sourceHash'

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
  /** What the map was made from. Without it, the map is not saved. */
  files?: FilePrints
  /** For a saved map, how many files are different now. With 0 it is the same map that a full read gives. */
  changed?: number
}

export type LoadResult = LoadedMap | { ok: false; error: string; code?: DetectCode }

/** Gives a saved map for the files that were just read, or null when they have to be parsed. */
export type ReuseMap = (files: FilePrints) => LoadedMap | null

export interface GraphCompiler {
  id: string
  detect(root: string): Promise<DetectResult>
  load(root: string, report?: LoadReport, reuse?: ReuseMap): Promise<LoadResult>
}
