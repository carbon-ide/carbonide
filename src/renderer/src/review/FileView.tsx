import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { ReviewComment } from '../../../shared/threads'
import type { WorkspaceApi } from '../../../shared/workspace'
import { Button } from '../ui'
import { CommentForm } from './CommentForm'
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
  const lines = useMemo(() => text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n'), [text])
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

/** One file, to read and to comment on. */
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
  onComment: (comment: ReviewComment) => void
}): ReactElement {
  const [source, setSource] = useState(line !== null)
  const [commenting, setCommenting] = useState(false)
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
        {file ? (
          <Button size="small" kind="ghost" onClick={() => setCommenting(true)}>
            Comment on file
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
