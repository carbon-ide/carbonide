import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canCreateSymlink, git, initGitProject } from './agent-runs.fixtures'
import { createCheckpoints, endOf } from './checkpoints'
import { changesIn, commitFiles, openCheckpoints } from './checkpoints.fixtures'
import { readDiff, readHistory } from './run-diffs'
import { hashRegularFile } from './run-files'

describe('the changes of a turn', () => {
  it('stop at the next turn when the end of the turn was never saved', () => {
    const { cwd, workspace, checkpoints } = openCheckpoints(initGitProject('one'))
    const changed = (checkpointId: string): string[] => {
      const diff = readDiff(workspace(), checkpoints, { type: 'turn', checkpointId })
      return diff.ok ? diff.files.map(({ path }) => path) : [diff.error]
    }
    checkpoints.save(workspace(), 'first')
    writeFileSync(join(cwd, 'one.txt'), '1\n')
    expect(changed('first')).toEqual(['one.txt'])
    // After a restart, the next message goes on in the same run.
    const restarted = createCheckpoints()
    restarted.save(workspace(), 'second')
    writeFileSync(join(cwd, 'two.txt'), '2\n')
    restarted.save(workspace(), endOf('second'))
    restarted.save(workspace(), 'third')
    writeFileSync(join(cwd, 'three.txt'), '3\n')
    expect([changed('first'), changed('second'), changed('third')]).toEqual([['one.txt'], ['two.txt'], ['three.txt']])
  })
})

describe('the changes of one file since the run started', () => {
  it.each(['a git project', 'a folder without git'])('are what Accept takes in %s', (kind) => {
    const project = kind === 'a git project' ? initGitProject('one') : mkdtempSync(join(tmpdir(), 'carbonide-plain-'))
    writeFileSync(join(project, 'mine.txt'), 'mine\nstays\n')
    writeFileSync(join(project, 'gone.txt'), 'x\n')
    const { cwd, workspace, checkpoints } = openCheckpoints(project)
    writeFileSync(join(cwd, 'mine.txt'), 'theirs\nstays\n')
    rmSync(join(cwd, 'gone.txt'))
    writeFileSync(join(cwd, 'new.txt'), 'new\n')
    writeFileSync(join(cwd, 'empty.txt'), '')
    const diff = (path: string) => readDiff(workspace(), checkpoints, { type: 'run', path })
    // What the user had not committed is not a change of the run.
    const patch = '@@ -1,2 +1,2 @@\n-mine\n+theirs\n stays'
    expect(diff('mine.txt')).toEqual({
      ok: true,
      files: [{ path: 'mine.txt', status: 'edited', added: 1, removed: 1, patch, note: null }]
    })
    expect(diff('gone.txt')).toMatchObject({ files: [{ status: 'deleted', removed: 1 }] })
    expect(diff('new.txt')).toMatchObject({ files: [{ status: 'added', added: 1 }] })
    expect(diff('empty.txt')).toMatchObject({ files: [{ status: 'added', note: 'An empty file.' }] })
    expect(diff('never.txt')).toEqual({ ok: true, files: [] })
  })

  it('never come from outside the project', () => {
    const { workspace, checkpoints, runsDir } = openCheckpoints(initGitProject('one'))
    writeFileSync(join(runsDir, 'secret.txt'), 'secret\n')
    const depth = workspace().cwd.slice(runsDir.length + 1).split(/[\\/]/).length
    const path = `${'../'.repeat(depth)}secret.txt`
    expect(existsSync(join(workspace().cwd, path))).toBe(true)
    expect(JSON.stringify(readDiff(workspace(), checkpoints, { type: 'run', path }))).not.toContain('+secret')
  })
})

describe('a turn whose end could not be saved', () => {
  const turn = { type: 'turn', checkpointId: 'first' } as const

  /** A run after its first turn, and the lock that keeps git from writing the end of that turn. */
  function openTurn() {
    const project = initGitProject('one')
    const opened = openCheckpoints(project)
    const { id, cwd, workspace, checkpoints } = opened
    expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
    writeFileSync(join(cwd, 'mine.txt'), 'x\n')
    const lock = join(project, `.git/refs/carbonide/checkpoints/${id}/${endOf('first')}.lock`)
    return { ...opened, project, lock }
  }

  it('still ends where it did when git could not write the reference', () => {
    const opened = openTurn()
    const { cwd, workspace, checkpoints, lock } = opened
    writeFileSync(lock, '')
    expect(checkpoints.save(workspace(), endOf('first'))).toMatchObject({ ok: false })
    writeFileSync(join(cwd, 'later.txt'), 'x\n')
    expect(changesIn(opened, turn)).toEqual(['added mine.txt'])
    // The next message does not become its end, and neither does a restart.
    const restarted = { ...opened, checkpoints: createCheckpoints() }
    expect(restarted.checkpoints.save(workspace(), 'second')).toEqual({ ok: true })
    expect(changesIn(restarted, turn)).toEqual(['added mine.txt'])
    rmSync(lock)
    expect(changesIn(restarted, turn)).toEqual(['added mine.txt'])
    expect(checkpoints.commit(workspace(), endOf('first'))).not.toBeNull()
  })

  it('says so when nothing of the end could be saved', () => {
    const opened = openTurn()
    const { project, cwd, workspace, checkpoints } = opened
    git(project, ['config', 'hook.demo.event', 'post-index-change'])
    expect(checkpoints.save(workspace(), endOf('first'))).toMatchObject({ ok: false })
    git(project, ['config', '--remove-section', 'hook.demo'])
    writeFileSync(join(cwd, 'later.txt'), 'x\n')
    const lost = [expect.stringContaining('The end of this turn could not be saved')]
    expect(changesIn(opened, turn)).toEqual(lost)
    const restarted = { ...opened, checkpoints: createCheckpoints() }
    expect(restarted.checkpoints.save(workspace(), 'second')).toEqual({ ok: true })
    expect(changesIn(restarted, turn)).toEqual(lost)
  })

  it.each(['the reference', 'the files'])('is not one without changes after its edits are undone (%s)', (unsaved) => {
    const { project, cwd, workspace, checkpoints, lock } = openTurn()
    if (unsaved === 'the reference') {
      writeFileSync(lock, '')
    } else {
      git(project, ['config', 'hook.demo.event', 'post-index-change'])
    }
    expect(checkpoints.save(workspace(), endOf('first'))).toMatchObject({ ok: false })
    if (unsaved === 'the files') {
      git(project, ['config', '--remove-section', 'hook.demo'])
    }
    rmSync(join(cwd, 'mine.txt'))
    expect(checkpoints.save(workspace(), 'second')).toEqual({ ok: true })
    // The second turn has no end yet, and its files are the ones it started with.
    expect(checkpoints.sameAsNow(workspace()).ids).toEqual(['second'])
  })
})

describe('a turn without changes', () => {
  // Windows keeps only whether a file can be written.
  it.skipIf(process.platform === 'win32')('is not one that started with other permissions', () => {
    const { cwd, workspace, checkpoints } = openCheckpoints(initGitProject('one'))
    const page = join(cwd, 'app/page.tsx')
    chmodSync(page, 0o600)
    expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
    chmodSync(page, 0o644)
    expect(checkpoints.save(workspace(), endOf('first'))).toEqual({ ok: true })
    expect(checkpoints.save(workspace(), 'second')).toEqual({ ok: true })
    expect(checkpoints.save(workspace(), endOf('second'))).toEqual({ ok: true })
    // Git has the same tree for both turns.
    const turns = checkpoints.sameAsNow(workspace())
    expect(turns.ids).toEqual(['second'])
    chmodSync(page, 0o600)
    expect(checkpoints.sameAsNow(workspace()).ids).toEqual(['first'])
    expect(() => checkpoints.repeat(workspace(), turns)).toThrow('not the ones')
    chmodSync(page, 0o644)
    expect(() => checkpoints.repeat(workspace(), turns)).not.toThrow()
  })
})

describe('a new rule that ignores files', () => {
  it('does not make the ones that are still there look deleted', () => {
    const project = initGitProject('one')
    commitFiles(project, { 'data/seed.json': '{}\n', 'data/old.json': '{}\n' })
    mkdirSync(join(project, 'coverage'))
    writeFileSync(join(project, 'coverage/index.html'), 'x\n')
    writeFileSync(join(project, 'coverage/gone.html'), 'x\n')
    const opened = openCheckpoints(project)
    const { cwd, workspace, checkpoints } = opened
    expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
    writeFileSync(join(cwd, '.gitignore'), 'coverage/\ndata/\n')
    rmSync(join(cwd, 'data/old.json'))
    rmSync(join(cwd, 'coverage/gone.html'))
    const turn = { type: 'turn', checkpointId: 'first' } as const
    const expected = ['added .gitignore', 'deleted coverage/gone.html', 'deleted data/old.json']
    expect(changesIn(opened, turn)).toEqual(expected)
    expect(checkpoints.save(workspace(), endOf('first'))).toEqual({ ok: true })
    expect(changesIn(opened, turn)).toEqual(expected)

    // The next turn starts without them, and that is no change either.
    expect(checkpoints.save(workspace(), 'second')).toEqual({ ok: true })
    expect(changesIn(opened, { type: 'turn', checkpointId: 'second' })).toEqual([])
  })

  it('does not make them look deleted in turns whose end was never saved', () => {
    const project = initGitProject('one')
    const opened = openCheckpoints(project)
    const { cwd, workspace, checkpoints } = opened
    const write = (path: string): void => {
      mkdirSync(join(cwd, path, '..'), { recursive: true })
      writeFileSync(join(cwd, path), 'x\n')
    }
    write('data/seed.json')
    expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
    writeFileSync(join(cwd, '.gitignore'), 'data/\n')
    // After a restart, the next message goes on in the same run.
    expect(createCheckpoints().save(workspace(), 'second')).toEqual({ ok: true })
    write('later.txt')
    expect(checkpoints.commit(workspace(), endOf('first'))).not.toBeNull()
    expect(changesIn(opened, { type: 'turn', checkpointId: 'first' })).toEqual(['added .gitignore'])
    expect(changesIn(opened, { type: 'turn', checkpointId: 'second' })).toEqual(['added later.txt'])
  })
})

describe('the changes since a commit', () => {
  it('leave what the agent staged as it is', () => {
    const opened = openCheckpoints(initGitProject('one'))
    writeFileSync(join(opened.cwd, 'staged.txt'), 'staged\n')
    git(opened.cwd, ['add', 'staged.txt'])
    writeFileSync(join(opened.cwd, 'staged.txt'), 'later\n')
    writeFileSync(join(opened.cwd, 'new.txt'), 'new\n')
    const before = git(opened.cwd, ['status', '--porcelain'])
    expect(changesIn(opened, { type: 'uncommitted' })).toEqual(['added new.txt', 'added staged.txt'])
    expect(git(opened.cwd, ['status', '--porcelain'])).toBe(before)
  })

  it.each([
    ['core.autocrlf', null],
    ['.gitattributes', '*.tsx text eol=crlf\n']
  ])('do not have files that differ only by the line endings of %s', (_name, attributes) => {
    const project = initGitProject('one')
    if (attributes) {
      writeFileSync(join(project, '.gitattributes'), attributes)
      git(project, ['add', '.'])
      git(project, ['commit', '--quiet', '-m', 'attributes'])
    } else {
      git(project, ['config', 'core.autocrlf', 'true'])
    }
    const page = join(project, 'app/page.tsx')
    writeFileSync(page, readFileSync(page, 'utf8').replaceAll('\n', '\r\n'))

    const { cwd, workspace, checkpoints } = openCheckpoints(project)
    expect(readFileSync(join(cwd, 'app/page.tsx'), 'utf8')).toContain('\r\n')
    // The tree has the bytes as they are, so only the comparison makes the two equal.
    expect(checkpoints.tree(workspace())).not.toBe(git(project, ['rev-parse', 'HEAD^{tree}']))
    expect(readDiff(workspace(), checkpoints, { type: 'uncommitted' })).toEqual({ ok: true, files: [] })

    writeFileSync(join(cwd, 'app/page.tsx'), `${readFileSync(page, 'utf8')}// more\r\n`)
    expect(readDiff(workspace(), checkpoints, { type: 'uncommitted' })).toMatchObject({
      files: [{ path: 'app/page.tsx', added: 1, removed: 0 }]
    })
  })

  it('start at the branch and not at a tag with the same name', () => {
    const project = initGitProject('one')
    git(project, ['branch', '-M', 'main'])
    git(project, ['tag', 'main'])
    commitFiles(project, { 'on-main.txt': 'x\n' })
    const opened = openCheckpoints(project)
    writeFileSync(join(opened.cwd, 'new.txt'), 'x\n')
    expect(changesIn(opened, { type: 'branch', base: 'main' })).toEqual(['added new.txt'])
  })

  it('start at the branch that was picked when a remote has one with the same short name', () => {
    const project = initGitProject('one')
    git(project, ['branch', '-M', 'main'])
    git(project, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    commitFiles(project, { 'later.txt': 'x\n' })
    git(project, ['update-ref', 'refs/heads/origin/main', 'HEAD'])
    const opened = openCheckpoints(project)
    const history = readHistory(opened.workspace())
    const names = ['refs/heads/origin/main', 'refs/remotes/origin/main']
    expect(history).toMatchObject({ bases: expect.arrayContaining(['main', ...names]), base: names[1] })
    expect(changesIn(opened, { type: 'branch', base: names[0] })).toEqual([])
    expect(changesIn(opened, { type: 'branch', base: names[1] })).toEqual(['added later.txt'])
    expect(changesIn(opened, { type: 'branch' })).toEqual(['added later.txt'])

    // The short name of this branch is the full name of another one.
    git(project, ['update-ref', 'refs/heads/refs/heads/origin/main', 'HEAD^'])
    const more = readHistory(opened.workspace())
    expect(more).toMatchObject({ bases: expect.arrayContaining([...names, 'refs/heads/refs/heads/origin/main']) })
    expect(changesIn(opened, { type: 'branch', base: names[0] })).toEqual([])
  })

  it('have the files where only the newline at the end changed', () => {
    const project = initGitProject('one')
    git(project, ['branch', '-M', 'main'])
    commitFiles(project, { 'cut.txt': 'a\nb\n', 'grown.txt': 'a\nb', 'tool.sh': 'a\nb', 'windows.txt': 'a\nb\n' })
    const opened = openCheckpoints(project)
    writeFileSync(join(opened.cwd, 'cut.txt'), 'a\nb')
    writeFileSync(join(opened.cwd, 'grown.txt'), 'a\nb\n')
    writeFileSync(join(opened.cwd, 'tool.sh'), 'a\nb\n')
    chmodSync(join(opened.cwd, 'tool.sh'), 0o755)
    writeFileSync(join(opened.cwd, 'windows.txt'), 'a\r\nb')
    for (const scope of [{ type: 'uncommitted' }, { type: 'branch', base: 'main' }] as const) {
      const diff = readDiff(opened.workspace(), opened.checkpoints, scope)
      const hunk = (end: string[]): string => ['@@ -1,2 +1,2 @@', ' a', ...end].join('\n')
      const noNewline = '\\ No newline at end of file'
      const grown = { added: 1, removed: 1, patch: hunk(['-b', noNewline, '+b']) }
      expect(diff.ok && diff.files).toMatchObject([
        { path: 'cut.txt', patch: hunk(['-b', '+b', noNewline]) },
        { path: 'grown.txt', ...grown },
        { path: 'tool.sh', ...grown },
        { path: 'windows.txt', patch: null, note: 'Only the newline at the end of the file changed.' }
      ])
    }
  })

  it('have the lines that moved when the newline at the end changed too', () => {
    const project = initGitProject('one')
    commitFiles(project, { 'moved.txt': 'a\nb\n' })
    const opened = openCheckpoints(project)
    writeFileSync(join(opened.cwd, 'moved.txt'), 'b\r\na')
    const diff = readDiff(opened.workspace(), opened.checkpoints, { type: 'uncommitted' })
    expect(diff.ok && diff.files).toMatchObject([{ path: 'moved.txt', added: 1, removed: 1, note: null }])
  })

  it('have the permissions that were committed when git ignores the ones on the disk', () => {
    const project = initGitProject('one')
    git(project, ['branch', '-M', 'main'])
    commitFiles(project, { 'tool.sh': 'a\n', 'other.sh': 'a\n' })
    git(project, ['config', 'core.fileMode', 'false'])
    const opened = openCheckpoints(project)
    git(opened.cwd, ['update-index', '--chmod=+x', 'tool.sh'])
    git(opened.cwd, ['commit', '--quiet', '-m', 'mode'])
    chmodSync(join(opened.cwd, 'other.sh'), 0o755)
    for (const mode of [0o644, 0o755]) {
      chmodSync(join(opened.cwd, 'tool.sh'), mode)
      expect(changesIn(opened, { type: 'uncommitted' })).toEqual([])
      const diff = readDiff(opened.workspace(), opened.checkpoints, { type: 'branch', base: 'main' })
      expect(diff.ok && diff.files).toMatchObject([{ path: 'tool.sh', note: 'Only the permissions changed.' }])
    }
  })

  it('leave out only the text that is too large', { timeout: 120_000 }, () => {
    const opened = openCheckpoints(initGitProject('one'))
    const megabyte = `${'x'.repeat(1023)}\n`.repeat(1024)
    // Git's output for the first one alone would be larger than what is read from it.
    writeFileSync(join(opened.cwd, 'huge.txt'), Buffer.alloc(260 * megabyte.length, megabyte))
    writeFileSync(join(opened.cwd, 'large-1.txt'), Buffer.alloc(40 * megabyte.length, megabyte))
    writeFileSync(join(opened.cwd, 'large-2.txt'), Buffer.alloc(40 * megabyte.length, megabyte))
    writeFileSync(join(opened.cwd, 'small.txt'), 'x\n')
    const diff = readDiff(opened.workspace(), opened.checkpoints, { type: 'uncommitted' })
    const tooLarge = { patch: null, note: 'This change is too large to show.' }
    expect(diff.ok && diff.files).toMatchObject([
      { path: 'huge.txt', ...tooLarge },
      { path: 'large-1.txt', ...tooLarge },
      { path: 'large-2.txt', ...tooLarge },
      { path: 'small.txt', patch: '@@ -0,0 +1 @@\n+x' }
    ])
  })

  it('show patches only up to a total length, and still count the lines of the other files', () => {
    const opened = openCheckpoints(initGitProject('one'))
    const names = Array.from({ length: 24 }, (_, index) => `file-${String(index).padStart(2, '0')}.txt`)
    for (const name of names) {
      writeFileSync(join(opened.cwd, name), `${'x'.repeat(899)}\n`.repeat(1000))
    }
    writeFileSync(join(opened.cwd, 'last.txt'), 'x\n')
    const diff = readDiff(opened.workspace(), opened.checkpoints, { type: 'uncommitted' })
    const files = diff.ok ? diff.files : []
    expect(files.map(({ path, added }) => [path, added])).toEqual([...names.map((name) => [name, 1000]), ['last.txt', 1]])
    // Each patch has a little more than 900,000 characters, and all of them together can have 20 million.
    expect(files.map(({ patch }) => patch !== null)).toEqual(files.map((_, index) => index < 22))
    expect(new Set(files.slice(22).map(({ note }) => note))).toEqual(
      new Set(['There are too many changes to show this one.'])
    )
  })

  it('do not have a change of only line endings, and the changes of the turn do', () => {
    const project = initGitProject('one')
    git(project, ['branch', '-M', 'main'])
    commitFiles(project, { 'data.csv': 'a\nb\n', 'tool.csv': 'a\nb\n' })
    const opened = openCheckpoints(project)
    const { cwd, workspace, checkpoints } = opened
    // With this pair, git refuses to convert a file with the line endings of `new.csv`.
    git(project, ['config', 'core.autocrlf', 'true'])
    git(project, ['config', 'core.safecrlf', 'true'])
    expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
    writeFileSync(join(cwd, 'data.csv'), 'a\r\nb\r\n')
    writeFileSync(join(cwd, 'tool.csv'), 'a\r\nb\r\n')
    chmodSync(join(cwd, 'tool.csv'), 0o755)
    writeFileSync(join(cwd, 'new.csv'), 'a\n')
    // Windows does not keep whether a file can be run.
    const tool = process.platform === 'win32' ? [] : ['edited tool.csv']
    for (const scope of [{ type: 'uncommitted' }, { type: 'branch', base: 'main' }] as const) {
      expect(changesIn(opened, scope)).toEqual(['added new.csv', ...tool])
    }
    const turn = { type: 'turn', checkpointId: 'first' } as const
    expect(changesIn(opened, turn)).toEqual(['edited data.csv', 'added new.csv', 'edited tool.csv'])
  })

  it.skipIf(process.platform === 'win32')('never run a filter that the project got after the start', () => {
    const project = initGitProject('one')
    git(project, ['branch', '-M', 'main'])
    const opened = openCheckpoints(project)
    const ran = join(mkdtempSync(join(tmpdir(), 'carbonide-filter-')), 'ran')
    git(opened.cwd, ['config', 'filter.fmt.clean', `echo run >> '${ran}'; cat`])
    writeFileSync(join(opened.cwd, '.gitattributes'), '* filter=fmt\n')
    for (const scope of [{ type: 'uncommitted' }, { type: 'branch', base: 'main' }] as const) {
      expect(changesIn(opened, scope)).toEqual(['added .gitattributes'])
    }
    expect(opened.checkpoints.save(opened.workspace(), 'first')).toEqual({ ok: true })
    expect(existsSync(ran)).toBe(false)
    // Git does run the filter for a plain command, so the test proves something.
    git(opened.cwd, ['hash-object', 'app/page.tsx'])
    expect(existsSync(ran)).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('say that only the permissions of a large git-lfs file changed', () => {
    const project = initGitProject('one')
    const content = Buffer.alloc(65 * 1024 * 1024, 'x')
    const hash = createHash('sha256').update(content).digest('hex')
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${hash}\nsize ${content.length}\n`
    writeFileSync(join(project, '.gitattributes'), '*.bin filter=lfs -text\n')
    writeFileSync(join(project, 'large.bin'), pointer)
    // Without git-lfs, git commits the pointer as it is.
    const off = ['process=', 'clean=', 'smudge=', 'required=false'].flatMap((setting) => ['-c', `filter.lfs.${setting}`])
    git(project, [...off, 'add', '.'])
    git(project, [...off, 'commit', '--quiet', '-m', 'large'])
    const { cwd, workspace, checkpoints } = openCheckpoints(project)
    writeFileSync(join(cwd, 'large.bin'), content)
    chmodSync(join(cwd, 'large.bin'), 0o755)
    const diff = readDiff(workspace(), checkpoints, { type: 'uncommitted' })
    expect(diff.ok && diff.files).toMatchObject([{ path: 'large.bin', note: 'Only the permissions changed.' }])
  })

  it('have a downloaded git-lfs file only when its content or its permissions changed', () => {
    const project = initGitProject('one')
    git(project, ['branch', '-M', 'main'])
    writeFileSync(join(project, '.gitattributes'), '*.png filter=lfs diff=lfs merge=lfs -text\n')
    const images = { 'same ü.png': 'real image\n', 'edited.png': 'another image\n', 'tool.png': 'a tool\n' }
    for (const [name, content] of Object.entries(images)) {
      const hash = createHash('sha256').update(content).digest('hex')
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${hash}\nsize ${content.length}\n`
      writeFileSync(join(project, name), pointer)
    }
    // Without git-lfs, git commits the pointers as they are.
    const noLfs = ['process', 'clean', 'smudge'].flatMap((key) => ['-c', `filter.lfs.${key}=`])
    const off = [...noLfs, '-c', 'filter.lfs.required=false']
    git(project, [...off, 'add', '.'])
    git(project, [...off, 'commit', '--quiet', '-m', 'images'])
    for (const [name, content] of Object.entries(images)) {
      writeFileSync(join(project, name), content)
    }

    const { cwd, workspace, checkpoints } = openCheckpoints(project)
    expect(readFileSync(join(cwd, 'same ü.png'), 'utf8')).toBe('real image\n')
    writeFileSync(join(cwd, 'edited.png'), 'a new image\n')
    writeFileSync(join(cwd, 'app/page.tsx'), 'export default 1\n')
    chmodSync(join(cwd, 'tool.png'), 0o755)
    // Windows does not keep whether a file can be run.
    const tool = process.platform === 'win32' ? [] : [['tool.png', 'Only the permissions changed.']]
    for (const scope of [{ type: 'uncommitted' }, { type: 'branch', base: 'main' }] as const) {
      const changed = readDiff(workspace(), checkpoints, scope)
      expect(changed.ok && changed.files.map(({ path, note }) => [path, note])).toEqual([
        ['app/page.tsx', null],
        ['edited.png', null],
        ...tool
      ])
    }
  })
})

// /dev/zero has no end, so a read of it would never return.
const canLinkToDevice = process.platform !== 'win32' && canCreateSymlink()
it.runIf(canLinkToDevice)('does not read what a link in the place of a git-lfs file leads to', () => {
  const project = initGitProject('one')
  commitFiles(project, { '.gitattributes': '*.png filter=lfs -text\n' })
  const content = 'real image\n'
  const hash = createHash('sha256').update(content).digest('hex')
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${hash}\nsize ${content.length}\n`
  writeFileSync(join(project, 'image.png'), pointer)
  writeFileSync(join(project, 'device.png'), pointer)
  const off = ['process', 'clean', 'smudge'].flatMap((key) => ['-c', `filter.lfs.${key}=`])
  git(project, [...off, '-c', 'filter.lfs.required=false', 'add', '.'])
  git(project, [...off, '-c', 'filter.lfs.required=false', 'commit', '--quiet', '-m', 'images'])
  const opened = openCheckpoints(project)
  const outside = join(mkdtempSync(join(tmpdir(), 'carbonide-outside-')), 'image.png')
  writeFileSync(outside, content)
  for (const [name, target] of [['image.png', outside], ['device.png', '/dev/zero']] as const) {
    rmSync(join(opened.cwd, name))
    symlinkSync(target, join(opened.cwd, name))
  }
  // The content behind the first link is the one of the pointer, and the link is still a change.
  expect(changesIn(opened, { type: 'uncommitted' })).toEqual(['edited device.png', 'edited image.png'])
  expect(hashRegularFile(outside)).toEqual({ hash, size: content.length })
  expect(hashRegularFile(join(opened.cwd, 'image.png'))).toBeNull()
  expect(hashRegularFile('/dev/zero')).toBeNull()
})

it('neither compares nor saves or restores while the project has a hook that was added after the start', () => {
  const project = initGitProject('one')
  git(project, ['branch', '-M', 'main'])
  const opened = openCheckpoints(project)
  const { cwd, workspace, checkpoints } = opened
  expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
  writeFileSync(join(cwd, 'new.txt'), 'x\n')
  git(project, ['config', 'hook.demo.event', 'post-index-change'])
  git(project, ['config', 'hook.demo.command', 'touch hook-ran'])
  const refused = expect.stringContaining('now defines a hook')
  const turn = { type: 'turn', checkpointId: 'first' } as const
  for (const scope of [turn, { type: 'uncommitted' }, { type: 'branch', base: 'main' }] as const) {
    expect(changesIn(opened, scope)).toEqual([refused])
  }
  expect(checkpoints.save(workspace(), 'second')).toEqual({ ok: false, error: refused })
  expect(checkpoints.restore(workspace(), 'first')).toEqual({ ok: false, error: refused })
  expect(existsSync(join(cwd, 'new.txt'))).toBe(true)

  git(project, ['config', '--remove-section', 'hook.demo'])
  expect(changesIn(opened, turn)).toEqual(['added new.txt'])
  expect(checkpoints.restore(workspace(), 'first')).toEqual({ ok: true })
  expect(existsSync(join(cwd, 'new.txt'))).toBe(false)
})

it('keeps the spaces at the end of the last patch', () => {
  const project = initGitProject('one')
  commitFiles(project, { 'last.txt': 'old\n\n' })
  const opened = openCheckpoints(project)
  writeFileSync(join(opened.cwd, 'last.txt'), 'new  \n\n')
  const diff = readDiff(opened.workspace(), opened.checkpoints, { type: 'uncommitted' })
  expect(diff.ok && diff.files[0]?.patch).toBe('@@ -1,2 +1,2 @@\n-old\n+new  \n ')
})

describe('the commits of a run', () => {
  it.skipIf(process.platform === 'win32')('are read without the program that the project names for signatures', () => {
    const project = initGitProject('one')
    const tools = mkdtempSync(join(tmpdir(), 'carbonide-program-'))
    const ran = join(tools, 'ran')
    const program = join(tools, 'program')
    const script = [
      '#!/bin/sh',
      `echo run >> '${ran}'`,
      'cat > /dev/null',
      "printf '\\n[GNUPG:] SIG_CREATED \\n' >&2",
      "echo '-----BEGIN PGP SIGNATURE-----'",
      "echo '-----END PGP SIGNATURE-----'"
    ]
    writeFileSync(program, `${script.join('\n')}\n`)
    chmodSync(program, 0o755)
    git(project, ['config', 'gpg.program', program])
    git(project, ['config', 'log.showSignature', 'true'])
    git(project, ['commit', '--quiet', '--allow-empty', '-S', '-m', 'Signed'])
    rmSync(ran)

    const history = readHistory(openCheckpoints(project).workspace())
    expect(history).toMatchObject({ ok: true, commits: [{ title: 'Signed' }, { title: 'init' }] })
    expect(history.ok && history.commits[0]?.id).toBe(git(project, ['rev-parse', 'HEAD']))
    expect(existsSync(ran)).toBe(false)
    // Git does run the program for a plain command, so the test proves something.
    git(project, ['log', '-1'])
    expect(existsSync(ran)).toBe(true)
  })
})
