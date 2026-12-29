import { baseName } from '../map/heads'
import { runName, type ChangedFile } from '../shell/fileTree'

const FILE_TAB = 'file:'

export const fileTab = (path: string): string => `${FILE_TAB}${path}`

/** The file that a tab shows, or null for another tab. */
export const pathOfTab = (tab: string): string | null => (tab.startsWith(FILE_TAB) ? tab.slice(FILE_TAB.length) : null)

/** The name of each open file. Files with the same name also show their folder, and the whole path if that is the same too. */
export function fileLabels(paths: string[]): Map<string, string> {
  const inFolder = (path: string): string => path.split('/').slice(-2).join('/')
  const isShared = (name: (path: string) => string, path: string): boolean =>
    paths.some((other) => other !== path && name(other) === name(path))
  return new Map(
    paths.map((path) => [
      path,
      !isShared(baseName, path) ? baseName(path) : !isShared(inFolder, path) ? inFolder(path) : path
    ])
  )
}

/** Puts a tab before or after another one. */
export function moveTab(tabs: string[], id: string, target: string, after: boolean): string[] {
  const rest = tabs.filter((tab) => tab !== id)
  const at = rest.indexOf(target)
  if (at < 0 || rest.length === tabs.length) {
    return tabs
  }
  rest.splice(after ? at + 1 : at, 0, id)
  return rest
}

/** The files that were open in a project. */
export type OpenFiles = {
  open: string[]
  /** The file on screen, or null while the map or another tab was. */
  active: string | null
}

const NO_FILES: OpenFiles = { open: [], active: null }

const storageKey = (root: string): string => `carbonide.tabs:${root}`

export function readOpenFiles(root: string): OpenFiles {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(root)) ?? 'null') as Partial<OpenFiles> | null
    if (!Array.isArray(saved?.open)) {
      return NO_FILES
    }
    const open = [...new Set(saved.open.filter((path) => typeof path === 'string' && path !== ''))]
    return { open, active: open.find((path) => path === saved.active) ?? null }
  } catch {
    return NO_FILES
  }
}

export function saveOpenFiles(root: string, files: OpenFiles): void {
  try {
    if (files.open.length === 0) {
      localStorage.removeItem(storageKey(root))
    } else {
      localStorage.setItem(storageKey(root), JSON.stringify(files))
    }
  } catch {
    // The tabs still work, they only do not come back.
  }
}

export type FileVersion = {
  /** The run whose version is shown, or null for the one in the project. */
  runId: string | null
  /** The folder of that version. Null for the project. */
  cwd: string | null
  note: string | null
}

/**
 * Which version of a file is shown. `wanted` is a run, null for the project, or undefined when the user chose none: then
 * a changed file shows its change.
 */
export function versionOf(changes: ChangedFile[], wanted: string | null | undefined): FileVersion {
  const change = wanted === null ? undefined : (changes.find(({ runId }) => runId === wanted) ?? changes[0])
  if (!change) {
    return { runId: null, cwd: null, note: null }
  }
  return change.deleted
    ? { runId: null, cwd: null, note: `${runName(change.runId)} deleted this file. This is the version in the project.` }
    : { runId: change.runId, cwd: change.cwd, note: null }
}
