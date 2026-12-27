import { useCallback, useMemo, useRef, useState, type ReactElement } from 'react'
import type { DiffViewPreferences } from '../../../shared/ipc'
import type { ReviewComment } from '../../../shared/threads'
import type { EditConflict, WorkspaceApi } from '../../../shared/workspace'
import { Button, IconButton, SearchField, Tabs } from '../ui'
import { XCircleIcon } from '../ui/icons/Icon'
import { ChangesView, type ReviewTurn } from './ChangesView'
import { ConflictPanel } from './ConflictPanel'
import { sendChoice, useFileDrafts, type FileDrafts } from './drafts'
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
    </div>
  )
}

/**
 * An edit that the user saved during a turn, and that the agent wrote over. Both texts can only be read, and a text for
 * this file in the editor stays as it is.
 */
function LostEdit({
  workspace,
  runId,
  conflict,
  locked,
  choicesRead,
  onAnswer
}: {
  workspace: WorkspaceApi
  runId: string
  conflict: EditConflict
  locked: boolean
  /** How many choices were answered when the list with this conflict was asked for. */
  choicesRead: number
  /** Reads the files and the list again. Gives the number of this choice. */
  onAnswer: () => number
}): ReactElement {
  const [isSent, setIsSent] = useState(false)
  /** The number of the last choice that worked. An older list still has the conflict that it ended. */
  const [settled, setSettled] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const keep = async (which: 'mine' | 'agent'): Promise<void> => {
    setIsSent(true)
    setError(null)
    const answer = await sendChoice(workspace, runId, conflict, which)
    // Also after a failure, because the agent can have changed the file.
    const choice = onAnswer()
    if (answer.ok) {
      setSettled(choice)
    } else {
      setError(answer.error ?? null)
    }
    setIsSent(false)
  }
  return (
    <ConflictPanel
      conflict={conflict}
      isPending={isSent || choicesRead < settled}
      error={error}
      locked={locked}
      onKeep={(which) => void keep(which)}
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
  /** How many choices about lost edits were answered. The ref has the number before the next render. */
  const [choices, setChoices] = useState(0)
  const lastChoice = useRef(0)
  const onAnswer = (): number => {
    lastChoice.current += 1
    setChoices(lastChoice.current)
    return lastChoice.current
  }
  const seen = useMemo(() => ({ version, saved, choices }), [version, saved, choices])
  const onRename = useCallback((path: string) => setFile((current) => current && { ...current, path }), [])
  const { value: lost } = useLoaded(
    async () => (runId === null ? null : { choices, result: await workspace.conflicts({ runId }) }),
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
        {lost?.result.ok && runId !== null
          ? lost.result.conflicts.map((conflict) => (
              <LostEdit
                // Without the hash, so an error and a choice on its way stay when the agent changes the file again.
                key={JSON.stringify([runId, conflict.path])}
                workspace={workspace}
                runId={runId}
                conflict={conflict}
                locked={locked}
                choicesRead={lost.choices}
                onAnswer={onAnswer}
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
