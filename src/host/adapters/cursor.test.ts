import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentOptions,
  InteractionUpdate,
  SDKMessage,
  SDKUserMessage,
  ToolApprovalDecision,
  ToolApprovalRequest
} from '@cursor/sdk'
import { describe, expect, it, vi } from 'vitest'
import type { AdapterEvent, AdapterStartRequest } from '../../shared/adapters'
import {
  CURSOR_LOGIN_HINT,
  SUPERVISED_EXCLUDED_TOOLS,
  SUPERVISED_TOOLS,
  createCursorAdapter,
  type CursorAdapterOptions
} from './cursor'
import { CURSOR_SDK_FEATURES, type CursorAgent, type CursorRun, type CursorSdk } from './cursor-sdk'
import { createSessionHost } from './session'

type RunTools = {
  approve: (request: ToolApprovalRequest) => Promise<ToolApprovalDecision>
  signal: AbortSignal
  /** Sends an update that is not in the stream of the run. */
  delta: (update: object) => void
}

type Script = (tools: RunTools) => AsyncGenerator<SDKMessage, void>

const ids = { agent_id: 'agent-1', run_id: 'run-1' }

function say(text: string): SDKMessage {
  return { type: 'assistant', ...ids, message: { role: 'assistant', content: [{ type: 'text', text }] } }
}

function call(
  callId: string,
  name: string,
  status: 'running' | 'completed' | 'error',
  args: Record<string, unknown>
): SDKMessage {
  return { type: 'tool_call', ...ids, call_id: callId, name, status, args }
}

function shell(command: string): ToolApprovalRequest {
  return { kind: 'shell', command, workingDirectory: '/worktree' }
}

async function* untilAborted(signal: AbortSignal): AsyncGenerator<SDKMessage, void> {
  await new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
}

function fakeSdk(script: Script, overrides: Partial<CursorSdk> = {}, run: Partial<CursorRun> = {}) {
  const created: AgentOptions[] = []
  const resumed: Array<{ agentId: string; options: AgentOptions }> = []
  const sent: SDKUserMessage[] = []
  const disposed = vi.fn(async () => undefined)

  function agent(options: AgentOptions): CursorAgent {
    return {
      agentId: 'agent-1',
      send: async (message, sendOptions) => {
        sent.push(message as SDKUserMessage)
        const signal = sendOptions?.signal ?? new AbortController().signal
        return {
          stream: () =>
            script({
              signal,
              delta: (update) => void sendOptions?.onDelta?.({ update: update as InteractionUpdate }),
              approve: (request) => {
                const handler = options.local?.onToolApproval
                // Like the SDK: without a handler, tools run without asking.
                return handler ? handler(request, { signal }) : Promise.resolve({ kind: 'approved' })
              }
            }),
          wait: async () => ({ id: 'run-1', status: 'finished' }),
          cancel: async () => undefined,
          ...run
        }
      },
      [Symbol.asyncDispose]: disposed
    }
  }

  const sdk: CursorSdk = {
    createAgent: async (options) => {
      created.push(options)
      return agent(options)
    },
    resumeAgent: async (agentId, options) => {
      resumed.push({ agentId, options })
      return agent(options)
    },
    listModels: async () => [
      { id: 'composer-2', displayName: 'Composer 2' },
      { id: 'default', displayName: 'Auto' }
    ],
    isLoggedIn: async () => true,
    ...overrides
  }
  return { sdk, created, resumed, sent, disposed }
}

function worktree(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'carbonide-cursor-'))
  writeFileSync(join(cwd, 'AGENTS.md'), 'Stay in the worktree.')
  return cwd
}

function open(sdk: CursorSdk, options: CursorAdapterOptions = {}) {
  const host = createSessionHost({
    adapters: [createCursorAdapter({ load: async () => sdk, env: {}, ...options })],
    env: {},
    run: async () => ({ code: null, stdout: '', stderr: '', timedOut: false, missing: true })
  })
  const events: AdapterEvent[] = []
  host.onEvent((event) => events.push(event))

  async function start(request: Partial<AdapterStartRequest> = {}): Promise<string> {
    const result = await host.start({
      provider: 'cursor',
      cwd: worktree(),
      prompt: 'Update the brief',
      permissionMode: 'supervised',
      ...request
    })
    if (!result.ok) {
      throw new Error(result.error)
    }
    return result.sessionId
  }

  function next<T extends AdapterEvent['type']>(type: T, index = 0): Promise<Extract<AdapterEvent, { type: T }>> {
    return vi.waitFor(() => {
      const found = events.filter((event) => event.type === type)[index]
      if (!found) {
        throw new Error(`No ${type} event ${index} yet.`)
      }
      return found as Extract<AdapterEvent, { type: T }>
    })
  }

  return { host, events, start, next }
}

describe('createCursorAdapter', () => {
  it('starts, streams, waits for permission, and finishes in the run worktree', async () => {
    const executed: string[] = []
    const fake = fakeSdk(async function* ({ approve }) {
      yield say('Looking.')
      yield call('c1', 'shell', 'running', { command: 'npm test' })
      const decision = await approve(shell('npm test'))
      if (decision.kind === 'approved') {
        executed.push('npm test')
      }
      yield call('c1', 'shell', 'completed', { command: 'npm test' })
      yield say('Done.')
    })
    const { host, events, start, next } = open(fake.sdk)
    const cwd = worktree()
    const sessionId = await start({ cwd })

    const permission = await next('permission')
    expect(permission).toMatchObject({
      tool: 'Shell',
      detail: 'npm test\nin /worktree',
      subject: { kind: 'command', text: 'npm test', rest: 'in /worktree' }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(executed).toEqual([])
    expect(events.some((event) => event.type === 'session.ended')).toBe(false)

    expect(host.answerPermission(sessionId, permission.requestId, 'allow')).toEqual({ ok: true })
    expect(await next('session.ended')).toMatchObject({ reason: 'completed' })
    expect(executed).toEqual(['npm test'])
    expect(events.filter((event) => event.type === 'text').map((event) => event.text)).toEqual(['Looking.', 'Done.'])
    expect(events.filter((event) => event.type === 'tool')).toEqual([
      { type: 'tool', sessionId, callId: 'c1', name: 'shell', target: 'npm test' }
    ])
    expect(fake.created[0]?.local?.cwd).toBe(cwd)
    expect(fake.disposed).toHaveBeenCalledTimes(1)
  })

  it('passes a denial to Cursor', async () => {
    const decisions: ToolApprovalDecision[] = []
    const fake = fakeSdk(async function* ({ approve }) {
      decisions.push(await approve({ kind: 'delete', path: '/worktree/a.ts' }))
    })
    const { host, start, next } = open(fake.sdk)
    const sessionId = await start()
    host.answerPermission(sessionId, (await next('permission')).requestId, 'deny')
    await next('session.ended')
    expect(decisions).toEqual([{ kind: 'rejected', reason: 'The user denied this operation.' }])
  })

  it('gives Cursor what the user wrote with a denial', async () => {
    const decisions: ToolApprovalDecision[] = []
    const fake = fakeSdk(async function* ({ approve }) {
      decisions.push(await approve(shell('rm -rf build')), await approve(shell('ls')))
    })
    const { host, start, next } = open(fake.sdk)
    const sessionId = await start()
    host.answerPermission(sessionId, (await next('permission')).requestId, 'deny', 'Keep the build')
    host.answerPermission(sessionId, (await next('permission', 1)).requestId, 'deny')
    await next('session.ended')
    expect(decisions).toEqual([
      { kind: 'rejected', reason: 'The user denied this operation and wrote: Keep the build' },
      { kind: 'rejected', reason: 'The user denied this operation.' }
    ])
  })

  it('reports reasoning and the result of each tool call', async () => {
    const done = (callId: string, name: string, result: unknown): SDKMessage =>
      ({ ...call(callId, name, 'completed', { path: 'a.ts' }), result }) as SDKMessage
    const fake = fakeSdk(async function* () {
      yield { type: 'thinking', ...ids, text: 'Look first' }
      yield done('c1', 'shell', { status: 'success', value: { exitCode: 1, stdout: 'out', stderr: 'err' } })
      yield done('c2', 'edit', { status: 'success', value: { diffString: '-one\n+two' } })
      yield done('c3', 'read', { status: 'error', error: { message: 'No such file' } })
      yield done('c4', 'grep', undefined)
    })
    const { events, start, next } = open(fake.sdk)
    const sessionId = await start()
    await next('session.ended')
    expect(events).toContainEqual({ type: 'reasoning', sessionId, text: 'Look first' })
    const ended = { type: 'tool.ended', sessionId }
    expect(events.filter((event) => event.type === 'tool.ended')).toEqual([
      { ...ended, callId: 'c1', status: 'error', output: 'out\nerr', exitCode: 1 },
      { ...ended, callId: 'c2', status: 'completed', diff: '-one\n+two' },
      { ...ended, callId: 'c3', status: 'error', output: 'No such file' },
      { ...ended, callId: 'c4', status: 'completed' }
    ])
  })

  it('says when a usage limit ended the run', async () => {
    const limited = Object.assign(new Error('Usage limit exceeded'), {
      name: 'RateLimitError',
      rateLimit: { reset: 1_800_000_000 }
    })
    const fake = fakeSdk(async function* () {
      throw limited
    })
    const { start, next } = open(fake.sdk)
    await start()
    expect(await next('session.ended')).toMatchObject({ reason: 'error', usagePause: { resetsAt: 1_800_000_000 } })
  })

  it.each([
    'API_KEY_RATE_LIMIT',
    'FREE_USER_RATE_LIMIT_EXCEEDED',
    'FREE_USER_USAGE_LIMIT',
    'GENERIC_RATE_LIMIT_EXCEEDED',
    'GPT_4_VISION_PREVIEW_RATE_LIMIT',
    'OPENAI_RATE_LIMIT_EXCEEDED',
    'PRO_USER_RATE_LIMIT_EXCEEDED',
    'PRO_USER_USAGE_LIMIT',
    'RATE_LIMITED',
    'RATE_LIMITED_CHANGEABLE',
    'RESOURCE_EXHAUSTED'
  ])('says that a usage limit ended a run with status error and the code %s', async (code) => {
    const error = { message: 'Limit reached', code }
    const fake = fakeSdk(async function* () {}, {}, { wait: async () => ({ id: 'run-1', status: 'error', error }) })
    const { start, next } = open(fake.sdk)
    await start()
    expect(await next('session.ended')).toMatchObject({
      reason: 'error',
      error: 'Limit reached',
      usagePause: { resetsAt: null }
    })
  })

  it.each(['SOMETHING_NEW', undefined])('keeps a run that ends with the code %s a plain error', async (code) => {
    const error = { message: 'It broke', code }
    const fake = fakeSdk(async function* () {}, {}, { wait: async () => ({ id: 'run-1', status: 'error', error }) })
    const { start, next } = open(fake.sdk)
    await start()
    const ended = await next('session.ended')
    expect(ended).toMatchObject({ reason: 'error', error: 'It broke' })
    expect(ended.usagePause).toBeUndefined()
  })

  it('asks about parallel operations one at a time so each can be answered', async () => {
    const decisions: ToolApprovalDecision[] = []
    const fake = fakeSdk(async function* ({ approve }) {
      decisions.push(...(await Promise.all([approve(shell('first')), approve(shell('second'))])))
    })
    const { host, events, start, next } = open(fake.sdk)
    const sessionId = await start()
    const first = await next('permission')
    expect(events.filter((event) => event.type === 'permission')).toHaveLength(1)
    host.answerPermission(sessionId, first.requestId, 'allow')
    const second = await next('permission', 1)
    expect(second.detail).toContain('second')
    host.answerPermission(sessionId, second.requestId, 'deny')
    await next('session.ended')
    expect(decisions.map((decision) => decision.kind)).toEqual(['approved', 'rejected'])
  })

  it('gives Supervised an approval handler and only the tools that ask or change nothing', async () => {
    const fake = fakeSdk(async function* () {})
    const { start } = open(fake.sdk)
    await start({ permissionMode: 'supervised' })
    await start({ permissionMode: 'auto' })
    await start({ permissionMode: 'full-access' })
    const [supervised, auto, full] = fake.created
    expect(supervised?.local?.onToolApproval).toBeTypeOf('function')
    expect(supervised?.local?.autoReview).toBeUndefined()
    expect(supervised?.tools).toEqual(SUPERVISED_TOOLS)
    for (const ungated of ['edit', 'applyAgentDiff', 'fetch', 'webFetch', 'webSearch', 'generateImage']) {
      expect(supervised?.tools).not.toContain(ungated)
    }
    expect(supervised?.disallowedTools).toEqual(['writeShellStdin', 'listMcpResources', 'readMcpResource'])
    // Without this, subagents would keep the tools the main agent lost.
    expect(supervised?.local?.subagentInherit).toEqual({})
    expect(auto?.tools).toBeUndefined()
    expect(full?.tools).toBeUndefined()
    expect(auto?.local).toMatchObject({ autoReview: true })
    expect(auto?.local?.onToolApproval).toBeTypeOf('function')
    expect(full?.local?.onToolApproval).toBeUndefined()
    // A sandbox file in the user's home folder would approve commands in Supervised.
    expect(supervised?.local?.sandboxOptions).toEqual({ enabled: false })
    expect(full?.local?.sandboxOptions).toEqual({ enabled: false })
    expect(auto?.local?.sandboxOptions).toBeUndefined()
    // Repository settings could run hooks without asking.
    expect(fake.created.map((options) => options.local?.settingSources)).toEqual([[], [], []])
  })

  it('refuses a permission mode Cursor cannot enforce', async () => {
    const { start } = open(fakeSdk(async function* () {}).sdk)
    await expect(start({ permissionMode: 'accept-edits' })).rejects.toThrow('That permission mode is not available')
  })

  it('cancels a run that is streaming', async () => {
    const fake = fakeSdk(({ signal }) => untilAborted(signal))
    const { host, start, next } = open(fake.sdk)
    const sessionId = await start()
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1))
    expect(host.cancel(sessionId)).toEqual({ ok: true })
    expect(await next('session.ended')).toMatchObject({ reason: 'cancelled' })
    expect(fake.disposed).toHaveBeenCalledTimes(1)
  })

  it.each(['isLoggedIn', 'listModels', 'createAgent'] as const)(
    'sends nothing when the session is cancelled during %s',
    async (step) => {
      const fake = fakeSdk(async function* () {})
      const original = fake.sdk[step] as (...args: unknown[]) => Promise<unknown>
      let release = (): void => undefined
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const reached = vi.fn()
      const slow = async (...args: unknown[]): Promise<unknown> => {
        reached()
        await held
        return original(...args)
      }
      const { host, events, start, next } = open({ ...fake.sdk, [step]: slow })
      const starting = start()
      const { sessionId } = await next('session.started')
      await vi.waitFor(() => expect(reached).toHaveBeenCalled())
      host.cancel(sessionId)
      release()
      await starting
      expect(events.at(-1)).toMatchObject({ type: 'session.ended', reason: 'cancelled' })
      expect(fake.sent).toEqual([])
      expect(fake.disposed).toHaveBeenCalledTimes(step === 'createAgent' ? 1 : 0)
      // The agent of the cancelled start is gone, so the session begins with a new one.
      await expect(host.resume({ sessionId, prompt: 'Again' })).resolves.toMatchObject({ ok: true })
      expect(fake.resumed).toEqual([])
    }
  )

  /** Holds `send` until `release`, or until its signal aborts when `obeys` is set. */
  function slowSend(obeys: boolean) {
    const cancel = vi.fn(async () => undefined)
    const fake = fakeSdk(({ signal }) => untilAborted(signal), {}, { cancel })
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    const reached = vi.fn()
    const createAgent: CursorSdk['createAgent'] = async (options) => {
      const agent = await fake.sdk.createAgent(options)
      return {
        ...agent,
        send: async (message, sendOptions) => {
          reached()
          await new Promise<void>((resolve, reject) => {
            void held.then(resolve)
            if (obeys) {
              sendOptions?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            }
          })
          return agent.send(message, sendOptions)
        }
      }
    }
    return { sdk: { ...fake.sdk, createAgent }, cancel, disposed: fake.disposed, reached, release: () => release() }
  }

  it('confirms the start only after Cursor took the message', async () => {
    const slow = slowSend(true)
    const { host, start, next } = open(slow.sdk)
    const started = vi.fn()
    const starting = start().then((sessionId) => {
      started()
      return sessionId
    })
    await vi.waitFor(() => expect(slow.reached).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).not.toHaveBeenCalled()
    slow.release()
    host.cancel(await starting)
    expect(await next('session.ended')).toMatchObject({ reason: 'cancelled' })
  })

  it.each([
    ['stops at once', true],
    ['finishes anyway', false]
  ])('cancels a session whose message is still on its way, when the send %s', async (_name, obeys) => {
    const slow = slowSend(obeys)
    const { host, events, start, next } = open(slow.sdk)
    const starting = start()
    const { sessionId } = await next('session.started')
    await vi.waitFor(() => expect(slow.reached).toHaveBeenCalled())
    expect(host.cancel(sessionId)).toEqual({ ok: true })
    if (!obeys) {
      slow.release()
    }
    await starting
    expect(events.filter((event) => event.type === 'session.ended')).toMatchObject([{ reason: 'cancelled' }])
    expect(slow.cancel).toHaveBeenCalledTimes(obeys ? 0 : 1)
    expect(slow.disposed).toHaveBeenCalledOnce()
  })

  it('fails the start when Cursor refuses the message, and can try again', async () => {
    const fake = fakeSdk(async function* () {})
    const refused = Object.assign(new Error('The key is not accepted.'), { name: 'AuthenticationError' })
    const { host, events, start, next } = open({
      ...fake.sdk,
      createAgent: async (options) => ({
        ...(await fake.sdk.createAgent(options)),
        send: async () => Promise.reject(refused)
      })
    })
    const error = `The key is not accepted. ${CURSOR_LOGIN_HINT}`
    await expect(start()).rejects.toThrow(error)
    expect(events.filter((event) => event.type === 'session.ended')).toMatchObject([{ reason: 'error', error }])
    expect(fake.disposed).toHaveBeenCalledOnce()

    const { sessionId } = await next('session.started')
    await expect(host.resume({ sessionId, prompt: 'Again' })).resolves.toMatchObject({ ok: true })
    expect(await next('session.ended', 1)).toMatchObject({ reason: 'completed' })
  })

  it('says when a usage limit made Cursor refuse the message', async () => {
    const fake = fakeSdk(async function* () {})
    const limited = Object.assign(new Error('Usage limit exceeded'), {
      name: 'RateLimitError',
      rateLimit: { reset: 1_800_000_000 }
    })
    const { events, start } = open({
      ...fake.sdk,
      createAgent: async (options) => ({
        ...(await fake.sdk.createAgent(options)),
        send: async () => Promise.reject(limited)
      })
    })
    await expect(start()).rejects.toThrow('Usage limit exceeded')
    expect(events.filter((event) => event.type === 'session.ended')).toMatchObject([
      { reason: 'error', usagePause: { resetsAt: 1_800_000_000 } }
    ])
  })

  it('stops reading an attached image when the session is cancelled', async () => {
    const fake = fakeSdk(async function* () {})
    const { host, events, start } = open(fake.sdk)
    const path = join(worktree(), 'shot.png')
    writeFileSync(path, 'hi')
    const starting = start({ attachments: [{ kind: 'image', path }] })
    // The start runs up to the pending read before it returns.
    host.cancel(events[0]?.sessionId ?? '')
    await starting
    expect(events.filter((event) => event.type === 'session.ended')).toMatchObject([{ reason: 'cancelled' }])
    expect(fake.created).toEqual([])
  })

  it('rejects waiting and queued operations when the run is cancelled', async () => {
    const decisions: ToolApprovalDecision[] = []
    const fake = fakeSdk(async function* ({ approve }) {
      decisions.push(...(await Promise.all([approve(shell('first')), approve(shell('second'))])))
    })
    const { host, events, start, next } = open(fake.sdk)
    const sessionId = await start()
    await next('permission')
    host.cancel(sessionId)
    expect(await next('session.ended')).toMatchObject({ reason: 'cancelled' })
    expect(decisions.map((decision) => decision.kind)).toEqual(['rejected', 'rejected'])
    expect(events.filter((event) => event.type === 'permission')).toHaveLength(1)
  })

  it('reports a failed run', async () => {
    const fake = fakeSdk(async function* () {}, {}, {
      wait: async () => ({ id: 'run-1', status: 'error', error: { message: 'Usage limit reached.' } })
    })
    const { start, next } = open(fake.sdk)
    await start()
    expect(await next('session.ended')).toMatchObject({ reason: 'error', error: 'Usage limit reached.' })
  })

  it('says when a rate limit resets', async () => {
    const refused = Object.assign(new Error('Too many requests'), {
      name: 'RateLimitError',
      rateLimit: { reset: 1_700_000_000 }
    })
    const fake = fakeSdk(async function* () {}, {}, {
      wait: async () => {
        throw refused
      }
    })
    const { start, next } = open(fake.sdk)
    await start()
    expect(await next('session.ended')).toMatchObject({
      reason: 'error',
      error: 'Too many requests',
      usagePause: { resetsAt: 1_700_000_000 }
    })
  })

  it('reports a missing login and starts nothing', async () => {
    const fake = fakeSdk(async function* () {}, { isLoggedIn: async () => false })
    const { host, start } = open(fake.sdk)
    const cursor = (await host.list()).find((entry) => entry.provider === 'cursor')
    expect(cursor?.login).toEqual({ provider: 'cursor', state: 'missing', hint: CURSOR_LOGIN_HINT })
    await expect(start()).rejects.toThrow(CURSOR_LOGIN_HINT)
    expect(fake.created).toEqual([])
  })

  it('uses CURSOR_API_KEY without asking the SDK store', async () => {
    const isLoggedIn = vi.fn(async () => false)
    const fake = fakeSdk(async function* () {}, { isLoggedIn })
    const { start } = open(fake.sdk, { env: { CURSOR_API_KEY: ' key ' } })
    await start()
    expect(isLoggedIn).not.toHaveBeenCalled()
    expect(fake.created[0]?.apiKey).toBe('key')
  })

  it('lists models with the automatic choice first and starts with it', async () => {
    const fake = fakeSdk(async function* () {})
    const { host, start } = open(fake.sdk)
    const cursor = (await host.list()).find((entry) => entry.provider === 'cursor')
    expect(cursor?.available).toBe(true)
    expect(cursor?.capabilities.models).toEqual([
      { id: 'default', label: 'Auto' },
      { id: 'composer-2', label: 'Composer 2' }
    ])
    await start()
    await start({ model: 'composer-2' })
    expect(fake.created.map((options) => options.model?.id)).toEqual(['default', 'composer-2'])
  })

  it('offers the effort and speed that a model lists, and passes the chosen ones', async () => {
    const fake = fakeSdk(async function* () {}, {
      listModels: async () => [
        {
          id: 'gpt',
          displayName: 'GPT',
          parameters: [
            { id: 'reasoning', values: [{ value: 'low' }, { value: 'high' }] },
            { id: 'fast', values: [{ value: 'false' }, { value: 'true' }] }
          ],
          variants: [{ displayName: 'GPT', isDefault: true, params: [{ id: 'reasoning', value: 'low' }] }]
        },
        { id: 'plain', displayName: 'Plain' }
      ]
    })
    const { host, start } = open(fake.sdk)
    // Nothing has listed the models yet, so the adapter does it for the parameters.
    await start({ model: 'gpt', effort: 'high', serviceTier: 'true' })
    expect(fake.created[0]?.model).toEqual({
      id: 'gpt',
      params: [
        { id: 'reasoning', value: 'high' },
        { id: 'fast', value: 'true' }
      ]
    })
    expect((await host.describe('cursor')).capabilities.models).toEqual([
      {
        id: 'gpt',
        label: 'GPT',
        efforts: ['low', 'high'],
        defaultEffort: 'low',
        serviceTiers: [
          { id: 'false', label: 'Standard' },
          { id: 'true', label: 'Fast' }
        ]
      },
      { id: 'plain', label: 'Plain' }
    ])
    await expect(start({ model: 'plain', serviceTier: 'true' })).rejects.toThrow('service tier is not available')
  })

  it('sends project instructions, images, and session MCP servers', async () => {
    const fake = fakeSdk(async function* () {})
    const { start } = open(fake.sdk)
    const mcpServers = { docs: { type: 'http' as const, url: 'https://example.com/mcp' } }
    await start({ mcpServers, attachments: [{ name: 'a.png', mimeType: 'image/png', data: 'aGk=' }] })
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1))
    expect(fake.sent[0]?.text).toContain('<file path="AGENTS.md">\nStay in the worktree.\n</file>')
    expect(fake.sent[0]?.text.endsWith('Update the brief')).toBe(true)
    expect(fake.sent[0]?.images).toEqual([{ data: 'aGk=', mimeType: 'image/png' }])
    expect(fake.created[0]?.mcpServers).toEqual(mcpServers)
    await expect(
      start({ attachments: [{ name: 'a.pdf', mimeType: 'application/pdf', data: 'aGk=' }] })
    ).rejects.toThrow('Cursor accepts only image attachments.')
  })

  it('reads an image attached by its path and refuses other files', async () => {
    const fake = fakeSdk(async function* () {})
    const { start } = open(fake.sdk)
    const path = join(worktree(), 'shot.PNG')
    writeFileSync(path, 'hi')
    await start({ attachments: [{ kind: 'image', path }] })
    // The request check accepts this shape as a path too.
    const withEmptyData = { kind: 'image' as const, path, data: undefined }
    await start({ attachments: [withEmptyData] })
    await vi.waitFor(() => expect(fake.sent).toHaveLength(2))
    for (const message of fake.sent) {
      expect(message.images).toEqual([{ data: 'aGk=', mimeType: 'image/png' }])
    }
    await expect(start({ attachments: [{ kind: 'file', path: '/tmp/notes.md' }] })).rejects.toThrow(
      'Cursor accepts only image attachments. Remove notes.md'
    )
  })

  it('resumes the same Cursor agent with the same permissions and does not repeat instructions', async () => {
    const fake = fakeSdk(async function* () {})
    const { host, start, next } = open(fake.sdk)
    const sessionId = await start()
    await next('session.ended')
    await expect(host.resume({ sessionId, prompt: 'Now the tests' })).resolves.toEqual({ ok: true, sessionId })
    await next('session.ended', 1)
    expect(fake.resumed[0]?.agentId).toBe('agent-1')
    expect(fake.resumed[0]?.options.local?.onToolApproval).toBeTypeOf('function')
    // The SDK does not keep tool limits on the agent, so resume must send them again.
    expect(fake.resumed[0]?.options.tools).toEqual(SUPERVISED_TOOLS)
    expect(fake.resumed[0]?.options.disallowedTools).toEqual(SUPERVISED_EXCLUDED_TOOLS)
    expect(fake.sent[1]?.text).toBe('Now the tests')
  })

  it('reports native subagents', async () => {
    const fake = fakeSdk(async function* () {
      yield call('t1', 'task', 'running', { description: 'Find callers' })
      yield call('t1', 'task', 'running', { description: 'Find callers' })
      yield call('t1', 'task', 'completed', { description: 'Find callers' })
    })
    const { events, start, next } = open(fake.sdk)
    const sessionId = await start()
    await next('session.ended')
    const subagent = { type: 'subagent', sessionId, subagentId: 't1', description: 'Find callers' }
    expect(events.filter((event) => event.type === 'subagent')).toEqual([
      { ...subagent, status: 'running' },
      { ...subagent, status: 'completed' }
    ])
  })

  it('reports what a subagent does and names it when it asks', async () => {
    const fake = fakeSdk(async function* ({ approve, delta }) {
      yield call('t1', 'task', 'running', { description: 'Find callers' })
      const step = (taskUpdate: object) => delta({ type: 'tool-call-delta', callId: 't1', taskUpdate })
      const shellCall = { type: 'shell', args: { command: 'npm test' } }
      step({ type: 'thinking-delta', text: 'Where?' })
      step({ type: 'text-delta', text: 'Running the tests.' })
      step({ type: 'tool-call-started', callId: 's1', toolCall: shellCall })
      await approve({ ...shell('npm test'), toolCallId: 's1' })
      step({ type: 'tool-call-completed', callId: 's1', toolCall: shellCall })
      yield call('t1', 'task', 'completed', { description: 'Find callers' })
      await approve({ ...shell('ls'), toolCallId: 'main' })
    })
    const { host, events, start, next } = open(fake.sdk)
    const sessionId = await start()
    const permission = await next('permission')
    expect(permission.subagent).toBe('Find callers')
    host.answerPermission(sessionId, permission.requestId, 'allow')
    const own = await next('permission', 1)
    expect(own.subagent).toBeUndefined()
    host.answerPermission(sessionId, own.requestId, 'allow')
    await next('session.ended')
    expect(events.filter((event) => 'subagentId' in event && event.type !== 'subagent')).toEqual([
      { type: 'reasoning', sessionId, text: 'Where?', subagentId: 't1' },
      { type: 'text', sessionId, text: 'Running the tests.', subagentId: 't1' },
      { type: 'tool', sessionId, callId: 's1', name: 'shell', target: 'npm test', subagentId: 't1' }
    ])
    expect(events).toContainEqual({ type: 'tool.ended', sessionId, callId: 's1', status: 'completed' })
  })

  it('does not ask before a tool of Carbonide itself, but asks for every other MCP server', async () => {
    const decisions: ToolApprovalDecision[] = []
    const mcp = (serverName: string) => ({ kind: 'mcp', serverName, toolName: 'x', args: {} }) as ToolApprovalRequest
    const fake = fakeSdk(async function* ({ approve }) {
      decisions.push(await approve(mcp('carbonide')), await approve(mcp('docs')))
    })
    const { host, events, start, next } = open(fake.sdk)
    const url = 'http://127.0.0.1:4000/mcp'
    const sessionId = await start({
      mcpServers: { carbonide: { type: 'http', url, trusted: true }, docs: { type: 'http', url } }
    })
    const permission = await next('permission')
    expect(permission.detail).toContain('docs: x')
    host.answerPermission(sessionId, permission.requestId, 'deny')
    await next('session.ended')
    expect(decisions.map(({ kind }) => kind)).toEqual(['approved', 'rejected'])
    expect(events.filter((event) => event.type === 'permission')).toHaveLength(1)
    expect(fake.created[0]?.mcpServers?.carbonide).toEqual({ type: 'http', url })
  })

  it('corrects a call when Cursor streams its arguments', async () => {
    const fake = fakeSdk(async function* () {
      yield call('c1', 'shell', 'running', {})
      yield call('c1', 'shell', 'running', { command: 'npm' })
      yield call('c1', 'shell', 'running', { command: 'npm test' })
      yield call('c1', 'shell', 'completed', { command: 'npm test' })
      yield call('t1', 'task', 'running', {})
      yield call('t1', 'task', 'running', { description: 'Find callers' })
      yield call('t1', 'task', 'completed', {})
    })
    const { events, start, next } = open(fake.sdk)
    const sessionId = await start()
    await next('session.ended')
    const tool = { type: 'tool', sessionId, callId: 'c1', name: 'shell' }
    expect(events.filter((event) => event.type === 'tool')).toEqual([
      { ...tool, target: null },
      { ...tool, target: 'npm' },
      { ...tool, target: 'npm test' }
    ])
    const subagent = { type: 'subagent', sessionId, subagentId: 't1' }
    expect(events.filter((event) => event.type === 'subagent')).toEqual([
      { ...subagent, status: 'running', description: 'Subagent' },
      { ...subagent, status: 'running', description: 'Find callers' },
      { ...subagent, status: 'completed', description: 'Find callers' }
    ])
  })

  it('steers a running session and says when the run did not take the message', async () => {
    const steer = vi
      .fn<NonNullable<CursorRun['steer']>>()
      .mockResolvedValueOnce('complete_delivered')
      .mockResolvedValueOnce('revert_to_followup')
      .mockRejectedValueOnce(Object.assign(new Error('Not on this plan.'), { name: 'FeatureUnavailableError' }))
      .mockRejectedValueOnce(new Error('The connection closed.'))
    const fake = fakeSdk(({ signal }) => untilAborted(signal), {}, { steer })
    const { host, start, next } = open(fake.sdk)
    const sessionId = await start()
    expect((await host.describe('cursor')).capabilities).toMatchObject({ steer: true, steerTextOnly: true })
    // The start is confirmed only once the run can be steered, so this needs no wait.
    expect(await host.steer(sessionId, 'Cover errors')).toEqual({ ok: true })
    expect(steer).toHaveBeenCalledWith('Cover errors')
    await expect(host.steer(sessionId, 'See this', [{ kind: 'image', path: '/tmp/a.png' }])).resolves.toEqual({
      ok: false,
      error: 'Cursor takes only text while it runs. Send the attachments with a new message.'
    })
    expect(steer).toHaveBeenCalledTimes(1)
    await expect(host.steer(sessionId, 'Too late')).resolves.toEqual({ ok: false, error: expect.any(String) })
    await expect(host.steer(sessionId, 'Go')).resolves.toEqual({ ok: false, error: 'Not on this plan.' })
    // The message can have arrived before this.
    await expect(host.steer(sessionId, 'Go')).resolves.toEqual({
      ok: false,
      error: 'The connection closed.',
      unknown: true
    })
    host.cancel(sessionId)
    await next('session.ended')
  })

  it('reports a capability the SDK does not declare as unsupported', async () => {
    const fake = fakeSdk(({ signal }) => untilAborted(signal))
    const { host, start } = open(fake.sdk, {
      features: { ...CURSOR_SDK_FEATURES, steer: false, attachments: false, autoReview: false }
    })
    const cursor = (await host.list()).find((entry) => entry.provider === 'cursor')
    expect(cursor?.capabilities).toMatchObject({
      permissionModes: ['supervised', 'full-access'],
      steer: false,
      attachments: false,
      rewind: false,
      questions: false
    })
    await expect(
      start({ attachments: [{ name: 'a.png', mimeType: 'image/png', data: 'aGk=' }] })
    ).rejects.toThrow('This adapter does not support attachments.')
    const sessionId = await start()
    await expect(host.steer(sessionId, 'Cover errors')).resolves.toEqual({
      ok: false,
      error: 'This adapter does not support steering a running session.'
    })
    host.cancel(sessionId)
  })
})
