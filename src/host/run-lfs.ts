import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { RunWorkspace } from './agent-runs'
import {
  check,
  isRegular,
  objectSizes,
  READ_BATCH_BYTES,
  readObjects,
  repositoryArgs,
  runGit,
  withIndex,
  type Entries,
  type Entry
} from './run-entries'
import { hashRegularFile } from './run-files'
import { gitToFile } from './run-git'

const UNREADABLE = 'The changes could not be read.'

/** The paths that are in git-lfs by the `.gitattributes` files of `tree`. The ones on the disk can have later edits. */
function trackedPaths(run: RunWorkspace, tree: Entries, paths: string[]): Set<string> {
  const rules = [...tree].filter(([path, entry]) => /(^|\/)\.gitattributes$/.test(path) && isRegular(entry))
  const names = paths.map((path) => `${path}\0`).join('')
  // Three fields for each file: its path, the name of the attribute and the value.
  const fields = withIndex(run, rules, UNREADABLE, (env) =>
    check(runGit(run, ['check-attr', '--cached', '-z', '--stdin', 'filter'], names, env), UNREADABLE)
  ).split('\0')
  return new Set(fields.filter((_, index) => index % 3 === 0 && fields[index + 2] === 'lfs'))
}

/** The hash of a large object. Git writes it to the disk first, so it is never in memory as a whole. */
function hashLargeObject(run: RunWorkspace, oid: string, size: number): string | null {
  const folder = mkdtempSync(join(run.runDir, 'lfs-'))
  try {
    const file = join(folder, 'object')
    const written = gitToFile(run.folder, [...repositoryArgs(run), 'cat-file', 'blob', oid], file)
    const content = written ? hashRegularFile(file) : null
    return content?.size === size ? content.hash : null
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/**
 * The object of the pointer that git-lfs would commit for each of these files of `tree`, by its path. It has only
 * regular files that the tree keeps in git-lfs. The content comes from git and not from the disk, which can have later
 * edits.
 */
export function lfsPointers(run: RunWorkspace, tree: Entries, paths: string[]): Map<string, string> {
  const regular = paths.flatMap((path): Array<[string, Entry]> => {
    const entry = tree.get(path)
    return isRegular(entry) ? [[path, entry]] : []
  })
  if (regular.length === 0) {
    return new Map()
  }
  const tracked = trackedPaths(
    run,
    tree,
    regular.map(([path]) => path)
  )
  const wanted = regular.filter(([path]) => tracked.has(path))
  const objects = objectSizes(run, [...new Set(wanted.map(([, { oid }]) => oid))], UNREADABLE)
  const hashes = new Map<string, { hash: string; size: number }>()
  const small = objects.filter(({ size }) => size <= READ_BATCH_BYTES)
  readObjects(run, small, UNREADABLE, (oid, content) => {
    hashes.set(oid, { hash: createHash('sha256').update(content).digest('hex'), size: content.length })
  })
  for (const { oid, size } of objects.filter((object) => object.size > READ_BATCH_BYTES)) {
    const hash = hashLargeObject(run, oid, size)
    if (hash !== null) {
      hashes.set(oid, { hash, size })
    }
  }
  return new Map(
    wanted.flatMap(([path, { oid }]): Array<[string, string]> => {
      const content = hashes.get(oid)
      if (!content) {
        return []
      }
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${content.hash}\nsize ${content.size}\n`
      const algorithm = oid.length === 64 ? 'sha256' : 'sha1'
      return [[path, createHash(algorithm).update(`blob ${pointer.length}\0${pointer}`).digest('hex')]]
    })
  )
}
