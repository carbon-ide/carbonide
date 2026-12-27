import type { ReactElement } from 'react'
import type { EditConflict } from '../../../shared/workspace'
import { Button } from '../ui'
import { toEditor } from './lineEnds'

/** Why the text of a file cannot be changed right now. */
export function PendingNote(): ReactElement {
  return (
    <p className="chat-rail__weak" role="status">
      The answer is on its way. Until then, the text can only be read.
    </p>
  )
}

/** Shows both texts of a file that the user and the agent changed, and asks which one to keep. */
export function ConflictPanel({
  conflict,
  isPending,
  error,
  locked,
  onChange,
  onKeep
}: {
  conflict: EditConflict
  /** The host did not answer the last request for this file yet. */
  isPending: boolean
  /** Why the last request for this file failed. */
  error: string | null
  /** The run is being accepted. */
  locked: boolean
  /** Takes the text of the user as it is in the text area. Absent when it can only be read. */
  onChange?: (text: string) => void
  onKeep: (keep: 'mine' | 'agent') => void
}): ReactElement {
  const busy = isPending || locked
  const { path, mine, agent, hash } = conflict
  const isDeleted = agent === null && hash === null
  return (
    <section className="chat-rail__ask" aria-label={`Two versions of ${path}`}>
      <p className="chat-rail__item" role="alert">
        {isDeleted
          ? `You changed ${path}, and the agent deleted it. Choose what to keep.`
          : agent === null
            ? `You and the agent both changed ${path}. The new content of the agent is not text, so it cannot be shown. Choose what to keep.`
            : `You and the agent both changed ${path}. Choose which text to keep.${onChange ? ' You can edit yours first.' : ''}`}
      </p>
      {error ? (
        <p className="chat-rail__item chat-rail__item--error" role="alert">
          {error}
        </p>
      ) : null}
      {onChange ? null : (
        <p className="chat-rail__weak">
          You have a newer text for this file in the editor, so this one can only be read. The newer one stays.
        </p>
      )}
      {isPending ? <PendingNote /> : null}
      <div className="review__versions">
        <label className="review__version">
          <span className="ui-field__label">Your text</span>
          <textarea
            className="review__input review__input--code"
            spellCheck={false}
            rows={12}
            // The answer is already on its way, and it does not have what is typed now.
            readOnly={busy || !onChange}
            value={toEditor(mine)}
            onChange={(event) => onChange?.(event.target.value)}
          />
        </label>
        {agent === null ? null : (
          <label className="review__version">
            <span className="ui-field__label">Text of the agent</span>
            <textarea className="review__input review__input--code" spellCheck={false} rows={12} readOnly value={agent} />
          </label>
        )}
      </div>
      <div className="chat-rail__actions">
        <Button size="small" disabled={busy} onClick={() => onKeep('mine')}>
          Keep my text
        </Button>
        <Button size="small" kind="secondary" disabled={busy} onClick={() => onKeep('agent')}>
          {isDeleted ? 'Leave it deleted' : 'Keep the text of the agent'}
        </Button>
      </div>
    </section>
  )
}
