import { useCallback, useRef, useState, type ReactElement } from 'react'
import { flushSync } from 'react-dom'
import {
  DEFAULT_CHAT_SETTINGS,
  type AgentRunSnapshot,
  type CarbonideApi,
  type ChatSettings,
  type ChatViewPreferences
} from '../../../shared/ipc'
import { chatKeys } from '../../../shared/keys'
import type { ChatPreferences, Thread } from '../../../shared/threads'
import type { Chat } from '../chat'
import { useChatKeys, useRegionKeys } from '../ChatKeys'
import { SubagentPane, ThreadPane, useStopKey } from '../ChatRail'
import { reviewChip } from '../draft'
import { FilePreviewDialog } from '../FilePreview'
import { useModelChoices, type ModelChoices } from '../modelChoice'
import { ModelPicker } from '../ModelPicker'
import { selectedSource } from '../ReplyText'
import { RunErrorText, RunReview, type RunAction, type RunMessage } from '../RunReview'
import { statusOf, threadSections, threadToStop, visiblePanes } from './manager'
import { useThreadChat } from './useThreadChat'
import type { OpenThreads } from './useThreads'

/** The chat: the open thread, and a side chat next to it. */
export function ThreadRail({
  api,
  hidden = false,
  onShow,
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
  /** The panel is closed. The chat stays alive, so what is open and typed in it is still there when it comes back. */
  hidden?: boolean
  /** Opens the panel, for a shortcut that needs it. */
  onShow?: () => void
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
  // The shortcut stops one turn at a time, and only one on screen.
  const running = state && threadToStop(state)
  const keys = chatKeys(composer)
  useStopKey(manager && running && !hidden ? () => manager.stop(running.id) : null, keys.stop)
  const chat = useThreadChat(manager, state, thread)
  const sideChat = useThreadChat(manager, state, besideThread)
  const rail = useRef<HTMLElement>(null)
  useRegionKeys()
  /** The open threads in the order of the list. */
  const listed = (): Thread[] =>
    state ? threadSections(state).flatMap(({ section, threads }) => (section === 'Archived' ? [] : threads)) : []
  const goToThread = (at: number): void => {
    const next = listed().at(at)
    if (next) {
      manager?.open(next.id)
    }
  }
  const stepThread = (step: 1 | -1): void => {
    const threads = listed()
    const at = threads.findIndex(({ id }) => id === state?.openId)
    // From an archived thread, the list starts at its first or last one.
    goToThread(at < 0 ? (step === 1 ? 0 : -1) : (at + step) % threads.length)
  }
  /** Opens the choices of a field, in the pane that has the focus when it has that field. */
  const openChoices = (...fields: string[]): void => {
    const pane = document.activeElement?.closest('.chat-pane')
    const trigger = fields
      .flatMap((field) => [pane, rail.current].map((place) => place?.querySelector<HTMLElement>(`${field} [role="combobox"]`)))
      .find((element) => element && !element.matches(':disabled'))
    trigger?.focus()
    if (trigger?.getAttribute('aria-expanded') === 'false') {
      trigger.click()
    }
  }
  /** Quotes the selected text of a conversation. Without one, it quotes the last plan, like the button under it. */
  const citeSelection = (): void => {
    const selection = window.getSelection()
    const at = selection?.anchorNode
    const from = at instanceof Element ? at : at?.parentElement
    const log = from?.closest('[role="log"]')
    const text = selection && log && rail.current?.contains(log) ? selectedSource(selection) : ''
    const isBeside = Boolean((text ? log : document.activeElement)?.closest('.chat-pane--side'))
    const target = besideThread && (wide || isBeside) ? sideChat : chat
    const plan = target.state.items.findLast((item) => item.kind === 'plan')
    const cited = text || (plan?.kind === 'plan' ? plan.text : '')
    if (cited && target.enabled) {
      target.cite(cited)
    }
  }
  /** The chat has to be on screen first, or its fields could not take the focus. */
  const inView = (run: () => void) => (): void => {
    if (hidden && onShow) {
      flushSync(onShow)
    }
    run()
  }
  useChatKeys(
    keys,
    manager
      ? {
          model: inView(() => openChoices('.chat-rail__model', '.chat-rail__picker')),
          permissions: inView(() => openChoices('.chat-composer__permissions')),
          cite: inView(citeSelection),
          'new-thread': inView(() => manager.newThread()),
          'next-thread': inView(() => stepThread(1)),
          'previous-thread': inView(() => stepThread(-1)),
          ...Object.fromEntries(
            Array.from({ length: 9 }, (_, at) => [`thread-${at + 1}`, inView(() => goToThread(at))])
          )
        }
      : {}
  )
  const models = useModelChoices({ api: api?.chat, root, chat, preferences, savePreferences })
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
  const hiddenMessages = hiddenRunMessages.map(({ kind, run, text, hide }) => (
    <div key={`${kind}:${run.id}`} className="product-shell__run">
      <p className="product-shell__run-project">
        Agent run {run.id} in {run.projectRoot}
      </p>
      <RunErrorText text={text} onHide={() => hide(run.id)} />
    </div>
  ))

  return (
    <aside ref={rail} className="product-shell__chat" aria-label="Chat">
      {wide ? null : (
        <ThreadPane
          {...pane}
          thread={thread}
          chat={chat}
          folder={folderOf(chat)}
          lost={open?.lost}
          models={models}
          picker={root ? <ModelPicker chat={chat} models={models} root={root} /> : null}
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
    </aside>
  )
}
