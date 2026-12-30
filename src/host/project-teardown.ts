import { realpathSync } from 'node:fs'

export function canonicalRoot(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function sameRoot(left: string, right: string): boolean {
  return left === right || canonicalRoot(left) === canonicalRoot(right)
}

export function outgoingProjectRoot(
  previousRoot: string | null,
  keptRoot: string | null
): string | null {
  if (!previousRoot || (keptRoot !== null && sameRoot(previousRoot, keptRoot))) {
    return null
  }
  return previousRoot
}

export function shouldStopSessionsOnWatchFault(
  failedRoot: string | null,
  pendingOpenRoot: string | null
): boolean {
  return failedRoot !== null && (pendingOpenRoot === null || !sameRoot(failedRoot, pendingOpenRoot))
}
