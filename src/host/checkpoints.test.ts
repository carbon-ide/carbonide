import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canCreateSymlink, git, initGitProject, writeNextFiles } from './agent-runs.fixtures'
import { ignoresFolderPermissions, openCheckpoints } from './checkpoints.fixtures'

const PAGE = 'app/page.tsx'

/** A run of a project that has these files too. */
function openWith(files: Record<string, string> = {}) {
  const project = initGitProject('one')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(project, path, '..'), { recursive: true })
    writeFileSync(join(project, path), text)
  }
  git(project, ['add', '.'])
  git(project, ['commit', '--quiet', '--allow-empty', '-m', 'files'])
  const opened = openCheckpoints(project)
  const { cwd, workspace, checkpoints } = opened
  return {
    ...opened,
    project,
    save: (id: string) => expect(checkpoints.save(workspace(), id)).toEqual({ ok: true }),
    restore: (id: string) => checkpoints.restore(workspace(), id),
    write: (path: string, text: string) => writeFileSync(join(cwd, path), text),
    read: (path: string) => readFileSync(join(cwd, path), 'utf8'),
    has: (path: string) => existsSync(join(cwd, path)),
    /** What a restore left next to the isolated copy. */
    leftovers: () => readdirSync(workspace().runDir).filter((name) => /^(restore|unused)-/.test(name))
  }
}

describe('a restore', () => {
  it('removes newer files that only a newer rule ignores', () => {
    const { cwd, save, restore, write, read, has, workspace } = openWith({ '.gitignore': '.env\n' })
    save('before')
    appendFileSync(join(cwd, '.gitignore'), '/report/\n')
    mkdirSync(join(cwd, 'report/data'), { recursive: true })
    write('report/data/index.html', 'x\n')
    write('.env', 'KEY=1\n')
    expect(restore('before')).toEqual({ ok: true })
    expect(read('.gitignore')).toBe('.env\n')
    expect(has('report')).toBe(false)
    expect(read('.env')).toBe('KEY=1\n')
    expect(workspace().readTree().files.sort()).toEqual(['.gitignore', PAGE, 'package.json'])
  })

  it('keeps a file that the rules of the checkpoint ignored', () => {
    const { save, restore, write, read, has } = openWith({ '.gitignore': '.env.local\n' })
    write('.env.local', 'KEY=1\n')
    save('before')
    write('.gitignore', '')
    write('new.txt', 'x\n')
    expect(restore('before')).toEqual({ ok: true })
    expect(read('.gitignore')).toBe('.env.local\n')
    expect(read('.env.local')).toBe('KEY=1\n')
    expect(has('new.txt')).toBe(false)
  })

  it('keeps the rules inside a folder that the checkpoint ignored', () => {
    const { cwd, save, restore, write, read } = openWith({ '.gitignore': 'playground/\n' })
    mkdirSync(join(cwd, 'playground/deep'), { recursive: true })
    write('playground/.gitignore', '.env\n')
    write('playground/.env', 'KEY=1\n')
    write('playground/deep/.gitignore', 'x\n')
    save('before')
    write('.gitignore', '')
    expect(restore('before')).toEqual({ ok: true })
    expect(read('.gitignore')).toBe('playground/\n')
    expect([read('playground/.gitignore'), read('playground/deep/.gitignore')]).toEqual(['.env\n', 'x\n'])
    expect(read('playground/.env')).toBe('KEY=1\n')
  })

  it('keeps rules that only a nested rule of the checkpoint ignored', () => {
    const { cwd, save, restore, write, read } = openWith({ 'lib/.gitignore': 'local/\n' })
    mkdirSync(join(cwd, 'lib/local'))
    write('lib/local/.gitignore', '.env\n')
    save('before')
    rmSync(join(cwd, 'lib/.gitignore'))
    expect(restore('before')).toEqual({ ok: true })
    expect([read('lib/.gitignore'), read('lib/local/.gitignore')]).toEqual(['local/\n', '.env\n'])
  })

  it('removes a newer folder that newer rules ignore, with rules of its own on each level', () => {
    const { cwd, save, restore, write, has, workspace } = openWith({ '.gitignore': '.env\n' })
    save('before')
    write('.gitignore', '.env\n/demo/\n')
    mkdirSync(join(cwd, 'demo/deep/logs'), { recursive: true })
    write('demo/.gitignore', 'deep/\n')
    write('demo/deep/.gitignore', 'logs/\n')
    write('demo/deep/logs/a.log', 'x\n')
    expect(restore('before')).toEqual({ ok: true })
    expect(has('demo')).toBe(false)
    expect(workspace().readTree().files.sort()).toEqual(['.gitignore', PAGE, 'package.json'])
  })

  it('puts back a folder that became a file, also with rules of its own in it', () => {
    const { cwd, save, restore, write, read, leftovers } = openWith({ 'lib/.gitignore': 'x\n', 'lib/a.txt': 'a\n' })
    save('before')
    rmSync(join(cwd, 'lib'), { recursive: true })
    write('lib', 'a file\n')
    expect(restore('before')).toEqual({ ok: true })
    expect([read('lib/.gitignore'), read('lib/a.txt')]).toEqual(['x\n', 'a\n'])
    expect(leftovers()).toEqual([])
  })

  it.skipIf(!canCreateSymlink())('takes away a link in the place of a folder without a look behind it', () => {
    const { cwd, save, restore, read } = openWith({ 'docs/deep/guide.md': 'a\n' })
    save('before')
    rmSync(join(cwd, 'docs'), { recursive: true })
    // Any look behind this link fails, because it leads to itself.
    symlinkSync('docs', join(cwd, 'docs'))
    expect(restore('before')).toEqual({ ok: true })
    expect(read('docs/deep/guide.md')).toBe('a\n')
  })

  it.skipIf(!canCreateSymlink())('is refused when a parent folder became a link that git ignores', () => {
    const project = initGitProject('one')
    mkdirSync(join(project, 'docs'))
    writeFileSync(join(project, 'docs/guide.md'), 'a\n')
    git(project, ['add', '.'])
    git(project, ['commit', '--quiet', '-m', 'docs'])
    // The rule ignores the link, but not the file that git tracks already.
    writeFileSync(join(project, '.gitignore'), 'docs\n')
    git(project, ['add', '.'])
    git(project, ['commit', '--quiet', '-m', 'rule'])
    const { cwd, workspace, checkpoints } = openCheckpoints(project)
    expect(checkpoints.save(workspace(), 'before')).toEqual({ ok: true })
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    rmSync(join(cwd, 'docs'), { recursive: true })
    symlinkSync(outside, join(cwd, 'docs'))
    writeFileSync(join(cwd, PAGE), 'newer\n')
    expect(checkpoints.restore(workspace(), 'before')).toEqual({ ok: false, error: expect.stringContaining('docs') })
    expect(readlinkSync(join(cwd, 'docs'))).toBe(outside)
    expect(readFileSync(join(cwd, PAGE), 'utf8')).toBe('newer\n')

    unlinkSync(join(cwd, 'docs'))
    expect(checkpoints.restore(workspace(), 'before')).toEqual({ ok: true })
    expect(readFileSync(join(cwd, 'docs/guide.md'), 'utf8')).toBe('a\n')
  })

  it('puts back the exact bytes after the rules for line endings changed', () => {
    const { save, restore, write, read, cwd, workspace } = openWith({ '.gitattributes': '*.txt text eol=crlf\n', 'a.txt': 'a\n' })
    write('a.txt', 'a\r\n')
    save('first')
    write('.gitattributes', '*.txt -text\n')
    save('second')
    const stored = (id: string): string =>
      git(cwd, ['cat-file', '-s', `refs/carbonide/checkpoints/${workspace().id}/${id}:a.txt`])
    expect([stored('first'), stored('second')]).toEqual(['3', '3'])
    write('a.txt', 'b\n')
    expect(restore('second')).toEqual({ ok: true })
    expect(read('a.txt')).toBe('a\r\n')
  })

  it.skipIf(ignoresFolderPermissions)('changes nothing when one file cannot be written', () => {
    const files = { '.gitignore': '.env\n', 'a.txt': 'a\n', 'locked/b.txt': 'b\n', 'old/c.txt': 'c\n' }
    const { cwd, save, restore, write, read, has, leftovers } = openWith(files)
    save('before')
    write('.gitignore', '.env\nreport\n')
    write('report', 'x\n')
    write('a.txt', 'newer\n')
    chmodSync(join(cwd, 'a.txt'), 0o600)
    write('locked/b.txt', 'newer\n')
    rmSync(join(cwd, 'old'), { recursive: true })
    mkdirSync(join(cwd, 'new'))
    write('new/d.txt', 'd\n')
    chmodSync(join(cwd, 'locked'), 0o555)
    try {
      expect(restore('before')).toMatchObject({ ok: false, error: expect.stringContaining('could not be reverted') })
    } finally {
      chmodSync(join(cwd, 'locked'), 0o755)
    }
    expect(read('.gitignore')).toBe('.env\nreport\n')
    expect([read('report'), read('a.txt'), read('locked/b.txt'), read('new/d.txt')]).toEqual(['x\n', 'newer\n', 'newer\n', 'd\n'])
    expect(statSync(join(cwd, 'a.txt')).mode & 0o777).toBe(0o600)
    expect(has('old')).toBe(false)
    expect(leftovers()).toEqual([])

    expect(restore('before')).toEqual({ ok: true })
    expect([read('a.txt'), read('locked/b.txt'), read('old/c.txt')]).toEqual(['a\n', 'b\n', 'c\n'])
    expect([has('report'), has('new')]).toEqual([false, false])
  })

  it('mentions the free disk space when a large file cannot be copied', () => {
    const { cwd, project, workspace, save, restore, write, read, leftovers } = openWith()
    writeFileSync(join(cwd, 'large.bin'), randomBytes(17 * 1024 * 1024))
    save('before')
    write('large.bin', 'newer\n')
    // A test cannot fill the disk, but git also stops halfway when the end of the object is missing.
    const oid = git(cwd, ['rev-parse', `refs/carbonide/checkpoints/${workspace().id}/before:large.bin`])
    const object = join(project, '.git/objects', oid.slice(0, 2), oid.slice(2))
    chmodSync(object, 0o644)
    truncateSync(object, 1024 * 1024)
    expect(restore('before')).toEqual({ ok: false, error: expect.stringContaining('enough free space') })
    expect(read('large.bin')).toBe('newer\n')
    expect(leftovers()).toEqual([])
  })

  it('is refused when a file became a folder with an ignored file in it', () => {
    const { cwd, save, restore, write, read } = openWith({ '.gitignore': '.env\n', config: 'one\n' })
    save('before')
    rmSync(join(cwd, 'config'))
    mkdirSync(join(cwd, 'config/deep'), { recursive: true })
    write('config/deep/.env', 'KEY=1\n')
    write('config/new.txt', 'x\n')
    write(PAGE, 'newer\n')
    expect(restore('before')).toMatchObject({ ok: false, error: expect.stringContaining('config/deep/.env') })
    expect([read('config/deep/.env'), read('config/new.txt'), read(PAGE)]).toEqual(['KEY=1\n', 'x\n', 'newer\n'])

    rmSync(join(cwd, 'config/deep'), { recursive: true })
    expect(restore('before')).toEqual({ ok: true })
    expect(read('config')).toBe('one\n')
  })

  it('also puts back and deletes ignored files when the run works in a plain copy', () => {
    const project = mkdtempSync(join(tmpdir(), 'carbonide-no-git-'))
    writeNextFiles(project, 'one')
    writeFileSync(join(project, '.gitignore'), '.env.local\n*.log\n')
    writeFileSync(join(project, '.env.local'), 'KEY=1\n')
    const { cwd, workspace, checkpoints } = openCheckpoints(project)
    expect(workspace().isolation).toBe('copy')
    expect(checkpoints.save(workspace(), 'before')).toEqual({ ok: true })
    writeFileSync(join(cwd, '.env.local'), 'KEY=2\n')
    writeFileSync(join(cwd, 'new.log'), 'x\n')
    expect(checkpoints.restore(workspace(), 'before')).toEqual({ ok: true })
    expect(readFileSync(join(cwd, '.env.local'), 'utf8')).toBe('KEY=1\n')
    expect(existsSync(join(cwd, 'new.log'))).toBe(false)
  })

  it('leaves tool folders as they are when the run works in a plain copy', () => {
    const project = mkdtempSync(join(tmpdir(), 'carbonide-no-git-'))
    writeNextFiles(project, 'one')
    const { cwd, workspace, checkpoints } = openCheckpoints(project)
    expect(workspace().isolation).toBe('copy')
    expect(checkpoints.save(workspace(), 'before')).toEqual({ ok: true })
    mkdirSync(join(cwd, 'node_modules/some-lib'), { recursive: true })
    writeFileSync(join(cwd, 'node_modules/some-lib/index.js'), 'x\n')
    expect(checkpoints.restore(workspace(), 'before')).toEqual({ ok: true })
    expect(existsSync(join(cwd, 'node_modules/some-lib/index.js'))).toBe(true)
  })
})
