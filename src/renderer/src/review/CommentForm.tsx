import { useLayoutEffect, useRef, type ReactElement } from 'react'
import { Button } from '../ui'

/**
 * Writes one review comment. It becomes a chip of the next message. The text belongs to the parent, because the form
 * moves when the agent changes the line that it is under. So does `focus`, which starts as true for a comment that the
 * user just opened. A form that moves then takes the focus only when it had it before.
 */
export function CommentForm({
  place,
  code,
  text,
  focus,
  onText,
  onAdd,
  onClose
}: {
  place: string
  /** The line as the user saw it, for a form that is not under that line any more. */
  code?: string | undefined
  text: string
  focus: { current: boolean }
  onText: (text: string) => void
  onAdd: (text: string) => void
  onClose: () => void
}): ReactElement {
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const field = input.current
    if (field && focus.current) {
      field.focus()
      // After a move, the user goes on writing at the end.
      field.setSelectionRange(field.value.length, field.value.length)
    }
    // This runs before the field leaves the page, so it still has the focus then.
    return () => {
      focus.current = document.activeElement === field
    }
  }, [focus])
  const add = (): void => {
    if (text.trim()) {
      onAdd(text.trim())
      onClose()
    }
  }
  return (
    <form
      className="review__comment"
      onSubmit={(event) => {
        event.preventDefault()
        add()
      }}
    >
      {code === undefined ? null : (
        <div className="chat-rail__weak">
          Comment on {place}: <code className="review__code">{code}</code>
        </div>
      )}
      <textarea
        ref={input}
        className="review__input"
        aria-label={`Comment on ${place}`}
        placeholder="Goes with your next message"
        rows={3}
        value={text}
        onChange={(event) => onText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            add()
          }
        }}
      />
      <div className="chat-rail__actions">
        <Button type="submit" size="small" disabled={!text.trim()}>
          Add comment
        </Button>
        <Button size="small" kind="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
