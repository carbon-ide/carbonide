import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { projectRestrictions, rulePath } from './claude-rules'

/** A path that `lstatSync` reports as owned by another user. */
const foreign = vi.hoisted(() => ({ path: '' }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      const stat = actual.lstatSync(...args)
      return stat && args[0] === foreign.path ? Object.assign(stat, { uid: Number(stat.uid) + 1 }) : stat
    }) as typeof actual.lstatSync
  }
})

function folder(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-rules-')))
}

function writeRules(root: string, file: string, permissions: Record<string, string[]>, prefix = ''): void {
  const path = join(root, '.claude', file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, prefix + JSON.stringify({ permissions }))
}

describe('rulePath', () => {
  it('starts at the filesystem root and escapes pattern characters', () => {
    expect(rulePath('/home/me/app', 'linux')).toBe('//home/me/app')
    expect(rulePath('/home/me/[app] *?', 'linux')).toBe('//home/me/\\[app\\] \\*\\?')
    expect(rulePath('/home/me/back\\slash', 'darwin')).toBe('//home/me/back\\\\slash')
  })

  it('turns a Windows path into the form Claude matches', () => {
    expect(rulePath('C:\\Users\\me\\app', 'win32')).toBe('//c/Users/me/app')
    expect(rulePath('d:\\work\\[app]', 'win32')).toBe('//d/work/\\[app\\]')
  })
})

describe('projectRestrictions', () => {
  afterEach(() => {
    foreign.path = ''
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('leaves out the local settings of a home folder or of a root that belongs to another user', () => {
    const root = folder()
    const cwd = join(root, 'runs/workspace')
    mkdirSync(join(root, '.git'))
    mkdirSync(cwd, { recursive: true })
    writeRules(root, 'settings.local.json', { deny: ['WebFetch'] })
    const applied = { rules: { deny: ['WebFetch'] }, unusable: [] }
    const none = { rules: {}, unusable: [] }
    expect(projectRestrictions(cwd, 'linux')).toEqual(applied)

    const home = join(folder(), 'home')
    symlinkSync(root, home)
    vi.stubEnv('HOME', home)
    expect(projectRestrictions(cwd, 'linux')).toEqual(none)
    // A session started in the home folder itself reads the file next to the shared one.
    expect(projectRestrictions(root, 'linux')).toEqual(applied)
    vi.unstubAllEnvs()

    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1)
    expect(projectRestrictions(cwd, 'linux')).toEqual(none)
  })

  it.each(['.', '.git', '.claude'])('leaves out the local settings when only %s belongs to another user', (entry) => {
    const root = folder()
    const cwd = join(root, 'runs/workspace')
    mkdirSync(join(root, '.git'))
    mkdirSync(cwd, { recursive: true })
    writeRules(root, 'settings.local.json', { deny: ['WebFetch'] })
    expect(projectRestrictions(cwd, 'linux').rules).toEqual({ deny: ['WebFetch'] })

    foreign.path = join(root, entry)
    expect(lstatSync(foreign.path).uid).not.toBe(process.getuid!())
    expect(projectRestrictions(cwd, 'linux')).toEqual({ rules: {}, unusable: [] })
  })

  it('reads a settings file that starts with a byte order mark', () => {
    const cwd = folder()
    writeRules(cwd, 'settings.json', { deny: ['Bash(git push *)'] }, '\uFEFF')
    expect(projectRestrictions(cwd)).toEqual({ rules: { deny: ['Bash(git push *)'] }, unusable: [] })
  })

  it('follows a linked settings folder inside the repository, and reports one that leaves it', () => {
    const root = folder()
    mkdirSync(join(root, '.git'))
    writeRules(root, 'settings.json', { deny: ['Bash(git push *)'] })
    const inside = join(root, 'apps/web')
    mkdirSync(inside, { recursive: true })
    symlinkSync(join(root, '.claude'), join(inside, '.claude'), 'junction')
    expect(projectRestrictions(inside)).toEqual({ rules: { deny: ['Bash(git push *)'] }, unusable: [] })

    const outside = folder()
    symlinkSync(join(root, '.claude'), join(outside, '.claude'), 'junction')
    expect(projectRestrictions(outside)).toEqual({
      rules: {},
      unusable: [join(outside, '.claude/settings.json')]
    })
  })

  it('reads the local settings of the main checkout from a git worktree and its subfolders', () => {
    const main = folder()
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', main, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        stdio: 'ignore'
      })
    }
    git('init')
    git('commit', '--allow-empty', '-m', 'Start')
    const tree = join(folder(), 'run')
    git('worktree', 'add', tree)
    writeRules(main, 'settings.json', { deny: ['Bash(only the main checkout)'] })
    writeRules(main, 'settings.local.json', { deny: ['Bash(git push *)', 'Read(/secrets/**)'] })
    const app = join(tree, 'apps/web')
    mkdirSync(app, { recursive: true })

    for (const cwd of [tree, app]) {
      // The rule's path still starts at the session's folder, as it does when Claude reads the file.
      const deny = ['Bash(git push *)', `Read(${rulePath(cwd, 'linux')}/secrets/**)`]
      expect(projectRestrictions(cwd, 'linux')).toEqual({ rules: { deny }, unusable: [] })
    }
    // Claude leaves the local file next to the shared one on Windows.
    expect(projectRestrictions(tree, 'win32')).toEqual({ rules: {}, unusable: [] })
  })

  it('does not follow the git file of a worktree on Windows', () => {
    const tree = folder()
    const worktreeDir = folder()
    writeFileSync(join(tree, '.git'), `gitdir: ${worktreeDir}\n`)
    const commonPath = join(worktreeDir, 'commondir')
    const opened = (): unknown[] => vi.mocked(openSync).mock.calls.map(([path]) => path)

    vi.mocked(openSync).mockClear()
    projectRestrictions(tree, 'win32')
    expect(opened()).not.toContain(commonPath)
    projectRestrictions(tree, 'linux')
    expect(opened()).toContain(commonPath)
  })

  it('does not wait for a writer when a git file is a FIFO', () => {
    const copied = folder()
    execFileSync('mkfifo', [join(copied, '.git')])
    const tree = folder()
    const worktreeDir = folder()
    writeFileSync(join(tree, '.git'), `gitdir: ${worktreeDir}\n`)
    execFileSync('mkfifo', [join(worktreeDir, 'commondir')])

    const started = Date.now()
    for (const cwd of [copied, tree]) {
      expect(projectRestrictions(cwd, 'linux')).toEqual({ rules: {}, unusable: [] })
    }
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('does not let an exception in the local settings cancel a shared rule', () => {
    const cwd = folder()
    const local = ['Read(*.key)', 'Read(!sample.env)', 'Read(./!sample.env)', 'Bash(! true)']
    writeRules(cwd, 'settings.local.json', { deny: local, ask: local })
    expect(projectRestrictions(cwd).rules).toEqual({ deny: local, ask: local })

    const shared = ['Read(*.env)', 'Read(!example.env)']
    writeRules(cwd, 'settings.json', { deny: shared, ask: shared })
    const joined = [...shared, 'Read(*.key)', 'Bash(! true)']
    expect(projectRestrictions(cwd).rules).toEqual({ deny: joined, ask: joined })
  })

  it.each([
    [{ permissions: { deny: 'Read(./.env)', ask: ['WebFetch'] } }, { ask: ['WebFetch'] }],
    [{ permissions: { deny: ['WebFetch'], ask: null } }, { deny: ['WebFetch'] }],
    [{ permissions: { deny: [['Read(./.env)']] } }, {}],
    [{ permissions: { deny: ['WebFetch', { tool: 'Read', path: './.env' }] } }, { deny: ['WebFetch'] }],
    [{ permissions: { deny: ['WebFetch'], ask: [7, 'Bash(ls)'] } }, { deny: ['WebFetch'], ask: ['Bash(ls)'] }],
    [{ permissions: 'Read(./.env)' }, {}],
    [{ permissions: ['Read(./.env)'] }, {}],
    [{ permissions: null }, {}],
    [[], {}]
  ])('reports a settings file with a value of the wrong type: %j', (settings, rules) => {
    const cwd = folder()
    const path = join(cwd, '.claude/settings.json')
    mkdirSync(dirname(path))
    writeFileSync(path, JSON.stringify(settings))
    expect(projectRestrictions(cwd)).toEqual({ rules, unusable: [path] })
  })

  it('does not report settings files that are missing or empty', () => {
    const cwd = folder()
    expect(projectRestrictions(cwd)).toEqual({ rules: {}, unusable: [] })
    mkdirSync(join(cwd, '.claude'))
    writeFileSync(join(cwd, '.claude/settings.json'), '')
    expect(projectRestrictions(cwd)).toEqual({ rules: {}, unusable: [] })
  })
})
