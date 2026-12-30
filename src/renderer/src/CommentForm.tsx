import { useState, type ReactElement } from 'react'
import { Button, Field } from './ui'

/** Asks for a comment that goes into the composer with the thing it is about. */
export function CommentForm({
  label,
  confirmLabel,
  optional = false,
  onAdd,
  onCancel
}: {
  label: string
  confirmLabel: string
  optional?: boolean
  onAdd: (comment: string) => void
  onCancel: () => void
}): ReactElement {
  const [comment, setComment] = useState('')
  const ready = optional || comment.trim().length > 0
  return (
    <form
      className="chat-rail__form"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready) {
          onAdd(comment)
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          // The form is gone before the window hears of the key, which would then stop the turn.
          event.preventDefault()
          onCancel()
        }
      }}
    >
      <Field
        label={label}
        autoComplete="off"
        autoFocus
        value={comment}
        onChange={(event) => setComment(event.target.value)}
      />
      <Button type="submit" size="small" disabled={!ready}>
        {confirmLabel}
      </Button>
      <Button size="small" kind="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  )
}
