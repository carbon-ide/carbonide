import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { DiffScope } from '../shared/workspace'
import { canCreateSymlink, git, initGitProject } from './agent-runs.fixtures'
import { createCheckpoints, endOf } from './checkpoints'
import { openCheckpoints } from './checkpoints.fixtures'
import { readDiff, readHistory } from './run-diffs'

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

/** The kind and the path of each change in one comparison. */
function changesIn({ workspace, checkpoints }: ReturnType<typeof openCheckpoints>, scope: DiffScope): string[] {
  const diff = readDiff(workspace(), checkpoints, scope)
  return diff.ok ? diff.files.map(({ path, status }) => `${status} ${path}`) : [diff.error]
}

function commitFiles(project: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(project, path, '..'), { recursive: true })
    writeFileSync(join(project, path), text)
  }
  git(project, ['add', '.'])
  git(project, ['commit', '--quiet', '-m', 'files'])
}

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
    expect(changesIn(opened, { type: 'uncommitted' })).toEqual(['added .gitignore', 'deleted data/old.json'])

    // The next turn starts without them, and that is no change either.
    expect(checkpoints.save(workspace(), 'second')).toEqual({ ok: true })
    expect(changesIn(opened, { type: 'turn', checkpointId: 'second' })).toEqual([])
  })
})

describe('the changes since a commit', () => {
  it('do not have a file that was committed with CRLF', () => {
    const project = initGitProject('one')
    git(project, ['config', 'core.autocrlf', 'false'])
    commitFiles(project, { 'run.bat': 'a\r\nb\r\n' })
    git(project, ['config', 'core.autocrlf', 'true'])
    const opened = openCheckpoints(project)
    expect(changesIn(opened, { type: 'uncommitted' })).toEqual([])
    appendFileSync(join(opened.cwd, 'run.bat'), 'c\r\n')
    expect(readDiff(opened.workspace(), opened.checkpoints, { type: 'uncommitted' })).toMatchObject({
      files: [{ path: 'run.bat', added: 1, removed: 0 }]
    })
  })

  it.skipIf(process.platform === 'win32')('have permissions only when the repository keeps them', () => {
    const project = initGitProject('one')
    const opened = openCheckpoints(project)
    chmodSync(join(opened.cwd, 'package.json'), 0o777)
    expect(changesIn(opened, { type: 'uncommitted' })).toEqual(['edited package.json'])
    git(project, ['config', 'core.fileMode', 'false'])
    expect(changesIn(opened, { type: 'uncommitted' })).toEqual([])
  })

  it('do not have the files that a sparse checkout leaves out', () => {
    const project = initGitProject('one')
    git(project, ['branch', '-M', 'main'])
    commitFiles(project, { 'other/a.txt': 'a\n' })
    git(project, ['sparse-checkout', 'set', 'app'])
    expect(existsSync(join(project, 'other'))).toBe(false)
    const opened = openCheckpoints(project)
    expect(git(opened.cwd, ['status', '--porcelain'])).toBe('')
    writeFileSync(join(opened.cwd, 'app/page.tsx'), 'export default 1\n')
    for (const scope of [{ type: 'uncommitted' }, { type: 'branch', base: 'main' }] as const) {
      expect(changesIn(opened, scope)).toEqual(['edited app/page.tsx'])
    }
  })

  it('have a file outside a sparse checkout that the agent wrote', () => {
    const project = initGitProject('one')
    git(project, ['branch', '-M', 'main'])
    commitFiles(project, { 'other/a.txt': 'a\n', 'other/b.txt': 'b\n', 'other/c.txt': 'c\n', 'other/d.txt': 'd\n' })
    git(project, ['sparse-checkout', 'set', 'app'])
    const opened = openCheckpoints(project)
    mkdirSync(join(opened.cwd, 'other/c.txt'), { recursive: true })
    writeFileSync(join(opened.cwd, 'other/a.txt'), 'new\n')
    writeFileSync(join(opened.cwd, 'other/b.txt'), 'b\n')
    writeFileSync(join(opened.cwd, 'other/c.txt/inner.txt'), 'inner\n')
    // The file d.txt is still left out, and b.txt has the text of the commit.
    const expected = ['added other/c.txt/inner.txt', 'deleted other/c.txt', 'edited other/a.txt']
    for (const scope of [{ type: 'uncommitted' }, { type: 'branch', base: 'main' }] as const) {
      expect(changesIn(opened, scope).sort()).toEqual(expected)
    }
  })

  it.skipIf(!canCreateSymlink())('have a link only when it leads to another place', () => {
    const project = initGitProject('one')
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    symlinkSync('./package.json', join(project, 'dotted'))
    symlinkSync('dotted', join(project, 'chained'))
    symlinkSync('app/', join(project, 'folder'))
    symlinkSync(outside, join(project, 'outside'))
    symlinkSync('package.json', join(project, 'removed'))
    symlinkSync('package.json', join(project, 'moved'))
    git(project, ['add', '.'])
    git(project, ['commit', '--quiet', '-m', 'links'])
    const opened = openCheckpoints(project)
    expect(changesIn(opened, { type: 'uncommitted' })).toEqual([])
    rmSync(join(opened.cwd, 'removed'))
    rmSync(join(opened.cwd, 'moved'))
    symlinkSync('app/page.tsx', join(opened.cwd, 'moved'))
    expect(changesIn(opened, { type: 'uncommitted' })).toEqual(['edited moved', 'deleted removed'])
  })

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
    // A checkpoint keeps the bytes as they are, so the conversion is what makes the two equal.
    expect(checkpoints.tree(workspace())).not.toBe(git(project, ['rev-parse', 'HEAD^{tree}']))
    expect(readDiff(workspace(), checkpoints, { type: 'uncommitted' })).toEqual({ ok: true, files: [] })

    writeFileSync(join(cwd, 'app/page.tsx'), `${readFileSync(page, 'utf8')}// more\r\n`)
    expect(readDiff(workspace(), checkpoints, { type: 'uncommitted' })).toMatchObject({
      files: [{ path: 'app/page.tsx', added: 1, removed: 0 }]
    })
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
