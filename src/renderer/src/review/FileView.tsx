import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { ReviewComment } from '../../../shared/threads'
import type { EditConflict, WorkspaceApi } from '../../../shared/workspace'
import { Button } from '../ui'
import { CommentForm } from './CommentForm'
import { ConflictPanel } from './ConflictPanel'
import { fromEditor, hasCrlf, toEditor } from './lineEnds'
import { preview } from './previews'
import { useLoaded } from './useLoaded'

const MAX_LINES = 2000

/** A text that the user did not save yet. */
export type FileDraft = {
  text: string
  /** The text that the user started from. */
  before: string
  /** The hash of that text. */
  base: string
  /** The hash that a save of the user replaced. The view can still have the file from before that save. */
  replaced?: string
  crlf: boolean
}

function draftKey(runId: string | null, path: string): string {
  return JSON.stringify([runId, path])
}

/** The files of a run whose text in the editor is not saved yet. */
export function unsavedFiles(drafts: Map<string, FileDraft>, runId: string): string[] {
  return [...drafts].flatMap(([key, { text, before }]) => {
    const [draftRun, path] = JSON.parse(key) as [string | null, string]
    return draftRun === runId && text !== before ? [path] : []
  })
}

/** A copy of the drafts without those of some files of a run. */
export function withoutDrafts(drafts: Map<string, FileDraft>, runId: string, paths: string[]): Map<string, FileDraft> {
  const dropped = new Set(paths.map((path) => draftKey(runId, path)))
  return new Map([...drafts].filter(([key]) => !dropped.has(key)))
}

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
  onSaved,
  onComment
}: {
  workspace: WorkspaceApi
  /** Null reads the open project. */
  runId: string | null
  path: string
  line: number | null
  /** Changes when the file can have changed. */
  version: unknown
  /** Keeps the texts that are not saved while another file or thread is open. A new map resets the open editor. */
  drafts: Map<string, FileDraft>
  /** The run is being accepted, so a text that is typed now could not be saved any more. */
  locked: boolean
  /** The same file has another, shorter path. */
  onRename: (path: string) => void
  onSaved: () => void
  onComment: (comment: ReviewComment) => void
}): ReactElement {
  const key = draftKey(runId, path)
  // Always the one in the map, because a save that an earlier view of this file sent can change it.
  const draft = drafts.get(key) ?? null
  const [, redraw] = useState({})
  const [source, setSource] = useState(line !== null)
  const [commenting, setCommenting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { value: result, reload } = useLoaded(() => workspace.read({ runId, path }), key, version)
  const file = result?.ok ? result.file : null
  const isMissing = result?.ok === false && result.missing === true

  const changeDraft = (next: FileDraft | null): void => {
    if (next) {
      drafts.set(key, next)
    } else {
      drafts.delete(key)
    }
    redraw({})
  }

  useEffect(() => {
    if (file && file.path !== path) {
      onRename(file.path)
    }
  }, [file, onRename, path])

  const current = file?.text === undefined ? null : toEditor(file.text)
  const isChanged = draft !== null && draft.text !== draft.before
  // Also without a text, because the agent can write content that is not text.
  const isStale = draft !== null && file !== null && file.hash !== draft.base && file.hash !== draft.replaced
  /** Nothing of the user would be lost, so the new text can take the place of the old one. */
  const canFollow = isStale && (!isChanged || current === draft.text)
  // Before the browser paints, so the old editor is never on screen together with the new file.
  useLayoutEffect(() => {
    if (canFollow && file) {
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

  /**
   * Runs one change. A file that changed in the meantime is read again, which then shows both texts. `text` is the one
   * that was sent, as the editor has it, and `replaced` is the hash of the file that it replaces.
   */
  const change = (
    work: Promise<{ ok: true; hash?: string } | { ok: false; error?: string }>,
    text: string,
    replaced: string | undefined
  ): void => {
    const sent = draft
    setBusy(true)
    setError(null)
    work
      .then(
        (done) => {
          if (done.ok) {
            // The file can have been closed and opened again, and the user can have typed more there since then.
            const latest = drafts.get(key)
            // A later text started from the one that is saved now, also when it is the original text again. But the choice
            // between two texts can send another text than the draft. The old base then stays, so the user is asked again.
            // The draft from then is the text before, so that going back to the original text also counts as an edit.
            const later =
              latest && sent && done.hash !== undefined && latest.base === sent.base
                ? text === sent.text
                  ? { ...latest, before: text, base: done.hash, replaced }
                  : { ...latest, before: sent.text }
                : latest
            changeDraft(!later || latest === sent || later.text === later.before ? null : later)
            onSaved()
          } else if (done.error) {
            setError(done.error)
          } else {
            // The agent changed the file, and that can also be back to the text from before an earlier save.
            const latest = drafts.get(key)
            if (latest?.replaced !== undefined) {
              changeDraft({ ...latest, replaced: undefined })
            }
          }
        },
        () => setError('The host did not answer.')
      )
      .finally(() => {
        setBusy(false)
        reload()
      })
  }
  const save = (): void => {
    if (draft && runId !== null && isChanged && !busy && !locked) {
      const text = fromEditor(draft.text, draft.crlf)
      change(workspace.save({ runId, path, text, base: draft.base }), draft.text, draft.base)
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
            <Button size="small" disabled={busy || locked || !isChanged || conflict !== null} onClick={save}>
              Save
            </Button>
            <Button size="small" kind="secondary" disabled={busy} onClick={() => changeDraft(null)}>
              {isChanged ? 'Discard my edits' : 'Stop editing'}
            </Button>
          </>
        ) : file?.editable && file.text !== undefined && current !== null ? (
          <Button
            size="small"
            kind="secondary"
            disabled={locked}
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
      {error ? (
        <p className="chat-rail__item chat-rail__item--error" role="alert">
          {error}
        </p>
      ) : null}
      {file?.note ? <p className="chat-rail__weak">{file.note}</p> : null}
      {!result ? <p className="chat-rail__weak">Loading the file.</p> : null}
      {result?.ok === false && !conflict ? (
        <p className="chat-rail__item chat-rail__item--error" role="alert">
          {result.error}
        </p>
      ) : null}
      {conflict && runId !== null ? (
        <ConflictPanel
          conflict={conflict}
          busy={busy || locked}
          onKeep={(keep, text) =>
            change(
              workspace.resolve({ runId, path, keep, text, hash: conflict.hash }),
              toEditor(text),
              conflict.hash ?? undefined
            )
          }
        />
      ) : draft ? (
        <textarea
          className="review__input review__input--code review__editor"
          aria-label={`Text of ${path}`}
          spellCheck={false}
          readOnly={busy || locked}
          value={draft.text}
          onChange={(event) => changeDraft({ ...(drafts.get(key) ?? draft), text: event.target.value })}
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
