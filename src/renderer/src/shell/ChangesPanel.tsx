import { useEffect, useId, useRef, type ReactElement } from 'react'
import type { AgentRunSnapshot } from '../../../shared/ipc'
import type { Thread } from '../../../shared/threads'
import { LineCounts } from '../ChatSteps'
import { RunErrorText } from '../RunReview'
import { runChoices, type RunControls } from '../runRules'
import { threadTitle } from '../threads/model'
import { Button, Tree } from '../ui'
import { FileName } from './FileName'
import { changeText, runName, runsToReview } from './fileTree'

/** The thread that the changes come from. A side chat works in the run of its thread, so it is not the one. */
function titleOf(run: AgentRunSnapshot, threads: Thread[]): string {
  const own = threads.filter(({ runId }) => runId === run.id)
  const thread = own.find(({ parentId }) => parentId === null) ?? own[0]
  return thread ? threadTitle(thread) : runName(run.id)
}

function RunChanges({
  run,
  title,
  review,
  onOpen
}: {
  run: AgentRunSnapshot
  title: string
  review: RunControls
  onOpen: (path: string, runId: string) => void
}): ReactElement {
  const titleId = useId()
  const choices = runChoices(run, review.canAccept)
  const isBusy = review.busyRunIds.includes(run.id)
  const error = review.errors[run.id]
  const count = run.changes.length
  /** Both are for the whole run, so the buttons say so when it has more files. */
  const suffix = count > 1 ? ` all ${count}` : ''
  const label = (action: string): string => `${action} ${count > 1 ? `all ${count} files` : 'the file'} of ${title}`
  return (
    <section className="changes-panel__run" aria-labelledby={titleId}>
      <h3 id={titleId} className="files-panel__project" title={title}>
        {title}
      </h3>
      <Tree
        label={`Changed files of ${title}`}
        nodes={run.changes.map(({ path, kind, lines }) => ({
          id: path,
          label: <FileName path={path} />,
          title: path,
          meta: lines && kind !== 'deleted' ? <LineCounts lines={lines} /> : changeText({ deleted: kind === 'deleted' })
        }))}
        onActivate={(path) => onOpen(path, run.id)}
      />
      {run.warning ? <p className="changes-panel__text">{run.warning}</p> : null}
      {run.acceptUnreadable ? (
        <p className="changes-panel__text">This run cannot be accepted. Its edits stay until you discard it.</p>
      ) : null}
      {error ? <RunErrorText text={error.text} onHide={() => review.onHideError(run.id)} /> : null}
      <div className="changes-panel__actions">
        <Button
          kind="secondary"
          size="small"
          disabled={isBusy}
          aria-label={label(choices.end)}
          onClick={() => review.onAction(run, 'discard')}
        >
          {choices.end}
          {suffix}
        </Button>
        {choices.accept ? (
          <Button
            kind="primary"
            size="small"
            disabled={isBusy}
            aria-label={label('Accept')}
            onClick={() => review.onAction(run, 'accept')}
          >
            Accept{suffix}
          </Button>
        ) : null}
      </div>
    </section>
  )
}

/** The files that wait for a review, by the thread that they come from. */
export function ChangesPanel({
  root,
  threads,
  review,
  visible,
  focusToken,
  onOpen
}: {
  root: string
  threads: Thread[]
  review: RunControls
  /** A list that nobody sees is not drawn, because every word of a reply would draw it again. */
  visible: boolean
  /** A new number moves the focus here. */
  focusToken: number
  /** Opens a file with the changes of a run. */
  onOpen: (path: string, runId: string) => void
}): ReactElement {
  const runs = visible ? runsToReview(review.runs, root) : []
  const panel = useRef<HTMLElement>(null)
  const seenToken = useRef(focusToken)
  useEffect(() => {
    if (focusToken !== seenToken.current) {
      seenToken.current = focusToken
      const first = panel.current?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')
      ;(first ?? panel.current)?.focus()
    }
  }, [focusToken])

  /** The run with the focus. It goes away after Accept or Discard, and the keyboard would then be nowhere. */
  const focusedRun = useRef<string | null>(null)
  useEffect(() => {
    if (focusedRun.current !== null && !runs.some(({ id }) => id === focusedRun.current)) {
      focusedRun.current = null
      if (document.activeElement === document.body) {
        panel.current?.focus()
      }
    }
  })

  return (
    <section className="files-panel changes-panel" ref={panel} tabIndex={-1} aria-label="Changes to review">
      {visible && runs.length === 0 ? <p className="sidebar__empty">No changes wait for your review.</p> : null}
      {runs.map((run) => (
        <div
          key={run.id}
          onFocus={() => {
            focusedRun.current = run.id
          }}
          onBlur={(event) => {
            // Without a new target, the button was turned off or went away.
            if (event.relatedTarget !== null) {
              focusedRun.current = null
            }
          }}
        >
          <RunChanges run={run} title={titleOf(run, threads)} review={review} onOpen={onOpen} />
        </div>
      ))}
    </section>
  )
}
