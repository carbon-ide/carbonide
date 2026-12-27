import type { ReactElement } from 'react'
import type { Chat } from './chat'
import { openEdit, saveEdit } from './chatState'
import { draftProblem, toMessage, type Draft } from './draft'
import { Button } from './ui'

/** The text is in the state of the thread, so it is still there after another thread was open. */
function QueuedEditor({ draft, canSave, chat }: { draft: Draft; canSave: boolean; chat: Chat }): ReactElement {
  const problem = draftProblem(draft)
  return (
    <>
      <textarea
        className="chat-queue__editor"
        aria-label="Edit queued message"
        autoFocus
        value={draft.text}
        onChange={(event) => chat.typeQueued(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            // The editor is gone before the window hears of the key, which would then stop the turn.
            event.preventDefault()
            chat.editQueued(null)
          }
        }}
      />
      {problem ? (
        <p className="chat-composer__problem" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="chat-rail__actions">
        <Button size="small" disabled={!canSave} onClick={() => chat.saveQueued()}>
          Save
        </Button>
        <Button size="small" kind="ghost" onClick={() => chat.editQueued(null)}>
          Cancel
        </Button>
      </div>
    </>
  )
}

/** Messages that wait for the running turn to end. */
export function ChatQueue({ chat }: { chat: Chat }): ReactElement | null {
  const { sending, paused } = chat.state
  // The transcript already shows the ones that are on their way to the host.
  const queue = chat.state.queue.filter(({ id }) => !sending.some((sent) => sent.id === id))
  if (queue.length === 0) {
    return null
  }
  const edited = openEdit(chat.state)
  const canSave = saveEdit(chat.state) !== null
  return (
    <section className="chat-queue" aria-label="Queued messages">
      {paused ? (
        <div className="chat-queue__paused">
          <span>The queue is paused.</span>
          <Button size="small" kind="secondary" onClick={chat.resume}>
            Resume
          </Button>
        </div>
      ) : null}
      <ul className="chat-queue__list">
        {queue.map((entry) => {
          const { files, chips, threads = [] } = entry.draft
          const more = [
            ...files.map((file) => file.name),
            ...chips.map((chip) => chip.label),
            ...threads.map((link) => `Thread: ${link.title}`)
          ]
          return (
            <li key={entry.id} className="chat-queue__entry">
              {edited?.id === entry.id ? (
                <QueuedEditor draft={edited.draft} canSave={canSave} chat={chat} />
              ) : (
                <>
                  <span className="chat-queue__text">{toMessage(entry.draft).prompt}</span>
                  {more.length > 0 ? <span className="chat-queue__more">{more.join(', ')}</span> : null}
                  <div className="chat-rail__actions">
                    {/* This saves the open message first, so it waits until that one can be saved. */}
                    <Button size="small" kind="ghost" disabled={!canSave} onClick={() => chat.editQueued(entry.id)}>
                      Edit
                    </Button>
                    <Button size="small" kind="ghost" onClick={() => chat.sendNow(entry.id)}>
                      Send now
                    </Button>
                    <Button size="small" kind="ghost" onClick={() => chat.removeQueued(entry.id)}>
                      Remove
                    </Button>
                  </div>
                </>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
