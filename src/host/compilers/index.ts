import { DETECT_CODE, type DetectResult, type GraphCompiler, type LoadOptions, type LoadResult, type ReuseMap } from './types'
import type { LoadReport } from '../load-log'
import { nextCompiler } from './next/compiler'

export type { DetectResult, GraphCompiler, LoadOptions, LoadResult, ReuseMap }
export { DETECT_CODE }

export const COMPILERS: readonly GraphCompiler[] = [nextCompiler]

export async function detectProject(
  root: string,
  compilers: readonly GraphCompiler[] = COMPILERS
): Promise<DetectResult> {
  let lastFailure: Extract<DetectResult, { ok: false }> | null = null
  for (const compiler of compilers) {
    const detected = await compiler.detect(root)
    if (detected.ok) {
      return detected
    }
    lastFailure = detected
  }
  return (
    lastFailure ?? {
      ok: false,
      code: DETECT_CODE.noCompiler,
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    }
  )
}

export async function loadCompiledProject(
  root: string,
  compilers: readonly GraphCompiler[] = COMPILERS,
  report?: LoadReport,
  reuse?: ReuseMap,
  options?: LoadOptions
): Promise<LoadResult> {
  let lastFailure: Extract<DetectResult, { ok: false }> | null = null
  for (const compiler of compilers) {
    const detected = await compiler.detect(root)
    if (!detected.ok) {
      lastFailure = detected
      continue
    }
    return compiler.load(root, report, reuse, options)
  }
  const failure =
    lastFailure ??
    ({
      ok: false as const,
      code: DETECT_CODE.noCompiler,
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    } satisfies Extract<DetectResult, { ok: false }>)
  return { ok: false, error: failure.error, code: failure.code }
}
