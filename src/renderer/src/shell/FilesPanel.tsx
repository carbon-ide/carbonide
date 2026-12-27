import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { MAX_CATALOG_FILES, type ChatCatalog } from '../../../shared/chat'
import type { CarbonideApi } from '../../../shared/ipc'
import { FilePreviewDialog } from '../FilePreview'
import { Tree, type TreeNode } from '../ui'
import {
  changeText,
  fileTree,
  fileWithId,
  folderName,
  openByDefault,
  runName,
  type FileChanges,
  type FileNode
} from './fileTree'
import {
  filesWithPages,
  incompleteFolders,
  pagesToRead,
  useChangedFolderPages,
  useFolderPages,
  type FolderPage,
  type Listing
} from './folderPages'

type FilesPanelApi = Pick<CarbonideApi, 'chat' | 'files' | 'project' | 'graph'>

function listingOf({ files, partial = [], unreadable = [] }: ChatCatalog, before: Listing | null): Listing {
  const kept = (before?.files ?? []).filter((path) =>
    unreadable.some((folder) => path !== folder && path.startsWith(folder))
  )
  return { files: [...files, ...kept], partial: new Set(partial), unreadable }
}

/**
 * The files of the project, read again when something in it changes. Null until they are read. After a failed read the
 * earlier list stays.
 */
function useProjectFiles(
  api: FilesPanelApi | undefined,
  root: string,
  visible: boolean
): { listing: Listing | null; failed: boolean } {
  const [listing, setListing] = useState<Listing | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!api || !visible) {
      return
    }
    let stopped = false
    let reading = false
    /** Something changed during a read, which can have missed it. */
    let again = false
    const read = async (): Promise<void> => {
      if (reading) {
        again = true
        return
      }
      reading = true
      do {
        again = false
        try {
          const catalog = await api.chat.catalog(root)
          if (!stopped) {
            // Without the top folder there is no list at all.
            const isRead = !catalog.unreadable?.includes('')
            if (isRead) {
              setListing((before) => listingOf(catalog, before))
            }
            setFailed(!isRead)
          }
        } catch {
          if (!stopped) {
            setFailed(true)
          }
        }
      } while (again && !stopped)
      reading = false
    }
    const update = (): void => void read()
    update()
    const stopChanged = api.project.onChanged(update)
    const stopGraph = api.graph.onUpdated(update)
    window.addEventListener('focus', update)
    return () => {
      stopped = true
      stopChanged()
      stopGraph()
      window.removeEventListener('focus', update)
    }
  }, [api, root, visible])
  return { listing, failed }
}

const MAX_NAMED_FOLDERS = 3

function unreadableText(folders: string[]): string {
  const more = folders.length - MAX_NAMED_FOLDERS
  const names = folders.slice(0, MAX_NAMED_FOLDERS).join(', ')
  return `Could not be read: ${names}${more > 0 ? ` and ${more} more` : ''}`
}

/** Ends the id of the row that reads more of a folder. No path has two slashes in a row. */
const MORE = '//more'

/** The last row of a folder that is not complete. */
function restOf(folder: string, page: FolderPage | undefined): TreeNode[] {
  const isRead = page !== undefined && !page.unread
  // The list already has the start of the top folder.
  if (isRead ? page.more : folder === '') {
    return [{ id: `${folder}${MORE}`, label: 'Show more files' }]
  }
  return isRead ? [] : [{ id: `${folder}//reading`, label: 'Reading the files', disabled: true }]
}

function treeNodes(
  nodes: FileNode[],
  open: ReadonlySet<string>,
  rest: (folder: string) => TreeNode[]
): TreeNode[] {
  return nodes.map(({ id, path, name, children, change, shared, hasChanges }) => ({
    id,
    label: name,
    children: children && [...treeNodes(children, open, rest), ...rest(path)],
    changed: hasChanges,
    // The name of the run has its own line, because it leaves no room for the name of the file.
    className: shared ? 'files-panel__shared' : undefined,
    meta: change ? (
      `${shared ? `${runName(change.runId)} ` : ''}${changeText(change)}`
    ) : hasChanges && !open.has(path) ? (
      <>
        <span className="files-panel__dot" />
        <span className="ui-visually-hidden">has changes</span>
      </>
    ) : undefined
  }))
}

type Preview = { path: string; bases: string[]; note?: string }

/** Only the version that the row stands for, because another one would look the same. */
function previewOf({ path, change }: FileNode, root: string): Preview {
  if (!change) {
    return { path, bases: [root] }
  }
  const run = runName(change.runId)
  return change.deleted
    ? { path, bases: [root], note: `${run} deleted this file. This is the version in the project.` }
    : { path, bases: [change.cwd], note: `The version of ${run}.` }
}

/** The project tree. It belongs to one project, so a window that opens another one needs a new panel. */
export function FilesPanel({
  api,
  root,
  changes,
  visible
}: {
  api: FilesPanelApi | undefined
  root: string
  /** The files with a change to review, by path. */
  changes: FileChanges
  /** A list that nobody sees is not read. */
  visible: boolean
}): ReactElement {
  const { listing, failed } = useProjectFiles(api, root, visible)
  /** The folders that are too deep or too large for the list are read when they are opened. */
  const [pages, setPages] = useState<ReadonlyMap<string, FolderPage>>(new Map())
  const [limits, setLimits] = useState<ReadonlyMap<string, number>>(new Map())
  const incomplete = useMemo(() => incompleteFolders(listing), [listing])
  const files = useMemo(() => listing && filesWithPages(listing.files, pages, incomplete), [incomplete, listing, pages])
  /** The folders that the user opened or closed. The others follow the default, also when a change arrives. */
  const [chosen, setChosen] = useState<Record<string, boolean>>({})
  const [preview, setPreview] = useState<Preview | null>(null)
  const nodes = useMemo(() => fileTree(files ?? [], changes), [changes, files])
  const open = useMemo(() => {
    const paths = new Set(openByDefault(nodes, incomplete))
    for (const [path, isOpen] of Object.entries(chosen)) {
      if (isOpen) {
        paths.add(path)
      } else {
        paths.delete(path)
      }
    }
    return paths
  }, [chosen, incomplete, nodes])
  const wanted = useMemo(() => pagesToRead(nodes, open, incomplete, limits), [incomplete, limits, nodes, open])
  useChangedFolderPages(nodes, incomplete, setPages)
  useFolderPages(visible ? api : undefined, root, listing, JSON.stringify(wanted), setPages)
  const shown = useMemo(() => {
    const rest = (folder: string): TreeNode[] => (incomplete(folder) ? restOf(folder, pages.get(folder)) : [])
    return [...treeNodes(nodes, open, rest), ...rest('')]
  }, [incomplete, nodes, open, pages])
  const expanded = useMemo(() => [...open], [open])
  const name = folderName(root)
  const unreadable = [
    ...(listing?.unreadable ?? []),
    ...wanted.flatMap(([folder]) => (pages.get(folder)?.failed ? [folder || name] : []))
  ]

  return (
    <div className="files-panel">
      <p className="files-panel__project" title={root}>
        {name}
      </p>
      {failed ? (
        <p className="sidebar__empty" role="alert">
          The files of the project could not be read.
        </p>
      ) : null}
      {unreadable.length > 0 ? <p className="sidebar__empty">{unreadableText(unreadable)}</p> : null}
      {files === null && !failed ? <p className="sidebar__empty">Reading the files</p> : null}
      {files?.length === 0 && nodes.length === 0 ? <p className="sidebar__empty">The project has no files.</p> : null}
      {nodes.length > 0 ? (
        <Tree
          label={`Files of ${name}`}
          nodes={shown}
          expandedIds={expanded}
          onExpandedChange={(next) => {
            const now = new Set(next)
            const toggled = [...now].filter((path) => !open.has(path)).concat(expanded.filter((path) => !now.has(path)))
            setChosen((current) => ({
              ...current,
              ...Object.fromEntries(toggled.map((path) => [path, now.has(path)]))
            }))
          }}
          onActivate={(id) => {
            if (id.endsWith(MORE)) {
              const folder = id.slice(0, -MORE.length)
              setLimits((now) => new Map(now).set(folder, (now.get(folder) ?? MAX_CATALOG_FILES) + MAX_CATALOG_FILES))
              return
            }
            const file = fileWithId(nodes, id)
            if (file) {
              setPreview(previewOf(file, root))
            }
          }}
        />
      ) : null}
      <FilePreviewDialog
        files={api?.files}
        path={preview?.path ?? null}
        bases={preview?.bases ?? []}
        note={preview?.note}
        onClose={() => setPreview(null)}
      />
    </div>
  )
}
