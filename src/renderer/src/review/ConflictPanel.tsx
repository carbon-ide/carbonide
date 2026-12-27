import { useState, type ReactElement } from 'react'
import type { EditConflict } from '../../../shared/workspace'
import { Button } from '../ui'
import { fromEditor, hasCrlf } from './lineEnds'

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
  locked,
  onKeep
}: {
  conflict: EditConflict
  /** The host did not answer the last request for this file yet. */
  isPending: boolean
  /** The run is being accepted. */
  locked: boolean
  onKeep: (keep: 'mine' | 'agent', text: string) => void
}): ReactElement {
  const busy = isPending || locked
  const { path, mine, agent, hash } = conflict
  const isDeleted = agent === null && hash === null
  const [edited, setEdited] = useState<string | null>(null)
  const text = edited === null ? mine : fromEditor(edited, hasCrlf(mine))
  return (
    <section className="chat-rail__ask" aria-label={`Two versions of ${path}`}>
      <p className="chat-rail__item" role="alert">
        {isDeleted
          ? `You changed ${path}, and the agent deleted it. Choose what to keep.`
          : agent === null
            ? `You and the agent both changed ${path}. The new content of the agent is not text, so it cannot be shown. Choose what to keep.`
            : `You and the agent both changed ${path}. Choose which text to keep. You can edit yours first.`}
      </p>
      {isPending ? <PendingNote /> : null}
      <div className="review__versions">
        <label className="review__version">
          <span className="ui-field__label">Your text</span>
          <textarea
            className="review__input review__input--code"
            spellCheck={false}
            rows={12}
            // The answer is already on its way, and it does not have what is typed now.
            readOnly={busy}
            value={edited ?? mine}
            onChange={(event) => setEdited(event.target.value)}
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
        <Button size="small" disabled={busy} onClick={() => onKeep('mine', text)}>
          Keep my text
        </Button>
        <Button size="small" kind="secondary" disabled={busy} onClick={() => onKeep('agent', text)}>
          {isDeleted ? 'Leave it deleted' : 'Keep the text of the agent'}
        </Button>
      </div>
    </section>
  )
}
