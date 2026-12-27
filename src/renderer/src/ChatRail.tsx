import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { PERMISSION_MODES } from '../../shared/adapters'
import { TOO_MANY_FILES } from '../../shared/chat'
import { TOOL_DISPLAYS, type AgentRunSnapshot, type ChatViewPreferences, type ToolDisplay } from '../../shared/ipc'
import { APP_NAME } from '../../shared/shell'
import type { Thread } from '../../shared/threads'
import { ChatPlan, ChatReasoning, ChatToolGroup, DiffDialog, SubagentTimeline } from './ChatActivity'
import { mentionOf, modeCaution, permissionModeOptions, suggestedModels, type ChatReply } from './chat'
import {
  EMPTY_CHAT,
  type ChatAsk,
  type ChatItem,
  type ChatState,
  type ChatSubagent,
  type ChatText,
  type ChatTool
} from './chatState'
import { TOOL_DISPLAY_LABELS, announcements, callStatus, chatEntries, chatStatus, matches } from './chatView'
import type { ModelChoices } from './modelChoice'
import { fileLinks } from './review/fileLinks'
import type { ReviewTarget } from './review/ReviewPane'
import { canStop, chatState, statusOf, visiblePanes, type SendMode, type ThreadManager, type ThreadsState } from './threads/manager'
import {
  STATUS_LABELS,
  canResumeAtReset,
  canSendDraft,
  commentPlace,
  fileName,
  hasWork,
  isPrompt,
  isReply,
  sideCommand,
  sideName,
  takeReferences,
  threadTitle
} from './threads/model'
import { dragsFiles, droppedFiles, formatTime } from './threads/ThreadList'
import type { LostProject } from './threads/useThreads'
import { Button, Checkbox, Dialog, Field, IconButton, SearchField, Select, dialogJustClosed } from './ui'
import { CaretDownIcon, CopyIcon, FileIcon, XCircleIcon } from './ui/icons/Icon'

function PermissionCard({
  ask,
  answering,
  onAnswer,
  onAlwaysAllow
}: {
  ask: Extract<ChatAsk, { type: 'permission' }>
  answering: boolean
  onAnswer: (ask: ChatAsk, reply: ChatReply) => void
  /** Null when the answer cannot be remembered. */
  onAlwaysAllow: (() => void) | null
}): ReactElement {
  return (
    <section className="chat-rail__ask" aria-label="Permission request">
      <p className="chat-rail__item">
        {ask.subagent ? `The subagent ${ask.subagent}` : 'The agent'} asks to{' '}
        {ask.delegate ? 'start a child thread' : `use ${ask.tool}`}.
      </p>
      <pre className="chat-rail__detail">{ask.detail}</pre>
      <div className="chat-rail__actions">
        <Button size="small" disabled={answering} onClick={() => onAnswer(ask, { decision: 'allow' })}>
          Allow
        </Button>
        {onAlwaysAllow ? (
          <Button size="small" kind="secondary" disabled={answering} onClick={onAlwaysAllow}>
            Always allow in this project
          </Button>
        ) : null}
        <Button
          size="small"
          kind="secondary"
          disabled={answering}
          onClick={() => onAnswer(ask, { decision: 'deny' })}
        >
          Deny
        </Button>
      </div>
    </section>
  )
}

function QuestionCard({
  ask,
  chat,
  onAnswer,
  onPickFiles,
  onDropFile
}: {
  ask: Extract<ChatAsk, { type: 'question' }>
  chat: ChatState
  onAnswer: (ask: ChatAsk, reply: ChatReply) => void
  onPickFiles: (ask: ChatAsk) => void
  onDropFile: (ask: ChatAsk, path: string) => void
}): ReactElement {
  const [text, setText] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  /** An answer is on its way to the host, so the card takes no second one. */
  const answering = chat.answering.includes(ask.requestId)
  const files = chat.files[ask.requestId] ?? []
  const chosen = (ask.options ?? []).map((option) => option.label).filter((label) => picked.includes(label))
  const answer = chosen.length > 0 ? [...chosen, text.trim()].filter(Boolean).join(', ') : text
  const ready = !answering && (ask.optional === true || answer.trim().length > 0 || files.length > 0)
  const submit = (value: string): void => onAnswer(ask, { answer: value, ...(files.length > 0 ? { files } : {}) })
  return (
    <section className="chat-rail__ask" aria-label="Question from the agent">
      <p className="chat-rail__item">{ask.prompt}</p>
      {ask.options?.length ? (
        <div className="chat-rail__actions">
          {ask.options.map((option) =>
            ask.multiSelect ? (
              <Checkbox
                key={option.label}
                disabled={answering}
                checked={picked.includes(option.label)}
                onChange={(event) => {
                  const { checked } = event.target
                  setPicked((current) =>
                    checked ? [...current, option.label] : current.filter((label) => label !== option.label)
                  )
                }}
              >
                <span title={option.description || undefined}>{option.label}</span>
              </Checkbox>
            ) : (
              <Button
                key={option.label}
                size="small"
                kind="secondary"
                title={option.description || undefined}
                disabled={answering}
                onClick={() => submit(option.label)}
              >
                {option.label}
              </Button>
            )
          )}
        </div>
      ) : null}
      {files.length > 0 ? (
        <ul className="chat-rail__files" aria-label="Attached files">
          {files.map((path) => (
            <li key={path}>
              <span title={path}>{fileName(path)}</span>
              <Button
                size="small"
                kind="ghost"
                disabled={answering}
                aria-label={`Remove ${fileName(path)}`}
                onClick={() => onDropFile(ask, path)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {chat.tooManyFiles === ask.requestId ? (
        <p className="chat-rail__item chat-rail__item--error" role="alert">
          {TOO_MANY_FILES}
        </p>
      ) : null}
      <form
        className="chat-rail__form"
        onSubmit={(event) => {
          event.preventDefault()
          if (ready) {
            submit(answer)
          }
        }}
      >
        <Field
          label={ask.optional ? 'Your answer (optional)' : 'Your answer'}
          type={ask.secret ? 'password' : 'text'}
          autoComplete="off"
          disabled={answering}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        {ask.files ? (
          <Button size="small" kind="secondary" disabled={answering} onClick={() => onPickFiles(ask)}>
            Attach files
          </Button>
        ) : null}
        <Button type="submit" size="small" disabled={!ready}>
          Answer
        </Button>
      </form>
    </section>
  )
}

/** A file, a thread or a passage that goes with a message. */
function Chip({ children, title, onRemove }: { children: string; title?: string; onRemove?: () => void }): ReactElement {
  return (
    <span className="chat-rail__chip" title={title}>
      <span className="chat-rail__chip-label">{children}</span>
      {onRemove ? (
        <button type="button" aria-label={`Remove ${children}`} onClick={onRemove}>
          <XCircleIcon size={12} />
        </button>
      ) : null}
    </span>
  )
}

/** Asks before the thread goes back, because the later messages are gone then. */
function RewindDialog({
  canRevert,
  mustRevert,
  plainCopy,
  onRewind,
  onClose
}: {
  canRevert: boolean
  /** An earlier try did not finish, and the host refuses to go back without the files until one works. */
  mustRevert: boolean
  /** The run works in a copied folder, where no file counts as ignored. */
  plainCopy: boolean
  onRewind: (revertFiles: boolean) => void
  onClose: () => void
}): ReactElement {
  const [revertFiles, setRevertFiles] = useState(mustRevert)
  return (
    <Dialog
      open
      title="Edit from here"
      description="This message and everything after it leave the thread. The message goes back to the message field, so you can change it and send it again."
      kind="form"
      confirmLabel="Go back"
      onConfirm={() => onRewind(revertFiles && canRevert)}
      onOpenChange={onClose}
    >
      <Checkbox
        checked={revertFiles && canRevert}
        disabled={!canRevert}
        onChange={(event) => setRevertFiles(event.target.checked)}
      >
        Also put the files back as they were before this message
      </Checkbox>
      <p className="chat-rail__weak">
        {canRevert
          ? `This also undoes your own edits since then. Newer files are deleted, even if ${
              plainCopy
                ? '.gitignore ignores them, and ignored files such as .env.local are put back too.'
                : 'a rule added to .gitignore since then ignores them. Files that the earlier rules ignore stay as they are.'
            } Tool folders such as node_modules stay as they are. Carbonide changes only the isolated copy, not the open project.`
          : 'The files from before this message are not available, so the files stay as they are.'}
      </p>
    </Dialog>
  )
}

function ChatTranscript({
  thread,
  chat,
  manager,
  display,
  onDisplayChange,
  runs,
  onReview,
  onFilesPutBack
}: {
  thread: Thread | null
  chat: ChatState
  /** Null when the thread can only be read. */
  manager: ThreadManager | null
  display: ToolDisplay
  onDisplayChange: (display: ToolDisplay) => void
  runs: AgentRunSnapshot[]
  onReview: ((target: ReviewTarget) => void) | undefined
  onFilesPutBack: ((runId: string) => void) | undefined
}): ReactElement {
  const { items, asks, answering, status } = chat
  /** The index of the message that the user wants to go back to. */
  const [rewindIndex, setRewindIndex] = useState<number | null>(null)
  const rewindItem = rewindIndex === null ? undefined : items[rewindIndex]
  /** The run still has the files from before the message, and nobody accepted or discarded it. */
  const checkpointRun = (item: ChatItem): AgentRunSnapshot | undefined =>
    isPrompt(item) && item.checkpoint !== undefined
      ? runs.find((run) => run.id === item.checkpoint?.runId && !run.settled)
      : undefined
  const hasCheckpoint = (item: ChatItem): boolean => checkpointRun(item) !== undefined
  const [query, setQuery] = useState('')
  const [position, setPosition] = useState(0)
  /** The call whose diff is open. */
  const [diffCall, setDiffCall] = useState<ChatTool | null>(null)
  const log = useRef<HTMLDivElement>(null)
  const found = items.flatMap((item, index) => (matches(item, query) ? [index] : []))
  const current = found.length > 0 ? found[position % found.length] : undefined
  const isSide = thread?.parentId != null

  useEffect(() => {
    if (current !== undefined) {
      log.current?.querySelector('.is-current')?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [current])

  const subagentName = (id: string): string => {
    const subagent = items.find((item) => item.kind === 'subagent' && item.id === id)
    return subagent?.kind === 'subagent' ? subagent.text : 'a subagent'
  }

  const withThread = (run: (manager: ThreadManager, id: string) => void): void => {
    if (manager && thread) {
      run(manager, thread.id)
    }
  }
  const onAnswer = (ask: ChatAsk, reply: ChatReply): void => withThread((to, id) => to.answer(id, ask, reply))

  const renderText = (item: ChatText, index: number): ReactElement => {
    if (item.kind === 'plan') {
      return <ChatPlan text={item.text} onCite={(text) => withThread((to, id) => to.cite(id, text))} />
    }
    if (item.kind === 'reasoning') {
      const streams = status !== 'idle' && index === items.length - 1
      return <ChatReasoning text={item.text} active={streams || matches(item, query)} />
    }
    return (
      <>
        {item.kind === 'side' ? (
          <span className="chat-rail__source">{`From a ${sideName(item).toLowerCase()}`}</span>
        ) : null}
        <p
          className={`chat-rail__item chat-rail__item--${item.kind}`}
          {...(isPrompt(item) ? { 'data-turn': '', tabIndex: -1 } : {})}
        >
          {item.kind === 'agent' && onReview
            ? fileLinks(item.text).map((part, at) =>
                typeof part === 'string' ? (
                  part
                ) : (
                  <button
                    key={at}
                    type="button"
                    className="chat-rail__file-link"
                    title={part.line === null ? part.path : `${part.path}, line ${part.line}`}
                    onClick={() => onReview({ file: { path: part.path, line: part.line } })}
                  >
                    {part.label}
                  </button>
                )
              )
            : item.text}
        </p>
        {item.files?.length || item.threads?.length ? (
          <div className="chat-rail__chips">
            {item.files?.map((path) => (
              <Chip key={path} title={path}>
                {fileName(path)}
              </Chip>
            ))}
            {item.threads?.map((link) => (
              <Button key={link.id} size="small" kind="ghost" onClick={() => manager?.open(link.id)}>
                {`Thread: ${link.title}`}
              </Button>
            ))}
          </div>
        ) : null}
      </>
    )
  }

  return (
    <>
      {isSide ? null : (
        <div className="chat-rail__tools">
          <SearchField
            label="Find in chat"
            placeholder="Find in chat"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setPosition(0)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && found.length > 0) {
                setPosition((position + (event.shiftKey ? found.length - 1 : 1)) % found.length)
              } else if (event.key === 'Escape') {
                setQuery('')
              }
            }}
          />
          {query.trim() ? (
            <span className="chat-rail__weak">
              {found.length === 0 ? 'No matches' : `${(position % found.length) + 1} of ${found.length}`}
            </span>
          ) : null}
          <Select
            label="Tool calls"
            value={display}
            options={TOOL_DISPLAYS.map((value) => ({ value, label: TOOL_DISPLAY_LABELS[value] }))}
            onValueChange={(value) => onDisplayChange(value as ToolDisplay)}
          />
        </div>
      )}
      {/* The status region says what matters, so the text does not interrupt a screen reader while it streams. */}
      <div
        ref={log}
        className="chat-rail__transcript"
        role="log"
        aria-label={isSide ? (thread.delegated ? 'Child conversation' : 'Side conversation') : 'Conversation'}
        aria-live="off"
      >
        {chatEntries(items, display, query).map((entry) => {
          const indexes = entry.kind === 'group' ? entry.calls.map(({ index }) => index) : [entry.index]
          const isCurrent = current !== undefined && indexes.includes(current)
          const canFork =
            manager !== null &&
            entry.kind === 'item' &&
            (entry.item.kind === 'agent' || entry.item.kind === 'plan') &&
            // The last reply is not complete while the turn runs.
            (status === 'idle' || entry.index < items.length - 1)
          const prompt = entry.kind === 'item' && isPrompt(entry.item) ? entry.item : null
          const { checkpoint } = prompt && hasCheckpoint(prompt) ? prompt : {}
          return (
            <div key={entry.index} className={isCurrent ? 'chat-rail__entry is-current' : 'chat-rail__entry'}>
              {entry.kind === 'group' ? (
                <ChatToolGroup
                  group={entry}
                  subagentName={subagentName}
                  query={query}
                  onOpenDiff={setDiffCall}
                  onOpenSubagent={
                    manager && thread ? (subagentId) => manager.openSubagent(thread.id, subagentId) : undefined
                  }
                />
              ) : (
                renderText(entry.item, entry.index)
              )}
              {canFork ? (
                <Button
                  size="small"
                  kind="ghost"
                  className="chat-rail__fork"
                  onClick={() => withThread((to, id) => to.fork(id, entry.index))}
                >
                  Fork from here
                </Button>
              ) : null}
              {prompt && manager && (status === 'idle' || (checkpoint && onReview)) ? (
                <div className="chat-rail__actions">
                  {checkpoint && onReview ? (
                    <Button
                      size="small"
                      kind="ghost"
                      onClick={() => onReview({ runId: checkpoint.runId, checkpointId: checkpoint.id })}
                    >
                      View changes
                    </Button>
                  ) : null}
                  {status === 'idle' ? (
                    <Button size="small" kind="ghost" onClick={() => setRewindIndex(entry.index)}>
                      Edit from here
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        })}
        {asks.map((ask) =>
          ask.type === 'permission' ? (
            <PermissionCard
              key={ask.requestId}
              ask={ask}
              answering={answering.includes(ask.requestId)}
              onAnswer={onAnswer}
              onAlwaysAllow={ask.delegate && manager?.canAllowDelegates() ? () => manager.allowDelegates() : null}
            />
          ) : (
            <QuestionCard
              key={ask.requestId}
              ask={ask}
              chat={chat}
              onAnswer={onAnswer}
              onPickFiles={(question) => withThread((to, id) => to.pickAnswerFiles(id, question))}
              onDropFile={(question, path) => withThread((to, id) => to.dropAnswerFile(id, question, path))}
            />
          )
        )}
      </div>
      {diffCall ? <DiffDialog tool={diffCall} onClose={() => setDiffCall(null)} /> : null}
      {rewindItem && rewindIndex !== null && status === 'idle' ? (
        <RewindDialog
          canRevert={hasCheckpoint(rewindItem)}
          mustRevert={checkpointRun(rewindItem)?.restoreUnfinished === true}
          plainCopy={checkpointRun(rewindItem)?.isolation === 'copy'}
          onRewind={(revertFiles) =>
            withThread(async (to, id) => {
              const run = checkpointRun(rewindItem)
              if ((await to.rewind(id, rewindIndex, revertFiles)) && revertFiles && run) {
                onFilesPutBack?.(run.id)
              }
            })
          }
          onClose={() => setRewindIndex(null)}
        />
      ) : null}
    </>
  )
}

/** Moves what is open next to a thread to the place of the thread, and back. */
function PlaceButton({ wide, manager }: { wide: boolean; manager: ThreadManager }): ReactElement {
  return (
    <Button size="small" kind="ghost" onClick={() => manager.setWide(!wide)}>
      {wide ? 'Open beside' : 'Open in main view'}
    </Button>
  )
}

/** A subagent of a turn. It takes no messages, because only the agent that started it can talk to it. */
export function SubagentPane({
  subagent,
  thread,
  waitsFor,
  manager,
  wide,
  lead,
  children
}: {
  subagent: ChatSubagent
  thread: Thread
  /** What the thread needs from the user. Null when it needs nothing, or when its requests are on screen. */
  waitsFor: 'approval' | 'input' | null
  manager: ThreadManager | null
  wide: boolean
  lead?: ReactNode
  children?: ReactNode
}): ReactElement {
  const [diffCall, setDiffCall] = useState<ChatTool | null>(null)
  return (
    <div className={wide ? 'chat-pane' : 'chat-pane chat-pane--side'} role="region" aria-label="Subagent">
      <div className="chat-pane__top">
        {lead}
        <div className="product-shell__chat-tab">{`Subagent: ${subagent.text}`}</div>
        {manager ? (
          <>
            <PlaceButton wide={wide} manager={manager} />
            <IconButton label="Close subagent" onClick={() => manager.closeSubagent()}>
              <XCircleIcon size={16} />
            </IconButton>
          </>
        ) : null}
      </div>
      <div className="product-shell__chat-body">
        <SubagentTimeline subagent={subagent} onOpenDiff={setDiffCall} />
        {children}
      </div>
      {waitsFor && manager ? (
        <div className="chat-rail__actions chat-pane__extra">
          <span className="chat-rail__item">
            {waitsFor === 'approval' ? 'The thread waits for your approval.' : 'The thread waits for your answer.'}
          </span>
          <Button size="small" onClick={() => manager.open(thread.id)}>
            Go to thread
          </Button>
        </div>
      ) : null}
      <p className="chat-rail__weak chat-pane__note">
        {`${callStatus(subagent)}. A subagent takes no messages. Write to "${threadTitle(thread)}" instead.`}
      </p>
      {diffCall ? <DiffDialog tool={diffCall} onClose={() => setDiffCall(null)} /> : null}
    </div>
  )
}

function LostNotice({ lost }: { lost: LostProject }): ReactElement {
  return (
    <div className="chat-rail__recovery">
      <p className="chat-rail__item chat-rail__item--error" role="alert">
        The project of this chat is no longer open. If its folder is missing, put it back, then retry.
        {lost.error ? ` ${lost.error}` : ''}
      </p>
      <Button size="small" kind="secondary" onClick={lost.retry}>
        Retry
      </Button>
    </div>
  )
}

/** What to do about a turn that ended early, or that reached a usage limit. */
function ChatRecovery({
  thread,
  chat,
  manager,
  models
}: {
  thread: Thread
  chat: ChatState
  manager: ThreadManager
  models?: ModelChoices
}): ReactElement | null {
  const { limit, id, items } = thread
  if (thread.running || !(limit || chat.recovery)) {
    return null
  }
  // The prompt of a turn that never began can always be sent again. To go on, the agent must resume the conversation.
  const possible = !hasWork(items.slice(items.findLastIndex(isPrompt))) || manager.agentOf(id)?.resume !== false
  const blocked = manager.modeOf(id) === null || models?.blocked === true
  const goOn = (label: string): ReactElement | null =>
    possible ? (
      <Button size="small" kind="secondary" disabled={blocked} onClick={() => manager.resume(id, models?.choice)}>
        {label}
      </Button>
    ) : null
  if (!limit) {
    return possible ? (
      <div className="chat-rail__recovery">{goOn(chat.unsent.length > 0 ? 'Send reply again' : 'Retry')}</div>
    ) : null
  }
  const { resetsAt, resume } = limit
  const waits = resetsAt !== null && resetsAt > Date.now()
  return (
    <section className="chat-rail__ask" aria-label="Usage limit">
      <p className="chat-rail__item">
        {resetsAt === null
          ? 'The usage limit of this agent is reached. The agent did not say when it resets.'
          : waits
            ? `The usage limit of this agent is reached. It resets on ${formatTime(resetsAt)}.`
            : 'The usage limit of this agent has reset.'}
        {waits && resume ? ' The thread goes on then, if Carbonide is open.' : ''}
      </p>
      <div className="chat-rail__actions">
        {goOn('Resume')}
        {waits ? (
          <>
            {/* Another provider has limits of its own, so this reset says nothing about it. */}
            {canResumeAtReset(thread) && (possible || resume) ? (
              <Button size="small" kind="secondary" onClick={() => manager.setResumeAtReset(id, !resume)}>
                {resume ? 'Do not resume at reset' : 'Resume at reset'}
              </Button>
            ) : null}
            <Button size="small" kind="secondary" onClick={() => manager.snooze(id, resetsAt)}>
              Snooze until reset
            </Button>
          </>
        ) : null}
      </div>
    </section>
  )
}

const TEXT_INPUT =
  'textarea, select, [contenteditable]:not([contenteditable="false"]), input:not([type="checkbox"]):not([type="radio"]):not([type="button"])'

/** Escape stops the turn, unless it could mean something else where the focus is. Null while there is nothing to stop. */
export function useEscapeToStop(stop: (() => void) | null): void {
  const latest = useRef(stop)
  latest.current = stop
  const running = stop !== null
  useEffect(() => {
    if (!running) {
      return
    }
    const onKey = (event: KeyboardEvent): void => {
      const typing = document.activeElement?.closest(TEXT_INPUT)
      const forDialog = document.querySelector('[aria-modal="true"]') !== null || dialogJustClosed()
      // A held key repeats, also after it closed a dialog.
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || typing || forDialog) {
        return
      }
      event.preventDefault()
      latest.current?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [running])
}

/** The most models that the message field suggests at once. */
const MAX_SUGGESTED = 8

function ChatInput({
  thread,
  chat,
  childRuns,
  manager,
  models,
  pathOf
}: {
  /** A child thread still works after the turn that started it, and can be stopped. */
  childRuns: boolean
  thread: Thread | null
  chat: ChatState
  /** Null when the thread can only be read. */
  manager: ThreadManager | null
  /** Absent in a side chat, which keeps the model it started with. */
  models?: ModelChoices
  pathOf: (file: File) => string | null
}): ReactElement {
  const { status, asks, answering } = chat
  const enabled = thread !== null && manager !== null
  const draft = thread?.draft
  const isSide = thread?.parentId != null
  const side = thread?.delegated ? 'Child' : 'Side'
  const text = draft?.text ?? ''
  const citations = draft?.citations ?? []
  const comments = draft?.comments ?? []
  const isSideQuestion = sideCommand(text) !== null
  const agent = enabled ? manager.agentOf(thread.id) : null
  const mode = enabled ? manager.modeOf(thread.id) : null
  const caution = agent ? modeCaution(agent, mode) : null
  const written = enabled && text.trim().length > 0
  // A side question does not wait for the turn.
  const canSend = enabled && canSendDraft(thread.draft) &&mode !== null && !models?.blocked && (status === 'idle' || isSideQuestion)
  /** The request that the message declines. */
  const approval =
    status === 'running' && !isSideQuestion ? asks.find((ask) => ask.type === 'permission') : undefined
  const canDecline = written && approval !== undefined && !answering.includes(approval.requestId)
  const targets = models?.choice ? [models.choice, ...models.extras] : []
  // Only a thread of the list can delegate.
  const suggested =
    enabled && !isSide && !thread.delegated && !isSideQuestion
      ? suggestedModels(text, manager.getState().target.models ?? []).slice(0, MAX_SUGGESTED)
      : []

  const send = (sendMode: SendMode): void => {
    if (canSend) {
      manager.send(thread.id, sendMode, targets)
      // A side question goes to one model only, so the others still wait for the next message.
      if (!isSideQuestion) {
        models?.setExtras([])
      }
    }
  }

  return (
    <form
      className="chat-rail__composer"
      onSubmit={(event) => {
        event.preventDefault()
        if (canDecline) {
          manager?.answer(thread.id, approval, { decision: 'deny', feedback: text.trim() })
        } else {
          send('stay')
        }
      }}
      onDragOver={(event) => {
        if (enabled && dragsFiles(event)) {
          event.preventDefault()
        }
      }}
      onDrop={(event) => {
        const files = droppedFiles(event, pathOf)
        if (enabled && files.length > 0) {
          event.preventDefault()
          manager.attach(thread.id, files)
        }
      }}
    >
      {citations.length > 0 && thread ? (
        <ul className="chat-rail__files" aria-label="Cited in your message">
          {citations.map((citation, index) => (
            <li key={citation}>
              <blockquote className="chat-rail__citation">{citation}</blockquote>
              <Button
                size="small"
                kind="ghost"
                aria-label="Remove citation"
                onClick={() => manager?.uncite(thread.id, index)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {thread && draft && (draft.quote !== null || draft.files.length + draft.threads.length + comments.length > 0) ? (
        <div className="chat-rail__chips">
          {comments.map((comment, index) => (
            <Chip
              key={index}
              title={`${comment.path}\n${comment.text}`}
              onRemove={() => manager?.uncomment(thread.id, index)}
            >
              {`Comment: ${commentPlace(comment)}`}
            </Chip>
          ))}
          {draft.quote !== null ? (
            <Chip title={draft.quote} onRemove={() => manager?.setDraft(thread.id, { quote: null })}>
              Selected passage
            </Chip>
          ) : null}
          {draft.files.map((path) => (
            <Chip
              key={path}
              title={path}
              onRemove={() => manager?.setDraft(thread.id, { files: draft.files.filter((entry) => entry !== path) })}
            >
              {fileName(path)}
            </Chip>
          ))}
          {draft.threads.map((link) => (
            <Chip
              key={link.id}
              onRemove={() =>
                manager?.setDraft(thread.id, { threads: draft.threads.filter((entry) => entry.id !== link.id) })
              }
            >
              {`Thread: ${link.title}`}
            </Chip>
          ))}
        </div>
      ) : null}
      {suggested.length > 0 && thread ? (
        <div className="chat-rail__actions" role="group" aria-label="Models to delegate to">
          {suggested.map((model) => (
            <Button
              key={mentionOf(model)}
              size="small"
              kind="ghost"
              title={`Delegate to ${model.label}`}
              onClick={(event) => {
                manager?.setDraft(thread.id, { text: text.replace(/@\S*$/, () => `${mentionOf(model)} `) })
                event.currentTarget.form?.querySelector<HTMLInputElement>('.chat-rail__form input')?.focus()
              }}
            >
              {mentionOf(model)}
            </Button>
          ))}
        </div>
      ) : null}
      <div className="chat-rail__form">
        <Field
          label={isSide ? `${side} message` : 'Message'}
          placeholder={
            !enabled
              ? 'Open a project to chat'
              : approval
                ? 'Decline and say what to do instead'
                : 'Ask anything, or /side for a side chat'
          }
          autoComplete="off"
          disabled={!enabled}
          value={text}
          onFocus={() => {
            if (enabled && !agent) {
              manager.findAgent(thread.id)
            }
          }}
          onChange={(event) => thread && manager?.setDraft(thread.id, { text: event.target.value })}
          onPaste={(event) => {
            if (!thread || !draft || !manager) {
              return
            }
            const pasted = takeReferences(event.clipboardData.getData('text/plain'), manager.find)
            if (pasted.threads.length === 0) {
              return
            }
            event.preventDefault()
            const input = event.currentTarget
            const start = input.selectionStart ?? text.length
            const end = input.selectionEnd ?? start
            // The field has a single line and would drop line breaks, so they become spaces, as in a normal paste.
            const line = pasted.text.replace(/\r\n|\r|\n/g, ' ')
            const known = new Set(draft.threads.map((link) => link.id))
            // The new text must be in the field before the cursor is placed, or the cursor would go to its end.
            flushSync(() =>
              manager.setDraft(thread.id, {
                text: text.slice(0, start) + line + text.slice(end),
                threads: [...draft.threads, ...pasted.threads.filter((link) => !known.has(link.id))]
              })
            )
            const cursor = start + line.length
            input.setSelectionRange(cursor, cursor)
          }}
        />
        {approval ? (
          <Button type="submit" size="small" disabled={!canDecline}>
            Decline and send
          </Button>
        ) : null}
        {status === 'idle' ? (
          <Button type="submit" size="small" disabled={!canSend}>
            {targets.length > 1 && !isSideQuestion ? `Send to ${targets.length} threads` : 'Send'}
          </Button>
        ) : (
          <Button
            size="small"
            kind="secondary"
            disabled={status === 'stopping'}
            onClick={() => thread && manager?.stop(thread.id)}
          >
            {status === 'stopping' ? 'Stopping' : 'Stop turn'}
          </Button>
        )}
        {status === 'idle' && childRuns ? (
          <Button size="small" kind="secondary" onClick={() => thread && manager?.stop(thread.id)}>
            Stop child threads
          </Button>
        ) : null}
      </div>
      {enabled && !isSide ? (
        <div className="chat-rail__actions">
          <Button size="small" kind="ghost" disabled={!canSend} onClick={() => send('background')}>
            Send in background
          </Button>
          <Button size="small" kind="ghost" disabled={!canSend} onClick={() => send('next')}>
            Send and go to next
          </Button>
        </div>
      ) : null}
      {enabled && agent ? (
        <Select
          label={`${isSide ? `${side} permissions` : 'Permissions'} for ${agent.label}`}
          disabled={status !== 'idle'}
          value={mode ?? ''}
          placeholder="Choose a permission mode"
          options={permissionModeOptions(agent, manager.modeLimit(thread.id))}
          onValueChange={(value) => {
            const next = PERMISSION_MODES.find((entry) => entry === value)
            if (next) {
              manager.setMode(thread.id, next)
            }
          }}
        />
      ) : null}
      {caution ? <p className="chat-rail__weak">{caution}</p> : null}
    </form>
  )
}

/** Old lines are dropped. A screen reader has read them by then. */
const MAX_ANNOUNCED = 20

/** Says what happens in the threads to a screen reader, and in the window title when the user wants that. */
export function ChatAnnouncer({
  state,
  preferences
}: {
  state: ThreadsState | null
  preferences: ChatViewPreferences
}): ReactElement {
  const { announceMessages, announceSteps, titleStatus } = preferences
  const [lines, setLines] = useState<Array<{ id: number; text: string }>>([])
  const previous = useRef<ThreadsState | null>(null)
  const nextId = useRef(0)

  useEffect(() => {
    const before = previous.current
    previous.current = state
    if (!state) {
      return
    }
    const { main, side } = visiblePanes(state)
    const said = state.threads.flatMap((thread) => {
      const known = before?.threads.find(({ id }) => id === thread.id)
      if (known ? known === thread && before?.live[thread.id] === state.live[thread.id] : !thread.running) {
        // Nothing happened in it, or it was only loaded.
        return []
      }
      const isOpen = thread === main
      const isSide = thread === side
      // A thread that is not on screen can still need the user, but its messages would mix with the ones on screen.
      const wanted = isOpen || isSide ? { announceMessages, announceSteps } : { announceMessages: false, announceSteps: false }
      const texts = announcements(before && known ? chatState(before, known) : EMPTY_CHAT, chatState(state, thread), wanted)
      const name = isOpen ? '' : isSide ? `${sideName(thread)}: ` : `${threadTitle(thread)}: `
      return texts.map((text) => name + text)
    })
    if (said.length > 0) {
      const added = said.map((text) => ({ id: nextId.current++, text }))
      setLines((current) => [...current, ...added].slice(-MAX_ANNOUNCED))
    }
  }, [announceMessages, announceSteps, state])

  const open = state?.threads.find((thread) => thread.id === state.openId)
  const status = titleStatus && state && open ? chatStatus(chatState(state, open)) : null
  useEffect(() => {
    document.title = status ? `${status} · ${APP_NAME}` : APP_NAME
    return () => {
      document.title = APP_NAME
    }
  }, [status])

  return (
    <div className="ui-visually-hidden" role="status" aria-label="Chat status" aria-atomic="false">
      {lines.map(({ id, text }) => (
        <div key={id}>{text}</div>
      ))}
    </div>
  )
}

export type ThreadPaneProps = {
  /** Null while no project is open. Its last threads can then still be read. */
  manager: ThreadManager | null
  state: ThreadsState | null
  /** Null while no project was open yet or its threads are read. */
  thread: Thread | null
  /** Set when the project of the thread is no longer open. */
  lost?: LostProject | null
  /** Absent in a side chat, which keeps the model it started with. */
  models?: ModelChoices
  /** Shown above the message, for the model of the thread. */
  picker?: ReactNode
  display: ToolDisplay
  onDisplayChange: (display: ToolDisplay) => void
  pathOf: (file: File) => string | null
  onCopy: (text: string) => void
  runs: AgentRunSnapshot[]
  /** Opens changes or a file of the thread. Absent when the thread can only be read. */
  onReview?: (threadId: string, target: ReviewTarget) => void
  /** Going back to a message also put the files of its run back. */
  onFilesPutBack?: (runId: string) => void
  /** Shown before the title, for the button that shows or hides the list. */
  lead?: ReactNode
  /** The side chat takes the place of its parent. */
  wide?: boolean
  /** The run reviews of this thread. */
  children?: ReactNode
}

/** One thread: its transcript, what waits for the user, and the message to send next. */
export function ThreadPane({
  manager,
  state,
  thread,
  lost,
  models,
  picker,
  display,
  onDisplayChange,
  pathOf,
  onCopy,
  runs,
  onReview,
  onFilesPutBack,
  lead,
  wide = false,
  children
}: ThreadPaneProps): ReactElement {
  const openReview = thread && onReview ? (target: ReviewTarget) => onReview(thread.id, target) : undefined
  const body = useRef<HTMLDivElement>(null)
  const turn = useRef<{ threadId: string | undefined; element: HTMLElement } | null>(null)
  const [selected, setSelected] = useState<{ threadId: string; text: string } | null>(null)
  // The pane stays when another thread opens, and neither the turn nor the passage belongs to that one.
  const passage = selected && selected.threadId === thread?.id ? selected.text : null
  const chat = thread && state ? chatState(state, thread) : EMPTY_CHAT
  const isSide = thread?.parentId != null
  const hasTurns = chat.items.some((item) => item.kind === 'user')
  const sides = state?.threads.filter((entry) => thread && entry.parentId === thread.id) ?? []

  const goToTurn = (step: 1 | -1): void => {
    const turns = [...(body.current?.querySelectorAll<HTMLElement>('[data-turn]') ?? [])]
    const at = turn.current && turn.current.threadId === thread?.id ? turns.indexOf(turn.current.element) : -1
    // Without a turn to start from, the user is at the end of the transcript.
    const next = turns[at < 0 ? turns.length - 1 : Math.min(turns.length - 1, Math.max(0, at + step))]
    if (next) {
      turn.current = { threadId: thread?.id, element: next }
      next.scrollIntoView?.({ block: 'start' })
      next.focus({ preventScroll: true })
    }
  }

  const readSelection = (): void => {
    const selection = window.getSelection()
    const log = body.current?.querySelector('[role="log"]')
    const text = selection?.toString().trim() ?? ''
    setSelected(thread && text && log?.contains(selection?.anchorNode ?? null) ? { threadId: thread.id, text } : null)
  }

  return (
    <div
      className={isSide && !wide ? 'chat-pane chat-pane--side' : 'chat-pane'}
      role={isSide ? 'region' : undefined}
      aria-label={isSide ? sideName(thread) : undefined}
      onKeyDown={(event) => {
        if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault()
          goToTurn(event.key === 'ArrowUp' ? -1 : 1)
        }
      }}
    >
      <div className="chat-pane__top">
        {lead}
        <div className="product-shell__chat-tab" title={thread?.branch ? `Branch ${thread.branch}` : undefined}>
          {thread ? `${isSide ? `${sideName(thread)}: ` : ''}${threadTitle(thread)}` : 'Start the first graph'}
        </div>
        {hasTurns ? (
          <>
            <IconButton label="Previous turn" onClick={() => goToTurn(-1)}>
              <CaretDownIcon size={12} className="chat-pane__up" />
            </IconButton>
            <IconButton label="Next turn" onClick={() => goToTurn(1)}>
              <CaretDownIcon size={12} />
            </IconButton>
          </>
        ) : null}
        {openReview ? (
          <IconButton label="Open changes and files" onClick={() => openReview({})}>
            <FileIcon size={16} />
          </IconButton>
        ) : null}
        {thread && manager && hasTurns && !isSide ? (
          <IconButton label="Copy thread reference" onClick={() => onCopy(manager.reference(thread.id))}>
            <CopyIcon size={16} />
          </IconButton>
        ) : null}
        {isSide && manager ? (
          <>
            <PlaceButton wide={wide} manager={manager} />
            <IconButton label={`Close ${sideName(thread).toLowerCase()}`} onClick={() => manager.closeSide()}>
              <XCircleIcon size={16} />
            </IconButton>
          </>
        ) : null}
      </div>
      <div className="product-shell__chat-body" ref={body} onMouseUp={readSelection} onKeyUp={readSelection}>
        <ChatTranscript
          // The search and the open parts of the log belong to one thread.
          key={thread?.id ?? 'none'}
          thread={thread}
          chat={chat}
          manager={manager}
          display={display}
          onDisplayChange={onDisplayChange}
          runs={runs}
          onReview={openReview}
          onFilesPutBack={onFilesPutBack}
        />
        {thread && manager ? <ChatRecovery thread={thread} chat={chat} manager={manager} models={models} /> : null}
        {lost ? <LostNotice lost={lost} /> : null}
        {children}
      </div>
      {thread && manager && (passage || sides.length > 0 || isSide) ? (
        <div className="chat-rail__actions chat-pane__extra">
          {passage ? (
            <Button
              size="small"
              kind="secondary"
              // Keeps the selection until the click is handled.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                manager.startSide(thread.id, { quote: passage })
                setSelected(null)
              }}
            >
              Ask in side chat
            </Button>
          ) : null}
          {sides.map((side) => {
            const status = state ? statusOf(state, side) : 'idle'
            return (
              <Button key={side.id} size="small" kind="ghost" onClick={() => manager.open(side.id)}>
                {`${sideName(side)}: ${threadTitle(side)}${status === 'idle' ? '' : ` (${STATUS_LABELS[status]})`}`}
              </Button>
            )
          })}
          {isSide ? (
            <Button
              size="small"
              kind="secondary"
              disabled={chat.status !== 'idle' || !chat.items.some(isReply)}
              onClick={() => manager.addSideResult(thread.id)}
            >
              Add result to thread
            </Button>
          ) : null}
        </div>
      ) : null}
      {picker}
      <ChatInput
        key={thread?.id ?? 'none'}
        thread={thread}
        chat={chat}
        childRuns={thread !== null && state !== null && !thread.running && canStop(state, thread)}
        manager={manager}
        models={models}
        pathOf={pathOf}
      />
    </div>
  )
}
