import { useCallback, useMemo, useState, type ReactElement } from 'react'
import type { DiffViewPreferences } from '../../../shared/ipc'
import type { ReviewComment } from '../../../shared/threads'
import type { EditConflict, WorkspaceApi } from '../../../shared/workspace'
import { Button, IconButton, SearchField, Tabs } from '../ui'
import { XCircleIcon } from '../ui/icons/Icon'
import { ChangesView, type ReviewTurn } from './ChangesView'
import { ConflictPanel } from './ConflictPanel'
import { isDraftChanged, sendChoice, useFileDrafts, type FileDrafts } from './drafts'
import type { FilePlace } from './fileLinks'
import { FileView } from './FileView'
import { fromEditor, hasCrlf, toEditor } from './lineEnds'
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
    </div>
  )
}

/** An edit that the user saved during a turn, and that the agent wrote over. */
function LostEdit({
  workspace,
  runId,
  conflict,
  drafts,
  locked
}: {
  workspace: WorkspaceApi
  runId: string
  conflict: EditConflict
  drafts: FileDrafts
  locked: boolean
}): ReactElement {
  const { path } = conflict
  const { draft, isPending, error } = useFileDrafts(drafts, (all) => all.entry(runId, path))
  const before = toEditor(conflict.mine)
  /** The draft goes on from the lost text, so it is the text of the user here too. */
  const own = draft?.before === before ? draft : null
  /** Another text in the editor would be lost if this panel wrote to the draft. */
  const hasOther = draft !== null && !own && isDraftChanged(draft)
  const shown = own ? { ...conflict, mine: fromEditor(own.text, own.crlf) } : conflict
  return (
    <ConflictPanel
      conflict={shown}
      isPending={isPending}
      error={error}
      locked={locked}
      onChange={
        hasOther
          ? undefined
          : (text) =>
              drafts.set(runId, path, {
                ...(own ?? { before, base: null, crlf: hasCrlf(conflict.mine) }),
                text,
                isMerge: true
              })
      }
      // Any other text in the editor stays, and the user is asked about it on its own.
      onKeep={(keep) => sendChoice({ drafts, workspace, runId }, shown, keep, own !== null)}
    />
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
  drafts,
  locked,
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
  drafts: FileDrafts
  /** Nothing can be edited, because the run is being accepted. */
  locked: boolean
  onViewChange: (change: Partial<DiffViewPreferences>) => void
  onComment: (comment: ReviewComment) => void
  onClose: () => void
}): ReactElement {
  const [tab, setTab] = useState(target.file || runId === null ? 'files' : 'changes')
  const [file, setFile] = useState<FilePlace | null>(target.file ?? null)
  /** Also counts what the user saved, here or in an earlier pane. */
  const saved = useFileDrafts(drafts, (all) => all.version())
  const seen = useMemo(() => ({ version, saved }), [version, saved])
  const onRename = useCallback((path: string) => setFile((current) => current && { ...current, path }), [])
  const { value: lost } = useLoaded(
    () => (runId === null ? Promise.resolve(null) : workspace.conflicts({ runId })),
    String(runId),
    seen
  )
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
        {lost?.ok && runId !== null
          ? lost.conflicts.map((conflict) => (
              <LostEdit
                // Without the hash, so the text area keeps the focus when the agent changes the file again.
                key={JSON.stringify([runId, conflict.path])}
                workspace={workspace}
                runId={runId}
                conflict={conflict}
                drafts={drafts}
                locked={locked}
              />
            ))
          : null}
        {/* It stays, so the choices and an unfinished comment are there after a look at a file. */}
        {runId === null ? null : (
          <div hidden={tab !== 'changes'}>
            <ChangesView
              key={runId}
              workspace={workspace}
              runId={runId}
              turns={turns}
              startAt={target.checkpointId ?? null}
              version={seen}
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
              version={seen}
              drafts={drafts}
              locked={locked}
              onRename={onRename}
              onComment={onComment}
            />
          </>
        ) : (
          <FilePicker workspace={workspace} runId={runId} version={seen} onOpen={openFile} />
        )}
      </div>
    </section>
  )
}
