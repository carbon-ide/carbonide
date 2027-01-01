import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { TOO_MANY_FILES, describeLeftOut, leftOutName, type FilesApi } from '../../shared/chat'
import {
  DEFAULT_CHAT_SETTINGS,
  TOOL_DISPLAYS,
  type AgentRunSnapshot,
  type ChatSettings,
  type ChatViewPreferences,
  type ToolDisplay
} from '../../shared/ipc'
import { chatKeys, isPressed } from '../../shared/keys'
import { APP_NAME } from '../../shared/shell'
import type { Thread, ThreadLeftOut, ThreadVisual } from '../../shared/threads'
import type { Chat, ChatReply } from './chat'
import { ChatReasoning, ChatToolGroup, ChatVisual, DiffDialog, SubagentTimeline } from './ChatActivity'
import { ChatFind } from './ChatFind'
import { REGION, isBehindDialog } from './ChatKeys'
import {
  EMPTY_CHAT,
  type ChatAsk,
  type ChatItem,
  type ChatMedia,
  type ChatState,
  type ChatSubagent,
  type ChatText,
  type ChatTool
} from './chatState'
import {
  TOOL_DISPLAY_LABELS,
  announcements,
  callStatus,
  chatEntries,
  chatStatus,
  matches,
  permissionText
} from './chatView'
import { CommentForm } from './CommentForm'
import { Composer } from './Composer'
import { filesOf, quoteChip } from './draft'
import { InlineMedia } from './FilePreview'
import { McpAppFrame } from './McpAppFrame'
import type { ModelChoices } from './modelChoice'
import { permissionEffect, permissionKey, permissionTitle, type PermissionAsk } from './permission'
import type { ReviewTarget } from './review/ReviewPane'
import { chatState, statusOf, visiblePanes, type ThreadManager, type ThreadsState } from './threads/manager'
import {
  STATUS_LABELS,
  awaitsResend,
  canResumeAtReset,
  fileName,
  hasWork,
  isPrompt,
  isReply,
  sideName,
  threadTitle
} from './threads/model'
import { formatTime } from './threads/ThreadList'
import type { LostProject } from './threads/useThreads'
import { ReplyText, selectedSource } from './ReplyText'
import { shownMedia } from './transcriptText'
import { UsageDialog } from './UsageDialog'
import { Button, Checkbox, Dialog, Field, IconButton, Select, dialogJustClosed } from './ui'
import { CaretDownIcon, CloseIcon, CopyIcon, FileIcon } from './ui/icons/Icon'
import { hasOwnEscape } from './ui/overlay'

function PermissionCard({
  ask,
  answering,
  onAnswer,
  onAlwaysAllow
}: {
  ask: PermissionAsk
  answering: boolean
  onAnswer: (ask: ChatAsk, reply: ChatReply) => void
  /** Null when the answer cannot be remembered. */
  onAlwaysAllow: (() => void) | null
}): ReactElement {
  const { subject } = ask
  return (
    <section className="chat-rail__ask" aria-label="Permission request">
      <h3 className="chat-rail__ask-title">{permissionTitle(ask)}</h3>
      {/* The title is enough for a command or a file of the agent itself. */}
      {subject && !ask.subagent ? null : <p className="chat-rail__item">{permissionText(ask)}</p>}
      <pre className={`chat-rail__subject${subject?.kind === 'command' ? ' chat-rail__subject--command' : ''}`}>
        {subject ? subject.text : ask.detail}
      </pre>
      {subject?.rest ? (
        // The options of a command can matter as much as the command. The text of an edit can be a whole file.
        <pre className={`chat-rail__detail${subject.kind === 'command' ? ' chat-rail__detail--whole' : ''}`}>
          {subject.rest}
        </pre>
      ) : null}
      <p className="chat-rail__effect">{permissionEffect(ask)}</p>
      <div className="chat-rail__actions">
        <Button
          size="small"
          kind="secondary"
          disabled={answering}
          onClick={() => onAnswer(ask, { decision: 'deny' })}
        >
          Deny
        </Button>
        <span className="chat-rail__allow">
          {onAlwaysAllow ? (
            <Button
              size="small"
              kind="secondary"
              disabled={answering}
              title={
                ask.delegate
                  ? undefined
                  : 'Allows exactly this request in this thread, until you change the permission mode or close Carbonide'
              }
              onClick={onAlwaysAllow}
            >
              {ask.delegate ? 'Always allow in this project' : 'Always allow'}
            </Button>
          ) : null}
          <Button size="small" disabled={answering} onClick={() => onAnswer(ask, { decision: 'allow' })}>
            Allow once
          </Button>
        </span>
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

type PreviewProps = {
  files?: FilesApi
  /** The folders that a relative path in a reply can belong to. */
  bases?: string[]
  onPreview?: (path: string) => void
  /** Opens changes or a file next to the thread. It must stay the same function, or every message renders again. */
  onReview?: (target: ReviewTarget) => void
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
  const [wanted, setWanted] = useState(false)
  const revertFiles = canRevert && (mustRevert || wanted)
  return (
    <Dialog
      open
      title="Edit from here"
      description="This message and everything after it leave the thread. The message goes back to the message field, so you can change it and send it again."
      kind="form"
      confirmLabel="Go back"
      onConfirm={() => onRewind(revertFiles)}
      onOpenChange={onClose}
    >
      <Checkbox
        checked={revertFiles}
        disabled={!canRevert || mustRevert}
        onChange={(event) => setWanted(event.target.checked)}
      >
        Also put the files back as they were before this message
      </Checkbox>
      <p className="chat-rail__weak">
        {canRevert
          ? `This also undoes your own edits since then. Newer files are deleted, even if ${
              plainCopy
                ? '.gitignore ignores them, and ignored files such as .env.local are put back too.'
                : 'a rule added to .gitignore since then ignores them. Files that the earlier rules ignore stay as they are.'
            } Tool folders such as node_modules stay as they are.${
              plainCopy ? '' : ' Commits and staged edits stay too, so tell the agent when it should undo a commit.'
            } Carbonide changes only the isolated copy, not the open project.`
          : 'The files from before this message are not available, so the files stay as they are.'}
      </p>
    </Dialog>
  )
}

/** The text the user selected inside the message, or all of it. */
function selectedIn(element: HTMLElement | null, text: string): string {
  const selection = window.getSelection()
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
  const inside = range && element?.contains(range.commonAncestorContainer)
  return (inside && selection ? selectedSource(selection) : '') || text
}

const TranscriptItem = memo(function TranscriptItem({
  item,
  index,
  files,
  bases = [],
  addChip,
  cite,
  resend,
  openThread,
  fork,
  enabled,
  canSend,
  canFork,
  onPreview,
  onReview
}: PreviewProps & {
  item: ChatText | ChatMedia
  index: number
  addChip: Chat['addChip']
  cite: Chat['cite']
  resend: Chat['resend']
  openThread: Chat['openThread']
  fork: Chat['fork']
  /** False when the thread can only be read. */
  enabled: boolean
  canSend: boolean
  /** The message is complete, so a new thread can go on from it. */
  canFork: boolean
}): ReactElement {
  const [quote, setQuote] = useState<string | null>(null)
  const line = useRef<HTMLParagraphElement>(null)
  if (item.kind === 'media') {
    return <InlineMedia files={files} path={item.text} bases={bases} onPreview={onPreview} />
  }
  const isPlan = item.kind === 'plan'
  const fromAgent = item.kind === 'agent' || isPlan
  const attached = filesOf(item.files, item.attached)
  const message = (
    <>
      {item.kind === 'side' ? (
        <span className="chat-rail__source">{`From a ${sideName(item).toLowerCase()}`}</span>
      ) : null}
      <p
        ref={line}
        data-item={index}
        className={`chat-rail__item chat-rail__item--${item.kind}`}
        {...(isPrompt(item) ? { 'data-turn': '', tabIndex: -1 } : {})}
      >
        {fromAgent ? (
          <ReplyText text={item.text} bases={bases} onPreview={onPreview} onReview={onReview} />
        ) : (
          item.text
        )}
      </p>
      {attached.length > 0 || item.chips?.length || item.threads?.length ? (
        <ul className="chat-composer__chips" aria-label="Sent with the message">
          {attached.map((file) => (
            <li key={file.path} className="chat-chip">
              {file.kind === 'folder' || !onPreview ? (
                <span className="chat-chip__label" title={file.path}>
                  {file.name}
                </span>
              ) : (
                <button
                  type="button"
                  className="chat-chip__label chat-link"
                  title={file.path}
                  onClick={() => onPreview(file.path)}
                >
                  {file.name}
                </button>
              )}
            </li>
          ))}
          {item.chips?.map((chip) => (
            <li key={chip.id} className="chat-chip">
              <span className="chat-chip__label">{chip.label}</span>
            </li>
          ))}
          {item.threads?.map((link) => (
            <li key={link.id} className="chat-chip">
              <button type="button" className="chat-chip__label chat-link" onClick={() => openThread(link.id)}>
                {`Thread: ${link.title}`}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {item.delivery ? (
        <p className="chat-rail__item chat-rail__item--note">It is not known if the agent got this message.</p>
      ) : null}
      {item.delivery === 'unknown' ? (
        <div className="chat-rail__actions">
          <Button size="small" kind="secondary" disabled={!canSend} onClick={() => resend(item)}>
            Send again
          </Button>
        </div>
      ) : null}
      {fromAgent
        ? shownMedia(item.text).map((path) => (
            <InlineMedia key={path} files={files} path={path} bases={bases} onPreview={onPreview} />
          ))
        : null}
      {!fromAgent || !enabled ? null : quote === null ? (
        // A press would clear the selection before the click can read it.
        <div
          className={isPlan ? 'chat-rail__actions' : 'chat-rail__actions chat-rail__quiet'}
          onMouseDown={(event) => event.preventDefault()}
        >
          {isPlan ? (
            <Button
              size="small"
              kind="secondary"
              title="Quotes the selected part of the plan, or all of it, in your next message"
              onClick={() => cite(selectedIn(line.current, item.text))}
            >
              Cite
            </Button>
          ) : null}
          <Button size="small" kind="ghost" onClick={() => setQuote(selectedIn(line.current, item.text))}>
            Quote
          </Button>
          {canFork ? (
            <Button size="small" kind="ghost" onClick={() => fork(index)}>
              Fork from here
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          <blockquote className="chat-rail__quoted">{quote}</blockquote>
          <CommentForm
            label="Comment (optional)"
            confirmLabel="Add quote"
            optional
            onAdd={(comment) => {
              addChip(quoteChip(isPlan ? 'plan' : 'reply', quote, comment))
              setQuote(null)
            }}
            onCancel={() => setQuote(null)}
          />
        </>
      )}
    </>
  )
  return isPlan ? (
    <section className="chat-rail__ask" aria-label="Plan from the agent">
      {message}
    </section>
  ) : (
    <div className="chat-rail__message">{message}</div>
  )
})

export function ChatTranscript({
  chat,
  display = 'all',
  onDisplayChange,
  toolsOpen = false,
  files,
  bases,
  onPreview,
  runs = [],
  onReview,
  findKey = chatKeys(DEFAULT_CHAT_SETTINGS).find
}: PreviewProps & {
  /** The shortcut that opens the search. Null when there is none. */
  findKey?: string | null
  chat: Chat
  display?: ToolDisplay
  onDisplayChange?: (display: ToolDisplay) => void
  /** Shows the search and the choice of tool calls. The shortcut shows the search in any case. */
  toolsOpen?: boolean
  runs?: AgentRunSnapshot[]
}): ReactElement {
  const { enabled, isSide } = chat
  const { items, asks, answering, status } = chat.state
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
  /** How often the user asked for the search since it was closed. Zero when it is closed. */
  const [finding, setFinding] = useState(0)
  /** The call whose diff is open. */
  const [diffCall, setDiffCall] = useState<ChatTool | null>(null)
  const log = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (isSide) {
      // The search is for the main thread, which is on screen too.
      return
    }
    const onKey = (event: globalThis.KeyboardEvent): void => {
      // Behind a dialog, the search would take the focus out of it.
      if (!event.defaultPrevented && !isBehindDialog() && isPressed(event, findKey)) {
        event.preventDefault()
        setFinding((count) => count + 1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [findKey, isSide])

  const closeFind = useCallback(() => {
    setFinding(0)
    setQuery('')
  }, [])

  const subagentName = (id: string): string => {
    const subagent = items.find((item) => item.kind === 'subagent' && item.id === id)
    return subagent?.kind === 'subagent' ? subagent.text : 'a subagent'
  }

  const renderText = (item: ChatText | ChatMedia | ThreadVisual, index: number): ReactElement => {
    if (item.kind === 'visual') {
      return <ChatVisual visual={item} index={index} found={matches(item, query) ? query : null} />
    }
    if (item.kind === 'reasoning') {
      const streams = status !== 'idle' && index === items.length - 1
      return <ChatReasoning text={item.text} index={index} active={streams} found={matches(item, query) ? query : null} />
    }
    return (
      <TranscriptItem
        item={item}
        index={index}
        files={files}
        bases={bases}
        addChip={chat.addChip}
        cite={chat.cite}
        resend={chat.resend}
        openThread={chat.openThread}
        fork={chat.fork}
        enabled={enabled}
        canSend={enabled && (status !== 'idle' || chat.mode !== null)}
        // The last reply is not complete while the turn runs.
        canFork={enabled && (status === 'idle' || index < items.length - 1)}
        onPreview={onPreview}
        onReview={onReview}
      />
    )
  }

  return (
    <>
      {isSide ? null : (
        // Hidden and not gone, so the search can take its mark off the transcript when it closes.
        <div className="chat-rail__tools" hidden={!toolsOpen && finding === 0 && query === ''}>
          <ChatFind
            items={items}
            log={log}
            query={query}
            onQueryChange={setQuery}
            asked={finding}
            onClose={closeFind}
          />
          {toolsOpen ? (
            <Select
              label="Tool calls"
              value={display}
              options={TOOL_DISPLAYS.map((value) => ({ value, label: TOOL_DISPLAY_LABELS[value] }))}
              onValueChange={(value) => onDisplayChange?.(value as ToolDisplay)}
            />
          ) : null}
        </div>
      )}
      {/* The status region says what matters, so the text does not interrupt a screen reader while it streams. */}
      <div
        ref={log}
        className="chat-rail__transcript"
        role="log"
        tabIndex={-1}
        {...{ [REGION]: 'conversation' }}
        aria-label={isSide ? (chat.delegated ? 'Child conversation' : 'Side conversation') : 'Conversation'}
        aria-live="off"
      >
        {chatEntries(items, display, query).map((entry) => {
          const prompt = entry.kind === 'item' && isPrompt(entry.item) ? entry.item : null
          const { checkpoint } = prompt && hasCheckpoint(prompt) ? prompt : {}
          return (
            <div
              key={entry.index}
              className="chat-rail__entry"
              data-items={entry.kind === 'group' ? entry.calls.map(({ index }) => index).join(' ') : entry.index}
            >
              {entry.kind === 'group' ? (
                <ChatToolGroup
                  group={entry}
                  subagentName={subagentName}
                  query={query}
                  onOpenDiff={setDiffCall}
                  onOpenSubagent={enabled ? chat.openSubagent : undefined}
                />
              ) : (
                renderText(entry.item, entry.index)
              )}
              {/* Outside of the group, so a page is there without opening the call, and closing the call keeps it. */}
              {entry.kind === 'group'
                ? entry.calls.map(({ index, item }) =>
                    item.kind === 'tool' && item.app ? (
                      <McpAppFrame
                        key={index}
                        app={item.app}
                        running={enabled && status === 'running'}
                        onAction={chat.useApp}
                        files={files}
                      />
                    ) : null
                  )
                : null}
              {prompt && enabled && (status === 'idle' || (checkpoint && onReview)) ? (
                <div className="chat-rail__actions chat-rail__quiet">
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
              onAnswer={chat.answer}
              onAlwaysAllow={
                ask.delegate ? chat.allowDelegates : permissionKey(ask) === null ? null : () => chat.alwaysAllow(ask)
              }
            />
          ) : (
            <QuestionCard
              key={ask.requestId}
              ask={ask}
              chat={chat.state}
              onAnswer={chat.answer}
              onPickFiles={chat.attach}
              onDropFile={chat.detach}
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
          onRewind={(revertFiles) => void chat.rewind(rewindIndex, revertFiles)}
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
  children
}: {
  subagent: ChatSubagent
  thread: Thread
  /** What the thread needs from the user. Null when it needs nothing, or when its requests are on screen. */
  waitsFor: 'approval' | 'input' | null
  manager: ThreadManager | null
  wide: boolean
  children?: ReactNode
}): ReactElement {
  const [diffCall, setDiffCall] = useState<ChatTool | null>(null)
  return (
    <div
      className={wide ? 'chat-pane' : 'chat-pane chat-pane--side'}
      role="region"
      aria-label="Subagent"
      tabIndex={-1}
      {...{ [REGION]: 'panel' }}
    >
      <div className="chat-pane__top">
        <div className="product-shell__chat-tab">{`Subagent: ${subagent.text}`}</div>
        {manager ? (
          <>
            <PlaceButton wide={wide} manager={manager} />
            <IconButton label="Close subagent" onClick={() => manager.closeSubagent()}>
              <CloseIcon size={16} />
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
  // A message that the agent may have got has its own Send again in the transcript.
  if (thread.running || !(limit || (chat.recovery && !chat.recovery.lost))) {
    return null
  }
  // The prompt of a turn that never began can always be sent again. To go on, the agent must resume the conversation.
  const possible =
    !awaitsResend(thread) &&
    (!hasWork(items.slice(items.findLastIndex(isPrompt))) || manager.agentOf(id)?.resume !== false)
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

/** Added context that the agent did not get, which the user can send with the next message. */
function LeftOutNotice({
  id,
  leftOut,
  waiting,
  manager
}: {
  id: string
  leftOut: ThreadLeftOut[]
  waiting: boolean
  manager: ThreadManager
}): ReactElement {
  return (
    <section className="chat-rail__ask" aria-label="Context that did not fit">
      <p className="chat-rail__item">{describeLeftOut(leftOut)}</p>
      {leftOut.map((entry) => (
        <div key={entry.id}>
          <Checkbox
            checked={entry.send}
            disabled={waiting}
            onChange={(event) => manager.setSendLeftOut(id, entry.id, event.target.checked)}
          >
            {`Send the missing part of ${leftOutName(entry)} with the next message`}
          </Checkbox>
          <details className="chat-rail__more">
            <summary>Show the missing text</summary>
            <pre className="chat-rail__detail" tabIndex={0}>
              {/* The first message of a thread only names it. */}
              {entry.messages
                .slice(entry.thread === null ? 0 : 1)
                .map(({ text }) => text)
                .join('\n\n')}
            </pre>
          </details>
        </div>
      ))}
      <div className="chat-rail__actions">
        <Button size="small" kind="ghost" disabled={waiting} onClick={() => manager.dismissLeftOut(id)}>
          Dismiss
        </Button>
      </div>
    </section>
  )
}

const TEXT_INPUT =
  'textarea, select, [contenteditable]:not([contenteditable="false"]), input:not([type="checkbox"]):not([type="radio"]):not([type="button"])'

/**
 * The shortcut stops the turn. Escape does so only where it cannot mean something else. `stop` is null while there is
 * nothing to stop.
 */
export function useStopKey(stop: (() => void) | null, shortcut: string | null): void {
  const latest = useRef(stop)
  latest.current = stop
  const running = stop !== null
  useEffect(() => {
    if (!running) {
      return
    }
    const onKey = (event: KeyboardEvent): void => {
      const isEscape = event.key === 'Escape'
      const pressed = shortcut === 'Escape' ? isEscape : isPressed(event, shortcut)
      const typing = isEscape && document.activeElement?.closest(TEXT_INPUT)
      // Another shortcut means nothing else on the map, so it works there too.
      const onMap = shortcut === 'Escape' && hasOwnEscape(document.activeElement)
      const forDialog = isBehindDialog() || (isEscape && dialogJustClosed())
      // A held key repeats, also after it closed a dialog.
      if (!pressed || event.repeat || event.defaultPrevented || typing || onMap || forDialog) {
        return
      }
      event.preventDefault()
      latest.current?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [running, shortcut])
}

/** Old lines are dropped. A screen reader has read them by then. */
const MAX_ANNOUNCED = 20

/** The status of the open thread for the title of the window. Null when there is none, or when the user does not want it. */
export function titleStatusOf(state: ThreadsState | null, { titleStatus }: ChatViewPreferences): string | null {
  const open = state?.threads.find((thread) => thread.id === state.openId)
  return titleStatus && state && open ? chatStatus(chatState(state, open)) : null
}

/** Says what happens in the threads to a screen reader, and in the window title when the user wants that. */
export function ChatAnnouncer({
  state,
  preferences
}: {
  state: ThreadsState | null
  preferences: ChatViewPreferences
}): ReactElement {
  const { announceMessages, announceSteps } = preferences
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

  // The taskbar and the window switcher show this title. The page draws the title bar, which has the status too.
  const status = titleStatusOf(state, preferences)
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
  /** What the user can do in this thread. */
  chat: Chat
  /** Set when the project of the thread is no longer open. */
  lost?: LostProject | null
  /** Absent in a side chat, which keeps the model it started with. */
  models?: ModelChoices
  /** The open project, whose agents can be chosen for the thread. */
  pickerRoot?: string | null
  /** Shows what the message field offers less often. */
  optionsOpen: boolean
  onToggleOptions: () => void
  display: ToolDisplay
  onDisplayChange: (display: ToolDisplay) => void
  /** How the composer works. */
  composer: ChatSettings
  files?: FilesApi
  /** Where the agent of the thread works. Null while it has no copy of the project. */
  folder: string | null
  /** `bases` are the folders that a relative path can belong to. */
  onPreview: (path: string, bases: string[], threadId: string | undefined) => void
  onCopy: (text: string) => void
  runs: AgentRunSnapshot[]
  /** Opens changes or a file of the thread. Absent when the thread can only be read. */
  onReview?: (threadId: string, target: ReviewTarget) => void
  /** The side chat takes the place of its parent. */
  wide?: boolean
  /** The tab of the open thread, and the id of this pane that the tab names. Absent in a side chat. */
  tab?: { id: string; paneId: string }
  /** Shows the tools for the open thread. A side chat always shows its own. */
  toolsOpen?: boolean
  /** The run reviews of this thread. */
  children?: ReactNode
}

/** One thread: its transcript, what waits for the user, and the message to send next. */
export function ThreadPane({
  manager,
  state,
  thread,
  chat,
  lost,
  models,
  pickerRoot,
  optionsOpen,
  onToggleOptions,
  display,
  onDisplayChange,
  composer,
  files,
  folder,
  onPreview,
  onCopy,
  runs,
  onReview,
  wide = false,
  tab,
  toolsOpen = false,
  children
}: ThreadPaneProps): ReactElement {
  const threadId = thread?.id
  const openReview = useMemo(
    () => (threadId !== undefined && onReview ? (target: ReviewTarget) => onReview(threadId, target) : undefined),
    [onReview, threadId]
  )
  const body = useRef<HTMLDivElement>(null)
  const turn = useRef<{ threadId: string | undefined; element: HTMLElement } | null>(null)
  const [selected, setSelected] = useState<{ threadId: string; text: string } | null>(null)
  const [usageOpen, setUsageOpen] = useState(false)
  // The pane stays when another thread opens, and neither the turn nor the passage belongs to that one.
  const passage = selected && selected.threadId === thread?.id ? selected.text : null
  const { isSide, root } = chat
  const name = sideName(thread ?? {})
  const { items, status } = chat.state
  // The agent names files in its own copy first. A file it did not change is also in the project.
  const bases = useMemo(() => [folder, root].filter((base): base is string => base !== null), [folder, root])
  const preview = useCallback((path: string) => onPreview(path, bases, threadId), [bases, onPreview, threadId])
  const hasTurns = items.some((item) => item.kind === 'user')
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
    const text = selection ? selectedSource(selection) : ''
    setSelected(thread && text && log?.contains(selection?.anchorNode ?? null) ? { threadId: thread.id, text } : null)
  }

  return (
    <div
      className={isSide && !wide ? 'chat-pane chat-pane--side' : 'chat-pane'}
      id={tab?.paneId}
      role={isSide ? 'region' : tab ? 'tabpanel' : undefined}
      aria-label={isSide ? name : undefined}
      aria-labelledby={tab?.id}
      onKeyDown={(event) => {
        if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault()
          goToTurn(event.key === 'ArrowUp' ? -1 : 1)
        }
      }}
    >
      <div className="chat-pane__top" hidden={thread !== null && !isSide && !toolsOpen}>
        {/* The tab already names the open thread. */}
        {thread && !isSide ? null : (
          <div className="product-shell__chat-tab" title={thread?.branch ? `Branch ${thread.branch}` : undefined}>
            {thread ? `${name}: ${threadTitle(thread)}` : 'Start the first graph'}
          </div>
        )}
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
        {thread && state && !isSide ? (
          <Button size="small" kind="ghost" onClick={() => setUsageOpen(true)}>
            Usage
          </Button>
        ) : null}
        {thread && state && usageOpen ? (
          <UsageDialog thread={thread} threads={state.threads} models={models} onClose={() => setUsageOpen(false)} />
        ) : null}
        {isSide && manager ? (
          <>
            <PlaceButton wide={wide} manager={manager} />
            <IconButton label={`Close ${name.toLowerCase()}`} onClick={() => manager.closeSide()}>
              <CloseIcon size={16} />
            </IconButton>
          </>
        ) : null}
      </div>
      <div className="product-shell__chat-body" ref={body} onMouseUp={readSelection} onKeyUp={readSelection}>
        <ChatTranscript
          // The search and the open parts of the log belong to one thread.
          key={thread?.id ?? 'none'}
          chat={chat}
          display={display}
          onDisplayChange={onDisplayChange}
          toolsOpen={toolsOpen}
          files={files}
          bases={bases}
          onPreview={preview}
          runs={runs}
          onReview={openReview}
          findKey={chatKeys(composer).find}
        />
        {thread && manager ? <ChatRecovery thread={thread} chat={chat.state} manager={manager} models={models} /> : null}
        {thread?.leftOut && state && manager ? (
          <LeftOutNotice
            id={thread.id}
            leftOut={thread.leftOut}
            waiting={state.waiting.includes(thread.id)}
            manager={manager}
          />
        ) : null}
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
            const sideStatus = state ? statusOf(state, side) : 'idle'
            return (
              <Button key={side.id} size="small" kind="ghost" onClick={() => manager.open(side.id)}>
                {`${sideName(side)}: ${threadTitle(side)}${sideStatus === 'idle' ? '' : ` (${STATUS_LABELS[sideStatus]})`}`}
              </Button>
            )
          })}
          {isSide ? (
            <Button
              size="small"
              kind="secondary"
              disabled={status !== 'idle' || !items.some(isReply)}
              onClick={() => manager.addSideResult(thread.id)}
            >
              Add result to thread
            </Button>
          ) : null}
        </div>
      ) : null}
      <Composer
        // What the user recalls, or closes in a menu, belongs to one thread.
        key={`${thread?.id ?? 'none'}:composer`}
        chat={chat}
        files={files}
        settings={composer}
        models={models}
        pickerRoot={pickerRoot}
        optionsOpen={optionsOpen}
        onToggleOptions={onToggleOptions}
        onPreview={preview}
      />
    </div>
  )
}
