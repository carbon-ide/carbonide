import { BRIEFS_DIR, CARBON_DIR } from './briefs/format'

export const SKIP_DIRS = [
  'node_modules',
  '.git',
  '.next',
  '.carbonide',
  '.claude',
  'dist',
  'coverage',
  'out',
  '.turbo',
  '.vercel',
  '.amplify'
] as const

export const WATCH_DEBOUNCE_MS = 180

/** The path below the project root, or null when it lies outside. A relative path is returned as it is. */
export function projectRelativePath(root: string, filePath: string): string | null {
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const normalizedPath = filePath.replace(/\\/g, '/').replace(/\/+$/, '')
  if (normalizedPath === normalizedRoot) {
    return ''
  }
  return normalizedPath.startsWith(`${normalizedRoot}/`)
    ? normalizedPath.slice(normalizedRoot.length + 1)
    : null
}

/** Whether a watched path belongs to the project's briefs and not to its source. */
export function isBriefsWatchPath(root: string, filePath: string): boolean {
  const relative = projectRelativePath(root, filePath) ?? filePath.replace(/\\/g, '/')
  return relative === CARBON_DIR || relative.startsWith(`${CARBON_DIR}/`)
}

export function isSkippedWatchPath(root: string, filePath: string): boolean {
  const relative = projectRelativePath(root, filePath)
  if (relative === null) {
    return true
  }
  const segments = relative.split('/').filter(Boolean)
  if (segments.lastIndexOf(CARBON_DIR) > 0) {
    return true
  }
  if (segments[0] === CARBON_DIR) {
    // The rest of `.carbon` and the temporary files of safe writes are not briefs.
    const inBriefs = relative === BRIEFS_DIR || relative.startsWith(`${BRIEFS_DIR}/`)
    return relative !== CARBON_DIR && (!inBriefs || relative.endsWith('.tmp'))
  }
  return segments.some((segment, index) => {
    if ((segment === 'dist' || segment === 'coverage' || segment === 'out') && index > 0) {
      return false
    }
    return (SKIP_DIRS as readonly string[]).includes(segment)
  })
}
