import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  isAdapterDescriptor,
  isAdapterEvent,
  type AdapterEvent,
  type AdapterStartRequest
} from '../../shared/adapters'
import { createCodexAdapter } from './codex'
import { createSessionHost } from './session'

/** The system refuses to start this command. With a real one, that depends on the user who runs the test. */
const BLOCKED = 'carbonide-blocked-codex'

vi.mock('node:child_process', async (original) => {
  const actual = await original<{ spawn: (...args: unknown[]) => unknown }>()
  const spawn = (...args: unknown[]): unknown => {
    if (args[0] !== BLOCKED) {
      return actual.spawn(...args)
    }
    const child = new EventEmitter()
    process.nextTick(() => child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })))
    return child
  }
  return { ...actual, spawn }
})

const SERVER = resolve(__dirname, 'fake-codex-app-server.mjs')
/** Every wait is on a real child process, which a busy computer can hold up for seconds. Shorter than the test limit, so a hang still lists the events. */
const WAIT_MS = 15_000

type Sent = {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  cwd?: string
  pid?: number
}

function setup(env: Record<string, string> = {}, launch: { command?: string; interruptGraceMs?: number } = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-codex-')))
  const home = mkdtempSync(join(tmpdir(), 'carbonide-codex-home-'))
  const log = join(home, 'messages.jsonl')
  writeFileSync(join(cwd, 'AGENTS.md'), 'Stay in the worktree.')
  const host = createSessionHost({
    adapters: [
      createCodexAdapter({
        command: launch.command ?? process.execPath,
        args: [SERVER],
        interruptGraceMs: launch.interruptGraceMs,
        env: { PATH: process.env.PATH, HOME: home, FAKE_CODEX_LOG: log, ...env }
      })
    ],
    env: {},
    run: async () => ({ code: null, stdout: '', stderr: '', timedOut: false, missing: true })
  })
  const events: AdapterEvent[] = []
  host.onEvent((event) => {
    events.push(event)
  })

  async function until<Match>(find: () => Match | undefined | false): Promise<Match> {
    const started = Date.now()
    let expired = false
    while (!expired) {
      // Read the clock before looking, so a stall of the whole process still gets one last look.
      expired = Date.now() - started >= WAIT_MS
      const match = find()
      if (match) {
        return match
      }
      await new Promise((done) => setTimeout(done, 5))
    }
    throw new Error(`Timed out. Saw: ${JSON.stringify(events)}`)
  }

  const waitFor = <Type extends AdapterEvent['type']>(type: Type, nth = 0) =>
    until(
      () => events.filter((event): event is Extract<AdapterEvent, { type: Type }> => event.type === type)[nth]
    )
  const sent = (): Sent[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Sent)
      : []
  const params = (method: string, nth = 0) => sent().filter((message) => message.method === method)[nth]?.params
  /** What the main agent wrote. */
  const text = (): string =>
    events.map((event) => (event.type === 'text' && !event.subagentId ? event.text : '')).join('')

  async function start(prompt: string, options: Partial<AdapterStartRequest> = {}): Promise<string> {
    const started = await host.start({
      provider: 'codex',
      cwd,
      prompt,
      permissionMode: 'supervised',
      ...options
    })
    if (!started.ok) {
      throw new Error(started.error)
    }
    return started.sessionId
  }

  const releaseOutput = (): void => writeFileSync(`${log}.release`, '')

  return { cwd, host, events, until, waitFor, sent, params, text, start, releaseOutput }
}

describe('createCodexAdapter sessions', () => {
  it('completes the handshake, opens a thread in the worktree, streams, and finishes', async () => {
    const codex = setup()
    await codex.start('Say hello')
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'completed' })

    const methods = codex.sent().flatMap((message) => message.method ?? [])
    expect(methods.slice(0, 2)).toEqual(['initialize', 'initialized'])
    expect(methods.indexOf('thread/start')).toBeLessThan(methods.indexOf('turn/start'))
    expect(codex.text()).toBe('Hello café')
    expect(codex.sent()[0]?.cwd).toBe(codex.cwd)
    expect(codex.params('thread/start')?.cwd).toBe(codex.cwd)
    expect(codex.params('turn/start')?.cwd).toBe(codex.cwd)
    expect(codex.events.every(isAdapterEvent)).toBe(true)
  })

  it('reports the instruction files Codex loaded', async () => {
    const codex = setup()
    await codex.start('Say hello')
    await expect(codex.waitFor('instructions')).resolves.toMatchObject({
      files: [join(codex.cwd, 'AGENTS.md')]
    })
  })

  it('names the project skills in the first message of a thread only', async () => {
    const codex = setup()
    mkdirSync(join(codex.cwd, '.carbon/skills/update'), { recursive: true })
    writeFileSync(
      join(codex.cwd, '.carbon/skills/update/SKILL.md'),
      '---\nname: update\ndescription: Update briefs.\n---\n'
    )
    const sessionId = await codex.start('Say hello')
    await codex.waitFor('session.ended')
    expect(codex.params('turn/start')?.input).toEqual([
      expect.objectContaining({ text: 'Say hello' }),
      expect.objectContaining({ text: expect.stringContaining('.carbon/skills/update/SKILL.md') })
    ])
    await codex.host.resume({ sessionId, prompt: 'Again' })
    await codex.waitFor('session.ended', 1)
    expect(codex.params('turn/start', 1)?.input).toHaveLength(1)

    // An attempt that fails before Codex takes the turn tells the thread nothing, so the next one says it again.
    rmSync(join(codex.cwd, '.carbon'), { recursive: true })
    await expect(codex.host.resume({ sessionId, prompt: 'refused' })).resolves.toMatchObject({ ok: false })
    await codex.host.resume({ sessionId, prompt: 'Without' })
    await codex.waitFor('session.ended', 3)
    expect(codex.params('turn/start', 3)?.input).toEqual([
      expect.objectContaining({ text: 'Without' }),
      expect.objectContaining({ text: expect.stringContaining('were removed') })
    ])
    await codex.host.resume({ sessionId, prompt: 'Last' })
    await codex.waitFor('session.ended', 4)
    expect(codex.params('turn/start', 4)?.input).toHaveLength(1)
  })

  it('opens a new thread when the first turn was stopped before Codex saved its thread', async () => {
    const codex = setup()
    mkdirSync(join(codex.cwd, '.carbon/skills/update'), { recursive: true })
    writeFileSync(
      join(codex.cwd, '.carbon/skills/update/SKILL.md'),
      '---\nname: update\ndescription: Update briefs.\n---\n'
    )
    const sessionId = await codex.start('unsaved', { plan: true })
    codex.host.cancel(sessionId)
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'cancelled' })

    await expect(codex.host.resume({ sessionId, prompt: 'Go on' })).resolves.toEqual({ ok: true, sessionId })
    await expect(codex.waitFor('session.ended', 1)).resolves.toMatchObject({ reason: 'completed' })
    expect(codex.params('thread/resume')).toMatchObject({ threadId: 'thread-1' })
    expect(codex.params('thread/start', 1)).toMatchObject({ cwd: codex.cwd, sandbox: 'read-only' })
    // The new thread has neither the skills nor the plan mode of the lost one.
    expect(codex.params('turn/start', 1)).toMatchObject({
      threadId: 'thread-2',
      input: [{ text: 'Go on' }, { text: expect.stringContaining('.carbon/skills/update/SKILL.md') }]
    })
    expect(codex.params('turn/start', 1)).not.toHaveProperty('collaborationMode')

    await codex.host.resume({ sessionId, prompt: 'More' })
    await codex.waitFor('session.ended', 2)
    expect(codex.params('thread/resume', 1)).toMatchObject({ threadId: 'thread-2' })
    expect(codex.params('thread/start', 2)).toBeUndefined()
  })

  it('passes on any other error from resuming a thread', async () => {
    const codex = setup({ FAKE_CODEX_REJECT: 'thread/resume' })
    const sessionId = await codex.start('Go')
    await codex.waitFor('session.ended')
    await expect(codex.host.resume({ sessionId, prompt: 'More' })).resolves.toEqual({ ok: false, error: 'Rejected' })
    expect(codex.params('thread/start', 1)).toBeUndefined()
  })

  it('waits for each approval and sends back only what the user chose', async () => {
    const codex = setup()
    const sessionId = await codex.start('command then edit')
    const command = await codex.waitFor('permission')
    expect(command).toMatchObject({ tool: 'Run', detail: 'npm test\nRun the tests' })
    await new Promise((done) => setTimeout(done, 100))
    expect(codex.sent().some((message) => message.result)).toBe(false)
    expect(codex.events.some((event) => event.type === 'session.ended')).toBe(false)

    expect(codex.host.answerPermission(sessionId, command.requestId, 'allow')).toEqual({ ok: true })
    const edit = await codex.waitFor('permission', 1)
    expect(edit).toMatchObject({ tool: 'Edit', detail: 'app/page.tsx' })
    codex.host.answerPermission(sessionId, edit.requestId, 'deny')
    await codex.waitFor('session.ended')
    expect(codex.text()).toContain('command:accept')
    expect(codex.text()).toContain('edit:decline')
  })

  it('streams reasoning and command output, then the exit code', async () => {
    const codex = setup()
    const sessionId = await codex.start('activity')
    await codex.waitFor('session.ended')
    const reasoning = codex.events.flatMap((event) => (event.type === 'reasoning' ? [event.text] : []))
    expect(reasoning.join('')).toBe('Look first\n\nThen test')
    const call = { sessionId, callId: 'run-1' }
    expect(codex.events.filter((event) => event.type.startsWith('tool'))).toEqual([
      { type: 'tool', ...call, name: 'Run', target: 'npm test' },
      { type: 'tool.output', ...call, text: '1 failed\n' },
      { type: 'tool.ended', ...call, status: 'error', output: '1 failed\n', exitCode: 1 }
    ])
  })

  it('steers the turn that asked with what the user wrote, then declines', async () => {
    const codex = setup()
    const sessionId = await codex.start('edit')
    const { requestId } = await codex.waitFor('permission')
    codex.host.answerPermission(sessionId, requestId, 'deny', 'Edit the test')
    await codex.waitFor('session.ended')
    expect(codex.text()).toContain('steered:Edit the test:true')
    expect(codex.text()).toContain('edit:decline')
    expect(codex.events.some((event) => event.type === 'warning')).toBe(false)
  })

  it('reports a refused reply before the end of the turn that arrives with the refusal', async () => {
    const codex = setup()
    const sessionId = await codex.start('edit')
    const { requestId } = await codex.waitFor('permission')
    codex.host.answerPermission(sessionId, requestId, 'deny', 'too late')
    await codex.waitFor('session.ended')
    expect(codex.events.slice(-2)).toEqual([
      expect.objectContaining({ type: 'warning', unsent: 'too late', messageId: requestId }),
      expect.objectContaining({ type: 'session.ended', reason: 'completed' })
    ])
    expect(codex.events.filter((event) => event.type === 'warning')).toHaveLength(1)
  })

  it('waits for the answer to a reply when the turn ends first, and warns of nothing when Codex took it', async () => {
    const codex = setup()
    const sessionId = await codex.start('edit')
    const { requestId } = await codex.waitFor('permission')
    codex.host.answerPermission(sessionId, requestId, 'deny', 'finish')
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'completed' })
    expect(codex.events.some((event) => event.type === 'warning')).toBe(false)
  })

  it('ends after a moment without an answer to a reply, and says that nothing is known about it', async () => {
    const codex = setup()
    const sessionId = await codex.start('edit')
    const { requestId } = await codex.waitFor('permission')
    codex.host.answerPermission(sessionId, requestId, 'deny', 'no answer')
    await codex.waitFor('session.ended')
    expect(codex.events.slice(-2)).toEqual([
      { type: 'warning', sessionId, message: expect.any(String), messageId: requestId, unknown: true },
      expect.objectContaining({ type: 'session.ended', reason: 'completed' })
    ])
  })

  it('names the subagent whose thread asks', async () => {
    const codex = setup()
    const sessionId = await codex.start('child asks')
    const permission = await codex.waitFor('permission')
    expect(permission.subagent).toBe('Scout')
    codex.host.answerPermission(sessionId, permission.requestId, 'allow')
    await codex.waitFor('session.ended')
  })

  it('says when a usage limit ended the turn', async () => {
    const codex = setup()
    await codex.start('limit')
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({
      reason: 'error',
      usagePause: { resetsAt: 1_700_000_500 }
    })
  })

  it('asks each question in a group and returns the answers together', async () => {
    const codex = setup()
    const sessionId = await codex.start('question')
    const first = await codex.waitFor('question')
    expect(first).toMatchObject({ prompt: 'Which file?', options: [{ label: 'a.ts', description: 'First' }] })
    codex.host.answerQuestion(sessionId, first.requestId, 'a.ts')
    const second = await codex.waitFor('question', 1)
    expect(codex.sent().some((message) => message.result)).toBe(false)
    codex.host.answerQuestion(sessionId, second.requestId, 'Because')
    await codex.waitFor('session.ended')
    expect(codex.text()).toContain('answers:{"q1":{"answers":["a.ts"]},"q2":{"answers":["Because"]}}')
  })

  it('interrupts the turn on cancel without answering the open approval', async () => {
    const codex = setup()
    const sessionId = await codex.start('command')
    const { requestId } = await codex.waitFor('permission')
    codex.host.cancel(sessionId)
    expect(codex.host.answerPermission(sessionId, requestId, 'allow')).toEqual({
      ok: false,
      error: 'That permission request is not waiting for an answer.'
    })
    expect(codex.events.at(-1)).toMatchObject({ type: 'request.resolved', requestId })
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'cancelled' })
    expect(codex.params('turn/interrupt')).toMatchObject({ threadId: 'thread-1' })
    expect(codex.sent().some((message) => message.result)).toBe(false)
  })

  it('refuses an approval that arrives after a cancel without asking the user', async () => {
    const codex = setup({ FAKE_CODEX_ASK_ON_INTERRUPT: '1' })
    const sessionId = await codex.start('hold')
    codex.host.cancel(sessionId)
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'cancelled' })
    expect(codex.events.some((event) => event.type === 'permission')).toBe(false)
    expect(codex.sent().at(-1)).toMatchObject({ error: { message: 'The session was cancelled.' } })
  })

  it('cancels while Codex is still starting', async () => {
    const codex = setup({ FAKE_CODEX_HANG: 'thread/start' })
    const starting = codex.start('Say hello')
    const { sessionId } = await codex.waitFor('session.started')
    await codex.until(() => codex.params('thread/start'))
    codex.host.cancel(sessionId)
    await starting
    expect(codex.events.at(-1)).toMatchObject({ type: 'session.ended', reason: 'cancelled' })
    expect(codex.params('turn/start')).toBeUndefined()
  })

  it('reports a failed turn and a crashed process', async () => {
    const failed = setup()
    const crashed = setup()
    await Promise.all([failed.start('fail'), crashed.start('crash')])
    await expect(failed.waitFor('session.ended')).resolves.toMatchObject({
      reason: 'error',
      error: 'Model overloaded'
    })
    await expect(crashed.waitFor('session.ended')).resolves.toMatchObject({
      reason: 'error',
      error: 'Codex stopped before the session finished.'
    })
  })

  /** Whether each Codex process that was started so far still runs, in the order of their starts. */
  function runningNow(codex: ReturnType<typeof setup>): boolean[] {
    return codex.sent().flatMap(({ pid }) => {
      if (pid === undefined) {
        return []
      }
      try {
        process.kill(pid, 0)
        return [true]
      } catch {
        return [false]
      }
    })
  }

  /** Whether each Codex process still ran at the moment its session was reported as ended. */
  function runningAtEnd(codex: ReturnType<typeof setup>): boolean[] {
    const running: boolean[] = []
    codex.host.onEvent((event) => {
      if (event.type !== 'session.ended') {
        return
      }
      const last = runningNow(codex).at(-1)
      expect(last).toBeDefined()
      running.push(last === true)
    })
    return running
  }

  it('ends a finished, a failed, and a refused session only after the process has exited', async () => {
    const finished = setup({ FAKE_CODEX_EXIT: 'slow' })
    const failed = setup({ FAKE_CODEX_EXIT: 'slow' })
    const refused = setup({ FAKE_CODEX_EXIT: 'slow', FAKE_CODEX_ACCOUNT: 'none' })
    const running = [finished, failed, refused].map(runningAtEnd)
    await Promise.all([
      finished.start('Say hello'),
      failed.start('fail'),
      expect(refused.start('Go')).rejects.toThrow('codex login')
    ])
    await Promise.all([finished, failed, refused].map((codex) => codex.waitFor('session.ended')))
    expect(running).toEqual([[false], [false], [false]])
  })

  it('answers a compact, a rewind, and a cleared goal only after the process has exited', async () => {
    const codex = setup({ FAKE_CODEX_EXIT: 'slow' })
    const sessionId = await codex.start('Go')
    await codex.waitFor('session.ended')
    const running = [false]
    for (const action of [
      { type: 'compact' },
      { type: 'rewind', turns: 1 },
      { type: 'goal', objective: null }
    ] as const) {
      await expect(codex.host.control(sessionId, action)).resolves.toEqual({ ok: true })
      running.push(false)
      expect(runningNow(codex)).toEqual(running)
    }
  })

  it('ends a session with a failed handshake only after the process has exited', async () => {
    const codex = setup({ FAKE_CODEX_EXIT: 'slow', FAKE_CODEX_REJECT: 'initialize' })
    const running = runningAtEnd(codex)
    await expect(codex.start('Go')).rejects.toThrow('Rejected')
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'error' })
    expect(running).toEqual([false])
  })

  it.skipIf(process.platform === 'win32')(
    'kills a Codex that ignores the interrupt, and only then ends the session',
    async () => {
      const codex = setup({ FAKE_CODEX_EXIT: 'never', FAKE_CODEX_HANG: 'turn/interrupt' }, { interruptGraceMs: 50 })
      const running = runningAtEnd(codex)
      const sessionId = await codex.start('hold')
      const stopping = codex.host.stopSessionsIn([codex.cwd], { timeoutMs: 10_000 })
      await codex.until(() => codex.params('turn/interrupt'))
      expect(codex.events.some((event) => event.type === 'session.ended')).toBe(false)
      await expect(codex.host.resume({ sessionId, prompt: 'More' })).resolves.toMatchObject({ ok: false })
      await expect(stopping).resolves.toBe(true)
      expect(codex.events.at(-1)).toMatchObject({ type: 'session.ended', reason: 'cancelled' })
      expect(running).toEqual([false])
    },
    15_000
  )

  it.each([
    ['says when the used up limit resets', 'limit', 1700000500],
    ['gives no reset time when one of the used up limits has none', 'limit unknown reset', null]
  ])('%s', async (_name, prompt, resetsAt) => {
    const codex = setup()
    await codex.start(prompt)
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({
      reason: 'error',
      error: 'Usage limit reached',
      usagePause: { resetsAt }
    })
  })

  it('keeps a usage limit update that arrives together with the reply to an earlier read', async () => {
    const codex = setup({ FAKE_CODEX_LIMITS_TOGETHER: '1' })
    await codex.start('limit')
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ usagePause: { resetsAt: 1700000500 } })
    const reported = codex.events.flatMap((event) =>
      event.type === 'usage-limits' ? [event.windows[0]?.usedPercent] : []
    )
    expect(reported).toEqual([25, 100])
  })

  it('drops an approval Codex withdraws and refuses a request it does not know', async () => {
    const codex = setup()
    const sessionId = await codex.start('withdraw unknown')
    const permission = await codex.waitFor('permission')
    await expect(codex.waitFor('request.resolved')).resolves.toMatchObject({ requestId: permission.requestId })
    expect(codex.host.answerPermission(sessionId, permission.requestId, 'allow')).toMatchObject({ ok: false })
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'completed' })
    expect(codex.text()).toContain('refused:-32601')
  })
})

describe('createCodexAdapter capabilities', () => {
  it('lists the models and only the permission modes Codex allows', async () => {
    const codex = setup({
      FAKE_CODEX_REQUIREMENTS: JSON.stringify({
        allowedApprovalPolicies: ['untrusted', 'on-request'],
        allowedSandboxModes: ['read-only', 'workspace-write'],
        allowedApprovalsReviewers: ['user']
      })
    })
    const descriptor = (await codex.host.list()).find((entry) => entry.provider === 'codex')
    expect(isAdapterDescriptor(descriptor)).toBe(true)
    expect(descriptor).toMatchObject({ available: true, login: { state: 'ready', hint: null } })
    expect(descriptor?.capabilities.permissionModes).toEqual(['supervised', 'accept-edits'])
    expect(descriptor?.capabilities.models).toEqual([
      {
        id: 'gpt-default',
        label: 'Default',
        efforts: ['low', 'high'],
        defaultEffort: 'low',
        serviceTiers: [{ id: 'priority', label: 'Fast' }]
      },
      { id: 'gpt-other', label: 'Other', efforts: [] }
    ])

    await expect(codex.start('Go', { permissionMode: 'full-access' })).rejects.toThrow(
      'Codex does not allow that permission mode.'
    )
    expect(codex.params('thread/start')).toBeUndefined()
  })

  it('reports a missing login from Codex itself', async () => {
    const codex = setup({ FAKE_CODEX_ACCOUNT: 'none' })
    const descriptor = (await codex.host.list()).find((entry) => entry.provider === 'codex')
    expect(descriptor?.login).toEqual({
      provider: 'codex',
      state: 'missing',
      hint: 'Run `codex login`, then try again.'
    })
    await expect(codex.start('Go')).rejects.toThrow('Run `codex login`, then try again.')
    expect(codex.events.at(-1)).toMatchObject({ reason: 'error', error: 'Run `codex login`, then try again.' })
    expect(codex.sent().some((message) => message.method?.startsWith('account/login'))).toBe(false)
  })

  it('says if the login is a plan, or a key that is billed by the token', async () => {
    for (const [account, plan] of [['', true], ['key', false]] as const) {
      const descriptor = (await setup({ FAKE_CODEX_ACCOUNT: account }).host.list()).find((entry) => entry.provider === 'codex')
      expect(isAdapterDescriptor(descriptor)).toBe(true)
      expect(descriptor?.login).toEqual({ provider: 'codex', state: 'ready', hint: null, plan })
    }
  })

  it('says how to install Codex when the command is missing', async () => {
    const codex = setup({}, { command: 'carbonide-no-such-codex' })
    const descriptor = (await codex.host.list()).find((entry) => entry.provider === 'codex')
    expect(descriptor).toMatchObject({
      available: false,
      login: { state: 'not-added', hint: 'Install Codex and run `codex login`, then try again.' }
    })
    await expect(codex.start('Go')).rejects.toThrow('Install Codex')
  })

  it('names both causes when the system refuses to start Codex', async () => {
    const codex = setup({}, { command: BLOCKED })
    const descriptor = (await codex.host.list()).find((entry) => entry.provider === 'codex')
    const hint = expect.stringMatching(/^Codex is not installed, or Carbonide is not allowed to run it\..*Install Codex/)
    expect(descriptor).toMatchObject({ available: false, login: { state: 'unavailable', hint } })
    await expect(codex.start('Go')).rejects.toThrow('not allowed to run it')
  })

  it('never opens a thread with a writable sandbox, which would edit the Codex config', async () => {
    const codex = setup()
    await codex.start('Go', { permissionMode: 'accept-edits' })
    await codex.waitFor('session.ended')
    expect(codex.params('thread/start')).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request' })
    expect(codex.params('turn/start')).toMatchObject({
      sandboxPolicy: { type: 'workspaceWrite' },
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user'
    })
    expect(codex.sent().some((message) => message.method?.startsWith('config/'))).toBe(false)
  })

  it('takes a path attachment whose data is undefined', async () => {
    const codex = setup()
    const attachment = { kind: 'image' as const, path: '/tmp/shot.png', data: undefined }
    await codex.start('Go', { attachments: [attachment] })
    await codex.waitFor('session.ended')
    expect(codex.params('turn/start')).toMatchObject({
      input: [
        { type: 'text', text: 'Go' },
        { type: 'localImage', path: '/tmp/shot.png' }
      ]
    })
  })

  it('passes the model, effort, attachments, plan mode, and session MCP servers', async () => {
    const codex = setup()
    const sessionId = await codex.start('plan', {
      model: 'gpt-other',
      effort: 'high',
      plan: true,
      attachments: [
        { kind: 'image', path: '/tmp/shot.png' },
        { kind: 'file', path: '/tmp/notes.md' },
        { name: 'b.png', mimeType: 'image/png', data: 'aGk=' }
      ],
      mcpServers: {
        docs: { type: 'stdio', command: 'docs-mcp', env: { TOKEN: 'x' } },
        web: { type: 'http', url: 'https://example.com/mcp' }
      },
      hiddenSkills: [{ name: 'deploy', path: '/home/me/.codex/skills/deploy/SKILL.md' }]
    })
    await expect(codex.waitFor('plan')).resolves.toMatchObject({
      explanation: 'Two steps',
      steps: [
        { step: 'Read', status: 'completed' },
        { step: 'Write', status: 'in-progress' }
      ]
    })
    await codex.waitFor('session.ended')
    expect(codex.params('thread/start')).toMatchObject({
      model: 'gpt-other',
      config: {
        mcp_servers: {
          docs: { command: 'docs-mcp', args: [], env: { TOKEN: 'x' } },
          web: { url: 'https://example.com/mcp', http_headers: {} }
        },
        skills: { config: [{ path: '/home/me/.codex/skills/deploy/SKILL.md', enabled: false }] }
      }
    })
    expect(codex.params('turn/start')).toMatchObject({
      effort: 'high',
      input: [
        { type: 'text', text: 'plan\nAttached file: /tmp/notes.md' },
        { type: 'localImage', path: '/tmp/shot.png' },
        { type: 'image', url: 'data:image/png;base64,aGk=' }
      ],
      collaborationMode: { mode: 'plan', settings: { model: 'gpt-other', reasoning_effort: 'high' } }
    })

    await codex.host.resume({ sessionId, prompt: 'Now build it' })
    await codex.waitFor('session.ended', 1)
    expect(codex.params('thread/resume')).toMatchObject({ threadId: 'thread-1', cwd: codex.cwd })
    expect(codex.params('turn/start', 1)).toMatchObject({ collaborationMode: { mode: 'default' } })
  })

  it.each([
    ['its own default', {}, 'gpt-default'],
    ['the one in the config', { FAKE_CODEX_MODEL: 'gpt-mine' }, 'gpt-mine']
  ])('goes back to the default model on request: %s', async (_name, env, expected) => {
    const codex = setup(env)
    const sessionId = await codex.start('Go', { model: 'gpt-other' })
    for (const [index, model] of [undefined, null, null].entries()) {
      await codex.waitFor('session.ended', index)
      await codex.host.resume({ sessionId, prompt: 'Again', model })
    }
    await codex.waitFor('session.ended', 3)
    // Without the folder, Codex leaves out the project's own config.
    expect(codex.params('config/read')).toMatchObject({ cwd: codex.cwd })
    // Codex keeps the model of the last turn, so it is named only when it changes.
    expect([0, 1, 2].map((nth) => codex.params('thread/resume', nth)?.model)).toEqual([
      'gpt-other',
      expected,
      undefined
    ])
  })

  it('changes the model and tier of a thread, and clears the tier again', async () => {
    const codex = setup()
    const sessionId = await codex.start('Go', { model: 'gpt-default', serviceTier: 'priority' })
    await codex.waitFor('session.ended')
    expect(codex.params('turn/start')).toMatchObject({ serviceTier: 'priority' })
    await codex.host.resume({ sessionId, prompt: 'More', model: 'gpt-other', replaceModel: true })
    await codex.waitFor('session.ended', 1)
    expect(codex.params('thread/resume')).toMatchObject({ threadId: 'thread-1', model: 'gpt-other' })
    expect(codex.params('turn/start', 1)).toMatchObject({ serviceTier: null })
    await codex.host.resume({ sessionId, prompt: 'More' })
    await codex.waitFor('session.ended', 2)
    expect(codex.params('turn/start', 2)).not.toHaveProperty('serviceTier')
  })

  it('reports how full the context window is, and the usage limits without a turn', async () => {
    const codex = setup()
    await expect(codex.host.usageLimits('codex', null)).resolves.toEqual([
      { label: 'primary', usedPercent: 25, windowMinutes: 300, resetsAt: 1700000000 }
    ])
    expect(codex.params('thread/start')).toBeUndefined()
    await codex.start('Go')
    await expect(codex.waitFor('context-usage')).resolves.toMatchObject({ usedTokens: 60000, maxTokens: 200000 })
    await codex.waitFor('session.ended')

    await expect(setup({ FAKE_CODEX_ACCOUNT: 'none' }).host.usageLimits('codex', null)).resolves.toEqual([])
  })

  it('refuses MCP headers over http to another computer and says why', async () => {
    const codex = setup()
    const headers = { Authorization: 'Bearer x' }
    for (const url of [
      'http://192.168.1.20:3000/mcp',
      'http://localhost.example.com/mcp',
      'http://localhost@example.com/mcp'
    ]) {
      await expect(codex.start('Go', { mcpServers: { team: { type: 'http', url, headers } } })).rejects.toThrow(
        'The MCP server "team" sends headers, so its URL must use https.'
      )
    }
    expect(codex.sent()).toEqual([])

    await codex.start('Go', {
      mcpServers: {
        secure: { type: 'http', url: 'https://example.com/mcp', headers },
        local: { type: 'http', url: 'http://localhost:3000/mcp', headers },
        ipv4: { type: 'http', url: 'http://127.0.0.1:3000/mcp', headers },
        ipv6: { type: 'http', url: 'http://[::1]:3000/mcp', headers },
        open: { type: 'http', url: 'http://example.com/mcp' }
      }
    })
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'completed' })
  })

  it('refuses MCP servers and attached data Codex cannot take before it starts Codex', async () => {
    const codex = setup()
    await expect(codex.start('Go', { mcpServers: { 'a.b': { type: 'stdio', command: 'x' } } })).rejects.toThrow(
      'Codex cannot use the MCP server name "a.b".'
    )
    await expect(
      codex.start('Go', { mcpServers: { old: { type: 'sse', url: 'https://example.com/sse' } } })
    ).rejects.toThrow('Codex does not support SSE.')
    await expect(
      codex.start('Go', { attachments: [{ name: 'a.pdf', mimeType: 'application/pdf', data: 'aGk=' }] })
    ).rejects.toThrow('Codex accepts only images as attached data.')
    expect(codex.sent()).toEqual([])
  })

  it('steers the running turn', async () => {
    const codex = setup()
    const sessionId = await codex.start('hold')
    await expect(codex.host.steer(sessionId, 'Use tabs', [])).resolves.toEqual({ ok: true })
    await codex.until(() => codex.text().includes('steered:Use tabs:true'))
    codex.host.cancel(sessionId)
    await codex.waitFor('session.ended')
  })

  it.each([
    ['no answer', 'completed'],
    ['crash', 'error']
  ])('does not know if Codex took a message when the session ends first: %s', async (text, reason) => {
    const codex = setup()
    const sessionId = await codex.start('hold')
    await expect(codex.host.steer(sessionId, text, [])).resolves.toMatchObject({ ok: false, unknown: true })
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason })
  })

  it('says that Codex refused a message, also when the turn ends with the refusal', async () => {
    const codex = setup()
    const sessionId = await codex.start('hold')
    await expect(codex.host.steer(sessionId, 'too late', [])).resolves.toEqual({ ok: false, error: 'No active turn' })
    await codex.waitFor('session.ended')
  })

  it('ends as stopped when the user stops it while it waits for the answer to a message', async () => {
    const codex = setup()
    const sessionId = await codex.start('hold')
    const steering = codex.host.steer(sessionId, 'no answer', [])
    await codex.until(() => codex.text().includes('steered:no answer'))
    codex.host.cancel(sessionId)
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'cancelled' })
    await expect(steering).resolves.toMatchObject({ ok: false, unknown: true })
  })

  it('keeps the session open while Codex works on a goal', async () => {
    const codex = setup()
    await codex.start('Go', { goal: 'Finish the page' })
    await expect(codex.waitFor('goal')).resolves.toMatchObject({
      objective: 'Finish the page',
      status: 'complete'
    })
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'completed' })
    expect(codex.text()).toContain('goal work')
    // The goal runs in a turn of its own.
    const turns = codex.events.flatMap((event) => (event.type === 'turn.started' ? [event.turnId] : []))
    expect(turns).toHaveLength(2)
    expect(new Set(turns).size).toBe(2)
  })

  it.each([
    ['early', 'completed'],
    ['early crash', 'error']
  ])('keeps the thread when the turn begins before the reply to its start: %s', async (prompt, reason) => {
    const codex = setup()
    const sessionId = await codex.start(prompt)
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason })
    await expect(codex.host.resume({ sessionId, prompt: 'Go on' })).resolves.toMatchObject({ ok: true })
    await expect(codex.waitFor('session.ended', 1)).resolves.toMatchObject({ reason: 'completed' })
    expect(codex.params('thread/resume')).toMatchObject({ threadId: 'thread-1' })
    expect(codex.events.filter((event) => event.type === 'session.ended')).toHaveLength(2)
  })

  it('sends the goal when the first turn ends together with the reply that started it', async () => {
    const codex = setup()
    await codex.start('instant', { goal: 'Finish the page' })
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'completed' })
    expect(codex.params('thread/goal/set')).toMatchObject({ objective: 'Finish the page' })
    expect(codex.text()).toContain('goal work')
  })

  it('ends without a delay when the goal finishes together with the reply that set it', async () => {
    const codex = setup()
    await codex.start('instant', { goal: 'instant' })
    // Waits less time than the session stays open for an active goal.
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'completed' })
    expect(codex.text()).toContain('goal work')
  })

  it('reports a goal Codex rejects as a failed goal', async () => {
    const codex = setup({ FAKE_CODEX_REJECT: 'thread/goal/set' })
    await codex.start('Go', { goal: 'Finish the page' })
    await expect(codex.waitFor('goal')).resolves.toMatchObject({ objective: 'Finish the page', status: 'failed' })
    await expect(codex.waitFor('session.ended')).resolves.toMatchObject({ reason: 'completed' })
    expect(codex.text()).toContain('Codex did not set the goal: Rejected')
  })

  it('stays open while one of two overlapping goal changes is unanswered', async () => {
    const codex = setup({ FAKE_CODEX_HANG: 'thread/goal/set' })
    const sessionId = await codex.start('hold')
    const unanswered = codex.host.control(sessionId, { type: 'goal', objective: 'Finish the page' })
    await expect(codex.host.control(sessionId, { type: 'goal', objective: null })).resolves.toEqual({ ok: true })
    await codex.host.steer(sessionId, 'finish', [])
    await new Promise((done) => setTimeout(done, 100))
    expect(codex.events.some((event) => event.type === 'session.ended')).toBe(false)
    codex.host.cancel(sessionId)
    await expect(unanswered).resolves.toMatchObject({ ok: false })
  })

  it('compacts, rewinds, and clears the goal of an idle session', async () => {
    const codex = setup()
    const sessionId = await codex.start('Go')
    await codex.waitFor('session.ended')
    await expect(codex.host.control(sessionId, { type: 'compact' })).resolves.toEqual({ ok: true })
    await codex.waitFor('compacted')
    await expect(codex.host.control(sessionId, { type: 'rewind', turns: 2 })).resolves.toEqual({ ok: true })
    expect(codex.params('thread/rollback')).toEqual({ threadId: 'thread-1', numTurns: 2 })
    await expect(codex.host.control(sessionId, { type: 'goal', objective: null })).resolves.toEqual({ ok: true })
    expect(codex.params('thread/goal/clear')).toEqual({ threadId: 'thread-1' })
  })

  async function threeTurns(env: Record<string, string>) {
    const codex = setup(env)
    const sessionId = await codex.start('Go')
    await codex.waitFor('session.ended')
    for (const nth of [1, 2]) {
      await codex.host.resume({ sessionId, prompt: 'More' })
      await codex.waitFor('session.ended', nth)
    }
    const rewind = (turns: number) => codex.host.control(sessionId, { type: 'rewind', turns })
    const rollbacks = () => codex.sent().filter((message) => message.method === 'thread/rollback').length
    return { ...codex, sessionId, rewind, rollbacks }
  }

  it('passes on a rewind Codex rejected', async () => {
    const codex = await threeTurns({ FAKE_CODEX_REJECT: 'thread/rollback' })
    await expect(codex.rewind(1)).resolves.toEqual({ ok: false, error: 'Rejected' })
  })

  it('does not drop more turns when a rewind that happened is repeated', async () => {
    const codex = await threeTurns({ FAKE_CODEX_LOSE_ROLLBACK: 'after' })
    await expect(codex.rewind(1)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('did not confirm the rewind')
    })
    await expect(codex.rewind(1)).resolves.toEqual({ ok: true })
    expect(codex.rollbacks()).toBe(1)
    // The outcome is settled, so the next rewind is a new one.
    await expect(codex.rewind(1)).resolves.toEqual({ ok: true })
    expect(codex.rollbacks()).toBe(2)
  })

  it('applies a repeated rewind when the first one never happened', async () => {
    const codex = await threeTurns({ FAKE_CODEX_LOSE_ROLLBACK: 'before' })
    await expect(codex.rewind(1)).resolves.toMatchObject({ ok: false })
    await expect(codex.rewind(1)).resolves.toEqual({ ok: true })
    expect(codex.rollbacks()).toBe(2)
  })

  it('reports that an unconfirmed rewind happened before taking a different one', async () => {
    const codex = await threeTurns({ FAKE_CODEX_LOSE_ROLLBACK: 'after' })
    await codex.rewind(1)
    await expect(codex.rewind(2)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('The earlier rewind did happen')
    })
    expect(codex.rollbacks()).toBe(1)
  })

  it('treats a rewind after a new turn as a new one', async () => {
    const codex = await threeTurns({ FAKE_CODEX_LOSE_ROLLBACK: 'after' })
    await codex.rewind(1)
    await codex.host.resume({ sessionId: codex.sessionId, prompt: 'More' })
    await codex.waitFor('session.ended', 3)
    await expect(codex.rewind(1)).resolves.toEqual({ ok: true })
    expect(codex.rollbacks()).toBe(2)
  })

  it.each([
    ['confirmed', {}],
    ['found to have happened', { FAKE_CODEX_LOSE_ROLLBACK: 'after' }]
  ])('says which skills apply after a rewind that was %s', async (_name, env) => {
    const codex = setup(env)
    const dir = join(codex.cwd, '.carbon/skills/update')
    const write = (description: string): void => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: update\ndescription: ${description}\n---\n`)
    }
    const told = async (nth: number): Promise<unknown> => {
      await codex.waitFor('session.ended', nth)
      return codex.params('turn/start', nth)?.input
    }
    const resume = (prompt: string) => codex.host.resume({ sessionId, prompt })
    const rewind = async (): Promise<void> => {
      const control = () => codex.host.control(sessionId, { type: 'rewind', turns: 1 })
      const first = await control()
      expect(first.ok ? first : await control()).toEqual({ ok: true })
    }
    write('First version.')
    const sessionId = await codex.start('One')
    await told(0)
    write('Second version.')
    await resume('Two')
    await expect(told(1)).resolves.toMatchObject([{ text: 'Two' }, { text: expect.stringContaining('Second') }])

    await rewind()
    await resume('Three')
    await expect(told(2)).resolves.toMatchObject([{ text: 'Three' }, { text: expect.stringContaining('Second') }])
    await resume('Four')
    await expect(told(3)).resolves.toHaveLength(1)

    // The rewind brings back the turn that named the skills, so their removal has to be said again.
    rmSync(join(codex.cwd, '.carbon'), { recursive: true })
    await resume('Five')
    await expect(told(4)).resolves.toMatchObject([{ text: 'Five' }, { text: expect.stringContaining('were removed') }])
    await rewind()
    await resume('Six')
    await expect(told(5)).resolves.toMatchObject([{ text: 'Six' }, { text: expect.stringContaining('were removed') }])
  })

  it('says nothing about skills after a rewind of a thread that never had any', async () => {
    const codex = await threeTurns({})
    await expect(codex.rewind(1)).resolves.toEqual({ ok: true })
    await codex.host.resume({ sessionId: codex.sessionId, prompt: 'More' })
    await codex.waitFor('session.ended', 3)
    expect(codex.params('turn/start', 3)?.input).toHaveLength(1)
  })

  async function cancelRewind(codex: Awaited<ReturnType<typeof threeTurns>>) {
    const rewinding = codex.rewind(1)
    await codex.until(() => codex.rollbacks() === 1)
    codex.host.cancel(codex.sessionId)
    return rewinding
  }

  it('waits for a cancelled rewind that Codex is still applying', async () => {
    const codex = await threeTurns({ FAKE_CODEX_LOSE_ROLLBACK: 'late' })
    await expect(cancelRewind(codex)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('did not confirm the rewind')
    })
    await expect(codex.rewind(1)).resolves.toEqual({ ok: true })
    expect(codex.rollbacks()).toBe(1)
  })

  it.skipIf(process.platform === 'win32')('kills a Codex process that ignores SIGTERM after a cancelled rewind', async () => {
    const codex = await threeTurns({ FAKE_CODEX_LOSE_ROLLBACK: 'stubborn' })
    await expect(cancelRewind(codex)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('It will not drop more turns.')
    })
    expect(codex.sent()).toContainEqual({ signal: 'SIGTERM' })
    await expect(codex.rewind(1)).resolves.toEqual({ ok: true })
    expect(codex.rollbacks()).toBe(2)
  })

  it('stops waiting for a Codex process that outlives the signals, and leaves the thread alone until it is gone', async () => {
    const codex = await threeTurns({ FAKE_CODEX_LOSE_ROLLBACK: 'orphan' })
    const { sessionId } = codex
    const stopping = { ok: false, error: expect.stringContaining('still stopping after the earlier rewind') }
    await expect(cancelRewind(codex)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('is still stopping')
    })
    await expect(codex.host.resume({ sessionId, prompt: 'More' })).resolves.toMatchObject(stopping)
    await expect(codex.host.control(sessionId, { type: 'compact' })).resolves.toMatchObject(stopping)
    expect(codex.params('turn/start', 3)).toBeUndefined()
    expect(codex.params('thread/compact/start')).toBeUndefined()
    // The refused message did not clear the marker.
    await expect(codex.rewind(1)).resolves.toMatchObject(stopping)
    expect(codex.rollbacks()).toBe(1)

    codex.releaseOutput()
    await vi.waitFor(async () => expect(await codex.rewind(1)).toEqual({ ok: true }), { timeout: WAIT_MS })
    expect(codex.rollbacks()).toBe(2)
    await expect(codex.host.resume({ sessionId, prompt: 'More' })).resolves.toMatchObject({ ok: true })
  })

  it('refuses to rewind when Codex cannot list the turns', async () => {
    const codex = await threeTurns({ FAKE_CODEX_REJECT: 'thread/read' })
    await expect(codex.rewind(1)).resolves.toMatchObject({ ok: false })
    expect(codex.rollbacks()).toBe(0)
  })

  it('reports subagents without mixing in their text or ending with their turn', async () => {
    const codex = setup()
    await codex.start('subagent')
    await codex.waitFor('session.ended')
    expect(codex.events.filter((event) => event.type === 'subagent')).toMatchObject([
      { subagentId: 'thread-child', status: 'running', description: 'Look' },
      { subagentId: 'thread-child', status: 'completed', description: 'Found it' }
    ])
    expect(codex.text()).toBe('Hello café after subagent')
    const done = codex.events.filter((event) => 'subagentId' in event && event.type !== 'subagent')
    expect(done).toMatchObject([
      { type: 'text', subagentId: 'thread-child', text: 'child text' },
      { type: 'tool', subagentId: 'thread-child', callId: 'child-cmd', target: 'ls' }
    ])
    expect(codex.events).toContainEqual(
      expect.objectContaining({ type: 'tool.ended', callId: 'child-cmd', status: 'completed', output: 'a.ts' })
    )
  })

  it('puts a blank line between two messages of the same thread', async () => {
    const codex = setup()
    await codex.start('subagent wait')
    await codex.waitFor('session.ended')
    expect(codex.text()).toBe('Hello café after subagent\n\n## Result\n\nBye')
    expect(codex.events.filter((event) => event.type === 'text' && event.subagentId)).toMatchObject([
      { text: 'child text' },
      { text: '\n\nmore child text' }
    ])
  })

  it('puts a blank line before a whole message of a subagent that goes on in a later turn', async () => {
    const codex = setup()
    const sessionId = await codex.start('subagent')
    await codex.waitFor('session.ended')
    await codex.host.resume({ sessionId, prompt: 'child goes on' })
    await codex.waitFor('session.ended', 1)
    expect(codex.events.filter((event) => event.type === 'text' && event.subagentId)).toEqual([
      { type: 'text', sessionId, subagentId: 'thread-child', text: 'child text' },
      { type: 'text', sessionId, subagentId: 'thread-child', text: '\n\nTwo are tests.' }
    ])
    expect(codex.text()).not.toContain('Two are tests.')
  })

  it('puts a blank line between two reasoning items of the same agent', async () => {
    const codex = setup()
    await codex.start('think twice')
    await codex.waitFor('session.ended')
    const reasoning = (subagentId?: string): string[] =>
      codex.events.flatMap((event) =>
        event.type === 'reasoning' && event.subagentId === subagentId ? [event.text] : []
      )
    expect(reasoning()).toEqual(['Wait for ', 'the agent.', '\n\nCheck the result.'])
    expect(reasoning('thread-child')).toEqual(['Read a.ts.', '\n\nCheck the result.'])
  })

  it('reports usage limits', async () => {
    const codex = setup()
    await codex.start('Go')
    await expect(codex.waitFor('usage-limits')).resolves.toMatchObject({
      windows: [{ label: 'primary', usedPercent: 25, windowMinutes: 300, resetsAt: 1700000000 }]
    })
    await codex.waitFor('session.ended')
  })
})
