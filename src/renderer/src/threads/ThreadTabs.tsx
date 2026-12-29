import { useEffect, useId, useRef, useState, type ReactElement } from 'react'
import { isDraft, isEmptyDraft, type Thread } from '../../../shared/threads'
import { IconButton, Tabs } from '../ui'
import { ClockIcon, MoreIcon, PlusIcon } from '../ui/icons/Icon'
import { dotOf, openTabs, type ThreadManager, type ThreadsState } from './manager'
import { threadTitle } from './model'
import { formatTime } from './ThreadList'

export const DOT_NOTES = { 'needs-you': 'needs you', working: 'working' } as const

/** The threads without a tab, newest first. Nothing was sent in a draft, so it is only in the list. */
function earlierThreads(state: ThreadsState): Thread[] {
  return state.threads
    .filter((thread) => thread.parentId === null && !isDraft(thread) && !state.tabs.includes(thread.id))
    .sort((left, right) => right.activeAt - left.activeAt)
}

function ThreadHistory({
  threads,
  onOpen,
  onClose
}: {
  threads: Thread[]
  onOpen: (id: string) => void
  onClose: () => void
}): ReactElement {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const first = panel.current?.querySelector('button')
    ;(first ?? panel.current)?.focus()
  }, [])
  return (
    <div
      ref={panel}
      className="thread-history"
      role="group"
      aria-label="Earlier threads"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          // Otherwise the same key would stop the turn.
          event.preventDefault()
          onClose()
        }
      }}
    >
      {threads.length === 0 ? (
        <p className="thread-history__empty">Every thread has a tab.</p>
      ) : (
        <ul>
          {threads.map((thread) => (
            <li key={thread.id}>
              <button type="button" className="thread-history__open" onClick={() => onOpen(thread.id)}>
                <span className="thread-history__title">{threadTitle(thread)}</span>
                <span className="thread-history__time">
                  {`${formatTime(thread.activeAt)}${thread.archivedAt === null ? '' : ', archived'}`}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** The open threads as tabs, with the buttons for a new thread, for earlier ones and for the tools of the open one. */
export function ThreadTabs({
  state,
  manager,
  id,
  paneId,
  toolsOpen,
  onToggleTools
}: {
  state: ThreadsState
  /** Null while the project is closed. Only the thread on screen can be read then. */
  manager: ThreadManager | null
  /** Starts the ids of the tabs. */
  id: string
  /** The id of the pane with the open thread. Absent while something else is in its place. */
  paneId?: string
  toolsOpen: boolean
  onToggleTools: () => void
}): ReactElement {
  const [historyOpen, setHistoryOpen] = useState(false)
  const strip = useRef<HTMLDivElement>(null)
  const historyButton = useRef<HTMLSpanElement>(null)
  const historyId = useId()
  const { openId } = state
  const threads = openTabs(state).filter((thread) => manager !== null || thread.id === openId)
  const count = threads.length

  // The styles keep the open tab in view in any case. This also shows its neighbours.
  useEffect(() => {
    strip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [openId, count])

  useEffect(() => {
    if (!historyOpen) {
      return
    }
    const onPointer = (event: MouseEvent): void => {
      if (!strip.current?.contains(event.target as Node)) {
        setHistoryOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointer)
    return () => document.removeEventListener('mousedown', onPointer)
  }, [historyOpen])

  return (
    <div ref={strip} className="thread-tabs">
      <Tabs
        id={id}
        className="thread-tabs__tabs"
        label="Open threads"
        value={openId ?? ''}
        onValueChange={(id) => manager?.open(id)}
        items={threads.map((thread) => {
          const dot = dotOf(state, thread)
          const title = threadTitle(thread)
          // The last tab without a message would only make room for another one like it.
          const canClose = manager !== null && (count > 1 || !isEmptyDraft(thread))
          return {
            id: thread.id,
            label: title,
            ...(thread.id === openId ? { controls: paneId } : {}),
            title: thread.branch ? `${title}\nBranch ${thread.branch}` : title,
            ...(dot ? { note: DOT_NOTES[dot], icon: <span className={`thread-dot thread-dot--${dot}`} /> } : {}),
            ...(canClose ? { onClose: () => manager.closeTab(thread.id) } : {})
          }
        })}
      />
      <div className="thread-tabs__buttons">
        {manager ? (
          <>
            <IconButton label="New thread tab" title="New thread" onClick={() => manager.newThread()}>
              <PlusIcon size={16} />
            </IconButton>
            <span ref={historyButton}>
              <IconButton
                label="Thread history"
                title="Thread history"
                aria-expanded={historyOpen}
                aria-controls={historyOpen ? historyId : undefined}
                onClick={() => setHistoryOpen((open) => !open)}
              >
                <ClockIcon size={16} />
              </IconButton>
            </span>
          </>
        ) : null}
        {/* The tools only change how the thread is shown, so they also work while it can only be read. */}
        <IconButton label="Thread tools" title="Thread tools" aria-expanded={toolsOpen} onClick={onToggleTools}>
          <MoreIcon size={16} />
        </IconButton>
      </div>
      {manager && historyOpen ? (
        <div id={historyId} className="thread-tabs__history">
          <ThreadHistory
            threads={earlierThreads(state)}
            onOpen={(id) => {
              setHistoryOpen(false)
              manager.open(id)
            }}
            onClose={() => {
              setHistoryOpen(false)
              historyButton.current?.querySelector('button')?.focus()
            }}
          />
        </div>
      ) : null}
    </div>
  )
}
