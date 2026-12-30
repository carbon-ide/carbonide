import type { ChildProcess, execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHostRuntime } from '../main/host'
import { HOST_MESSAGE } from '../shared/ipc'
import { onAgentProcesses, startAgentProcess } from './adapters/agent-process'
import { attachHarnessChild } from './adapters/child'
import {
  LONGEST_LIST_MS,
  processTree,
  startOf,
  type EndResult,
  type ProcessRoot,
  type ProcessTarget
} from './process-tree'

function endProcesses(target: ProcessTarget, timeoutMs: number): Promise<EndResult> {
  return processTree(() => target).end(timeoutMs)
}

type Listed = (error: Error | null, stdout: string) => void
type ListOptions = { timeout: number; env: NodeJS.ProcessEnv }

/** The time zone that each list and each look was made in. */
let listZones: Array<string | undefined> = []

/** How long each list takes, in order. The last one counts for all later lists. */
let listTimes: number[] = []
let listed = ''
/** How long a look at single numbers takes, and what it shows when that is not `listed`. */
let checkTime = 0
let checked: string | null = null
/** The number of the program that makes the list. */
let listerPid = 999_999
/** The arguments of each taskkill. */
let taskkills: string[][] = []
/** How long it takes until taskkill turns out to be blocked, or null when it can run. */
let taskkillFailsAfter: number | null = null

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  // Stands in for ps, with the timeout of the real execFile.
  execFile: ((_command: string, args: string[], { timeout, env }: ListOptions, done: Listed) => {
    listZones.push(env.TZ)
    if (args.includes('-p') || args.some((arg) => arg.includes('-Filter'))) {
      if (checkTime === 0) {
        queueMicrotask(() => done(null, checked ?? listed))
      } else {
        setTimeout(
          () =>
            checkTime > timeout
              ? done(Object.assign(new Error('timed out'), { killed: true }), '')
              : done(null, checked ?? listed),
          Math.min(checkTime, timeout)
        )
      }
      return { pid: listerPid }
    }
    const time = (listTimes.length > 1 ? listTimes.shift() : listTimes[0]) ?? 0
    setTimeout(
      () =>
        time > timeout
          ? done(Object.assign(new Error('timed out'), { killed: true, code: null, signal: 'SIGKILL' }), '')
          : done(null, listed),
      Math.min(time, timeout)
    )
    return { pid: listerPid }
  }) as unknown as typeof execFile,
  // Stands in for taskkill, which ends nothing here.
  spawn: (_command: string, args: string[]) => {
    const child = new EventEmitter()
    taskkills.push(args)
    if (taskkillFailsAfter !== null) {
      setTimeout(() => child.emit('error', new Error('blocked')), taskkillFailsAfter)
    }
    return child
  }
}))

const platform = process.platform
const OTHER = '    1     0     1 Ss   Fri Dec 26 10:00:00 2026     /sbin/launchd'
const SERVER = '  501     1   501 S    Fri Dec 26 10:00:01 2026     node server.js'
/** Below the server, in a process group of its own. */
const WORKER = '  502   501   502 S    Fri Dec 26 10:00:02 2026     node worker.js'
/** In the group of the server, which is gone. */
const LEFTOVER = '  502     1   501 S    Fri Dec 26 10:00:02 2026     node worker.js'
const TARGET ={ roots: [{ pid: 501, startedAt: 0 }], tags: [] }

describe('ending processes where the list is made by a program', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    listerPid = 999_999
    checkTime = 0
    checked = null
    taskkills = []
    taskkillFailsAfter = null
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    // Nothing ends the server, as when it was started with sudo.
    vi.spyOn(process, 'kill').mockReturnValue(true)
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  async function result<T>(work: Promise<T>): Promise<T> {
    await vi.runAllTimersAsync()
    return work
  }

  it('says that a process still runs when the time is over, although the last list had no time left', async () => {
    listed = [OTHER, SERVER].join('\n')
    listTimes = [50]
    await expect(result(endProcesses(TARGET, 5000))).resolves.toBe('running')
    expect(process.kill).toHaveBeenCalledWith(501, 'SIGKILL')
  })

  it('does not take a list that was only too slow for the end, and finds the process with more time', async () => {
    listed = [OTHER, SERVER].join('\n')
    listTimes = [7000]
    const tree = processTree(() => ({ ...TARGET, roots: [{ pid: 501, startedAt: 0, ended: false }] }))
    await expect(result(tree.end(5000))).resolves.toBe('running')
    listed = OTHER
    await expect(result(tree.end(10_000))).resolves.toBe('gone')
  })

  it.each([
    ['another list still fits', 600],
    ['no other list fits', 800]
  ])('kills what ignores SIGTERM within a short time when %s', async (_name, time) => {
    listed = [OTHER, SERVER, WORKER].join('\n')
    listTimes = [time]
    await expect(result(endProcesses(TARGET, 1500))).resolves.toBe('running')
    for (const pid of [501, 502]) {
      const signals = vi.mocked(process.kill).mock.calls.flatMap(([to, name]) => (to === pid ? [name] : []))
      expect(signals[0]).toBe('SIGTERM')
      expect(signals).toContain('SIGKILL')
    }
  })

  it('says that a process still runs after the longest time too, when an earlier list showed it', async () => {
    listed = [OTHER, SERVER].join('\n')
    listTimes = [50]
    await expect(result(endProcesses(TARGET, LONGEST_LIST_MS))).resolves.toBe('running')
  })

  it('gives each round more time, so an agent is known to be gone although every list is slow', async () => {
    listed = OTHER
    listTimes = [7000]
    const child = Object.assign(new EventEmitter(), { pid: 501 })
    const agent = startAgentProcess('agent', [], {}, () => child as unknown as ChildProcess)
    let gone = false
    void agent.gone.then(() => (gone = true))
    child.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(5000)
    expect(gone).toBe(false)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(gone).toBe(true)
  })

  it.each([
    ['the next list is cut off', [4500]],
    ['the next lists are fast', [4500, 50]]
  ])('gives a leftover the full time to clean up at the end of a round when %s', async (_name, times) => {
    listed = [OTHER, LEFTOVER].join('\n')
    listTimes = [...times]
    const child = Object.assign(new EventEmitter(), { pid: 501 })
    startAgentProcess('agent', [], {}, () => child as unknown as ChildProcess)
    child.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(5499)
    expect(vi.mocked(process.kill).mock.calls).toEqual([[502, 'SIGTERM']])
    await vi.advanceTimersByTimeAsync(4501)
    expect(process.kill).toHaveBeenCalledWith(502, 'SIGKILL')
  })

  it.each([
    ['in the same round', [3000, Infinity], 4000],
    ['in the next round', [4500, Infinity], 5500],
    // The second list ends at 4.12 seconds and still shows the process. The third is cut off at 5 seconds.
    ['before the list ends that still shows it', [3000, 1100, Infinity], 4000]
  ])('kills a leftover only once, as soon as the wait is over %s, although a list is slow', async (_name, times, killedAt) => {
    listed = [OTHER, LEFTOVER].join('\n')
    listTimes = [...times]
    const child = Object.assign(new EventEmitter(), { pid: 501 })
    startAgentProcess('agent', [], {}, () => child as unknown as ChildProcess)
    child.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(killedAt - 1)
    expect(vi.mocked(process.kill).mock.calls).toEqual([[502, 'SIGTERM']])
    await vi.advanceTimersByTimeAsync(1)
    const signals = [[502, 'SIGTERM'], [502, 'SIGKILL']]
    expect(vi.mocked(process.kill).mock.calls).toEqual(signals)
    // Another process can have the number by the time the next round ends.
    await vi.advanceTimersByTimeAsync(LONGEST_LIST_MS)
    expect(vi.mocked(process.kill).mock.calls).toEqual(signals)
  })

  it('does not kill a process again that a complete list has killed, when the next lists are late', async () => {
    listed = [OTHER, LEFTOVER].join('\n')
    listTimes = [100, Infinity]
    const tree = processTree(() => ({ roots: [{ pid: 501, startedAt: 0, ended: true }], tags: [] }))
    await expect(result(tree.end(5000, { force: true }))).resolves.toBe('running')
    await expect(result(tree.end(5000))).resolves.toBe('running')
    expect(vi.mocked(process.kill).mock.calls).toEqual([[502, 'SIGKILL']])
  })

  it.each([
    ['a process that got a signal before', true, [3000, Infinity], [[502, 'SIGTERM']]],
    ['an agent that still runs', false, [Infinity], []]
  ])('sends nothing on Windows when the list is late, for %s', async (_name, ended, times, signals) => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listed = ['4 0 1000', '502 501 2000'].join('\n')
    listTimes = [...times]
    const tree = processTree(() => ({ roots: [{ pid: 501, startedAt: 1000, ended }], tags: [] }))
    // No other call follows the second one, which is when the processes of the last list are killed elsewhere.
    for (const callsAgain of [true, false]) {
      await expect(result(tree.end(5000, { callsAgain }))).resolves.toBe('running')
      expect(vi.mocked(process.kill).mock.calls).toEqual(signals)
    }
  })

  it('ends the whole tree on Windows from a list that is on time, although taskkill is blocked', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listed = ['4 0 500', '501 4 1000', '502 501 2000', '503 502 3000'].join('\n')
    listTimes = [1000]
    taskkillFailsAfter = 10
    vi.mocked(process.kill).mockImplementation((pid) => {
      // The process between the agent and the server exits by itself once the agent is gone.
      const gone = pid === 501 ? ['501', '502'] : [String(pid)]
      listed = listed
        .split('\n')
        .filter((line) => !gone.includes(line.split(' ')[0] ?? ''))
        .join('\n')
      return true
    })
    const tree = processTree(() => ({ roots: [{ pid: 501, startedAt: 1000, held: true }], tags: [] }))
    await expect(result(tree.end(5000, { force: true }))).resolves.toBe('gone')
    expect(vi.mocked(process.kill).mock.calls).toContainEqual([503, 'SIGKILL'])
    expect(listed).toBe('4 0 500')
  })

  describe.each([
    ['the list is late', Infinity, 'running'],
    ['there is no list', 50, 'unknown']
  ])('on Windows when taskkill is blocked and %s', (_name, time, answer) => {
    it.each([
      ['kills a live agent that this process holds', true, false, [[501, 'SIGKILL']]],
      ['sends nothing to an agent that this process does not hold', undefined, false, []],
      ['sends nothing to an agent that has ended in the meantime', true, true, []]
    ])('%s', async (_case, held, exits, signals) => {
      Object.defineProperty(process, 'platform', { value: 'win32' })
      listed = ''
      listTimes = [time]
      taskkillFailsAfter = 10
      const root = { pid: 501, startedAt: 1000, ended: false, held }
      const ending = processTree(() => ({ roots: [root], tags: [] })).end(1500)
      await vi.advanceTimersByTimeAsync(20)
      expect(process.kill).not.toHaveBeenCalled()
      root.ended = exits
      await expect(result(ending)).resolves.toBe(answer)
      expect(taskkills).toEqual(held ? [['/pid', '501', '/T', '/F']] : [])
      expect(vi.mocked(process.kill).mock.calls).toEqual(signals)
    })
  })

  it('holds the agents it starts, but does not say so to the main process', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listTimes = [Infinity]
    const reported = vi.fn()
    onAgentProcesses(reported)
    const child = Object.assign(new EventEmitter(), { pid: 501 })
    startAgentProcess('agent', [], {}, () => child as unknown as ChildProcess).end()
    await vi.advanceTimersByTimeAsync(5000)
    expect(vi.mocked(process.kill).mock.calls).toEqual([[501, 'SIGKILL']])
    expect(reported).toHaveBeenCalled()
    expect(JSON.stringify(reported.mock.calls)).not.toContain('held')
  })

  it('uses taskkill at once for a root that this process holds', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listTimes = [Infinity]
    const ending = processTree(() => ({ roots: [{ pid: 501, startedAt: 1000, held: true }], tags: [] })).end(1500)
    expect(taskkills).toEqual([['/pid', '501', '/T', '/F']])
    await result(ending)
  })

  it('leaves a later program alone that has the number of a root that this process does not hold', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listed = ['4 0 500', '501 4 60000', '502 501 61000'].join('\n')
    listTimes = [1000]
    const target = { roots: [{ pid: 501, startedAt: 1000 }], tags: [] }
    await expect(result(endProcesses(target, 5000))).resolves.toBe('gone')
    expect(taskkills).toEqual([])
    expect(process.kill).not.toHaveBeenCalled()
  })

  it('does not say that all are gone while a child of a root runs, whose number a later program has', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listed = ['4 0 500', '501 4 60000', '502 501 2000', '503 501 61000'].join('\n')
    listTimes = [1000]
    const target = { roots: [{ pid: 501, startedAt: 1000 }], tags: [] }
    await expect(result(endProcesses(target, 5000))).resolves.toBe('running')
    expect(taskkills).toEqual([])
    expect(vi.mocked(process.kill).mock.calls).toEqual([[502, 'SIGTERM'], [502, 'SIGKILL']])
  })

  it('still finds the child of a root whose number the list program has, but not the console of that program', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listerPid = 501
    listed = ['4 0 500', '501 4 60000', '502 501 2000', '503 501 60000'].join('\n')
    listTimes = [1000]
    const target = { roots: [{ pid: 501, startedAt: 1000, ended: true }], tags: [] }
    await expect(result(endProcesses(target, 5000))).resolves.toBe('running')
    expect(vi.mocked(process.kill).mock.calls).toEqual([[502, 'SIGTERM'], [502, 'SIGKILL']])
  })

  // Only the list on Windows has start times, so each platform tells in its own way that the root is still in the list.
  it.each([
    ['win32', '1000', ['4 0 500', '501 4 1000', '502 501 2000']],
    ['win32', undefined, ['4 0 500', '501 4 1000', '502 501 2000']],
    ['darwin', 'Fri Dec 26 10:00:01 2026', [OTHER, SERVER, WORKER]],
    ['darwin', undefined, [OTHER, SERVER, WORKER]]
  ])('ends what a root started when it ends during the list, but sends nothing to its number, on %s with start %s', async (name, started, lines) => {
    Object.defineProperty(process, 'platform', { value: name })
    listed = lines.join('\n')
    listTimes = [1000]
    taskkillFailsAfter = 10
    const root = { pid: 501, startedAt: 1000, started, ended: false, held: true }
    const ending = processTree(() => ({ roots: [root], tags: [] })).end(5000)
    await vi.advanceTimersByTimeAsync(500)
    root.ended = true
    await expect(result(ending)).resolves.toBe('running')
    expect(vi.mocked(process.kill).mock.calls).toEqual([[502, 'SIGTERM'], [502, 'SIGKILL']])
  })

  it.each([
    ['long after', '1000', 59_000, ['501 4 59500', '502 501 59600']],
    ['soon after', '1000', 3000, ['501 4 3500', '502 501 3600']],
    ['soon after', undefined, 3000, ['501 4 3500', '502 501 3600']]
  ])('leaves a later program alone that started %s a root (start %s) that ends while the list is made', async (_name, started, now, later) => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.setSystemTime(now)
    listed = ['4 0 500', ...later].join('\n')
    listTimes = [1000]
    const root = { pid: 501, startedAt: 1000, started, ended: false, held: true }
    const ending = processTree(() => ({ roots: [root], tags: [] })).end(5000)
    await vi.advanceTimersByTimeAsync(100)
    root.ended = true
    await expect(result(ending)).resolves.toBe('gone')
    expect(process.kill).not.toHaveBeenCalled()
  })

  it('ends a process of the agent that has the number of a root that ends while the list is made', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.setSystemTime(59_000)
    listed = ['4 0 500', '502 501 2000', '501 502 59500'].join('\n')
    listTimes = [1000]
    // The parent ends at its signal, so no later list connects the other process to the agent.
    vi.mocked(process.kill).mockImplementation((pid) => {
      if (pid === 502) {
        listed = ['4 0 500', '501 502 59500'].join('\n')
      }
      return true
    })
    const root = { pid: 501, startedAt: 1000, started: '1000', ended: false, held: true }
    const ending = processTree(() => ({ roots: [root], tags: [] })).end(5000)
    await vi.advanceTimersByTimeAsync(100)
    root.ended = true
    await expect(result(ending)).resolves.toBe('running')
    expect(vi.mocked(process.kill).mock.calls).toEqual([[502, 'SIGTERM'], [501, 'SIGTERM'], [501, 'SIGKILL']])
  })

  it.each([
    ['ended before the list', true],
    ['ends while the list is made', false]
  ])('ends a running root that has the number of one that %s', async (_name, ended) => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listed = ['4 0 500', '501 4 60000', '502 501 61000'].join('\n')
    listTimes = [1000]
    const first = { pid: 501, startedAt: 1000, ended }
    const second = { pid: 501, startedAt: 60_000 }
    const ending = processTree(() => ({ roots: [first, second], tags: [] })).end(5000)
    await vi.advanceTimersByTimeAsync(500)
    first.ended = true
    await expect(result(ending)).resolves.toBe('running')
    const signals = [[501, 'SIGTERM'], [502, 'SIGTERM'], [501, 'SIGKILL'], [502, 'SIGKILL']]
    expect(vi.mocked(process.kill).mock.calls).toEqual(signals)
  })

  it('ends a root that this process does not hold from the list that shows its start', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listed = ['4 0 500', '501 4 1000', '502 501 2000'].join('\n')
    listTimes = [1000]
    vi.mocked(process.kill).mockImplementation((pid) => {
      listed = listed
        .split('\n')
        .filter((line) => !line.startsWith(`${pid} `))
        .join('\n')
      return true
    })
    const target = { roots: [{ pid: 501, startedAt: 1000 }], tags: [] }
    await expect(result(endProcesses(target, 5000))).resolves.toBe('gone')
    expect(taskkills).toEqual([])
    expect(vi.mocked(process.kill).mock.calls).toEqual([[501, 'SIGTERM'], [502, 'SIGTERM']])
  })

  it('does not use taskkill for an agent that has already ended', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listTimes = [Infinity]
    taskkillFailsAfter = 10
    const tree = processTree(() => ({ roots: [{ pid: 501, startedAt: 1000, ended: true, held: true }], tags: [] }))
    await expect(result(tree.end(1500))).resolves.toBe('running')
    expect(taskkills).toEqual([])
    expect(process.kill).not.toHaveBeenCalled()
  })

  it('kills a process of the agent that has the number of a killed one, and then knows the agent is gone', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.setSystemTime(1000)
    listTimes = [50]
    const child = Object.assign(new EventEmitter(), { pid: 501 })
    const agent = startAgentProcess('agent', [], {}, () => child as unknown as ChildProcess)
    let gone = false
    void agent.gone.then(() => (gone = true))
    listed = ['4 0 500', '501 4 1000', '502 501 2000'].join('\n')
    agent.end()
    // Several lists still show the processes with the old starts.
    await vi.advanceTimersByTimeAsync(1000)
    const first = [[501, 'SIGKILL'], [502, 'SIGKILL']]
    expect(vi.mocked(process.kill).mock.calls).toEqual(first)

    // A shell that the first list missed has started a server, which got the number 502.
    child.emit('exit', 0)
    listed = ['4 0 500', '503 501 2100', '502 503 3000'].join('\n')
    await vi.advanceTimersByTimeAsync(2000)
    const all = [...first, [503, 'SIGKILL'], [502, 'SIGKILL']]
    expect(vi.mocked(process.kill).mock.calls).toEqual(all)
    expect(gone).toBe(false)

    listed = '4 0 500'
    await vi.advanceTimersByTimeAsync(2000)
    expect(gone).toBe(true)
    expect(vi.mocked(process.kill).mock.calls).toEqual(all)
  })

  it('sends nothing to another program that has the number of a killed root, whose end nobody reported', async () => {
    listed = [OTHER, SERVER].join('\n')
    listTimes = [50]
    const tree = processTree(() => TARGET)
    const ending = tree.end(5000, { force: true })
    await vi.advanceTimersByTimeAsync(60)
    listed = [OTHER, SERVER.replace('10:00:01', '10:05:00')].join('\n')
    await expect(result(ending)).resolves.toBe('gone')
    expect(vi.mocked(process.kill).mock.calls).toEqual([[501, 'SIGKILL']])
  })

  it('sends nothing more to a number that was killed while its start was not known', async () => {
    listTimes = [Infinity]
    const tree = processTree(() => ({ roots: [{ pid: 501, startedAt: 0, held: true }], tags: [] }))
    await expect(result(tree.end(1500))).resolves.toBe('running')
    listed = [OTHER, SERVER].join('\n')
    listTimes = [50]
    await expect(result(tree.end(1500, { force: true }))).resolves.toBe('running')
    expect(vi.mocked(process.kill).mock.calls).toEqual([[501, 'SIGKILL']])
  })

  it('waits for the list before it stops a harness, but not long', async () => {
    listed = [OTHER, SERVER].join('\n')
    for (const [time, stoppedAfter] of [[300, 300], [4000, 1000]] as const) {
      listTimes = [time]
      const kill = vi.fn()
      const child = Object.assign(new EventEmitter(), { pid: 501, kill })
      attachHarnessChild(startAgentProcess('agent', [], {}, () => child as unknown as ChildProcess)).kill()
      await vi.advanceTimersByTimeAsync(stoppedAfter - 1)
      expect(kill).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
    }
  })

  it.each([
    ['the number has another start by then', 0, LEFTOVER.replace('10:00:02', '10:05:00')],
    ['the start cannot be checked in time', Infinity, null]
  ])('does not send the SIGKILL that is due during a slow list when %s', async (_name, time, shown) => {
    listed = [OTHER, LEFTOVER].join('\n')
    listTimes = [100, 3000, 100]
    checkTime = time
    checked = shown
    const tree = processTree(() => ({ roots: [{ pid: 501, startedAt: 0, ended: true }], tags: [] }))
    const ending = tree.end(5000)
    await vi.advanceTimersByTimeAsync(3000)
    expect(vi.mocked(process.kill).mock.calls).toEqual([[502, 'SIGTERM']])
    // The next list shows the recorded start, so the process is killed from that list.
    await vi.advanceTimersByTimeAsync(200)
    expect(vi.mocked(process.kill).mock.calls).toEqual([[502, 'SIGTERM'], [502, 'SIGKILL']])
    await result(ending)
  })

  it('sends no SIGKILL after a look at the number when a newer list came first, without the process', async () => {
    listed = [OTHER, LEFTOVER].join('\n')
    listTimes = [100, 1500]
    // The look begins at 1.1 seconds. The second list ends at 1.62 seconds, before the look does.
    checkTime = 1000
    checked = LEFTOVER
    const ending = processTree(() => ({ roots: [{ pid: 501, startedAt: 0, ended: true }], tags: [] })).end(5000)
    await vi.advanceTimersByTimeAsync(1200)
    listed = OTHER
    await expect(result(ending)).resolves.toBe('gone')
    expect(vi.mocked(process.kill).mock.calls).toEqual([[502, 'SIGTERM']])
  })

  it.each([
    ['kills a root of another process whose number still has the reported start', '10:00:01', [[501, 'SIGKILL']]],
    ['sends nothing to the number of such a root when it has another start', '10:05:00', []]
  ])('%s, although there is no list', async (_name, time, signals) => {
    listed = ''
    listTimes = [50]
    checked = SERVER.replace('10:00:01', time)
    const root = { pid: 501, startedAt: 0, started: 'Fri Dec 26 10:00:01 2026' }
    await expect(result(endProcesses({ roots: [root], tags: [] }, 1500))).resolves.toBe('unknown')
    expect(vi.mocked(process.kill).mock.calls).toEqual(signals)
  })

  it.each([
    ['kills a root of another process after a crash', '10:00:01', 4000, [[501, 'SIGKILL']]],
    ['kills a root of another process when the app closes', '10:00:01', 1500, [[501, 'SIGKILL']]],
    ['sends nothing to the number of such a root when it has another start', '10:05:00', 4000, []]
  ])('%s, although the list is cut off, and keeps to the time', async (_name, time, timeoutMs, signals) => {
    listTimes = [Infinity]
    checkTime = 300
    checked = SERVER.replace('10:00:01', time)
    const root = { pid: 501, startedAt: 0, started: 'Fri Dec 26 10:00:01 2026' }
    const done = vi.fn()
    void endProcesses({ roots: [root], tags: [] }, timeoutMs).then(done)
    await vi.advanceTimersByTimeAsync(timeoutMs)
    expect(done).toHaveBeenCalledExactlyOnceWith('running')
    expect(vi.mocked(process.kill).mock.calls).toEqual(signals)
  })

  it('lets a root clean up when the list comes while the root is checked', async () => {
    listed = [OTHER, SERVER].join('\n')
    listTimes = [2100]
    checkTime = 300
    const root = { pid: 501, startedAt: 0, started: 'Fri Dec 26 10:00:01 2026' }
    const ending = endProcesses({ roots: [root], tags: [] }, 4000)
    await vi.advanceTimersByTimeAsync(2500)
    expect(vi.mocked(process.kill).mock.calls).toEqual([[501, 'SIGTERM']])
    await result(ending)
  })

  it('sends nothing more to a root that was killed on its own when a list that was begun before still shows it', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    listed = ['4 0 500', '501 4 1000'].join('\n')
    // The look begins at 2 seconds and ends at 2.3 seconds.
    listTimes = [3000]
    checkTime = 300
    const root = { pid: 501, startedAt: 1000, started: '1000' }
    await result(endProcesses({ roots: [root], tags: [] }, 4000))
    expect(vi.mocked(process.kill).mock.calls).toEqual([[501, 'SIGKILL']])
  })

  it('reports the start of an agent from the list, and its end while something below it still runs', async () => {
    listed = [OTHER, SERVER, WORKER].join('\n')
    listTimes = [50]
    let roots: ProcessRoot[] = []
    onAgentProcesses((reported) => {
      roots = reported
    })
    const child = Object.assign(new EventEmitter(), { pid: 501 })
    startAgentProcess('agent', [], {}, () => child as unknown as ChildProcess)
    await vi.advanceTimersByTimeAsync(0)
    const root = { pid: 501, startedAt: expect.any(Number), started: 'Fri Dec 26 10:00:01 2026' }
    expect(roots.at(-1)).toEqual(root)
    child.emit('exit', 0)
    expect(roots.at(-1)).toEqual({ ...root, ended: true, oursUntil: Date.now() })
  })

  it('reads every start in the same time zone, so it stays the same when the zone of the computer changes', async () => {
    listed = [OTHER, SERVER].join('\n')
    listTimes = [50]
    listZones = []
    await startOf(501)
    await result(endProcesses(TARGET, 1500))
    expect(new Set(listZones)).toEqual(new Set(['UTC']))
  })

  it('tells another tree what is left, which finds it although its parent is gone and it is in a group of its own', async () => {
    listed = [OTHER, SERVER, WORKER].join('\n')
    listTimes = [50]
    const tree = processTree(() => TARGET)
    expect(tree.left()).toEqual([])
    const ending = tree.end(1500)
    await vi.advanceTimersByTimeAsync(60)
    listed = [OTHER, WORKER.replace(' 501 ', '   1 ')].join('\n')
    await expect(result(ending)).resolves.toBe('running')
    const left = tree.left()
    expect(left).toEqual([{ pid: 502, startedAt: 0, started: 'Fri Dec 26 10:00:02 2026' }])

    await expect(result(endProcesses(TARGET, 1500))).resolves.toBe('gone')
    await expect(result(endProcesses({ roots: left, tags: [] }, 1500))).resolves.toBe('running')
  })

  describe('in a later look on Windows', () => {
    const root = { pid: 501, startedAt: 1000, started: '1000' }
    /** The numbers that are in use although the list does not show them. */
    let inUse: number[] = []

    const signals = (): Parameters<typeof process.kill>[] =>
      vi.mocked(process.kill).mock.calls.filter(([, name]) => name !== 0)

    function show(...lines: string[]): void {
      listed = ['4 0 500', ...lines].join('\n')
    }

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' })
      inUse = []
      vi.mocked(process.kill).mockImplementation((pid) => {
        if (!inUse.includes(pid) && !listed.split('\n').some((line) => line.startsWith(`${pid} `))) {
          throw Object.assign(new Error('gone'), { code: 'ESRCH' })
        }
        return true
      })
      listTimes = [50]
    })

    it('ends a process with the reported start and what is below it', async () => {
      show('501 4 1000', '502 501 2000')
      const tree = processTree(() => ({ roots: [root], tags: [] }))
      await expect(result(tree.end(1500, { later: true }))).resolves.toBe('running')
      expect(signals()).toEqual([[501, 'SIGTERM'], [502, 'SIGTERM'], [501, 'SIGKILL'], [502, 'SIGKILL']])
    })

    it.each([
      ['below a number that was once a root', { ...root, oursUntil: 50_000 }, ['502 501 50001']],
      ['with the number of a root whose start was never read', { pid: 501, startedAt: 1000 }, ['501 4 1200']]
    ])('sends nothing to a process %s, but does not say that all are gone', async (_name, agent, lines) => {
      listTimes = [Infinity]
      inUse = [501]
      const tree = processTree(() => ({ roots: [agent], tags: [] }))
      await expect(result(tree.end(1500))).resolves.toBe('running')
      vi.mocked(process.kill).mockClear()
      listTimes = [50]
      show(...lines)
      // The second look only has the start from the first one, which does not make the process one of the target.
      for (let look = 0; look < 2; look += 1) {
        await expect(result(tree.end(1500, { later: true }))).resolves.toBe('running')
      }
      expect(signals()).toEqual([])
      show()
      await expect(result(tree.end(1500, { later: true }))).resolves.toBe('gone')
    })

    it.each([
      ['its parent ended by itself', '4 0 500', []],
      ['the check of the roots ended only its parent', '501 4 1000', [[501, 'SIGKILL']]]
    ])('ends what a root started before the crash, although no list was in time and %s', async (_name, look, first) => {
      listTimes = [Infinity]
      checked = look
      inUse = [501]
      const tree = processTree(() => ({ roots: [{ ...root, oursUntil: 50_000 }], tags: [] }))
      await expect(result(tree.end(4000))).resolves.toBe('running')
      expect(signals()).toEqual(first)
      vi.mocked(process.kill).mockClear()
      inUse = []
      listTimes = [50]
      // The second one started after the crash, when another program could have the number.
      show('502 501 50000', '503 501 50001', '504 502 60000')
      await expect(result(tree.end(4000, { later: true }))).resolves.toBe('running')
      expect(signals()).toEqual([[502, 'SIGTERM'], [504, 'SIGTERM'], [502, 'SIGKILL'], [504, 'SIGKILL']])
    })

    it('goes on until what it can end is gone, and then does not wait for what it cannot end', async () => {
      const other = { pid: 503, startedAt: 3000, started: '3000' }
      const tree = processTree(() => ({ roots: [root, other], tags: [] }))
      show('501 4 1000', '503 4 3000')
      vi.mocked(process.kill).mockImplementation((pid, name) => {
        if (pid === 501) {
          throw Object.assign(new Error('not allowed'), { code: 'EPERM' })
        }
        if (name === 'SIGKILL') {
          show('501 4 1000')
        }
        return true
      })
      for (const [timeoutMs, atMost] of [[20_000, 2000], [20_000, 60]] as const) {
        const done = vi.fn()
        void tree.end(timeoutMs, { later: true }).then(done)
        await vi.advanceTimersByTimeAsync(atMost)
        expect(done).toHaveBeenCalledExactlyOnceWith('running')
      }
      expect(signals().filter(([pid]) => pid === 503)).toEqual([[503, 'SIGTERM'], [503, 'SIGKILL']])
    })

    it('names nothing that just got a signal until a newer list shows it', async () => {
      const tree = processTree(() => ({ roots: [root], tags: [] }))
      show('501 4 1000 node.exe')
      listTimes = [50, Infinity]
      await result(tree.end(1500, { later: true }))
      expect(signals()).not.toEqual([])
      expect(tree.shown()).toEqual([])
      listTimes = [50]
      await result(tree.end(1500, { later: true }))
      expect(tree.shown()).toMatchObject([{ pid: 501, name: 'node.exe' }])
    })

    it('names what is left when an action is refused again, although each list takes longer than the action', async () => {
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const children: EventEmitter[] = []
      const ports: EventEmitter[] = []
      const runtime = createHostRuntime({
        processTree,
        fork: () => {
          const child = Object.assign(new EventEmitter(), { postMessage: () => undefined, kill: () => true })
          children.push(child)
          return child
        },
        createChannel: () => {
          const port = Object.assign(new EventEmitter(), { start: () => undefined, postMessage: () => undefined })
          ports.push(port)
          return { port1: {} as never, port2: port as never }
        }
      })
      show('501 4 1000 sudo.exe')
      listTimes = [5000]
      vi.mocked(process.kill).mockImplementation(() => {
        throw Object.assign(new Error('not allowed'), { code: 'EPERM' })
      })
      runtime.start()
      const processes = { type: HOST_MESSAGE.processes, host: { pid: 500, startedAt: 500, started: '500' }, agents: [root] }
      children[0]?.emit('message', processes)
      const run = {
        id: 'run-1',
        projectRoot: '/tmp/project',
        canonicalRoot: '/tmp/project',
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
      const event = { type: 'agent-run.updated', payload: { runs: [run] } }
      ports[0]?.emit('message', { data: { type: HOST_MESSAGE.event, event } })
      children[0]?.emit('exit', 1)
      await vi.advanceTimersByTimeAsync(4000)
      expect(ports).toHaveLength(2)

      for (const named of ['end the process of that agent yourself', 'end sudo.exe (process 501) yourself']) {
        const accepted = runtime.acceptAgentRun('run-1')
        await vi.advanceTimersByTimeAsync(4000)
        await expect(accepted).resolves.toEqual({ ok: false, error: expect.stringContaining(named) })
        // The look goes on and ends, so the next try starts a new one.
        await vi.advanceTimersByTimeAsync(1500)
      }
      report.mockRestore()
    })

    it('ends what the host started once its exit is seen, also when a look came before that', async () => {
      const host: ProcessRoot = { ...root }
      const tree = processTree(() => ({ roots: [host], tags: [] }))
      show('502 501 2000')
      await expect(result(tree.end(1500, { later: true }))).resolves.toBe('running')
      expect(signals()).toEqual([])
      host.oursUntil = 3000
      await expect(result(tree.end(1500, { later: true }))).resolves.toBe('running')
      expect(signals()).toEqual([[502, 'SIGTERM'], [502, 'SIGKILL']])
    })

    it('forgets a number for good once a list was without it, also while another process still runs', async () => {
      const other = { pid: 503, startedAt: 3000, started: '3000' }
      const tree = processTree(() => ({ roots: [root, other], tags: [] }))
      show('503 4 3000')
      await expect(result(tree.end(1500, { later: true }))).resolves.toBe('running')
      expect(tree.left()).toMatchObject([other])
      show('501 4 90000', '502 501 91000')
      await expect(result(tree.end(1500, { later: true }))).resolves.toBe('gone')
      expect(signals().filter(([pid]) => pid !== 503)).toEqual([])
    })

    it('without a list, forgets a number for good once it was free, and sends nothing to a later program', async () => {
      const tree = processTree(() => ({ roots: [root], tags: [] }))
      listed = ''
      inUse = [501]
      checked = '501 4 90000'
      await expect(result(tree.end(1500, { later: true }))).resolves.toBe('unknown')
      expect(tree.left()).toMatchObject([{ pid: 501 }])
      inUse = []
      await expect(result(tree.end(1500, { later: true }))).resolves.toBe('unknown')
      expect(tree.left()).toEqual([])
      inUse = [501]
      await expect(result(tree.end(1500, { later: true }))).resolves.toBe('unknown')
      expect(tree.left()).toEqual([])
      expect(signals()).toEqual([])
    })
  })

  it('ends a process in a later look by its tag, although no list showed it before and its parent is gone', async () => {
    const tag = 'CARBONIDE_HOST_TAG=one'
    const tree = processTree(() => ({ roots: [{ pid: 501, startedAt: 0, ended: true }], tags: [tag] }))
    listTimes = [Infinity]
    await expect(result(tree.end(4000))).resolves.toBe('running')
    vi.mocked(process.kill).mockClear()
    // In a group of its own, so only the tag connects it.
    listed = [OTHER, `${WORKER.replace(' 501 ', '   1 ')} ${tag}`].join('\n')
    listTimes = [50]
    await expect(result(tree.end(4000, { later: true }))).resolves.toBe('running')
    const signals = vi.mocked(process.kill).mock.calls.filter(([, name]) => name !== 0)
    expect(signals).toEqual([[502, 'SIGTERM'], [502, 'SIGKILL']])
  })

  it('gives up on a list that never comes', async () => {
    listTimes = [Infinity]
    await expect(result(endProcesses(TARGET, LONGEST_LIST_MS))).resolves.toBe('unknown')
  })
})
