import { readdirSync } from 'node:fs'
import { join, posix } from 'node:path'
import { git } from '../run-git'

const LIST_TIMEOUT_MS = 10_000

/**
 * Tells which folders the rules of git ignore, such as the output of a build. One with a tracked file in it is not one of
 * them. A single ignored file is left to the briefs, which say that agent runs do not get it. Without an answer of git,
 * no folder is ignored.
 */
export function ignoredFolders(root: string): (path: string) => boolean {
  const listed = git(
    root,
    ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
    LIST_TIMEOUT_MS
  )
  const paths = listed.ok ? listed.stdout.split('\0').filter(Boolean) : []
  const ignored = new Set<string>()
  // The repository around the project ignores all of it, which says nothing about the files in it.
  if (paths.includes('./')) {
    return () => false
  }
  let folders = paths.filter((path) => path.endsWith('/')).map((path) => path.slice(0, -1))
  while (folders.length > 0) {
    // Git also lists a folder when each file in it is ignored on its own. Only the folders in such a one can still count.
    const matched = matchedByRules(root, folders)
    if (!matched) {
      break
    }
    matched.forEach((path) => ignored.add(path))
    folders = folders.filter((path) => !matched.has(path)).flatMap((path) => foldersIn(root, path))
  }
  return (path) => ignored.has(path)
}

/** Null when git could not tell. */
function matchedByRules(root: string, paths: string[]): Set<string> | null {
  const { status, stdout } = git(root, ['check-ignore', '--stdin', '-z'], LIST_TIMEOUT_MS, paths.join('\0'))
  // It exits with 1 when no rule matches.
  return status === 0 || status === 1 ? new Set(stdout.split('\0').filter(Boolean)) : null
}

function foldersIn(root: string, folder: string): string[] {
  try {
    return readdirSync(join(root, folder), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => posix.join(folder, entry.name))
  } catch {
    return []
  }
}
