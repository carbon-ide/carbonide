import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canCreateSymlink, git, initGitProject } from './agent-runs.fixtures'
import { changesIn, commitFiles, openCheckpoints } from './checkpoints.fixtures'
import type { Entries, Entry } from './run-entries'
import { asCommitted, findStartDifferences } from './start-differences'

type Opened = ReturnType<typeof openCheckpoints>

function projectWith(files: Record<string, string>): string {
  const project = initGitProject('one')
  git(project, ['branch', '-M', 'main'])
  commitFiles(project, files)
  return project
}

/** Both comparisons with a commit have the same files here, because the run starts at the end of the branch. */
function expectChanges(opened: Opened, expected: string[]): void {
  expect(changesIn(opened, { type: 'uncommitted' })).toEqual(expected)
  expect(changesIn(opened, { type: 'branch', base: 'main' })).toEqual(expected)
}

function openClean(project: string): Opened {
  expect(git(project, ['status', '--porcelain'])).toBe('')
  const opened = openCheckpoints(project)
  expectChanges(opened, [])
  return opened
}

/** True when the copy has other bytes than the commit, so the test proves something. */
function differsFromCommit({ workspace, checkpoints, cwd }: Opened): boolean {
  return checkpoints.tree(workspace()) !== git(cwd, ['rev-parse', 'HEAD^{tree}'])
}

describe('a file that git calls unchanged', () => {
  it.skipIf(process.platform === 'win32')('does not show for its permissions when git ignores them', () => {
    const project = projectWith({ 'tool.sh': 'a\n', 'other.sh': 'a\n' })
    git(project, ['config', 'core.fileMode', 'false'])
    chmodSync(join(project, 'tool.sh'), 0o755)
    const opened = openClean(project)
    chmodSync(join(opened.cwd, 'other.sh'), 0o755)
    expect(differsFromCommit(opened)).toBe(true)
    expectChanges(opened, [])
    writeFileSync(join(opened.cwd, 'other.sh'), 'b\n')
    expectChanges(opened, ['edited other.sh'])
  })

  it.each(['* text=auto', 'core.autocrlf'])('does not show when it was committed with CRLF before %s', (rule) => {
    const project = projectWith({ 'old.txt': 'a\r\nb\r\n', 'new.txt': 'a\nb\n' })
    if (rule.startsWith('*')) {
      writeFileSync(join(project, '.gitattributes'), `${rule}\n`)
      git(project, ['add', '.gitattributes'])
      git(project, ['commit', '--quiet', '-m', 'attributes'])
    } else {
      git(project, ['config', 'core.autocrlf', 'true'])
    }
    const opened = openClean(project)
    writeFileSync(join(opened.cwd, 'old.txt'), 'a\r\nb\r\nc\r\n')
    expectChanges(opened, ['edited old.txt'])
  })

  it('does not show with converted line endings when git calls it binary, and a broken binary file does', () => {
    const attributes = '*.dat text eol=crlf -diff\n'
    const project = projectWith({ '.gitattributes': attributes, 'same.dat': 'a\nb\n', 'icon.bin': '\0\n\r\n' })
    // Git writes the file again, now with the line endings of the attribute.
    rmSync(join(project, 'same.dat'))
    git(project, ['checkout', '--', 'same.dat'])
    const opened = openClean(project)
    expect(readFileSync(join(opened.cwd, 'same.dat'), 'utf8')).toBe('a\r\nb\r\n')
    writeFileSync(join(opened.cwd, 'icon.bin'), '\0\n\n')
    expectChanges(opened, ['edited icon.bin'])
  })

  it('does not show as deleted outside of a sparse checkout', () => {
    const project = projectWith({ 'docs/a.md': 'a\n', 'docs/b.md': 'b\n' })
    git(project, ['sparse-checkout', 'set', 'app'])
    expect(existsSync(join(project, 'docs'))).toBe(false)
    const opened = openClean(project)
    expect(existsSync(join(opened.cwd, 'docs'))).toBe(false)
    expect(differsFromCommit(opened)).toBe(true)
    mkdirSync(join(opened.cwd, 'docs'))
    writeFileSync(join(opened.cwd, 'docs/a.md'), 'other\n')
    expectChanges(opened, ['edited docs/a.md'])
    // A file in the place of the folder means that the ones in it are gone.
    rmSync(join(opened.cwd, 'docs'), { recursive: true })
    writeFileSync(join(opened.cwd, 'docs'), 'x\n')
    expectChanges(opened, ['added docs', 'deleted docs/a.md', 'deleted docs/b.md'])
  })

  it('shows as deleted when the run checked it out, committed it and deleted it', () => {
    const project = projectWith({ 'docs/a.md': 'a\n' })
    git(project, ['sparse-checkout', 'set', 'app'])
    const opened = openClean(project)
    // A new version of a file that is still left out, as a pull brings it in.
    writeFileSync(join(opened.runsDir, 'new.md'), 'b\n')
    const oid = git(opened.cwd, ['hash-object', '-w', join(opened.runsDir, 'new.md')])
    git(opened.cwd, ['update-index', '--cacheinfo', `100644,${oid},docs/a.md`])
    git(opened.cwd, ['update-index', '--skip-worktree', 'docs/a.md'])
    git(opened.cwd, ['commit', '--quiet', '-m', 'pulled'])
    expect(existsSync(join(opened.cwd, 'docs'))).toBe(false)
    expect(changesIn(opened, { type: 'uncommitted' })).toEqual([])

    git(opened.cwd, ['sparse-checkout', 'disable'])
    mkdirSync(join(opened.cwd, 'docs'), { recursive: true })
    writeFileSync(join(opened.cwd, 'docs/a.md'), 'c\n')
    git(opened.cwd, ['add', 'docs/a.md'])
    git(opened.cwd, ['commit', '--quiet', '-m', 'mine'])
    expect(changesIn(opened, { type: 'uncommitted' })).toEqual([])
    rmSync(join(opened.cwd, 'docs/a.md'))
    expectChanges(opened, ['deleted docs/a.md'])
  })

  it.runIf(canCreateSymlink())('does not show when it is a link that the copy writes another way', () => {
    const project = projectWith({ 'a.txt': 'a\n' })
    symlinkSync('./a.txt', join(project, 'link'))
    symlinkSync(join(project, 'a.txt'), join(project, 'full'))
    git(project, ['add', '.'])
    git(project, ['commit', '--quiet', '-m', 'links'])
    const opened = openClean(project)
    expect(differsFromCommit(opened)).toBe(true)
    expect(readlinkSync(join(opened.cwd, 'full'))).not.toBe(join(project, 'a.txt'))
    unlinkSync(join(opened.cwd, 'full'))
    symlinkSync('app/page.tsx', join(opened.cwd, 'full'))
    expectChanges(opened, ['edited full'])
  })

  it.runIf(canCreateSymlink())('does not show when it is a link that git writes as a plain file', () => {
    const project = projectWith({ 'a.txt': 'a\n' })
    symlinkSync('a.txt', join(project, 'link'))
    git(project, ['add', '.'])
    git(project, ['commit', '--quiet', '-m', 'link'])
    git(project, ['config', 'core.symlinks', 'false'])
    unlinkSync(join(project, 'link'))
    git(project, ['checkout', '--', 'link'])
    const opened = openClean(project)
    expect(lstatSync(join(opened.cwd, 'link')).isFile()).toBe(true)
    expect(differsFromCommit(opened)).toBe(true)
    writeFileSync(join(opened.cwd, 'link'), 'app')
    expectChanges(opened, ['edited link'])
  })

  it('shows again when the project had changes in it before the start', () => {
    const project = projectWith({ 'a.txt': 'a\n' })
    writeFileSync(join(project, 'a.txt'), 'mine\n')
    writeFileSync(join(project, 'new.txt'), 'mine\n')
    expectChanges(openCheckpoints(project), ['edited a.txt', 'added new.txt'])
  })
})

describe('an edit of the run shows', () => {
  it.each(['--assume-unchanged', '--skip-worktree'])('in a file that is marked with %s', (mark) => {
    const project = projectWith({ 'a.txt': 'a\n' })
    git(project, ['update-index', mark, 'a.txt'])
    // Git does not see this edit of the person, so it is not a change of the run.
    writeFileSync(join(project, 'a.txt'), 'local\n')
    const opened = openClean(project)
    expect(differsFromCommit(opened)).toBe(true)
    git(opened.cwd, ['update-index', mark, 'a.txt'])
    writeFileSync(join(opened.cwd, 'a.txt'), 'b\n')
    expect(git(opened.cwd, ['status', '--porcelain'])).toBe('')
    expectChanges(opened, ['edited a.txt'])
  })

  it('when it only changes the case of a name', () => {
    const project = projectWith({ 'readme.md': 'a\n' })
    git(project, ['config', 'core.ignoreCase', 'true'])
    const opened = openClean(project)
    renameSync(join(opened.cwd, 'readme.md'), join(opened.cwd, 'README.md'))
    expectChanges(opened, ['added README.md', 'deleted readme.md'])
  })

  it('next to a submodule with a merge conflict', () => {
    const project = projectWith({ 'a.txt': 'a\n' })
    const commits = ['one', 'two', 'three'].map((message) =>
      git(project, ['commit-tree', 'HEAD^{tree}', '-m', message])
    )
    mkdirSync(join(project, 'module'))
    git(project, ['update-index', '--add', '--cacheinfo', `160000,${commits[0]},module`])
    git(project, ['commit', '--quiet', '-m', 'module'])
    const opened = openClean(project)
    git(opened.cwd, ['checkout', '--quiet', '-b', 'mine'])
    git(opened.cwd, ['update-index', '--cacheinfo', `160000,${commits[1]},module`])
    git(opened.cwd, ['commit', '--quiet', '-m', 'mine'])
    git(opened.cwd, ['checkout', '--quiet', '-b', 'theirs', 'HEAD^'])
    git(opened.cwd, ['update-index', '--cacheinfo', `160000,${commits[2]},module`])
    git(opened.cwd, ['commit', '--quiet', '-m', 'theirs'])
    expect(() => git(opened.cwd, ['merge', 'mine'])).toThrow()
    expect(git(opened.cwd, ['ls-files', '--unmerged']).split('\n')).toHaveLength(3)
    writeFileSync(join(opened.cwd, 'a.txt'), 'b\n')
    expectChanges(opened, ['edited a.txt'])
  })

  it('next to a junction, which is not followed', () => {
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    writeFileSync(join(outside, 'secret.txt'), 'x\n')
    const opened = openClean(projectWith({ 'a.txt': 'a\n' }))
    symlinkSync(outside, join(opened.cwd, 'junction'), 'junction')
    writeFileSync(join(opened.cwd, 'a.txt'), 'b\n')
    for (const scope of [{ type: 'uncommitted' }, { type: 'branch', base: 'main' }] as const) {
      const changed = changesIn(opened, scope)
      expect(changed).toContain('edited a.txt')
      expect(changed.filter((line) => line.includes('secret'))).toEqual([])
    }
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('x\n')
  })
})

describe('the record of the start', () => {
  const entry = (oid: string): Entry => ({ mode: '100644', oid })
  const entries = (files: Record<string, string>): Entries =>
    new Map(Object.entries(files).map(([path, oid]) => [path, entry(oid)]))

  it('keeps both names of a file that the disk has by another case', () => {
    const commit = entries({ 'readme.md': '1', 'a.txt': '1' })
    const copy = entries({ 'README.md': '1', 'a.txt': '1' })
    const record = findStartDifferences(commit, copy, new Set())
    expect(asCommitted(copy, commit, record)).toEqual(commit)
    // An edit shows by both names. Without the old one, the file would look like a second one.
    const edited = entries({ 'README.md': '2', 'a.txt': '1' })
    expect(asCommitted(edited, commit, record)).toEqual(edited)
    const deleted = entries({ 'a.txt': '1' })
    expect(asCommitted(deleted, commit, record)).toEqual(deleted)
    // The commit has another version by now, and the file on the disk does not.
    expect(asCommitted(copy, entries({ 'readme.md': '2', 'a.txt': '1' }), record)).toEqual(copy)
  })

  it('leaves out what git lists as changed and what the commit has in another version now', () => {
    const commit = entries({ 'a.txt': '1', 'b.txt': '1' })
    const copy = entries({ 'a.txt': '2', 'b.txt': '2' })
    const record = findStartDifferences(commit, copy, new Set(['a.txt']))
    expect(record).toEqual([{ path: 'b.txt', copy: entry('2'), commit: entry('1') }])
    expect(asCommitted(copy, commit, record)).toEqual(entries({ 'a.txt': '2', 'b.txt': '1' }))
    expect(asCommitted(copy, entries({ 'b.txt': '3' }), record)).toEqual(copy)
  })
})
