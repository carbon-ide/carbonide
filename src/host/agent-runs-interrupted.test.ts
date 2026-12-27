import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RUN_NOT_AVAILABLE } from '../shared/agent-runs'
import { readAcceptState } from './accept'
import { backupsOf, newProject, readTree, startRun, stopRun, writeFiles, type StartedRun } from './accept.fixtures'
import { createAgentRunHost, type AgentRunAcceptResult, type AgentRunHost } from './agent-runs'
import { canCreateSymlink, git } from './agent-runs.fixtures'
import { disk, unreadablePath } from './disk.fixtures'

vi.mock('node:fs', async (original) => (await import('./disk.fixtures')).watchDisk(await original()))

const LINES = ['one', 'two', 'three', 'four', 'five', 'six']
const text = (changes: Record<number, string> = {}): string =>
  LINES.map((line, index) => `${changes[index + 1] ?? line}\n`).join('')

const FINISHED = {
  'package.json': '{}\n',
  'app/parts.txt': text({ 1: 'agent', 4: 'other' }),
  'app/same.txt': text({ 2: 'agent' }),
  'new/deep/file.txt': 'added\n',
  'swap/inside.txt': 'folder\n',
  'logo.png': 'agent\0',
  'untouched.txt': 'other\n'
}
const REPLACED = [text({ 2: 'other' }), 'gone, other\n', 'other\0'].sort()

/** A run with every kind of change, in a project that someone else changed too. */
function prepare(): StartedRun & { project: string } {
  const project = newProject({
    'app/parts.txt': text(),
    'app/same.txt': text(),
    'gone.txt': 'gone\n',
    'old/only.txt': 'old\n',
    swap: 'file\n',
    'logo.png': 'start\0',
    'untouched.txt': 'start\n'
  })
  const run = startRun(project)
  for (const path of ['gone.txt', 'old', 'swap']) {
    rmSync(join(run.cwd, path), { recursive: true })
  }
  writeFiles(run.cwd, {
    'app/parts.txt': text({ 1: 'agent' }),
    'app/same.txt': text({ 2: 'agent' }),
    'new/deep/file.txt': 'added\n',
    'swap/inside.txt': 'folder\n',
    'logo.png': 'agent\0'
  })
  writeFiles(project, {
    'app/parts.txt': text({ 4: 'other' }),
    'app/same.txt': text({ 2: 'other' }),
    'gone.txt': 'gone, other\n',
    'logo.png': 'other\0',
    'untouched.txt': 'other\n'
  })
  stopRun(run)
  return { ...run, project }
}

/** Stops the app at one disk change. Nothing after it reaches the disk, not even cleanup. */
function crashAt(change: number, work: () => unknown): boolean {
  let count = 0
  let crashed = false
  disk.before = () => {
    crashed ||= count === change
    count += 1
    if (crashed) {
      throw new Error('The app stopped.')
    }
  }
  try {
    work()
  } catch {
    // The app is gone at this point, so nothing can handle the error.
  } finally {
    disk.before = null
  }
  return crashed
}

/** What the window sends with Discard while it shows this answer. */
function shownBy(answer: { ok: boolean; discardToken?: string }): string | undefined {
  expect(answer).toMatchObject({ ok: false, discardToken: expect.any(String) })
  return answer.discardToken
}

/** Clicks Discard twice, so that the second click answers the warning of the first. */
function discardTwice(host: AgentRunHost, runId: string): ReturnType<AgentRunHost['discard']> {
  return host.discard(runId, false, shownBy(host.discard(runId)))
}

/** The next launch finishes a recorded Accept. One without a record never changed the project, so Accept is clicked again. */
function finish(run: StartedRun & { project: string }, unchanged: Record<string, string>): AgentRunHost {
  const host = createAgentRunHost({ runsDir: run.runsDir })
  if (host.list().some((entry) => !entry.settled)) {
    expect(readTree(run.project)).toEqual(unchanged)
    expect(host.accept(run.id, run.project)).toMatchObject({ ok: true })
  }
  return host
}

describe('an interrupted accept', () => {
  afterEach(() => {
    disk.before = null
    disk.resolve = null
  })

  it('ends with the same files and backups when it stops before, during or after any write', () => {
    let change = 0
    for (; change < 1000; change += 1) {
      const run = prepare()
      const before = readTree(run.project)
      if (!crashAt(change, () => run.host.accept(run.id, run.project))) {
        break
      }
      const host = finish(run, before)
      expect(readTree(run.project), `stopped at change ${change}`).toEqual(FINISHED)
      expect(existsSync(join(run.project, 'old'))).toBe(false)
      expect(backupsOf(run).sort(), `stopped at change ${change}`).toEqual(REPLACED)
      expect(host.list()[0]?.warning).toContain('app/same.txt, gone.txt, logo.png')
      expect(existsSync(run.cwd)).toBe(false)
    }
    // Fewer stops would mean that the writes are no longer covered.
    expect(change).toBeGreaterThan(60)
  }, 60_000)

  it('ends with the same files when finishing is interrupted as well', () => {
    let stoppedTwice = 0
    for (let first = 20; first < 200; first += 13) {
      for (let second = 0; second < 100; second += 9) {
        const run = prepare()
        const before = readTree(run.project)
        if (!crashAt(first, () => run.host.accept(run.id, run.project))) {
          break
        }
        stoppedTwice += crashAt(second, () => createAgentRunHost({ runsDir: run.runsDir })) ? 1 : 0
        finish(run, before)
        expect(readTree(run.project), `stopped at ${first}, then at ${second}`).toEqual(FINISHED)
        expect(backupsOf(run).sort(), `stopped at ${first}, then at ${second}`).toEqual(REPLACED)
      }
    }
    expect(stoppedTwice).toBeGreaterThan(20)
  }, 60_000)

  it('combines what someone else saves before it is finished', () => {
    let edited = 0
    let keptLater = 0
    let writtenOnly = 0
    let finished = 0
    for (let change = 0; change < 1000; change += 3) {
      const run = prepare()
      if (!crashAt(change, () => run.host.accept(run.id, run.project))) {
        break
      }
      const recordPath = join(run.runsDir, run.id, 'run.json')
      if (!existsSync(recordPath) || JSON.parse(readFileSync(recordPath, 'utf8')).settled) {
        // This Accept was already complete, so a later edit has nothing to do with it.
        continue
      }
      edited += 1
      const saved = readAcceptState(join(run.runsDir, run.id)) ?? { finished: false, files: [] }
      if (typeof saved === 'string') {
        throw new Error(`The saved Accept is ${saved} at change ${change}.`)
      }
      finished += saved.finished ? 1 : 0
      const planned = saved.files
      // Without its temporary file, a file that was about to be written can be finished, so it is not replaced again.
      const kept = planned.filter(
        (file) => file.applied || (file.writing && !existsSync(join(run.project, dirname(file.path), file.temp)))
      )
      writtenOnly += kept.filter((file) => !file.applied).length
      const applied = (path: string): boolean => kept.some((file) => file.path === path)
      const parts = join(run.project, 'app/parts.txt')
      writeFileSync(parts, readFileSync(parts, 'utf8').replace('six', 'later'))
      writeFileSync(join(run.project, 'app/same.txt'), text({ 2: 'later' }))
      writeFiles(run.project, { 'gone.txt': 'created again\n' })
      rmSync(join(run.project, 'new'), { recursive: true, force: true })
      const host = createAgentRunHost({ runsDir: run.runsDir })
      if (host.list().some((entry) => !entry.settled)) {
        expect(host.accept(run.id, run.project)).toMatchObject({ ok: true })
      }
      const { 'new/deep/file.txt': added, ...others } = FINISHED
      expect(readTree(run.project), `stopped at change ${change}`).toEqual({
        ...others,
        // A deleted file comes back, unless it is recorded that every file was applied.
        ...(saved.finished ? {} : { 'new/deep/file.txt': added }),
        'app/parts.txt': text({ 1: 'agent', 4: 'other', 6: 'later' }),
        // An edit made after the agent's version was written stays. An earlier one is replaced, with a backup.
        ...(applied('app/same.txt') ? { 'app/same.txt': text({ 2: 'later' }) } : {}),
        ...(applied('gone.txt') ? { 'gone.txt': 'created again\n' } : {})
      })
      for (const [path, content] of [['app/same.txt', text({ 2: 'later' })], ['gone.txt', 'created again\n']] as const) {
        keptLater += applied(path) ? 1 : 0
        expect(backupsOf(run, path).includes(content), `${path} at change ${change}`).toBe(!applied(path))
      }
    }
    expect(edited).toBeGreaterThan(15)
    expect(keptLater).toBeGreaterThan(10)
    expect(writtenOnly).toBeGreaterThan(0)
    expect(finished).toBeGreaterThan(0)
  }, 60_000)

  /** Stops the app right before or right after `path` in the project is replaced, before that is recorded. */
  function stopAround(run: StartedRun, target: string, when: 'before' | 'after'): void {
    let reached = false
    let stopped = false
    disk.before = (path, operation) => {
      stopped ||= reached
      reached ||= operation === 'renameSync' && path === target
      stopped ||= reached && when === 'before'
      if (stopped) {
        throw new Error('The app stopped.')
      }
    }
    run.host.accept(run.id, dirname(target))
    disk.before = null
    expect(stopped).toBe(true)
  }

  it.each([
    { label: 'an edit next to the agent line', later: 'a\nuser\nagent\nb\n', result: 'a\nuser\nagent\nb\n', asks: false },
    { label: 'a rewritten agent line', later: 'a\nrewritten\nb\n', result: 'a\nrewritten\nb\n', asks: true },
    { label: 'a file that was put back', later: 'a\nb\n', result: 'a\nagent\nb\n', asks: false }
  ])('does not replace $label when it stopped before the write was recorded', ({ later, result, asks }) => {
    const project = newProject({ 'a.txt': 'a\nb\n' })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'a\nagent\nb\n')
    stopRun(run)
    stopAround(run, join(project, 'a.txt'), 'after')
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('a\nagent\nb\n')
    writeFileSync(join(project, 'a.txt'), later)

    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(readTree(project)).toEqual({ 'package.json': '{}\n', 'a.txt': result })
    expect(host.list()).toHaveLength(asks ? 1 : 0)
    if (asks) {
      expect(host.list()[0]?.warning).toContain('still in a.txt')
      expect(host.accept(run.id, project)).toMatchObject({ ok: true, run: null })
      expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe(result)
    }
    expect(backupsOf(run)).toEqual([])
  })

  it('combines a later edit without a question when it stopped right before the write', () => {
    const project = newProject({ 'a.txt': 'a\nb\n' })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'a\nagent\nb\n')
    stopRun(run)
    stopAround(run, join(project, 'a.txt'), 'before')
    writeFileSync(join(project, 'a.txt'), 'a\nuser\nb\n')
    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toMatchObject([{ settled: 'accepted' }])
    expect(readTree(project)).toEqual({ 'package.json': '{}\n', 'a.txt': 'a\nagent\nb\n' })
    expect(backupsOf(run)).toEqual(['a\nuser\nb\n'])
  })

  const FUNCTION = (name: string): string => `function ${name}() {\n  return 1\n}\n`
  const CODE = `import x\n\n${FUNCTION('a')}\n${FUNCTION('b')}`
  const WITH_ADDED = `import x\n\n${FUNCTION('a')}\n${FUNCTION('added')}\n${FUNCTION('b')}`

  /** An Accept that wrote code.ts and then failed at last.txt. */
  function prepareHalfApplied(git = false): StartedRun & { project: string } {
    const project = newProject({ 'code.ts': CODE, 'last.txt': 'start\n' }, { git })
    const run = { ...startRun(project), project }
    writeFiles(run.cwd, { 'code.ts': WITH_ADDED, 'last.txt': 'agent\n' })
    stopRun(run)
    failAt(run, 'last.txt')
    expect(readFileSync(join(project, 'code.ts'), 'utf8')).toBe(WITH_ADDED)
    return run
  }

  it.each([
    ['at the top of the file, on the next Accept', 'import x', 'import y', false],
    ['at the top of the file, on the next launch', 'import x', 'import y', true],
    ['right after the inserted code', 'function b', 'function renamed', false]
  ])('does not insert code twice after an edit %s', (_label, from, to, restart) => {
    const run = prepareHalfApplied()
    const edited = WITH_ADDED.replace(from, to)
    writeFileSync(join(run.project, 'code.ts'), edited)
    if (restart) {
      createAgentRunHost({ runsDir: run.runsDir })
    } else {
      expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: null })
    }
    expect(readTree(run.project)).toEqual({ 'package.json': '{}\n', 'code.ts': edited, 'last.txt': 'agent\n' })
    expect(backupsOf(run)).toEqual([])
  })

  it('asks after an edit inside the inserted code, and does not insert it twice', () => {
    const run = prepareHalfApplied()
    const edited = WITH_ADDED.replace('function added', 'function renamed')
    writeFileSync(join(run.project, 'code.ts'), edited)
    const asked = run.host.accept(run.id, run.project)
    expect(asked.ok ? '' : asked.error).toContain('still in code.ts')
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: null })
    expect(readTree(run.project)).toEqual({ 'package.json': '{}\n', 'code.ts': edited, 'last.txt': 'agent\n' })
    expect(backupsOf(run)).toEqual([])
  })

  it('applies a file again that was put back before the next Accept', () => {
    const run = prepareHalfApplied()
    writeFileSync(join(run.project, 'code.ts'), CODE)
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(run.project, 'code.ts'), 'utf8')).toBe(WITH_ADDED)
  })

  it('combines a file again that was put back and then edited', () => {
    const run = prepareHalfApplied()
    writeFileSync(join(run.project, 'code.ts'), CODE.replace('import x', 'import y'))
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(run.project, 'code.ts'), 'utf8')).toBe(WITH_ADDED.replace('import x', 'import y'))
  })

  it('combines a file again that git put back to a version from before the uncommitted changes', () => {
    const project = newProject({ 'code.ts': CODE, 'last.txt': 'start\n' }, { git: true })
    writeFileSync(join(project, 'code.ts'), CODE.replace('import x', 'import uncommitted'))
    const run = { ...startRun(project), project }
    writeFiles(run.cwd, { 'code.ts': WITH_ADDED.replace('import x', 'import uncommitted'), 'last.txt': 'agent\n' })
    stopRun(run)
    failAt(run, 'last.txt')
    git(project, ['checkout', '.'])
    expect(readFileSync(join(project, 'code.ts'), 'utf8')).toBe(CODE)
    expect(run.host.accept(run.id, project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(project, 'code.ts'), 'utf8')).toBe(WITH_ADDED)
  })

  it.each([
    { label: 'replaced the uncommitted lines', committed: [], started: ['1', '2', '3', '4', '5'], agent: ['x', 'y'] },
    { label: 'removed a line with an uncommitted change', committed: ['old'], started: ['new'], agent: [] }
  ])('asks when the agent $label and git put back the version from before them', ({ committed, started, agent }) => {
    const code = (middle: string[]): string => ['first', ...middle, 'last', ''].join('\n')
    const project = newProject({ 'a.txt': code(committed), 'z-last.txt': 'start\n' }, { git: true })
    writeFileSync(join(project, 'a.txt'), code(started))
    const run = { ...startRun(project), project }
    writeFiles(run.cwd, { 'a.txt': code(agent), 'z-last.txt': 'agent\n' })
    stopRun(run)
    failAt(run, 'z-last.txt')
    git(project, ['checkout', '.'])
    const asked = run.host.accept(run.id, project)
    expect(asked.ok ? '' : asked.error).toContain('still in a.txt')
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe(code(committed))
    expect(readFileSync(join(run.cwd, 'a.txt'), 'utf8')).toBe(code(agent))
  })

  it('combines a file again that was put back with other line endings', () => {
    const project = newProject({ 'a.txt': text(), 'z-last.txt': 'start\n' })
    const run = { ...startRun(project), project }
    const shorter = text().replace('two\n', '')
    writeFiles(run.cwd, { 'a.txt': shorter, 'z-last.txt': 'agent\n' })
    stopRun(run)
    failAt(run, 'z-last.txt')
    writeFileSync(join(project, 'a.txt'), text().replaceAll('\n', '\r\n'))
    expect(run.host.accept(run.id, project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe(shorter.replaceAll('\n', '\r\n'))
  })

  function change(root: string, files: Record<string, string | null>): void {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) {
        rmSync(join(root, path))
      } else {
        writeFiles(root, { [path]: content })
      }
    }
  }

  it.each<{ label: string; path: string; agent: string | null; later: string | null }>([
    { label: 'the agent line was changed again', path: 'a.txt', agent: text({ 2: 'agent' }), later: text({ 2: 'later' }) },
    {
      label: 'half of the edit was put back',
      path: 'a.txt',
      agent: text({ 2: 'agent', 5: 'agent' }),
      later: text({ 2: 'agent' })
    },
    {
      label: 'the added lines were moved',
      path: 'a.txt',
      agent: text({ 1: 'one\nadded 1\nadded 2' }),
      later: text({ 6: 'six\nadded 1\nadded 2' })
    },
    {
      label: 'the added lines were moved and indented',
      path: 'a.txt',
      agent: text({ 1: 'one\nadded 1\nadded 2' }),
      later: text({ 6: 'six\n  added 1\n  added 2' })
    },
    {
      label: 'the added line was rewritten',
      path: 'a.txt',
      agent: text({ 1: 'one\nadded' }),
      later: text({ 1: 'one\nrewritten' })
    },
    {
      label: 'the added line was rewritten together with the lines around it',
      path: 'a.txt',
      agent: text({ 2: 'two\nadded' }),
      later: text({ 2: 'rewritten', 3: 'changed' })
    },
    {
      label: 'lines around the ones the agent moved were moved too',
      path: 'a.txt',
      agent: 'one\nfour\ntwo\nthree\nfive\nsix\n',
      later: 'two\nthree\none\nfour\nfive\nsix\n'
    },
    { label: 'an image was replaced', path: 'a.txt', agent: 'agent\0', later: 'later\0' },
    { label: 'a new file was written again', path: 'new.txt', agent: 'agent\n', later: 'later\n' },
    { label: 'the file was deleted', path: 'a.txt', agent: text({ 2: 'agent' }), later: null },
    { label: 'a deleted file is there again', path: 'a.txt', agent: null, later: text({ 2: 'later' }) }
  ])('keeps the run and asks when $label', ({ path, agent, later }) => {
    const project = newProject({ 'a.txt': text(), 'z-last.txt': 'start\n' })
    const run = { ...startRun(project), project }
    change(run.cwd, { [path]: agent, 'z-last.txt': 'agent\n' })
    stopRun(run)
    failAt(run, 'z-last.txt')
    change(project, { [path]: later })
    const expected = { ...readTree(project), 'z-last.txt': 'agent\n' }

    // A launch finishes the other files. It is not an answer, however often it happens.
    createAgentRunHost({ runsDir: run.runsDir })
    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(readTree(project)).toEqual(expected)
    expect(host.list()[0]).toMatchObject({ settled: null })
    expect(host.list()[0]?.warning).toContain(`still in ${path}`)
    expect(existsSync(run.cwd)).toBe(true)

    // Content that the user was not asked about needs another question.
    change(project, { [path]: 'later still\0' })
    const asked = host.accept(run.id, project)
    expect(asked.ok ? '' : asked.error).toContain(`still in ${path}`)
    expect(asked.ok ? '' : asked.error).not.toContain('Still to apply')
    expect(host.accept(run.id, project)).toMatchObject({ ok: true, run: null })
    expect(readTree(project)).toEqual({ ...expected, [path]: 'later still\0' })
    expect(backupsOf(run)).toEqual([])
  })

  it('finishes without the isolated copy, because the plan has its own copies', () => {
    const run = prepareHalfApplied()
    rmSync(run.cwd, { recursive: true })
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: null })
    expect(readTree(run.project)).toEqual({ 'package.json': '{}\n', 'code.ts': WITH_ADDED, 'last.txt': 'agent\n' })
  })

  it('lets no agent work in the run until its Accept is finished or it is discarded', () => {
    const run = prepareHalfApplied()
    const other = startRun(run.project, run.runsDir, run.host)
    for (const host of [run.host, createHostThatFailsAt(run, 'last.txt', 'renameSync')]) {
      expect(host.blocksAgents(run.cwd)).toContain('Finish the Accept or discard the run first')
      expect(host.blocksAgents(other.cwd)).toBeNull()
      expect(host.blocksAgents(run.project)).toBeNull()
    }
    writeFileSync(join(run.runsDir, run.id, 'accept.json'), 'damaged')
    expect(createAgentRunHost({ runsDir: run.runsDir }).blocksAgents(run.cwd)).toContain('then discard the run')
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true })
    expect(run.host.blocksAgents(run.cwd)).toBeNull()
  })

  describe('when the isolated copy was edited after a failed Accept', () => {
    const APPLIED = { 'package.json': '{}\n', 'code.ts': WITH_ADDED, 'last.txt': 'agent\n' }

    /** Finishes the Accept, and checks that only the reviewed edits were applied and that the copy stays. */
    function finishAndKeep(run: StartedRun & { project: string }, next: string): AgentRunHost {
      const copy = readTree(run.cwd)
      const host = next === 'launch' ? createAgentRunHost({ runsDir: run.runsDir }) : run.host
      if (next === 'Accept') {
        expect(host.accept(run.id, run.project)).toMatchObject({ ok: true, run: { settled: 'accepted', copyKept: true } })
      }
      expect(readTree(run.project)).toEqual(APPLIED)
      // A later launch keeps the copy too.
      for (const lists of [host, createAgentRunHost({ runsDir: run.runsDir })]) {
        expect(lists.list()).toMatchObject([{ settled: 'accepted', copyLeft: true, copyKept: true }])
        expect(lists.list()[0]?.warning).toContain('holds newer edits that were not accepted. It is in ')
        expect(lists.list()[0]?.warning).toContain(run.id)
        // Edits in a finished run could never be accepted.
        expect(lists.blocksAgents(run.cwd)).toContain('already accepted, so no agent can work in it')
      }
      expect(readTree(run.cwd)).toEqual(copy)
      return host
    }

    it.each([
      ['Accept', false],
      ['Accept', true],
      ['launch', false],
      ['launch', true]
    ])('applies only the reviewed edits and keeps the copy, on the next %s (git: %s)', (next, useGit) => {
      const run = prepareHalfApplied(useGit)
      change(run.cwd, { 'code.ts': CODE, 'last.txt': 'later\n', 'more.txt': 'more\n' })
      const host = finishAndKeep(run, next)

      const asked = host.discard(run.id)
      expect(asked.ok ? '' : asked.error).toContain('holds newer edits that were not accepted')
      expect(asked.ok ? '' : asked.error).toContain('Choose Remove copy again')
      expect(asked).toMatchObject({ asksAboutCopy: true })
      // The host asks again for as long as the window does not say that it shows the question.
      expect(host.discard(run.id)).toEqual(asked)
      expect(existsSync(run.cwd)).toBe(true)
      expect(host.discard(run.id, true)).toEqual({ ok: true, run: null })
      expect(existsSync(join(run.runsDir, run.id))).toBe(false)
      expect(readTree(run.project)).toEqual(APPLIED)
    })

    it.each<{ label: string; edit: (cwd: string) => void }>([
      { label: 'a deleted file', edit: (cwd) => rmSync(join(cwd, 'last.txt')) },
      { label: 'an edit that was put back', edit: (cwd) => writeFiles(cwd, { 'code.ts': CODE }) }
    ])('keeps the copy for $label', ({ edit }) => {
      const run = prepareHalfApplied()
      edit(run.cwd)
      finishAndKeep(run, 'Accept')
    })

    it.runIf(canCreateSymlink())('keeps the copy for a new link', () => {
      const run = prepareHalfApplied()
      symlinkSync('last.txt', join(run.cwd, 'link.txt'))
      expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: { copyKept: true } })
      expect(existsSync(join(run.cwd, 'link.txt'))).toBe(true)
    })

    it('keeps the copy for a new file outside the opened folder', () => {
      const root = newProject({ 'web/a.txt': 'start\n', 'web/z-last.txt': 'start\n' }, { git: true })
      const project = join(root, 'web')
      const run = { ...startRun(project), project }
      writeFiles(run.cwd, { 'a.txt': 'agent\n', 'z-last.txt': 'agent\n' })
      stopRun(run)
      failAt(run, 'z-last.txt')
      writeFiles(dirname(run.cwd), { 'outside.txt': 'later\n' })
      expect(run.host.accept(run.id, project)).toMatchObject({ ok: true, run: { copyKept: true } })
      expect(existsSync(join(dirname(run.cwd), 'outside.txt'))).toBe(true)
    })

    /** A failed Accept of a run with a new folder that holds only an ignored file. By default its name is ignored. */
    function prepareIgnoredFolder(ignored = 'logs/build.log'): StartedRun & { project: string } {
      const rules = '*.log\ncoverage/\n'
      const project = newProject({ 'a.txt': 'start\n', 'z-last.txt': 'start\n', '.gitignore': rules }, { git: true })
      const run = { ...startRun(project), project }
      writeFiles(run.cwd, { 'a.txt': 'agent\n', 'z-last.txt': 'agent\n', [ignored]: 'ignored\n' })
      stopRun(run)
      failAt(run, 'z-last.txt')
      return run
    }

    function cloneAgain({ host, id, project }: StartedRun & { project: string }): void {
      renameSync(project, `${project}-old`)
      git(`${project}-old`, ['clone', '--no-hardlinks', `${project}-old`, project])
      // The first Accept into a new folder only asks.
      expect(host.accept(id, project).ok).toBe(false)
    }

    it.each([
      { next: 'Accept', cloned: false },
      { next: 'launch', cloned: false },
      { next: 'Accept', cloned: true }
    ])('keeps the copy for a new file in a folder of ignored files, on the next $next (new clone: $cloned)', ({ next, cloned }) => {
      const run = prepareIgnoredFolder()
      const { project } = run
      writeFiles(run.cwd, { 'logs/notes.md': 'later\n' })
      if (cloned) {
        cloneAgain(run)
      }
      const host = next === 'launch' ? createAgentRunHost({ runsDir: run.runsDir }) : run.host
      if (next === 'Accept') {
        expect(host.accept(run.id, project)).toMatchObject({ ok: true, run: { copyKept: true } })
      }
      expect(host.list()).toMatchObject([{ settled: 'accepted', copyKept: true }])
      expect(host.list()[0]?.warning).toContain(`It is in ${run.cwd}.`)
      expect(readFileSync(join(project, 'z-last.txt'), 'utf8')).toBe('agent\n')
      expect(existsSync(join(project, 'logs'))).toBe(false)
      expect(readFileSync(join(run.cwd, 'logs/notes.md'), 'utf8')).toBe('later\n')
    })

    it.each([
      { cloned: false, reason: 'holds newer edits that were not accepted' },
      { cloned: true, reason: 'could not be compared with the review' }
    ])('keeps the copy when a file replaced an ignored folder (new clone: $cloned)', ({ cloned, reason }) => {
      const run = prepareIgnoredFolder('coverage/index.html')
      rmSync(join(run.cwd, 'coverage'), { recursive: true })
      writeFiles(run.cwd, { coverage: 'later\n' })
      if (cloned) {
        cloneAgain(run)
      }
      expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: { copyKept: true } })
      expect(run.host.list()[0]?.warning).toContain(reason)
      expect(run.host.list()[0]?.warning).toContain(`It is in ${run.cwd}.`)
      expect(readFileSync(join(run.cwd, 'coverage'), 'utf8')).toBe('later\n')
    })

    it('says that the copy could not be compared after a new clone, when it has an ignored folder', () => {
      // Git names only the folder here, so the review does not know the files in it.
      const run = prepareIgnoredFolder('coverage/index.html')
      cloneAgain(run)
      expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: { copyKept: true } })
      expect(run.host.list()[0]?.warning).toContain('could not be compared with the review')
      expect(existsSync(join(run.cwd, 'coverage/index.html'))).toBe(true)
    })

    it('removes the copy when a folder still holds only ignored files', () => {
      const run = prepareIgnoredFolder()
      expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: null })
      expect(existsSync(run.cwd)).toBe(false)
    })

    it('keeps the copy when it cannot be compared with the review', () => {
      const run = prepareHalfApplied(true)
      const link = readFileSync(join(run.cwd, '.git'), 'utf8')
      // Git answers with an error then, which says nothing about the files.
      writeFileSync(join(link.replace('gitdir: ', '').trim(), 'index'), 'broken')
      expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: { copyKept: true } })
      expect(run.host.list()[0]?.warning).toContain('could not be compared with the review')
      expect(existsSync(run.cwd)).toBe(true)
    })

    it('names the backups too, and keeps them when the copy is removed', () => {
      const run = prepare()
      failAt(run, 'swap/inside.txt')
      writeFiles(run.cwd, { 'more.txt': 'more\n' })
      expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: { copyKept: true } })
      expect(readTree(run.project)).toEqual(FINISHED)
      expect(run.host.list()[0]?.warning).toContain('app/same.txt, gone.txt, logo.png')
      expect(run.host.discard(run.id).ok).toBe(false)
      expect(run.host.discard(run.id, true)).toEqual({ ok: true, run: null })
      expect(backupsOf(run).sort()).toEqual(REPLACED)
    })

    it('finishes removing the copy at the next launch once the user confirmed it', () => {
      const run = prepareHalfApplied()
      writeFiles(run.cwd, { 'last.txt': 'later\n' })
      finishAndKeep(run, 'Accept')
      expect(run.host.discard(run.id).ok).toBe(false)
      disk.before = (path, operation) => {
        if (operation === 'rmSync' && path.startsWith(join(run.runsDir, run.id))) {
          throw new Error('EBUSY: resource busy or locked')
        }
      }
      expect(run.host.discard(run.id, true).ok).toBe(false)
      disk.before = null
      expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toEqual([])
      expect(existsSync(join(run.runsDir, run.id))).toBe(false)
    })

    it('keeps the copy at the next launch when looking it up fails with another error than a missing folder', () => {
      const run = prepareHalfApplied()
      writeFiles(run.cwd, { 'last.txt': 'later\n' })
      const copy = readTree(run.cwd)
      finishAndKeep(run, 'Accept')
      failRead(run.cwd)
      const host = createAgentRunHost({ runsDir: run.runsDir })
      expect(host.list()).toMatchObject([{ settled: 'accepted', copyKept: true }])
      expect(host.discard(run.id)).toMatchObject({ ok: false, asksAboutCopy: true })
      disk.resolve = null
      expect(readTree(run.cwd)).toEqual(copy)
    })

    it('keeps the copy when only the first lookup after the edits were applied fails', () => {
      const run = prepareHalfApplied()
      let applied = false
      disk.before = (path, operation) => {
        applied ||= operation === 'renameSync' && path === join(run.project, 'last.txt')
      }
      let failed = false
      disk.resolve = (path) => {
        if (applied && !failed && path === run.cwd) {
          failed = true
          throw Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' })
        }
        return path
      }
      const accepted = run.host.accept(run.id, run.project)
      disk.before = null
      disk.resolve = null
      expect(failed).toBe(true)
      expect(accepted).toMatchObject({ ok: true, run: { settled: 'accepted', copyKept: true } })
      expect(run.host.list()[0]?.warning).toContain('could not be compared with the review')
      expect(existsSync(run.cwd)).toBe(true)
    })

    it('keeps the copy when only the lookup before the check outside the opened folder fails', () => {
      const root = newProject({ 'web/a.txt': 'start\n', 'web/z-last.txt': 'start\n' }, { git: true })
      const project = join(root, 'web')
      const run = { ...startRun(project), project }
      writeFiles(run.cwd, { 'a.txt': 'agent\n', 'z-last.txt': 'agent\n' })
      stopRun(run)
      failAt(run, 'z-last.txt')
      const copy = dirname(run.cwd)
      writeFiles(copy, { 'outside.txt': 'later\n' })
      let applied = false
      disk.before = (path, operation) => {
        applied ||= operation === 'renameSync' && path === join(project, 'z-last.txt')
      }
      let lookups = 0
      disk.resolve = (path) => {
        if (applied && path === copy) {
          lookups += 1
          return lookups === 2 ? unreadablePath(path) : path
        }
        return path
      }
      const accepted = run.host.accept(run.id, project)
      disk.before = null
      disk.resolve = null
      expect(lookups).toBeGreaterThanOrEqual(2)
      expect(accepted).toMatchObject({ ok: true, run: { settled: 'accepted', copyKept: true } })
      expect(readFileSync(join(copy, 'outside.txt'), 'utf8')).toBe('later\n')
    })

    it('does not list the run any more when the user deleted the copy', () => {
      const run = prepareHalfApplied()
      writeFiles(run.cwd, { 'last.txt': 'later\n' })
      finishAndKeep(run, 'Accept')
      rmSync(run.cwd, { recursive: true })
      expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toEqual([])
    })
  })

  it('still lists the backups when only the run could be saved as accepted', () => {
    const run = prepare()
    let saves = 0
    disk.before = (path, operation) => {
      saves += operation === 'renameSync' && path.endsWith('accept.json') ? 1 : 0
      if (saves > 0 && operation === 'writeFileSync' && path.includes('accept.json')) {
        throw new Error('ENOSPC: no space left on device')
      }
    }
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true })
    disk.before = null
    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toMatchObject([
      { settled: 'accepted', backups: ['app/same.txt', 'gone.txt', 'logo.png'] }
    ])
  })

  it('applies every file again when the project was replaced after the first try', () => {
    const run = prepareHalfApplied()
    renameSync(run.project, `${run.project}-old`)
    const other = CODE.replace('import x', 'import other')
    writeFiles(run.project, { 'code.ts': other, 'last.txt': 'start\n' })
    const asked = run.host.accept(run.id, run.project)
    expect(asked.ok ? '' : asked.error).toContain('Choose Accept again')
    expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true, run: null })
    expect(readTree(run.project)).toEqual({
      'code.ts': WITH_ADDED.replace('import x', 'import other'),
      'last.txt': 'agent\n'
    })
  })

  function failDisk(run: StartedRun & { project: string }, path: string, failing: string): void {
    disk.before = (target, operation) => {
      if (operation === failing && target === join(run.project, path)) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      }
    }
  }

  function createHostThatFailsAt(run: StartedRun & { project: string }, path: string, failing: string): AgentRunHost {
    failDisk(run, path, failing)
    const host = createAgentRunHost({ runsDir: run.runsDir })
    disk.before = null
    return host
  }

  function acceptFailingAt(
    run: StartedRun & { project: string },
    path: string,
    failing = 'renameSync'
  ): Extract<AgentRunAcceptResult, { ok: false }> {
    failDisk(run, path, failing)
    const accepted = run.host.accept(run.id, run.project)
    disk.before = null
    if (accepted.ok) {
      throw new Error('The accept did not fail.')
    }
    return accepted
  }

  function failAt(run: StartedRun & { project: string }, path: string, failing = 'renameSync'): string {
    return acceptFailingAt(run, path, failing).error
  }

  it('keeps the run, says what is left, and finishes on the next Accept when the disk is full', () => {
    const run = prepare()
    const error = failAt(run, 'app/same.txt')
    expect(error).toContain('no space left')
    expect(error).toContain('Still to apply: app/same.txt, logo.png, new/deep/file.txt, swap/inside.txt.')
    expect(error).toContain('replaced other changes in app/same.txt, gone.txt.')
    expect(error).toContain(join(run.runsDir, 'backups', run.id))
    expect(existsSync(run.cwd)).toBe(true)
    expect(run.host.list()[0]?.warning).toContain('Accept is not finished')
    expect(Object.keys(readTree(run.project)).filter((path) => path.includes('.carbonide-'))).toEqual([])

    const accepted = run.host.accept(run.id, run.project)
    expect(accepted).toMatchObject({ ok: true })
    expect(readTree(run.project)).toEqual(FINISHED)
    // The message about the interruption goes away with it.
    expect(run.host.list()[0]?.warning).not.toContain('not finished')
  })

  it('waits for a project folder that is missing at the next launch', () => {
    const run = prepare()
    failAt(run, 'app/same.txt')
    const away = `${run.project}-away`
    renameSync(run.project, away)
    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(host.list()[0]).toMatchObject({ projectMissing: true, settled: null })
    expect(host.list()[0]?.warning).toContain('is missing')
    renameSync(away, run.project)
    createAgentRunHost({ runsDir: run.runsDir })
    expect(readTree(run.project)).toEqual(FINISHED)
  })

  it('warns before each new set of backups is deleted, and then discards', () => {
    const run = prepare()
    // The failed Accept named the first backups. Another try makes a new one that nobody was told about.
    const shown = shownBy(acceptFailingAt(run, 'app/same.txt'))
    writeFileSync(join(run.project, 'app/same.txt'), text({ 2: 'later' }))
    acceptFailingAt(run, 'app/same.txt')
    const backups = backupsOf(run, 'app/same.txt').sort()
    expect(backups).toEqual([text({ 2: 'later' }), text({ 2: 'other' })])
    // The same host gave both warnings, so only the new backup makes the first one outdated.
    const first = run.host.discard(run.id, false, shown)
    expect(first.ok ? '' : first.error).toContain('app/same.txt')
    expect(shownBy(first)).not.toBe(shown)
    expect(backupsOf(run, 'app/same.txt').sort()).toEqual(backups)
    expect(run.host.discard(run.id, false, shownBy(first))).toEqual({ ok: true, run: null })
    expect(backupsOf(run)).toEqual([])
  })

  it('names the files that keep the edits, and asks before it deletes their originals', () => {
    const run = prepareHalfApplied()
    const originals = join(run.runsDir, run.id, 'start')
    const host = createHostThatFailsAt(run, 'last.txt', 'renameSync')
    const asked = host.discard(run.id)
    const error = asked.ok ? '' : asked.error
    expect(error).toContain('This run was not discarded yet')
    expect(error).toContain(`already has the agent's edits in code.ts. Discard does not undo them`)
    expect(error).toContain(originals)
    expect(error).not.toContain('last.txt')
    expect(readFileSync(join(originals, 'code.ts'), 'utf8')).toBe(CODE)
    expect(host.discard(run.id, false, shownBy(asked))).toEqual({ ok: true, run: null })
    expect(readFileSync(join(run.project, 'code.ts'), 'utf8')).toBe(WITH_ADDED)
  })

  it('names those files in the message of the failed Accept too, and then discards at once', () => {
    const run = { ...startRun(newProject({ 'a.txt': 'a\n', 'b.txt': 'b\n' })) }
    const project = run.host.list()[0]?.canonicalRoot ?? ''
    writeFiles(run.cwd, { 'a.txt': 'agent\n', 'b.txt': 'agent\n' })
    stopRun(run)
    const failed = acceptFailingAt({ ...run, project }, 'b.txt')
    expect(failed.error).toContain(`already has the agent's edits in a.txt.`)
    expect(run.host.discard(run.id, false, shownBy(failed))).toEqual({ ok: true, run: null })
  })

  it('warns until the window says what it showed, because a reload loses the message while the host lives on', () => {
    const run = prepare()
    const failed = acceptFailingAt(run, 'gone.txt', 'unlinkSync')
    const kept = readTree(join(run.runsDir, run.id))
    const backups = backupsOf(run)
    expect(backups).not.toEqual([])
    // The reloaded window has shown nothing, however often the host answered before.
    const asked = run.host.discard(run.id)
    expect(run.host.discard(run.id)).toEqual(asked)
    expect(asked.ok ? '' : asked.error).toContain('This run was not discarded yet')
    expect(shownBy(asked)).toEqual(shownBy(failed))
    expect(readTree(join(run.runsDir, run.id))).toEqual(kept)
    expect(backupsOf(run)).toEqual(backups)

    expect(run.host.discard(run.id, false, shownBy(asked))).toEqual({ ok: true, run: null })
    expect(backupsOf(run)).toEqual([])
  })

  it('warns again with the current files when more were applied after the warning', () => {
    const project = newProject({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' })
    const run = { ...startRun(project), project }
    writeFiles(run.cwd, { 'a.txt': 'agent\n', 'b.txt': 'agent\n', 'c.txt': 'agent\n' })
    stopRun(run)
    const outdated = shownBy(acceptFailingAt(run, 'b.txt'))
    failAt(run, 'c.txt')

    const asked = run.host.discard(run.id, false, outdated)
    expect(asked.ok ? '' : asked.error).toContain(`already has the agent's edits in a.txt, b.txt.`)
    expect(readFileSync(join(run.runsDir, run.id, 'start/b.txt'), 'utf8')).toBe('b\n')
    expect(run.host.discard(run.id, false, shownBy(asked))).toEqual({ ok: true, run: null })
  })

  it('warns again when a new host replaced a file that the user had put back after the warning', () => {
    const project = newProject({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const run = { ...startRun(project), project }
    writeFiles(run.cwd, { 'a.txt': 'agent\n', 'b.txt': 'agent\n' })
    writeFileSync(join(project, 'a.txt'), 'user\n')
    stopRun(run)
    const failed = acceptFailingAt(run, 'b.txt')
    expect(backupsOf(run)).toEqual(['user\n'])
    writeFileSync(join(project, 'a.txt'), 'user\n')

    const host = createHostThatFailsAt(run, 'b.txt', 'renameSync')
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('agent\n')
    const asked = host.discard(run.id, false, shownBy(failed))
    expect(asked.ok ? '' : asked.error).toContain(`already has the agent's edits in a.txt.`)
    expect(backupsOf(run)).toEqual(['user\n'])
    expect(readFileSync(join(run.runsDir, run.id, 'start/a.txt'), 'utf8')).toBe('a\n')
    expect(host.discard(run.id, false, shownBy(asked))).toEqual({ ok: true, run: null })
    expect(backupsOf(run)).toEqual([])
  })

  it('discards without a question when the user already put the files back', () => {
    const run = prepareHalfApplied()
    writeFileSync(join(run.project, 'code.ts'), CODE)
    const host = createHostThatFailsAt(run, 'code.ts', 'renameSync')
    expect(host.discard(run.id)).toEqual({ ok: true, run: null })
    expect(readTree(run.project)).toEqual({ 'package.json': '{}\n', 'code.ts': CODE, 'last.txt': 'start\n' })
  })

  it.each([true, false])("asks about a file with another person's edit only while the agent's is in it (put back: %s)", (putBack) => {
    const project = newProject({ 'a.txt': text(), 'b.txt': 'b\n' })
    const run = { ...startRun(project), project }
    writeFiles(run.cwd, { 'a.txt': text({ 1: 'agent' }), 'b.txt': 'agent\n' })
    writeFileSync(join(project, 'a.txt'), text({ 4: 'other' }))
    stopRun(run)
    failAt(run, 'b.txt')
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe(text({ 1: 'agent', 4: 'other' }))
    if (putBack) {
      writeFileSync(join(project, 'a.txt'), text({ 4: 'other' }))
    }
    const host = createHostThatFailsAt(run, putBack ? 'a.txt' : 'b.txt', 'renameSync')
    let shown: string | undefined
    if (!putBack) {
      const asked = host.discard(run.id)
      expect(asked.ok ? '' : asked.error).toContain(`already has the agent's edits in a.txt.`)
      shown = shownBy(asked)
    }
    expect(host.discard(run.id, false, shown)).toEqual({ ok: true, run: null })
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe(text(putBack ? { 4: 'other' } : { 1: 'agent', 4: 'other' }))
  })

  it('discards at once when the window showed that every backup would be deleted', () => {
    const run = prepare()
    const failed = acceptFailingAt(run, 'app/same.txt')
    expect(failed.error).toContain('gone.txt')
    expect(failed.error).toContain('Discard deletes these backups too')
    expect(run.host.discard(run.id, false, shownBy(failed))).toEqual({ ok: true, run: null })
    expect(run.host.list()).toEqual([])
  })

  it.each(['accept', 'discard'])('warns again after a restart, because the message of an %s can be lost', (action) => {
    const run = prepare()
    failAt(run, 'gone.txt', 'unlinkSync')
    let host = run.host
    if (action === 'discard') {
      host = createHostThatFailsAt(run, 'gone.txt', 'unlinkSync')
      expect(host.discard(run.id).ok).toBe(false)
    }
    host = createHostThatFailsAt(run, 'gone.txt', 'unlinkSync')
    const warned = host.discard(run.id)
    expect(warned.ok ? '' : warned.error).toContain('gone.txt')
    expect(backupsOf(run)).toEqual(['gone, other\n'])
    expect(host.discard(run.id, false, shownBy(warned))).toEqual({ ok: true, run: null })
    expect(backupsOf(run)).toEqual([])
  })

  it('does not ask about deleted backups again when a discarded copy is still left after a restart', () => {
    const run = prepare()
    failAt(run, 'gone.txt', 'unlinkSync')
    disk.before = (path, operation) => {
      if (operation === 'rmSync' && path.startsWith(join(run.runsDir, run.id))) {
        throw new Error('EBUSY')
      }
    }
    const first = discardTwice(run.host, run.id)
    expect(first.ok ? '' : first.error).toContain('This run was discarded, but the isolated copy could not be removed')
    expect(backupsOf(run)).toEqual([])

    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(host.list()).toMatchObject([{ settled: 'discarded', copyLeft: true }])
    expect(host.blocksAgents(run.cwd)).toContain('already discarded, so no agent can work in it')
    const second = host.discard(run.id)
    expect(second.ok ? '' : second.error).toContain('This run was discarded, but the isolated copy could not be removed')
    disk.before = null
    expect(host.discard(run.id)).toEqual({ ok: true, run: null })
    expect(existsSync(run.cwd)).toBe(false)
  })

  /** Fails every save of the run record, and also its removal. */
  function failRecord(run: StartedRun): void {
    const recordPath = join(run.runsDir, run.id, 'run.json')
    disk.before = (path) => {
      if (path.startsWith(recordPath)) {
        throw new Error('ENOSPC: no space left on device')
      }
    }
  }

  it.each(['Accept', 'launch'])('keeps an applied run that cannot be saved as accepted, until the next %s', (next) => {
    const run = prepare()
    // The message of this first failure must not stay in the list.
    failAt(run, 'app/same.txt')
    const recordPath = join(run.runsDir, run.id, 'run.json')
    const saved = readFileSync(recordPath, 'utf8')
    failRecord(run)
    const failed = run.host.accept(run.id, run.project)
    const relaunched = createAgentRunHost({ runsDir: run.runsDir })
    disk.before = null

    const error = failed.ok ? '' : failed.error
    expect(error).toContain('The edits were applied, but the run could not be saved as accepted: ENOSPC')
    expect(error).toContain('Accept again to finish')
    expect(error).toContain('logo.png')
    for (const host of [run.host, relaunched]) {
      expect(host.list()).toMatchObject([{ settled: null, backups: ['app/same.txt', 'gone.txt', 'logo.png'] }])
      expect(host.list()[0]?.warning).toContain('could not be saved as accepted')
      expect(host.list()[0]?.warning).not.toContain('Still to apply')
    }
    expect(readFileSync(recordPath, 'utf8')).toBe(saved)
    expect(existsSync(run.cwd)).toBe(true)
    expect(readTree(run.project)).toEqual(FINISHED)

    let host = run.host
    if (next === 'Accept') {
      expect(host.accept(run.id, run.project)).toMatchObject({ ok: true })
    } else {
      host = createAgentRunHost({ runsDir: run.runsDir })
    }
    expect(host.list()).toMatchObject([{ settled: 'accepted', copyLeft: false }])
    expect(readTree(run.project)).toEqual(FINISHED)
    expect(backupsOf(run).sort()).toEqual(REPLACED)
  })

  it.each(['Accept', 'launch'])('writes no project file on the next %s when only saving the run failed', (next) => {
    const run = prepare()
    failRecord(run)
    expect(run.host.accept(run.id, run.project).ok).toBe(false)
    disk.before = null
    expect(readTree(run.project)).toEqual(FINISHED)

    // Both are the content from before the Accept, which would otherwise look like files that are still to be applied.
    rmSync(join(run.project, 'new'), { recursive: true })
    writeFiles(run.project, { 'app/same.txt': text({ 2: 'other' }) })
    const edited = readTree(run.project)
    let host = run.host
    if (next === 'Accept') {
      expect(host.accept(run.id, run.project)).toMatchObject({ ok: true })
    } else {
      host = createAgentRunHost({ runsDir: run.runsDir })
    }
    expect(host.list()).toMatchObject([{ settled: 'accepted', copyLeft: false }])
    expect(readTree(run.project)).toEqual(edited)
    expect(backupsOf(run).sort()).toEqual(REPLACED)
  })

  it.each(['Accept', 'launch'])('applies nothing on the next %s when the project was replaced after every file was applied', (next) => {
    const run = prepareHalfApplied()
    failRecord(run)
    expect(run.host.accept(run.id, run.project).ok).toBe(false)
    disk.before = null
    renameSync(run.project, `${run.project}-old`)
    const replaced = { 'code.ts': CODE.replace('import x', 'import other'), 'last.txt': 'start\n' }
    writeFiles(run.project, replaced)

    const host = next === 'launch' ? createAgentRunHost({ runsDir: run.runsDir }) : run.host
    if (next === 'launch') {
      expect(host.list()).toMatchObject([{ settled: null }])
      expect(host.list()[0]?.warning).toContain('is no longer the folder')
    }
    const asked = host.accept(run.id, run.project)
    expect(asked.ok ? '' : asked.error).toContain('Choose Accept again')
    expect(existsSync(run.cwd)).toBe(true)
    expect(readTree(run.project)).toEqual(replaced)
    expect(host.accept(run.id, run.project)).toMatchObject({ ok: true, run: null })
    expect(readTree(run.project)).toEqual({ 'code.ts': WITH_ADDED.replace('import x', 'import other'), 'last.txt': 'agent\n' })
  })

  it('keeps the run and its backups when it cannot be saved as discarded', () => {
    const run = prepare()
    failAt(run, 'app/same.txt')
    const kept = readTree(join(run.runsDir, run.id))
    const backups = backupsOf(run)
    failRecord(run)
    const failed = discardTwice(run.host, run.id)
    disk.before = null
    expect(failed.ok ? '' : failed.error).toContain('This run was not discarded, because that could not be saved: ENOSPC')
    expect(run.host.list()).toMatchObject([{ settled: null, copyLeft: false }])
    expect(readTree(join(run.runsDir, run.id))).toEqual(kept)
    expect(backups).not.toEqual([])
    expect(backupsOf(run)).toEqual(backups)

    // The failure repeats the warning, so the next click is only a retry.
    expect(failed.ok ? '' : failed.error).toContain('Discard deletes these backups too')
    expect(run.host.discard(run.id, false, shownBy(failed))).toEqual({ ok: true, run: null })
    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toEqual([])
    expect(backupsOf(run)).toEqual([])
  })

  it('discards the run without its record when the disk is too full to save it', () => {
    const run = prepare()
    failAt(run, 'app/same.txt')
    const project = readTree(run.project)
    disk.before = (_path, operation) => {
      if (operation === 'writeFileSync') {
        throw new Error('ENOSPC: no space left on device')
      }
    }
    const discarded = discardTwice(run.host, run.id)
    disk.before = null
    expect(discarded).toEqual({ ok: true, run: null })
    expect(run.host.list()).toEqual([])
    expect(existsSync(join(run.runsDir, run.id))).toBe(false)
    expect(backupsOf(run)).toEqual([])
    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toEqual([])
    expect(readTree(run.project)).toEqual(project)
  })

  // Only Linux can say which file or folder a descriptor belongs to.
  it.runIf(process.platform === 'linux').each([
    'Discard',
    'launch'
  ])('counts as discarded when the removal of the record is not flushed, and keeps the recovery files until the next %s', (next) => {
    const run = prepare()
    failAt(run, 'app/same.txt')
    const runDir = join(run.runsDir, run.id)
    const { 'run.json': _record, ...kept } = readTree(runDir)
    const backups = backupsOf(run)
    expect(backups).not.toEqual([])
    disk.before = (path, operation) => {
      if (operation === 'writeFileSync') {
        throw new Error('ENOSPC: no space left on device')
      }
      if (operation === 'fsyncSync' && readlinkSync(`/proc/self/fd/${path}`) === runDir) {
        throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
      }
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failed = attempt === 0 ? discardTwice(run.host, run.id) : run.host.discard(run.id)
      expect(failed.ok ? '' : failed.error).toContain('This run was discarded, but the isolated copy could not be removed: EIO')
      expect(run.host.list()).toMatchObject([{ settled: 'discarded', copyLeft: true }])
      expect(readTree(runDir)).toEqual(kept)
      expect(backupsOf(run)).toEqual(backups)
    }
    disk.before = null

    if (next === 'Discard') {
      expect(run.host.discard(run.id)).toEqual({ ok: true, run: null })
      expect(backupsOf(run)).toEqual([])
    } else {
      const host = createAgentRunHost({ runsDir: run.runsDir })
      expect(host.list()).toEqual([])
      expect(host.unreadable()).toEqual([])
    }
    expect(existsSync(runDir)).toBe(false)
  })

  it('says that the run was discarded when only the record of its Accept cannot be deleted', () => {
    const run = prepare()
    failAt(run, 'app/same.txt')
    disk.before = (path, operation) => {
      if (operation === 'writeFileSync' || (operation === 'rmSync' && path.endsWith('accept.json'))) {
        throw new Error('EBUSY: resource busy or locked')
      }
    }
    const discarded = discardTwice(run.host, run.id)
    disk.before = null
    expect(discarded.ok ? '' : discarded.error).toContain('This run was discarded, but the isolated copy could not be removed')
    expect(run.host.list()).toMatchObject([{ settled: 'discarded', copyLeft: true }])
    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(host.list()).toEqual([])
    expect(host.unreadable()).toEqual([])
    expect(existsSync(join(run.runsDir, run.id))).toBe(false)
  })

  it.each([false, true])('removes the copy after a restart when it was discarded without its record (git: %s)', (useGit) => {
    const run = prepareHalfApplied(useGit)
    const runDir = join(run.runsDir, run.id)
    const accepted = 'backups/22222222-2222-4222-8222-222222222222/1/kept.txt'
    writeFiles(run.runsDir, { [accepted]: 'kept\n' })
    disk.before = (path, operation) => {
      if (operation === 'writeFileSync' || (operation === 'rmSync' && path.startsWith(runDir) && !path.endsWith('run.json'))) {
        throw new Error('EBUSY: resource busy or locked')
      }
    }
    const discarded = discardTwice(run.host, run.id)
    expect(discarded.ok ? '' : discarded.error).toContain('This run was discarded, but the isolated copy could not be removed')
    // A launch that cannot remove it either leaves it for the next one.
    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toEqual([])
    expect(existsSync(runDir)).toBe(true)
    disk.before = null

    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(host.list()).toEqual([])
    expect(host.unreadable()).toEqual([])
    expect(readTree(run.runsDir)).toEqual({ [accepted]: 'kept\n' })
    expect(existsSync(runDir)).toBe(false)
    if (useGit) {
      expect(git(run.project, ['worktree', 'list'])).not.toContain(run.runsDir)
    }
    expect(readFileSync(join(run.project, 'code.ts'), 'utf8')).toBe(WITH_ADDED)
  })

  it('removes the worktree of a run that has no record at the next launch', () => {
    const run = prepareHalfApplied(true)
    rmSync(join(run.runsDir, run.id, 'run.json'))
    expect(git(run.project, ['worktree', 'list'])).toContain(run.id)
    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toEqual([])
    expect(git(run.project, ['worktree', 'list'])).not.toContain(run.id)
    expect(existsSync(join(run.runsDir, run.id))).toBe(false)
    expect(readFileSync(join(run.project, 'code.ts'), 'utf8')).toBe(WITH_ADDED)
  })

  it.each([false, true])('discards a run whose whole folder is gone, in a git project: %s', (useGit) => {
    const run = startRun(newProject({ 'a.txt': 'a\n' }, { git: useGit }))
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
    stopRun(run)
    rmSync(join(run.runsDir, run.id), { recursive: true })
    expect(run.host.discard(run.id)).toEqual({ ok: true, run: null })
    expect(run.host.list()).toEqual([])
    expect(existsSync(join(run.runsDir, run.id))).toBe(false)
  })

  it('removes a leftover temporary file from the project only after the discard is saved', () => {
    const project = newProject({ 'a.txt': 'a\nb\n' })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'a\nagent\nb\n')
    stopRun(run)
    stopAround(run, join(project, 'a.txt'), 'before')
    const stopped = readTree(project)
    expect(Object.keys(stopped).some((path) => path.startsWith('.carbonide-accept-'))).toBe(true)
    // Finishing fails at once, so the temporary file is still there when the run is discarded.
    disk.before = () => {
      throw new Error('ENOSPC')
    }
    const host = createAgentRunHost({ runsDir: run.runsDir })
    disk.before = null
    failRecord(run)
    expect(host.discard(run.id).ok).toBe(false)
    disk.before = null
    expect(readTree(project)).toEqual(stopped)
    expect(host.discard(run.id)).toEqual({ ok: true, run: null })
    expect(readTree(project)).toEqual({ 'package.json': '{}\n', 'a.txt': 'a\nb\n' })
  })

  it('keeps the original files of an accept that an older version did not finish', () => {
    const run = prepare()
    const recordPath = join(run.runsDir, run.id, 'run.json')
    const old = join(run.runsDir, run.id, 'accept-backup')
    const kept = join(run.runsDir, 'backups', `${run.id}-originals`)
    writeFiles(old, { 'app/same.txt': 'original\n' })
    const record = JSON.parse(readFileSync(recordPath, 'utf8'))
    const warning = `Accept was interrupted. Original files are in ${old}.`
    writeFileSync(recordPath, JSON.stringify({ ...record, applying: true, applyTargets: ['app/same.txt'], warning }))

    for (let launch = 0; launch < 2; launch += 1) {
      const listed = createAgentRunHost({ runsDir: run.runsDir }).list()[0]
      expect(listed?.warning).toContain(`The original files are in ${kept}`)
      expect(listed?.warning).not.toContain(old)
    }
    expect(createAgentRunHost({ runsDir: run.runsDir }).discard(run.id)).toEqual({ ok: true, run: null })
    expect(readTree(kept)).toEqual({ 'app/same.txt': 'original\n' })
  })

  it.runIf(canCreateSymlink()).each(['project folder', 'folder inside it'])(
    'does not write, delete or clean up through a %s that became a link',
    (kind) => {
      const run = prepare()
      // Stops with the temporary file of app/parts.txt still there.
      let stopped = false
      disk.before = (target, operation) => {
        stopped ||= operation === 'renameSync' && target === join(run.project, 'app/parts.txt')
        if (stopped) {
          throw new Error('The app stopped.')
        }
      }
      expect(() => run.host.accept(run.id, run.project)).not.toThrow()
      disk.before = null
      expect(stopped).toBe(true)

      const linked = kind === 'project folder' ? run.project : join(run.project, 'app')
      const outside = `${run.project}-outside`
      renameSync(linked, outside)
      writeFiles(outside, { 'only-here.txt': 'mine\n' })
      symlinkSync(outside, linked)
      const before = readTree(outside)
      expect(Object.keys(before).some((path) => path.includes('.carbonide-accept-'))).toBe(true)

      const host = createAgentRunHost({ runsDir: run.runsDir })
      expect(readTree(outside)).toEqual(before)
      expect(host.accept(run.id, run.project).ok).toBe(false)
      expect(readTree(outside)).toEqual(before)
      expect(discardTwice(host, run.id).ok).toBe(true)
      expect(readTree(outside)).toEqual(before)
    }
  )

  it('removes only the temporary files that the run recorded', () => {
    const run = prepare()
    let stopped = false
    disk.before = (target, operation) => {
      stopped ||= operation === 'renameSync' && target === join(run.project, 'app/parts.txt')
      if (stopped) {
        throw new Error('The app stopped.')
      }
    }
    run.host.accept(run.id, run.project)
    disk.before = null
    const foreign = '.carbonide-accept-11111111-1111-4111-8111-111111111111'
    writeFileSync(join(run.project, 'app', foreign), 'another run\n')
    createAgentRunHost({ runsDir: run.runsDir })
    expect(readTree(run.project)).toEqual({ ...FINISHED, [`app/${foreign}`]: 'another run\n' })
  })

  describe.each<[string, (path: string) => void]>([
    ['damaged', (path) => writeFileSync(path, '{"files": [')],
    ['not valid', (path) => writeFileSync(path, '{"files": [], "backups": [{ "path": "../a", "file": "../a" }]}')],
    // Reading a folder fails with an error other than a missing file.
    ['unreadable', (path) => (rmSync(path), mkdirSync(path))]
  ])('when the saved Accept is %s', (_label, damage) => {
    it('does not accept the run, and asks before its backups are deleted', () => {
      const run = prepare()
      failAt(run, 'app/same.txt')
      damage(join(run.runsDir, run.id, 'accept.json'))
      const project = readTree(run.project)
      const backups = backupsOf(run)
      expect(backups).toHaveLength(2)

      const host = createAgentRunHost({ runsDir: run.runsDir })
      expect(host.list()).toMatchObject([
        { settled: null, acceptUnreadable: true, backups: ['app/same.txt', 'gone.txt'] }
      ])
      expect(host.list()[0]?.warning).toContain('Accept for this run cannot be read')
      const accepted = host.accept(run.id, run.project)
      expect(accepted.ok ? '' : accepted.error).toContain('Accept for this run cannot be read')
      expect(readTree(run.project)).toEqual(project)

      const asked = host.discard(run.id)
      expect(asked.ok ? '' : asked.error).toContain('app/same.txt, gone.txt')
      expect(asked.ok ? '' : asked.error).toContain('Discard again to delete them')
      expect(backupsOf(run)).toEqual(backups)
      expect(host.discard(run.id, false, shownBy(asked))).toEqual({ ok: true, run: null })
      expect(backupsOf(run)).toEqual([])
      expect(readTree(run.project)).toEqual(project)
    })

    it('keeps an accepted run listed with its backups', () => {
      const run = prepare()
      expect(run.host.accept(run.id, run.project)).toMatchObject({ ok: true })
      damage(join(run.runsDir, run.id, 'accept.json'))
      const host = createAgentRunHost({ runsDir: run.runsDir })
      expect(host.list()).toMatchObject([{ settled: 'accepted', backups: ['app/same.txt', 'gone.txt', 'logo.png'] }])
      expect(host.discard(run.id)).toEqual({ ok: true, run: null })
      expect(backupsOf(run).sort()).toEqual(REPLACED)
    })
  })

  /** Fails every read of one path, such as a file that another program has open on Windows. */
  function failRead(failing: string): void {
    disk.resolve = (path) => {
      if (path === failing) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      }
      return path
    }
  }

  it('asks for a restart first when the saved Accept is only busy, and finishes it then', () => {
    const run = prepare()
    failAt(run, 'app/same.txt')
    const statePath = join(run.runsDir, run.id, 'accept.json')
    failRead(statePath)
    const host = createAgentRunHost({ runsDir: run.runsDir })
    disk.resolve = null
    expect(host.list()).toMatchObject([{ settled: null, acceptUnreadable: true }])
    expect(host.list()[0]?.warning).toContain('Restart Carbonide first')
    const accepted = host.accept(run.id, run.project)
    expect(accepted.ok ? '' : accepted.error).toContain('Restart Carbonide first')

    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toMatchObject([{ settled: 'accepted' }])
    expect(readTree(run.project)).toEqual(FINISHED)

    const damaged = prepare()
    writeFileSync(join(damaged.runsDir, damaged.id, 'accept.json'), 'damaged')
    expect(createAgentRunHost({ runsDir: damaged.runsDir }).list()[0]?.warning).not.toContain('Restart')
  })

  it.runIf(canCreateSymlink())('names a backup that is a link to a folder, but not the files in that folder', () => {
    const project = newProject({ 'a.txt': 'a\n' })
    const outside = newProject({ 'mine.txt': 'mine\n' })
    symlinkSync(outside, join(project, 'data'))
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'data'), 'agent\n')
    stopRun(run)
    expect(run.host.accept(run.id, project)).toMatchObject({ ok: true })
    writeFileSync(join(run.runsDir, run.id, 'accept.json'), 'damaged')
    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(host.list()).toMatchObject([{ settled: 'accepted', backups: ['data'] }])
  })

  it('says that the changed files are unknown when the saved Accept cannot be read, also after a warning that named them', () => {
    const run = prepareHalfApplied()
    const named = shownBy(run.host.discard(run.id))
    const originals = join(run.runsDir, run.id, 'start')
    writeFileSync(join(run.runsDir, run.id, 'accept.json'), 'damaged')
    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(host.list()).toMatchObject([{ acceptUnreadable: true, backups: [] }])
    const asked = host.discard(run.id, false, named)
    const error = asked.ok ? '' : asked.error
    expect(error).toContain('This run was not discarded yet')
    expect(error).toContain(`it is unknown which files in the open project already have the agent's edits`)
    expect(error).toContain(originals)
    expect(readFileSync(join(originals, 'code.ts'), 'utf8')).toBe(CODE)
    expect(host.discard(run.id, false, shownBy(asked))).toEqual({ ok: true, run: null })
    expect(existsSync(originals)).toBe(false)
    expect(readFileSync(join(run.project, 'code.ts'), 'utf8')).toBe(WITH_ADDED)
  })

  it('does not offer a run whose backups cannot be listed, and keeps them', () => {
    const run = prepare()
    failAt(run, 'app/same.txt')
    writeFileSync(join(run.runsDir, run.id, 'accept.json'), 'damaged')
    const backups = backupsOf(run)
    expect(backups).toHaveLength(2)
    failRead(join(run.runsDir, 'backups', run.id))
    const host = createAgentRunHost({ runsDir: run.runsDir })
    disk.resolve = null
    expect(host.list()).toEqual([])
    expect(host.unreadable()).toEqual([run.id])
    expect(host.discard(run.id).ok).toBe(false)
    expect(backupsOf(run)).toEqual(backups)
  })

  it('names a run whose record cannot be read, but not the rest of a finished one', () => {
    const run = prepare()
    expect(createAgentRunHost({ runsDir: run.runsDir }).unreadable()).toEqual([])
    mkdirSync(join(run.runsDir, 'finished'))
    writeFileSync(join(run.runsDir, run.id, 'run.json'), 'damaged')
    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(host.list()).toEqual([])
    expect(host.unreadable()).toEqual([run.id])
  })

  it('says that nothing was done and where the run is when it could not be read', () => {
    const run = prepare()
    writeFileSync(join(run.runsDir, run.id, 'run.json'), 'damaged')
    const project = readTree(run.project)
    const kept = readTree(run.runsDir)
    const host = createAgentRunHost({ runsDir: run.runsDir })
    for (const result of [host.accept(run.id, run.project), host.discard(run.id), host.stop(run.id)]) {
      const error = result.ok ? '' : result.error
      expect(error).toContain('nothing was done')
      expect(error).toContain(join(run.runsDir, run.id))
    }
    expect(readTree(run.project)).toEqual(project)
    expect(readTree(run.runsDir)).toEqual(kept)
  })

  it('lists if an Accept was started, also when it is not finished or its saved state cannot be read', () => {
    const run = prepare()
    expect(run.host.list()).toMatchObject([{ settled: null, acceptStarted: false }])
    failAt(run, 'app/same.txt')
    expect(run.host.list()).toMatchObject([{ settled: null, acceptStarted: true }])
    const statePath = join(run.runsDir, run.id, 'accept.json')
    const saved = readFileSync(statePath)
    writeFileSync(statePath, 'damaged')
    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toMatchObject([
      { settled: null, acceptUnreadable: true, acceptStarted: true }
    ])
    writeFileSync(statePath, saved)
    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toMatchObject([{ settled: 'accepted', acceptStarted: true }])
  })

  it('says which runs are kept when the folder of all runs could not be read', () => {
    const run = prepare()
    const gone = randomUUID()
    const project = readTree(run.project)
    const kept = readTree(run.runsDir)
    failRead(run.runsDir)
    const host = createAgentRunHost({ runsDir: run.runsDir })
    disk.resolve = null
    expect(host.unreadable()).toBeNull()
    for (const act of [(id: string) => host.accept(id, run.project), host.discard, host.stop]) {
      const result = act(run.id)
      const error = result.ok ? '' : result.error
      expect(error).toContain('nothing was done')
      expect(error).toContain(join(run.runsDir, run.id))
      expect(act(gone)).toEqual({ ok: false, error: RUN_NOT_AVAILABLE })
    }
    expect(readTree(run.project)).toEqual(project)
    expect(readTree(run.runsDir)).toEqual(kept)
  })

  it.each([true, false])('looks up no path for an id that is not a run id (runs folder could be read: %s)', (readable) => {
    const run = prepare()
    const outside = `${run.runsDir}-outside`
    writeFiles(outside, { 'run.json': 'damaged' })
    writeFiles(run.runsDir, { 'other/run.json': 'damaged' })
    if (!readable) {
      failRead(run.runsDir)
    }
    const host = createAgentRunHost({ runsDir: run.runsDir })
    const looked: string[] = []
    disk.resolve = (path) => {
      looked.push(path)
      return path
    }
    for (const id of [`../${basename(outside)}`, `${run.id}/../../${basename(outside)}`, 'other', '.']) {
      for (const result of [host.accept(id, run.project), host.discard(id), host.stop(id)]) {
        expect(result).toEqual({ ok: false, error: RUN_NOT_AVAILABLE })
      }
    }
    disk.resolve = null
    expect(looked).toEqual([])
  })

  it('says that the edits may be applied when the user discards a run that the host accepted by itself', () => {
    const run = prepareHalfApplied()
    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(host.list()).toEqual([])
    expect(host.discard(run.id)).toEqual({ ok: false, error: RUN_NOT_AVAILABLE })
    expect(RUN_NOT_AVAILABLE).toContain('may already have been applied')
    expect(readFileSync(join(run.project, 'code.ts'), 'utf8')).toBe(WITH_ADDED)
  })

  it('ignores a planted record that points outside the project', () => {
    const run = prepare()
    const victim = `${run.project}-victim`
    mkdirSync(victim)
    writeFileSync(join(victim, 'file.txt'), 'mine\n')
    const planted = {
      files: [
        {
          path: `../${basename(victim)}/file.txt`,
          agent: null,
          result: null,
          // A valid name, so only the path can be the reason to refuse the record.
          temp: '.carbonide-accept-11111111-1111-4111-8111-111111111111'
        }
      ],
      backups: [],
      left: [],
      problem: null
    }
    writeFileSync(join(run.runsDir, run.id, 'accept.json'), JSON.stringify(planted))
    createAgentRunHost({ runsDir: run.runsDir })
    expect(readFileSync(join(victim, 'file.txt'), 'utf8')).toBe('mine\n')
  })
})
