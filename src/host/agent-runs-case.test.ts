import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DiffScope } from '../shared/workspace'
import { createAgentRunHost } from './agent-runs'
import { commitAll, git, writeNextFiles } from './agent-runs.fixtures'
import { createCheckpoints, endOf } from './checkpoints'
import { readDiff } from './run-diffs'

/** macOS ignores case in its temporary folder. Under WSL only the Windows drive does. */
function findFolderThatIgnoresCase(): string | null {
  for (const base of [tmpdir(), '/mnt/c/Users/Public']) {
    let probe: string | null = null
    try {
      probe = mkdtempSync(join(base, 'carbonide-case-probe-'))
      writeFileSync(join(probe, 'CaseProbe'), '1')
      if (existsSync(join(probe, 'caseprobe'))) {
        return realpathSync(base)
      }
    } catch {
      // This system has no such folder.
    } finally {
      if (probe) {
        rmSync(probe, { recursive: true, force: true })
      }
    }
  }
  return null
}

const base = findFolderThatIgnoresCase()

// CI on macOS sets this, so the tests cannot be skipped there without anyone noticing.
it.runIf(process.env.CARBONIDE_REQUIRE_CASE_TESTS)('finds a disk that ignores case', () => {
  expect(base).not.toBeNull()
})

describe.skipIf(base === null)('agent runs on a disk that ignores upper and lower case', () => {
  const roots: string[] = []

  function newRoot(): string {
    const root = mkdtempSync(join(base ?? '', 'carbonide-case-'))
    roots.push(root)
    return root
  }

  function newProject(root: string, files: Record<string, string>): string {
    const project = join(root, 'project')
    writeNextFiles(project, 'cased')
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(project, path, '..'), { recursive: true })
      writeFileSync(join(project, path), content)
    }
    commitAll(project)
    return project
  }

  function startRun(project: string, runsDir: string): { host: ReturnType<typeof createAgentRunHost>; id: string; cwd: string } {
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    if (!started.ok) {
      throw new Error(started.error)
    }
    return { host, id: started.run.id, cwd: started.run.cwd }
  }

  function spellings(folder: string, name: string): string[] {
    return readdirSync(folder).filter((entry) => entry.toLowerCase() === name.toLowerCase())
  }

  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('accepts a folder whose name only changed case', () => {
    const root = newRoot()
    const project = newProject(root, { 'components/Button.tsx': 'export function Button() { return null }\n' })
    const { host, id, cwd } = startRun(project, join(root, 'runs'))
    const original = readFileSync(join(cwd, 'components/Button.tsx'), 'utf8')
    rmSync(join(cwd, 'components'), { recursive: true, force: true })
    mkdirSync(join(cwd, 'Components'))
    writeFileSync(join(cwd, 'Components/Button.tsx'), original)
    expect(host.stop(id).ok).toBe(true)
    expect(host.accept(id, project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(project, 'Components/Button.tsx'), 'utf8')).toBe(original)
    expect(spellings(project, 'components')).toEqual(['Components'])
  }, 30_000)

  it('accepts a case-only rename that git still lists under the old spelling', () => {
    const root = newRoot()
    const project = newProject(root, { 'Button.tsx': 'export function Button() { return null }\n' })
    rmSync(join(project, 'Button.tsx'))
    writeFileSync(join(project, 'button.tsx'), 'export function Button() { return null }\n')
    const { host, id, cwd } = startRun(project, join(root, 'runs'))
    writeFileSync(join(cwd, 'button.tsx'), 'export function Button() { return "edited" }\n')
    expect(host.stop(id).ok).toBe(true)
    expect(host.accept(id, project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(project, 'button.tsx'), 'utf8')).toContain('edited')
    expect(spellings(project, 'button.tsx')).toEqual(['button.tsx'])
  }, 30_000)

  it('shows the old name as deleted in every diff when only the case changed', () => {
    const root = newRoot()
    const project = newProject(root, { 'Button.tsx': 'one\n', 'components/Card.tsx': 'two\n' })
    const { host, id, cwd } = startRun(project, join(root, 'runs'))
    const checkpoints = createCheckpoints()
    const run = host.workspace(id)!
    expect(checkpoints.save(run, 'first')).toEqual({ ok: true })
    renameSync(join(cwd, 'Button.tsx'), join(cwd, 'button.tsx'))
    renameSync(join(cwd, 'components'), join(cwd, 'Components'))
    const changed = (scope: DiffScope): string[] => {
      const diff = readDiff(run, checkpoints, scope)
      return diff.ok ? diff.files.map(({ path, status }) => `${status} ${path}`).sort() : [diff.error]
    }
    const expected = ['added Components/Card.tsx', 'added button.tsx', 'deleted Button.tsx', 'deleted components/Card.tsx']
    expect(changed({ type: 'turn', checkpointId: 'first' })).toEqual(expected)
    // Under WSL, every file on the Windows drive can be run, so files that nobody changed are listed too.
    expect(changed({ type: 'uncommitted' })).toEqual(expect.arrayContaining(expected))
    expect(checkpoints.save(run, endOf('first'))).toEqual({ ok: true })
    expect(changed({ type: 'turn', checkpointId: 'first' })).toEqual(expected)
  }, 30_000)

  it('accepts edits under a folder whose case on disk differs from git', () => {
    const root = newRoot()
    const project = newProject(root, { 'components/Button.tsx': 'export const button = 1\n' })
    renameSync(join(project, 'components'), join(project, 'renaming'))
    renameSync(join(project, 'renaming'), join(project, 'Components'))
    const { host, id, cwd } = startRun(project, join(root, 'runs'))
    expect(readdirSync(cwd)).toContain('Components')
    writeFileSync(join(cwd, 'Components/Button.tsx'), 'export const button = 2\n')
    writeFileSync(join(cwd, 'Components/New.tsx'), 'export const added = 1\n')
    expect(host.stop(id).ok).toBe(true)
    expect(host.accept(id, project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(project, 'Components/Button.tsx'), 'utf8')).toContain('button = 2')
    expect(readFileSync(join(project, 'Components/New.tsx'), 'utf8')).toContain('added = 1')
    expect(spellings(project, 'components')).toEqual(['Components'])
  }, 30_000)

  it.each([
    { label: 'the repository root', opened: '', mixedIndex: false, sameDisk: true },
    { label: 'the repository root with runs on another disk', opened: '', mixedIndex: false, sameDisk: false },
    { label: 'a repository that records both spellings', opened: '', mixedIndex: true, sameDisk: true },
    { label: 'both spellings with runs on another disk', opened: '', mixedIndex: true, sameDisk: false },
    { label: 'the renamed folder itself', opened: 'Components', mixedIndex: false, sameDisk: true },
    { label: 'the renamed folder with runs on another disk', opened: 'Components', mixedIndex: false, sameDisk: false }
  ])('matches a renamed folder with a deleted file when opening $label', ({ opened, mixedIndex, sameDisk }) => {
    const root = newRoot()
    const runsDir = sameDisk ? join(root, 'runs') : mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    roots.push(runsDir)
    const project = newProject(root, {
      'components/Button.tsx': 'export const button = 1\n',
      'components/Old.tsx': 'export const old = 1\n'
    })
    if (mixedIndex) {
      const blob = git(project, ['rev-parse', ':components/Button.tsx'])
      git(project, ['update-index', '--force-remove', 'components/Button.tsx'])
      git(project, [
        '-c',
        'core.ignoreCase=false',
        'update-index',
        '--add',
        '--cacheinfo',
        `100644,${blob},Components/Button.tsx`
      ])
      expect(git(project, ['ls-files'])).toContain('Components/Button.tsx')
      expect(git(project, ['ls-files'])).toContain('components/Old.tsx')
      git(project, ['commit', '-m', 'both spellings'])
    }
    renameSync(join(project, 'components'), join(project, 'renaming'))
    renameSync(join(project, 'renaming'), join(project, 'Components'))
    rmSync(join(project, 'Components/Old.tsx'))
    const openRoot = join(project, opened)
    const { host, id, cwd } = startRun(openRoot, runsDir)
    const tree = opened ? join(cwd, '..') : cwd
    expect(spellings(tree, 'components')).toEqual(['Components'])
    expect(readdirSync(join(tree, 'Components'))).toEqual(['Button.tsx'])
    writeFileSync(join(tree, 'Components/Button.tsx'), 'export const button = 2\n')
    expect(host.stop(id).ok).toBe(true)
    expect(host.accept(id, openRoot)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(project, 'Components/Button.tsx'), 'utf8')).toContain('button = 2')
    expect(existsSync(join(project, 'Components/Old.tsx'))).toBe(false)
  }, 30_000)

  it('accepts a case rename when the runs disk keeps both spellings', () => {
    const root = newRoot()
    const project = newProject(root, { 'Button.tsx': 'export function Button() { return null }\n' })
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    roots.push(runsDir)
    const { host, id, cwd } = startRun(project, runsDir)
    const original = readFileSync(join(cwd, 'Button.tsx'), 'utf8')
    rmSync(join(cwd, 'Button.tsx'))
    writeFileSync(join(cwd, 'button.tsx'), original)
    expect(host.stop(id).ok).toBe(true)
    expect(host.accept(id, project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(project, 'button.tsx'), 'utf8')).toBe(original)
    expect(spellings(project, 'button.tsx')).toEqual(['button.tsx'])
  }, 30_000)

  it('keeps the new spelling and the edits when someone else renamed the file', () => {
    const root = newRoot()
    const project = newProject(root, { 'Button.tsx': 'one\ntwo\nthree\n' })
    const { host, id, cwd } = startRun(project, join(root, 'runs'))
    writeFileSync(join(cwd, 'Button.tsx'), 'ONE\ntwo\nthree\n')
    expect(host.stop(id).ok).toBe(true)
    rmSync(join(project, 'Button.tsx'))
    writeFileSync(join(project, 'button.tsx'), 'one\ntwo\nTHREE\n')
    expect(host.accept(id, project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(project, 'button.tsx'), 'utf8')).toBe('ONE\ntwo\nTHREE\n')
    expect(spellings(project, 'button.tsx')).toEqual(['button.tsx'])
  }, 30_000)

  it('does not write into node_modules through another spelling', () => {
    const root = newRoot()
    const project = newProject(root, { 'a.txt': 'start\n' })
    mkdirSync(join(project, 'node_modules/next'), { recursive: true })
    writeFileSync(join(project, 'node_modules/next/index.js'), 'installed\n')
    // The isolated copy has no node_modules of its own, so this also works when it is on the same disk.
    const { host, id, cwd } = startRun(project, join(root, 'runs'))
    writeFileSync(join(cwd, 'a.txt'), 'agent\n')
    mkdirSync(join(cwd, 'Node_Modules/next'), { recursive: true })
    writeFileSync(join(cwd, 'Node_Modules/next/index.js'), 'planted\n')
    expect(host.stop(id).ok).toBe(true)
    const accepted = host.accept(id, project)
    expect(accepted.ok ? '' : accepted.error).toContain('it would change node_modules in the open project')
    expect(readFileSync(join(project, 'node_modules/next/index.js'), 'utf8')).toBe('installed\n')
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('start\n')
  }, 30_000)

  // The isolated copy can hold a second spelling only when its own disk tells case apart, as with WSL and a Windows drive.
  const runsKeepBothSpellings = realpathSync(tmpdir()) !== base

  it.runIf(runsKeepBothSpellings).each([
    { label: 'two new files', files: ['Button.tsx', 'button.tsx'], renamed: 'other.tsx' },
    { label: 'two new files in new folders', files: ['New/Button.tsx', 'new/button.tsx'], renamed: 'new/other.tsx' },
    { label: 'a file and a folder', files: ['Button', 'button/index.tsx'], renamed: 'other/index.tsx' }
  ])('changes nothing when $label differ only in case', ({ files: [first = '', second = ''], renamed }) => {
    const root = newRoot()
    const project = newProject(root, {})
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    roots.push(runsDir)
    const { host, id, cwd } = startRun(project, runsDir)
    const write = (path: string): void => {
      mkdirSync(join(cwd, path, '..'), { recursive: true })
      writeFileSync(join(cwd, path), `${path}\n`)
    }
    for (const path of [first, second, 'lib/api.ts']) {
      write(path)
    }
    const before = readdirSync(project)
    expect(host.stop(id).ok).toBe(true)
    const refused = host.accept(id, project)
    expect(refused.ok ? '' : refused.error).toContain('this disk cannot keep it next to')
    expect(refused.ok ? '' : refused.error).toContain('The open project is unchanged.')
    expect(readdirSync(project)).toEqual(before)

    // Nothing was planned yet, so a rename in the isolated copy solves it.
    rmSync(join(cwd, second))
    write(renamed)
    expect(host.stop(id).ok).toBe(true)
    expect(host.accept(id, project)).toMatchObject({ ok: true, run: null })
    for (const path of [first, renamed, 'lib/api.ts']) {
      expect(readFileSync(join(project, path), 'utf8')).toBe(`${path}\n`)
    }
  }, 30_000)

  // Each spelling has its own test, because every review and Accept on a Windows drive takes seconds on a busy computer.
  it.runIf(runsKeepBothSpellings).for([
    { planted: '.GIT/hooks/planted' },
    { planted: '.Git/config' },
    { planted: 'Node_Modules/planted.js' },
    { planted: 'GIT~1/hooks/planted' }
  ])('does not write into tool folders through $planted', { timeout: 30_000 }, ({ planted }, { skip }) => {
    const root = newRoot()
    const project = newProject(root, { 'a.txt': 'start\n' })
    mkdirSync(join(project, 'node_modules'))
    const folder = planted.split('/')[0] ?? ''
    // Short names such as GIT~1 exist on some Windows disks only.
    skip(folder === 'GIT~1' && !existsSync(join(project, folder)), 'this disk has no short names')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    roots.push(runsDir)
    const { host, id, cwd } = startRun(project, runsDir)
    writeFileSync(join(cwd, 'a.txt'), 'agent\n')
    mkdirSync(join(cwd, planted, '..'), { recursive: true })
    writeFileSync(join(cwd, planted), 'planted\n')
    expect(host.stop(id).ok).toBe(true)
    const accepted = host.accept(id, project)
    expect(accepted.ok ? '' : accepted.error).toMatch(/it would change \S+ in the open project/)
    rmSync(join(cwd, folder), { recursive: true })
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('start\n')
    expect(readFileSync(join(project, '.git/config'), 'utf8')).not.toContain('planted')
    expect(existsSync(join(project, '.git/hooks/planted'))).toBe(false)
    expect(readdirSync(join(project, 'node_modules'))).toEqual([])
    expect(host.stop(id).ok).toBe(true)
    expect(host.accept(id, project)).toMatchObject({ ok: true, run: null })
  })
})
