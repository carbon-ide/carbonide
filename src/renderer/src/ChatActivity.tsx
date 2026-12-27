import { useId, useState, type ReactElement, type ReactNode } from 'react'
import type { ThreadVisual } from '../../shared/threads'
import type { ChatSubagent, ChatTool } from './chatState'
import { callStatus, chatEntries, groupSummary, matches, type ChatEntry } from './chatView'
import { ReplyText } from './ReplyText'
import { LOST_PAGE, SandboxFrame } from './SandboxFrame'
import { Button, Dialog } from './ui'
import { CaretDownIcon, CaretRightIcon } from './ui/icons/Icon'

type Group = Extract<ChatEntry, { kind: 'group' }>

/**
 * Opens by itself while `active`, until the user opens or closes it. Each search that matches inside opens it too, and
 * what the user chose before counts again after the search.
 */
export function Disclosure({
  title,
  active,
  found,
  className = '',
  children
}: {
  title: ReactNode
  active: boolean
  /** The search that matches something inside, or null. */
  found: string | null
  className?: string
  children: ReactNode
}): ReactElement {
  const id = useId()
  const [chosen, setChosen] = useState<boolean | null>(null)
  const [chosenInSearch, setChosenInSearch] = useState<{ found: string; open: boolean } | null>(null)
  if (chosenInSearch && chosenInSearch.found !== found) {
    setChosenInSearch(null)
  }
  const open = found === null ? (chosen ?? active) : (chosenInSearch?.open ?? true)
  return (
    <div className={`chat-rail__disclosure ${className}`.trim()}>
      <button
        type="button"
        className="chat-rail__toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => (found === null ? setChosen(!open) : setChosenInSearch({ found, open: !open }))}
      >
        {open ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
        <span className="chat-rail__toggle-text">{title}</span>
      </button>
      <div id={id} className="chat-rail__disclosed" hidden={!open}>
        {open ? children : null}
      </div>
    </div>
  )
}

/** Belongs outside the call, which can close or move into a group while the user reads the diff. */
export function DiffDialog({ tool, onClose }: { tool: ChatTool; onClose: () => void }): ReactElement {
  return (
    <Dialog
      open
      title="File change"
      description={tool.target ?? undefined}
      kind="form"
      className="chat-rail__diff-dialog"
      confirmLabel="Done"
      cancelLabel="Close"
      onOpenChange={onClose}
    >
      <pre className="chat-rail__detail chat-rail__diff" tabIndex={0} aria-label="Diff">
        {(tool.diff ?? '').split('\n').map((line, index) => {
          const added = line.startsWith('+') && !line.startsWith('+++')
          const removed = line.startsWith('-') && !line.startsWith('---')
          return (
            <span key={index} className={added ? 'is-added' : removed ? 'is-removed' : undefined}>
              {`${line}\n`}
            </span>
          )
        })}
      </pre>
    </Dialog>
  )
}

function CallTitle({ call, subagent }: { call: ChatTool | ChatSubagent; subagent: string | null }): ReactElement {
  return (
    <>
      <span>{call.kind === 'tool' ? call.name : 'Subagent'}</span>{' '}
      <code>{call.kind === 'tool' ? call.target : call.text}</code>{' '}
      {subagent ? <span className="chat-rail__weak">by {subagent} </span> : null}
      <span className={`chat-rail__call-status chat-rail__call-status--${call.status}`}>{callStatus(call)}</span>
    </>
  )
}

type CallActions = {
  onOpenDiff: (tool: ChatTool) => void
  /** Shows a subagent in a pane of its own. Absent when the thread can only be read. */
  onOpenSubagent?: (id: string) => void
}

function Call({
  call,
  subagent,
  query,
  onOpenDiff,
  onOpenSubagent
}: CallActions & {
  call: ChatTool | ChatSubagent
  subagent: string | null
  query: string
}): ReactElement {
  const title = <CallTitle call={call} subagent={subagent} />
  const found = matches(call, query) ? query : null
  if (call.kind === 'subagent') {
    return call.items?.length ? (
      <Disclosure title={title} active={false} found={found} className="chat-rail__call">
        <SubagentTimeline subagent={call} query={query} onOpenDiff={onOpenDiff} />
        {onOpenSubagent ? (
          <Button size="small" kind="secondary" onClick={() => onOpenSubagent(call.id)}>
            Open subagent
          </Button>
        ) : null}
      </Disclosure>
    ) : (
      <div className="chat-rail__call">{title}</div>
    )
  }
  if (!(call.output || call.diff)) {
    return <div className="chat-rail__call">{title}</div>
  }
  return (
    <Disclosure title={title} active={call.status === 'running'} found={found} className="chat-rail__call">
      {call.output ? <pre className="chat-rail__detail">{call.output}</pre> : null}
      {call.diff ? (
        <Button size="small" kind="secondary" onClick={() => onOpenDiff(call)}>
          Open diff
        </Button>
      ) : null}
    </Disclosure>
  )
}

export function ChatToolGroup({
  group,
  subagentName,
  query,
  ...actions
}: CallActions & {
  group: Group
  /** Null inside the timeline of a subagent, where every call is its own. */
  subagentName: ((id: string) => string) | null
  query: string
}): ReactElement {
  const calls = group.calls.map(({ index, item }) => ({
    index,
    item,
    // Find looks for the items of the transcript by this, and the items of a subagent have numbers of their own.
    place: subagentName ? index : undefined,
    subagent: subagentName && item.kind === 'tool' && item.subagentId ? subagentName(item.subagentId) : null
  }))
  const [only] = calls
  if (only && calls.length === 1) {
    return (
      <div data-item={only.place}>
        <Call call={only.item} subagent={only.subagent} query={query} {...actions} />
      </div>
    )
  }
  const items = calls.map(({ item }) => item)
  const active = items.some(({ status }) => status === 'running')
  const found = items.some((item) => matches(item, query)) ? query : null
  return (
    <Disclosure title={groupSummary(items)} active={active} found={found} className="chat-rail__group">
      <ul className="chat-rail__calls" aria-label="Tool calls">
        {calls.map(({ index, item, place, subagent }) => (
          <li key={index} data-item={place}>
            <Call call={item} subagent={subagent} query={query} {...actions} />
          </li>
        ))}
      </ul>
    </Disclosure>
  )
}

/** A page that the agent published. Find cannot look into its frame, so the saved text is below it. */
export function ChatVisual({
  visual,
  index,
  found
}: {
  visual: ThreadVisual
  index: number
  found: string | null
}): ReactElement {
  return (
    <figure className="chat-visual">
      <figcaption className="chat-visual__title">{visual.title}</figcaption>
      <SandboxFrame title={visual.title} html={visual.html ?? LOST_PAGE} />
      <Disclosure title="Text of the visual" active={false} found={found}>
        <div data-item={index} className="chat-rail__reasoning">
          {visual.text}
        </div>
      </Disclosure>
    </figure>
  )
}

export function ChatReasoning({
  text,
  index,
  active,
  found
}: {
  text: string
  /** Its place in the transcript. Absent in the timeline of a subagent. */
  index?: number
  active: boolean
  found: string | null
}): ReactElement {
  return (
    <Disclosure title="Reasoning" active={active} found={found}>
      <div data-item={index} className="chat-rail__reasoning">
        {text}
      </div>
    </Disclosure>
  )
}

/** What a subagent did. It is for reading only, because the user talks to the agent that started it. */
export function SubagentTimeline({
  subagent,
  query = '',
  onOpenDiff
}: {
  subagent: ChatSubagent
  query?: string
  onOpenDiff: (tool: ChatTool) => void
}): ReactElement {
  const items = subagent.items ?? []
  return (
    <div className="chat-rail__timeline" role="group" aria-label={`Timeline of ${subagent.text}`}>
      {chatEntries(items, 'all').map((entry) => {
        if (entry.kind === 'group') {
          return (
            <ChatToolGroup key={entry.index} group={entry} subagentName={null} query={query} onOpenDiff={onOpenDiff} />
          )
        }
        const { kind, text } = entry.item
        const streams = subagent.status === 'running' && entry.index === items.length - 1
        return kind === 'reasoning' ? (
          <ChatReasoning
            key={entry.index}
            text={text}
            active={streams}
            found={matches(entry.item, query) ? query : null}
          />
        ) : (
          <p key={entry.index} className="chat-rail__item">
            <ReplyText text={text} />
          </p>
        )
      })}
    </div>
  )
}
