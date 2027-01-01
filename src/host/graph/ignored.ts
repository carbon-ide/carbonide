import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { join, posix } from 'node:path'
import { git } from '../run-git'

const LIST_TIMEOUT_MS = 10_000

/**
 * The folders that the rules of git ignore, such as the output of a build. One with a tracked file in it is not one of
 * them. A single ignored file is left to the briefs, which say that agent runs do not get it. Without an answer of git,
 * no folder is ignored. Each submodule follows its own rules.
 */
export function ignoredFolders(root: string): Set<string> {
  const ignored = ownIgnoredFolders(root)
  for (const submodule of checkedOutSubmodules(root)) {
    for (const folder of ignoredFolders(join(root, submodule))) {
      ignored.add(posix.join(submodule, folder))
    }
  }
  return ignored
}

/** Git does not look inside submodules here. */
function ownIgnoredFolders(root: string): Set<string> {
  const listed = git(
    root,
    ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
    LIST_TIMEOUT_MS
  )
  const paths = listed.ok ? listed.stdout.split('\0').filter(Boolean) : []
  const ignored = new Set<string>()
  // The repository around the project ignores all of it, which says nothing about the files in it.
  if (paths.includes('./')) {
    return ignored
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
  return ignored
}

function checkedOutSubmodules(root: string): string[] {
  const listed = git(root, ['ls-files', '-z', '--stage'], LIST_TIMEOUT_MS)
  // `<mode> <id> <stage>\t<path>`
  const entries = listed.ok ? listed.stdout.split('\0').filter((entry) => entry.startsWith('160000 ')) : []
  const paths = new Set(entries.map((entry) => entry.slice(entry.indexOf('\t') + 1)))
  // Without a `.git` of its own, this repository would answer again. A link could lead back here without an end.
  return [...paths].filter((path) => existsSync(join(root, path, '.git')) && !isBehindLink(root, path))
}

function isBehindLink(root: string, path: string): boolean {
  try {
    return realpathSync(join(root, path)) !== join(realpathSync(root), path)
  } catch {
    return true
  }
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
