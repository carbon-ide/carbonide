import { useEffect, useRef, type ReactElement } from 'react'
import { Button } from '../ui'

/**
 * Writes one review comment. It becomes a chip of the next message. The text belongs to the parent, because the form
 * moves when the agent changes the line that it is under.
 */
export function CommentForm({
  place,
  code,
  text,
  onText,
  onAdd,
  onClose
}: {
  place: string
  /** The line as the user saw it, for a form that is not under that line any more. */
  code?: string | undefined
  text: string
  onText: (text: string) => void
  onAdd: (text: string) => void
  onClose: () => void
}): ReactElement {
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    // After a move, the user goes on writing at the end.
    const end = input.current?.value.length ?? 0
    input.current?.setSelectionRange(end, end)
  }, [])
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
        autoFocus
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
