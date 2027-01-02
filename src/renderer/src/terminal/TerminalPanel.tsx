import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type RefObject } from 'react'
import { Button, Dialog, EmptyState, IconButton, SearchField } from '../ui'
import { CloseIcon, PencilIcon } from '../ui/icons/Icon'
import { SCREEN_CLASS } from './keys'
import type { FindResult, TerminalScreen } from './screen'
import { terminalName, type OpenTerminals, type TerminalEntry } from './useTerminals'

/** Dragging an edge changes the size many times, and the shell writes its prompt again for each one that it gets. */
const FIT_DELAY_MS = 60

function ScreenView({ entry, shown }: { entry: TerminalEntry; shown: boolean }): ReactElement {
  const element = useRef<HTMLDivElement>(null)
  const { screen } = entry

  // The panel gives the keyboard to the screen in a layout effect, and by then the screen has to be on the page.
  useLayoutEffect(() => {
    const around = element.current
    if (!around) {
      return
    }
    screen.attach(around)
    screen.fit()
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new ResizeObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(screen.fit, FIT_DELAY_MS)
    })
    observer.observe(around)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [screen])

  return (
    <div className="terminal-view" role="group" aria-label={`Terminal ${terminalName(entry)}`} hidden={!shown}>
      <div ref={element} className={SCREEN_CLASS} />
    </div>
  )
}

function TerminalFind({
  screen,
  field,
  found,
  onClose
}: {
  screen: TerminalScreen
  /** The panel gives the keyboard to the input in here. */
  field: RefObject<HTMLDivElement | null>
  found: FindResult | null
  onClose: () => void
}): ReactElement {
  const [query, setQuery] = useState('')
  useEffect(() => () => screen.endFind(), [screen])
  const count = found?.count ?? 0

  return (
    <div
      ref={field}
      className="terminal-find chat-find"
      role="search"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
        } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
          event.preventDefault()
          screen.find(query, event.shiftKey ? 'previous' : 'next')
        }
      }}
    >
      <SearchField
        label="Find in terminal"
        placeholder="Find in terminal"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          if (event.target.value) {
            screen.find(event.target.value, 'typing')
          } else {
            screen.endFind()
          }
        }}
      />
      <span className="chat-find__count" role="status">
        {!query ? '' : count === 0 ? 'No matches' : found && found.at >= 0 ? `${found.at + 1} of ${count}` : `${count} matches`}
      </span>
      <Button size="small" kind="ghost" disabled={count === 0} onClick={() => screen.find(query, 'previous')}>
        Previous
      </Button>
      <Button size="small" kind="ghost" disabled={count === 0} onClick={() => screen.find(query, 'next')}>
        Next
      </Button>
      <IconButton label="Close find" onClick={onClose}>
        <CloseIcon size={12} />
      </IconButton>
    </div>
  )
}

function TerminalRow({ entry, terminals }: { entry: TerminalEntry; terminals: OpenTerminals }): ReactElement {
  const [draft, setDraft] = useState<string | null>(null)
  /** What the field started with. The name can follow another program while the field is open. */
  const before = useRef('')
  const button = useRef<HTMLButtonElement>(null)
  const { id, program, ended } = entry
  const name = terminalName(entry)
  const isActive = terminals.active?.id === id
  const edit = (): void => {
    before.current = name
    setDraft(name)
  }
  const finish = (save: boolean): void => {
    // Saving the same text would keep the name of a program after it has ended.
    if (save && draft !== null && draft !== before.current) {
      terminals.rename(id, draft)
    }
    setDraft(null)
  }

  if (draft !== null) {
    return (
      <li className="terminal-list__row">
        <input
          className="terminal-list__name-field"
          aria-label={`New name of ${name}`}
          autoFocus
          value={draft}
          maxLength={60}
          onFocus={(event) => event.target.select()}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => finish(true)}
          onKeyDown={(event) => {
            // An input method uses these keys for the text that it still composes.
            if (!event.nativeEvent.isComposing && (event.key === 'Enter' || event.key === 'Escape')) {
              event.preventDefault()
              finish(event.key === 'Enter')
              // The field is gone after the next render, and the keyboard should stay in the list.
              setTimeout(() => button.current?.focus())
            }
          }}
        />
      </li>
    )
  }
  return (
    <li className={isActive ? 'terminal-list__row terminal-list__row--active' : 'terminal-list__row'}>
      <button
        ref={button}
        type="button"
        className="terminal-list__open"
        aria-current={isActive ? 'true' : undefined}
        title={name}
        onClick={() => terminals.select(id)}
        onDoubleClick={edit}
        onKeyDown={(event) => {
          if (event.key === 'F2') {
            event.preventDefault()
            edit()
          } else if (event.key === 'Delete') {
            event.preventDefault()
            terminals.close(id)
          }
        }}
      >
        <span className={program === null ? 'terminal-list__dot' : 'terminal-list__dot terminal-list__dot--running'} />
        <span className="terminal-list__name">{name}</span>
        {program !== null || ended !== null ? (
          <span className="ui-visually-hidden">{program !== null ? ', running a program' : ', ended'}</span>
        ) : null}
      </button>
      <span className="terminal-list__actions">
        <IconButton label={`Rename ${name}`} onClick={edit}>
          <PencilIcon size={12} />
        </IconButton>
        <IconButton label={`Close ${name}`} onClick={() => terminals.close(id)}>
          <CloseIcon size={12} />
        </IconButton>
      </span>
    </li>
  )
}

/** The terminals of the open project with their list. Hiding it keeps everything in it. */
export function TerminalPanel({
  terminals,
  visible,
  onAddToChat
}: {
  terminals: OpenTerminals
  /** Whether the panel is on screen. */
  visible: boolean
  /** Attaches the text to the next chat message. Without it there is no chat to attach it to. */
  onAddToChat?: (text: string) => void
}): ReactElement {
  const { root, entries, active, problem, starting, closing, pasting, focusAsked } = terminals
  const closingEntry = entries.find(({ id }) => id === closing?.id)
  const lines = pasting?.text.trimEnd().split(/\r\n|\r|\n/) ?? []
  const screen = visible && problem === null ? (active?.screen ?? null) : null

  // Each request counts once, so a terminal that comes to the front by itself does not take the keyboard.
  // The keyboard moves together with the change of the page, so no key is lost between the two.
  const focused = useRef(0)
  useLayoutEffect(() => {
    if (screen && focusAsked > focused.current) {
      focused.current = focusAsked
      screen.focus()
    }
  }, [focusAsked, screen])

  // The search starts again in each terminal. This comes after the screen, because an open search keeps the keyboard.
  const findField = useRef<HTMLDivElement>(null)
  const searchedId = terminals.finding ? active?.id : undefined
  useLayoutEffect(() => {
    if (searchedId !== undefined) {
      findField.current?.querySelector('input')?.focus()
    }
  }, [searchedId, terminals.findAsked])

  const selectionButtons = active?.selected ? (
    <>
      <Button size="small" kind="ghost" onClick={active.screen.copy}>
        Copy
      </Button>
      {onAddToChat ? (
        <Button size="small" kind="ghost" onClick={() => onAddToChat(active.screen.selection())}>
          Add to chat
        </Button>
      ) : null}
    </>
  ) : null

  return (
    <div className="terminal-panel">
      <div className="terminal-panel__screens">
        {entries.map((entry) => (
          <ScreenView key={entry.id} entry={entry} shown={entry === active && problem === null} />
        ))}
        {problem !== null ? (
          <div role="alert" className="terminal-panel__message">
            <EmptyState
              title="The terminal did not start"
              description={problem}
              action={
                <span className="terminal-panel__buttons">
                  <Button kind="primary" disabled={root === null || starting} onClick={() => terminals.start()}>
                    Try again
                  </Button>
                  {active ? (
                    <Button kind="secondary" onClick={terminals.dismissProblem}>
                      Back to {terminalName(active)}
                    </Button>
                  ) : null}
                </span>
              }
            />
          </div>
        ) : entries.length === 0 ? (
          <div className="terminal-panel__message">
            <EmptyState
              title={starting ? 'Starting a terminal' : 'No terminal is open'}
              description={root === null ? 'Open a project to run commands in its folder.' : 'It starts in the project folder.'}
              action={
                root === null || starting ? undefined : (
                  <Button kind="secondary" onClick={() => terminals.start()}>
                    Start a terminal
                  </Button>
                )
              }
            />
          </div>
        ) : active && active.ended !== null ? (
          <div className="terminal-panel__bar">
            <span role="alert">The shell ended with code {active.ended}.</span>
            {selectionButtons}
            <Button
              size="small"
              kind="secondary"
              disabled={root === null || starting}
              onClick={() => terminals.start(active)}
            >
              Start again
            </Button>
          </div>
        ) : selectionButtons ? (
          <div className="terminal-panel__bar" role="toolbar" aria-label="Selected output">
            {selectionButtons}
          </div>
        ) : null}
        {terminals.finding && active ? (
          <TerminalFind
            key={active.id}
            screen={active.screen}
            field={findField}
            found={terminals.found}
            onClose={() => {
              terminals.setFinding(false)
              active.screen.focus()
            }}
          />
        ) : null}
      </div>
      {entries.length > 0 ? (
        <ul className="terminal-list" aria-label="Terminals">
          {entries.map((entry) => (
            <TerminalRow key={entry.number} entry={entry} terminals={terminals} />
          ))}
        </ul>
      ) : null}
      <Dialog
        open={closingEntry !== undefined}
        title={`Close ${closingEntry ? terminalName(closingEntry) : 'the terminal'}?`}
        description={`Still running: ${closing?.programs.join(', ')}. Closing the terminal stops it with everything it started.`}
        confirmLabel="Stop and close"
        onCancel={() => terminals.answerClose(false)}
        onConfirm={() => terminals.answerClose(true)}
      />
      <Dialog
        open={pasting !== null}
        kind="form"
        title={`Paste ${lines.length} lines?`}
        description="The shell can run each line as a command right away."
        confirmLabel="Paste"
        onCancel={() => terminals.answerPaste(false)}
        onConfirm={() => terminals.answerPaste(true)}
      >
        <pre className="terminal-panel__pasted">{pasting?.text}</pre>
      </Dialog>
    </div>
  )
}
