import { useMemo } from 'react'
import type { Thread } from '../../../shared/threads'
import { EMPTY_CATALOG, type Chat } from '../chat'
import { EMPTY_CHAT } from '../chatState'
import { EMPTY_DRAFT, draftOf } from '../draft'
import { canStop, chatState, type ThreadManager, type ThreadsState } from './manager'
import { choiceOf } from './model'

const NOTHING_SENT: Chat['sent'] = {}
const NO_CITATIONS: string[] = []
const NO_COMMENTS: Chat['comments'] = []
const NO_MODELS:Chat['delegateModels'] = []

type Shown =
  | 'activeId'
  | 'state'
  | 'choice'
  | 'sent'
  | 'enabled'
  | 'isSide'
  | 'delegated'
  | 'canStop'
  | 'delegateModels'
  | 'modeLimit'
  | 'allowDelegates'
  | 'agent'
  | 'mode'
  | 'draft'
  | 'reading'
  | 'quote'
  | 'citations'
  | 'comments'
  | 'root'
  | 'catalog'
  | 'agents'

/** What the user can do in one thread. Nothing happens while no thread can be changed. */
function actionsOf(manager: ThreadManager | null, id: string | null): Omit<Chat, Shown> {
  const run =
    <Args extends unknown[]>(action: (to: ThreadManager, id: string, ...args: Args) => void) =>
    (...args: Args): void => {
      if (manager && id !== null) {
        action(manager, id, ...args)
      }
    }
  const ask =
    <Args extends unknown[], Result>(action: (to: ThreadManager, id: string, ...args: Args) => Result, none: Result) =>
    (...args: Args): Result =>
      manager && id !== null ? action(manager, id, ...args) : none
  return {
    pick: manager?.pick ?? { current: () => null },
    choose: run((to, thread, choice) => to.choose(thread, choice)),
    follow: (target) => manager?.follow(target),
    setMode: run((to, thread, mode) => to.setMode(thread, mode)),
    findAgent: run((to, thread) => to.findAgent(thread)),
    setDraft: run((to, thread, change) => to.editMessage(thread, change)),
    countReading: run((to, thread, change) => to.countReading(thread, change)),
    dropQuote: run((to, thread) => to.setDraft(thread, { quote: null })),
    cite: run((to, thread, text) => to.cite(thread, text)),
    uncite: run((to, thread, index) => to.uncite(thread, index)),
    uncomment: run((to, thread, index) => to.uncomment(thread, index)),
    addChip: run((to, thread, chip) => to.addChip(thread, chip)),
    takeFocus: ask((to, thread) => to.takeFocus(thread), false),
    findThread: (thread) => manager?.find(thread),
    openThread: (thread) => manager?.open(thread),
    openSubagent: run((to, thread, subagent) => to.openSubagent(thread, subagent)),
    fork: run((to, thread, index) => to.fork(thread, index)),
    rewind: ask((to, thread, index, revertFiles) => to.rewind(thread, index, revertFiles), Promise.resolve(false)),
    sendToEach: run((to, thread, followUp, picked, others, mode) =>
      to.submit(thread, { followUp, picked, others, mode })
    ),
    canSteer: ask((to, thread, draft) => to.canSteer(thread, draft), false),
    takesGoal: ask((to, thread, draft) => to.takesGoal(thread, draft), false),
    cautionFor: ask<Parameters<Chat['cautionFor']>, string | null>(
      (to, thread, draft) => to.cautionFor(thread, draft),
      null
    ),
    sendNow: run((to, thread, entry) => to.sendNow(thread, entry)),
    resend: run((to, thread, item) => to.resend(thread, item)),
    editQueued: run((to, thread, entry) => to.editQueued(thread, entry)),
    typeQueued: run((to, thread, text) => to.typeQueued(thread, text)),
    saveQueued: run((to, thread) => to.saveQueued(thread)),
    removeQueued: run((to, thread, entry) => to.removeQueued(thread, entry)),
    resume: run((to, thread) => to.resumeQueue(thread)),
    stop: run((to, thread) => to.stop(thread)),
    answer: run((to, thread, request, reply) => to.answer(thread, request, reply)),
    alwaysAllow: run((to, thread, request) => to.alwaysAllow(thread, request)),
    useApp: async (server, action) =>
      manager && id !== null
        ? manager.useApp(id, server, action)
        : { ok: false, error: 'This thread can only be read.' },
    decline: run((to, thread, request, draft) => to.decline(thread, request, draft)),
    attach: run((to, thread, request) => to.pickAnswerFiles(thread, request)),
    detach: run((to, thread, request, path) => to.dropAnswerFile(thread, request, path)),
    compact: run((to, thread) => to.compact(thread)),
    setGoal: ask((to, thread, objective, paused, draft) => to.setGoal(thread, objective, paused, draft), false),
    clear: run((to, thread, draft, fork) => to.clear(thread, draft, fork)),
    note: run((to, thread, text) => to.note(thread, text)),
    history: () => manager?.history() ?? [],
    earlier: () => (manager && id !== null ? manager.earlier(id) : []),
    loadCatalog: () => manager?.loadCatalog(),
    loadAgents: () => manager?.loadAgents()
  }
}

/** One thread as the rail shows it. Its actions stay the same objects while the thread is on screen. */
export function useThreadChat(manager: ThreadManager | null, state: ThreadsState | null, thread: Thread | null): Chat {
  const id = thread?.id ?? null
  const live = id === null ? undefined : state?.live[id]
  const actions = useMemo(() => actionsOf(manager, id), [manager, id])
  const shown = useMemo(() => (thread && state ? chatState(state, thread) : EMPTY_CHAT), [thread, live])
  const written = thread?.draft
  const draft = useMemo(() => (written ? draftOf(written) : EMPTY_DRAFT), [written])
  const enabled = manager !== null && thread !== null
  return {
    ...actions,
    activeId: id,
    state: shown,
    choice: thread && choiceOf(thread),
    sent: thread?.sent ?? NOTHING_SENT,
    enabled,
    isSide: thread !== null && thread.parentId !== null,
    delegated: thread?.delegated === true,
    canStop: enabled && state !== null && canStop(state, thread),
    // Only a thread of the list can delegate.
    delegateModels: (enabled && thread.parentId === null && !thread.delegated && state?.target.models) || NO_MODELS,
    modeLimit: enabled ? manager.modeLimit(thread.id) : undefined,
    allowDelegates: manager?.canAllowDelegates() ? manager.allowDelegates : null,
    agent: enabled ? manager.agentOf(thread.id) : null,
    mode: enabled ? manager.modeOf(thread.id) : null,
    draft,
    reading: id !== null && (state?.reading[id] ?? 0) > 0,
    quote: written?.quote ?? null,
    citations: written?.citations ?? NO_CITATIONS,
    comments: written?.comments ?? NO_COMMENTS,
    root: manager?.root ?? null,
    catalog: state?.catalog ?? EMPTY_CATALOG,
    agents: state?.agents ?? null
  }
}
