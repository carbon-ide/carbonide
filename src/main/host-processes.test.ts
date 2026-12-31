import { execFileSync, fork, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { build } from 'vite'
import { HOST_TAG, processTree, type ProcessRoot } from '../host/process-tree'
import { CLOSE_LIMIT_MS } from '../host/stop-times'
import { isRunning, writeStubborn } from '../host/stubborn.fixtures'
import { HOST_MESSAGE } from '../shared/ipc'
import { createHostRuntime } from './host'

const root = resolve(__dirname, '../..')
/** Shorter than the limit of a test, so a wait that fails says what it waited for. */
const HOST_LOAD_MS = 15_000

/** Stands in for the parts of Electron's utility process that the host uses. */
const UTILITY_PROCESS = `
  const listeners = []
  process.parentPort = {
    on: (_event, listener) => process.on('message', ({ data, port }) => {
      const hostPort = {
        on: (_message, receive) => listeners.push(receive),
        start: () => {},
        postMessage: (message) => process.send({ port: true, message })
      }
      if (data) listener({ data, ports: port ? [hostPort] : [] })
    }),
    postMessage: (message) => process.send({ message })
  }
  process.on('message', ({ request }) => request && listeners.forEach((receive) => receive({ data: request })))
  // A process of another user, such as one that was started with sudo, takes no signal.
  const kill = process.kill.bind(process)
  let protectedPid = 0
  process.on('message', ({ protect }) => { protectedPid = protect ?? protectedPid })
  process.kill = (pid, signal) => {
    if (pid === protectedPid && signal !== 0) throw new Error('EPERM')
    return kill(pid, signal)
  }`

describe('the agents of a real host process', { timeout: 60_000 }, () => {
  let outDir = ''
  const cleanUp: Array<() => unknown> = []

  beforeAll(async () => {
    // Below node_modules, so that the host finds its packages.
    const cache = join(root, 'node_modules/.cache')
    mkdirSync(cache, { recursive: true })
    outDir = mkdtempSync(join(cache, 'carbonide-host-'))
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      build: {
        ssr: resolve(root, 'src/host/index.ts'),
        outDir,
        minify: false,
        rollupOptions: { output: { format: 'es', entryFileNames: 'host.mjs' } }
      }
    })
    writeFileSync(join(outDir, 'utility-process.cjs'), UTILITY_PROCESS)
  }, 60_000)

  afterAll(() => {
    if (outDir) {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  afterEach(async () => {
    for (const end of cleanUp.splice(0).reverse()) {
      await end()
    }
  })

  /** Starts the main process side with a real host, and an agent in it that ignores the cancel and SIGTERM. */
  async function startAgent(options?: Parameters<typeof writeStubborn>[0]) {
    const stubborn = writeStubborn(options)
    const hosts: ChildProcess[] = []
    const tags: string[] = []
    const ports: Array<EventEmitter & { postMessage: (message: unknown) => void }> = []
    /** What still ran at the moment that each host was started. */
    const runningAtFork: number[][] = []
    let pids: number[] = []
    /** The hosts that have reported their processes, which each does as soon as its program is loaded. */
    const loaded = new Set<ChildProcess>()
    /** The last report of each host. */
    const reports = new Map<ChildProcess, { agents: ProcessRoot[] }>()
    const reported = (host: number): number[] =>
      (hosts[host] ? reports.get(hosts[host])?.agents ?? [] : []).map(({ pid }) => pid)
    /** On a busy computer the last host can take longer to load than a request may take. */
    const hostLoaded = (): Promise<void> =>
      vi.waitFor(
        () => {
          const host = hosts.at(-1)
          if (!host || !loaded.has(host)) {
            throw new Error(`Host ${hosts.length} has not loaded.`)
          }
        },
        { timeout: HOST_LOAD_MS, interval: 20 }
      )
    const runtime = createHostRuntime({
      processTree,
      createChannel: () => {
        const port = Object.assign(new EventEmitter(), {
          start: () => undefined,
          postMessage: (request: unknown) => void hosts.at(-1)?.send({ request })
        })
        ports.push(port)
        return { port1: {} as never, port2: port as never }
      },
      fork: (tag) => {
        tags.push(tag)
        runningAtFork.push(pids.filter(isRunning))
        const host = fork(join(outDir, 'host.mjs'), [], {
          execArgv: ['--require', join(outDir, 'utility-process.cjs')],
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
          env: {
            ...process.env,
            CARBONIDE_AGENT_RUNS_DIR: mkdtempSync(join(tmpdir(), 'carbonide-host-process-runs-')),
            CARBONIDE_HARNESS_CHILD: stubborn.script,
            [HOST_TAG]: tag
          }
        })
        hosts.push(host)
        const child = new EventEmitter()
        host.on('exit', (code) => child.emit('exit', code ?? 1))
        host.on('message', ({ port, message }: { port?: boolean; message: unknown }) => {
          if (port) {
            ports.at(-1)?.emit('message', { data: message })
          } else {
            loaded.add(host)
            reports.set(host, message as { agents: ProcessRoot[] })
            child.emit('message', message)
          }
        })
        return Object.assign(child, {
          kill: () => host.kill(),
          postMessage: (data: unknown, transfer?: unknown[]) => {
            host.send({ data, port: Boolean(transfer?.length) })
          }
        })
      }
    })
    cleanUp.push(stubborn.cleanUp, () => hosts.forEach((host) => host.kill('SIGKILL')))
    runtime.start()
    await hostLoaded()
    await runtime.heartbeat()
    const working = new Promise<{ sessionId: string }>((resolve) => {
      ports[0]?.on('message', ({ data }) => data.id === 'work' && resolve(data))
    })
    ports[0]?.postMessage({
      type: HOST_MESSAGE.request,
      request: {
        id: 'work',
        type: 'adapter.start',
        provider: 'fake',
        cwd: mkdtempSync(join(tmpdir(), 'carbonide-host-process-')),
        prompt: 'Work',
        permissionMode: 'auto'
      }
    })
    pids = await stubborn.started()
    expect(pids.filter(isRunning)).toHaveLength(2)
    /** Asks the agent to stop. The host then remembers what it has started, before it ends the agent. */
    const cancel = async (): Promise<void> => {
      const { sessionId } = await working
      const request = { id: 'cancel', type: 'adapter.cancel', sessionId }
      ports[0]?.postMessage({ type: HOST_MESSAGE.request, request })
    }
    return { runtime, hosts, tags, pids, runningAtFork, hostLoaded, reported, cancel }
  }

  /** Lets neither the host nor this process end what the agent started. `endServer` ends it after all. */
  function protectServer(host: ChildProcess | undefined, pids: number[]): { server: number; endServer: () => void } {
    const parentOf = (pid: number): number =>
      Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }))
    const server = pids.find((pid) => pids.includes(parentOf(pid))) ?? 0
    expect(server).toBeGreaterThan(0)
    const kill = process.kill.bind(process)
    const blocked = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === server && signal !== 0) {
        throw new Error('EPERM')
      }
      return kill(pid, signal)
    })
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    cleanUp.push(() => {
      blocked.mockRestore()
      report.mockRestore()
    })
    host?.send({ protect: server })
    return { server, endServer: () => void kill(server, 'SIGKILL') }
  }

  it('are gone before the host exits when the app closes', async () => {
    const { runtime, hosts, pids } = await startAgent()
    let left: number[] | null = null
    hosts[0]?.once('exit', () => {
      left = pids.filter(isRunning)
    })
    const closing = Date.now()
    await runtime.stop()
    expect(Date.now() - closing).toBeLessThan(CLOSE_LIMIT_MS)
    expect(left).toEqual([])
    // The host itself saw that they are gone, so the main process had nothing to end.
    expect(hosts[0]?.exitCode).toBe(0)
  })

  it('are gone before the next host starts when the host crashes', async () => {
    const { runtime, hosts, runningAtFork, hostLoaded } = await startAgent()
    hosts[0]?.kill('SIGKILL')
    await vi.waitFor(() => expect(hosts).toHaveLength(2), { timeout: 10_000 })
    expect(runningAtFork[1]).toEqual([])
    await hostLoaded()
    await runtime.heartbeat()
    await runtime.stop()
    expect(hosts[1]?.exitCode).toBe(0)
  })

  it('are gone before the next host starts when the user asks for a restart', async () => {
    const { runtime, hosts, tags, runningAtFork, hostLoaded } = await startAgent()
    const notice = vi.fn()
    runtime.onNotice(notice)
    await runtime.restart(tags[0] ?? '')
    expect(hosts).toHaveLength(2)
    expect(runningAtFork[1]).toEqual([])
    await hostLoaded()
    await runtime.heartbeat()
    expect(notice).not.toHaveBeenCalled()
    await runtime.stop()
  })

  // Windows has no tags and no process groups, and Node cannot start there without an environment.
  it.skipIf(process.platform === 'win32')(
    'hold up a restart while one runs that only the old host could connect to them',
    async () => {
      const { runtime, hosts, tags, pids, runningAtFork } = await startAgent({ withoutTags: true })
      const { server, endServer } = protectServer(hosts[0], pids)
      const notices: string[] = []
      runtime.onNotice((text) => notices.push(text))
      const restarting = runtime.restart(tags[0] ?? '')
      await vi.waitFor(() => expect(notices).toEqual([expect.stringContaining('Carbonide keeps trying')]), { timeout: 15_000 })
      expect(hosts[0]?.exitCode).toBe(1)
      expect(pids.filter(isRunning)).toEqual([server])
      expect(hosts).toHaveLength(1)

      endServer()
      await restarting
      expect(hosts).toHaveLength(2)
      expect(runningAtFork[1]).toEqual([])
      await runtime.stop()
    }
  )

  it.skipIf(process.platform === 'win32')(
    'hold up a restart also when the old host hangs before it reports what it could not end',
    async () => {
      const { runtime, hosts, tags, pids, runningAtFork, reported, cancel } = await startAgent({ withoutTags: true })
      const { server, endServer } = protectServer(hosts[0], pids)
      const notices: string[] = []
      runtime.onNotice((text) => notices.push(text))
      // The agent ends before the restart. From then on nothing in the process list connects the other process to it, so
      // only the host knows it.
      await cancel()
      await vi.waitFor(() => expect(pids.filter(isRunning)).toEqual([server]), { timeout: 15_000, interval: 20 })
      await vi.waitFor(() => expect(reported(0)).toContain(server), { timeout: 5000, interval: 20 })
      hosts[0]?.kill('SIGSTOP')
      const restarting = runtime.restart(tags[0] ?? '')
      await vi.waitFor(() => expect(notices).toEqual([expect.stringContaining('Carbonide keeps trying')]), { timeout: 15_000 })
      expect(hosts).toHaveLength(1)

      endServer()
      await restarting
      expect(hosts).toHaveLength(2)
      expect(runningAtFork[1]).toEqual([])
      await runtime.stop()
    }
  )

  // Windows cannot suspend a process with a signal.
  it.skipIf(process.platform === 'win32')('are gone after the app closes when the host hangs', async () => {
    const { runtime, hosts, pids } = await startAgent()
    hosts[0]?.kill('SIGSTOP')
    const closing = Date.now()
    await runtime.stop()
    expect(Date.now() - closing).toBeLessThan(CLOSE_LIMIT_MS + 500)
    expect(pids.filter(isRunning)).toEqual([])
    await vi.waitFor(() => expect(hosts[0]?.signalCode).toBe('SIGKILL'))
  })
})
