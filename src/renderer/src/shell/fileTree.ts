import type { AgentRunSnapshot, ChangedLines } from '../../../shared/agent-runs'

/** A file that an agent changed and that waits for a review. */
export type ChangedFile = {
  /** Absent when no line could be counted, as for an image. */
  lines?: ChangedLines
  /** The copy of the project that has the new version. */
  cwd: string
  /** That copy does not have the file any more. */
  deleted?: boolean
}

export type FileNode = {
  /**
   * The path in the project, with `/` between the folders. A folder also ends with one, because a run can put a file in
   * the place of a folder, and the tree then has both.
   */
  path: string
  name: string
  /** Absent for a file. */
  children?: FileNode[]
  change?: ChangedFile
  /** A file somewhere in this folder has a change. */
  hasChanges: boolean
}

/** A top folder with more entries than this starts closed. */
const MAX_OPEN_CHILDREN = 30

/** The files that wait for a review in the project. A file that several runs changed has the lines of all of them. */
export function changesToReview(runs: AgentRunSnapshot[], root: string | null): Map<string, ChangedFile> {
  const changed = new Map<string, ChangedFile>()
  for (const run of runs) {
    if (run.status !== 'review' || run.settled || (run.projectRoot !== root && run.canonicalRoot !== root)) {
      continue
    }
    for (const { path, kind, lines } of run.changes) {
      const before = changed.get(path)?.lines
      changed.set(path, {
        cwd: run.cwd,
        deleted: kind === 'deleted',
        lines:
          lines && before
            ? { added: before.added + lines.added, removed: before.removed + lines.removed }
            : (lines ?? before)
      })
    }
  }
  return changed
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
export function fileTree(paths: string[], changes: Map<string, ChangedFile>): FileNode[] {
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
    folderAt(path.slice(0, Math.max(0, cut))).push({
      path,
      name: path.slice(cut + 1),
      change: changes.get(path),
      hasChanges: false
    })
  }
  finish(top)
  return top
}

/** The folders that are open until the user says otherwise: the small ones at the top, and the way to each change. */
export function openByDefault(nodes: FileNode[], depth = 0): string[] {
  return nodes.flatMap((node) =>
    node.children
      ? [
          ...(node.hasChanges || (depth === 0 && node.children.length <= MAX_OPEN_CHILDREN) ? [node.path] : []),
          ...openByDefault(node.children, depth + 1)
        ]
      : []
  )
}

/** The changed lines in short, such as `+2 -1`. */
export function changeText({ lines, deleted }: ChangedFile): string {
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
