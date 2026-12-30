import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import { FAKE_CAPABILITIES, type AdapterEvent, type AdapterProvider } from '../shared/adapters'
import type { ChatSetup } from '../shared/chat'
import {
  HOST_MESSAGE,
  type ChatEvent,
  type ChatSendRequest,
  type HostEvent,
  type HostRequest,
  type HostResponse
} from '../shared/ipc'
import type { AdapterSessionContext, AgentAdapter } from './adapters/types'
import { initGitProject } from './agent-runs.fixtures'
import type { FolderIdentity } from './run-files'
import { createHostRuntime, type HostRuntimeOptions } from './runtime'

export const CHAT = 'chat-1'
export const PAGE = 'app/page.tsx'
const hosts: Array<ReturnType<typeof createHostRuntime>> = []

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.stop()))
  hosts.length = 0
})

/** Git can take many seconds on a busy computer. This stays below the time limit of a test. */
export const WAIT_MS = 15_000

export async function until<Match>(find: () => Match | undefined | false | null): Promise<Match> {
  const started = Date.now()
  for (;;) {
    // The host runs git synchronously, so the time can be over when its answer is already here. Look before giving up.
    const expired = Date.now() - started >= WAIT_MS
    const match = find()
    if (match) {
      return match
    }
    if (expired) {
      throw new Error('Timed out.')
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Runs `work` as the agent's turn. A cancel ends the turn after `onCancel`. */
export function scripted(
  work: (context: AdapterSessionContext) => void | Promise<void>,
  onCancel: (context: AdapterSessionContext) => void | Promise<void> = () => undefined
): AgentAdapter & { turns: Array<{ kind: 'start' | 'resume'; context: AdapterSessionContext }> } {
  const turns: Array<{ kind: 'start' | 'resume'; context: AdapterSessionContext }> = []
  const run = (kind: 'start' | 'resume') => async (context: AdapterSessionContext) => {
    turns.push({ kind, context })
    let cancelled = false
    const end = (reason: 'completed' | 'cancelled'): void =>
      context.emit({ type: 'session.ended', sessionId: context.sessionId, reason })
    void Promise.resolve(work(context)).then(() => {
      if (!cancelled) {
        end('completed')
      }
    })
    return {
      sessionId: context.sessionId,
      cwd: context.cwd,
      answerPermission: () => undefined,
      answerQuestion: () => undefined,
      cancel: () => {
        if (!cancelled) {
          cancelled = true
          void Promise.resolve(onCancel(context)).then(() => end('cancelled'))
        }
      }
    }
  }
  return { provider: 'fake', capabilities: () => FAKE_CAPABILITIES, start: run('start'), resume: run('resume'), turns }
}

export const say = (context: AdapterSessionContext, text: string): void =>
  context.emit({ type: 'text', sessionId: context.sessionId, text })

export const forever = (): Promise<void> => new Promise(() => undefined)

export async function openChat(
  adapters: AgentAdapter[],
  options: HostRuntimeOptions = {},
  root = initGitProject('one')
) {
  const host = createHostRuntime({
    watch: () => ({ ready: Promise.resolve(), failed: () => false, close: async () => undefined }),
    runsDir: mkdtempSync(join(tmpdir(), 'carbonide-chat-runs-')),
    adapters,
    home: mkdtempSync(join(tmpdir(), 'carbonide-chat-home-')),
    ...options
  })
  hosts.push(host)
  const responses = new Map<string, HostResponse>()
  /** The folder that the window shows for each opened path. */
  const shown = new Map<string, FolderIdentity | null>()
  const chatEvents: ChatEvent[] = []
  const adapterEvents: AdapterEvent[] = []
  /** What the main process answers when the host asks for the settings. */
  const settings: { now: ChatSetup | null } = { now: null }
  let post: ((event: { data: unknown }) => void) | undefined
  host.attachPort({
    on: (_event, listener) => {
      post = listener
    },
    start: () => undefined,
    postMessage: (message) => {
      const envelope = message as HostResponse | { event: HostEvent }
      if ('id' in envelope) {
        responses.set(envelope.id, envelope)
      } else if (envelope.event.type === 'chat.event') {
        chatEvents.push(envelope.event.payload)
      } else if (envelope.event.type === 'chat.setup-wanted') {
        const { id } = envelope.event.payload
        post?.({ data: { type: HOST_MESSAGE.request, request: { id, type: 'chat.setup', setup: settings.now } } })
      } else if (envelope.event.type === 'adapter.event') {
        adapterEvents.push(envelope.event.payload)
      }
    }
  })

  let nextId = 0
  type Unsent = HostRequest extends infer Request ? (Request extends { id: string } ? Omit<Request, 'id'> : never) : never
  /** Goes through the port, so requests wait for each other as they do in the app. */
  const request = async (payload: Unsent): Promise<HostResponse> => {
    nextId += 1
    const id = `request-${nextId}`
    post?.({ data: { type: HOST_MESSAGE.request, request: { ...payload, id } } })
    const response = await until(() => responses.get(id))
    if ((response.type === 'project.opened' || response.type === 'project.state') && response.root) {
      shown.set(response.root, response.folder)
    }
    return response
  }
  const chat = async (payload: Unsent) => {
    const response = await request(payload)
    if (response.type !== 'chat.done') {
      throw new Error(`Unexpected ${response.type}`)
    }
    return response.result
  }
  type SendFields = Omit<Partial<ChatSendRequest>, 'prompt' | 'provider'> & { provider?: AdapterProvider | null }
  const send = (prompt: string, { provider = 'fake', ...fields }: SendFields = {}) =>
    chat({
      type: 'chat.send',
      chatId: CHAT,
      root,
      folder: shown.get(fields.root ?? root) ?? null,
      ...fields,
      prompt,
      ...(provider === null ? {} : { provider })
    })
  const events = <Type extends AdapterEvent['type']>(type: Type) =>
    chatEvents.map(({ event }) => event).filter((event): event is Extract<AdapterEvent, { type: Type }> => event.type === type)
  const waitFor = <Type extends AdapterEvent['type']>(type: Type, nth = 0) => until(() => events(type)[nth])
  const runs = async () => {
    const listed = await request({ type: 'agent-run.list' })
    if (listed.type !== 'agent-run.state') {
      throw new Error(`Unexpected ${listed.type}`)
    }
    return listed.runs
  }

  await request({ type: 'project.open', path: root })
  return { root, host, request, chat, send, events, waitFor, runs, chatEvents, adapterEvents, settings }
}
