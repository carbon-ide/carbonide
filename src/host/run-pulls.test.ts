import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { git, initGitProject } from './agent-runs.fixtures'
import { endOf } from './checkpoints'
import { changesIn, commitFiles, openCheckpoints } from './checkpoints.fixtures'
import { readDiff } from './run-diffs'

const turn = { type: 'turn', checkpointId: 'first' } as const
const LINES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
const text = (changes: Record<number, string> = {}, end = '\n'): string =>
  LINES.map((line, index) => `${changes[index + 1] ?? line}${end}`).join('')

/** Leaves out every folder but one. The files at the top stay. */
function checkOutOnly(root: string, folder: string): void {
  // Git keeps a file that looks edited, and the copy of a run has newer files than its index says.
  git(root, ['status', '--porcelain'])
  git(root, ['sparse-checkout', 'init', '--cone'])
  git(root, ['sparse-checkout', 'set', folder])
}

/** A run at the start of its first turn, and another clone where someone else pushes from. */
function openPulls(settings: Record<string, string> = {}, files: Record<string, string> = {}, sparse?: string) {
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
  if (sparse) {
    checkOutOnly(project, sparse)
  }
  const opened = openCheckpoints(project)
  const { cwd, workspace, checkpoints } = opened
  if (sparse) {
    // Only newer versions of git do this themselves for a worktree of a sparse checkout.
    checkOutOnly(cwd, sparse)
  }
  expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
  return {
    ...opened,
    other,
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

  it('does not count as a change after a rename of the branch', () => {
    const run = openPulls()
    git(run.cwd, ['checkout', '--quiet', '-b', 'old-name'])
    run.push({ 'theirs.txt': 'x\n' })
    run.pull('--ff-only')
    git(run.cwd, ['branch', '-m', 'new-name'])
    // Git writes this entry with a capital, unlike its other steps.
    expect(git(run.cwd, ['reflog', '--format=%gs'])).toMatch(/^Branch: renamed /m)
    expect(run.changes()).toEqual([])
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
    "Merge branch 'side'",
    // These look like a step of git itself.
    'fix(reset): keep the settings',
    'docs: fast-forward',
    'fast-forward'
  ])('leaves the local merge "%s" of the agent in the list after a rebase that keeps merges', (message) => {
    const run = openPulls()
    git(run.cwd, ['checkout', '--quiet', '-b', 'side'])
    commitFiles(run.cwd, { 'side.txt': 'x\n' })
    git(run.cwd, ['checkout', '--quiet', '--detach', 'HEAD^'])
    commitFiles(run.cwd, { 'mine.txt': 'x\n' })
    git(run.cwd, ['merge', '--quiet', '-m', message, 'side'])
    run.push({ 'theirs.txt': 'x\n' })
    run.pull('--rebase=merges')
    // Git goes to the pulled commit a second time here, before it makes the commits of each side again.
    const reflog = git(run.cwd, ['reflog', '--format=%gs'])
    expect(reflog).toMatch(/^pull [^()]*\(reset\): /m)
    expect(reflog.split('\n')[0]).toMatch(/^pull /)
    expect(reflog.split('\n')[0]).toContain(`: ${message}`)
    expect(run.changes()).toEqual(['added mine.txt', 'added side.txt'])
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

  it('takes the earlier edits of a file along when the pull renames it', () => {
    const run = openPulls()
    commitFiles(run.cwd, { 'shared.txt': text({ 9: 'NINE' }) })
    expect(run.checkpoints.save(run.workspace(), 'second')).toEqual({ ok: true })
    const second = { type: 'turn', checkpointId: 'second' } as const
    git(run.other, ['mv', 'shared.txt', 'moved.txt'])
    run.push({ 'moved.txt': text({ 1: 'ONE' }) })
    run.pull('--no-rebase', '--no-edit')
    expect(readFileSync(join(run.cwd, 'moved.txt'), 'utf8')).toBe(text({ 1: 'ONE', 9: 'NINE' }))
    expect(changesIn(run, second)).toEqual([])
    // The agent takes the earlier edit back, so the file is as in the pulled commit.
    writeFileSync(join(run.cwd, 'moved.txt'), text({ 1: 'ONE' }))
    expect(changesIn(run, second)).toEqual(['edited moved.txt'])
  })

  it.each([
    ['no file', {}],
    ['a file', { 'docs/old.md': 'a\n' }]
  ])('does not count files outside of a sparse checkout that left out %s before', (_name, files) => {
    const run = openPulls({}, files, 'app')
    const edited = Object.fromEntries(Object.keys(files).map((path) => [path, 'b\n']))
    run.push({ ...edited, 'docs/new.md': 'x\n', 'app/theirs.txt': 'x\n' })
    run.pull('--ff-only')
    expect(existsSync(join(run.cwd, 'docs'))).toBe(false)
    expect(changesIn(run, { type: 'uncommitted' })).toEqual([])
    expect(changesIn(run, turn)).toEqual([])
    // One that was checked out is really gone.
    rmSync(join(run.cwd, 'app/theirs.txt'))
    expect(changesIn(run, { type: 'uncommitted' })).toEqual(['deleted app/theirs.txt'])
    expect(run.changes()).toEqual(['deleted app/theirs.txt'])
    // The sparse checkout of later does not say what the turn left out.
    git(run.cwd, ['sparse-checkout', 'disable'])
    expect(existsSync(join(run.cwd, 'docs/new.md'))).toBe(true)
    expect(changesIn(run, turn)).toEqual(['deleted app/theirs.txt'])
    rmSync(join(run.cwd, 'docs/new.md'))
    expect(changesIn(run, { type: 'uncommitted' })).toContain('deleted docs/new.md')
  })

  it('still counts a file from the start that the agent takes out of the checkout', () => {
    const run = openPulls({}, { 'docs/old.md': 'a\n' })
    checkOutOnly(run.cwd, 'app')
    expect(existsSync(join(run.cwd, 'docs'))).toBe(false)
    expect(changesIn(run, { type: 'uncommitted' })).toEqual(['deleted docs/old.md'])
    expect(run.changes()).toEqual(['deleted docs/old.md'])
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

  it.skipIf(process.platform === 'win32')('counts neither with permissions that only one side changed', () => {
    const run = openPulls({}, { 'theirs.sh': text(), 'mine.sh': text() })
    chmodSync(join(run.cwd, 'mine.sh'), 0o755)
    commitFiles(run.cwd, { 'theirs.sh': text({ 9: 'NINE' }) })
    expect(git(run.cwd, ['ls-tree', 'HEAD', 'mine.sh'])).toContain('100755')
    expect(run.checkpoints.save(run.workspace(), 'second')).toEqual({ ok: true })
    chmodSync(join(run.other, 'theirs.sh'), 0o755)
    run.push({ 'theirs.sh': text({ 1: 'ONE' }), 'mine.sh': text({ 1: 'ONE' }) })
    run.pull('--no-rebase', '--no-edit')
    expect(changesIn(run, { type: 'turn', checkpointId: 'second' })).toEqual([])
  })

  it('does not count permissions on the disk that git ignores', () => {
    const run = openPulls({ 'core.fileMode': 'false' })
    run.push({ 'shared.txt': text({ 1: 'ONE' }) })
    run.pull('--ff-only')
    chmodSync(join(run.cwd, 'shared.txt'), 0o755)
    expect(run.changes()).toEqual([])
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

  describe('with git-lfs files', () => {
    const pointerOf = (content: string): string => {
      const hash = createHash('sha256').update(content).digest('hex')
      return `version https://git-lfs.github.com/spec/v1\noid sha256:${hash}\nsize ${content.length}\n`
    }
    /** The tests do without git-lfs, so git commits and checks out the pointers as they are. */
    function openLfs(files: Record<string, string> = {}) {
      for (const [index, setting] of ['process=', 'clean=', 'smudge=', 'required=false'].entries()) {
        const [key, value] = setting.split('=') as [string, string]
        vi.stubEnv(`GIT_CONFIG_KEY_${index}`, `filter.lfs.${key}`)
        vi.stubEnv(`GIT_CONFIG_VALUE_${index}`, value)
      }
      vi.stubEnv('GIT_CONFIG_COUNT', '4')
      return openPulls({}, { '.gitattributes': '*.png filter=lfs -text\n', ...files })
    }
    afterEach(() => vi.unstubAllEnvs())

    it('does not count the ones that were only downloaded', () => {
      const run = openLfs({ 'logo.png': pointerOf('old\n') })
      // The second one is too large to be read at once.
      const images = { 'logo.png': 'new\n', 'large.png': 'x'.repeat(17 * 1024 * 1024), 'edited.png': 'theirs\n' }
      run.push(Object.fromEntries(Object.entries(images).map(([path, content]) => [path, pointerOf(content)])))
      run.pull('--ff-only')
      for (const [path, content] of Object.entries(images)) {
        writeFileSync(join(run.cwd, path), content)
      }
      writeFileSync(join(run.cwd, 'edited.png'), 'mine\n')
      expect(run.changes()).toEqual(['edited edited.png'])
      // A later edit does not belong to the turn that ended.
      writeFileSync(join(run.cwd, 'logo.png'), 'later\n')
      expect(changesIn(run, turn)).toEqual(['edited edited.png'])
      // Neither does a later change of the git-lfs rules.
      writeFileSync(join(run.cwd, '.gitattributes'), '')
      expect(changesIn(run, turn)).toEqual(['edited edited.png'])
    })

    it('does not count one that the pull takes out of git-lfs', () => {
      const run = openLfs({ 'logo.png': pointerOf('old\n') })
      writeFileSync(join(run.cwd, 'logo.png'), 'old\n')
      expect(run.checkpoints.save(run.workspace(), 'second')).toEqual({ ok: true })
      run.push({ '.gitattributes': '*.png -text\n', 'logo.png': 'new\n' })
      // Git without git-lfs takes the downloaded file for an edit and would refuse the pull.
      git(run.cwd, ['checkout', '--quiet', '--', 'logo.png'])
      run.pull('--ff-only')
      expect(readFileSync(join(run.cwd, 'logo.png'), 'utf8')).toBe('new\n')
      expect(changesIn(run, { type: 'turn', checkpointId: 'second' })).toEqual([])
    })

    it('does not count one that an earlier turn had pulled already', () => {
      const run = openLfs()
      run.push({ 'logo.png': pointerOf('first\n') })
      run.pull('--ff-only')
      writeFileSync(join(run.cwd, 'logo.png'), 'first\n')
      expect(run.changes()).toEqual([])
      expect(run.checkpoints.save(run.workspace(), 'second')).toEqual({ ok: true })
      run.push({ 'logo.png': pointerOf('second\n') })
      // Git without git-lfs takes the downloaded file for an edit and would refuse the pull.
      git(run.cwd, ['checkout', '--quiet', '--', 'logo.png'])
      run.pull('--ff-only')
      writeFileSync(join(run.cwd, 'logo.png'), 'second\n')
      expect(changesIn(run, { type: 'turn', checkpointId: 'second' })).toEqual([])
    })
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

  it('still has every branch of the agent that someone else merged', () => {
    const run = openPulls({}, { 'both.txt': 'x\n' })
    const start = git(run.cwd, ['rev-parse', 'HEAD'])
    const branches = {
      a: { 'a.txt': 'x\n', 'shared.txt': text({ 1: 'ONE' }), 'both.txt': 'a\n' },
      b: { 'b.txt': 'x\n', 'shared.txt': text({ 5: 'FIVE' }), 'both.txt': 'b\n' },
      c: { 'c.txt': 'x\n' }
    }
    for (const [name, files] of Object.entries(branches)) {
      git(run.cwd, ['checkout', '--quiet', '-b', name, start])
      commitFiles(run.cwd, files)
      git(run.cwd, ['push', '--quiet', 'origin', name])
    }
    git(run.other, ['fetch', '--quiet', 'origin'])
    git(run.other, ['merge', '--quiet', '--no-ff', '--no-edit', 'origin/a'])
    // The other person decides for one side where the two branches do not fit together.
    git(run.other, ['merge', '--quiet', '--no-edit', '-X', 'theirs', 'origin/b'])
    git(run.other, ['merge', '--quiet', '--no-edit', 'origin/c'])
    run.push({ 'theirs.txt': 'x\n', 'shared.txt': text({ 1: 'ONE', 5: 'FIVE', 9: 'NINE' }) })
    git(run.cwd, ['checkout', '--quiet', '--detach', start])
    run.pull('--ff-only')
    expect(run.changes()).toEqual(['added a.txt', 'added b.txt', 'edited both.txt', 'added c.txt', 'edited shared.txt'])
    const diff = readDiff(run.workspace(), run.checkpoints, turn)
    const patch = (diff.ok && diff.files.find(({ path }) => path === 'shared.txt')?.patch) || ''
    expect(patch.split('\n').filter((line) => /^[-+]/.test(line))).toEqual(['-one', '+ONE', '-five', '+FIVE'])
  })

  it('still has a commit of the agent that it pushed itself', () => {
    const run = openPulls()
    commitFiles(run.cwd, { 'mine.txt': 'x\n' })
    git(run.cwd, ['push', '--quiet', 'origin', 'HEAD:main'])
    git(run.cwd, ['fetch', '--quiet', 'origin'])
    expect(run.changes()).toEqual(['added mine.txt'])
  })
})
