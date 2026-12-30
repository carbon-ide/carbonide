import type { SpawnedProcess } from '@anthropic-ai/claude-agent-sdk'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FAKE_CAPABILITIES, type AdapterProvider } from '../shared/adapters'
import { HOST_MESSAGE, type AgentRunList, type HostRequest, type HostResponse } from '../shared/ipc'
import { createChildAdapter } from './adapters/child'
import { createClaudeAdapter, type ClaudeSdk } from './adapters/claude'
import { createCodexAdapter } from './adapters/codex'
import { createCursorAdapter } from './adapters/cursor'
import type { AgentAdapter } from './adapters/types'
import { createAgentRunHost } from './agent-runs'
import { detectProject } from './compilers'
import { createHostRuntime, type HostRuntimeOptions } from './runtime'
import { CLOSE_LIMIT_MS, CODEX_EXIT_GRACE_MS, EXIT_WAIT_MS, TERM_GRACE_MS } from './stop-times'
import { isRunning, writeStubborn } from './stubborn.fixtures'

const CODEX_SERVER = resolve(__dirname, 'adapters/fake-codex-app-server.mjs')

const cleanUp: Array<() => unknown> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const end of cleanUp.splice(0).reverse()) {
    await end()
  }
})

type HostMessage = { type?: string; event?: { type?: string; payload?: { type?: string } } }

/** Whether each list of runs asked for a restart, and each refusal, in the order in which they were sent. */
function orderOf(messages: HostMessage[]): string[] {
  return messages.flatMap(({ type, event }) => {
    if (event?.type === 'agent-run.updated') {
      const { runs } = event.payload as unknown as AgentRunList
      return runs.some(({ needsRestart }) => needsRestart) ? 'list with a restart' : 'list'
    }
    return type === 'agent-run.rejected' ? 'refusal' : []
  })
}

/** Enough of the SDK for a turn that never ends. Like the real one, it starts Claude and only closes its input. */
function claudeThatRuns(script: string): AgentAdapter {
  const query: ClaudeSdk['query'] = ({ options }) => {
    // The quiet session that only reads the capabilities starts no process here.
    const claude: SpawnedProcess | undefined = options?.spawnClaudeCodeProcess?.({
      command: process.execPath,
      args: [script],
      env: { ...process.env },
      signal: new AbortController().signal
    })
    let close = (): void => undefined
    const closed = new Promise<void>((done) => {
      close = done
    })
    async function* messages(): AsyncGenerator<never, void> {
      await closed
    }
    return Object.assign(messages(), {
      initializationResult: async () => ({ models: [], commands: [], agents: [] }),
      setPermissionMode: async (mode: string) => ({ mode }),
      interrupt: async () => undefined,
      close: () => {
        claude?.stdin.end()
        close()
      }
    }) as unknown as ReturnType<ClaudeSdk['query']>
  }
  return createClaudeAdapter({
    run: async () => ({ code: 0, stdout: '{"loggedIn":true}', stderr: '', timedOut: false, missing: false }),
    loadSdk: async () => ({ query, resolveSettings: async () => ({ effective: {} }), BUILTIN_TOOL_NAMES: [] }),
    resolveBinary: () => ({ path: process.execPath, source: 'sdk' })
  })
}

async function openRun(
  adapter: AgentAdapter,
  sessionEndTimeoutMs?: number,
  { detect, onMessage }: { detect?: HostRuntimeOptions['detect']; onMessage?: (message: HostMessage) => void } = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'carbonide-shutdown-'))
  mkdirSync(join(root, 'app'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
  writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
  const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-shutdown-runs-'))
  const host = createHostRuntime({
    runsDir,
    adapters: [adapter],
    sessionEndTimeoutMs,
    detect,
    watch: () => ({ ready: Promise.resolve(), close: async () => undefined, failed: () => false })
  })
  cleanUp.push(() => host.stop())
  const answers: HostResponse[] = []
  let ended = 0
  let receive = (_event: { data: unknown }): void => undefined
  /** As the main process sends it, so it waits for the requests before it. */
  const post = (request: HostRequest): void => receive({ data: { type: HOST_MESSAGE.request, request } })
  let runs:AgentRunList['runs'] = []
  host.attachPort({
    on: (_event, listener) => (receive = listener),
    start: () => undefined,
    postMessage: (message) => {
      const envelope = message as HostMessage
      onMessage?.(envelope)
      if (envelope.type !== HOST_MESSAGE.event) {
        answers.push(message as HostResponse)
      } else if (envelope.event?.type === 'agent-run.updated') {
        runs = (envelope.event.payload as AgentRunList).runs
      } else if (envelope.event?.payload?.type === 'session.ended') {
        ended += 1
      }
    }
  })
  const respond = async (request: HostRequest): Promise<HostResponse | undefined> => {
    await host.handleRequest(request)
    return answers.find(({ id }) => id === request.id)
  }
  await respond({ id: 'open', type: 'project.open', path: root })
  const started = await respond({ id: 'start', type: 'agent-run.start' })
  if (started?.type !== 'agent-run.started') {
    throw new Error('The run did not start.')
  }
  const { id: runId, cwd } = started.run
  const work = (provider: AdapterProvider, prompt: string) =>
    respond({ id: 'work', type: 'adapter.start', provider, cwd, prompt, permissionMode: 'supervised' })
  const answer = (id: string): HostResponse | undefined => answers.find((entry) => entry.id === id)
  return { host, root, runsDir, runId, cwd, respond, post, answer, work, ended: () => ended, runs: () => runs }
}

describe('closing the host', () => {
  it.each(['claude', 'codex', 'fake'] as const)(
    'ends a %s process that ignores the cancel and SIGTERM, and what it started',
    async (provider) => {
      const stubborn = writeStubborn()
      cleanUp.push(stubborn.cleanUp)
      const adapter = {
        claude: () => claudeThatRuns(stubborn.script),
        codex: () => createCodexAdapter({ command: process.execPath, args: [stubborn.script] }),
        fake: () =>
          createChildAdapter({ provider: 'fake', capabilities: FAKE_CAPABILITIES, modulePath: stubborn.script })
      }[provider]()
      const run = await openRun(adapter)
      writeFileSync(join(run.cwd, 'edit.txt'), 'edit\n')
      // The stubborn Codex never answers the handshake, so its start stays open until it is ended.
      const working = run.work(provider, 'Work')
      const pids = await stubborn.started()
      expect(pids.filter(isRunning)).toHaveLength(2)

      const closing = Date.now()
      await run.host.stop()
      const took = Date.now() - closing
      expect(pids.filter(isRunning)).toEqual([])
      expect(took).toBeLessThan(CLOSE_LIMIT_MS)
      await working

      // The next launch still has the run and its edits.
      const next = createAgentRunHost({ runsDir: run.runsDir })
      expect(next.list()).toMatchObject([{ id: run.runId, status: 'review', changed: ['edit.txt'] }])
      expect(next.accept(run.runId, run.root)).toMatchObject({ ok: true, changed: ['edit.txt'] })
    }
  )
})

describe('an agent process that outlives every wait', () => {
  /** Stop, Accept and Discard change nothing and say why. */
  async function expectRefused(run: Awaited<ReturnType<typeof openRun>>, attempt: string): Promise<void> {
    for (const type of ['agent-run.stop', 'agent-run.accept', 'agent-run.discard'] as const) {
      expect(await run.respond({ id: `${attempt}-${type}`, type, runId: run.runId })).toMatchObject({
        type: 'agent-run.rejected',
        error: expect.stringContaining('did not stop in time')
      })
      // A process of its own is ended without a restart as soon as that is possible.
      expect(run.answer(`${attempt}-${type}`)).not.toHaveProperty('asksToRestart')
    }
    expect(run.ended()).toBe(0)
  }

  async function expectAccepted(run: Awaited<ReturnType<typeof openRun>>): Promise<void> {
    await vi.waitFor(() => expect(run.ended()).toBe(1), { timeout: 10_000 })
    // Without an edit, Stop removes the run.
    writeFileSync(join(run.cwd, 'edit.txt'), 'edit\n')
    expect(await run.respond({ id: 'stop', type: 'agent-run.stop', runId: run.runId })).toMatchObject({
      type: 'agent-run.updated'
    })
    expect(await run.respond({ id: 'accept', type: 'agent-run.accept', runId: run.runId })).toMatchObject({
      type: 'agent-run.accepted'
    })
  }

  /** Refuses every message, and its agent closes only when `closed` resolves. */
  function cursorThatRefuses(closed: Promise<void>): AgentAdapter {
    return createCursorAdapter({
      env: { CURSOR_API_KEY: 'unused' },
      load: async () => ({
        createAgent: async () => ({
          agentId: 'agent',
          send: async () => {
            throw new Error('The run failed.')
          },
          [Symbol.asyncDispose]: () => closed
        }),
        resumeAgent: () => new Promise<never>(() => undefined),
        listModels: async () => [{ id: 'default', displayName: 'Auto' }],
        isLoggedIn: async () => true
      })
    })
  }

  it('tells the window when the agent of a refused start has closed, so it stops asking for a restart', async () => {
    let close = (): void => undefined
    const run = await openRun(cursorThatRefuses(new Promise((resolve) => (close = resolve))), 100)
    await run.work('cursor', 'Work')
    expect(await run.respond({ id: 'early', type: 'agent-run.accept', runId: run.runId })).toMatchObject({
      type: 'agent-run.rejected',
      asksToRestart: true
    })
    expect(run.runs()).toMatchObject([{ id: run.runId, needsRestart: true }])

    close()
    await vi.waitFor(() => expect(run.runs()[0]).not.toHaveProperty('needsRestart'))
    expect(await run.respond({ id: 'late', type: 'agent-run.stop', runId: run.runId })).toMatchObject({
      type: 'agent-run.updated'
    })
  })

  it('sends the list that asks for a restart before the refusal', async () => {
    const sent: HostMessage[] = []
    const run = await openRun(cursorThatRefuses(new Promise(() => undefined)), 100, {
      onMessage: (message) => sent.push(message)
    })
    await run.work('cursor', 'Work')
    for (const type of ['agent-run.stop', 'agent-run.accept', 'agent-run.discard'] as const) {
      sent.length = 0
      await run.respond({ id: type, type, runId: run.runId })
      expect(orderOf(sent)).toEqual(['list with a restart', 'refusal'])
    }
  })

  it('takes the restart question back while another request is still running', async () => {
    let close = (): void => undefined
    let opening: Promise<void> = Promise.resolve()
    const detect = vi.fn(async (root: string) => {
      await opening
      return detectProject(root)
    })
    const run = await openRun(cursorThatRefuses(new Promise((resolve) => (close = resolve))), 100, { detect })
    await run.work('cursor', 'Work')
    await run.respond({ id: 'early', type: 'agent-run.accept', runId: run.runId })
    let open = (): void => undefined
    opening = new Promise((resolve) => (open = resolve))
    detect.mockClear()
    run.post({ id: 'slow', type: 'project.open', path: run.root })
    await vi.waitFor(() => expect(detect).toHaveBeenCalled())

    close()
    await vi.waitFor(() => expect(run.runs()[0]).not.toHaveProperty('needsRestart'))
    expect(run.answer('slow')).toBeUndefined()
    open()
    await vi.waitFor(() => expect(run.answer('slow')).toMatchObject({ type: 'project.opened' }))
  })

  it('takes the restart question back only after the refusal, also when the agent closes just before it', async () => {
    let close = (): void => undefined
    // Unlike a promise, this passes the end on at once, so it surely comes before the refusal.
    const closed = { then: (ended: () => void) => (close = ended) } as unknown as Promise<void>
    const cursor = cursorThatRefuses(new Promise(() => undefined))
    const adapter: AgentAdapter = {
      ...cursor,
      start: (context) => cursor.start({ ...context, hold: () => context.hold?.(closed) })
    }
    const sent: HostMessage[] = []
    const run = await openRun(adapter, 100, {
      onMessage: (message) => {
        sent.push(message)
        if (orderOf([message])[0] === 'list with a restart') {
          close()
        }
      }
    })
    await run.work('cursor', 'Work')
    sent.length = 0
    await run.respond({ id: 'early', type: 'agent-run.accept', runId: run.runId })
    await vi.waitFor(() => expect(orderOf(sent)).toEqual(['list with a restart', 'refusal', 'list']))
  })

  it('asks to restart the host for a Cursor session that never closes, and keeps its run until then', async () => {
    const run = await openRun(cursorThatRefuses(new Promise(() => undefined)), 100)
    writeFileSync(join(run.cwd, 'edit.txt'), 'edit\n')
    // The failure shows although the session stays open.
    expect(await run.work('cursor', 'Work')).toMatchObject({ error: expect.stringContaining('The run failed.') })
    for (const type of ['agent-run.stop', 'agent-run.accept', 'agent-run.discard'] as const) {
      expect(await run.respond({ id: type, type, runId: run.runId })).toMatchObject({
        type: 'agent-run.rejected',
        asksToRestart: true
      })
    }
    // Only the failed start itself was reported.
    expect(run.ended()).toBe(1)

    // The host still stops, and the next one has the run with its edits.
    await run.host.stop()
    const next = createAgentRunHost({ runsDir: run.runsDir })
    expect(next.accept(run.runId, run.root)).toMatchObject({ ok: true, changed: ['edit.txt'] })
  })

  it('asks to restart the host for a Cursor turn that ran, and whose agent never closes', async () => {
    const closing = vi.fn(() => new Promise<void>(() => undefined))
    const adapter = createCursorAdapter({
      env: { CURSOR_API_KEY: 'unused' },
      load: async () => ({
        createAgent: async () => ({
          agentId: 'agent',
          send: async () => ({
            async *stream() {},
            wait: async () => ({ id: 'run', status: 'finished' as const }),
            cancel: async () => undefined
          }),
          [Symbol.asyncDispose]: closing
        }),
        resumeAgent: () => new Promise<never>(() => undefined),
        listModels: async () => [{ id: 'default', displayName: 'Auto' }],
        isLoggedIn: async () => true
      })
    })
    const run = await openRun(adapter, 100)
    expect(await run.work('cursor', 'Work')).not.toHaveProperty('error')
    await vi.waitFor(() => expect(closing).toHaveBeenCalledOnce())
    for (const type of ['agent-run.stop', 'agent-run.accept', 'agent-run.discard'] as const) {
      expect(await run.respond({ id: type, type, runId: run.runId })).toMatchObject({
        type: 'agent-run.rejected',
        asksToRestart: true
      })
    }
    // The session is still open, unlike the one of a start that failed.
    expect(run.ended()).toBe(0)
  })

  it('keeps the run of a Codex that left a process Carbonide cannot kill, until it is gone', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-shutdown-codex-')))
    const log = join(home, 'messages.jsonl')
    const release = (): void => writeFileSync(`${log}.release`, '')
    cleanUp.push(release)
    const run = await openRun(
      createCodexAdapter({
        command: process.execPath,
        args: [CODEX_SERVER],
        env: { PATH: process.env.PATH, HOME: home, FAKE_CODEX_LOG: log }
      }),
      100
    )
    await run.work('codex', 'orphan')
    // Longer than Carbonide waits for Codex and its signals in total. The rest is for a busy computer.
    const longestWait = 2 * CODEX_EXIT_GRACE_MS + TERM_GRACE_MS + EXIT_WAIT_MS
    await new Promise((done) => setTimeout(done, longestWait + 2000))
    await expectRefused(run, 'early')
    release()
    await expectAccepted(run)
  }, 30_000)

  it('keeps the run of a Claude that survives SIGKILL for a while, until it is gone', async () => {
    const stubborn = writeStubborn()
    cleanUp.push(stubborn.cleanUp)
    const run = await openRun(claudeThatRuns(stubborn.script), 100)
    await run.work('claude', 'Work')
    const pids = await stubborn.started()
    const kill = process.kill.bind(process)
    // SIGKILL is sent only once, so it is held back here and takes effect later.
    const held = new Set<number>()
    const blocked = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal !== 'SIGKILL') {
        return kill(pid, signal)
      }
      held.add(pid)
      return true
    })
    await expectRefused(run, 'early')
    await vi.waitFor(() => expect(blocked).toHaveBeenCalledWith(pids[0], 'SIGKILL'), { timeout: 12_000, interval: 50 })
    // Longer than the time that a killed process gets.
    await new Promise((done) => setTimeout(done, 1200))
    await expectRefused(run, 'late')
    blocked.mockRestore()
    ;[...held].filter(isRunning).forEach((pid) => process.kill(pid, 'SIGKILL'))
    await expectAccepted(run)
  }, 40_000)
})
