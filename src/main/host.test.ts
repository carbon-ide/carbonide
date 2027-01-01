import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { EMPTY_CAPABILITIES } from '../shared/adapters'
import { RUN_NOT_AVAILABLE } from '../shared/agent-runs'
import { HOST_MESSAGE, type ChatEvent } from '../shared/ipc'
import {
  HOST_TAG,
  LONGEST_LIST_MS,
  type EndResult,
  type ProcessEntry,
  type ProcessRoot,
  type ProcessTarget
} from '../host/process-tree'
import { CLOSE_LIMIT_MS, CRASH_END_MS, HOST_STOP_TIMEOUT_MS, LEFTOVER_END_MS } from '../host/stop-times'
import { createHostRuntime, GRAPH_TIMEOUT_MS, type HostChild } from './host'
import { writeCrashFile } from './host-crash'

vi.mock('./host-crash', async (original) => ({
  ...(await original<typeof import('./host-crash')>()),
  writeCrashFile: vi.fn()
}))

class FakePort extends EventEmitter {
  readonly sent: unknown[] = []
  start(): void {}
  postMessage(message: unknown): void {
    this.sent.push(message)
  }
}

class FakeChild extends EventEmitter implements HostChild {
  killed = false
  posted: Array<{ message: unknown; transfer?: unknown }> = []

  postMessage(message: unknown, transfer?: unknown[]): void {
    this.posted.push({ message, transfer })
  }

  kill(): boolean {
    this.killed = true
    this.emit('exit', 0)
    return true
  }
}

describe('createHostRuntime', () => {
  it('round-trips a heartbeat through a fake child port', async () => {
    const child = new FakeChild()
    const port1 = new FakePort()
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => child,
      createChannel: () => ({
        port1: port1 as never,
        port2: port2 as never
      })
    })

    runtime.start()
    const pending = runtime.heartbeat()
    const request = port2.sent[0] as { request: { id: string } }
    port2.emit('message', {
      data: { id: request.request.id, type: 'heartbeat', payload: { at: 42, count: 3 } }
    })

    await expect(pending).resolves.toEqual({ at: 42, count: 3 })
    expect(child.posted[0]?.message).toEqual({ type: 'carbonide.host.port' })
  })

  it('restarts the host after an unexpected exit', () => {
    const children: FakeChild[] = []
    const runtime = createHostRuntime({
      fork: () => {
        const child = new FakeChild()
        children.push(child)
        return child
      },
      createChannel: () => ({
        port1: new FakePort() as never,
        port2: new FakePort() as never
      })
    })

    runtime.start()
    expect(children).toHaveLength(1)
    children[0]?.emit('exit', 1)
    expect(children).toHaveLength(2)
  })

  it('passes on the output of each host, also after a restart', () => {
    const children: Array<FakeChild & { stdout: PassThrough }> = []
    const onOutput = vi.fn()
    const runtime = createHostRuntime({
      fork: () => {
        const child = Object.assign(new FakeChild(), { stdout: new PassThrough() })
        children.push(child)
        return child
      },
      createChannel: () => ({ port1: new FakePort() as never, port2: new FakePort() as never }),
      onOutput
    })

    runtime.start()
    children[0]?.emit('exit', 1)
    expect(children).toHaveLength(2)
    expect(onOutput).toHaveBeenCalledTimes(2)
    expect(onOutput.mock.calls[0]?.[0]).toBe(children[0]?.stdout)
    expect(onOutput.mock.calls[1]?.[0]).toBe(children[1]?.stdout)
  })

  it('sends a chat turn, passes its events on, and ends the turn when the host exits', async () => {
    const child = new FakeChild()
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => child,
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    const events: ChatEvent[] = []
    runtime.onChatEvent((event) => events.push(event))
    runtime.start()

    const sending = runtime.sendChat({ chatId: 'chat-1', root: '/tmp/mini-next', folder: null, prompt: 'Go' })
    const { request } = port2.sent[0] as { request: { id: string; type: string } }
    expect(request).toMatchObject({ type: 'chat.send', chatId: 'chat-1', root: '/tmp/mini-next', folder: null, prompt: 'Go' })
    const emit = (chatId: string, event: object): void => {
      port2.emit('message', {
        data: { type: HOST_MESSAGE.event, event: { type: 'chat.event', payload: { chatId, event } } }
      })
    }
    for (const chatId of ['chat-1', 'chat-2']) {
      emit(chatId, { type: 'session.started', sessionId: `${chatId}-s`, provider: 'fake', cwd: '/tmp/run' })
    }
    port2.emit('message', { data: { id: request.id, type: 'chat.done', result: { ok: true } } })
    await expect(sending).resolves.toEqual({ ok: true })
    emit('chat-2', { type: 'session.ended', sessionId: 'chat-2-s', reason: 'completed' })
    emit('chat-1', { type: 'nonsense', sessionId: 'chat-1-s' })
    emit('chat-2', { type: 'chat.released' })
    emit('chat-1', { type: 'chat.turn' })
    emit('chat-1', { type: 'chat.turn', turnId: 'turn-1' })
    expect(events.slice(3)).toEqual([
      { chatId: 'chat-2', event: { type: 'chat.released' } },
      { chatId: 'chat-1', event: { type: 'chat.turn', turnId: 'turn-1' } }
    ])

    child.emit('exit', 1)
    expect(events.slice(5)).toEqual([
      { chatId: 'chat-1', event: expect.objectContaining({ type: 'session.ended', reason: 'error' }) },
      { chatId: 'chat-1', event: expect.objectContaining({ type: 'warning' }) }
    ])
  })

  it('does not know if the agent got a message when the host exits before it answers', async () => {
    const child = new FakeChild()
    const runtime = createHostRuntime({
      fork: () => child,
      createChannel: () => ({ port1: new FakePort() as never, port2: new FakePort() as never })
    })
    const message = { chatId: 'chat-1', turnId: 'turn-1', prompt: 'Use tabs' }
    await expect(runtime.steerChat(message)).rejects.toThrow('not running')
    runtime.start()
    const steering = runtime.steerChat(message)
    child.emit('exit', 1)
    await expect(steering).resolves.toMatchObject({ ok: false, unknown: true })
  })

  it('does not know if the agent got a message that starts a turn when the host exits before it answers', async () => {
    const child = new FakeChild()
    const runtime = createHostRuntime({
      fork: () => child,
      createChannel: () => ({ port1: new FakePort() as never, port2: new FakePort() as never })
    })
    const message = { chatId: 'chat-1', root: '/tmp/mini-next', folder: null, prompt: 'Go' }
    // The message never left, so it is known that the agent does not have it.
    await expect(runtime.sendChat(message)).rejects.toThrow('not running')
    runtime.start()
    const sending = runtime.sendChat(message)
    child.emit('exit', 1)
    await expect(sending).resolves.toMatchObject({ ok: false, unknown: true })
  })

  it('fails to read the catalog when the host refuses it', async () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    runtime.start()
    const answer = (response: object): void => {
      const { request } = port2.sent.at(-1) as { request: { id: string } }
      port2.emit('message', { data: { id: request.id, ...response } })
    }
    const refused = runtime.getChatCatalog('/tmp/mini-next')
    answer({ type: 'chat.catalog-rejected', error: 'That project is not open.' })
    await expect(refused).rejects.toThrow('That project is not open.')

    const catalog = { files: ['app/page.tsx'], skills: [] }
    const read = runtime.getChatCatalog('/tmp/mini-next')
    answer({ type: 'chat.cataloged', catalog })
    await expect(read).resolves.toEqual(catalog)
  })

  it('notes once in a finished chat that a restarted host forgot it', () => {
    const children: FakeChild[] = []
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => {
        const child = new FakeChild()
        children.push(child)
        return child
      },
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    const events: ChatEvent[] = []
    runtime.onChatEvent((event) => events.push(event))
    runtime.start()
    for (const event of [
      { type: 'session.started', sessionId: 's', provider: 'fake', cwd: '/tmp/run' },
      { type: 'session.ended', sessionId: 's', reason: 'completed' }
    ]) {
      port2.emit('message', {
        data: { type: HOST_MESSAGE.event, event: { type: 'chat.event', payload: { chatId: 'chat-1', event } } }
      })
    }

    children[0]?.emit('exit', 1)
    expect(events.slice(2)).toEqual([
      {
        chatId: 'chat-1',
        event: { type: 'warning', sessionId: 's', message: expect.stringContaining('earlier messages as text') }
      }
    ])
    // The new host never knew this chat, so its exit has nothing to add.
    children[1]?.emit('exit', 1)
    expect(children).toHaveLength(3)
    expect(events).toHaveLength(3)
  })

  it('stops the starting and running turns when their window is gone, and no ended one', async () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    runtime.start()
    for (const chatId of ['starting', 'running', 'ended']) {
      void runtime.sendChat({ chatId, root: '/tmp/mini-next', folder: null, prompt: 'Go' }).catch(() => undefined)
    }
    const requests = () => port2.sent.map((message) => (message as { request: { id: string; type: string } }).request)
    const emit = (chatId: string, event: object): void => {
      port2.emit('message', {
        data: { type: HOST_MESSAGE.event, event: { type: 'chat.event', payload: { chatId, event } } }
      })
    }
    for (const [index, chatId] of [[1, 'running'], [2, 'ended']] as const) {
      emit(chatId, { type: 'session.started', sessionId: chatId, provider: 'fake', cwd: '/tmp/run' })
      port2.emit('message', { data: { id: requests()[index]?.id, type: 'chat.done', result: { ok: true } } })
    }
    emit('ended', { type: 'session.ended', sessionId: 'ended', reason: 'completed' })
    await new Promise((resolve) => setTimeout(resolve, 0))

    runtime.stopAllChats()
    expect(requests().slice(3)).toEqual([
      expect.objectContaining({ type: 'chat.stop', chatId: 'starting' }),
      expect.objectContaining({ type: 'chat.stop', chatId: 'running' })
    ])
  })

  it('does not send a message that is stopped, or loses its window, while its setup is read', async () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    runtime.start()
    const types = () => port2.sent.map((message) => (message as { request: { type: string } }).request.type)
    const send = (chatId: string) => {
      let finish: () => void = () => undefined
      const result = runtime.sendChat(
        { chatId, root: '/tmp/mini-next', folder: null, prompt: 'Go' },
        () => new Promise((resolve) => (finish = () => resolve({ hiddenSkills: ['deploy'] })))
      )
      return { result, finish: () => finish() }
    }
    const stopped = send('stopped')
    const goesOn = send('goes-on')
    // The host does not know the message, so it is not asked.
    await expect(runtime.stopChat('stopped')).resolves.toEqual({ ok: true })
    stopped.finish()
    await expect(stopped.result).resolves.toMatchObject({ ok: false, error: expect.stringContaining('stopped') })
    expect(types()).toEqual([])

    goesOn.finish()
    await vi.waitFor(() => expect(types()).toEqual(['chat.send']))
    expect(port2.sent[0]).toMatchObject({ request: { chatId: 'goes-on', hiddenSkills: ['deploy'] } })
    goesOn.result.catch(() => undefined)

    const closed = send('closed')
    runtime.stopAllChats()
    closed.finish()
    await expect(closed.result).resolves.toMatchObject({ ok: false })
    expect(types()).toEqual(['chat.send', 'chat.stop'])
  })

  it('gives the host the settings that it asks for, and answers also when they cannot be read', async () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    const read = vi.fn(async (_root: string) => ({ hiddenSkills: ['deploy'] }))
    runtime.provideChatSetup(read)
    runtime.start()
    const ask = (id: string): void => {
      const event = { type: 'chat.setup-wanted', payload: { id, root: '/tmp/mini-next' } }
      port2.emit('message', { data: { type: HOST_MESSAGE.event, event } })
    }
    ask('a')
    await vi.waitFor(() => expect(port2.sent).toHaveLength(1))
    read.mockRejectedValueOnce(new Error('The settings file is gone.'))
    ask('b')
    await vi.waitFor(() => expect(port2.sent).toHaveLength(2))
    expect(read).toHaveBeenCalledWith('/tmp/mini-next')
    expect(port2.sent).toEqual([
      { type: HOST_MESSAGE.request, request: { id: 'a', type: 'chat.setup', setup: { hiddenSkills: ['deploy'] } } },
      { type: HOST_MESSAGE.request, request: { id: 'b', type: 'chat.setup', setup: null } }
    ])
  })

  it('stops a turn that is still starting after an earlier send of the same chat was answered', async () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    runtime.start()
    const chat = { chatId: 'chat-1', root: '/tmp/mini-next', folder: null, prompt: 'Go' }
    const requests = () => port2.sent.map((message) => (message as { request: { id: string; type: string } }).request)
    const reply = (index: number): void => {
      port2.emit('message', { data: { id: requests()[index]?.id, type: 'chat.done', result: { ok: true } } })
    }
    const sends = [runtime.sendChat(chat), runtime.sendChat(chat)]
    reply(0)
    await sends[0]
    runtime.stopAllChats()
    expect(requests().slice(2)).toEqual([expect.objectContaining({ type: 'chat.stop', chatId: 'chat-1' })])

    reply(1)
    await sends[1]
    runtime.stopAllChats()
    expect(requests()).toHaveLength(3)
  })

  it('lists the vendors for chat with their models, and says why one is not ready', async () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    runtime.start()
    const listed = runtime.chatOptions()
    const { request } = port2.sent[0] as { request: { id: string; type: string } }
    expect(request.type).toBe('chat.options')
    const models = [{ id: 'opus', label: 'Opus', efforts: ['low'] }]
    const adapter = (provider: string, available: boolean, state: string | null, hint: string | null = null) => ({
      provider,
      available,
      capabilities: { ...EMPTY_CAPABILITIES, models },
      login: state === null ? null : { provider, state, hint }
    })
    const adapters = [
      adapter('claude', true, 'ready'),
      adapter('codex', true, 'missing', 'Run `codex login`.'),
      adapter('cursor', false, 'ready'),
      adapter('fake', true, null),
      { provider: 'claude' }
    ]
    port2.emit('message', { data: { id: request.id, type: 'chat.options', adapters } })
    // The rail reads the reason from the login. The test agent and a damaged entry are left out.
    await expect(listed).resolves.toEqual(adapters.slice(0, 3))
  })

  it('asks the host to shut down, and kills it only when it does not exit in time', async () => {
    vi.useFakeTimers()
    try {
      const children: FakeChild[] = []
      const runtime = createHostRuntime({
        fork: () => {
          const child = new FakeChild()
          children.push(child)
          return child
        },
        createChannel: () => ({ port1: new FakePort() as never, port2: new FakePort() as never })
      })

      runtime.start()
      const stopped = vi.fn()
      void runtime.stop().then(stopped)
      void runtime.stop().then(stopped)
      expect(children[0]?.posted.at(-1)?.message).toEqual({ type: HOST_MESSAGE.shutdown })
      await vi.advanceTimersByTimeAsync(1000)
      expect(stopped).not.toHaveBeenCalled()
      children[0]?.emit('exit', 0)
      await vi.advanceTimersByTimeAsync(0)
      expect(stopped).toHaveBeenCalledTimes(2)
      expect(children[0]?.killed).toBe(false)
      expect(children).toHaveLength(1)

      runtime.start()
      const forced = runtime.stop()
      await vi.advanceTimersByTimeAsync(HOST_STOP_TIMEOUT_MS - 1)
      expect(children[1]?.killed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await forced
      expect(children[1]?.killed).toBe(true)
      expect(children).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  describe('with agents that outlive the host', () => {
    const host = { pid: 50, startedAt: 1 }
    const agent = { pid: 51, startedAt: 2 }

    /** Sends the list of all runs, as a host does when it starts and after each change. */
    function listRuns(port: FakePort | undefined, settled: Record<string, 'accepted' | null>): void {
      const runs = Object.entries(settled).map(([id, state]) => ({
        id,
        projectRoot: '/tmp/project',
        canonicalRoot: '/tmp/project',
        cwd: `/tmp/runs/${id}/tree`,
        isolation: 'copy',
        warning: null,
        status: 'review',
        changed: [],
        changes: [],
        settled: state,
        copyLeft: state !== null,
        backups: [],
        projectMissing: false
      }))
      port?.emit('message', {
        data: { type: HOST_MESSAGE.event, event: { type: 'agent-run.updated', payload: { runs } } }
      })
    }

    function setup(logsDir?: string) {
      const children: FakeChild[] = []
      const ports: FakePort[] = []
      const tags: string[] = []
      /** One for each host. */
      const targets: Array<() => ProcessTarget> = []
      /** What the process trees know to be left. */
      const left: ProcessRoot[] = []
      /** What a list showed to be left after the last signals. */
      const list: { shown: ProcessEntry[] } = { shown: [] }
      /** One for each call of `endProcesses`. */
      const finishers: Array<(result: EndResult) => void> = []
      const endProcesses = vi.fn(
        (_target: ProcessTarget, _timeoutMs: number, _later?: boolean) =>
          new Promise<EndResult>((resolve) => {
            finishers.push(resolve)
          })
      )
      const remember = vi.fn(async (): Promise<void> => undefined)
      const runtime = createHostRuntime({
        logsDir,
        fork: (tag) => {
          tags.push(tag)
          const child = new FakeChild()
          children.push(child)
          return child
        },
        createChannel: () => {
          const port2 = new FakePort()
          ports.push(port2)
          return { port1: new FakePort() as never, port2: port2 as never }
        },
        processTree: (target) => {
          targets.push(target)
          return {
            remember,
            end: (timeoutMs, { later } = {}) => endProcesses(target(), timeoutMs, later),
            left: () => left,
            shown: () => list.shown
          }
        }
      })
      runtime.start()
      children[0]?.emit('message', { type: HOST_MESSAGE.processes, host, agents: [agent, { pid: 'none' }] })
      listRuns(ports[0], { 'run-1': null, 'run-2': null })
      return {
        runtime,
        children,
        ports,
        tags,
        targets,
        left,
        list,
        remember,
        endProcesses,
        /** Answers the last call, or the one with this index. */
        finish: (result: EndResult, call = -1) => finishers.at(call)?.(result)
      }
    }

    it('keeps when an agent ended before the crash, as the host saw it', () => {
      const { children, targets } = setup()
      const ended = { ...agent, ended: true, oursUntil: 3 }
      children[0]?.emit('message', { type: HOST_MESSAGE.processes, host, agents: [ended] })
      children[0]?.emit('exit', 1)
      expect(targets[0]?.().roots[1]).toEqual(ended)
    })

    it('ends them after a crash, and only then starts the next host and answers', async () => {
      const { runtime, children, ports, tags, endProcesses, finish } = setup()
      children[0]?.emit('exit', 1)
      const oursUntil = expect.any(Number)
      expect(endProcesses).toHaveBeenCalledExactlyOnceWith(
        {
          // Another program can have their numbers from the exit on.
          roots: [{ ...host, ended: true, held: false, oursUntil }, { ...agent, oursUntil }],
          tags: [`${HOST_TAG}=${tags[0]}`]
        },
        CRASH_END_MS,
        false
      )
      const heartbeat = runtime.heartbeat()
      runtime.start()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(children).toHaveLength(1)

      finish('gone')
      await vi.waitFor(() => expect(ports[1]?.sent).toHaveLength(1))
      expect(children).toHaveLength(2)
      expect(tags[1]).not.toBe(tags[0])
      const { request } = ports[1]?.sent[0] as { request: { id: string } }
      ports[1]?.emit('message', { data: { id: request.id, type: 'heartbeat', payload: { at: 1, count: 1 } } })
      await expect(heartbeat).resolves.toEqual({ at: 1, count: 1 })
    })

    describe('and can still write after a crash', () => {
      const actions = [
        { act: 'acceptAgentRun', type: 'agent-run.accept' },
        { act: 'discardAgentRun', type: 'agent-run.discard' }
      ] as const

      /** The looks in the background only come when a test lets the time pass. */
      function crash() {
        vi.useFakeTimers()
        const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        onTestFinished(() => {
          report.mockRestore()
          vi.useRealTimers()
        })
        const started = setup()
        started.left.push(agent)
        started.children[0]?.emit('exit', 1)
        return started
      }

      const sentTypes = (port: FakePort | undefined): string[] =>
        (port?.sent ?? []).map((message) => (message as { request: { type: string } }).request.type)

      it.each(actions)('hold back $act until they are gone', async ({ act, type }) => {
        const { runtime, children, ports, endProcesses, finish } = crash()
        // Asked for before the next host runs, so it must not slip through with the restart.
        const early = runtime[act]('run-1')
        finish('unknown')
        await vi.waitFor(() => expect(endProcesses).toHaveBeenCalledTimes(2))
        expect(children).toHaveLength(2)
        finish('running')
        const refused = { ok: false, error: expect.stringContaining('nothing was changed') }
        await expect(early).resolves.toEqual(refused)

        const again = runtime[act]('run-1')
        await vi.waitFor(() => expect(endProcesses).toHaveBeenCalledTimes(3))
        finish('unknown')
        await expect(again).resolves.toEqual(refused)
        // Only the first cleanup may go by the numbers alone.
        expect(endProcesses.mock.calls.map(([, ...rest]) => rest)).toEqual([
          [CRASH_END_MS, false],
          [8000, true],
          [16_000, true]
        ])
        expect(sentTypes(ports[1])).toEqual([])

        void runtime[act]('run-1')
        await vi.waitFor(() => expect(endProcesses).toHaveBeenCalledTimes(4))
        finish('gone')
        await vi.waitFor(() => expect(sentTypes(ports[1])).toEqual([type]))
        // Nothing is left to look for.
        void runtime[act]('run-2')
        expect(sentTypes(ports[1])).toEqual([type, type])
        expect(endProcesses).toHaveBeenCalledTimes(4)
      })

      it('hold back nothing any more without a process list once their numbers are free', async () => {
        const { runtime, ports, left, endProcesses, finish } = crash()
        finish('unknown')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        left.pop()
        void runtime.acceptAgentRun('run-1')
        await vi.waitFor(() => expect(endProcesses).toHaveBeenCalledTimes(2))
        finish('unknown')
        await vi.waitFor(() => expect(sentTypes(ports[1])).toEqual(['agent-run.accept']))
      })

      it('are looked for once when two actions wait for them', async () => {
        const { runtime, ports, endProcesses, finish } = crash()
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        void runtime.acceptAgentRun('run-1')
        void runtime.discardAgentRun('run-2')
        await vi.waitFor(() => expect(endProcesses).toHaveBeenCalledTimes(2))
        finish('gone')
        await vi.waitFor(() => expect(sentTypes(ports[1])).toEqual(['agent-run.accept', 'agent-run.discard']))
        expect(endProcesses).toHaveBeenCalledTimes(2)
      })

      it('are named when an action is refused', async () => {
        const { runtime, ports, list, finish } = crash()
        const entry = (pid: number, name: string): ProcessEntry => ({
          pid,
          name,
          parent: 1,
          group: null,
          started: '1',
          startedAt: 1,
          tagged: false
        })
        list.shown = [entry(51, 'sudo'), entry(52, '')]
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        for (const [named, rest] of [
          ['sudo (process 51), process 52', []],
          ['sudo (process 51), process 52, node (process 53) and 1 more', [entry(53, 'node'), entry(54, 'node')]]
        ] as const) {
          list.shown.push(...rest)
          const accepted = runtime.acceptAgentRun('run-1')
          await vi.advanceTimersByTimeAsync(0)
          finish('running')
          await expect(accepted).resolves.toEqual({
            ok: false,
            error: expect.stringContaining(`end ${named} yourself`)
          })
        }
      })

      it('hold back a run that no host reported before two crashes in a row', async () => {
        const { runtime, children, ports, finish } = crash()
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        // The second host sends no list, and nothing of it is left.
        children[1]?.emit('exit', 1)
        finish('gone')
        await vi.waitFor(() => expect(ports).toHaveLength(3))
        listRuns(ports[2], { 'run-1': null, 'run-3': null })
        const accepted = runtime.acceptAgentRun('run-3')
        await vi.advanceTimersByTimeAsync(0)
        finish('running')
        await expect(accepted).resolves.toMatchObject({ ok: false, error: expect.stringContaining('nothing was changed') })
        expect(sentTypes(ports[2])).toEqual([])
      })

      it('hold up an action only for a short time when a look takes long, and the look goes on', async () => {
        const { runtime, ports, endProcesses, finish } = crash()
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        // The first look in the background got more time than the one after the crash.
        await vi.advanceTimersByTimeAsync(1000)
        expect(endProcesses.mock.calls.at(-1)?.[1]).toBe(2 * CRASH_END_MS)
        const accepted = vi.fn()
        void runtime.acceptAgentRun('run-1').then(accepted)
        await vi.advanceTimersByTimeAsync(CRASH_END_MS - 1)
        expect(accepted).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(accepted).toHaveBeenCalledExactlyOnceWith({
          ok: false,
          error: expect.stringContaining('end the process of that agent yourself')
        })
        finish('gone')
        await vi.advanceTimersByTimeAsync(0)
        void runtime.acceptAgentRun('run-1')
        expect(sentTypes(ports[1])).toEqual(['agent-run.accept'])
        expect(endProcesses).toHaveBeenCalledTimes(2)
      })

      it('hold back a chat message only when it goes on in an existing run', async () => {
        const { runtime, ports, endProcesses, finish } = crash()
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        const message = { chatId: 'chat-1', root: '/tmp/project', folder: { ino: '1', birthtime: '1' }, prompt: 'Go on' }
        const refused = runtime.sendChat({ ...message, runId: 'run-1' })
        await vi.advanceTimersByTimeAsync(0)
        finish('running')
        await expect(refused).resolves.toEqual({ ok: false, error: expect.stringContaining('the message was not sent') })
        expect(sentTypes(ports[1])).toEqual([])

        void runtime.sendChat({ ...message, chatId: 'chat-2' })
        expect(sentTypes(ports[1])).toEqual(['chat.send'])
        expect(endProcesses).toHaveBeenCalledTimes(2)

        void runtime.sendChat({ ...message, runId: 'run-1' })
        await vi.advanceTimersByTimeAsync(0)
        finish('gone')
        await vi.advanceTimersByTimeAsync(0)
        expect(sentTypes(ports[1])).toEqual(['chat.send', 'chat.send'])
      })

      it('hold back a rewind only when it puts files back', async () => {
        const { runtime, ports, endProcesses, finish } = crash()
        const rewind = { chatId: 'chat-1', root: '/tmp/project', checkpointId: 'first', runId: 'run-1', history: [] }
        // Asked for before the next host runs, so it must not slip through with the restart.
        const early = runtime.rewindChat({ ...rewind, revertFiles: true })
        finish('running')
        await vi.waitFor(() => expect(endProcesses).toHaveBeenCalledTimes(2))
        finish('running')
        await expect(early).resolves.toEqual({ ok: false, error: expect.stringContaining('nothing was changed') })
        expect(sentTypes(ports[1])).toEqual([])

        void runtime.rewindChat({ ...rewind, revertFiles: false })
        expect(sentTypes(ports[1])).toEqual(['chat.rewind'])

        void runtime.rewindChat({ ...rewind, revertFiles: true })
        await vi.waitFor(() => expect(endProcesses).toHaveBeenCalledTimes(3))
        finish('gone')
        await vi.waitFor(() => expect(sentTypes(ports[1])).toEqual(['chat.rewind', 'chat.rewind']))
      })

      it('hold back only the runs from before the crash, and no message that starts a new run', async () => {
        const { runtime, ports, endProcesses, finish } = crash()
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        // The last host started run-3, but crashed before it could report it.
        const before = { 'run-1': null, 'run-3': null }
        listRuns(ports[1], before)
        const message = { chatId: 'chat-new', root: '/tmp/project', folder: { ino: '1', birthtime: '1' }, prompt: 'Go' }
        void runtime.sendChat(message)
        listRuns(ports[1], { ...before, 'run-new': null })
        // The second message of the new thread names the run that the first one started.
        void runtime.sendChat({ ...message, runId: 'run-new' })
        void runtime.acceptAgentRun('run-new')
        const sent = ['chat.send', 'chat.send', 'agent-run.accept']
        expect(sentTypes(ports[1])).toEqual(sent)
        expect(endProcesses).toHaveBeenCalledTimes(1)

        for (const runId of ['run-1', 'run-3']) {
          const refused = runtime.sendChat({ ...message, chatId: runId, runId })
          await vi.advanceTimersByTimeAsync(0)
          finish('running')
          await expect(refused).resolves.toMatchObject({ ok: false })
        }
        expect(sentTypes(ports[1])).toEqual(sent)

        // One run was accepted, and its copy is still there. The other one was removed.
        listRuns(ports[1], { 'run-1': 'accepted' })
        void runtime.sendChat({ ...message, chatId: 'chat-1', runId: 'run-1' })
        void runtime.sendChat({ ...message, chatId: 'chat-3', runId: 'run-3' })
        expect(sentTypes(ports[1])).toEqual([...sent, 'chat.send', 'chat.send'])
        expect(endProcesses).toHaveBeenCalledTimes(3)
      })

      it.each([
        ['the look', 'run-1', true],
        ['the next host', 'run-1', false],
        ['the next host, in a new thread', undefined, false]
      ])('let a stop take back a message at once that waits for %s', async (_name, runId, hostRuns) => {
        const { runtime, ports, finish } = crash()
        if (hostRuns) {
          finish('running')
          await vi.waitFor(() => expect(ports).toHaveLength(2))
        }
        const message = { chatId: 'chat-1', root: '/tmp/project', folder: { ino: '1', birthtime: '1' }, prompt: 'Go on' }
        const sent = runtime.sendChat({ ...message, runId })
        await vi.advanceTimersByTimeAsync(0)
        // Neither the look nor the restart ends before both are answered.
        await expect(runtime.stopChat('chat-1')).resolves.toEqual({ ok: true })
        await expect(sent).resolves.toEqual({ ok: false, error: expect.stringContaining('stopped before') })
        finish('gone')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        await vi.advanceTimersByTimeAsync(0)
        expect(sentTypes(ports[1])).toEqual([])
      })

      it('let a stop succeed for a waiting message when the host has no turn to stop', async () => {
        const { runtime, ports, finish } = crash()
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        const message = { chatId: 'chat-1', root: '/tmp/project', folder: { ino: '1', birthtime: '1' }, prompt: 'Go on' }
        void runtime.sendChat(message)
        const waiting = runtime.sendChat({ ...message, runId: 'run-1' })
        const stopping = runtime.stopChat('chat-1')
        await expect(waiting).resolves.toMatchObject({ ok: false })
        // The host is asked too, because it has the other message.
        expect(sentTypes(ports[1])).toEqual(['chat.send', 'chat.stop'])
        const { request } = ports[1]?.sent[1] as { request: { id: string } }
        const result = { ok: false, error: 'No turn is running.' }
        ports[1]?.emit('message', { data: { id: request.id, type: 'chat.done', result } })
        await expect(stopping).resolves.toEqual({ ok: true })
      })

      it('hold back a message whose setup was read during the crash, and send it with that setup', async () => {
        const { runtime, ports, finish } = crash()
        let finishSetup = (): void => undefined
        const setup = new Promise<{ hiddenSkills: string[] }>((resolve) => {
          finishSetup = () => resolve({ hiddenSkills: ['deploy'] })
        })
        const folder = { ino: '1', birthtime: '1' }
        const message = { chatId: 'chat-1', root: '/tmp/project', folder, prompt: 'Go on', runId: 'run-1' }
        void runtime.sendChat(message, () => setup)
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        finishSetup()
        await vi.advanceTimersByTimeAsync(0)
        expect(sentTypes(ports[1])).toEqual([])

        finish('gone')
        await vi.waitFor(() => expect(sentTypes(ports[1])).toEqual(['chat.send']))
        expect(ports[1]?.sent[0]).toMatchObject({ request: { runId: 'run-1', hiddenSkills: ['deploy'] } })
      })

      it('are looked for in the background, until they are gone', async () => {
        const { runtime, ports, endProcesses, finish } = crash()
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        await vi.advanceTimersByTimeAsync(1000)
        expect(endProcesses).toHaveBeenCalledTimes(2)
        finish('running')
        await vi.advanceTimersByTimeAsync(5000)
        expect(endProcesses).toHaveBeenCalledTimes(3)
        finish('gone')
        await vi.advanceTimersByTimeAsync(600_000)
        expect(endProcesses).toHaveBeenCalledTimes(3)
        void runtime.acceptAgentRun('run-1')
        expect(sentTypes(ports[1])).toEqual(['agent-run.accept'])
      })

      it('are looked for in the background only a few times', async () => {
        const { endProcesses, finish } = crash()
        for (let look = 0; look < 20; look += 1) {
          finish('running')
          await vi.advanceTimersByTimeAsync(60_000)
        }
        expect(endProcesses).toHaveBeenCalledTimes(6)
      })

      it('are ended once more when the app closes, which still takes no longer than it may', async () => {
        const { runtime, children, ports, endProcesses, finish } = crash()
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        // A look that runs already does not hold this up.
        void runtime.acceptAgentRun('run-1').catch(() => undefined)
        await vi.advanceTimersByTimeAsync(0)
        const stopped = vi.fn()
        void runtime.stop().then(stopped)
        expect(endProcesses.mock.calls.at(-1)?.slice(1)).toEqual([CLOSE_LIMIT_MS, true])
        expect(endProcesses).toHaveBeenCalledTimes(3)
        children[1]?.emit('exit', 0)
        await vi.advanceTimersByTimeAsync(CLOSE_LIMIT_MS - 1)
        expect(stopped).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(stopped).toHaveBeenCalledOnce()
        await vi.advanceTimersByTimeAsync(600_000)
        expect(endProcesses).toHaveBeenCalledTimes(3)
      })

      it('hold back Accept after a restart that went on without a process list', async () => {
        vi.useFakeTimers()
        const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        onTestFinished(() => {
          report.mockRestore()
          vi.useRealTimers()
        })
        const { runtime, children, ports, tags, left, endProcesses, finish } = setup()
        left.push(agent)
        const restarting = runtime.restart(tags[0] ?? '')
        children[0]?.emit('exit', 1)
        await vi.advanceTimersByTimeAsync(0)
        finish('unknown')
        await restarting
        expect(ports).toHaveLength(2)
        const accepted = runtime.acceptAgentRun('run-1')
        await vi.advanceTimersByTimeAsync(0)
        expect(endProcesses).toHaveBeenCalledTimes(2)
        finish('unknown')
        await expect(accepted).resolves.toMatchObject({ ok: false, error: expect.stringContaining('another program') })
        expect(sentTypes(ports[1])).toEqual([])
      })

      it('also hold back Accept when the next host crashes during the look', async () => {
        const { runtime, children, ports, endProcesses, finish } = crash()
        finish('running')
        await vi.waitFor(() => expect(ports).toHaveLength(2))
        const accepted = runtime.acceptAgentRun('run-1')
        await vi.advanceTimersByTimeAsync(0)
        children[1]?.emit('exit', 1)
        expect(endProcesses).toHaveBeenCalledTimes(3)
        // The agents of the first host are gone, but not those of the second.
        finish('gone', 1)
        await vi.advanceTimersByTimeAsync(0)
        finish('running', 2)
        await vi.waitFor(() => expect(endProcesses).toHaveBeenCalledTimes(4))
        finish('running', 3)
        await expect(accepted).resolves.toMatchObject({ ok: false, error: expect.stringContaining('nothing was changed') })
        expect(ports).toHaveLength(3)
        expect(sentTypes(ports[2])).toEqual([])
      })
    })

    it('waits for them when the app closes right after a crash, and starts no other host', async () => {
      const { runtime, children, finish } = setup()
      children[0]?.emit('exit', 1)
      const stopped = vi.fn()
      const stopping = runtime.stop().then(stopped)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(stopped).not.toHaveBeenCalled()
      finish('gone')
      await stopping
      expect(children).toHaveLength(1)
    })

    it.each([
      { code: 0, calls: 0 },
      { code: 1, calls: 1 }
    ])('checks for them after a stop only when the host exits with an error: $code', async ({ code, calls }) => {
      const { runtime, children, endProcesses, finish } = setup()
      const stopping = runtime.stop()
      children[0]?.emit('exit', code)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(endProcesses).toHaveBeenCalledTimes(calls)
      finish('gone')
      await stopping
      expect(children[0]?.killed).toBe(false)
    })

    describe('and the process list of a stop is slow', () => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor

      /** `list` completes the list, and `posted` says whether the host was asked to end. */
      function slowList(name: NodeJS.Platform) {
        vi.useFakeTimers()
        const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        Object.defineProperty(process, 'platform', { ...platform, value: name })
        onTestFinished(() => {
          Object.defineProperty(process, 'platform', platform)
          report.mockRestore()
          vi.useRealTimers()
        })
        const started = setup()
        let complete = (): void => undefined
        started.remember.mockReturnValue(new Promise((resolve) => (complete = resolve)))
        const posted = (): boolean =>
          started.children[0]?.posted.some(
            ({ message }) => (message as { type: string }).type === HOST_MESSAGE.shutdown
          ) ?? false
        return { ...started, posted, completeList: () => complete() }
      }

      it('waits for it before it looks for the agents of a host that exits with an error', async () => {
        const { runtime, children, endProcesses, finish, completeList } = slowList('linux')
        const stopping = runtime.stop()
        children[0]?.emit('exit', 1)
        await vi.advanceTimersByTimeAsync(HOST_STOP_TIMEOUT_MS - 1)
        expect(endProcesses).not.toHaveBeenCalled()
        completeList()
        await vi.advanceTimersByTimeAsync(0)
        expect(endProcesses).toHaveBeenCalledOnce()
        finish('gone')
        await stopping
      })

      it.each(['linux', 'darwin'] as const)('still closes in time when it never comes, on %s', async (name) => {
        const { runtime, children, endProcesses, finish, posted } = slowList(name)
        const begun = Date.now()
        const stopping = runtime.stop()
        if (name === 'linux') {
          children[0]?.emit('exit', 1)
        }
        await vi.advanceTimersByTimeAsync(HOST_STOP_TIMEOUT_MS)
        await vi.advanceTimersByTimeAsync(0)
        expect(posted()).toBe(true)
        // The rest of the time is for the end of the agents.
        const timeoutMs = endProcesses.mock.calls[0]?.[1] ?? Infinity
        expect(Date.now() - begun + timeoutMs).toBeLessThanOrEqual(CLOSE_LIMIT_MS)
        finish('gone')
        await stopping
      })

      it('asks the host to end only once the list is there on macOS, and within the same time', async () => {
        const { runtime, children, endProcesses, finish, posted, completeList } = slowList('darwin')
        const stopping = runtime.stop()
        await vi.advanceTimersByTimeAsync(1000)
        expect(posted()).toBe(false)
        completeList()
        await vi.advanceTimersByTimeAsync(0)
        expect(posted()).toBe(true)
        await vi.advanceTimersByTimeAsync(HOST_STOP_TIMEOUT_MS - 1001)
        expect(endProcesses).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(endProcesses).toHaveBeenCalledOnce()
        finish('gone')
        await stopping
        expect(children[0]?.killed).toBe(true)
      })
    })

    it('starts the next host after a short time when the crash file cannot be written yet', async () => {
      vi.useFakeTimers()
      onTestFinished(() => void vi.useRealTimers())
      // A folder on a lost drive.
      vi.mocked(writeCrashFile).mockReturnValue(new Promise(() => undefined))
      const { runtime, children, finish } = setup('/mnt/lost')
      const notices: string[] = []
      runtime.onNotice((text) => notices.push(text))
      children[0]?.emit('exit', 1)
      finish('gone')
      await vi.advanceTimersByTimeAsync(1000)
      expect(writeCrashFile).toHaveBeenCalledOnce()
      expect(children).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2000)
      expect(children).toHaveLength(2)
      expect(notices).toEqual(['The background process stopped and was restarted (exit code 1).'])
    })

    it('starts the next host after a restart only once every process is known to be gone', async () => {
      vi.useFakeTimers()
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        const { runtime, children, tags, targets, endProcesses, finish } = setup()
        const notices: string[] = []
        runtime.onNotice((text) => notices.push(text))
        const [restarted, again] = [vi.fn(), vi.fn()]
        void runtime.restart(tags[0] ?? '').then(restarted)
        // The user confirms the same question once more while it runs.
        void runtime.restart(tags[0] ?? '').then(again)
        expect(children[0]?.posted.at(-1)?.message).toEqual({ type: HOST_MESSAGE.shutdown })
        children[0]?.emit('exit', 1)
        for (const round of [1, 2, 3]) {
          await vi.advanceTimersByTimeAsync(1000)
          expect(endProcesses).toHaveBeenCalledTimes(round)
          expect(children).toHaveLength(1)
          // Every round goes on with the same tree.
          expect(targets).toHaveLength(1)
          finish(round === 3 ? 'gone' : 'running')
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(children).toHaveLength(2)
        expect(restarted).toHaveBeenCalledExactlyOnceWith(true)
        expect(again).toHaveBeenCalledExactlyOnceWith(true)
        // It is not a crash, so the only line says why the restart takes long.
        expect(notices).toEqual([expect.stringContaining('Carbonide keeps trying')])
      } finally {
        report.mockRestore()
        vi.useRealTimers()
      }
    })

    it('gives each round of a restart more time, and still closes in time during a long one', async () => {
      vi.useFakeTimers()
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        const { runtime, children, tags, endProcesses, finish } = setup()
        void runtime.restart(tags[0] ?? '')
        children[0]?.emit('exit', 1)
        for (let round = 0; round < 5; round += 1) {
          await vi.advanceTimersByTimeAsync(1000)
          finish('running')
        }
        await vi.advanceTimersByTimeAsync(1000)
        const looks = (): unknown[] => endProcesses.mock.calls.map(([, ...rest]) => rest)
        // Only the first one may go by the numbers alone.
        const rounds = [
          [LEFTOVER_END_MS, false],
          ...[CRASH_END_MS, 8000, 16_000, LONGEST_LIST_MS, LONGEST_LIST_MS].map((timeoutMs) => [timeoutMs, true])
        ]
        expect(looks()).toEqual(rounds)

        const stopped = vi.fn()
        void runtime.stop().then(stopped)
        // The round that runs can take longer than the app has, so closing starts a look of its own.
        expect(looks()).toEqual([...rounds, [CLOSE_LIMIT_MS, true]])
        await vi.advanceTimersByTimeAsync(CLOSE_LIMIT_MS)
        expect(stopped).toHaveBeenCalledOnce()
        finish('gone')
        await vi.advanceTimersByTimeAsync(0)
        expect(children).toHaveLength(1)
      } finally {
        report.mockRestore()
        vi.useRealTimers()
      }
    })

    it('gives a project that is opened during a long restart its full time', async () => {
      vi.useFakeTimers()
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        const { runtime, children, ports, tags, finish } = setup()
        void runtime.restart(tags[0] ?? '')
        children[0]?.emit('exit', 1)
        await vi.advanceTimersByTimeAsync(0)
        runtime.openProject('/tmp/other').catch(() => undefined)
        finish('running')
        await vi.advanceTimersByTimeAsync(60_000)
        finish('gone')
        await vi.advanceTimersByTimeAsync(0)
        expect(ports[1]?.sent).toEqual([
          {
            type: HOST_MESSAGE.request,
            request: expect.objectContaining({ type: 'project.open', path: '/tmp/other', deadline: Date.now() + 30_000 })
          }
        ])
      } finally {
        report.mockRestore()
        vi.useRealTimers()
      }
    })

    it('starts the next host without a process list only once the last one has ended, and says so', async () => {
      vi.useFakeTimers()
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        const { runtime, children, tags, finish } = setup()
        const notices: string[] = []
        runtime.onNotice((text) => notices.push(text))
        // The host does not react to the kill at first.
        vi.spyOn(children[0] as FakeChild, 'kill').mockReturnValue(true)
        void runtime.restart(tags[0] ?? '')
        await vi.advanceTimersByTimeAsync(HOST_STOP_TIMEOUT_MS)
        finish('unknown')
        await vi.advanceTimersByTimeAsync(1000)
        expect(children).toHaveLength(1)
        children[0]?.emit('exit', 1)
        finish('unknown')
        await vi.advanceTimersByTimeAsync(0)
        expect(children).toHaveLength(2)
        expect(notices).toEqual([
          expect.stringContaining('Carbonide keeps trying'),
          expect.stringContaining('could not list the running processes')
        ])
      } finally {
        report.mockRestore()
        vi.useRealTimers()
      }
    })

    it('passes on nothing more from a host that is being replaced', async () => {
      const { runtime, children, ports, tags } = setup()
      const events: ChatEvent[] = []
      runtime.onChatEvent((event) => events.push(event))
      const emit = (port: FakePort | undefined, event: object): void => {
        const payload = { chatId: 'chat-1', event }
        port?.emit('message', { data: { type: HOST_MESSAGE.event, event: { type: 'chat.event', payload } } })
      }
      emit(ports[0], { type: 'session.started', sessionId: 'old', provider: 'fake', cwd: '/tmp/run' })
      const restarting = runtime.restart(tags[0] ?? '')
      const cancelled = { type: 'session.ended', sessionId: 'old', reason: 'cancelled' }
      const types = ['session.started', 'session.ended', 'warning']
      emit(ports[0], cancelled)
      expect(events.map(({ event }) => event.type)).toEqual(types)

      children[0]?.emit('exit', 0)
      await restarting
      emit(ports[0], cancelled)
      expect(events.map(({ event }) => event.type)).toEqual(types)
      emit(ports[1], { type: 'session.started', sessionId: 'new', provider: 'fake', cwd: '/tmp/run' })
      expect(events.at(-1)?.event).toMatchObject({ type: 'session.started', sessionId: 'new' })
    })

    it('still passes on how a turn ends while the app closes', async () => {
      const { runtime, children, ports } = setup()
      const events: ChatEvent[] = []
      runtime.onChatEvent((event) => events.push(event))
      const emit = (event: object): void => {
        const payload = { chatId: 'chat-1', event }
        ports[0]?.emit('message', { data: { type: HOST_MESSAGE.event, event: { type: 'chat.event', payload } } })
      }
      emit({ type: 'session.started', sessionId: 's', provider: 'fake', cwd: '/tmp/run' })
      const stopping = runtime.stop()
      emit({ type: 'session.ended', sessionId: 's', reason: 'completed' })
      expect(events.at(-1)?.event).toMatchObject({ type: 'session.ended', reason: 'completed' })
      children[0]?.emit('exit', 0)
      await stopping
      expect(events).toHaveLength(2)
    })

    it('gives up a restart when the app closes', async () => {
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { runtime, children, tags, finish } = setup()
      const restarting = runtime.restart(tags[0] ?? '')
      children[0]?.emit('exit', 1)
      await new Promise((resolve) => setTimeout(resolve, 0))
      const stopping = runtime.stop()
      finish('running')
      await stopping
      await expect(restarting).resolves.toBe(false)
      expect(children).toHaveLength(1)
      report.mockRestore()
    })

    it('does not stop a newer host for a restart that an earlier one offered', async () => {
      const { runtime, children, tags, finish } = setup()
      const offered = tags[0] ?? ''
      children[0]?.emit('exit', 1)
      // The replacement is on its way already, so the restart waits for it.
      const restarted = vi.fn()
      const restarting = runtime.restart(offered).then(restarted)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(restarted).not.toHaveBeenCalled()
      finish('gone')
      await restarting
      expect(restarted).toHaveBeenCalledExactlyOnceWith(false)
      expect(children).toHaveLength(2)

      await expect(runtime.restart(offered)).resolves.toBe(false)
      expect(children).toHaveLength(2)
      expect(children[1]?.posted.map(({ message }) => message)).not.toContainEqual({ type: HOST_MESSAGE.shutdown })
    })

    it('passes on that only a restart ends the agent of a run, and names the host', async () => {
      const { runtime, ports, tags } = setup()
      const error = 'It did not stop.'
      for (const act of ['stopAgentRun', 'acceptAgentRun', 'discardAgentRun'] as const) {
        const acted = runtime[act]('run-1')
        const { request } = ports[0]?.sent.at(-1) as { request: { id: string } }
        ports[0]?.emit('message', {
          data: { id: request.id, type: 'agent-run.rejected', error, asksToRestart: true }
        })
        await expect(acted).resolves.toEqual({ ok: false, error, restartToken: tags[0] })
      }
    })

    it('ends them together with a host that does not stop in time', async () => {
      vi.useFakeTimers()
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        const { runtime, children, targets, endProcesses, finish } = setup()
        const stopping = runtime.stop()
        await vi.advanceTimersByTimeAsync(HOST_STOP_TIMEOUT_MS)
        // The host is still there, so the agents are found below it.
        expect(targets[0]?.().roots).toEqual([{ ...host, ended: false, held: true }, agent])
        expect(endProcesses.mock.calls[0]?.[1]).toBe(LEFTOVER_END_MS)
        expect(children[0]?.killed).toBe(false)
        // Another program can get its number once its exit is reported, also while the agents are still being ended.
        children[0]?.emit('exit', 1)
        const oursUntil = Date.now()
        expect(targets[0]?.().roots).toEqual([
          { ...host, ended: true, held: false, oursUntil },
          { ...agent, oursUntil }
        ])
        finish('running')
        await stopping
        expect(children[0]?.killed).toBe(true)
        expect(report).toHaveBeenCalledOnce()
      } finally {
        report.mockRestore()
        vi.useRealTimers()
      }
    })
  })

  it('passes on the folder of the project', async () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    runtime.start()
    const project = { root: '/tmp/mini-next', folder: { ino: '1', birthtime: '1' } }
    const reply = (type: 'project.opened' | 'project.state', canonicalRoot: string): void => {
      const { request } = port2.sent.at(-1) as { request: { id: string } }
      port2.emit('message', { data: { id: request.id, type, canonicalRoot, ...project } })
    }
    expect(runtime.openedFolder(project.root)).toBeNull()
    const opened = runtime.openProject(project.root)
    reply('project.opened', '/tmp/one')
    await expect(opened).resolves.toEqual({ ok: true, ...project })
    expect(runtime.openedFolder(project.root)).toBe('/tmp/one')
    const current = runtime.getProject()
    reply('project.state', '/tmp/two')
    await expect(current).resolves.toEqual(project)
    expect(runtime.openedFolder(project.root)).toBe('/tmp/two')
  })

  it('waits longer for the open project when the caller asks for it', async () => {
    vi.useFakeTimers()
    try {
      const port2 = new FakePort()
      const runtime = createHostRuntime({
        fork: () => new FakeChild(),
        createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
      })
      runtime.start()
      const short = expect(runtime.getProject()).rejects.toThrow('Host request timed out')
      const long = runtime.getProject(GRAPH_TIMEOUT_MS)
      const { request } = port2.sent.at(-1) as { request: { id: string } }
      await vi.advanceTimersByTimeAsync(GRAPH_TIMEOUT_MS - 1)
      await short
      port2.emit('message', { data: { id: request.id, type: 'project.state', root: '/tmp/mini-next' } })
      await expect(long).resolves.toMatchObject({ root: '/tmp/mini-next' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('reopens the active project after the host restarts', async () => {
    const children: FakeChild[] = []
    const ports: FakePort[] = []
    const runtime = createHostRuntime({
      fork: () => {
        const child = new FakeChild()
        children.push(child)
        return child
      },
      createChannel: () => {
        const port2 = new FakePort()
        ports.push(port2)
        return {
          port1: new FakePort() as never,
          port2: port2 as never
        }
      }
    })

    runtime.start()
    const opened = runtime.openProject('/tmp/mini-next')
    const first = ports[0]?.sent[0] as { request: { id: string } }
    ports[0]?.emit('message', {
      data: { id: first.request.id, type: 'project.opened', root: '/tmp/mini-next' }
    })
    await expect(opened).resolves.toEqual({ ok: true, root: '/tmp/mini-next' })

    children[0]?.emit('exit', 1)
    await vi.waitFor(() => {
      expect(ports[1]?.sent.some((message) => {
        const envelope = message as { request?: { type?: string; path?: string } }
        return envelope.request?.type === 'project.open' && envelope.request.path === '/tmp/mini-next'
      })).toBe(true)
    })

    children[1]?.emit('exit', 1)
    await vi.waitFor(() => {
      expect(ports[2]?.sent.some((message) => {
        const envelope = message as { request?: { type?: string; path?: string } }
        return envelope.request?.type === 'project.open' && envelope.request.path === '/tmp/mini-next'
      })).toBe(true)
    })
  })

  it('waits as long as a close takes, and does not open the closed project again after a restart', async () => {
    vi.useFakeTimers()
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const children: FakeChild[] = []
      const ports: FakePort[] = []
      const runtime = createHostRuntime({
        fork: () => {
          const child = new FakeChild()
          children.push(child)
          return child
        },
        createChannel: () => {
          const port2 = new FakePort()
          ports.push(port2)
          return { port1: new FakePort() as never, port2: port2 as never }
        }
      })
      const lastRequest = (): { id: string; type: string } =>
        (ports[0]?.sent.at(-1) as { request: { id: string; type: string } }).request

      runtime.start()
      const opened = runtime.openProject('/tmp/mini-next')
      ports[0]?.emit('message', { data: { id: lastRequest().id, type: 'project.opened', root: '/tmp/mini-next' } })
      await opened
      const closed = vi.fn()
      const closing = runtime.closeProject().then(closed)
      expect(lastRequest().type).toBe('project.close')
      // An agent that does not react is given longer than most requests may take.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(closed).not.toHaveBeenCalled()
      ports[0]?.emit('message', { data: { id: lastRequest().id, type: 'project.closed' } })
      await closing

      children[0]?.emit('exit', 1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(ports).toHaveLength(2)
      expect(ports[1]?.sent).toEqual([])
    } finally {
      report.mockRestore()
      vi.useRealTimers()
    }
  })

  it('does not report a timed-out open as successful', async () => {
    vi.useFakeTimers()
    try {
      const port2 = new FakePort()
      const runtime = createHostRuntime({
        fork: () => new FakeChild(),
        createChannel: () => ({
          port1: new FakePort() as never,
          port2: port2 as never
        })
      })

      runtime.start()
      const opened = runtime.openProject('/tmp/mini-next')
      await vi.advanceTimersByTimeAsync(30000)
      const lookup = port2.sent.find((message) => {
        const envelope = message as { request?: { type?: string } }
        return envelope.request?.type === 'project.get'
      }) as { request: { id: string } } | undefined
      expect(lookup).toBeDefined()
      port2.emit('message', {
        data: { id: lookup?.request.id, type: 'project.state', root: '/tmp/mini-next' }
      })

      await expect(opened).rejects.toThrow('Host request timed out')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not treat a timed-out same-path reopen as success', async () => {
    vi.useFakeTimers()
    try {
      const port2 = new FakePort()
      const runtime = createHostRuntime({
        fork: () => new FakeChild(),
        createChannel: () => ({
          port1: new FakePort() as never,
          port2: port2 as never
        })
      })

      runtime.start()
      const first = runtime.openProject('/tmp/mini-next')
      const opened = port2.sent[0] as { request: { id: string } }
      port2.emit('message', {
        data: { id: opened.request.id, type: 'project.opened', root: '/tmp/mini-next' }
      })
      await expect(first).resolves.toEqual({ ok: true, root: '/tmp/mini-next' })

      const reopen = runtime.openProject('/tmp/mini-next')
      await vi.advanceTimersByTimeAsync(30000)
      const lookup = [...port2.sent].reverse().find((message) => {
        const envelope = message as { request?: { type?: string } }
        return envelope.request?.type === 'project.get'
      }) as { request: { id: string } } | undefined
      port2.emit('message', {
        data: { id: lookup?.request.id, type: 'project.state', root: '/tmp/mini-next' }
      })

      await expect(reopen).rejects.toThrow('Host request timed out')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports an open that the host finishes after the timeout, once and only for that request', async () => {
    vi.useFakeTimers()
    try {
      const children: FakeChild[] = []
      const ports: FakePort[] = []
      const runtime = createHostRuntime({
        fork: () => {
          const child = new FakeChild()
          children.push(child)
          return child
        },
        createChannel: () => {
          const port2 = new FakePort()
          ports.push(port2)
          return { port1: new FakePort() as never, port2: port2 as never }
        }
      })
      const openRequests = (port: FakePort | undefined): Array<{ id: string; path?: string }> =>
        (port?.sent ?? [])
          .map((message) => (message as { request: { id: string; type: string; path?: string } }).request)
          .filter((request) => request.type === 'project.open')

      runtime.start()
      const lateRoots: Array<string | null> = []
      const openLate = (path: string): Promise<void> =>
        expect(
          runtime.openProject(path, (late) => void late.then((root) => lateRoots.push(root)))
        ).rejects.toThrow('Host request timed out')
      const rejected = openLate('/tmp/broken')
      const opened = openLate('/tmp/slow-next')
      // Both opens time out, and so does the lookup that follows each of them.
      await vi.advanceTimersByTimeAsync(35000)
      await rejected
      await opened
      expect(lateRoots).toEqual([])

      const [broken, slow] = openRequests(ports[0])
      ports[0]?.emit('message', {
        data: { id: broken?.id, type: 'project.rejected', error: 'Not a Next.js app.' }
      })
      const reply = { data: { id: slow?.id, type: 'project.opened', root: '/tmp/slow-next' } }
      ports[0]?.emit('message', reply)
      ports[0]?.emit('message', reply)
      await vi.advanceTimersByTimeAsync(0)
      expect(lateRoots).toEqual([null, '/tmp/slow-next'])

      const lost = openLate('/tmp/lost')
      await vi.advanceTimersByTimeAsync(35000)
      await lost
      children[0]?.emit('exit', 1)
      await Promise.resolve()
      expect(lateRoots).toEqual([null, '/tmp/slow-next', null])
      expect(openRequests(ports[1]).map((request) => request.path)).toEqual(['/tmp/slow-next'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the remembered root when a rejected reopen leaves the project open', async () => {
    const children: FakeChild[] = []
    const ports: FakePort[] = []
    const runtime = createHostRuntime({
      fork: () => {
        const child = new FakeChild()
        children.push(child)
        return child
      },
      createChannel: () => {
        const port2 = new FakePort()
        ports.push(port2)
        return {
          port1: new FakePort() as never,
          port2: port2 as never
        }
      }
    })

    runtime.start()
    const first = runtime.openProject('/tmp/mini-next')
    const opened = ports[0]?.sent[0] as { request: { id: string } }
    ports[0]?.emit('message', {
      data: { id: opened.request.id, type: 'project.opened', root: '/tmp/mini-next' }
    })
    await expect(first).resolves.toEqual({ ok: true, root: '/tmp/mini-next' })

    const reopen = runtime.openProject('/tmp/mini-next')
    const reopenRequest = ports[0]?.sent[1] as { request: { id: string } }
    ports[0]?.emit('message', {
      data: {
        id: reopenRequest.request.id,
        type: 'project.rejected',
        error: 'The project watch did not start in time.'
      }
    })
    await vi.waitFor(() => {
      expect(ports[0]?.sent.some((message) => {
        const envelope = message as { request?: { type?: string } }
        return envelope.request?.type === 'project.get'
      })).toBe(true)
    })
    const lookup = ports[0]?.sent.find((message) => {
      const envelope = message as { request?: { type?: string } }
      return envelope.request?.type === 'project.get'
    }) as { request: { id: string } }
    ports[0]?.emit('message', {
      data: { id: lookup.request.id, type: 'project.state', root: '/tmp/mini-next' }
    })
    await expect(reopen).resolves.toEqual({
      ok: false,
      error: 'The project watch did not start in time.'
    })

    children[0]?.emit('exit', 1)
    await vi.waitFor(() => {
      expect(ports[1]?.sent.some((message) => {
        const envelope = message as { request?: { type?: string; path?: string } }
        return envelope.request?.type === 'project.open' && envelope.request.path === '/tmp/mini-next'
      })).toBe(true)
    })
  })

  it('forwards valid briefs.updated events and drops others', () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    const onBriefs = vi.fn()
    runtime.onBriefsUpdated(onBriefs)
    runtime.start()

    const snapshot = {
      root: '/tmp/app',
      hostId: 'host-a',
      settled: true,
      briefs: {
        'file:a.ts': { status: 'current', line: 'Greets' },
        'file:b.ts': { status: 'stale', line: 'Old' }
      },
      marks: ['file:b.ts'],
      revision: 1,
      notices: []
    }
    const withBrief = (brief: unknown): unknown => ({ ...snapshot, marks: [], briefs: { 'file:a.ts': brief } })
    const rejected = [
      { ...snapshot, marks: ['file:a.ts'] },
      { ...snapshot, marks: ['file:gone.ts'] },
      { ...snapshot, marks: undefined },
      { ...snapshot, revision: 0.5 },
      withBrief({ status: 'odd', line: null }),
      withBrief({ status: 'current', line: 'x'.repeat(61) }),
      withBrief({ status: 'current', line: 'Two\nlines' }),
      withBrief({ status: 'current', line: null }),
      withBrief({ status: 'missing', line: 'Greets' }),
      { ...snapshot, briefs: [] },
      null
    ]
    for (const payload of [snapshot, ...rejected]) {
      port2.emit('message', {
        data: { type: HOST_MESSAGE.event, event: { type: 'briefs.updated', payload } }
      })
    }
    expect(onBriefs).toHaveBeenCalledTimes(1)
    expect(onBriefs).toHaveBeenCalledWith(snapshot)
  })

  it('checks the briefs that answer a request too', async () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    runtime.start()
    const ask = (line: string): Promise<unknown> => {
      const answer = runtime.getBriefs()
      const { request } = port2.sent.at(-1) as { request: { id: string } }
      const snapshot = {
        root: '/tmp/app',
        hostId: 'host-a',
        settled: true,
        briefs: { 'file:a.ts': { status: 'current', line } },
        marks: [],
        revision: 1,
        notices: []
      }
      port2.emit('message', { data: { id: request.id, type: 'briefs.state', snapshot } })
      return answer
    }
    await expect(ask('x'.repeat(60))).resolves.toMatchObject({ root: '/tmp/app' })
    await expect(ask('x'.repeat(61))).resolves.toBeNull()
  })

  it('forwards heartbeat and project.changed events', () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({
        port1: new FakePort() as never,
        port2: port2 as never
      })
    })
    const onHeartbeat = vi.fn()
    const onChanged = vi.fn()
    runtime.onHeartbeat(onHeartbeat)
    runtime.onProjectChanged(onChanged)
    runtime.start()

    port2.emit('message', {
      data: {
        type: HOST_MESSAGE.event,
        event: { type: 'heartbeat', payload: { at: 9, count: 1 } }
      }
    })
    port2.emit('message', {
      data: {
        type: HOST_MESSAGE.event,
        event: { type: 'project.changed', payload: { root: '/tmp/app', paths: ['page.tsx'] } }
      }
    })

    expect(onHeartbeat).toHaveBeenCalledWith({ at: 9, count: 1 })
    expect(onChanged).toHaveBeenCalledWith({ root: '/tmp/app', paths: ['page.tsx'] })
  })

  it('says that a project is being opened before it passes on its map', () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({
        port1: new FakePort() as never,
        port2: port2 as never
      })
    })
    const events: string[] = []
    runtime.onGraphOpening(() => events.push('opening'))
    runtime.onGraphUpdated(({ root }) => events.push(root))
    runtime.start()

    const graph = { nodes: [], edges: [], groups: [] }
    const payload = { root: '/tmp/app', generation: 1, hostId: 'host', graph, unreadable: [] }
    port2.emit('message', { data: { type: HOST_MESSAGE.event, event: { type: 'graph.opening' } } })
    port2.emit('message', { data: { type: HOST_MESSAGE.event, event: { type: 'graph.updated', payload } } })

    expect(events).toEqual(['opening', '/tmp/app'])
  })

  it('round-trips agent-run requests and waits for a delayed list', async () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({
        port1: new FakePort() as never,
        port2: port2 as never
      })
    })
    const updates: unknown[] = []
    runtime.onAgentRunsUpdated((list) => {
      updates.push(list)
    })
    runtime.start()

    const started = runtime.startAgentRun()
    const startRequest = port2.sent[0] as { request: { id: string } }
    port2.emit('message', {
      data: {
        id: startRequest.request.id,
        type: 'agent-run.started',
        run: {
          id: 'run-1',
          projectRoot: '/tmp/mini-next',
          cwd: '/tmp/runs/run-1/workspace',
          isolation: 'copy',
          warning: null,
          status: 'running',
          changed: [],
          changes: [],
          canonicalRoot: '/tmp/mini-next',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false
        }
      }
    })
    await expect(started).resolves.toMatchObject({ ok: true, run: { id: 'run-1' } })

    const listed = runtime.listAgentRuns()
    const listRequest = port2.sent[1] as { request: { id: string; type: string } }
    expect(listRequest.request.type).toBe('agent-run.list')
    await new Promise((resolve) => setTimeout(resolve, 6000))
    port2.emit('message', {
      data: { id: listRequest.request.id, type: 'agent-run.state', runs: [] }
    })
    await expect(listed).resolves.toEqual({ runs: [] })

    port2.emit('message', {
      data: {
        type: HOST_MESSAGE.event,
        event: { type: 'agent-run.updated', payload: { runs: [] } }
      }
    })
    expect(updates).toEqual([{ runs: [] }])
  }, 15000)

  it('maps stop, accept, and discard replies, including a rejection', async () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({
        port1: new FakePort() as never,
        port2: port2 as never
      })
    })
    runtime.start()

    const stopped = runtime.stopAgentRun('run-1')
    const stopRequest = port2.sent[0] as { request: { id: string } }
    port2.emit('message', {
      data: {
        id: stopRequest.request.id,
        type: 'agent-run.updated',
        run: {
          id: 'run-1',
          projectRoot: '/tmp/mini-next',
          cwd: '/tmp/runs/run-1/workspace',
          isolation: 'copy',
          warning: null,
          status: 'review',
          changed: ['app/page.tsx'],
          changes: [{ path: 'app/page.tsx', kind: 'edited' }],
          canonicalRoot: '/tmp/mini-next',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false
        }
      }
    })
    await expect(stopped).resolves.toMatchObject({ ok: true, run: { id: 'run-1', status: 'review' } })

    const accepted = runtime.acceptAgentRun('run-1')
    const acceptRequest = port2.sent[1] as { request: { id: string } }
    port2.emit('message', {
      data: { id: acceptRequest.request.id, type: 'agent-run.accepted', run: null, changed: ['app/page.tsx'] }
    })
    await expect(accepted).resolves.toEqual({ ok: true, run: null })

    const discarded = runtime.discardAgentRun('run-2')
    const discardRequest = port2.sent[2] as { request: { id: string } }
    port2.emit('message', {
      data: { id: discardRequest.request.id, type: 'agent-run.discarded' }
    })
    await expect(discarded).resolves.toEqual({ ok: true, run: null })

    const asked = runtime.discardAgentRun('run-3', true)
    const askRequest = port2.sent[3] as { request: { id: string } }
    expect(askRequest.request).toMatchObject({ type: 'agent-run.discard', runId: 'run-3', copyQuestionShown: true })
    port2.emit('message', {
      data: { id: askRequest.request.id, type: 'agent-run.rejected', error: 'Remove it?', asksAboutCopy: true }
    })
    await expect(asked).resolves.toEqual({ ok: false, error: 'Remove it?', asksAboutCopy: true })

    const warned = runtime.discardAgentRun('run-4', false, 'old')
    const warnRequest = port2.sent[4] as { request: { id: string } }
    expect(warnRequest.request).toMatchObject({ type: 'agent-run.discard', runId: 'run-4', discardToken: 'old' })
    port2.emit('message', {
      data: { id: warnRequest.request.id, type: 'agent-run.rejected', error: 'Not yet.', discardToken: 'new' }
    })
    await expect(warned).resolves.toEqual({ ok: false, error: 'Not yet.', discardToken: 'new' })

    const rejected = runtime.stopAgentRun('missing')
    const rejectRequest = port2.sent[5] as { request: { id: string } }
    port2.emit('message', {
      data: { id: rejectRequest.request.id, type: 'agent-run.rejected', error: 'That agent run is not available.' }
    })
    await expect(rejected).resolves.toEqual({ ok: false, error: 'That agent run is not available.' })
  })

  describe('a request that takes long or loses its host', () => {
    type Sent = { request: { id: string; type: string } }

    function startHost(): { runtime: ReturnType<typeof createHostRuntime>; children: FakeChild[]; ports: FakePort[] } {
      const children: FakeChild[] = []
      const ports: FakePort[] = []
      const runtime = createHostRuntime({
        fork: () => {
          children.push(new FakeChild())
          return children.at(-1)!
        },
        createChannel: () => {
          ports.push(new FakePort())
          return { port1: new FakePort() as never, port2: ports.at(-1) as never }
        }
      })
      runtime.start()
      return { runtime, children, ports }
    }

    function reply(port: FakePort | undefined, body: Record<string, unknown>): void {
      const { request } = port?.sent.at(-1) as Sent
      port?.emit('message', { data: { id: request.id, ...body } })
    }

    it.each(['accept', 'discard'] as const)('waits for an %s for as long as the host works on it', async (action) => {
      vi.useFakeTimers()
      try {
        const { runtime, ports } = startHost()
        const settled = vi.fn()
        const result = (action === 'accept' ? runtime.acceptAgentRun('run-1') : runtime.discardAgentRun('run-1')).finally(settled)
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
        expect(settled).not.toHaveBeenCalled()
        reply(ports[0], action === 'accept' ? { type: 'agent-run.accepted', run: null, changed: [] } : { type: 'agent-run.discarded' })
        await expect(result).resolves.toEqual({ ok: true, run: null })
      } finally {
        vi.useRealTimers()
      }
    })

    it('waits for a confirmed brief for as long as the host works on it', async () => {
      vi.useFakeTimers()
      try {
        const { runtime, ports } = startHost()
        const settled = vi.fn()
        const result = runtime.confirmBrief('/tmp/mini-next', 'cap:pages', 'Every page', 3, 'host').finally(settled)
        expect((ports[0]?.sent.at(-1) as Sent).request).toEqual({
          id: expect.any(String),
          type: 'briefs.confirm',
          root: '/tmp/mini-next',
          node: 'cap:pages',
          line: 'Every page',
          revision: 3,
          hostId: 'host'
        })
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
        expect(settled).not.toHaveBeenCalled()
        reply(ports[0], { type: 'briefs.confirmed', result: { ok: true } })
        await expect(result).resolves.toEqual({ ok: true })
      } finally {
        vi.useRealTimers()
      }
    })

    it.each(['check', 'add', 'remove'] as const)('waits for a skills %s for as long as the host works on it', async (action) => {
      vi.useFakeTimers()
      try {
        const { runtime, ports } = startHost()
        const root = '/tmp/mini-next'
        const folder = '/work/mini-next'
        const changes = [{ path: 'AGENTS.md', action: 'edit' as const, hash: 'a1' }]
        const done = { ok: true, changed: ['AGENTS.md'] }
        const work = [{ root, folder, changes }, { type: 'skills.done', result: done }, done] as const
        const [start, sent, answer, expected] = {
          check: [() => runtime.checkSkills(root), { root }, { type: 'skills.state', state: null }, null] as const,
          add: [() => runtime.addSkills(root, folder, changes), ...work] as const,
          remove: [() => runtime.removeSkills(root, folder, changes), ...work] as const
        }[action]
        const settled = vi.fn()
        const result = Promise.resolve<unknown>(start()).finally(settled)
        expect((ports[0]?.sent.at(-1) as Sent).request).toEqual({ id: expect.any(String), type: `skills.${action}`, ...sent })
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
        expect(settled).not.toHaveBeenCalled()
        reply(ports[0], answer)
        await expect(result).resolves.toEqual(expected)
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([
      ['accept', [], [], { ok: true, run: null }],
      ['accept', [], ['run-2'], { ok: true, run: null }],
      ['accept', [], ['run-1'], { ok: false, error: expect.stringContaining('not known if the accept finished') }],
      ['accept', [], null, { ok: false, error: expect.stringContaining('not known if the accept finished') }],
      [
        'accept',
        [{ id: 'run-1', settled: 'accepted', copyLeft: false, backups: ['a.txt'] }],
        [],
        { ok: true, run: { id: 'run-1' } }
      ],
      [
        'accept',
        [{ id: 'run-1', settled: 'accepted', copyLeft: true, copyKept: true, backups: [] }],
        [],
        { ok: true, run: { id: 'run-1' } }
      ],
      [
        'accept',
        [{ id: 'run-1', settled: 'accepted', copyLeft: true, backups: ['a.txt'] }],
        [],
        { ok: false, error: expect.stringMatching(/^The edits were applied, but the isolated copy .* Choose Dismiss/) }
      ],
      [
        'accept',
        [{ id: 'run-1', settled: 'accepted', copyLeft: true, backups: [] }],
        [],
        { ok: false, error: expect.stringContaining('The edits were applied, but the isolated copy') }
      ],
      ['accept', [{ id: 'run-1', settled: null }], [], { ok: false, error: expect.stringContaining('choose Accept again') }],
      [
        'accept',
        [{ id: 'run-1', settled: null, acceptUnreadable: true }],
        [],
        { ok: false, error: expect.stringMatching(/saved state of the Accept cannot be read(?!.*Accept again)/) }
      ],
      [
        'discard',
        [{ id: 'run-1', settled: null, acceptUnreadable: true }],
        [],
        { ok: false, error: expect.stringContaining('choose Discard again') }
      ],
      // No list came before the exit, so it is not known if an Accept had started.
      ['discard', [], [], { ok: false, error: RUN_NOT_AVAILABLE }],
      [
        'discard',
        [{ id: 'run-1', settled: 'accepted', copyLeft: false, backups: ['a.txt'] }],
        [],
        { ok: false, error: expect.stringMatching(/already applied, so it was not discarded\. Choose Dismiss .* keeps the backups/) }
      ],
      [
        'discard',
        [{ id: 'run-1', settled: 'accepted', copyLeft: true, copyKept: true, backups: ['a.txt'] }],
        [],
        { ok: false, error: expect.stringMatching(/so it was not discarded\. Choose Remove copy .* keeps the backups/) }
      ],
      [
        'discard',
        [{ id: 'run-1', settled: 'accepted', copyLeft: true, backups: [] }],
        [],
        { ok: false, error: expect.stringMatching(/so it was not discarded\. Choose Remove copy (?!.*backups)/) }
      ],
      [
        'discard',
        [{ id: 'run-1', settled: 'accepted', copyLeft: false, refsKept: true, backups: [] }],
        [],
        { ok: false, error: expect.stringMatching(/so it was not discarded\. Choose Dismiss (?!.*backups)/) }
      ],
      ['discard', [], null, { ok: false, error: expect.stringContaining('not known if the discard finished') }],
      [
        'discard',
        [{ id: 'run-1', settled: 'discarded', copyLeft: true, backups: [] }],
        [],
        { ok: false, error: expect.stringContaining('This run was discarded, but the isolated copy') }
      ],
      ['discard', [{ id: 'run-1', settled: null }], [], { ok: false, error: expect.stringContaining('choose Discard again') }]
    ])('asks the restarted host how the %s ended: %j, unreadable: %j', async (action, runs, unreadable, expected) => {
      const { runtime, children, ports } = startHost()
      const result = action === 'accept' ? runtime.acceptAgentRun('run-1') : runtime.discardAgentRun('run-1')
      children[0]?.emit('exit', 1)
      await vi.waitFor(() => expect(ports[1]?.sent).toHaveLength(1))
      expect((ports[1]?.sent[0] as Sent).request.type).toBe('agent-run.list')
      reply(ports[1], { type: 'agent-run.state', runs, unreadable })
      await expect(result).resolves.toMatchObject(expected)
    })

    const listed = {
      id: 'run-1',
      projectRoot: '/tmp/mini-next',
      canonicalRoot: '/tmp/mini-next',
      cwd: '/tmp/runs/run-1/tree',
      isolation: 'copy',
      warning: null,
      status: 'review',
      changed: [],
      changes: [],
      settled: null,
      copyLeft: false,
      backups: [],
      projectMissing: false
    }

    it.each([
      { source: 'event', acceptStarted: false, expected: { ok: true, run: null } },
      { source: 'answer', acceptStarted: false, expected: { ok: true, run: null } },
      { source: 'event', acceptStarted: true, expected: { ok: false, error: RUN_NOT_AVAILABLE } },
      { source: 'answer', acceptStarted: true, expected: { ok: false, error: RUN_NOT_AVAILABLE } }
    ])(
      'answers a discard of a run that is gone from the last list before the exit: $source, Accept started: $acceptStarted',
      async ({ source, acceptStarted, expected }) => {
        const { runtime, children, ports } = startHost()
        const send = (started: boolean): void => {
          ports[0]?.emit('message', {
            data: {
              type: HOST_MESSAGE.event,
              event: { type: 'agent-run.updated', payload: { runs: [{ ...listed, acceptStarted: started }] } }
            }
          })
        }
        // Only the last list counts.
        send(!acceptStarted)
        if (source === 'event') {
          send(acceptStarted)
        } else {
          const list = runtime.listAgentRuns()
          reply(ports[0], { type: 'agent-run.state', runs: [{ ...listed, acceptStarted }], unreadable: [] })
          await list
        }
        const result = runtime.discardAgentRun('run-1')
        children[0]?.emit('exit', 1)
        await vi.waitFor(() => expect(ports[1]?.sent).toHaveLength(1))
        reply(ports[1], { type: 'agent-run.state', runs: [], unreadable: [] })
        await expect(result).resolves.toEqual(expected)
      }
    )

    it.each(['accepted', 'discarded'] as const)(
      'calls the removal of a run done when the last list showed it as %s and it is gone after the exit',
      async (settled) => {
        const { runtime, children, ports } = startHost()
        const list = runtime.listAgentRuns()
        reply(ports[0], {
          type: 'agent-run.state',
          runs: [{ ...listed, settled, copyLeft: true, acceptStarted: true }],
          unreadable: []
        })
        await list
        // Discard, Dismiss and Remove copy all send this request.
        const result = runtime.discardAgentRun('run-1', true)
        children[0]?.emit('exit', 1)
        await vi.waitFor(() => expect(ports[1]?.sent).toHaveLength(1))
        reply(ports[1], { type: 'agent-run.state', runs: [], unreadable: [] })
        await expect(result).resolves.toEqual({ ok: true, run: null })
      }
    )

    it('does not call a run discarded when an Accept of it had no answer before the exit', async () => {
      const { runtime, children, ports } = startHost()
      const list = runtime.listAgentRuns()
      reply(ports[0], { type: 'agent-run.state', runs: [{ ...listed, acceptStarted: false }], unreadable: [] })
      await list
      // A window that reloads during the Accept offers Discard again.
      const accepted = runtime.acceptAgentRun('run-1')
      const discarded = runtime.discardAgentRun('run-1')
      children[0]?.emit('exit', 1)
      await vi.waitFor(() => expect(ports[1]?.sent).toHaveLength(2))
      for (const { request } of ports[1]?.sent as Sent[]) {
        ports[1]?.emit('message', { data: { id: request.id, type: 'agent-run.state', runs: [], unreadable: [] } })
      }
      await expect(accepted).resolves.toEqual({ ok: true, run: null })
      await expect(discarded).resolves.toEqual({ ok: false, error: RUN_NOT_AVAILABLE })
    })

    it('says that an accept can still finish when the host keeps exiting', async () => {
      const { runtime, children, ports } = startHost()
      const result = runtime.acceptAgentRun('run-1')
      children[0]?.emit('exit', 1)
      for (const index of [1, 2, 3]) {
        await vi.waitFor(() => expect(ports[index]?.sent).toHaveLength(1))
        children[index]?.emit('exit', 1)
      }
      await expect(result).resolves.toEqual({
        ok: false,
        error: expect.stringContaining('It continues when the host starts again')
      })
    })
  })
})
