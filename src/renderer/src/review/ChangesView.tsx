import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { parsePatch, splitRows, type DiffFile, type DiffHunk, type DiffLine, type SplitRow } from '../../../shared/diff'
import type { DiffViewPreferences } from '../../../shared/ipc'
import type { ReviewComment } from '../../../shared/threads'
import type { DiffScope, WorkspaceApi } from '../../../shared/workspace'
import { Button, Checkbox, SearchField, Select } from '../ui'
import { CaretDownIcon, CaretRightIcon } from '../ui/icons/Icon'
import { CommentForm } from './CommentForm'
import { useLoaded } from './useLoaded'

/** A longer file shows the rest only when the user asks, or when the search finds something in it. */
const MAX_ROWS = 1000
/** How many rows all files together draw at first. The files after that start closed, and the user can open each one. */
const MAX_OPEN_ROWS = 5000

type ParsedFile = { file: DiffFile; hunks: DiffHunk[] }

function sameFile(left: DiffFile, right: DiffFile): boolean {
  return (
    left.path === right.path &&
    left.status === right.status &&
    left.added === right.added &&
    left.removed === right.removed &&
    left.patch === right.patch &&
    left.note === right.note
  )
}

/**
 * Decides which of the new files start open: the first ones, for as long as their rows fit into the limit together with
 * the files that are open already. A file keeps its decision, so a refresh does not close it while the user reads it.
 */
function decideOpen(files: ParsedFile[], decided: Map<string, boolean>): void {
  const rowsOf = ({ hunks }: ParsedFile): number =>
    Math.min(MAX_ROWS, hunks.reduce((sum, { lines }) => sum + lines.length + 1, 0))
  let total = files.reduce((sum, item) => sum + (decided.get(item.file.path) ? rowsOf(item) : 0), 0)
  let fits = true
  for (const item of files.filter(({ file }) => !decided.has(file.path))) {
    total += rowsOf(item)
    fits &&= total <= MAX_OPEN_ROWS
    decided.set(item.file.path, fits)
  }
}

/** A message of the thread whose changes can be shown. */
export type ReviewTurn = { checkpointId: string; label: string }

/** A comment that the user is writing. The line is as it was when they chose it, and null is the whole file. */
type Draft = { path: string; line: DiffLine | null; text: string; focus: { current: boolean } }

const SIGNS: Record<DiffLine['kind'], string> = { added: '+', removed: '-', context: ' ' }

function sideOf(line: DiffLine): ReviewComment['side'] {
  return line.kind === 'removed' ? 'old' : 'new'
}

function numberOf(line: DiffLine): number | null {
  return line.kind === 'removed' ? line.old : line.new
}

/** After a refresh, the same line is another object, and another line can have its number. */
function sameLine(left: DiffLine | null, right: DiffLine | null): boolean {
  return left === null || right === null
    ? left === right
    : left.kind === right.kind && numberOf(left) === numberOf(right) && left.text === right.text
}

function placeName(path: string, line: DiffLine | null): string {
  return line ? `${line.kind === 'removed' ? 'removed line' : 'line'} ${numberOf(line)} of ${path}` : path
}

type LineState = {
  query: string
  current: DiffLine | null
  onComment: ((line: DiffLine) => void) | undefined
  path: string
}

function Cell({
  line,
  shownNumber,
  canComment = true,
  state
}: {
  line: DiffLine | null
  shownNumber: number | null
  canComment?: boolean
  state: LineState
}): ReactElement {
  if (!line) {
    return <div className="diff__cell diff__cell--empty" />
  }
  const { query, current, onComment, path } = state
  const found = query !== '' && line.text.toLowerCase().includes(query)
  const classes = [
    'diff__cell',
    `diff__cell--${line.kind}`,
    found ? 'is-match' : '',
    line === current ? 'is-current' : ''
  ]
  return (
    <div className={classes.filter(Boolean).join(' ')}>
      {onComment && canComment ? (
        <button
          type="button"
          className="diff__number"
          aria-label={`Comment on ${placeName(path, line)}`}
          onClick={() => onComment(line)}
        >
          {shownNumber}
        </button>
      ) : (
        <span className="diff__number">{shownNumber}</span>
      )}
      <span className="diff__sign">{SIGNS[line.kind]}</span>
      <code className="diff__text">{line.text}</code>
    </div>
  )
}

/** Drawn again only for new props. It can have a thousand rows, and the chat around it changes with every word. */
const FileDiff = memo(function FileDiff({
  file,
  hunks,
  layout,
  open,
  query,
  current,
  commenting,
  onToggle,
  onOpenFile,
  onCommenting,
  onComment
}: {
  file: DiffFile
  hunks: DiffHunk[]
  layout: DiffViewPreferences['layout']
  open: boolean
  query: string
  /** The line that the search is at, when it is in this file. */
  current: DiffLine | null
  /** The comment that the user is writing, when it is about this file. */
  commenting: Draft | null
  onToggle: (path: string, open: boolean) => void
  onOpenFile: (path: string) => void
  onCommenting: (draft: Draft | null) => void
  onComment: ((comment: ReviewComment) => void) | undefined
}): ReactElement {
  const [full, setFull] = useState(false)
  const { path } = file
  const rows = useMemo(
    () =>
      open
        ? hunks.flatMap((hunk) => [
            hunk.header,
            ...(layout === 'split'
              ? splitRows(hunk.lines)
              : hunk.lines.map((line): SplitRow => ({ left: null, right: line })))
          ])
        : [],
    [hunks, layout, open]
  )
  const shown = full || current ? rows : rows.slice(0, MAX_ROWS)
  const startComment = (line: DiffLine | null): void => {
    if (!commenting || !sameLine(commenting.line, line)) {
      onCommenting({ path, line, text: '', focus: { current: true } })
    }
  }
  const state: LineState = { query, current, path, onComment: onComment && startComment }
  const isCommented = (line: DiffLine | null): boolean =>
    line !== null && commenting !== null && sameLine(commenting.line, line)
  // The agent can change or move the line while the user writes. The comment is still about the line that they chose.
  const isUnderLine = shown.some((row) => typeof row !== 'string' && (isCommented(row.left) || isCommented(row.right)))
  const form = (): ReactElement | null => {
    if (!onComment || !commenting) {
      return null
    }
    const { line, text } = commenting
    return (
      <CommentForm
        place={placeName(path, line)}
        code={isUnderLine ? undefined : line?.text}
        text={text}
        focus={commenting.focus}
        onText={(next) => onCommenting({ ...commenting, text: next })}
        onAdd={(added) =>
          onComment({
            path,
            line: line && numberOf(line),
            side: line ? sideOf(line) : 'new',
            code: line?.text ?? '',
            text: added
          })
        }
        onClose={() => onCommenting(null)}
      />
    )
  }

  return (
    <section className="diff__file" aria-label={`Changes in ${path}`}>
      <div className="diff__file-head">
        <button type="button" className="chat-rail__toggle" aria-expanded={open} onClick={() => onToggle(path, !open)}>
          {open ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
          <span className="diff__path">{path}</span>
          {file.status === 'edited' ? null : <span>{file.status}</span>}
          <span className="diff__added">+{file.added}</span>
          <span className="diff__removed">-{file.removed}</span>
        </button>
        {onComment ? (
          <Button size="small" kind="ghost" aria-label={`Comment on ${path}`} onClick={() => startComment(null)}>
            Comment
          </Button>
        ) : null}
        {file.status === 'deleted' ? null : (
          <Button size="small" kind="ghost" aria-label={`Open ${path}`} onClick={() => onOpenFile(path)}>
            Open
          </Button>
        )}
      </div>
      {isUnderLine ? null : form()}
      {open && file.note ? <p className="chat-rail__weak">{file.note}</p> : null}
      {open && rows.length > 0 ? (
        <div className={`diff__body diff__body--${layout}`}>
          {shown.map((row, index) => {
            if (typeof row === 'string') {
              return (
                <div key={index} className="diff__hunk">
                  {row}
                </div>
              )
            }
            const { left, right } = row
            // A line that did not change is on both sides, but it is still one line to comment on.
            const lines = left === right ? [right] : [left, right]
            return (
              <Fragment key={index}>
                {layout === 'split' ? (
                  <div className="diff__row">
                    <Cell line={left} shownNumber={left?.old ?? null} canComment={left !== right} state={state} />
                    <Cell line={right} shownNumber={right?.new ?? null} state={state} />
                  </div>
                ) : (
                  <Cell line={right} shownNumber={right && numberOf(right)} state={state} />
                )}
                {lines.map((line, side) => (isCommented(line) ? <div key={side}>{form()}</div> : null))}
              </Fragment>
            )
          })}
          {shown.length < rows.length ? (
            <Button size="small" kind="secondary" onClick={() => setFull(true)}>
              {`Show ${rows.length - shown.length} more lines`}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
})

/** Null when the choice no longer exists, for example after a rewind. */
function scopeOf(value: string, base: string | null): DiffScope | null {
  if (value.startsWith('turn:')) {
    return { type: 'turn', checkpointId: value.slice('turn:'.length) }
  }
  if (value.startsWith('commit:')) {
    return { type: 'commit', commit: value.slice('commit:'.length) }
  }
  if (value === 'branch') {
    return { type: 'branch', ...(base ? { base } : {}) }
  }
  return value === 'uncommitted' ? { type: 'uncommitted' } : null
}

/** The changes of a run, by turn, against the last commit or a branch, or of one commit. */
export function ChangesView({
  workspace,
  runId,
  turns,
  startAt,
  version,
  view,
  onViewChange,
  onOpenFile,
  onComment
}: {
  workspace: WorkspaceApi
  runId: string
  /** The oldest first. */
  turns: ReviewTurn[]
  /** The turn to show first. Null shows the last one. */
  startAt: string | null
  /** Changes when the files can have changed. */
  version: unknown
  view: DiffViewPreferences
  onViewChange: (change: Partial<DiffViewPreferences>) => void
  onOpenFile: (path: string) => void
  /** Missing when the changes take no comments. */
  onComment: ((comment: ReviewComment) => void) | undefined
}): ReactElement {
  const [chosen, setChosen] = useState<string | null>(startAt && `turn:${startAt}`)
  const [chosenBase, setChosenBase] = useState<string | null>(null)
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  const [commenting, setCommenting] = useState<Draft | null>(null)
  const [text, setText] = useState('')
  const [position, setPosition] = useState(0)
  const body = useRef<HTMLDivElement>(null)

  const { value: history } = useLoaded(() => workspace.history({ runId }), runId, version)
  const known = history?.ok ? history : null
  const options = [
    ...turns
      .map(({ checkpointId, label }, index) => ({
        value: `turn:${checkpointId}`,
        label: `${index === turns.length - 1 ? 'Last turn' : `Turn ${index + 1}`}: ${label}`
      }))
      .reverse(),
    ...(known?.git
      ? [
          { value: 'uncommitted', label: 'Uncommitted changes' },
          { value: 'branch', label: 'Compared with a branch' },
          ...known.commits.map(({ id, title }) => ({ value: `commit:${id}`, label: `Commit ${id.slice(0, 7)}: ${title}` }))
        ]
      : [])
  ]
  const selected = options.find(({ value }) => value === chosen)?.value ?? options[0]?.value ?? ''
  const base = chosenBase ?? known?.base ?? null
  const scope = scopeOf(selected, base)
  const { hideWhitespace } = view
  const { value: result } = useLoaded(
    () => (scope ? workspace.diff({ runId, scope, hideWhitespace }) : Promise.resolve(null)),
    JSON.stringify([runId, scope, hideWhitespace]),
    version
  )
  const parsed = useRef<ReadonlyMap<string, ParsedFile>>(new Map())
  const files = useMemo(() => {
    // A refresh brings new objects for all files. The ones that did not change keep theirs, so they are not drawn again.
    const next = (result?.ok ? result.files : []).map((file): ParsedFile => {
      const known = parsed.current.get(file.path)
      return known && sameFile(known.file, file) ? known : { file, hunks: parsePatch(file.patch ?? '') }
    })
    parsed.current = new Map(next.map((item) => [item.file.path, item]))
    return next
  }, [result])
  const comparison = JSON.stringify([runId, scope, hideWhitespace])
  const decisions = useRef({ comparison, open: new Map<string, boolean>() })
  const startsOpen = useMemo(() => {
    if (decisions.current.comparison !== comparison) {
      decisions.current = { comparison, open: new Map() }
    }
    const { open } = decisions.current
    decideOpen(files, open)
    return new Set(files.map(({ file }) => file.path).filter((path) => open.get(path)))
  }, [files, comparison])

  const query = text.trim().toLowerCase()
  const found = useMemo(
    () =>
      query === ''
        ? []
        : files.flatMap(({ file, hunks }) =>
            hunks.flatMap(({ lines }) =>
              lines.filter((line) => line.text.toLowerCase().includes(query)).map((line) => ({ path: file.path, line }))
            )
          ),
    [files, query]
  )
  const at = found.length > 0 ? position % found.length : 0
  const current = found[at]
  useEffect(() => {
    if (current) {
      body.current?.querySelector('.is-current')?.scrollIntoView?.({ block: 'center' })
    }
  }, [current])

  const isOpen = (path: string): boolean =>
    current?.path === path || (toggled[path] ?? (!view.collapsed && startsOpen.has(path)))

  // The parent makes new functions each time it renders, and the files must not be drawn again for that.
  const latest = useRef({ onOpenFile, onComment })
  latest.current = { onOpenFile, onComment }
  const toggle = useCallback((path: string, open: boolean) => setToggled((known) => ({ ...known, [path]: open })), [])
  const openFile = useCallback((path: string) => latest.current.onOpenFile(path), [])
  const addComment = useCallback((comment: ReviewComment) => latest.current.onComment?.(comment), [])

  return (
    <div className="review__view" ref={body}>
      <div className="review__tools">
        {options.length > 0 ? (
          <Select label="Changes" value={selected} options={options} onValueChange={setChosen} />
        ) : null}
        {selected === 'branch' && known ? (
          <Select
            label="Branch"
            value={base ?? ''}
            placeholder="Choose a branch"
            options={known.bases.map((name) => ({ value: name, label: name }))}
            onValueChange={setChosenBase}
          />
        ) : null}
        <Select
          label="Layout"
          value={view.layout}
          options={[
            { value: 'unified', label: 'Unified' },
            { value: 'split', label: 'Split' }
          ]}
          onValueChange={(value) => onViewChange({ layout: value === 'split' ? 'split' : 'unified' })}
        />
      </div>
      <div className="review__tools">
        <SearchField
          label="Find in changes"
          placeholder="Find in changes"
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setPosition(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && found.length > 0) {
              setPosition((at + (event.shiftKey ? found.length - 1 : 1)) % found.length)
            } else if (event.key === 'Escape') {
              setText('')
            }
          }}
        />
        {query ? (
          <span className="chat-rail__weak">
            {found.length === 0 ? 'No matches' : `${at + 1} of ${found.length}`}
          </span>
        ) : null}
        <Checkbox checked={hideWhitespace} onChange={(event) => onViewChange({ hideWhitespace: event.target.checked })}>
          Hide whitespace
        </Checkbox>
      </div>
      {history && !history.ok ? <p className="chat-rail__item chat-rail__item--error">{history.error}</p> : null}
      {result && !result.ok ? (
        <p className="chat-rail__item chat-rail__item--error" role="alert">
          {result.error}
        </p>
      ) : null}
      {result?.ok && files.length === 0 ? <p className="chat-rail__weak">No changes.</p> : null}
      {!view.collapsed && startsOpen.size < files.length ? (
        <p className="chat-rail__weak">{`There are many changes, so only ${startsOpen.size} of ${files.length} files start open.`}</p>
      ) : null}
      {scope && !result ? <p className="chat-rail__weak">Loading changes.</p> : null}
      {!scope && history ? <p className="chat-rail__weak">There are no changes to show yet.</p> : null}
      {files.map(({ file, hunks }) => (
        <FileDiff
          key={file.path}
          file={file}
          hunks={hunks}
          layout={view.layout}
          open={isOpen(file.path)}
          query={query}
          current={current?.path === file.path ? current.line : null}
          commenting={commenting?.path === file.path ? commenting : null}
          onToggle={toggle}
          onOpenFile={openFile}
          onCommenting={setCommenting}
          onComment={onComment && addComment}
        />
      ))}
    </div>
  )
}
