import type { Graph } from '../../shared/graph'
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

export type LoadResult =
  | {
      ok: true
      graph: Graph
      unreadable: string[]
      /** Hashes the text this load read and releases it. It runs after the publish, so the graph never waits for it. */
      hashes?: () => SourceHashes
      /** Does a part of the work of `hashes`. Returns false when no part is left. */
      hashNext?: () => boolean
      /** The hashes of a load in another thread, which has the text. Null when a later load or a failure ended the work. */
      hashesLater?: Promise<SourceHashes | null>
    }
  | { ok: false; error: string; code?: DetectCode }

export interface GraphCompiler {
  id: string
  detect(root: string): Promise<DetectResult>
  load(root: string): Promise<LoadResult>
}
