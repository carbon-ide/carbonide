import type { Graph, PageParts } from '../../shared/graph'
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

export type PagePartsSource = {
  /** Reads one page more. Returns false when all pages are read. */
  readNext: () => boolean
  /** The parts of a page, once all pages are read. Null when there is no such page. */
  of: (page: string) => PageParts | null
}

export type LoadResult =
  | {
      ok: true
      graph: Graph
      unreadable: string[]
      /** Hashes the text this load read and releases it. It runs after the publish, so the graph never waits for it. */
      hashes?: () => SourceHashes
      /** Does a part of the work of `hashes`. Returns false when no part is left. */
      hashNext?: () => boolean
      /** Reads the parts of the pages after the publish. It holds the source text until all pages are read. */
      parts?: PagePartsSource
    }
  | { ok: false; error: string; code?: DetectCode }

export interface GraphCompiler {
  id: string
  detect(root: string): Promise<DetectResult>
  load(root: string): Promise<LoadResult>
}
