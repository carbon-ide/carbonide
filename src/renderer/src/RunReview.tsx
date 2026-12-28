import { useState, type ReactElement } from 'react'
import { pathProblem } from '../../shared/chat'
import type { AgentRunSnapshot } from '../../shared/ipc'
import { CommentForm } from './CommentForm'
import { Button } from './ui'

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
  onReview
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
}): ReactElement {
  /** The changed file that the user is commenting on. */
  const [commenting, setCommenting] = useState<string | null>(null)
  const copyQuestion = run.copyKept ? question : undefined
  const keptForBackups = run.settled === 'accepted' && run.backups.length > 0 && !run.copyKept
  /** Only the message about the refs is left of the run. */
  const keptForRefs = run.settled !== null && run.refsKept === true && !run.copyLeft && !keptForBackups
  return (
    <section className="product-shell__run" aria-label="Agent run review">
      {run.warning ? (
        <p className="product-shell__run-warning" role="alert">
          {run.warning}
        </p>
      ) : null}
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
                ? 'This run is finished. Dismissing this message tries to remove the hidden references again.'
                : 'This run is finished. Remove the isolated copy.'
            : run.status === 'running'
              ? 'This run is editing an isolated copy. The open project stays unchanged until you accept.'
              : run.acceptUnreadable
                ? 'This run cannot be accepted. The isolated edits stay here until you discard it.'
                : canAccept
                  ? 'Review the isolated edits, then accept or discard.'
                  : 'To accept the isolated edits, open the project first. You can discard them here.'}
      </p>
      {run.changes.length > 0 ? (
        <ul className="product-shell__run-files">
          {run.changes.map(({ kind, path }) => (
            <li key={path}>
              {kind} {path}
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
                <Button
                  size="small"
                  kind="ghost"
                  aria-label={`Comment on ${path}`}
                  disabled={pathProblem(path) !== null}
                  title={pathProblem(path) ?? undefined}
                  onClick={() => setCommenting(path)}
                >
                  Comment
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {error ? <RunErrorText text={error} onHide={onHideError} /> : null}
      {copyQuestion ? (
        <p className="product-shell__error" role="alert">
          {copyQuestion}
        </p>
      ) : null}
      <div className="product-shell__run-actions">
        {onReview && !run.settled ? (
          <Button kind="secondary" size="small" onClick={onReview}>
            Open changes
          </Button>
        ) : null}
        {run.settled ? null : run.status === 'running' ? (
          <Button kind="secondary" size="small" disabled={busy} onClick={() => onAction('stop')}>
            Stop
          </Button>
        ) : run.acceptUnreadable || !canAccept ? null : (
          <Button kind="primary" size="small" disabled={busy} onClick={() => onAction('accept')}>
            Accept
          </Button>
        )}
        <Button
          kind={keptForBackups || keptForRefs ? 'secondary' : 'danger'}
          size="small"
          disabled={busy}
          onClick={() => onAction('discard', copyQuestion !== undefined)}
        >
          {keptForBackups || keptForRefs ? 'Dismiss' : run.settled ? 'Remove copy' : 'Discard'}
        </Button>
      </div>
    </section>
  )
}
