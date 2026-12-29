import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { RunWorkspace } from './agent-runs'
import { RUN_SKIP_DIRS } from './run-files'
import { git, gitBytes, type GitResult } from './run-git'

const TIMEOUT_MS = 120_000
/** How many objects are read from git at once, and how much of them is in memory then. */
const READ_BATCH = 100
export const READ_BATCH_BYTES = 16 * 1024 * 1024

/** The mode of the link that git keeps for a submodule. */
const SUBMODULE = '160000'

/** What git knows about one file of a tree. */
export type Entry = { mode: string; oid: string }
export type Entries = Map<string, Entry>

/** A project without git gets a repository of its own inside the run folder, which is deleted with the run. */
export function privateRepository(run: RunWorkspace): string {
  return join(run.runDir, 'checkpoints.git')
}

/** Arguments that lead git to the repository that holds the checkpoints of a run. */
export function repositoryArgs(run: RunWorkspace): string[] {
  return run.isolation === 'worktree' ? [] : [`--git-dir=${privateRepository(run)}`]
}

export function runGit(
  run: RunWorkspace,
  args: string[],
  input?: string | Buffer,
  env?: NodeJS.ProcessEnv
): GitResult {
  return git(run.folder, [...repositoryArgs(run), ...args], TIMEOUT_MS, input, env)
}

export function check(result: GitResult, fallback: string): string {
  if (!result.ok) {
    throw new Error(result.missing ? 'Git is not installed.' : result.stderr || fallback)
  }
  return result.stdout
}

export function sameEntry(left: Entry | null | undefined, right: Entry | null | undefined): boolean {
  return left?.mode === right?.mode && left?.oid === right?.oid
}

export function isRegular(entry: Entry | null | undefined): entry is Entry {
  return entry !== null && entry !== undefined && entry.mode.startsWith('100')
}

/**
 * The paths that differ, in the order of git. A run reviews neither tool folders nor the link that git keeps for a
 * submodule.
 */
export function changedPaths(from: Entries, to: Entries): string[] {
  const submodules = new Set<string>()
  const changed: string[] = []
  for (const path of new Set([...from.keys(), ...to.keys()])) {
    const [before, after] = [from.get(path), to.get(path)]
    if (sameEntry(before, after)) {
      continue
    }
    if (before?.mode === SUBMODULE || after?.mode === SUBMODULE) {
      submodules.add(path)
    } else if (!path.split('/').some((part) => RUN_SKIP_DIRS.has(part))) {
      changed.push(path)
    }
  }
  const isInSubmodule = (path: string): boolean => submodules.size > 0 && parentsOf(path).some((parent) => submodules.has(parent))
  return changed
    .filter((path) => !isInSubmodule(path))
    .map((path) => ({ path, bytes: Buffer.from(path) }))
    .sort((left, right) => Buffer.compare(left.bytes, right.bytes))
    .map(({ path }) => path)
}

/** The folders that a path is in, the outer ones first. */
export function parentsOf(path: string): string[] {
  const parts = path.split('/')
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'))
}

export function readEntries(run: RunWorkspace, tree: string): Entries {
  const listed = check(runGit(run, ['ls-tree', '-r', '-z', '--full-tree', tree]), 'The changes could not be read.')
  const entries: Entries = new Map()
  for (const line of listed.split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t')
    const [mode = '', , oid = ''] = line.slice(0, tab).split(' ')
    // Old commits can have other permissions, and git only tells whether the owner can run a file.
    const known = mode.startsWith('100') ? (parseInt(mode, 8) & 0o100 ? '100755' : '100644') : mode
    entries.set(line.slice(tab + 1), { mode: known, oid })
  }
  return entries
}

/** Windows does not keep whether a file can be run, and the project can tell git to ignore that on every disk. */
function ignoresPermissions(run: RunWorkspace): boolean {
  return (
    process.platform === 'win32' ||
    git(run.folder, ['config', '--type=bool', '--get', 'core.fileMode']).stdout === 'false'
  )
}

/**
 * The files of the disk with the permissions that git would commit for them. When git ignores the ones on the disk, each
 * file has those of the first of `recorded` that knows it, so a change of them shows only when it was committed.
 */
export function withRecordedModes(run: RunWorkspace, files: Entries, ...recorded: Entries[]): Entries {
  if (!ignoresPermissions(run)) {
    return files
  }
  return new Map(
    [...files].map(([path, entry]): [string, Entry] => {
      const known = isRegular(entry) && recorded.map((entries) => entries.get(path)).find(isRegular)
      return [path, known ? { mode: known.mode, oid: entry.oid } : entry]
    })
  )
}

/** Gives git an index of its own with these files, so the one of the worktree and what is staged there do not change. */
export function withIndex<T>(
  run: RunWorkspace,
  entries: Iterable<[string, Entry]>,
  fallback: string,
  use: (env: NodeJS.ProcessEnv) => T
): T {
  const env = { GIT_INDEX_FILE: join(run.runDir, `checkpoint-${randomUUID()}.index`) }
  try {
    const lines = [...entries].map(([path, { mode, oid }]) => `${mode} ${oid}\t${path}\0`)
    check(runGit(run, ['update-index', '-z', '--index-info'], lines.join(''), env), fallback)
    return use(env)
  } finally {
    rmSync(env.GIT_INDEX_FILE, { force: true })
  }
}

/**
 * Writes a tree. Fails when git does not have one of the objects. With `mayLack` it does not, because a partial clone
 * lacks some on purpose.
 */
export function writeEntries(
  run: RunWorkspace,
  entries: Iterable<[string, Entry]>,
  fallback: string,
  mayLack = false
): string {
  return withIndex(run, entries, fallback, (env) =>
    check(runGit(run, ['write-tree', ...(mayLack ? ['--missing-ok'] : [])], undefined, env), fallback)
  )
}

export function objectSizes(run: RunWorkspace, oids: string[], fallback: string): Array<{ oid: string; size: number }> {
  if (oids.length === 0) {
    return []
  }
  const listed = check(runGit(run, ['cat-file', '--batch-check'], `${oids.join('\n')}\n`), fallback).split('\n')
  return oids.map((oid, index) => {
    const size = /^[0-9a-f]+ blob (\d+)$/.exec(listed[index] ?? '')?.[1]
    if (size === undefined) {
      throw new Error(fallback)
    }
    return { oid, size: Number(size) }
  })
}

/** Reads objects in parts, so only some of them are in memory at once. */
export function readObjects(
  run: RunWorkspace,
  objects: Array<{ oid: string; size: number }>,
  fallback: string,
  use: (oid: string, content: Buffer) => void
): void {
  const batches: string[][] = []
  let batchBytes = 0
  for (const { oid, size } of objects) {
    const last = batches.at(-1)
    if (last && last.length < READ_BATCH && batchBytes + size <= READ_BATCH_BYTES) {
      last.push(oid)
      batchBytes += size
    } else {
      batches.push([oid])
      batchBytes = size
    }
  }
  for (const batch of batches) {
    const output = gitBytes(run.folder, [...repositoryArgs(run), 'cat-file', '--batch'], `${batch.join('\n')}\n`)
    let offset = 0
    for (const oid of batch) {
      const headerEnd = output?.indexOf('\n', offset) ?? -1
      const header = headerEnd < 0 ? '' : output!.toString('utf8', offset, headerEnd)
      const size = Number(/^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1] ?? NaN)
      if (!output || Number.isNaN(size)) {
        throw new Error(fallback)
      }
      use(oid, output.subarray(headerEnd + 1, headerEnd + 1 + size))
      offset = headerEnd + 1 + size + 1
    }
  }
}
