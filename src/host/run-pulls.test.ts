import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { git, initGitProject } from './agent-runs.fixtures'
import { endOf } from './checkpoints'
import { changesIn, commitFiles, openCheckpoints } from './checkpoints.fixtures'
import { readDiff } from './run-diffs'

const turn = { type: 'turn', checkpointId: 'first' } as const
const LINES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
const text = (changes: Record<number, string> = {}, end = '\n'): string =>
  LINES.map((line, index) => `${changes[index + 1] ?? line}${end}`).join('')

/** A run at the start of its first turn, and another clone where someone else pushes from. */
function openPulls(settings: Record<string, string> = {}, files: Record<string, string> = {}) {
  const project = initGitProject('one')
  git(project, ['branch', '-M', 'main'])
  commitFiles(project, { 'shared.txt': text(), 'gone.txt': 'x\n', ...files })
  const folder = mkdtempSync(join(tmpdir(), 'carbonide-remote-'))
  const [remote, other] = [join(folder, 'remote.git'), join(folder, 'other')]
  git(folder, ['clone', '--quiet', '--bare', project, remote])
  git(folder, ['clone', '--quiet', remote, other])
  git(other, ['config', 'user.email', 'carbonide@example.com'])
  git(other, ['config', 'user.name', 'Carbonide'])
  git(project, ['remote', 'add', 'origin', remote])
  git(project, ['fetch', '--quiet', 'origin'])
  for (const [name, value] of Object.entries(settings)) {
    git(project, ['config', name, value])
    // Git writes the files again, now by this setting.
    git(project, ['rm', '--quiet', '-r', '--cached', '.'])
    git(project, ['reset', '--quiet', '--hard'])
  }
  const opened = openCheckpoints(project)
  const { cwd, workspace, checkpoints } = opened
  expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
  return {
    ...opened,
    push: (files: Record<string, string>): void => {
      commitFiles(other, files)
      git(other, ['push', '--quiet', 'origin', 'HEAD:main'])
    },
    pull: (...args: string[]): string => git(cwd, ['pull', '--quiet', ...args, 'origin', 'main']),
    /** The changes while the turn runs, which have to be the same after its end. */
    changes: (): string[] => {
      const running = changesIn(opened, turn)
      expect(checkpoints.save(workspace(), endOf('first'))).toEqual({ ok: true })
      expect(changesIn(opened, turn)).toEqual(running)
      return running
    }
  }
}

describe('a pull during a turn', () => {
  it('does not count as a change of the turn', () => {
    const run = openPulls()
    run.push({ 'theirs.txt': 'x\n', 'shared.txt': text({ 1: 'ONE' }) })
    writeFileSync(join(run.cwd, 'mine.txt'), 'x\n')
    run.pull('--ff-only')
    expect(readFileSync(join(run.cwd, 'theirs.txt'), 'utf8')).toBe('x\n')
    expect(run.changes()).toEqual(['added mine.txt'])
  })

  it.each([
    ['merge', ['--no-rebase', '--no-edit']],
    ['rebase', ['--rebase']]
  ])('leaves the commits of the agent in the list after a %s', (_name, args) => {
    const run = openPulls()
    commitFiles(run.cwd, { 'mine.txt': 'x\n' })
    run.push({ 'theirs.txt': 'x\n' })
    run.pull(...args)
    commitFiles(run.cwd, { 'later.txt': 'x\n' })
    expect(run.changes()).toEqual(['added later.txt', 'added mine.txt'])
  })

  it.each([
    ['before', ['--no-rebase', '--no-edit']],
    ['after', ['--ff-only']]
  ])('leaves only the lines of the agent in a file that it edited %s the pull', (when, args) => {
    const run = openPulls()
    if (when === 'before') {
      commitFiles(run.cwd, { 'shared.txt': text({ 9: 'NINE' }) })
    }
    run.push({ 'shared.txt': text({ 1: 'ONE' }) })
    run.pull(...args)
    if (when === 'after') {
      writeFileSync(join(run.cwd, 'shared.txt'), text({ 1: 'ONE', 9: 'NINE' }))
    }
    expect(run.changes()).toEqual(['edited shared.txt'])
    const diff = readDiff(run.workspace(), run.checkpoints, turn)
    const patch = (diff.ok && diff.files[0]?.patch) || ''
    expect(patch.split('\n').filter((line) => /^[-+]/.test(line))).toEqual(['-nine', '+NINE'])
  })

  it('counts neither with converted line endings', () => {
    const run = openPulls({ 'core.autocrlf': 'true' })
    run.push({ 'shared.txt': text({ 1: 'ONE' }), 'theirs.txt': 'a\nb\n' })
    run.pull('--ff-only')
    expect(readFileSync(join(run.cwd, 'theirs.txt'), 'utf8')).toBe('a\r\nb\r\n')
    expect(run.changes()).toEqual([])
    writeFileSync(join(run.cwd, 'shared.txt'), text({ 1: 'ONE', 9: 'NINE' }, '\r\n'))
    expect(changesIn(run, turn)).toEqual([])
    const diff = readDiff(run.workspace(), run.checkpoints, { type: 'uncommitted' })
    expect(diff.ok && diff.files).toMatchObject([{ path: 'shared.txt', added: 1, removed: 1 }])
  })

  it('still counts what the agent did with a pulled file', () => {
    const run = openPulls()
    run.push({ 'theirs.txt': 'x\n', 'shared.txt': text({ 1: 'ONE' }) })
    run.pull('--ff-only')
    // The agent takes the pulled line back.
    writeFileSync(join(run.cwd, 'shared.txt'), text())
    writeFileSync(join(run.cwd, 'theirs.txt'), 'mine\n')
    expect(run.changes()).toEqual(['edited shared.txt', 'edited theirs.txt'])
  })

  it('leaves commits and merges of the agent alone when nothing was pulled', () => {
    const run = openPulls()
    git(run.cwd, ['checkout', '--quiet', '-b', 'side'])
    commitFiles(run.cwd, { 'side.txt': 'x\n' })
    git(run.cwd, ['checkout', '--quiet', '--detach', 'HEAD^'])
    commitFiles(run.cwd, { 'mine.txt': 'x\n' })
    git(run.cwd, ['merge', '--quiet', '--no-edit', 'side'])
    expect(run.changes()).toEqual(['added mine.txt', 'added side.txt'])
  })

  it('still has a commit of the agent that it pushed itself', () => {
    const run = openPulls()
    commitFiles(run.cwd, { 'mine.txt': 'x\n' })
    git(run.cwd, ['push', '--quiet', 'origin', 'HEAD:main'])
    git(run.cwd, ['fetch', '--quiet', 'origin'])
    expect(run.changes()).toEqual(['added mine.txt'])
  })
})
