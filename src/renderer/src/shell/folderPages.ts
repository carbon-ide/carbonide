import { useEffect, type Dispatch, type SetStateAction } from 'react'
import { MAX_CATALOG_FILES, type ChatApi } from '../../../shared/chat'
import type { FileNode } from './fileTree'

export type Listing = {
  files: string[]
  /** The folders whose contents the list does not have completely. */
  partial: ReadonlySet<string>
  /** The folders that could not be read. What they had before stays in the list. */
  unreadable: string[]
}

/** What was read of one folder that the list does not have completely. */
export type FolderPage = {
  files: string[]
  more: boolean
  failed: boolean
  /** The folder was not read yet. The page only keeps the row of a folder with a change. */
  unread?: boolean
}

/** Tells which folders have to be read one by one. A folder that is not in a list with gaps was found in such a folder. */
export function incompleteFolders(listing: Listing | null): (folder: string) => boolean {
  if (!listing || listing.partial.size === 0) {
    return () => false
  }
  const listed = new Set(listing.files)
  return (folder) => listing.partial.has(folder) || (folder !== '' && !listed.has(folder))
}

function parentOf(folder: string): string {
  return folder.slice(0, folder.lastIndexOf('/', folder.length - 2) + 1)
}

/**
 * The list with the folders that were read one by one. A folder that is gone from its parent is left out, but not one
 * that the list of its parent may not reach, such as a changed folder after the first entries of a large one.
 */
export function filesWithPages(
  files: string[],
  pages: ReadonlyMap<string, FolderPage>,
  incomplete: (folder: string) => boolean
): string[] {
  const all = new Set(files)
  const isCut = (folder: string): boolean => {
    const page = pages.get(folder)
    return incomplete(folder) && (!page || page.more || page.failed || page.unread === true)
  }
  const canExist = (folder: string): boolean =>
    folder === '' || all.has(folder) || (isCut(parentOf(folder)) && canExist(parentOf(folder)))
  // A folder has a longer path than its parent, so the parent comes first.
  for (const folder of [...pages.keys()].sort((a, b) => a.length - b.length)) {
    if (incomplete(folder) && canExist(folder)) {
      for (const path of pages.get(folder)?.files ?? []) {
        all.add(path)
      }
    }
  }
  return [...all]
}

type WantedPage = [folder: string, limit: number, hasChanges: boolean]

/** The incomplete folders on screen, with how many entries to read of each. The top one is read when more is asked for. */
export function pagesToRead(
  nodes: FileNode[],
  open: ReadonlySet<string>,
  incomplete: (folder: string) => boolean,
  limits: ReadonlyMap<string, number>
): WantedPage[] {
  const inside = (level: FileNode[]): WantedPage[] =>
    level.flatMap(({ path, children, hasChanges }) =>
      children && open.has(path)
        ? [
            ...(incomplete(path) ? [[path, limits.get(path) ?? MAX_CATALOG_FILES, hasChanges] as WantedPage] : []),
            ...inside(children)
          ]
        : []
    )
  const top = limits.get('')
  return [...(top !== undefined && incomplete('') ? [['', top, false] as WantedPage] : []), ...inside(nodes)]
}

/** The incomplete folders with a change somewhere in them. */
function changedFolders(nodes: FileNode[], incomplete: (folder: string) => boolean): string[] {
  return nodes.flatMap(({ path, children, hasChanges }) =>
    children && hasChanges ? [...(incomplete(path) ? [path] : []), ...changedFolders(children, incomplete)] : []
  )
}

/**
 * Gives each incomplete folder with a change a page that names at least the folder. Without it, a new folder whose
 * files were not read yet loses its row when the change is accepted.
 */
export function useChangedFolderPages(
  nodes: FileNode[],
  incomplete: (folder: string) => boolean,
  setPages: Dispatch<SetStateAction<ReadonlyMap<string, FolderPage>>>
): void {
  useEffect(() => {
    const changed = changedFolders(nodes, incomplete)
    setPages((before) => {
      const missing = changed.filter((folder) => !before.get(folder)?.files.length)
      if (missing.length === 0) {
        return before
      }
      const pages = new Map(before)
      for (const folder of missing) {
        const page = before.get(folder) ?? { more: false, failed: false, unread: true }
        pages.set(folder, { ...page, files: [folder] })
      }
      return pages
    })
  }, [incomplete, nodes, setPages])
}

/** The pages without those of folders that are gone from the complete list of `folder`. Those in `kept` stay. */
function withoutGone(
  pages: ReadonlyMap<string, FolderPage>,
  folder: string,
  files: string[],
  kept: ReadonlySet<string>
): Map<string, FolderPage> {
  const listed = new Set(files)
  const isGone = (path: string): boolean =>
    path !== folder &&
    path.startsWith(folder) &&
    !kept.has(path) &&
    !listed.has(path.slice(0, path.indexOf('/', folder.length) + 1))
  return new Map([...pages].filter(([path]) => !isGone(path)))
}

/**
 * Reads the folders in `wanted`, the JSON of `pagesToRead`, and reads them again with each new list. The page of a
 * folder that closes stays, because it can be all that keeps the row of a folder past the limit. If that folder is
 * deleted, its row stays until the user opens it and the host has no entries for it. No entries do not remove a folder
 * with a change, because the change can be what creates it.
 */
export function useFolderPages(
  api: { chat: Pick<ChatApi, 'folder'> } | undefined,
  root: string,
  listing: Listing | null,
  wanted: string,
  setPages: Dispatch<SetStateAction<ReadonlyMap<string, FolderPage>>>
): void {
  useEffect(() => {
    if (!api || !listing) {
      return
    }
    let stopped = false
    const folders = JSON.parse(wanted) as ReturnType<typeof pagesToRead>
    const open = new Set(folders.map(([folder]) => folder))
    for (const [folder, limit, hasChanges] of folders) {
      void api.chat
        .folder(root, folder, limit)
        .catch(() => null)
        .then((read) => {
          if (stopped) {
            return
          }
          setPages((before) => {
            if (!read || read.unreadable) {
              // What was read before stays.
              const { files, more } = before.get(folder) ?? { files: [], more: false }
              return new Map(before).set(folder, { files, more, failed: true })
            }
            const { more } = read
            const files = read.files.length === 0 && hasChanges ? [folder] : read.files
            const pages = more ? new Map(before) : withoutGone(before, folder, files, open)
            return pages.set(folder, { files, more, failed: false })
          })
        })
    }
    return () => {
      stopped = true
    }
  }, [api, listing, root, setPages, wanted])
}
