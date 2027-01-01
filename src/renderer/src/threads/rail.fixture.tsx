import { useState } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { vi } from 'vitest'
import type { AdapterEvent } from '../../../shared/adapters'
import type { ChatAgent, ChatApi, ChatEvent } from '../../../shared/chat'
import {
  DEFAULT_CHAT_SETTINGS,
  DEFAULT_CHAT_VIEW,
  DEFAULT_DIFF_VIEW,
  type AgentRunSnapshot,
  type CarbonideApi,
  type ChatSettings,
  type ChatViewPreferences
} from '../../../shared/ipc'
import {
  DEFAULT_CHAT_PREFERENCES,
  EMPTY_THREAD_STORE,
  isThreadsChange,
  type ChatPreferences,
  type ThreadStore,
  type ThreadsApi,
  type ThreadsChange
} from '../../../shared/threads'
import type { WorkspaceApi } from '../../../shared/workspace'
import { stubFilesApi } from '../chat.fixtures'
import { ChatAnnouncer } from '../ChatRail'
import { EffortKeyFields } from '../ModelPicker'
import type { RunMessage } from '../RunReview'
import { LooseRuns } from './LooseRuns'
import { ThreadRail } from './ThreadRail'
import { ThreadsPanel, ThreadUndo } from './ThreadsPanel'
import { useThreads, type ThreadsOptions } from './useThreads'

export type Unsent = AdapterEvent extends infer Event ? (Event extends AdapterEvent ? Omit<Event, 'sessionId'> : never) : never

/** Saves like the main process does: as JSON, and only what it can read back. */
export function memoryStore(saved: Record<string, ThreadStore & Pick<ThreadsChange, 'pages'>> = {}) {
  const write = (key: string, change: ThreadsChange): void => {
    const copy: unknown = JSON.parse(JSON.stringify(change))
    if (!isThreadsChange(copy)) {
      throw new Error('The saved threads cannot be read back.')
    }
    const { index, changed } = copy
    const files = new Map([...(saved[key]?.threads ?? []), ...changed].map((thread) => [thread.id, thread]))
    const threads = index.threads.map((id) => {
      const thread = files.get(id)
      if (!thread) {
        throw new Error(`The thread ${id} was never saved.`)
      }
      return thread
    })
    const pages = { ...saved[key]?.pages, ...copy.pages }
    saved[key] = { ...index, threads, ...(Object.keys(pages).length > 0 ? { pages } : {}) }
  }
  return {
    saved,
    load: vi.fn<ThreadsApi['load']>(async (root) => ({
      key: root,
      store: saved[root] ?? EMPTY_THREAD_STORE,
      pages: saved[root]?.pages,
      notices: [],
      writable: true
    })),
    save: vi.fn<ThreadsApi['save']>(async (key, change) => write(key, change)),
    flush: vi.fn<ThreadsApi['flush']>((key, change) => {
      write(key, change)
      return { ok: true }
    }),
    title: vi.fn<ThreadsApi['title']>(async () => ({ ok: true, title: 'A title from the model' }))
  }
}

/** A run without changes or files. */
export function fakeWorkspace() {
  return {
    diff: vi.fn<WorkspaceApi['diff']>(async () => ({ ok: true, files: [] })),
    history: vi.fn<WorkspaceApi['history']>(async () => ({ ok: true, git: true, commits: [], bases: [], base: null })),
    files: vi.fn<WorkspaceApi['files']>(async () => ({ ok: true, paths: [] })),
    read: vi.fn<WorkspaceApi['read']>(async () => ({ ok: false, error: 'That file does not exist.', missing: true }))
  }
}

export function fakeChat(options: ChatApi['options'] = async () => [], agent?: ChatAgent) {
  const listeners = new Set<(event: ChatEvent) => void>()
  const publish = (event: ChatEvent): void => {
    for (const listener of [...listeners]) {
      listener(event)
    }
  }
  return {
    api: {
      send: vi.fn<ChatApi['send']>(async () => ({ ok: true })),
      steer: vi.fn<ChatApi['steer']>(async () => ({ ok: true })),
      control: vi.fn<ChatApi['control']>(async () => ({ ok: true })),
      catalog: vi.fn<ChatApi['catalog']>(async () => ({ files: [], skills: [] })),
      folder: vi.fn<ChatApi['folder']>(async () => ({ files: [], more: false })),
      agents: vi.fn<ChatApi['agents']>(async () => []),
      stop: vi.fn<ChatApi['stop']>(async () => ({ ok: true })),
      answer: vi.fn<ChatApi['answer']>(async () => ({ ok: true })),
      app: vi.fn<ChatApi['app']>(async () => ({ ok: true })),
      /** An empty list means that the vendors could not be asked, so a message names none. */
      options: vi.fn<ChatApi['options']>(options),
      limits: vi.fn<ChatApi['limits']>(async () => []),
      agent: vi.fn<ChatApi['agent']>(async () =>
        agent ? { ok: true, agent } : { ok: false, error: 'No agent is ready.' }
      ),
      rewind: vi.fn<ChatApi['rewind']>(async () => ({ ok: true, note: null })),
      pickFiles: vi.fn<ChatApi['pickFiles']>(async () => []),
      onEvent: (listener: (event: ChatEvent) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    },
    publish,
    emit: (chatId: string, event: Unsent) =>
      publish({ chatId, event: { ...event, sessionId: 's' } as AdapterEvent })
  }
}

type RailApi = Pick<CarbonideApi, 'chat' | 'threads' | 'files' | 'workspace'> & Partial<Pick<CarbonideApi, 'agents'>>

function Rail({
  api,
  root,
  notice,
  initial,
  initialView,
  options,
  runs,
  runErrors,
  copyQuestions,
  composer,
  onSave
}: {
  composer: ChatSettings
  api: RailApi
  root: string | null
  notice: (text: string) => void
  initial: ChatPreferences
  initialView: ChatViewPreferences
  options: ThreadsOptions
  runs: AgentRunSnapshot[]
  runErrors: Record<string, RunMessage>
  copyQuestions: Record<string, RunMessage>
  onSave: (preferences: ChatPreferences) => void
}) {
  const [preferences, setPreferences] = useState(initial)
  const [view, setView] = useState(initialView)
  const [diffView, setDiffView] = useState(DEFAULT_DIFF_VIEW)
  const [reviewRequest, setReviewRequest] = useState<{ runId: string } | null>(null)
  const open = useThreads(api, root, preferences, notice, options)
  onSave(preferences)
  return (
    <>
      {/* The parts of the window that belong to the threads. */}
      <ThreadsPanel api={api} root={root} open={open} runs={runs} notice={notice}>
        <LooseRuns
          open={open}
          runs={runs}
          root={root}
          busyRunIds={[]}
          runErrors={runErrors}
          copyQuestions={copyQuestions}
          onHideRunError={() => undefined}
          onRunAction={() => undefined}
          onReview={(runId) => setReviewRequest({ runId })}
        />
      </ThreadsPanel>
      <ChatAnnouncer state={open?.state ?? null} preferences={view} />
      <ThreadUndo open={open} />
      <ThreadRail
        api={api as CarbonideApi}
        root={root}
        open={open}
        preferences={preferences}
        savePreferences={setPreferences}
        view={view}
        onViewChange={(change) => setView((current) => ({ ...current, ...change }))}
        diffView={diffView}
        onDiffViewChange={(change) => setDiffView((current) => ({ ...current, ...change }))}
        composer={composer}
        runs={runs}
        busyRunIds={[]}
        looseRunsShown
        reviewRequest={reviewRequest}
        runErrors={runErrors}
        copyQuestions={copyQuestions}
        onHideRunError={() => undefined}
        onHideCopyQuestion={() => undefined}
        onRunAction={() => undefined}
        notice={notice}
      />
      {/* These are in the settings of the app. */}
      <EffortKeyFields preferences={preferences} savePreferences={setPreferences} />
    </>
  )
}

export type RailOptions = ThreadsOptions & {
  composer?: Partial<ChatSettings>
  /** The vendors with their models. */
  options?: ChatApi['options']
  /** Which agents are on this computer. */
  agents?: CarbonideApi['agents']
  preferences?: Partial<ChatPreferences>
  /** The agent that the host names. */
  agent?: ChatAgent
  view?: Partial<ChatViewPreferences>
  runs?: AgentRunSnapshot[]
  runErrors?: Record<string, RunMessage>
  copyQuestions?: Record<string, RunMessage>
  /** Whether the tools of the open thread and the options of its message are shown, which most tests of them need. */
  tools?: boolean
}

export async function setupRail(
  root: string | null = '/tmp/one',
  store = memoryStore(),
  {
    options,
    agents,
    preferences,
    agent,
    view: viewPreferences,
    runs = [],
    runErrors = {},
    copyQuestions = {},
    composer = {},
    tools = true,
    ...threadsOptions
  }: RailOptions = {}
) {
  const user = userEvent.setup()
  const chat = fakeChat(options, agent)
  const workspace = fakeWorkspace()
  const notice = vi.fn()
  const initial = { ...DEFAULT_CHAT_PREFERENCES, ...preferences }
  let saved = initial
  const files = stubFilesApi()
  files.pathFor.mockImplementation((file) => `/files/${file.name}`)
  const api: RailApi = { chat: chat.api, threads: store, files, workspace, agents }
  const rail = (shown: string | null, changed: ThreadsOptions = {}) => (
    <Rail
      api={api}
      root={shown}
      notice={notice}
      initial={initial}
      initialView={{ ...DEFAULT_CHAT_VIEW, ...viewPreferences }}
      options={{ ...threadsOptions, ...changed }}
      runs={runs}
      runErrors={runErrors}
      copyQuestions={copyQuestions}
      composer={{ ...DEFAULT_CHAT_SETTINGS, ...composer }}
      onSave={(next) => {
        saved = next
      }}
    />
  )
  const view = render(rail(root))
  // The saved threads are read first.
  await act(async () => undefined)
  const toolsButton = screen.queryByRole('button', { name: 'Thread tools' })
  if (tools && toolsButton) {
    fireEvent.click(toolsButton)
  }
  const optionsButton = screen.queryByRole('button', { name: 'More options' })
  if (tools && optionsButton) {
    fireEvent.click(optionsButton)
  }
  return {
    api: chat.api,
    files,
    workspace,
    store,
    user,
    notice,
    close: () => view.unmount(),
    release: (chatId: string) => act(async () => chat.publish({ chatId, event: { type: 'chat.released' } })),
    preferences: () => saved,
    open: (next: string | null, changed?: ThreadsOptions) => act(async () => view.rerender(rail(next, changed))),
    publish: (event: ChatEvent) => act(() => chat.publish(event)),
    emit: (chatId: string, event: Unsent) => act(() => chat.emit(chatId, event)),
    send: async (text: string): Promise<string> => {
      await user.type(screen.getByLabelText('Message'), text)
      await user.click(screen.getByRole('button', { name: 'Send' }))
      return chat.api.send.mock.lastCall?.[0].chatId ?? ''
    }
  }
}

export const log = (name = 'Conversation'): HTMLElement => screen.getByRole('log', { name })

export const lines = (name?: string): Array<string | null> =>
  [...log(name).querySelectorAll('p')].map((line) => line.textContent)
