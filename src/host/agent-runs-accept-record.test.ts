import { appendFileSync, existsSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readAcceptState, saveAcceptState, type AcceptState } from './accept'
import { newProject, readTree, startRun, stopRun, writeFiles, type Files, type StartedRun } from './accept.fixtures'
import { createAgentRunHost } from './agent-runs'
import { disk } from './disk.fixtures'

vi.mock('node:fs', async (original) => (await import('./disk.fixtures')).watchDisk(await original()))

afterEach(() => {
  disk.before = null
  disk.resolve = null
})

function prepare(start: Files, agent: Files): StartedRun & { project: string } {
  const project = newProject(start)
  const run = startRun(project)
  writeFiles(run.cwd, agent)
  stopRun(run)
  return { ...run, project }
}

describe('the saved record of an accept', () => {
  /** What the run folder takes between one project file and the next. */
  function writesPerFile(count: number): { bytes: number; flushes: number }[] {
    const files = (content: string): Files =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`file-${String(index).padStart(3, '0')}.txt`, content]))
    const run = prepare(files('start\n'), files('agent\n'))
    const steps: { bytes: number; flushes: number }[] = []
    disk.before = (path, operation, args) => {
      const step = steps.at(-1)
      if (operation === 'renameSync' && path.startsWith(run.project)) {
        steps.push({ bytes: 0, flushes: 0 })
      } else if (step && operation === 'writeFileSync' && path.startsWith(run.runsDir)) {
        step.bytes += Buffer.byteLength(args[1] as string)
      } else if (step && operation === 'fsyncSync') {
        step.flushes += 1
      }
    }
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true })
    disk.before = null
    expect(steps).toHaveLength(count)
    // The last step also saves the whole record once.
    return steps.slice(0, -1)
  }

  it('takes the same bytes and flushes for each file with 10 and with 200 files', () => {
    const [few, many] = [writesPerFile(10), writesPerFile(200)]
    expect(few[0]?.bytes).toBeGreaterThan(0)
    expect(new Set([...few, ...many].map((step) => JSON.stringify(step))).size).toBe(1)
  })

  it('is still read when a line of the progress was written only halfway', () => {
    const run = prepare({ 'a.txt': 'a\n', 'b.txt': 'b\n' }, { 'a.txt': 'agent\n', 'b.txt': 'agent\n' })
    let stopped = false
    disk.before = (path, operation) => {
      stopped ||= operation === 'renameSync' && path === join(run.project, 'b.txt')
      if (stopped) {
        throw new Error('The app stopped.')
      }
    }
    run.host.accept(run.id, run.project)
    disk.before = null
    const runDir = join(run.runsDir, run.id)
    const before = readAcceptState(runDir)
    expect(before).toMatchObject({ files: [{ applied: { before: expect.any(String) } }, { writing: { before: expect.any(String) } }] })
    appendFileSync(join(runDir, 'accept-progress.jsonl'), '\n{"progress":"')
    expect(readAcceptState(runDir)).toEqual(before)
    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toEqual([])
    expect(readTree(run.project)).toEqual({ 'package.json': '{}\n', 'a.txt': 'agent\n', 'b.txt': 'agent\n' })
  })

  // Only Linux can say which file or folder a descriptor belongs to.
  it.runIf(process.platform === 'linux')('keeps the progress until the folder of the new record is flushed', () => {
    const run = prepare({ 'a.txt': 'a\n', 'b.txt': 'b\n' }, { 'a.txt': 'agent\n', 'b.txt': 'agent\n' })
    let stopped = false
    disk.before = (path, operation) => {
      stopped ||= operation === 'renameSync' && path === join(run.project, 'b.txt')
      if (stopped) {
        throw new Error('The app stopped.')
      }
    }
    run.host.accept(run.id, run.project)
    disk.before = null
    const runDir = join(run.runsDir, run.id)
    const record = join(runDir, 'accept.json')
    const log = join(runDir, 'accept-progress.jsonl')
    const earlier = readFileSync(record)
    const lines = readFileSync(log, 'utf8')
    const state = readAcceptState(runDir) as AcceptState
    const files = structuredClone(state.files)

    let failures = 0
    disk.before = (path, operation) => {
      // The disk reports the failure only once.
      if (failures === 0 && operation === 'fsyncSync' && readlinkSync(`/proc/self/fd/${path}`) === runDir) {
        failures += 1
        throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
      }
    }
    saveAcceptState(runDir, state)
    disk.before = null
    expect(failures).toBe(1)
    expect(readFileSync(log, 'utf8')).toBe(lines)
    expect(readAcceptState(runDir)).toEqual(state)

    // A power cut can take back the rename. The earlier record still finds its steps then.
    const latest = readFileSync(record)
    writeFileSync(record, earlier)
    expect(readAcceptState(runDir)).toMatchObject({ files })
    writeFileSync(record, latest)

    saveAcceptState(runDir, state)
    expect(existsSync(log)).toBe(false)
  })

  // Only Linux can say which file or folder a descriptor belongs to.
  it.runIf(process.platform === 'linux').each(['in the same app', 'after a restart'])(
    'changes no project file while the flush of the record fails, %s',
    (when) => {
      const run = prepare({ 'a.txt': 'a\n', 'b.txt': 'b\n' }, { 'a.txt': 'agent\n', 'b.txt': 'agent\n' })
      const runDir = join(run.runsDir, run.id)
      const record = join(runDir, 'accept.json')
      const log = join(runDir, 'accept-progress.jsonl')
      const target = join(run.project, 'b.txt')
      // The record that a power cut would leave behind.
      let durable = ''
      let stopped = false
      let failFlushes = true
      const changes: boolean[] = []
      disk.before = (path, operation) => {
        if (operation === 'fsyncSync' && readlinkSync(`/proc/self/fd/${path}`) === runDir) {
          if (stopped && failFlushes) {
            throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
          }
          durable = existsSync(record) ? readFileSync(record, 'utf8') : ''
        } else if (operation === 'renameSync' && path === target) {
          if (!stopped) {
            stopped = true
            throw new Error('EPERM: operation not permitted, rename')
          }
          const line = readFileSync(log, 'utf8').split('\n').filter(Boolean).at(-1) ?? ''
          changes.push((JSON.parse(line) as AcceptState).progress === (JSON.parse(durable) as AcceptState).progress)
        }
      }
      // The record that names the problem cannot be flushed, so the progress file stays.
      expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: false })
      expect(existsSync(log)).toBe(true)

      let host = run.host
      if (when === 'after a restart') {
        // The first list tries to finish the Accept.
        host = createAgentRunHost({ runsDir: run.runsDir })
        expect(host.list()).toMatchObject([{ settled: null }])
      } else {
        const failed = host.accept(run.id, run.project)
        expect(failed.ok ? '' : failed.error).toContain('EIO')
      }
      expect(changes).toEqual([])
      expect(readFileSync(target, 'utf8')).toBe('b\n')

      failFlushes = false
      expect(host.accept(run.id, run.project)).toMatchObject({ ok: true })
      disk.before = null
      expect(changes).toEqual([true])
      expect(readTree(run.project)).toEqual({ 'package.json': '{}\n', 'a.txt': 'agent\n', 'b.txt': 'agent\n' })
    }
  )

  // Only Linux can say which file or folder a descriptor belongs to.
  it.runIf(process.platform === 'linux').each(['in the same app', 'after a restart'])(
    'is saved again before the next project file changes when its flush fails only once, %s',
    (when) => {
      const run = prepare({ 'a.txt': 'a\n', 'b.txt': 'b\n' }, { 'a.txt': 'agent\n', 'b.txt': 'agent\n' })
      const runDir = join(run.runsDir, run.id)
      const record = join(runDir, 'accept.json')
      const log = join(runDir, 'accept-progress.jsonl')
      const target = join(run.project, 'b.txt')
      let stopped = false
      // The record that a power cut would leave behind, and the one whose flush failed. That one never reaches the disk.
      let durable = ''
      let lost: string | null = null
      const changes: boolean[] = []
      disk.before = (path, operation) => {
        if (operation === 'fsyncSync' && readlinkSync(`/proc/self/fd/${path}`) === runDir) {
          const saved = existsSync(record) ? readFileSync(record, 'utf8') : ''
          if (stopped && lost === null) {
            lost = saved
            throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
          }
          durable = saved === lost ? durable : saved
        } else if (operation === 'renameSync' && path === target) {
          if (!stopped) {
            stopped = true
            throw new Error('EPERM: operation not permitted, rename')
          }
          const line = readFileSync(log, 'utf8').split('\n').filter(Boolean).at(-1) ?? ''
          changes.push((JSON.parse(line) as AcceptState).progress === (JSON.parse(durable) as AcceptState).progress)
        }
      }
      expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: false })
      expect(lost).not.toBeNull()

      if (when === 'after a restart') {
        // The new host finishes the Accept.
        createAgentRunHost({ runsDir: run.runsDir })
      } else {
        expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true })
      }
      disk.before = null
      expect(changes).toEqual([true])
      expect(readTree(run.project)).toEqual({ 'package.json': '{}\n', 'a.txt': 'agent\n', 'b.txt': 'agent\n' })
    }
  )

  // Only Linux can say which file or folder a descriptor belongs to.
  it.runIf(process.platform === 'linux')('has its progress file on the disk when a file that needs no write comes first', () => {
    const run = prepare({ 'a.txt': 'a\n', 'b.txt': 'b\n' }, { 'a.txt': 'agent\n', 'b.txt': 'agent\n' })
    writeFiles(run.project, { 'a.txt': 'agent\n' })
    const runDir = join(run.runsDir, run.id)
    const log = join(runDir, 'accept-progress.jsonl')
    let named = false
    const changes: { named: boolean; lines: number }[] = []
    disk.before = (path, operation) => {
      if (operation === 'fsyncSync' && readlinkSync(`/proc/self/fd/${path}`) === runDir) {
        named = existsSync(log)
      } else if (operation === 'renameSync' && path.startsWith(run.project)) {
        changes.push({ named, lines: readFileSync(log, 'utf8').split('\n').filter(Boolean).length })
      }
    }
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true })
    disk.before = null
    // The first line is the one of a.txt, which was not written.
    expect(changes).toEqual([{ named: true, lines: 2 }])
  })

  // Only Linux can say which file or folder a descriptor belongs to.
  it.runIf(process.platform === 'linux')('is on the disk after the files it depends on', () => {
    const run = prepare({ 'lib/old/gone.txt': 'start\n' }, { 'lib/a.txt': 'agent\n', 'new/deep/b.txt': 'agent\n' })
    const copies = join(run.runsDir, run.id, 'accept-agent')
    const record = join(run.runsDir, run.id, 'accept.json')
    const flushed = new Set<string>()
    const checked: boolean[] = []
    disk.before = (path, operation) => {
      if (operation === 'fsyncSync') {
        flushed.add(readlinkSync(`/proc/self/fd/${path}`))
      } else if (operation === 'renameSync' && path === record) {
        // The first save is the plan. The last one says that every project file is finished.
        const finished = checked.length > 0
        const names = ['', 'lib', 'new', 'new/deep', ...(finished ? [] : ['lib/a.txt', 'new/deep/b.txt'])]
        const missing = names.map((name) => join(finished ? run.project : copies, name)).filter((name) => !flushed.has(name))
        expect(missing).toEqual([])
        checked.push(finished)
        flushed.clear()
      }
    }
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true })
    expect(checked).toEqual([false, true])
  })

  it.runIf(process.platform === 'linux')('keeps the run when a project folder cannot be flushed', () => {
    const run = prepare({ 'lib/a.txt': 'start\n' }, { 'lib/a.txt': 'agent\n' })
    disk.before = (path, operation) => {
      if (operation === 'fsyncSync' && readlinkSync(`/proc/self/fd/${path}`) === join(run.project, 'lib')) {
        throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
      }
    }
    const failed = run.host.accept(run.id, run.project)
    disk.before = null
    expect(failed.ok ? '' : failed.error).toContain('EIO')
    expect(existsSync(run.cwd)).toBe(true)
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(run.project, 'lib/a.txt'), 'utf8')).toBe('agent\n')
  })
})
