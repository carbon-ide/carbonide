import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { ReviewComment } from '../../../shared/threads'
import type { WorkspaceApi } from '../../../shared/workspace'
import { Button } from '../ui'
import { CommentForm } from './CommentForm'
import { preview } from './previews'
import { useLoaded } from './useLoaded'

/** How many lines are drawn at first, and how many each button adds. A file can have a million short lines. */
const MAX_LINES = 2000

/** The lines to draw first: the start of the file, or the lines around the wanted one. */
function windowAround(wanted: number | null, count: number): { from: number; to: number } {
  const from = Math.max(0, Math.min((wanted ?? 0) - MAX_LINES / 2, count - MAX_LINES))
  return { from, to: from + MAX_LINES }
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
  onComment: ((comment: ReviewComment) => void) | undefined
}): ReactElement {
  const lines = useMemo(() => text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n'), [text])
  const [range, setRange] = useState(() => windowAround(wanted, lines.length))
  /** The comment that the user is writing, with the line as it was when they chose it. */
  const [commenting, setCommenting] = useState<{
    number: number
    code: string
    text: string
    focus: { current: boolean }
  } | null>(null)
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    body.current?.querySelector('.is-current')?.scrollIntoView?.({ block: 'center' })
  }, [wanted])
  // The agent can make the file shorter, and then the range can start after its end.
  const from = Math.min(range.from, windowAround(lines.length, lines.length).from)
  const shown = lines.slice(from, range.to)
  const after = lines.length - from - shown.length
  // The agent can change or move the line while the user writes. The comment is still about the line that they chose.
  const isUnderLine = commenting !== null && shown[commenting.number - 1 - from] === commenting.code
  const form =
    onComment && commenting ? (
      <CommentForm
        place={`line ${commenting.number} of ${path}`}
        code={isUnderLine ? undefined : commenting.code}
        text={commenting.text}
        focus={commenting.focus}
        onText={(next) => setCommenting({ ...commenting, text: next })}
        onAdd={(added) => onComment({ path, line: commenting.number, side: 'new', code: commenting.code, text: added })}
        onClose={() => setCommenting(null)}
      />
    ) : null
  return (
    <div className="diff__body" ref={body}>
      {isUnderLine ? null : form}
      {from > 0 ? (
        <Button size="small" kind="secondary" onClick={() => setRange({ ...range, from: Math.max(0, from - MAX_LINES) })}>
          {`Show ${Math.min(from, MAX_LINES)} earlier lines`}
        </Button>
      ) : null}
      {shown.map((code, index) => {
        const number = from + index + 1
        return (
          <div key={number}>
            <div className={number === wanted ? 'diff__cell is-current' : 'diff__cell'}>
              {onComment ? (
                <button
                  type="button"
                  className="diff__number"
                  aria-label={`Comment on line ${number} of ${path}`}
                  onClick={() => {
                    if (!isUnderLine || commenting?.number !== number) {
                      setCommenting({ number, code, text: '', focus: { current: true } })
                    }
                  }}
                >
                  {number}
                </button>
              ) : (
                <span className="diff__number">{number}</span>
              )}
              <code className="diff__text">{code}</code>
            </div>
            {isUnderLine && commenting?.number === number ? form : null}
          </div>
        )
      })}
      {after > 0 ? (
        <Button size="small" kind="secondary" onClick={() => setRange({ ...range, to: range.to + MAX_LINES })}>
          {`Show ${Math.min(after, MAX_LINES)} more lines`}
        </Button>
      ) : null}
    </div>
  )
}

/** One file, to read and, with `onComment`, to comment on. */
export function FileView({
  workspace,
  runId,
  path,
  line,
  version,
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
  /** The same file has another, shorter path. */
  onRename: (path: string) => void
  onComment: ((comment: ReviewComment) => void) | undefined
}): ReactElement {
  const [source, setSource] = useState(line !== null)
  /** The comment on the whole file that the user is writing. */
  const [commenting, setCommenting] = useState<{ text: string; focus: { current: boolean } } | null>(null)
  const { value: result } = useLoaded(() => workspace.read({ runId, path }), JSON.stringify([runId, path]), version)
  const file = result?.ok ? result.file : null

  useEffect(() => {
    if (file && file.path !== path) {
      onRename(file.path)
    }
  }, [file, onRename, path])

  const shown = useMemo(() => (file ? preview(file) : null), [file])
  const hasSource = file?.text !== undefined

  return (
    <div className="review__view">
      <div className="review__tools">
        <strong className="review__path" title={path}>
          {path}
        </strong>
        {shown && hasSource ? (
          <Button size="small" kind="ghost" onClick={() => setSource(!source)}>
            {source ? 'Show preview' : 'Show source'}
          </Button>
        ) : null}
        {file && onComment ? (
          <Button size="small" kind="ghost" onClick={() => setCommenting(commenting ?? { text: '', focus: { current: true } })}>
            Comment on file
          </Button>
        ) : null}
      </div>
      {onComment && commenting !== null ? (
        <CommentForm
          place={path}
          text={commenting.text}
          focus={commenting.focus}
          onText={(text) => setCommenting({ ...commenting, text })}
          onAdd={(text) => onComment({ path, line: null, side: 'new', code: '', text })}
          onClose={() => setCommenting(null)}
        />
      ) : null}
      {file?.note ? <p className="chat-rail__weak">{file.note}</p> : null}
      {!result ? <p className="chat-rail__weak">Loading the file.</p> : null}
      {result?.ok === false ? (
        <p className="chat-rail__item chat-rail__item--error" role="alert">
          {result.error}
        </p>
      ) : null}
      {shown && !(source && hasSource) ? (
        shown
      ) : file?.text !== undefined ? (
        <Source path={path} text={file.text} line={line} onComment={onComment} />
      ) : null}
    </div>
  )
}
