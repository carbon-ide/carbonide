import type { AgentRunSnapshot, ChangedLines } from '../../../shared/agent-runs'
import { BRIEFS_DIR } from '../../../shared/brief-paths'

/** A file that one run of an agent changed and that waits for a review. */
export type ChangedFile = {
  runId: string
  /** Absent when no line could be counted, as for an image. */
  lines?: ChangedLines
  /** The copy of the project that has the new version. */
  cwd: string
  /** That copy does not have the file any more. */
  deleted?: boolean
  /** The review of the run that found this change. */
  reviewId?: string
}

/** The changes to each file by its path, one for each run. Accept takes the change of one run, so they are not added up. */
export type FileChanges = ReadonlyMap<string, ChangedFile[]>

export type FileNode = {
  /** The path, or for one of several changes to a file, the path and the run. No path has two slashes in a row. */
  id: string
  /**
   * The path in the project, with `/` between the folders. A folder also ends with one, because a run can put a file in
   * the place of a folder, and the tree then has both.
   */
  path: string
  name: string
  /** Absent for a file. */
  children?: FileNode[]
  change?: ChangedFile
  /** Other runs changed the file too, and each one has its own row. */
  shared?: boolean
  /** A file somewhere in this folder has a change. */
  hasChanges: boolean
}

/** A top folder with more entries than this starts closed. */
const MAX_OPEN_CHILDREN = 30

function isRunOf(run: AgentRunSnapshot, root: string | null): boolean {
  return run.projectRoot === root || run.canonicalRoot === root
}

/** The runs in the project with files that wait for a review. */
export function runsToReview(runs: AgentRunSnapshot[], root: string | null): AgentRunSnapshot[] {
  return runs.filter((run) => run.status === 'review' && !run.settled && isRunOf(run, root) && run.changes.length > 0)
}

/** The files that wait for a review in the project. */
export function changesToReview(runs: AgentRunSnapshot[], root: string | null): FileChanges {
  const changed = new Map<string, ChangedFile[]>()
  for (const run of runsToReview(runs, root)) {
    for (const { path, kind, lines } of run.changes) {
      const change = { runId: run.id, cwd: run.cwd, deleted: kind === 'deleted', lines, reviewId: run.reviewId }
      changed.set(path, [...(changed.get(path) ?? []), change])
    }
  }
  return changed
}

/** The brief files that each run wrote, by its id. */
export type WrittenBriefs = ReadonlyMap<string, string[]>

/** A run lists no changes while its chat runs another turn, so then it keeps the brief files of its last review. */
export function writtenBriefs(known: WrittenBriefs, runs: AgentRunSnapshot[]): WrittenBriefs {
  const open = runs.filter((run) => !run.settled)
  return new Map(
    open.map(({ id, status, changes }) => {
      const written = changes.filter(({ path, kind }) => path.startsWith(`${BRIEFS_DIR}/`) && kind !== 'deleted')
      return [id, status === 'review' ? written.map(({ path }) => path) : (known.get(id) ?? [])]
    })
  )
}

/** The brief files that wait for Accept in the project. */
export function briefsToReview(written: WrittenBriefs, runs: AgentRunSnapshot[], root: string | null): ReadonlySet<string> {
  return new Set(runs.filter((run) => isRunOf(run, root)).flatMap(({ id }) => written.get(id) ?? []))
}

const { compare } = new Intl.Collator('en', { numeric: true })

function finish(nodes: FileNode[]): boolean {
  let any = false
  for (const node of nodes) {
    node.hasChanges = node.children ? finish(node.children) : node.change !== undefined
    any ||= node.hasChanges
  }
  nodes.sort((a, b) => Number(!a.children) - Number(!b.children) || compare(a.name, b.name))
  return any
}

/** `paths` can come in any order, and a folder ends with `/`. A changed file that is not in the list yet is added. */
export function fileTree(paths: string[], changes: FileChanges): FileNode[] {
  const top: FileNode[] = []
  const folders = new Map<string, FileNode[]>([['', top]])
  const folderAt = (path: string): FileNode[] => {
    const known = folders.get(path)
    if (known) {
      return known
    }
    const children: FileNode[] = []
    folders.set(path, children)
    const cut = path.lastIndexOf('/')
    folderAt(path.slice(0, Math.max(0, cut))).push({
      id: `${path}/`,
      path: `${path}/`,
      name: path.slice(cut + 1),
      children,
      hasChanges: false
    })
    return children
  }
  for (const path of new Set([...paths, ...changes.keys()])) {
    if (path.endsWith('/')) {
      folderAt(path.slice(0, -1))
      continue
    }
    const cut = path.lastIndexOf('/')
    const siblings = folderAt(path.slice(0, Math.max(0, cut)))
    const file = { path, name: path.slice(cut + 1), hasChanges: false }
    const made = changes.get(path) ?? []
    if (made.length > 1) {
      siblings.push(...made.map((change) => ({ ...file, id: `${path}//${change.runId}`, change, shared: true })))
    } else {
      siblings.push({ ...file, id: path, change: made[0] })
    }
  }
  finish(top)
  return top
}

export function fileWithId(nodes: FileNode[], id: string): FileNode | null {
  for (const node of nodes) {
    const found = node.children ? fileWithId(node.children, id) : node.id === id ? node : null
    if (found) {
      return found
    }
  }
  return null
}

/**
 * The folders that are open until the user says otherwise: the small ones at the top, and the way to each change. The
 * size of an `incomplete` folder is not known.
 */
export function openByDefault(
  nodes: FileNode[],
  incomplete: (folder: string) => boolean = () => false,
  depth = 0
): string[] {
  const isSmall = ({ path, children = [] }: FileNode): boolean =>
    depth === 0 && children.length <= MAX_OPEN_CHILDREN && !incomplete(path)
  return nodes.flatMap((node) =>
    node.children
      ? [
          ...(node.hasChanges || isSmall(node) ? [node.path] : []),
          ...openByDefault(node.children, incomplete, depth + 1)
        ]
      : []
  )
}

/** The start of the id is enough to find the run, because the review shows the folder of the run with the whole id. */
export function runName(runId: string): string {
  return `Run ${runId.slice(0, 8)}`
}

/** The changed lines in short, such as `+2 -1`. */
export function changeText({ lines, deleted }: Pick<ChangedFile, 'lines' | 'deleted'>): string {
  if (deleted) {
    return 'deleted'
  }
  const parts = lines ? [lines.added && `+${lines.added}`, lines.removed && `-${lines.removed}`].filter(Boolean) : []
  return parts.join(' ') || 'changed'
}

/** The last part of a path. */
export function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
}
