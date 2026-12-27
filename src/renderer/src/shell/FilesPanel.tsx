import { useEffect, useMemo, useState, type ReactElement } from 'react'
import type { CarbonideApi } from '../../../shared/ipc'
import { FilePreviewDialog } from '../FilePreview'
import { Tree, type TreeNode } from '../ui'
import { changeText, fileTree, folderName, openByDefault, type ChangedFile, type FileNode } from './fileTree'

type FilesPanelApi = Pick<CarbonideApi, 'chat' | 'files' | 'project' | 'graph'>

/**
 * The files of the project, read again when something in it changes. Null until they are read. After a failed read the
 * earlier list stays.
 */
function useProjectFiles(
  api: FilesPanelApi | undefined,
  root: string,
  visible: boolean
): { files: string[] | null; failed: boolean } {
  const [files, setFiles] = useState<string[] | null>(null)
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
            setFiles(catalog.files)
            setFailed(false)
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
  return { files, failed }
}

function treeNodes(nodes: FileNode[], open: ReadonlySet<string>): TreeNode[] {
  return nodes.map(({ path, name, children, change, hasChanges }) => ({
    id: path,
    label: name,
    children: children && treeNodes(children, open),
    changed: hasChanges,
    meta: change ? (
      changeText(change)
    ) : hasChanges && !open.has(path) ? (
      <>
        <span className="files-panel__dot" />
        <span className="ui-visually-hidden">has changes</span>
      </>
    ) : undefined
  }))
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
  changes: Map<string, ChangedFile>
  /** A list that nobody sees is not read. */
  visible: boolean
}): ReactElement {
  const { files, failed } = useProjectFiles(api, root, visible)
  /** The folders that the user opened or closed. The others follow the default, also when a change arrives. */
  const [chosen, setChosen] = useState<Record<string, boolean>>({})
  const [preview, setPreview] = useState<{ path: string; bases: string[] } | null>(null)
  const nodes = useMemo(() => fileTree(files ?? [], changes), [changes, files])
  const open = useMemo(() => {
    const paths = new Set(openByDefault(nodes))
    for (const [path, isOpen] of Object.entries(chosen)) {
      if (isOpen) {
        paths.add(path)
      } else {
        paths.delete(path)
      }
    }
    return paths
  }, [chosen, nodes])
  const shown = useMemo(() => treeNodes(nodes, open), [nodes, open])
  const expanded = useMemo(() => [...open], [open])
  const name = folderName(root)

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
          onActivate={(path) => {
            const change = changes.get(path)
            // The version of the agent comes first, as for a file that the chat names. A deleted file has none.
            setPreview({ path, bases: change && !change.deleted ? [change.cwd, root] : [root] })
          }}
        />
      ) : null}
      <FilePreviewDialog
        files={api?.files}
        path={preview?.path ?? null}
        bases={preview?.bases ?? []}
        onClose={() => setPreview(null)}
      />
    </div>
  )
}
