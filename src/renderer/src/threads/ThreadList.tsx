import { useState, type DragEvent, type ReactElement } from 'react'
import { isDraft, type Thread } from '../../../shared/threads'
import { REGION } from '../ChatKeys'
import { Button, Checkbox, Field, IconButton, SearchField } from '../ui'
import { CaretDownIcon, CaretRightIcon, PlusIcon } from '../ui/icons/Icon'
import {
  hasBusyChild,
  hasBusySide,
  listStatusOf,
  threadSections,
  urgentSideOf,
  type ThreadManager,
  type ThreadsState
} from './manager'
import {
  STATUS_LABELS,
  canResumeAtReset,
  matchThread,
  sideName,
  snoozePresets,
  threadAgent,
  threadTitle,
  type ThreadSection
} from './model'

const THREAD_DRAG = 'application/x-carbonide-thread'

/** The absolute paths of the files in a drop. Something dragged from a web page has none. */
export function droppedFiles(event: DragEvent, pathOf: (file: File) => string | null): string[] {
  return [...event.dataTransfer.files].flatMap((file) => pathOf(file) ?? [])
}

export function dragsFiles(event: DragEvent): boolean {
  return [...event.dataTransfer.types].includes('Files')
}

export function formatTime(time: number): string {
  return new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function SnoozeChoices({
  resumesAt,
  onKeepStopped,
  onSnooze
}: {
  /** When the thread goes on by itself, also while it is snoozed. Null when it does not. */
  resumesAt: number | null
  onKeepStopped: () => void
  onSnooze: (until: number) => void
}): ReactElement {
  const [custom, setCustom] = useState('')
  const until = custom ? new Date(custom).getTime() : Number.NaN
  return (
    <div className="thread-list__choices" role="group" aria-label="Snooze">
      {resumesAt !== null ? (
        <>
          <p className="thread-list__hint">
            {`A snoozed thread still resumes when its usage limit resets on ${formatTime(resumesAt)}.`}
          </p>
          <Button size="small" kind="secondary" onClick={onKeepStopped}>
            Do not resume at reset
          </Button>
        </>
      ) : null}
      {snoozePresets(Date.now()).map((preset) => (
        <Button key={preset.label} size="small" kind="secondary" onClick={() => onSnooze(preset.until)}>
          {preset.label}
        </Button>
      ))}
      <Field
        label="Snooze until"
        type="datetime-local"
        value={custom}
        onChange={(event) => setCustom(event.target.value)}
      />
      <Button size="small" disabled={!(until > Date.now())} onClick={() => onSnooze(until)}>
        Snooze
      </Button>
    </div>
  )
}

function ThreadActions({
  thread,
  section,
  sideBusy,
  childBusy,
  pinnedOrder,
  manager,
  onCopy,
  onDone
}: {
  thread: Thread
  section: ThreadSection
  /** A side chat or a child thread runs or waits for the user. */
  sideBusy: boolean
  /** One of them is a child thread. */
  childBusy: boolean
  pinnedOrder: string[]
  manager: ThreadManager
  onCopy: (text: string) => void
  onDone: () => void
}): ReactElement {
  const [panel, setPanel] = useState<'snooze' | 'rename' | null>(null)
  const [title, setTitle] = useState(threadTitle(thread))
  const { id } = thread
  const action = (label: string, run: () => void, disabled = false): ReactElement => (
    <Button
      size="small"
      kind="ghost"
      disabled={disabled}
      onClick={() => {
        run()
        onDone()
      }}
    >
      {label}
    </Button>
  )
  if (isDraft(thread)) {
    return <div className="thread-list__actions">{action('Discard draft', () => manager.discardDraft(id))}</div>
  }
  const place = pinnedOrder.indexOf(id)
  return (
    <div className="thread-list__actions">
      {thread.pinned === null ? action('Pin', () => manager.pin(id)) : action('Unpin', () => manager.unpin(id))}
      {place > 0 ? action('Move up', () => manager.movePinned(id, pinnedOrder[place - 1] ?? null)) : null}
      {place >= 0 && place < pinnedOrder.length - 1
        ? action('Move down', () => manager.movePinned(id, pinnedOrder[place + 2] ?? null))
        : null}
      {section === 'Settled' || section === 'Snoozed' || section === 'Archived'
        ? action('Reopen', () => manager.reopen(id))
        : null}
      {/* A turn that still runs would bring the thread right back. */}
      {section === 'Settled' || section === 'Archived'
        ? null
        : action('Settle', () => manager.settle(id), thread.running || childBusy)}
      {section === 'Archived' ? null : (
        <Button size="small" kind="ghost" aria-expanded={panel === 'snooze'} onClick={() => setPanel(panel === 'snooze' ? null : 'snooze')}>
          Snooze…
        </Button>
      )}
      {section === 'Archived' ? null : action('Archive', () => manager.archive(id), thread.running || sideBusy)}
      <Button size="small" kind="ghost" aria-expanded={panel === 'rename'} onClick={() => setPanel(panel === 'rename' ? null : 'rename')}>
        Rename…
      </Button>
      {action('New title', () => void manager.regenerateTitle(id))}
      {action('Copy reference', () => onCopy(manager.reference(id)))}
      {panel === 'snooze' ? (
        <SnoozeChoices
          resumesAt={thread.limit?.resume && canResumeAtReset(thread) ? thread.limit.resetsAt : null}
          onKeepStopped={() => manager.setResumeAtReset(id, false)}
          onSnooze={(until) => {
            manager.snooze(id, until)
            onDone()
          }}
        />
      ) : null}
      {panel === 'rename' ? (
        <form
          className="thread-list__choices"
          onSubmit={(event) => {
            event.preventDefault()
            manager.rename(id, title)
            onDone()
          }}
        >
          <Field label="Title" value={title} onChange={(event) => setTitle(event.target.value)} />
          <Button type="submit" size="small" disabled={!title.trim()}>
            Save title
          </Button>
        </form>
      ) : null}
      <Checkbox checked={thread.neverSettle} onChange={(event) => manager.setNeverSettle(id, event.target.checked)}>
        Never settle by itself
      </Checkbox>
    </div>
  )
}

export function ThreadList({
  manager,
  state,
  pathOf,
  onOpen,
  onAttach,
  onCopy
}: {
  manager: ThreadManager
  state: ThreadsState
  pathOf: (file: File) => string | null
  /** A thread was chosen or started. */
  onOpen?: () => void
  /** Files or folders were dropped on a thread. */
  onAttach: (id: string, paths: string[]) => void
  onCopy: (text: string) => void
}): ReactElement {
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<ThreadSection[]>(['Archived'])
  const [actionsFor, setActionsFor] = useState<string | null>(null)
  const [dropId, setDropId] = useState<string | null>(null)
  const searching = query.trim().length > 0
  const sections = threadSections(state)
  const pinnedOrder = sections.find(({ section }) => section === 'Pinned')?.threads.map((thread) => thread.id) ?? []
  const found = sections
    .map(({ section, threads }) => ({
      section,
      rows: threads.flatMap((thread) => {
        const match = matchThread(thread, query)
        return match ? [{ thread, excerpt: match.excerpt }] : []
      })
    }))
    .filter(({ rows }) => rows.length > 0)

  const onDrop = (event: DragEvent, thread: Thread): void => {
    event.preventDefault()
    setDropId(null)
    const files = droppedFiles(event, pathOf)
    if (files.length > 0) {
      onAttach(thread.id, files)
      return
    }
    const moved = event.dataTransfer.getData(THREAD_DRAG)
    if (moved && thread.pinned !== null) {
      manager.movePinned(moved, thread.id)
    }
  }

  const row = (thread: Thread, section: ThreadSection, excerpt: string | null): ReactElement => {
    const title = threadTitle(thread)
    const status = listStatusOf(state, thread)
    const urgent = urgentSideOf(state, thread)
    const showsActions = actionsFor === thread.id
    return (
      <li
        key={thread.id}
        className={['thread-list__row', dropId === thread.id ? 'thread-list__row--drop' : ''].filter(Boolean).join(' ')}
        draggable={section === 'Pinned'}
        onDragStart={(event) => event.dataTransfer.setData(THREAD_DRAG, thread.id)}
        onDragOver={(event) => {
          if (dragsFiles(event) || section === 'Pinned') {
            event.preventDefault()
            setDropId(thread.id)
          }
        }}
        onDragLeave={() => setDropId(null)}
        onDrop={(event) => onDrop(event, thread)}
      >
        <div className="thread-list__line">
          <button
            type="button"
            className="thread-list__open"
            aria-current={thread.id === state.openId ? 'true' : undefined}
            onClick={() => {
              manager.open(thread.id)
              onOpen?.()
            }}
          >
            <span className="thread-list__title">{title}</span>
            <span className="thread-list__meta">
              <span className={`thread-list__status thread-list__status--${status}`}>
                {isDraft(thread) ? 'Draft' : STATUS_LABELS[status]}
              </span>
              {urgent ? (
                <span className={`thread-list__status thread-list__status--${urgent.status}`}>
                  {`${sideName(urgent.side)}: ${STATUS_LABELS[urgent.status]}`}
                </span>
              ) : null}
              <span>{threadAgent(thread)}</span>
              {thread.snoozedUntil !== null ? <span>Until {formatTime(thread.snoozedUntil)}</span> : null}
            </span>
            {excerpt ? <span className="thread-list__excerpt">{excerpt}</span> : null}
          </button>
          <IconButton
            label={`Actions for ${title}`}
            aria-expanded={showsActions}
            onClick={() => setActionsFor(showsActions ? null : thread.id)}
          >
            <CaretDownIcon size={12} />
          </IconButton>
        </div>
        {showsActions ? (
          <ThreadActions
            thread={thread}
            section={section}
            sideBusy={hasBusySide(state, thread)}
            childBusy={hasBusyChild(state, thread)}
            pinnedOrder={pinnedOrder}
            manager={manager}
            onCopy={onCopy}
            onDone={() => setActionsFor(null)}
          />
        ) : null}
      </li>
    )
  }

  return (
    <nav className="thread-list" aria-label="Threads" {...{ [REGION]: 'threads' }}>
      <div className="thread-list__top">
        <SearchField
          label="Search threads"
          placeholder="Search threads"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <IconButton
          label="New thread"
          onClick={() => {
            manager.newThread()
            onOpen?.()
          }}
        >
          <PlusIcon size={16} />
        </IconButton>
      </div>
      <div className="thread-list__sections">
        {found.length === 0 ? <p className="thread-list__empty">No threads match.</p> : null}
        {found.map(({ section, rows }) => {
          const open = searching || !collapsed.includes(section)
          return (
            <section key={section} aria-label={section}>
              <button
                type="button"
                className="thread-list__section"
                aria-expanded={open}
                onClick={() =>
                  setCollapsed((current) =>
                    current.includes(section) ? current.filter((entry) => entry !== section) : [...current, section]
                  )
                }
              >
                {open ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
                {section}
              </button>
              {open ? <ul>{rows.map(({ thread, excerpt }) => row(thread, section, excerpt))}</ul> : null}
            </section>
          )
        })}
      </div>
    </nav>
  )
}
