import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement } from 'react'
import { flushSync } from 'react-dom'
import {
  DEFAULT_CHAT_SETTINGS,
  type AgentRunSnapshot,
  type CarbonideApi,
  type ChatSettings,
  type ChatViewPreferences,
  type DiffViewPreferences
} from '../../../shared/ipc'
import { chatKeys } from '../../../shared/keys'
import type { ChatPreferences, Thread } from '../../../shared/threads'
import type { Chat } from '../chat'
import { useChatKeys, useRegionKeys } from '../ChatKeys'
import { SubagentPane, ThreadPane, useStopKey } from '../ChatRail'
import { reviewChip } from '../draft'
import { FilePreviewDialog } from '../FilePreview'
import { useModelChoices, type ModelChoices } from '../modelChoice'
import { selectedSource } from '../ReplyText'
import { ReviewPane, type ReviewTarget } from '../review/ReviewPane'
import { HiddenRunMessage, RunReview, type RunMessage } from '../RunReview'
import { filesOnMap, type RunAction } from '../runRules'
import { tabId } from '../ui'
import { runsWithoutThread } from './LooseRuns'
import { statusOf, threadSections, threadToStop, visiblePanes } from './manager'
import { isPrompt, titleFrom } from './model'
import { ThreadTabs } from './ThreadTabs'
import { useThreadChat } from './useThreadChat'
import type { OpenThreads } from './useThreads'

/** The chat: the open thread, a side chat next to it, and the changes and files of one of them. */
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
  diffView,
  onDiffViewChange,
  composer = DEFAULT_CHAT_SETTINGS,
  runs,
  busyRunIds,
  runErrors,
  copyQuestions,
  onHideRunError,
  onHideCopyQuestion,
  onRunAction,
  looseRunsShown = false,
  reviewRequest = null,
  mapFiles,
  onShowOnMap,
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
  /** How changes are shown. */
  diffView: DiffViewPreferences
  onDiffViewChange: (change: Partial<DiffViewPreferences>) => void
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
  /** The sidebar shows the runs without a thread now, with their errors and questions. */
  looseRunsShown?: boolean
  /** Opens the changes of a run without a thread. Each request is a new object. */
  reviewRequest?: { runId: string } | null
  /** The paths of the files that have a card on the map. */
  mapFiles?: ReadonlySet<string>
  /** Brings the cards of these files on screen. */
  onShowOnMap?: (files: string[]) => void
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
  const [preview, setPreview] = useState<{ path: string; bases: string[]; threadId: string | undefined } | null>(null)
  const onPreview = useCallback(
    (path: string, bases: string[], threadId: string | undefined) => setPreview({ path, bases, threadId }),
    []
  )
  // The shortcut stops one turn at a time, and only one on screen.
  const running = state && threadToStop(state)
  const keys = chatKeys(composer)
  useStopKey(manager && running && !hidden ? () => manager.stop(running.id) : null, keys.stop)
  const chat = useThreadChat(manager, state, thread)
  const sideChat = useThreadChat(manager, state, besideThread)
  const rail = useRef<HTMLElement>(null)
  const tabsId = useId()
  const paneId = useId()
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
          model: inView(() => openChoices('.chat-rail__model', '.chat-rail__provider')),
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
  const models = useModelChoices({ api: api?.chat, agents: api?.agents, root, chat, preferences, savePreferences })
  const onCopy = (text: string): void => {
    void navigator.clipboard.writeText(text).catch(() => notice('The thread reference could not be copied.'))
  }

  const [toolsOpen, setToolsOpen] = useState(false)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [opened, setOpened] = useState<{ threadId: string; target: ReviewTarget; nonce: number } | null>(null)
  useEffect(() => {
    // On the page, because the diff of one tool call is in a dialog outside of the rail.
    document.documentElement.dataset.diffColors = diffView.colorblind ? 'colorblind' : 'default'
  }, [diffView.colorblind])
  const canReview = api !== undefined && manager !== null
  const openReview = useCallback(
    (threadId: string, target: ReviewTarget): void =>
      setOpened((current) => ({ threadId, target, nonce: (current?.nonce ?? 0) + 1 })),
    []
  )
  /** The thread that a run without one is reviewed next to. */
  const reviewer = useRef<string | undefined>(undefined)
  reviewer.current = (panes?.main ?? panes?.side ?? subagent?.thread)?.id
  useEffect(() => {
    if (reviewRequest && reviewer.current) {
      openReview(reviewer.current, { runId: reviewRequest.runId })
    }
  }, [reviewRequest, openReview])
  const onScreen = (threadId: string | undefined): Thread | undefined =>
    [panes?.main, panes?.side].find((entry) => entry?.id === threadId) ?? undefined
  const isLoose = state !== null && runsWithoutThread(runs, state).some((run) => run.id === opened?.target.runId)
  /**
   * The thread that the pane belongs to. The pane hides while that thread is not on screen. A run without a thread also
   * shows next to a subagent of it, which can be the only thing on screen.
   */
  const reviewed = opened
    ? (onScreen(opened.threadId) ?? (isLoose && subagent?.thread.id === opened.threadId ? subagent.thread : undefined))
    : undefined
  const previewedId = onScreen(preview?.threadId)?.id
  // Without a run of its own, the pane follows the run of the thread, which can start or change later.
  // A run that was accepted or discarded has no copy to review any more.
  const reviewRun = runs.find((run) => run.id === (opened?.target.runId ?? reviewed?.runId) && !run.settled)
  // A subagent edits the same copy, and its calls can be inside of its own item.
  const finishedCalls = reviewed?.items
    .flatMap((item) => (item.kind === 'subagent' ? (item.items ?? []) : [item]))
    .filter((item) => item.kind === 'tool' && item.status !== 'running').length
  const reviewVersion = useMemo(
    () => ({ reviewRun, finishedCalls, running: reviewed?.running }),
    [reviewRun, finishedCalls, reviewed?.running]
  )
  const turns = (reviewed?.items ?? []).flatMap((item) =>
    isPrompt(item) && item.checkpoint && item.checkpoint.runId === reviewRun?.id
      ? [{ checkpointId: item.checkpoint.id, label: titleFrom(item.text) }]
      : []
  )

  /** Where the agent of a thread works. Until a session starts in this window, only the run of the thread knows it. */
  const folderOf = ({ activeId, state: { cwd } }: Chat): string | null => {
    const runId = state?.threads.find((entry) => entry.id === activeId)?.runId
    return cwd ?? runs.find((run) => run.id === runId)?.cwd ?? null
  }
  /** Only the agent that works in the folder of a run knows its changes, so only its thread takes comments on them. */
  const worksIn = (of: Chat, run: AgentRunSnapshot): boolean => run.cwd === folderOf(of)
  const reviewedChat = [chat, sideChat].find(({ activeId }) => activeId !== null && activeId === reviewed?.id)
  const takesComments = !reviewRun || (reviewedChat !== undefined && worksIn(reviewedChat, reviewRun))
  const showOnMap = (run: AgentRunSnapshot): (() => void) | undefined => {
    const files = filesOnMap(run, root, mapFiles)
    return onShowOnMap && files.length > 0 ? () => onShowOnMap(files) : undefined
  }
  const reviewIn = (of: Chat, run: AgentRunSnapshot): ReactElement => (
    <RunReview
      key={run.id}
      run={run}
      busy={busyRunIds.includes(run.id)}
      error={runErrors[run.id]?.text}
      question={copyQuestions[run.id]?.text}
      canAccept={root !== null}
      onHideError={() => onHideRunError(run.id)}
      onComment={
        of.enabled && worksIn(of, run) ? (path, comment) => of.addChip(reviewChip(path, comment)) : undefined
      }
      onAction={(action, copyQuestionShown) => {
        // Stop and Discard both end the turn of a run that is still at work.
        if (run.status === 'running') {
          manager?.markRunStopped(run.id)
        }
        onRunAction(run, action, copyQuestionShown)
      }}
      onReview={canReview && of.activeId ? () => of.activeId && openReview(of.activeId, { runId: run.id }) : undefined}
      onShowOnMap={showOnMap(run)}
    />
  )
  // A run of another thread is reviewed there, and one without a thread in the sidebar. Without a manager no other
  // thread can be opened and the sidebar has no runs, so only what the side chat shows is left out here.
  const threadRuns = runs.filter((run) => (manager ? run.id === thread?.runId : run.id !== besideThread?.runId))
  const besideRuns = besideThread ? runs.filter((run) => run.id === besideThread.runId) : []
  // What is open in the main view hides the thread, and the reviews in it.
  const looseRuns = state && manager && looseRunsShown ? runsWithoutThread(runs, state) : []
  const shownRuns = new Set([...(wide ? [] : threadRuns), ...besideRuns, ...looseRuns].map((run) => run.id))
  /** The errors and questions of runs whose review is not on screen, also because another thread has it. */
  const hiddenRunMessages = [
    ...Object.values(runErrors).map((message) => ({ ...message, kind: 'error', hide: onHideRunError })),
    ...Object.values(copyQuestions).map((message) => ({ ...message, kind: 'question', hide: onHideCopyQuestion }))
  ].filter(({ run }) => !shownRuns.has(run.id))
  const pane = {
    manager,
    state,
    display: view.toolDisplay,
    onDisplayChange: (toolDisplay: ChatViewPreferences['toolDisplay']) => onViewChange({ toolDisplay }),
    composer,
    optionsOpen,
    onToggleOptions: () => setOptionsOpen((open) => !open),
    files: api?.files,
    onPreview,
    onCopy,
    runs,
    ...(canReview ? { onReview: openReview } : {})
  }
  const hiddenMessages = hiddenRunMessages.map(({ kind, run, text, hide }) => (
    <HiddenRunMessage key={`${kind}:${run.id}`} run={run} text={text} onHide={() => hide(run.id)} />
  ))

  return (
    <aside ref={rail} className="product-shell__chat" aria-label="Chat">
      {state && thread ? (
        <ThreadTabs
          state={state}
          manager={manager}
          id={tabsId}
          paneId={wide ? undefined : paneId}
          toolsOpen={toolsOpen}
          onToggleTools={() => setToolsOpen((open) => !open)}
        />
      ) : null}
      <div className="product-shell__panes">
        {wide ? null : (
          <ThreadPane
            {...pane}
            tab={thread ? { id: tabId(tabsId, thread.id), paneId } : undefined}
            toolsOpen={toolsOpen}
            thread={thread}
            chat={chat}
            folder={folderOf(chat)}
            lost={open?.lost}
            models={models}
            pickerRoot={root}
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
        {api && manager && opened && reviewed ? (
          <ReviewPane
            key={`${opened.threadId}:${opened.nonce}:${reviewRun?.id}`}
            workspace={api.workspace}
            runId={reviewRun?.id ?? null}
            target={opened.target}
            turns={turns}
            version={reviewVersion}
            view={diffView}
            onViewChange={onDiffViewChange}
            onComment={takesComments ? (comment) => manager.comment(reviewed.id, comment) : undefined}
            onClose={() => setOpened(null)}
          />
        ) : null}
      </div>
      <FilePreviewDialog
        files={api?.files}
        path={preview?.path ?? null}
        bases={preview?.bases ?? []}
        onOpenInFiles={
          canReview && previewedId !== undefined
            ? (path) => {
                setPreview(null)
                openReview(previewedId, { file: { path, line: null } })
              }
            : undefined
        }
        onClose={() => setPreview(null)}
      />
    </aside>
  )
}
