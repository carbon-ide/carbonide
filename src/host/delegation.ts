import { randomUUID } from 'node:crypto'
import {
  PERMISSION_MODE_LABELS,
  isAdapterProvider,
  widestMode,
  type AdapterEvent,
  type PermissionMode
} from '../shared/adapters'
import {
  PROVIDER_LABELS,
  type ChatAnswerRequest,
  type ChatEvent,
  type ChatResult,
  type ChatSendRequest,
  type ModelChoice
} from '../shared/chat'
import type { SessionHost } from './adapters/session'
import { createDelegateServer, type DelegateInput, type DelegateTools, type ToolReply } from './delegate-server'

/** Some agents give up on a tool after a minute, so a call returns before that and the agent asks again. */
const WAIT_MS = 45_000
/** Each child has a copy of the project and an agent of its own. */
const MAX_RUNNING = 8
const MAX_RESULT_LENGTH = 50_000

/** The turn that delegates. */
export type DelegatingTurn = {
  /** Its own for each turn. Turns that resume a session share the `sessionId`. */
  id: string
  sessionId: string
  root: string
  folder: ChatSendRequest['folder']
  agent: ModelChoice
  permissionMode: PermissionMode
  /** The models that the user named in the prompt. */
  delegateTo: ModelChoice[]
}

type Task = {
  /** Also the id of the child chat. */
  id: string
  parentId: string
  /** The approval that the task waits for. */
  ask: { requestId: string; settle: (answer: Approval) => void } | null
  /** The mode that the child started in. */
  permissionMode: PermissionMode
  /** What the user wrote when declining the task. Null once a call of the agent returned it. */
  unread: string | null
  done: boolean
  finished: Promise<ToolReply>
  finish: (reply: ToolReply) => void
}

type Approval = { allowed: true } | { allowed: false; reason: string }

export type DelegationOptions = {
  waitMs?: number
  /** The running turn of a chat, or null when it has none that can still start work. */
  turnOf: (chatId: string) => DelegatingTurn | null
  describe: SessionHost['describe']
  publish: (event: ChatEvent) => void
  /** `stopped` is whether the turn was stopped before or while it started. */
  start: (request: ChatSendRequest) => Promise<{ result: ChatResult; stopped: boolean }>
  /** Stops the turn of a chat. Returns false when none runs. */
  stop: (chatId: string) => boolean
  /** The last thing that the agent of a chat wrote. */
  lastReply: (chatId: string) => string | null
  /** Shows a page in the thread. It is no work for another agent, but the same server offers it. */
  show: DelegateTools['show']
}

export type Delegation = ReturnType<typeof createDelegation>

function refused(text: string): ToolReply {
  return { text, isError: true }
}

/** Lets an agent start child chats. Each one is an ordinary chat with its own run, so the user can go on with it. */
export function createDelegation(options: DelegationOptions) {
  const { turnOf, describe, publish, start, stop, lastReply, show, waitMs = WAIT_MS } = options
  const tasks = new Map<string, Task>()
  const server = createDelegateServer({ delegate, wait, show })

  const tasksOf = (parentId: string): Task[] => [...tasks.values()].filter((task) => task.parentId === parentId)

  /** What the agent asked for, or else the model that the user named, or else the model of the parent. */
  function choose({ provider, model }: DelegateInput, { agent, delegateTo }: DelegatingTurn): ModelChoice | null {
    const known = [...delegateTo, agent]
    const match = known.find(
      (choice) => (!provider || choice.provider === provider) && (!model || choice.model === model)
    )
    if (match) {
      return match
    }
    const target = provider ?? agent.provider
    return isAdapterProvider(target) ? { provider: target, ...(model ? { model } : {}) } : null
  }

  /** The child that the task gets, or why it gets none. */
  async function plan(
    input: DelegateInput,
    turn: DelegatingTurn
  ): Promise<{ choice: ModelChoice; label: string; permissionMode: PermissionMode } | string> {
    const choice = choose(input, turn)
    if (!choice) {
      return `Carbonide has no agent of the vendor "${input.provider}".`
    }
    const { available, login, capabilities } = await describe(choice.provider)
    const label = PROVIDER_LABELS[choice.provider]
    if (!available || (login && login.state !== 'ready')) {
      return `${label} is not ready. ${login?.hint ?? ''}`.trim()
    }
    const { models, permissionModes, customModels } = capabilities
    const named = [turn.agent, ...turn.delegateTo].includes(choice)
    if (choice.model && !named && !customModels && models.length > 0 && !models.some(({ id }) => id === choice.model)) {
      return `${label} has no model "${choice.model}". It has ${models.map(({ id }) => id).join(', ')}.`
    }
    // A Cursor team can turn the review of Auto off, which Carbonide cannot see. Only a parent that runs in Cursor's own
    // Auto is no stricter than that.
    const unsure = choice.provider === 'cursor' && turn.agent.provider !== 'cursor' && turn.permissionMode === 'auto'
    const offered = unsure ? permissionModes.filter((mode) => mode !== 'auto') : permissionModes
    const permissionMode = widestMode(offered, turn.permissionMode)
    if (!permissionMode) {
      const limit = PERMISSION_MODE_LABELS[turn.permissionMode]
      return `${label} offers no permission mode that is as strict as ${limit}, which this thread uses.`
    }
    return { choice, label: choice.model ? `${label} · ${choice.model}` : label, permissionMode }
  }

  function askUser(task: Task, sessionId: string, detail: string): Promise<Approval> {
    return new Promise((resolve) => {
      const requestId = `delegate:${randomUUID()}`
      task.ask = {
        requestId,
        settle: (answer) => {
          task.ask = null
          resolve(answer)
        }
      }
      publish({
        chatId: task.parentId,
        event: { type: 'permission', sessionId, requestId, tool: 'Delegate', detail, delegate: true }
      })
    })
  }

  async function delegate(parentId: string, input: DelegateInput): Promise<ToolReply> {
    const turn = turnOf(parentId)
    if (!turn) {
      return refused('The turn that delegates is over.')
    }
    const planned = await plan(input, turn)
    // The user can stop the turn while the vendor answers, and start another one in a stricter mode.
    if (turnOf(parentId)?.id !== turn.id) {
      return refused('The turn that delegates is over.')
    }
    if (typeof planned === 'string') {
      return refused(planned)
    }
    if (tasksOf(parentId).filter((task) => !task.done).length >= MAX_RUNNING) {
      return refused(`${MAX_RUNNING} tasks already run. Wait for one of them first.`)
    }
    let resolve: (reply: ToolReply) => void = () => undefined
    const finished = new Promise<ToolReply>((settle) => {
      resolve = settle
    })
    const task: Task = {
      id: randomUUID(),
      parentId,
      ask: null,
      permissionMode: planned.permissionMode,
      unread: null,
      done: false,
      finished,
      finish: (reply) => {
        task.done = true
        resolve(reply)
      }
    }
    tasks.set(task.id, task)
    void run(task, input, turn, planned).catch((error: unknown) =>
      task.finish(refused(error instanceof Error ? error.message : 'The task could not be started.'))
    )
    return report(task)
  }

  async function run(
    task: Task,
    { prompt, title }: DelegateInput,
    turn: DelegatingTurn,
    { choice, label, permissionMode }: Exclude<Awaited<ReturnType<typeof plan>>, string>
  ): Promise<void> {
    const { root, folder, sessionId } = turn
    // Full access asks for nothing.
    if (turn.permissionMode !== 'full-access') {
      const detail = `${label}, ${PERMISSION_MODE_LABELS[permissionMode]}\n\n${prompt}`
      const approval = await askUser(task, sessionId, detail)
      if (!approval.allowed) {
        task.finish(refused(approval.reason))
        return
      }
    }
    const child = { chatId: task.id, title: title ?? null, prompt, permissionMode, ...choice }
    publish({ chatId: task.parentId, event: { type: 'chat.delegated', child } })
    const { result, stopped } = await start({ chatId: task.id, root, folder, prompt, permissionMode, ...choice })
    if (!result.ok) {
      const { error } = result
      // The window shows the child as running until its session ends, and this one may never have had a session.
      publish({
        chatId: task.id,
        event: {
          type: 'session.ended',
          sessionId: task.id,
          ...(stopped ? { reason: 'cancelled' } : { reason: 'error', error })
        }
      })
      task.finish(refused(stopped ? 'The task was stopped.' : `The task did not start. ${error}`))
    }
  }

  async function report(task: Task): Promise<ToolReply> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs)
    })
    const reply = await Promise.race([task.finished, late])
    clearTimeout(timer)
    if (reply) {
      task.unread = null
      return reply
    }
    const state = task.ask ? 'The user has not approved the task yet.' : 'The task still works.'
    return { text: `${state} Call wait_for_task with the task_id "${task.id}" to get its result.` }
  }

  async function wait(parentId: string, taskId: string): Promise<ToolReply> {
    const task = tasks.get(taskId)
    return task?.parentId === parentId ? report(task) : refused('This thread has no such task.')
  }

  function dropAsks(parentId: string, reason: string): void {
    for (const task of tasksOf(parentId)) {
      if (task.ask) {
        const { requestId, settle } = task.ask
        const sessionId = turnOf(parentId)?.sessionId ?? parentId
        settle({ allowed: false, reason })
        publish({ chatId: parentId, event: { type: 'request.resolved', sessionId, requestId } })
      }
    }
  }

  /** Stops everything that a chat delegated. Returns false when nothing ran. */
  function stopTasks(parentId: string): boolean {
    dropAsks(parentId, 'The user stopped the turn.')
    return tasksOf(parentId).filter((task) => stop(task.id)).length > 0
  }

  return {
    serversFor: server.serversFor,

    /** The mode that a child started in. Undefined for a chat that this host did not delegate. */
    startedMode: (chatId: string): PermissionMode | undefined => tasks.get(chatId)?.permissionMode,

    /** Takes the answer to an approval of a task. Null when the request is not one. */
    answer: (request: ChatAnswerRequest): ChatResult | null => {
      const { chatId, requestId } = request
      const task = tasksOf(chatId).find((entry) => entry.ask?.requestId === requestId)
      if (!task?.ask) {
        return requestId.startsWith('delegate:')
          ? { ok: false, error: 'That permission request is not waiting for an answer.' }
          : null
      }
      if (!('decision' in request)) {
        return { ok: false, error: 'Permission answers must be allow or deny.' }
      }
      const feedback = request.feedback?.trim()
      task.unread = (request.decision === 'deny' && feedback) || null
      task.ask.settle(
        request.decision === 'allow'
          ? { allowed: true }
          : {
              allowed: false,
              reason: feedback ? `The user denied this task and wrote: ${feedback}` : 'The user denied this task.'
            }
      )
      return { ok: true }
    },

    /** The replies to declined tasks that no call of the agent returned. Each one is given only once. */
    takeUnread: (chatId: string): string[] =>
      tasksOf(chatId).flatMap((task) => {
        const { unread } = task
        task.unread = null
        return unread === null ? [] : [unread]
      }),

    /** A turn of any chat ended. */
    ended: (chatId: string, event: Extract<AdapterEvent, { type: 'session.ended' }>): void => {
      const { reason, error = 'The agent stopped with an error.' } = event
      const task = tasks.get(chatId)
      if (task && !task.done) {
        const result = lastReply(chatId)?.slice(-MAX_RESULT_LENGTH)
        task.finish(
          reason === 'completed'
            ? { text: result || 'The task is done, but the agent wrote no reply.' }
            : refused(
                [reason === 'cancelled' ? 'The task was stopped.' : `The task failed. ${error}`, result]
                  .filter(Boolean)
                  .join('\n\n')
              )
        )
      }
      if (reason === 'cancelled') {
        stopTasks(chatId)
      } else {
        // The children go on, but nobody waits for one that has not started.
        dropAsks(chatId, 'The turn that delegates is over.')
      }
    },

    stopTasks,

    /** The chat belongs to a project that is no longer open. */
    forget: (chatId: string): void => {
      server.forget(chatId)
      dropAsks(chatId, 'The project was closed.')
      for (const task of [...tasksOf(chatId), ...(tasks.has(chatId) ? [tasks.get(chatId)!] : [])]) {
        task.finish(refused('The project was closed.'))
        tasks.delete(task.id)
      }
    },

    close: (): void => {
      server.close()
      tasks.clear()
    }
  }
}
