import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isRunning, startStubborn } from './stubborn.fixtures'
import {
  AGENT_TAG,
  parsePs,
  parseWindowsList,
  processTree,
  selectProcesses,
  type EndResult,
  type ProcessEntry,
  type ProcessRoot,
  type ProcessTarget
} from './process-tree'

const SELF = 1000

function endProcesses(target: ProcessTarget, timeoutMs: number): Promise<EndResult> {
  return processTree(() => target).end(timeoutMs)
}

function entry(pid: number, parent: number, fields: Partial<ProcessEntry> = {}): ProcessEntry {
  return { pid, name: 'node', parent, group: 1, started: `start-${pid}`, startedAt: null, tagged: false, ...fields }
}

function select(entries: ProcessEntry[], roots: ProcessRoot[], known?: Map<number, string>): number[] {
  return selectProcesses(entries, roots, known, SELF).map(({ pid }) => pid)
}

describe('selectProcesses', () => {
  const root: ProcessRoot = { pid: 10, startedAt: 5000 }

  it('takes a root with everything below it, in any order, and nothing else', () => {
    expect(select([entry(12, 11), entry(11, 10), entry(10, SELF), entry(20, SELF), entry(SELF, 1)], [root])).toEqual([
      12, 11, 10
    ])
  })

  it('takes a process that lost its parent by its tag, its group, or an earlier list', () => {
    const entries = [
      entry(11, 1, { tagged: true }),
      entry(12, 1, { group: 10 }),
      entry(13, 1),
      entry(14, 1, { group: 13 }),
      entry(15, 1)
    ]
    expect(select(entries, [{ ...root, ended: true }], new Map([[13, 'start-13']]))).toEqual([11, 12, 13, 14])
  })

  it('never takes the group that Carbonide itself is in, or Carbonide', () => {
    const entries = [entry(10, SELF, { group: 900 }), entry(900, 1, { group: 900 }), entry(SELF, 900, { group: 900 })]
    expect(select(entries, [root])).toEqual([10])
    expect(select([entry(SELF, 1, { tagged: true })], [{ pid: SELF, startedAt: 0 }])).toEqual([])
  })

  it('leaves a later process alone that got the number of one that ended', () => {
    const reused = [entry(10, 1, { group: 10, started: 'later' }), entry(11, 10, { group: 10 })]
    expect(select(reused, [{ ...root, ended: true }], new Map([[10, 'start-10']]))).toEqual([])
  })

  it('compares the start on Windows, where a process keeps the number of a parent that is gone', () => {
    const windows = (pid: number, parent: number, startedAt: number): ProcessEntry =>
      entry(pid, parent, { group: null, startedAt })
    const entries = [windows(11, 10, 6000), windows(12, 10, 1000), windows(13, 11, 7000), windows(14, 11, 2000)]
    expect(select(entries, [{ ...root, ended: true }])).toEqual([11, 13])
  })

  it.each([
    ['leaves a much later process with the number of a root alone, and what it started', 15_001, undefined, []],
    ['takes a root whose start differs only a little from the reported one', 15_000, undefined, [10, 11]],
    ['takes a root that this process holds, whatever its start is', 15_001, true, [10, 11]]
  ])('%s, in the first list of Windows', (_name, startedAt, held, selected) => {
    const entries = [
      entry(10, 1, { group: null, startedAt }),
      entry(11, 10, { group: null, startedAt: startedAt + 1000 })
    ]
    expect(select(entries, [{ ...root, held }])).toEqual(selected)
  })

  it.each([{}, { ended: true }])('never takes a process with another start than the reported one: %o', (fields) => {
    const reported = { ...root, started: 'start-10', ...fields }
    expect(select([entry(10, 1, { started: 'later' }), entry(11, 10)], [reported])).toEqual([])
    // The root itself. Once it has ended, only what it started is left to signal.
    expect(select([entry(10, 1), entry(11, 10)], [reported])).toEqual('ended' in fields ? [11] : [10, 11])
  })

  it.each([
    ['still runs', false, [10, 11]],
    ['is gone', true, [11]]
  ])('compares starts of the Windows list without slack when the parent %s', (_name, ended, selected) => {
    const windows = (pid: number, startedAt: number): ProcessEntry =>
      entry(pid, pid === 10 ? 1 : 10, { group: null, started: String(startedAt), startedAt })
    const children = [windows(11, 5000), windows(12, 4999)]
    const listed = ended ? children : [windows(10, 5000), ...children]
    // The clock of Node differs a little from the one of the list.
    const reported = { pid: 10, startedAt: 5400, ended }
    expect(select(listed, [{ ...reported, started: '5000' }])).toEqual(selected)
    expect(select(children, [reported])).toEqual([11, 12])
  })

  it.each([
    ['whose end nobody reported', {}, undefined],
    ['that has ended', { ended: true, held: true }, undefined],
    ['whose start an earlier list showed', {}, new Map([[10, 'start-of-root']])]
  ])('still takes what a root started before a later program got its number, for a root %s', (_name, fields, known) => {
    const windows = (pid: number, parent: number, startedAt: number): ProcessEntry =>
      entry(pid, parent, { group: null, startedAt })
    const entries = [
      windows(10, 1, 15_001),
      windows(11, 10, 6000),
      windows(12, 11, 20_000),
      // Older than the root.
      windows(13, 10, 3999),
      windows(14, 10, 14_000),
      // Just before the later program.
      windows(15, 10, 15_000),
      windows(16, 10, 15_001),
      windows(17, 16, 17_000)
    ]
    expect(select(entries, [{ ...root, ...fields }], known)).toEqual([11, 12, 14, 15])
  })
})

describe('reading the process list', () => {
  it('reads ps, with the environment after the command, and skips zombies', () => {
    const output = [
      '    1     0     1 Ss   Fri Dec 26 10:00:00 2026     /sbin/launchd',
      '  501     1   500 S+   Sat Dec  6 09:01:02 2026     node agent.js PATH=/bin CARBONIDE_AGENT_TAG=one LANG=C',
      '  502   501   500 Z    Fri Dec 26 10:00:02 2026     (node)',
      '  503     1   503 S    Fri Dec 26 10:00:03 2026     node CARBONIDE_AGENT_TAG=one-more'
    ].join('\n')
    expect(parsePs(output, [`${AGENT_TAG}=one`])).toEqual([
      {
        pid: 1,
        name: 'launchd',
        parent: 0,
        group: 1,
        started: 'Fri Dec 26 10:00:00 2026',
        startedAt: null,
        tagged: false
      },
      {
        pid: 501,
        name: 'node',
        parent: 1,
        group: 500,
        started: 'Sat Dec  6 09:01:02 2026',
        startedAt: null,
        tagged: true
      },
      {
        pid: 503,
        name: 'node',
        parent: 1,
        group: 503,
        started: 'Fri Dec 26 10:00:03 2026',
        startedAt: null,
        tagged: false
      }
    ])
  })

  it('reads the list of Windows', () => {
    const list = '4 0 1766743200000 \r\n812 4 1766743201500 My Agent.exe\r\nGet-CimInstance : failed\r\n'
    const fields = { group: null, tagged: false }
    expect(parseWindowsList(list)).toEqual([
      { ...fields, pid: 4, name: '', parent: 0, started: '1766743200000', startedAt: 1766743200000 },
      { ...fields, pid: 812, name: 'My Agent.exe', parent: 4, started: '1766743201500', startedAt: 1766743201500 }
    ])
  })
})

describe('ending processes', () => {
  const cleanUp: Array<() => void> = []

  afterEach(() => {
    cleanUp.splice(0).forEach((end) => end())
  })

  it('ends a process and what it started, although both ignore SIGTERM, and leaves others alone', async () => {
    const tree = await startStubborn()
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
    cleanUp.push(tree.cleanUp, () => other.kill('SIGKILL'))
    expect(tree.pids).toHaveLength(2)
    const [pid = 0] = tree.pids
    await expect(endProcesses({ roots: [{ pid, startedAt: Date.now() }], tags: [] }, 10_000)).resolves.toBe('gone')
    expect(tree.pids.filter(isRunning)).toEqual([])
    expect(isRunning(other.pid ?? 0)).toBe(true)
  })

  // Windows has no SIGTERM. Node ends the process at once there.
  it.skipIf(process.platform === 'win32')('lets a process clean up before it is killed', async () => {
    const program = `
      // A second SIGTERM would end it before the cleanup is done.
      process.once('SIGTERM', () => setTimeout(() => { console.log('cleaned'); process.exit() }, 200))
      setTimeout(() => process.exit(), 30000)
      console.log('ready')`
    const child = spawn(process.execPath, ['-e', program], { stdio: ['ignore', 'pipe', 'ignore'] })
    cleanUp.push(() => child.kill('SIGKILL'))
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    const closed = new Promise((resolve) => child.once('close', resolve))
    await vi.waitFor(() => expect(output).toBe('ready\n'), { timeout: 10_000 })
    const roots = [{ pid: child.pid ?? 0, startedAt: Date.now() }]
    await expect(endProcesses({ roots, tags: [] }, 10_000)).resolves.toBe('gone')
    await closed
    expect(output).toBe('ready\ncleaned\n')
  })

  it.runIf(process.platform === 'linux')('counts a killed process that nobody has reaped yet as gone', async () => {
    // The shell becomes a sleep, which never reads the exit code of what the shell started.
    const parent = spawn('/bin/sh', ['-c', 'sleep 30 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] })
    cleanUp.push(() => parent.kill('SIGKILL'))
    let output = ''
    parent.stdout.on('data', (chunk) => (output += chunk))
    await vi.waitFor(() => expect(output).toMatch(/^\d+\n$/), { timeout: 10_000 })
    const comm = `/proc/${parent.pid}/comm`
    await vi.waitFor(() => expect(readFileSync(comm, 'utf8')).toBe('sleep\n'), { timeout: 10_000 })
    const pid = Number(output)
    expect(isRunning(pid)).toBe(true)
    await expect(endProcesses({ roots: [{ pid, startedAt: Date.now() }], tags: [] }, 10_000)).resolves.toBe('gone')
    // It still has its number.
    expect(() => process.kill(pid, 0)).not.toThrow()
    expect(isRunning(pid)).toBe(false)
  })

  it.runIf(process.platform === 'linux')('takes a zombie as gone, although signals still reach it', async () => {
    // sleep takes the place of the shell and never reads the exit code of the process that the shell started.
    const parent = spawn('/bin/sh', ['-c', 'sleep 30 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] })
    cleanUp.push(() => parent.kill('SIGKILL'))
    let output = ''
    parent.stdout.on('data', (chunk) => (output += chunk))
    await vi.waitFor(() => expect(output).toMatch(/^\d+\n$/), { timeout: 10_000 })
    // The shell itself would read the exit code, so the process may only end once sleep has taken its place.
    const comm = `/proc/${parent.pid}/comm`
    await vi.waitFor(() => expect(readFileSync(comm, 'utf8')).toBe('sleep\n'), { timeout: 10_000 })
    const pid = Number(output)
    process.kill(pid, 'SIGKILL')
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 10_000 })
    expect(process.kill(pid, 0)).toBe(true)
    expect(isRunning(parent.pid ?? 0)).toBe(true)
    await expect(endProcesses({ roots: [{ pid, startedAt: Date.now() }], tags: [] }, 10_000)).resolves.toBe('gone')
  })

  it('gives up early on a process that refuses SIGKILL, but only once the others are gone', async () => {
    const { pids, cleanUp: endBoth } = await startStubborn()
    const [pid = 0, server = 0] = pids
    const kill = process.kill.bind(process)
    const blocked = vi.spyOn(process, 'kill').mockImplementation((target, name) => {
      if (target === server && name !== 0) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      return kill(target, name)
    })
    cleanUp.push(() => {
      blocked.mockRestore()
      endBoth()
    })
    const tree = processTree(() => ({ roots: [{ pid, startedAt: Date.now() }], tags: [] }))
    const begun = Date.now()
    await expect(tree.end(15_000, { giveUp: true })).resolves.toBe('running')
    expect(Date.now() - begun).toBeLessThan(10_000)
    expect(pids.filter(isRunning)).toEqual([server])
    expect(tree.left().map((left) => left.pid)).toEqual([server])
  })

  it('answers at once when nothing is left', async () => {
    await expect(endProcesses({ roots: [], tags: [`${AGENT_TAG}=nobody`] }, 10_000)).resolves.toBe('gone')
  })
})
