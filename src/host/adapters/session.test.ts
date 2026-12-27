import { mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FAKE_CAPABILITIES, type AdapterEvent } from '../../shared/adapters'
import { SHUTDOWN_CANCEL_MS } from '../stop-times'
import { createFakeAdapter } from './fake'
import { handleAdapterRequest } from './requests'
import { createSessionHost, type SessionHost } from './session'
import type { AgentAdapter } from './types'

function worktree(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'carbonide-adapter-'))
  writeFileSync(join(cwd, 'AGENTS.md'), 'Stay in the worktree.')
  return cwd
}

function collect(host: ReturnType<typeof createSessionHost>): AdapterEvent[] {
  const events: AdapterEvent[] = []
  host.onEvent((event) => {
    events.push(event)
  })
  return events
}

async function waitFor(
  events: AdapterEvent[],
  predicate: (event: AdapterEvent) => boolean
): Promise<AdapterEvent> {
  const started = Date.now()
  while (Date.now() - started < 1000) {
    const match = events.find(predicate)
    if (match) {
      return match
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for an adapter event. Saw: ${events.map((event) => event.type).join(', ')}`)
}

describe('createSessionHost', () => {
  it('starts a fake adapter, streams, waits for permission, asks a question, and finishes', async () => {
    const host = createSessionHost({
      adapters: [createFakeAdapter()],
      env: {},
      run: async () => ({ code: null, stdout: '', stderr: '', timedOut: false, missing: true })
    })
    const events = collect(host)
    const cwd = worktree()

    const started = await host.start({
      provider: 'fake',
      cwd,
      prompt: 'Update the brief',
      permissionMode: 'supervised'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }

    await waitFor(events, (event) => event.type === 'text' && event.sessionId === started.sessionId)
    await waitFor(events, (event) => event.type === 'tool')
    const permission = await waitFor(events, (event) => event.type === 'permission')
    expect(permission.type).toBe('permission')
    if (permission.type !== 'permission') {
      return
    }
    expect(host.answerPermission(started.sessionId, permission.requestId, 'allow')).toEqual({ ok: true })

    const question = await waitFor(events, (event) => event.type === 'question')
    expect(question.type).toBe('question')
    if (question.type !== 'question') {
      return
    }
    expect(host.answerQuestion(started.sessionId, question.requestId, 'AGENTS.md')).toEqual({ ok: true })

    const ended = await waitFor(events, (event) => event.type === 'session.ended')
    expect(ended).toMatchObject({ type: 'session.ended', reason: 'completed' })
    expect(events.some((event) => event.type === 'session.started' && event.cwd === cwd)).toBe(true)
    expect(
      events.some((event) => event.type === 'text' && event.text.includes('Loaded AGENTS.md'))
    ).toBe(true)
  })

  it('keeps the end of a long output and the start of a long diff, each with a note', async () => {
    const limit = 100_000
    const long = `START${'x'.repeat(limit)}END`
    const exact = 'y'.repeat(limit)
    const fake = createFakeAdapter()
    const host = createSessionHost({
      adapters: [
        {
          ...fake,
          start: async (context) => {
            const { sessionId, emit } = context
            emit({ type: 'tool.output', sessionId, callId: 'long', text: long })
            emit({ type: 'tool.ended', sessionId, callId: 'long', status: 'error', output: long, diff: long, exitCode: 1 })
            emit({ type: 'tool.ended', sessionId, callId: 'exact', status: 'completed', output: exact, diff: exact })
            emit({ type: 'tool.ended', sessionId, callId: 'none', status: 'completed' })
            return fake.start(context)
          }
        }
      ]
    })
    const events = collect(host)
    await host.start({ provider: 'fake', cwd: worktree(), prompt: 'Work', permissionMode: 'supervised' })
    const [ended, untouched, empty] = events.filter((event) => event.type === 'tool.ended')
    expect(ended).toMatchObject({ callId: 'long', status: 'error', exitCode: 1 })
    // Compared as booleans, because a failure would print 100,000 characters.
    expect(ended?.output === `Only the last ${limit} characters are shown.\n${long.slice(-limit)}`).toBe(true)
    expect(ended?.output?.endsWith('END')).toBe(true)
    expect(ended?.diff === `Only the first ${limit} characters are shown.\n${long.slice(0, limit)}`).toBe(true)
    expect(ended?.diff?.includes('\nSTART')).toBe(true)
    expect(untouched?.output === exact && untouched.diff === exact).toBe(true)
    expect(empty).not.toHaveProperty('output')
    expect(empty).not.toHaveProperty('diff')
    const printed = events.find((event) => event.type === 'tool.output')
    expect(printed?.text === long.slice(-limit)).toBe(true)
    await host.close()
  })

  it('cancels while waiting for permission', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const started = await host.start({
      provider: 'fake',
      cwd: worktree(),
      prompt: 'Stop early',
      permissionMode: 'supervised'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    await waitFor(events, (event) => event.type === 'permission')
    expect(host.cancel(started.sessionId)).toEqual({ ok: true })
    const ended = await waitFor(events, (event) => event.type === 'session.ended')
    expect(ended).toMatchObject({ reason: 'cancelled' })
  })

  it('rejects a missing worktree, an unavailable vendor adapter, and a mode the adapter does not offer', async () => {
    const host = createSessionHost({
      adapters: [createFakeAdapter({ ...FAKE_CAPABILITIES, permissionModes: ['supervised'] })]
    })
    await expect(
      host.start({
        provider: 'fake',
        cwd: '/tmp/carbonide-missing-worktree',
        prompt: 'Nope',
        permissionMode: 'supervised'
      })
    ).resolves.toMatchObject({ ok: false })
    await expect(
      host.start({
        provider: 'claude',
        cwd: worktree(),
        prompt: 'Nope',
        permissionMode: 'supervised'
      })
    ).resolves.toEqual({ ok: false, error: 'That adapter is not available yet.' })
    await expect(
      host.start({
        provider: 'fake',
        cwd: worktree(),
        prompt: 'Nope',
        permissionMode: 'full-access'
      })
    ).resolves.toEqual({
      ok: false,
      error: 'That permission mode is not available for this adapter.'
    })
  })

  it('checks an effort against the named model, or against every model when none is named', async () => {
    const host = createSessionHost({
      adapters: [
        createFakeAdapter({
          ...FAKE_CAPABILITIES,
          models: [
            { id: 'first', label: 'First', efforts: ['low'] },
            { id: 'second', label: 'Second', efforts: ['low', 'high'] }
          ]
        })
      ]
    })
    const request = {
      provider: 'fake' as const,
      cwd: worktree(),
      prompt: 'Think',
      permissionMode: 'supervised' as const
    }
    await expect(host.start({ ...request, effort: 'high' })).resolves.toMatchObject({ ok: true })
    await expect(host.start({ ...request, effort: 'max' })).resolves.toEqual({
      ok: false,
      error: 'That effort level is not available for this adapter.'
    })
    await expect(host.start({ ...request, model: 'first', effort: 'high' })).resolves.toEqual({
      ok: false,
      error: 'That effort level is not available for this model.'
    })
    await host.close()
  })

  it('keeps the folder in use after an action, until the process that the action left is gone', async () => {
    let processGone: () => void = () => undefined
    const gone = new Promise<void>((resolve) => {
      processGone = resolve
    })
    const host = createSessionHost({
      adapters: [
        {
          ...createFakeAdapter({ ...FAKE_CAPABILITIES, rewind: true }),
          control: async ({ hold }) => hold(gone)
        }
      ]
    })
    const events = collect(host)
    const cwd = worktree()
    const started = await host.start({ provider: 'fake', cwd, prompt: 'Edit', permissionMode: 'supervised' })
    if (!started.ok) {
      throw new Error(started.error)
    }
    host.cancel(started.sessionId)
    await waitFor(events, (event) => event.type === 'session.ended')
    expect(host.worksIn(cwd)).toBe(false)

    await expect(host.control(started.sessionId, { type: 'rewind', turns: 1 })).resolves.toEqual({ ok: true })
    expect(host.worksIn(cwd)).toBe(true)
    expect(host.worksIn(worktree())).toBe(false)
    await expect(host.stopSessionsIn([cwd], { timeoutMs: 20 })).resolves.toBe(false)

    const stopping = host.stopSessionsIn([cwd], { timeoutMs: 5000 })
    processGone()
    await expect(stopping).resolves.toBe(true)
    expect(host.worksIn(cwd)).toBe(false)
  })

  it('waits for a running rewind before it closes', async () => {
    let finishRewind: () => void = () => undefined
    const host = createSessionHost({
      adapters: [
        {
          ...createFakeAdapter({ ...FAKE_CAPABILITIES, rewind: true }),
          control: () =>
            new Promise((resolve) => {
              finishRewind = resolve
            })
        }
      ]
    })
    const events = collect(host)
    const cwd = worktree()
    const started = await host.start({
      provider: 'fake',
      cwd,
      prompt: 'Edit',
      permissionMode: 'supervised'
    })
    if (!started.ok) {
      throw new Error(started.error)
    }
    host.cancel(started.sessionId)
    await waitFor(events, (event) => event.type === 'session.ended')

    const beforeRewind = host.nextRunId()
    const rewound = host.control(started.sessionId, { type: 'rewind', turns: 1 })
    // The process of the agent works in the folder, so it is not free until the rewind is done.
    await expect(host.stopSessionsIn([cwd], { timeoutMs: 20 })).resolves.toBe(false)
    await expect(host.stopSessionsIn([worktree()], { timeoutMs: 20 })).resolves.toBe(true)
    await expect(host.stopSessionsIn([cwd], { timeoutMs: 20, startedBefore: beforeRewind })).resolves.toBe(true)
    let closed = false
    const closing = host.close().then(() => {
      closed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(closed).toBe(false)
    finishRewind()
    await closing
    await expect(rewound).resolves.toEqual({ ok: true })
  })

  it('closes after a short time when a session never ends, so that the host can kill it', async () => {
    const cancel = vi.fn()
    const host = createSessionHost({
      adapters: [
        {
          ...createFakeAdapter(),
          start: async (context) => ({
            sessionId: context.sessionId,
            cwd: context.cwd,
            answerPermission: () => undefined,
            answerQuestion: () => undefined,
            cancel
          })
        }
      ]
    })
    await host.start({ provider: 'fake', cwd: worktree(), prompt: 'Hang', permissionMode: 'supervised' })
    vi.useFakeTimers()
    try {
      let closed = false
      const closing = host.close().then(() => {
        closed = true
      })
      expect(cancel).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(SHUTDOWN_CANCEL_MS - 1)
      expect(closed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await closing
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses options and actions the adapter does not support', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const request = { provider: 'fake', cwd: worktree(), prompt: 'Go', permissionMode: 'auto' } as const
    await expect(host.start({ ...request, plan: true })).resolves.toEqual({
      ok: false,
      error: 'This adapter cannot plan.'
    })
    await expect(
      host.start({ ...request, mcpServers: { docs: { type: 'stdio', command: 'docs' } } })
    ).resolves.toEqual({
      ok: false,
      error: 'This adapter does not support session MCP servers.'
    })
    const started = await host.start(request)
    if (!started.ok) {
      throw new Error(started.error)
    }
    await waitFor(events, (event) => event.type === 'question')
    await expect(host.steer(started.sessionId, 'Also', [])).resolves.toMatchObject({ ok: false })
    await expect(host.control(started.sessionId, { type: 'compact' })).resolves.toEqual({
      ok: false,
      error: 'This adapter does not support that action.'
    })
    await host.close()
  })

  it('keeps every permission request answerable until the vendor withdraws it', async () => {
    const answered: string[] = []
    let withdraw: (() => void) | undefined
    const host = createSessionHost({
      adapters: [
        {
          ...createFakeAdapter(),
          start: async (context) => {
            for (const requestId of ['a', 'b', 'c']) {
              context.emit({ type: 'permission', sessionId: context.sessionId, requestId, tool: 'Run', detail: '' })
            }
            withdraw = () =>
              context.emit({ type: 'request.resolved', sessionId: context.sessionId, requestId: 'c' })
            return {
              sessionId: context.sessionId,
              cwd: context.cwd,
              answerPermission: (requestId) => answered.push(requestId),
              answerQuestion: () => undefined,
              cancel: () => undefined
            }
          }
        }
      ]
    })
    const started = await host.start({ provider: 'fake', cwd: worktree(), prompt: 'Go', permissionMode: 'auto' })
    if (!started.ok) {
      throw new Error(started.error)
    }
    withdraw?.()
    expect(host.answerPermission(started.sessionId, 'a', 'allow')).toEqual({ ok: true })
    expect(host.answerPermission(started.sessionId, 'b', 'deny')).toEqual({ ok: true })
    expect(host.answerPermission(started.sessionId, 'c', 'allow')).toMatchObject({ ok: false })
    expect(answered).toEqual(['a', 'b'])
  })

  it('reports a capability the adapter does not declare as unsupported', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const request = {
      provider: 'fake' as const,
      cwd: worktree(),
      prompt: 'Go',
      permissionMode: 'supervised' as const
    }
    await expect(
      host.start({ ...request, attachments: [{ name: 'a.png', mimeType: 'image/png', data: 'aGk=' }] })
    ).resolves.toEqual({ ok: false, error: 'This adapter does not support attachments.' })
    await expect(
      host.start({ ...request, mcpServers: { docs: { type: 'http', url: 'https://example.com/mcp' } } })
    ).resolves.toEqual({ ok: false, error: 'This adapter does not support session MCP servers.' })
    expect(host.startedSessionCount()).toBe(0)

    const started = await host.start(request)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    await expect(host.steer(started.sessionId, 'Also test it')).resolves.toEqual({
      ok: false,
      error: 'This adapter does not support steering a running session.'
    })
    host.cancel(started.sessionId)
  })

  it('compacts through control with an adapter that compacts in a turn', async () => {
    const compact = vi.fn(createFakeAdapter().resume)
    const host = createSessionHost({
      adapters: [{ ...createFakeAdapter({ ...FAKE_CAPABILITIES, compact: true }), compact }]
    })
    const events = collect(host)
    const started = await host.start({ provider: 'fake', cwd: worktree(), prompt: 'Go', permissionMode: 'auto' })
    if (!started.ok) {
      throw new Error(started.error)
    }
    host.cancel(started.sessionId)
    await waitFor(events, (event) => event.type === 'session.ended')
    await expect(host.control(started.sessionId, { type: 'compact' })).resolves.toEqual({ ok: true })
    expect(compact).toHaveBeenCalledOnce()
    await host.close()
  })

  it('keeps the chosen effort on resume until the model changes', async () => {
    const efforts: Array<string | undefined> = []
    const fake = createFakeAdapter({ ...FAKE_CAPABILITIES, effort: true })
    const host = createSessionHost({
      adapters: [
        {
          ...fake,
          resume: (context) => {
            efforts.push(context.effort)
            return fake.resume(context)
          }
        }
      ]
    })
    const events = collect(host)
    const started = await host.start({
      provider: 'fake',
      cwd: worktree(),
      prompt: 'Go',
      permissionMode: 'auto',
      effort: 'minimal'
    })
    if (!started.ok) {
      throw new Error(started.error)
    }
    const { sessionId } = started
    for (const [index, options] of [{}, { model: 'other' }, { effort: 'high' }].entries()) {
      host.cancel(sessionId)
      await vi.waitFor(() =>
        expect(events.filter((event) => event.type === 'session.ended')).toHaveLength(index + 1)
      )
      await expect(host.resume({ sessionId, prompt: 'More', ...options })).resolves.toMatchObject({ ok: true })
    }
    expect(efforts).toEqual(['minimal', undefined, 'high'])
    await host.close()
  })

  it('lists honest capabilities and does not start a session after a project change', async () => {
    const host = createSessionHost({
      adapters: [createFakeAdapter()],
      env: {},
      run: async () => ({ code: null, stdout: '', stderr: '', timedOut: false, missing: true })
    })
    const listed = await host.list()
    const fake = listed.find((entry) => entry.provider === 'fake')
    const claude = listed.find((entry) => entry.provider === 'claude')
    expect(fake?.available).toBe(true)
    expect(fake?.capabilities.steer).toBe(false)
    expect(fake?.capabilities.rewind).toBe(false)
    expect(fake?.capabilities.attachments).toBe(false)
    expect(claude?.available).toBe(false)
    expect(claude?.login?.state).toBe('unavailable')

    host.noteProjectChanged(['.git/HEAD', 'app/page.tsx'])
    expect(host.startedSessionCount()).toBe(0)
  })

  it('resumes a finished fake session in the same worktree', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const cwd = worktree()
    const started = await host.start({
      provider: 'fake',
      cwd,
      prompt: 'First turn',
      permissionMode: 'auto'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const question = await waitFor(events, (event) => event.type === 'question')
    if (question.type !== 'question') {
      return
    }
    host.answerQuestion(started.sessionId, question.requestId, 'README.md')
    await waitFor(events, (event) => event.type === 'session.ended')

    const resumed = await host.resume({ sessionId: started.sessionId, prompt: 'Second turn' })
    expect(resumed).toEqual({ ok: true, sessionId: started.sessionId })
    await waitFor(
      events,
      (event) => event.type === 'text' && event.text.includes('Second turn') && event.text.includes(cwd)
    )
  })

  it('rejects an answer for a request from an earlier turn', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const started = await host.start({
      provider: 'fake',
      cwd: worktree(),
      prompt: 'First turn',
      permissionMode: 'auto'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const firstQuestion = await waitFor(events, (event) => event.type === 'question')
    if (firstQuestion.type !== 'question') {
      return
    }
    expect(host.answerQuestion(started.sessionId, firstQuestion.requestId, 'README.md')).toEqual({ ok: true })
    await waitFor(events, (event) => event.type === 'session.ended')

    const resumed = await host.resume({ sessionId: started.sessionId, prompt: 'Second turn' })
    expect(resumed.ok).toBe(true)
    const secondQuestion = await waitFor(
      events,
      (event) => event.type === 'question' && event.requestId !== firstQuestion.requestId
    )
    if (secondQuestion.type !== 'question') {
      return
    }
    expect(host.answerQuestion(started.sessionId, firstQuestion.requestId, 'stale')).toEqual({
      ok: false,
      error: 'That question is not waiting for an answer.'
    })
    expect(host.answerQuestion(started.sessionId, secondQuestion.requestId, 'AGENTS.md')).toEqual({ ok: true })
  })

  it('keeps a finished startup from being stored as a running session', async () => {
    const host = createSessionHost({
      adapters: [
        {
          provider: 'fake',
          capabilities: () => FAKE_CAPABILITIES,
          start: async (context) => {
            context.emit({
              type: 'session.ended',
              sessionId: context.sessionId,
              reason: 'completed'
            })
            return {
              sessionId: context.sessionId,
              cwd: context.cwd,
              answerPermission: () => undefined,
              answerQuestion: () => undefined,
              cancel: () => undefined
            }
          },
          resume: async (context) => {
            context.emit({
              type: 'text',
              sessionId: context.sessionId,
              text: 'resumed'
            })
            return {
              sessionId: context.sessionId,
              cwd: context.cwd,
              answerPermission: () => undefined,
              answerQuestion: () => undefined,
              cancel: () => undefined
            }
          }
        }
      ]
    })
    const started = await host.start({
      provider: 'fake',
      cwd: worktree(),
      prompt: 'End immediately',
      permissionMode: 'auto'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    await expect(host.resume({ sessionId: started.sessionId, prompt: 'Again' })).resolves.toEqual({
      ok: true,
      sessionId: started.sessionId
    })
  })

  it('does not let a closed run clear a later run of the same session', async () => {
    let finish: (() => void) | undefined
    const host = createSessionHost({
      adapters: [
        {
          provider: 'fake',
          capabilities: () => FAKE_CAPABILITIES,
          start: async (context) => ({
            sessionId: context.sessionId,
            cwd: context.cwd,
            answerPermission: () => undefined,
            answerQuestion: () => undefined,
            cancel: () => {
              finish = () => {
                context.emit({
                  type: 'session.ended',
                  sessionId: context.sessionId,
                  reason: 'cancelled'
                })
              }
            }
          }),
          resume: async (context) => ({
            sessionId: context.sessionId,
            cwd: context.cwd,
            answerPermission: () => undefined,
            answerQuestion: () => undefined,
            cancel: () => {
              context.emit({
                type: 'session.ended',
                sessionId: context.sessionId,
                reason: 'cancelled'
              })
            }
          })
        }
      ]
    })
    const events = collect(host)
    const started = await host.start({
      provider: 'fake',
      cwd: worktree(),
      prompt: 'Hold',
      permissionMode: 'auto'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    void host.close()
    await expect(host.resume({ sessionId: started.sessionId, prompt: 'Too soon' })).resolves.toEqual({
      ok: false,
      error: 'That session is already running.'
    })
    finish?.()
    await waitFor(events, (event) => event.type === 'session.ended')
    await expect(host.resume({ sessionId: started.sessionId, prompt: 'After stop' })).resolves.toEqual({
      ok: true,
      sessionId: started.sessionId
    })
    finish?.()
    expect(host.cancel(started.sessionId)).toEqual({ ok: true })
  })

  it('refuses every way to work in a folder that is blocked, and allows it again later', async () => {
    let blocked: string | null = null
    const work = vi.fn()
    const turn: AgentAdapter['start'] = async (context) => {
      work()
      context.emit({ type: 'session.ended', sessionId: context.sessionId, reason: 'completed' })
      return {
        sessionId: context.sessionId,
        cwd: context.cwd,
        answerPermission: () => undefined,
        answerQuestion: () => undefined,
        cancel: () => undefined
      }
    }
    const host = createSessionHost({
      adapters: [
        {
          provider: 'fake',
          capabilities: () => ({ ...FAKE_CAPABILITIES, resume: true, compact: true, rewind: true, goals: true }),
          start: turn,
          resume: turn,
          compact: turn,
          control: async () => work(),
          rewind: () => work()
        }
      ],
      blocked: () => blocked
    })
    const request = { provider: 'fake', cwd: worktree(), prompt: 'Work', permissionMode: 'auto' } as const
    const started = await host.start(request)
    if (!started.ok) {
      throw new Error(started.error)
    }
    const { sessionId } = started
    const ways: Array<() => Promise<{ ok: boolean }>> = [
      () => host.start(request),
      () => host.resume({ sessionId, prompt: 'Again' }),
      () => host.compact(sessionId),
      () => host.control(sessionId, { type: 'compact' }),
      () => host.control(sessionId, { type: 'goal', objective: 'Finish' }),
      async () => host.rewind(sessionId, 'checkpoint')
    ]
    work.mockClear()
    blocked = 'Finish the Accept first.'
    for (const way of ways) {
      await expect(way()).resolves.toEqual({ ok: false, error: blocked })
    }
    expect(work).not.toHaveBeenCalled()
    blocked = null
    for (const way of ways) {
      await expect(way()).resolves.toMatchObject({ ok: true })
    }
    expect(work).toHaveBeenCalledTimes(ways.length)
  })

  it('refuses to resume after the saved worktree path points somewhere else', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const project = worktree()
    const other = worktree()
    const alias = join(mkdtempSync(join(tmpdir(), 'carbonide-adapter-resume-alias-')), 'project')
    symlinkSync(project, alias)
    const started = await host.start({
      provider: 'fake',
      cwd: alias,
      prompt: 'Finish this turn',
      permissionMode: 'auto'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const question = await waitFor(
      events,
      (event) => event.type === 'question' && event.sessionId === started.sessionId
    )
    expect(host.answerQuestion(started.sessionId, question.type === 'question' ? question.requestId : '', 'done')).toEqual({
      ok: true
    })
    await waitFor(events, (event) => event.type === 'session.ended' && event.sessionId === started.sessionId)
    unlinkSync(alias)
    symlinkSync(other, alias)
    await expect(host.resume({ sessionId: started.sessionId, prompt: 'Again' })).resolves.toEqual({
      ok: false,
      error: 'That session worktree changed.'
    })
  })

  it('stops only the sessions that belong to the outgoing project', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const outgoing = worktree()
    const other = worktree()
    const kept = await host.start({
      provider: 'fake',
      cwd: other,
      prompt: 'Stay',
      permissionMode: 'auto'
    })
    const stopped = await host.start({
      provider: 'fake',
      cwd: outgoing,
      prompt: 'Leave',
      permissionMode: 'auto'
    })
    expect(kept.ok && stopped.ok).toBe(true)
    if (!kept.ok || !stopped.ok) {
      return
    }
    const keptQuestion = await waitFor(
      events,
      (event) => event.type === 'question' && event.sessionId === kept.sessionId
    )
    await waitFor(events, (event) => event.type === 'question' && event.sessionId === stopped.sessionId)
    void host.stopSessionsIn([outgoing], { timeoutMs: 1000 })
    const ended = await waitFor(
      events,
      (event) => event.type === 'session.ended' && event.sessionId === stopped.sessionId
    )
    expect(ended).toMatchObject({ reason: 'cancelled' })
    expect(keptQuestion.type).toBe('question')
    expect(host.cancel(kept.sessionId)).toEqual({ ok: true })
  })

  it('stops a run whose directory resolves into the released project', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const project = worktree()
    const alias = join(mkdtempSync(join(tmpdir(), 'carbonide-adapter-alias-')), 'project')
    symlinkSync(project, alias)
    const started = await host.start({
      provider: 'fake',
      cwd: alias,
      prompt: 'Leave with the project',
      permissionMode: 'auto'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    await waitFor(events, (event) => event.type === 'question' && event.sessionId === started.sessionId)
    void host.stopSessionsIn([project], { timeoutMs: 1000 })
    const ended = await waitFor(
      events,
      (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
    )
    expect(ended).toMatchObject({ reason: 'cancelled' })
  })

  it('stops a run after the alias used to start it is removed', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const project = worktree()
    const alias = join(mkdtempSync(join(tmpdir(), 'carbonide-adapter-alias-gone-')), 'project')
    symlinkSync(project, alias)
    const started = await host.start({
      provider: 'fake',
      cwd: alias,
      prompt: 'Leave after the alias disappears',
      permissionMode: 'auto'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    await waitFor(events, (event) => event.type === 'question' && event.sessionId === started.sessionId)
    unlinkSync(alias)
    void host.stopSessionsIn([project], { timeoutMs: 1000 })
    const ended = await waitFor(
      events,
      (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
    )
    expect(ended).toMatchObject({ reason: 'cancelled' })
  })

  it('keeps a run whose directory spelling sits under the project but resolves elsewhere', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const project = worktree()
    const other = worktree()
    const alias = join(project, 'linked-worktree')
    symlinkSync(other, alias)
    const started = await host.start({
      provider: 'fake',
      cwd: alias,
      prompt: 'Stay in the other worktree',
      permissionMode: 'auto'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    await waitFor(events, (event) => event.type === 'question' && event.sessionId === started.sessionId)
    void host.stopSessionsIn([project], { timeoutMs: 1000 })
    expect(events.some((event) => event.type === 'session.ended' && event.sessionId === started.sessionId)).toBe(
      false
    )
    expect(host.cancel(started.sessionId)).toEqual({ ok: true })
  })

  it('waits for every session in a folder to end, also one that starts meanwhile', async () => {
    const ends: Array<() => void> = []
    const slow: AgentAdapter = {
      ...createFakeAdapter(),
      start: async (context) => ({
        sessionId: context.sessionId,
        cwd: context.cwd,
        answerPermission: () => undefined,
        answerQuestion: () => undefined,
        cancel: () => {
          ends.push(() => context.emit({ type: 'session.ended', sessionId: context.sessionId, reason: 'cancelled' }))
        }
      })
    }
    const host = createSessionHost({ adapters: [slow] })
    const cwd = worktree()
    const start = () => host.start({ provider: 'fake', cwd, prompt: 'Work', permissionMode: 'auto' })
    const beforeStart = host.nextRunId()
    await start()
    await expect(host.stopSessionsIn([worktree()], { timeoutMs: 20 })).resolves.toBe(true)
    await expect(host.stopSessionsIn([cwd], { timeoutMs: 20, startedBefore: beforeStart })).resolves.toBe(true)
    expect(ends).toHaveLength(0)
    await expect(host.stopSessionsIn([cwd], { timeoutMs: 20 })).resolves.toBe(false)

    let ended: boolean | null = null
    const stopping = host.stopSessionsIn([cwd], { timeoutMs: 2000 }).then((result) => {
      ended = result
    })
    await start()
    expect(ends).toHaveLength(2)
    ends[0]?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ended).toBeNull()
    ends[1]?.()
    await stopping
    expect(ended).toBe(true)
  })

  it('keeps host-wide cancellation separate from a project-scoped stop', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const first = worktree()
    const second = worktree()
    const kept = await host.start({
      provider: 'fake',
      cwd: first,
      prompt: 'Stay until shutdown',
      permissionMode: 'auto'
    })
    const other = await host.start({
      provider: 'fake',
      cwd: second,
      prompt: 'Also stay until shutdown',
      permissionMode: 'auto'
    })
    expect(kept.ok && other.ok).toBe(true)
    if (!kept.ok || !other.ok) {
      return
    }
    await waitFor(events, (event) => event.type === 'question' && event.sessionId === kept.sessionId)
    await waitFor(events, (event) => event.type === 'question' && event.sessionId === other.sessionId)
    void host.stopSessionsIn([first], { timeoutMs: 1000 })
    await waitFor(events, (event) => event.type === 'session.ended' && event.sessionId === kept.sessionId)
    expect(events.some((event) => event.type === 'session.ended' && event.sessionId === other.sessionId)).toBe(
      false
    )
    await host.close()
    expect(events.at(-1)).toMatchObject({
      type: 'session.ended',
      sessionId: other.sessionId,
      reason: 'cancelled'
    })
    await host.close()
  })
})

describe('handleAdapterRequest', () => {
  it('starts the fake adapter through protocol-agnostic host requests', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const cwd = worktree()
    const response = await handleAdapterRequest(host, {
      id: '1',
      type: 'adapter.start',
      provider: 'fake',
      cwd,
      prompt: 'From the host',
      permissionMode: 'auto'
    })
    expect(response.type).toBe('adapter.started')
    if (response.type !== 'adapter.started') {
      return
    }
    await waitFor(events, (event) => event.type === 'question')
    const listed = await handleAdapterRequest(host, { id: '2', type: 'adapter.list' })
    expect(listed.type).toBe('adapter.listed')
    expect(JSON.stringify(listed)).not.toMatch(/app-server|claude-agent-sdk|@cursor\/sdk/)
  })

  it('forwards every field of a start request', async () => {
    const host = createSessionHost({ adapters: [] })
    const start = vi.spyOn(host, 'start').mockResolvedValue({ ok: true, sessionId: 's' })
    const fields = {
      provider: 'claude' as const,
      cwd: '/work',
      prompt: 'Go',
      permissionMode: 'supervised' as const,
      model: 'small',
      effort: 'high' as const,
      attachments: [{ name: 'a.png', mimeType: 'image/png', data: 'AAAA' }],
      plan: true,
      goal: 'Ship it',
      mcpServers: { docs: { type: 'http' as const, url: 'https://example.com/mcp' } },
      trustProject: true
    }
    await handleAdapterRequest(host, { id: '1', type: 'adapter.start', ...fields })
    expect(start).toHaveBeenCalledWith(fields)
  })

  it('forwards a steered message with its attachments', async () => {
    const host = createSessionHost({ adapters: [] })
    const steer = vi.spyOn(host, 'steer').mockResolvedValueOnce({ ok: true })
    const attachments = [{ name: 'shot.png', mimeType: 'image/png', data: 'AAAA' }]
    const request = { id: '1', type: 'adapter.steer', sessionId: 's', text: 'See this', attachments } as const
    expect(await handleAdapterRequest(host, { ...request, attachments })).toEqual({ id: '1', type: 'adapter.steered' })
    expect(steer).toHaveBeenCalledWith('s', 'See this', attachments)
    steer.mockResolvedValueOnce({ ok: false, error: 'No.' })
    expect(await handleAdapterRequest(host, { ...request, attachments })).toEqual({
      id: '1',
      type: 'adapter.rejected',
      error: 'No.'
    })
  })

  it('forwards a compact request', async () => {
    const host = createSessionHost({ adapters: [] })
    const compact = vi.spyOn(host, 'compact').mockResolvedValueOnce({ ok: true, sessionId: 's' })
    const request = { id: '1', type: 'adapter.compact', sessionId: 's' } as const
    expect(await handleAdapterRequest(host, request)).toEqual({ id: '1', type: 'adapter.started', sessionId: 's' })
    expect(compact).toHaveBeenCalledWith('s')
    compact.mockResolvedValueOnce({ ok: false, error: 'No.' })
    expect(await handleAdapterRequest(host, request)).toEqual({ id: '1', type: 'adapter.rejected', error: 'No.' })
  })

  it('forwards a rewind request', async () => {
    const host = createSessionHost({ adapters: [] })
    const rewind = vi.spyOn(host, 'rewind').mockReturnValueOnce({ ok: true })
    const request = { id: '1', type: 'adapter.rewind', sessionId: 's', checkpointId: 'c' } as const
    expect(await handleAdapterRequest(host, request)).toEqual({ id: '1', type: 'adapter.rewound' })
    expect(rewind).toHaveBeenCalledWith('s', 'c')
    rewind.mockReturnValueOnce({ ok: false, error: 'No.' })
    expect(await handleAdapterRequest(host, request)).toEqual({ id: '1', type: 'adapter.rejected', error: 'No.' })
  })

  it('forwards attachments and MCP servers on start and attachments on resume', async () => {
    const start = vi.fn<SessionHost['start']>(async () => ({ ok: true, sessionId: 's1' }))
    const resume = vi.fn<SessionHost['resume']>(async () => ({ ok: true, sessionId: 's1' }))
    const host: SessionHost = { ...createSessionHost(), start, resume }
    const attachments = [{ name: 'a.png', mimeType: 'image/png', data: 'aGk=' }]
    const started = {
      provider: 'cursor' as const,
      cwd: '/worktree',
      prompt: 'Look at this',
      permissionMode: 'supervised' as const,
      model: 'composer-2',
      attachments,
      mcpServers: { docs: { type: 'http' as const, url: 'https://example.com/mcp' } }
    }
    await expect(handleAdapterRequest(host, { id: '1', type: 'adapter.start', ...started })).resolves.toEqual({
      id: '1',
      type: 'adapter.started',
      sessionId: 's1'
    })
    expect(start).toHaveBeenCalledWith(started)

    const resumed = { sessionId: 's1', prompt: 'And this', attachments }
    await expect(handleAdapterRequest(host, { id: '2', type: 'adapter.resume', ...resumed })).resolves.toEqual({
      id: '2',
      type: 'adapter.started',
      sessionId: 's1'
    })
    expect(resume).toHaveBeenCalledWith(resumed)
  })

  it('reports whether a session took a steering message', async () => {
    const steer = vi
      .fn<SessionHost['steer']>()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: 'Too late.' })
    const host: SessionHost = { ...createSessionHost(), steer }
    const request = { type: 'adapter.steer' as const, sessionId: 's1', text: 'Cover errors' }
    await expect(handleAdapterRequest(host, { id: '1', ...request })).resolves.toEqual({
      id: '1',
      type: 'adapter.steered'
    })
    await expect(handleAdapterRequest(host, { id: '2', ...request })).resolves.toEqual({
      id: '2',
      type: 'adapter.rejected',
      error: 'Too late.'
    })
    expect(steer).toHaveBeenCalledWith('s1', 'Cover errors', undefined)

    const attachments = [{ kind: 'file' as const, path: '/tmp/notes.md' }]
    steer.mockResolvedValueOnce({ ok: true })
    await handleAdapterRequest(host, { id: '3', ...request, attachments })
    expect(steer).toHaveBeenLastCalledWith('s1', 'Cover errors', attachments)
  })
})
