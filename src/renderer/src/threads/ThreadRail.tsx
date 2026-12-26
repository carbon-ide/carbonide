import { useCallback, useEffect, useState, type ReactElement } from 'react'
import {
  DEFAULT_CHAT_SETTINGS,
  type AgentRunSnapshot,
  type CarbonideApi,
  type ChatSettings,
  type ChatViewPreferences
} from '../../../shared/ipc'
import { MAX_LIST_WIDTH, MIN_LIST_WIDTH, clampListWidth, type ChatPreferences } from '../../../shared/threads'
import type { Chat } from '../chat'
import { ChatAnnouncer, SubagentPane, ThreadPane, useEscapeToStop } from '../ChatRail'
import { reviewChip } from '../draft'
import { FilePreviewDialog } from '../FilePreview'
import { useModelChoices, type ModelChoices } from '../modelChoice'
import { ModelPicker } from '../ModelPicker'
import { RunErrorText, RunReview, type RunAction, type RunMessage } from '../RunReview'
import { Button, IconButton } from '../ui'
import { SidebarIcon } from '../ui/icons/Icon'
import { statusOf, visiblePanes } from './manager'
import { ThreadList } from './ThreadList'
import { useThreadChat } from './useThreadChat'
import type { OpenThreads } from './useThreads'

const KEY_STEP = 20

function ListResizer({ width, onChange }: { width: number; onChange: (width: number, done: boolean) => void }): ReactElement {
  const [drag, setDrag] = useState<{ x: number; width: number } | null>(null)
  return (
    <div
      className="thread-list__resizer"
      role="separator"
      aria-label="Resize thread list"
      aria-orientation="vertical"
      aria-valuemin={MIN_LIST_WIDTH}
      aria-valuemax={MAX_LIST_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      onKeyDown={(event) => {
        const step = event.key === 'ArrowLeft' ? -KEY_STEP : event.key === 'ArrowRight' ? KEY_STEP : 0
        if (step) {
          event.preventDefault()
          onChange(clampListWidth(width + step), true)
        }
      }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture?.(event.pointerId)
        setDrag({ x: event.clientX, width })
      }}
      onPointerMove={(event) => {
        if (drag) {
          onChange(clampListWidth(drag.width + event.clientX - drag.x), false)
        }
      }}
      onPointerUp={() => {
        if (drag) {
          setDrag(null)
          onChange(width, true)
        }
      }}
    />
  )
}

/** The rail: the thread list, the open thread, and a side chat next to it. */
export function ThreadRail({
  api,
  root,
  open,
  preferences,
  savePreferences,
  view,
  onViewChange,
  composer = DEFAULT_CHAT_SETTINGS,
  runs,
  busyRunIds,
  runErrors,
  copyQuestions,
  onHideRunError,
  onHideCopyQuestion,
  onRunAction,
  notice
}: {
  api: CarbonideApi | undefined
  /** The open project, or null. */
  root: string | null
  open: OpenThreads | null
  preferences: ChatPreferences
  savePreferences: ModelChoices['savePreferences']
  /** How the transcript is shown and announced. */
  view: ChatViewPreferences
  onViewChange: (change: Partial<ChatViewPreferences>) => void
  /** How the composer works. */
  composer?: ChatSettings
  runs: AgentRunSnapshot[]
  busyRunIds: string[]
  /** Why the last action on a run failed, by run. */
  runErrors: Record<string, RunMessage>
  /** What Remove copy asked before it deletes edits that were not accepted, by run. */
  copyQuestions: Record<string, RunMessage>
  onHideRunError: (runId: string) => void
  onHideCopyQuestion: (runId: string) => void
  onRunAction: (run: AgentRunSnapshot, action: RunAction, copyQuestionShown?: boolean) => void
  notice: (text: string) => void
}): ReactElement {
  const { listHidden } = preferences
  const [width, setWidth] = useState(preferences.listWidth)
  useEffect(() => setWidth(preferences.listWidth), [preferences.listWidth])
  const state = open?.state ?? null
  const manager = open?.manager ?? null
  const thread = state?.threads.find((entry) => entry.id === state.openId) ?? null
  const panes = state && visiblePanes(state)
  const wide = panes?.wide === true
  const subagent = panes?.subagent ?? null
  /** The side chat or child thread on screen. An open subagent takes its place. */
  const besideThread = panes?.side ?? null
  /** The status of the subagent's thread while that thread, with its requests, is not on screen. */
  const hiddenStatus = state && subagent && panes?.main !== subagent.thread ? statusOf(state, subagent.thread) : null

  /** Keeps the folders from when it was opened, so another project does not swap in its own file of that name. */
  const [preview, setPreview] = useState<{ path: string; bases: string[] } | null>(null)
  const onPreview = useCallback((path: string, bases: string[]) => setPreview({ path, bases }), [])
  // Escape stops one turn at a time, and only one on screen. The side chat was opened last, so it goes first.
  const running = [panes?.side, panes?.main].find((entry) => entry?.running && !state?.live[entry.id]?.stopping)
  useEscapeToStop(manager && running ? () => manager.stop(running.id) : null)
  const chat = useThreadChat(manager, state, thread)
  const sideChat = useThreadChat(manager, state, besideThread)
  const models = useModelChoices({ api: api?.chat, root, chat, preferences, savePreferences })
  const pathOf = useCallback((file: File) => api?.files.pathFor(file) || null, [api])
  const onAttach = (id: string, paths: string[]): void => {
    if (api) {
      void manager?.attach(id, () => api.files.describe(paths))
    }
  }
  const onCopy = (text: string): void => {
    void navigator.clipboard.writeText(text).catch(() => notice('The thread reference could not be copied.'))
  }

  /** Where the agent of a thread works. Until a session starts in this window, only the run of the thread knows it. */
  const folderOf = ({ activeId, state: { cwd } }: Chat): string | null => {
    const runId = state?.threads.find((entry) => entry.id === activeId)?.runId
    return cwd ?? runs.find((run) => run.id === runId)?.cwd ?? null
  }
  /** Only the agent that works in the folder of a run knows its changes. */
  const reviewIn = (of: Chat, run: AgentRunSnapshot): ReactElement => (
    <RunReview
      key={run.id}
      run={run}
      busy={busyRunIds.includes(run.id)}
      error={runErrors[run.id]?.text}
      question={copyQuestions[run.id]?.text}
      onHideError={() => onHideRunError(run.id)}
      onComment={
        of.enabled && run.cwd === folderOf(of) ? (path, comment) => of.addChip(reviewChip(path, comment)) : undefined
      }
      onAction={(action, copyQuestionShown) => {
        // Stop and Discard both end the turn of a run that is still at work.
        if (run.status === 'running') {
          manager?.markRunStopped(run.id)
        }
        onRunAction(run, action, copyQuestionShown)
      }}
    />
  )
  // A run of another thread is reviewed there. A run without a thread must stay in reach, so every thread shows it.
  // Without a manager no other thread can be opened, so only the side chat on screen still shows its own run.
  const elsewhere = new Set(
    state?.threads.flatMap((entry) =>
      entry !== thread && entry.runId && (manager || entry === besideThread) ? [entry.runId] : []
    )
  )
  const threadRuns = runs.filter((run) => !elsewhere.has(run.id))
  const besideRuns = besideThread ? runs.filter((run) => run.id === besideThread.runId) : []
  // What is open in the main view hides the thread, and the reviews in it.
  const reviewed = new Set([...(wide ? [] : threadRuns), ...besideRuns].map((run) => run.id))
  /** The errors and questions of runs whose review is not on screen, also because another thread has it. */
  const hiddenRunMessages = [
    ...Object.values(runErrors).map((message) => ({ ...message, kind: 'error', hide: onHideRunError })),
    ...Object.values(copyQuestions).map((message) => ({ ...message, kind: 'question', hide: onHideCopyQuestion }))
  ].filter(({ run }) => !reviewed.has(run.id))
  const pane = {
    manager,
    state,
    display: view.toolDisplay,
    onDisplayChange: (toolDisplay: ChatViewPreferences['toolDisplay']) => onViewChange({ toolDisplay }),
    composer,
    files: api?.files,
    onPreview,
    onCopy
  }
  const listToggle = manager ? (
    <IconButton
      label={listHidden ? 'Show thread list' : 'Hide thread list'}
      onClick={() => savePreferences((saved) => ({ ...saved, listHidden: !listHidden }))}
    >
      <SidebarIcon size={16} />
    </IconButton>
  ) : null
  const hiddenMessages = hiddenRunMessages.map(({ kind, run, text, hide }) => (
    <div key={`${kind}:${run.id}`} className="product-shell__run">
      <p className="product-shell__run-project">
        Agent run {run.id} in {run.projectRoot}
      </p>
      <RunErrorText text={text} onHide={() => hide(run.id)} />
    </div>
  ))

  return (
    <aside className="product-shell__chat" aria-label="Chat">
      {manager && state && !listHidden ? (
        <>
          <ThreadList
            manager={manager}
            state={state}
            width={width}
            pathOf={pathOf}
            onAttach={onAttach}
            onCopy={onCopy}
          />
          <ListResizer
            width={width}
            onChange={(next, done) => {
              setWidth(next)
              if (done) {
                savePreferences((saved) => ({ ...saved, listWidth: next }))
              }
            }}
          />
        </>
      ) : null}
      {wide ? null : (
        <ThreadPane
          {...pane}
          thread={thread}
          chat={chat}
          folder={folderOf(chat)}
          lost={open?.lost}
          models={models}
          picker={root ? <ModelPicker chat={chat} models={models} root={root} /> : null}
          lead={listToggle}
        >
          {threadRuns.map((run) => reviewIn(chat, run))}
          {hiddenMessages}
        </ThreadPane>
      )}
      {subagent ? (
        <SubagentPane
          key={`${subagent.thread.id} ${subagent.item.id}`}
          subagent={subagent.item}
          thread={subagent.thread}
          waitsFor={hiddenStatus === 'approval' || hiddenStatus === 'input' ? hiddenStatus : null}
          manager={manager}
          wide={wide}
          lead={wide ? listToggle : null}
        >
          {wide ? hiddenMessages : null}
        </SubagentPane>
      ) : besideThread ? (
        <ThreadPane
          {...pane}
          thread={besideThread}
          chat={sideChat}
          folder={folderOf(sideChat)}
          wide={wide}
          lead={wide ? listToggle : null}
        >
          {besideRuns.map((run) => reviewIn(sideChat, run))}
          {wide ? hiddenMessages : null}
        </ThreadPane>
      ) : null}
      <FilePreviewDialog
        files={api?.files}
        path={preview?.path ?? null}
        bases={preview?.bases ?? []}
        onClose={() => setPreview(null)}
      />
      <ChatAnnouncer state={state} preferences={view} />
      {/* Always there, so a screen reader announces the text when it appears. */}
      <div className="thread-undo" aria-live="polite">
        {state?.undo ? (
          <>
            <span>{state.undo}</span>
            <Button size="small" kind="secondary" onClick={() => manager?.undo()}>
              Undo
            </Button>
          </>
        ) : null}
      </div>
    </aside>
  )
}
