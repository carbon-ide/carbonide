import { useState, type ReactElement } from 'react'
import { pathProblem } from '../../shared/chat'
import type { ChangedLines } from '../../shared/agent-runs'
import type { AgentRunSnapshot } from '../../shared/ipc'
import { LineCounts } from './ChatSteps'
import { CommentForm } from './CommentForm'
import { Button, IconButton } from './ui'
import { ChatIcon } from './ui/icons/Icon'

export type RunAction = 'stop' | 'accept' | 'discard'

/** What the host answered to an action on a run. The run is kept to name it while its review is not on screen. */
export type RunMessage = { run: AgentRunSnapshot; text: string }

export function RunErrorText({ text, onHide }: { text: string; onHide: () => void }): ReactElement {
  return (
    <>
      <p className="product-shell__error">{text}</p>
      <div className="product-shell__run-actions">
        {/* Dismiss is the action that removes an accepted run, so this button must not read the same. */}
        <Button kind="secondary" size="small" onClick={onHide}>
          Hide error
        </Button>
      </div>
    </>
  )
}

/** An error or a question about a run whose review is not on screen, so it names the run. */
export function HiddenRunMessage({ run, text, onHide }: RunMessage & { onHide: () => void }): ReactElement {
  return (
    <div className="product-shell__run">
      <p className="product-shell__run-project">
        Agent run {run.id} in {run.projectRoot}
      </p>
      <RunErrorText text={text} onHide={onHide} />
    </div>
  )
}

/** All changed lines of a run, or null when none could be counted. */
function totalLines({ changes }: AgentRunSnapshot): ChangedLines | null {
  const counted = changes.flatMap(({ lines }) => (lines ? [lines] : []))
  return counted.length === 0
    ? null
    : {
        added: counted.reduce((sum, { added }) => sum + added, 0),
        removed: counted.reduce((sum, { removed }) => sum + removed, 0)
      }
}

function reviewTitle({ settled, status, changes }: AgentRunSnapshot): string {
  if (settled) {
    return settled === 'accepted' ? 'Changes accepted' : 'Changes discarded'
  }
  const files = changes.length === 0 ? 'No files' : changes.length === 1 ? '1 file' : `${changes.length} files`
  return status === 'running' ? `${files} changed so far` : `${files} to review`
}

/** The isolated edits of one agent run, with the choice to accept or discard them. */
export function RunReview({
  run,
  busy,
  error,
  question,
  canAccept,
  onHideError,
  onComment,
  onAction,
  onReview,
  onShowOnMap
}: {
  run: AgentRunSnapshot
  busy: boolean
  /** Why the last action on the run failed. */
  error: string | undefined
  /** What Remove copy asked before it deletes edits that were not accepted. */
  question: string | undefined
  /** False while no project is open, because the host accepts a run only into its open project. */
  canAccept: boolean
  onHideError: () => void
  /** Takes a comment on a changed file. Absent when no agent on screen knows the changes. */
  onComment?: (path: string, comment: string) => void
  onAction: (action: RunAction, copyQuestionShown?: boolean) => void
  /** Opens the changes of the run. Absent when they cannot be shown. */
  onReview?: () => void
  /** Shows the changed files on the map. Absent when the map has none of them. */
  onShowOnMap?: () => void
}): ReactElement {
  /** The changed file that the user is commenting on. */
  const [commenting, setCommenting] = useState<string | null>(null)
  const copyQuestion = run.copyKept ? question : undefined
  const keptForBackups = run.settled === 'accepted' && run.backups.length > 0 && !run.copyKept
  /** Only the message about the refs is left of the run. */
  const keptForRefs = run.settled !== null && run.refsKept === true && !run.copyLeft && !keptForBackups
  /** Nothing about this run needs an explanation, so where it works stays folded away. */
  const usual = !run.settled && !run.warning && !run.acceptUnreadable && !run.projectMissing && canAccept
  const about = (
    <>
      <p className="product-shell__run-project">{run.projectRoot}</p>
      {keptForRefs || (keptForBackups && !run.copyLeft) ? null : <p className="product-shell__run-copy">Isolated copy: {run.cwd}</p>}
      <p className="product-shell__run-copy">
        {keptForBackups
          ? run.copyLeft
            ? 'This run is finished. Dismissing this message removes the isolated copy and keeps the backups.'
            : 'This run is finished. Dismissing this message keeps the backups.'
          : run.settled
            ? run.copyKept
              ? `This run is finished. Its isolated copy stays until you remove it.${run.backups.length > 0 ? ' Removing it keeps the backups.' : ''}`
              : keptForRefs
                ? 'This run is finished. Dismissing this message keeps the checkpoints.'
                : 'This run is finished. Remove the isolated copy.'
            : run.status === 'running'
              ? 'This run is editing an isolated copy. The open project stays unchanged until you accept.'
              : run.acceptUnreadable
                ? 'This run cannot be accepted. The isolated edits stay here until you discard it.'
                : canAccept
                  ? 'Review the isolated edits, then accept or discard.'
                  : 'To accept the isolated edits, open the project first. You can discard them here.'}
      </p>
    </>
  )
  const total = totalLines(run)
  return (
    <section className="product-shell__run" aria-label="Agent run review">
      <div className="product-shell__run-head">
        <h3 className="product-shell__run-title">{reviewTitle(run)}</h3>
        {total ? (
          <span className="product-shell__run-lines">
            <LineCounts lines={total} />
          </span>
        ) : null}
      </div>
      {run.warning ? (
        <p className="product-shell__run-warning" role="alert">
          {run.warning}
        </p>
      ) : null}
      {run.changes.length > 0 ? (
        <ul className="product-shell__run-files">
          {run.changes.map(({ kind, path, lines }) => (
            <li key={path}>
              <span className="product-shell__run-file">
                {kind} {path}
              </span>
              {/* With one file, the total above is the same. */}
              {lines && run.changes.length > 1 ? (
                <span className="product-shell__run-lines">
                  <LineCounts lines={lines} />
                </span>
              ) : null}
              {run.settled || !onComment ? null : commenting === path ? (
                <CommentForm
                  label={`Comment on ${path}`}
                  confirmLabel="Add comment"
                  onAdd={(comment) => {
                    onComment(path, comment)
                    setCommenting(null)
                  }}
                  onCancel={() => setCommenting(null)}
                />
              ) : (
                <IconButton
                  label={`Comment on ${path}`}
                  disabled={pathProblem(path) !== null}
                  title={pathProblem(path) ?? 'Comment'}
                  onClick={() => setCommenting(path)}
                >
                  <ChatIcon size={12} />
                </IconButton>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {usual ? null : about}
      <div className="product-shell__run-more">
        {usual ? (
          <details className="product-shell__run-about">
            <summary>About this run</summary>
            {about}
          </details>
        ) : null}
        {onReview && !run.settled ? (
          <Button kind="ghost" size="small" onClick={onReview}>
            Open changes
          </Button>
        ) : null}
      </div>
      {error ? <RunErrorText text={error} onHide={onHideError} /> : null}
      {copyQuestion ? (
        <p className="product-shell__error" role="alert">
          {copyQuestion}
        </p>
      ) : null}
      <div className="product-shell__run-actions">
        {onShowOnMap ? (
          <Button kind="secondary" size="small" onClick={onShowOnMap}>
            Show on map
          </Button>
        ) : null}
        <span className="product-shell__run-decide">
          {!run.settled && run.status === 'running' ? (
            <Button kind="secondary" size="small" disabled={busy} onClick={() => onAction('stop')}>
              Stop
            </Button>
          ) : null}
          <Button
            // Remove copy deletes edits for good that were not accepted.
            kind={run.settled && !keptForBackups && !keptForRefs ? 'danger' : 'secondary'}
            size="small"
            disabled={busy}
            onClick={() => onAction('discard', copyQuestion !== undefined)}
          >
            {keptForBackups || keptForRefs ? 'Dismiss' : run.settled ? 'Remove copy' : 'Discard'}
          </Button>
          {run.settled || run.status === 'running' || run.acceptUnreadable || !canAccept ? null : (
            <Button kind="primary" size="small" disabled={busy} onClick={() => onAction('accept')}>
              Accept
            </Button>
          )}
        </span>
      </div>
    </section>
  )
}
