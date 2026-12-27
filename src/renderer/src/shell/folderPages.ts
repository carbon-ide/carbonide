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
export type FolderPage = { files: string[]; more: boolean; failed: boolean }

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
    return incomplete(folder) && (!page || page.more || page.failed)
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

/** The incomplete folders on screen, with how many entries to read of each. The top one is read when more is asked for. */
export function pagesToRead(
  nodes: FileNode[],
  open: ReadonlySet<string>,
  incomplete: (folder: string) => boolean,
  limits: ReadonlyMap<string, number>
): Array<[folder: string, limit: number]> {
  const inside = (level: FileNode[]): Array<[string, number]> =>
    level.flatMap(({ path, children }) =>
      children && open.has(path)
        ? [
            ...(incomplete(path) ? [[path, limits.get(path) ?? MAX_CATALOG_FILES] as [string, number]] : []),
            ...inside(children)
          ]
        : []
    )
  const top = limits.get('')
  return [...(top !== undefined && incomplete('') ? [['', top] as [string, number]] : []), ...inside(nodes)]
}

/**
 * Reads the folders in `wanted`, the JSON of `pagesToRead`, and reads them again with each new list. The pages of other
 * folders are dropped, because nothing would tell that such a folder is gone when the list of its parent is cut.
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
    const isWanted = new Set(folders.map(([folder]) => folder))
    setPages((before) => {
      const kept = [...before].filter(([folder]) => isWanted.has(folder))
      return kept.length === before.size ? before : new Map(kept)
    })
    for (const [folder, limit] of folders) {
      void api.chat
        .folder(root, folder, limit)
        .catch(() => null)
        .then((read) => {
          if (stopped) {
            return
          }
          setPages((before) => {
            const known = before.get(folder)
            const page =
              read && !read.unreadable
                ? { files: read.files, more: read.more, failed: false }
                : // What was read before stays.
                  { files: known?.files ?? [], more: known?.more ?? false, failed: true }
            return new Map(before).set(folder, page)
          })
        })
    }
    return () => {
      stopped = true
    }
  }, [api, listing, root, setPages, wanted])
}
