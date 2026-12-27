import { useCallback, useState, type ReactElement } from 'react'
import type { DiffViewPreferences } from '../../../shared/ipc'
import type { ReviewComment } from '../../../shared/threads'
import type { WorkspaceApi } from '../../../shared/workspace'
import { Button, IconButton, SearchField, Tabs } from '../ui'
import { XCircleIcon } from '../ui/icons/Icon'
import { ChangesView, type ReviewTurn } from './ChangesView'
import type { FilePlace } from './fileLinks'
import { FileView } from './FileView'
import { useLoaded } from './useLoaded'

const MAX_LISTED = 200

/** What to show. Without a file, the changes of a turn, or of the last one. */
export type ReviewTarget = { runId?: string; checkpointId?: string; file?: FilePlace }

function FilePicker({
  workspace,
  runId,
  version,
  onOpen
}: {
  workspace: WorkspaceApi
  runId: string | null
  version: unknown
  onOpen: (path: string) => void
}): ReactElement {
  const [query, setQuery] = useState('')
  const { value: result } = useLoaded(() => workspace.files({ runId }), String(runId), version)
  const wanted = query.trim().toLowerCase()
  const found = result?.ok ? result.paths.filter((path) => path.toLowerCase().includes(wanted)) : []
  return (
    <div className="review__view">
      <SearchField
        label="Find a file"
        placeholder="Find a file"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && found[0]) {
            onOpen(found[0])
          }
        }}
      />
      {result?.ok === false ? <p className="chat-rail__item chat-rail__item--error">{result.error}</p> : null}
      {result?.ok && found.length === 0 ? <p className="chat-rail__weak">No files.</p> : null}
      <ul className="review__files" aria-label="Files">
        {found.slice(0, MAX_LISTED).map((path) => (
          <li key={path}>
            <button type="button" onClick={() => onOpen(path)}>
              {path}
            </button>
          </li>
        ))}
      </ul>
      {found.length > MAX_LISTED ? (
        <p className="chat-rail__weak">{`${found.length - MAX_LISTED} more files. Type a part of the name.`}</p>
      ) : null}
      {result?.ok && result.cut ? (
        <p className="chat-rail__weak">
          {`This folder has too many files, so only ${result.paths.length} of them can be found here.`}
        </p>
      ) : null}
    </div>
  )
}

/** The changes and the files of a run, next to its thread. */
export function ReviewPane({
  workspace,
  runId,
  target,
  turns,
  version,
  view,
  onViewChange,
  onComment,
  onClose
}: {
  workspace: WorkspaceApi
  /** Null without a run. The files of the open project can then be read. */
  runId: string | null
  /** Where the pane starts. */
  target: ReviewTarget
  turns: ReviewTurn[]
  /** Changes when the files can have changed. */
  version: unknown
  view: DiffViewPreferences
  onViewChange: (change: Partial<DiffViewPreferences>) => void
  /** Missing when the agent of the thread does not work in the folder of the run. */
  onComment: ((comment: ReviewComment) => void) | undefined
  onClose: () => void
}): ReactElement {
  const [tab, setTab] = useState(target.file || runId === null ? 'files' : 'changes')
  const [file, setFile] = useState<FilePlace | null>(target.file ?? null)
  const onRename = useCallback((path: string) => setFile((current) => current && { ...current, path }), [])
  const openFile = (path: string, line: number | null = null): void => {
    setFile({ path, line })
    setTab('files')
  }

  return (
    <section className="chat-pane chat-pane--review" aria-label="Changes and files">
      <div className="chat-pane__top">
        <Tabs
          label="Changes and files"
          value={tab}
          onValueChange={setTab}
          items={[
            { id: 'changes', label: 'Changes', disabled: runId === null },
            { id: 'files', label: 'Files' }
          ]}
        />
        <IconButton label="Close changes and files" onClick={onClose}>
          <XCircleIcon size={16} />
        </IconButton>
      </div>
      <div className="review__body">
        {/* It stays, so the choices and an unfinished comment are there after a look at a file. */}
        {runId === null ? null : (
          <div hidden={tab !== 'changes'}>
            <ChangesView
              key={runId}
              workspace={workspace}
              runId={runId}
              turns={turns}
              startAt={target.checkpointId ?? null}
              version={version}
              view={view}
              onViewChange={onViewChange}
              onOpenFile={openFile}
              onComment={onComment}
            />
          </div>
        )}
        {tab !== 'files' ? null : file ? (
          <>
            <Button size="small" kind="ghost" onClick={() => setFile(null)}>
              All files
            </Button>
            <FileView
              key={JSON.stringify([runId, file])}
              workspace={workspace}
              runId={runId}
              path={file.path}
              line={file.line}
              version={version}
              onRename={onRename}
              onComment={onComment}
            />
          </>
        ) : (
          <FilePicker workspace={workspace} runId={runId} version={version} onOpen={openFile} />
        )}
      </div>
    </section>
  )
}
