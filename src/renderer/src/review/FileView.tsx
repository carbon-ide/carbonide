import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { ReviewComment } from '../../../shared/threads'
import type { EditConflict, WorkspaceApi } from '../../../shared/workspace'
import { Button } from '../ui'
import { CommentForm } from './CommentForm'
import { ConflictPanel, PendingNote } from './ConflictPanel'
import { isDraftChanged, sendChoice, useFileDrafts, type FileDraft, type FileDrafts } from './drafts'
import { fromEditor, hasCrlf, toEditor } from './lineEnds'
import { preview } from './previews'
import { useLoaded } from './useLoaded'

const MAX_LINES = 2000

function Source({
  path,
  text,
  line: wanted,
  onComment
}: {
  path: string
  text: string
  /** The line to show first. */
  line: number | null
  onComment: (comment: ReviewComment) => void
}): ReactElement {
  const lines = useMemo(() => toEditor(text).replace(/\n$/, '').split('\n'), [text])
  const [full, setFull] = useState(wanted !== null && wanted > MAX_LINES)
  const [commenting, setCommenting] = useState<number | null>(null)
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    body.current?.querySelector('.is-current')?.scrollIntoView?.({ block: 'center' })
  }, [wanted])
  const shown = full ? lines : lines.slice(0, MAX_LINES)
  return (
    <div className="diff__body" ref={body}>
      {shown.map((code, index) => {
        const number = index + 1
        return (
          <div key={number}>
            <div className={number === wanted ? 'diff__cell is-current' : 'diff__cell'}>
              <button
                type="button"
                className="diff__number"
                aria-label={`Comment on line ${number} of ${path}`}
                onClick={() => setCommenting(number)}
              >
                {number}
              </button>
              <code className="diff__text">{code}</code>
            </div>
            {commenting === number ? (
              <CommentForm
                place={`line ${number} of ${path}`}
                onAdd={(comment) => onComment({ path, line: number, side: 'new', code, text: comment })}
                onClose={() => setCommenting(null)}
              />
            ) : null}
          </div>
        )
      })}
      {shown.length < lines.length ? (
        <Button size="small" kind="secondary" onClick={() => setFull(true)}>
          {`Show ${lines.length - shown.length} more lines`}
        </Button>
      ) : null}
    </div>
  )
}

/** One file, to read, to comment on, and to correct when it belongs to the run. */
export function FileView({
  workspace,
  runId,
  path,
  line,
  version,
  drafts,
  locked,
  onRename,
  onComment
}: {
  workspace: WorkspaceApi
  /** Null reads the open project. */
  runId: string | null
  path: string
  line: number | null
  /** Changes when the file can have changed. */
  version: unknown
  /** Keeps the texts that are not saved while another file or thread is open. */
  drafts: FileDrafts
  /** The run is being accepted, so a text that is typed now could not be saved any more. */
  locked: boolean
  /** The same file has another, shorter path. */
  onRename: (path: string) => void
  onComment: (comment: ReviewComment) => void
}): ReactElement {
  /** An earlier view of this file can also have sent the request. */
  const { draft, isPending, error } = useFileDrafts(drafts, (all) => all.entry(runId, path))
  const readOnly = isPending || locked
  const [source, setSource] = useState(line !== null)
  const [commenting, setCommenting] = useState(false)
  const { value: result } = useLoaded(() => workspace.read({ runId, path }), JSON.stringify([runId, path]), version)
  const file = result?.ok ? result.file : null
  const isMissing = result?.ok === false && result.missing === true

  const changeDraft = (next: FileDraft | null): void => {
    if (next) {
      drafts.set(runId, path, next)
    } else {
      drafts.drop(runId, [path])
    }
  }

  useEffect(() => {
    if (file && file.path !== path) {
      onRename(file.path)
    }
  }, [file, onRename, path])

  const current = file?.text === undefined ? null : toEditor(file.text)
  const isChanged = draft !== null && isDraftChanged(draft)
  // Also without a text, because the agent can write content that is not text.
  const isStale = draft !== null && file !== null && file.hash !== draft.base
  /**
   * Nothing of the user would be lost, so the new text can take the place of the old one. Not while the user merges,
   * because the panel would close as soon as both texts are equal for a moment.
   */
  const canFollow = isStale && (!isChanged || (current === draft.text && !draft.isMerge))
  // Before the browser paints, so the old editor is never on screen together with the new file.
  useLayoutEffect(() => {
    // Not during a request, because the draft must still be the same when that fails.
    if (canFollow && file && !isPending) {
      // The new content can be one that is only to be read, for example with mixed line ends, or not text at all.
      changeDraft(
        file.editable && file.text !== undefined && current !== null
          ? { text: current, before: current, base: file.hash, crlf: hasCrlf(file.text) }
          : null
      )
    }
  })

  const conflict: EditConflict | null =
    draft && isChanged && (isMissing || (isStale && !canFollow))
      ? { path, mine: fromEditor(draft.text, draft.crlf), agent: file?.text ?? null, hash: file?.hash ?? null }
      : null

  const save = (): void => {
    const base = draft?.base ?? null
    if (draft && base !== null && runId !== null && isChanged && !readOnly) {
      const text = fromEditor(draft.text, draft.crlf)
      void drafts.send(runId, path, true, () => workspace.save({ runId, path, text, base }))
    }
  }

  const shown = useMemo(() => (file ? preview(file) : null), [file])
  const hasSource = current !== null

  return (
    <div className="review__view">
      <div className="review__tools">
        <strong className="review__path" title={path}>
          {path}
        </strong>
        {shown && hasSource && !draft ? (
          <Button size="small" kind="ghost" onClick={() => setSource(!source)}>
            {source ? 'Show preview' : 'Show source'}
          </Button>
        ) : null}
        {file ? (
          <Button size="small" kind="ghost" onClick={() => setCommenting(true)}>
            Comment on file
          </Button>
        ) : null}
        {draft ? (
          <>
            <Button
              size="small"
              disabled={readOnly || !isChanged || draft.base === null || conflict !== null}
              onClick={save}
            >
              Save
            </Button>
            <Button size="small" kind="secondary" disabled={isPending} onClick={() => changeDraft(null)}>
              {isChanged ? 'Discard my edits' : 'Stop editing'}
            </Button>
          </>
        ) : file?.editable && file.text !== undefined && current !== null ? (
          <Button
            size="small"
            kind="secondary"
            disabled={readOnly}
            onClick={() =>
              changeDraft({ text: current, before: current, base: file.hash, crlf: hasCrlf(file.text ?? '') })
            }
          >
            Edit
          </Button>
        ) : null}
      </div>
      {commenting ? (
        <CommentForm
          place={path}
          onAdd={(text) => onComment({ path, line: null, side: 'new', code: '', text })}
          onClose={() => setCommenting(false)}
        />
      ) : null}
      {error && !conflict ? (
        <p className="chat-rail__item chat-rail__item--error" role="alert">
          {error}
        </p>
      ) : null}
      {isPending && !conflict ? <PendingNote /> : null}
      {file?.note ? <p className="chat-rail__weak">{file.note}</p> : null}
      {!result ? <p className="chat-rail__weak">Loading the file.</p> : null}
      {result?.ok === false && !conflict ? (
        <p className="chat-rail__item chat-rail__item--error" role="alert">
          {result.error}
        </p>
      ) : null}
      {draft && conflict && runId !== null ? (
        <ConflictPanel
          conflict={conflict}
          isPending={isPending}
          error={error}
          locked={locked}
          onChange={(text) => changeDraft({ ...draft, text, isMerge: true })}
          onKeep={(keep) => sendChoice({ drafts, workspace, runId }, conflict, keep, true)}
        />
      ) : draft ? (
        <textarea
          className="review__input review__input--code review__editor"
          aria-label={`Text of ${path}`}
          spellCheck={false}
          readOnly={readOnly}
          value={draft.text}
          onChange={(event) => changeDraft({ ...draft, text: event.target.value })}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
              event.preventDefault()
              save()
            }
          }}
        />
      ) : shown && !(source && hasSource) ? (
        shown
      ) : file?.text !== undefined ? (
        <Source path={path} text={file.text} line={line} onComment={onComment} />
      ) : null}
    </div>
  )
}
