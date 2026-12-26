import type { execFile } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { endProcesses, LONGEST_LIST_MS, processTree } from './process-tree'

type Listed = (error: Error | null, stdout: string) => void

/** How long each list takes, in order. The last one counts for all later lists. */
let listTimes: number[] = []
let listed = ''

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  // Stands in for ps, with the timeout of the real execFile.
  execFile: ((_command: string, _args: string[], { timeout }: { timeout: number }, done: Listed) => {
    const time = (listTimes.length > 1 ? listTimes.shift() : listTimes[0]) ?? 0
    setTimeout(
      () =>
        time > timeout
          ? done(Object.assign(new Error('timed out'), { killed: true, code: null, signal: 'SIGKILL' }), '')
          : done(null, listed),
      Math.min(time, timeout)
    )
    return { pid: 999_999 }
  }) as unknown as typeof execFile
}))

const platform = process.platform
const OTHER = '    1     0     1 Ss   Fri Dec 26 10:00:00 2026     /sbin/launchd'
const SERVER = '  501     1   501 S    Fri Dec 26 10:00:01 2026     node server.js'
const TARGET = { roots: [{ pid: 501, startedAt: 0 }], tags: [] }

describe('ending processes where the list is made by a program', () => {
  beforeEach(() => {
    vi.useFakeTimers()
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

  it('gives up on a list that never comes', async () => {
    listTimes = [Infinity]
    await expect(result(endProcesses(TARGET, LONGEST_LIST_MS))).resolves.toBe('unknown')
  })
})
