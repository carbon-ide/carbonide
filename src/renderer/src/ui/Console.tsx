import { useMemo, useState, type ReactElement, type ReactNode } from 'react'
import { IconButton } from './IconButton'
import { CloseIcon, CopyIcon, PlayIcon, TerminalIcon, TrashIcon } from './icons/Icon'
import { Tabs, type TabItem } from './Tabs'

export type ConsoleLine = {
  text: string
  tone?: 'command' | 'output'
}

export type ConsoleTab = 'page' | 'terminal' | 'tests' | 'console' | 'problems'

export type ConsoleProps = {
  lines?: ConsoleLine[]
  problems?: ConsoleLine[]
  empty?: boolean
  tab?: ConsoleTab
  defaultTab?: ConsoleTab
  onTabChange?: (tab: ConsoleTab) => void
  onPlay?: () => void
  onCopy?: (text: string) => void
  onClear?: () => void
  /** Shows a button that closes the panel around the console. */
  onClose?: () => void
  emptyLabel?: string
  className?: string
  label?: string
  showPlay?: boolean
  /** Adds the tab about the pages, before all others. */
  page?: ReactNode
  /** Adds the tab of the terminal, with its own buttons. What is in it stays while another tab is shown. */
  terminal?: { panel: ReactNode; actions: ReactNode }
  /** Adds the tab of the tests. Its name shows how many there are, and `alert` stands next to it. */
  tests?: { panel: ReactNode; count: number | null; alert: string | null }
}

const CONSOLE_TABS: TabItem[] = [
  { id: 'console', label: 'Console' },
  { id: 'problems', label: 'Problems' }
]

function linesText(lines: ConsoleLine[]): string {
  return lines.map((line) => line.text).join('\n')
}

export function Console({
  lines = [],
  problems = [],
  empty,
  tab,
  defaultTab = 'console',
  onTabChange,
  onPlay,
  onCopy,
  onClear,
  onClose,
  emptyLabel = 'No output yet.',
  className,
  label = 'Console',
  showPlay = true,
  page,
  terminal,
  tests
}: ConsoleProps): ReactElement {
  const [uncontrolledTab, setUncontrolledTab] = useState<ConsoleTab>(defaultTab)
  const currentTab = tab ?? uncontrolledTab
  const showingTerminal = terminal !== undefined && currentTab === 'terminal'
  const showingTests = tests !== undefined && currentTab === 'tests'
  const showingPage = page !== undefined && currentTab === 'page'
  const showingLines = !showingTerminal && !showingTests && !showingPage
  const showingProblems = currentTab === 'problems'
  const tabs: TabItem[] = [
    ...(page === undefined ? [] : [{ id: 'page', label: 'Page' }]),
    ...(terminal ? [{ id: 'terminal', label: 'Terminal' }] : []),
    ...(tests
      ? [{ id: 'tests', label: tests.count === null ? 'Tests' : `Tests ${tests.count}`, alert: tests.alert ?? undefined }]
      : []),
    ...CONSOLE_TABS
  ]
  const activeLines = showingProblems ? problems : lines
  const isEmpty = empty ?? activeLines.length === 0
  const copyText = useMemo(() => linesText(activeLines), [activeLines])
  const classes = ['ui-console', isEmpty ? 'ui-console--empty' : '', className]
    .filter(Boolean)
    .join(' ')

  function setTab(next: string): void {
    const resolved: ConsoleTab =
      next === 'page' || next === 'problems' || next === 'terminal' || next === 'tests' ? next : 'console'
    if (tab === undefined) {
      setUncontrolledTab(resolved)
    }
    onTabChange?.(resolved)
  }

  async function copy(): Promise<void> {
    if (copyText && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(copyText)
    }
    onCopy?.(copyText)
  }

  let body: ReactNode
  if (isEmpty) {
    body = (
      <div className="ui-console__empty">
        <TerminalIcon size={16} />
        <p className="ui-console__empty-label">{emptyLabel}</p>
      </div>
    )
  } else {
    body = (
      <div className="ui-console__lines">
        {activeLines.map((line, index) => (
          <p
            key={`${line.text}-${index}`}
            className={[
              'ui-console__line',
              line.tone === 'command' ? 'ui-console__line--command' : 'ui-console__line--output'
            ].join(' ')}
          >
            {line.text}
          </p>
        ))}
      </div>
    )
  }

  return (
    <section className={classes} aria-label={label}>
      <div className="ui-console__header">
        <Tabs
          className="ui-console__tabs"
          items={tabs}
          value={currentTab}
          onValueChange={setTab}
          label={`${label} views`}
        />
        <div className="ui-console__actions">
          {showPlay && showingLines ? (
            <IconButton label="Run" onClick={onPlay}>
              <PlayIcon size={16} />
            </IconButton>
          ) : null}
          {showingTerminal ? terminal.actions : null}
          {showingLines ? (
            <>
              <IconButton label="Copy" onClick={() => void copy()}>
                <CopyIcon size={16} />
              </IconButton>
              <IconButton label="Clear" onClick={onClear}>
                <TrashIcon size={16} />
              </IconButton>
            </>
          ) : null}
          {onClose ? (
            <IconButton label="Close bottom panel" onClick={onClose}>
              <CloseIcon size={16} />
            </IconButton>
          ) : null}
        </div>
      </div>
      <div className="ui-console__sash" role="separator" />
      {showingPage ? (
        <div className="ui-console__page" role="tabpanel" aria-label="Page">
          {page}
        </div>
      ) : null}
      {terminal ? (
        <div className="ui-console__terminal" role="tabpanel" aria-label="Terminal" hidden={!showingTerminal}>
          {terminal.panel}
        </div>
      ) : null}
      {tests ? (
        <div className="ui-console__tests" role="tabpanel" aria-label="Tests" hidden={!showingTests}>
          {tests.panel}
        </div>
      ) : null}
      <div className="ui-console__body" hidden={!showingLines}>
        {body}
      </div>
    </section>
  )
}
