import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  backupsOf,
  newProject,
  newRunsDir,
  readTree,
  startRun,
  stopRun,
  writeFiles,
  type Files,
  type StartedRun
} from './accept.fixtures'
import { createAgentRunHost } from './agent-runs'
import { canCreateSymlink, commitAll, git } from './agent-runs.fixtures'
import { disk, unreadablePath } from './disk.fixtures'

vi.mock('node:fs', async (original) => (await import('./disk.fixtures')).watchDisk(await original()))

const START = 'one\ntwo\nthree\nfour\nfive\n'
const PNG = (name: string): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), Buffer.from(name)])

/** Applies a set of changes, where null deletes the file. */
function change(root: string, files: Record<string, string | Buffer | null>): void {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) {
      rmSync(join(root, path), { recursive: true })
    } else {
      writeFiles(root, { [path]: content })
    }
  }
}

function accept(run: StartedRun, project: string): string {
  const accepted = run.host.accept(run.id, project)
  if (!accepted.ok) {
    throw new Error(accepted.error)
  }
  return accepted.run?.warning ?? ''
}

function refused(run: StartedRun, project: string): string {
  const accepted = run.host.accept(run.id, project)
  expect(accepted.ok).toBe(false)
  return accepted.ok ? '' : accepted.error
}

/** Acts out a Windows or macOS disk for one folder, so these tests also run where the real disk tells case apart. */
function ignoreCaseIn(root: string, shortNames: Record<string, string> = {}): void {
  disk.resolve = (path) => {
    const inside = relative(root, path)
    if (inside === '' || inside.split(sep)[0] === '..' || isAbsolute(inside)) {
      return path
    }
    let current = root
    for (const part of inside.split(sep)) {
      const names = existsSync(current) && lstatSync(current).isDirectory() ? readdirSync(current) : []
      const wanted = shortNames[part] ?? part
      const name = names.includes(part) ? part : names.find((entry) => entry.toLowerCase() === wanted.toLowerCase())
      current = join(current, name ?? part)
    }
    return current
  }
}

afterEach(() => {
  disk.before = null
  disk.resolve = null
})

type Rule = {
  label: string
  start: Files
  agent: Record<string, string | Buffer | null>
  other: Record<string, string | Buffer | null>
  /** The project afterwards, without the files that stay as they were. */
  result: Record<string, string | Buffer | null>
  backups?: Record<string, string | Buffer>
}

const RULES: Rule[] = [
  {
    label: 'uses the agent version of a file that only the agent changed',
    start: { 'a.txt': START, 'b.txt': START },
    agent: { 'a.txt': 'agent\n' },
    other: { 'b.txt': 'other\n' },
    result: { 'a.txt': 'agent\n', 'b.txt': 'other\n' }
  },
  {
    label: 'keeps both changes when they are in different parts',
    start: { 'a.txt': START },
    agent: { 'a.txt': 'ONE\ntwo\nthree\nfour\nfive\n' },
    other: { 'a.txt': 'one\ntwo\nthree\nfour\nFIVE\nsix\n' },
    result: { 'a.txt': 'ONE\ntwo\nthree\nfour\nFIVE\nsix\n' }
  },
  {
    label: 'uses the agent lines where both changed the same ones, and keeps the rest',
    start: { 'a.txt': START },
    agent: { 'a.txt': 'one\nagent\nthree\nfour\nfive\n' },
    other: { 'a.txt': 'one\nother\nthree\nfour\nFIVE\n' },
    result: { 'a.txt': 'one\nagent\nthree\nfour\nFIVE\n' },
    backups: { 'a.txt': 'one\nother\nthree\nfour\nFIVE\n' }
  },
  {
    label: 'needs no backup when both made the same change',
    start: { 'a.txt': START },
    agent: { 'a.txt': 'same\n' },
    other: { 'a.txt': 'same\n' },
    result: { 'a.txt': 'same\n' }
  },
  {
    label: 'deletes a file that nobody else changed without a backup',
    start: { 'folder/a.txt': START },
    agent: { 'folder/a.txt': null },
    other: {},
    result: { 'folder/a.txt': null }
  },
  {
    label: 'deletes a file that someone else changed, with a backup',
    start: { 'a.txt': START },
    agent: { 'a.txt': null },
    other: { 'a.txt': 'other\n' },
    result: { 'a.txt': null },
    backups: { 'a.txt': 'other\n' }
  },
  {
    label: 'writes a changed file that someone else deleted',
    start: { 'folder/a.txt': START },
    agent: { 'folder/a.txt': 'agent\n' },
    other: { folder: null },
    result: { 'folder/a.txt': 'agent\n' }
  },
  {
    label: 'accepts a deletion that someone else made too',
    start: { 'a.txt': START },
    agent: { 'a.txt': null },
    other: { 'a.txt': null },
    result: { 'a.txt': null }
  },
  {
    label: 'leaves a folder alone that took the place of a deleted file',
    start: { 'a.txt': START },
    agent: { 'a.txt': null },
    other: { 'a.txt': null, 'a.txt/inside': 'other\n' },
    result: { 'a.txt': null, 'a.txt/inside': 'other\n' }
  },
  {
    label: 'uses the agent version of an image, with a backup',
    start: { 'logo.png': PNG('start') },
    agent: { 'logo.png': PNG('agent') },
    other: { 'logo.png': PNG('other') },
    result: { 'logo.png': PNG('agent') },
    backups: { 'logo.png': PNG('other') }
  },
  {
    label: 'uses the agent version of a file that is new on both sides, with a backup',
    start: {},
    agent: { 'new.txt': 'one\nagent\n' },
    other: { 'new.txt': 'one\nother\n' },
    result: { 'new.txt': 'one\nagent\n' },
    backups: { 'new.txt': 'one\nother\n' }
  },
  {
    label: 'keeps Windows line endings, also when someone else converted them',
    start: { 'a.txt': 'one\r\ntwo\r\nthree\r\n', 'b.txt': 'one\ntwo\nthree\n' },
    agent: { 'a.txt': 'ONE\r\ntwo\r\nthree\r\n', 'b.txt': 'ONE\ntwo\nthree\n' },
    other: { 'a.txt': 'one\r\ntwo\r\nTHREE\r\n', 'b.txt': 'one\r\ntwo\r\nTHREE\r\n' },
    result: { 'a.txt': 'ONE\r\ntwo\r\nTHREE\r\n', 'b.txt': 'ONE\r\ntwo\r\nTHREE\r\n' }
  },
  {
    label: 'keeps the backups of a file and of the folder that replaced it',
    start: { 'swap/a.txt': START, 'other.txt': START },
    agent: { swap: null, 'other.txt': null },
    other: { 'swap/a.txt': 'other\n', 'other.txt': null, 'other.txt/a.txt': 'inside\n' },
    result: { 'swap/a.txt': null, 'other.txt': null, 'other.txt/a.txt': 'inside\n' },
    backups: { 'swap/a.txt': 'other\n' }
  }
]

describe.each([
  ['a git worktree', true],
  ['a project without git', false]
])('accept combines changes in %s', (_kind, useGit) => {
  it.each(RULES)('$label', ({ start, agent, other, result, backups = {} }) => {
    const project = newProject(start, { git: useGit })
    const run = startRun(project)
    change(run.cwd, agent)
    change(project, other)
    const expected = readTree(project)
    for (const [path, content] of Object.entries(result)) {
      if (content === null) {
        delete expected[path]
      } else {
        expected[path] = Buffer.from(content).toString('latin1')
      }
    }
    stopRun(run)
    const warning = accept(run, project)

    expect(readTree(project)).toEqual(expected)
    expect(backupsOf(run)).toHaveLength(Object.keys(backups).length)
    for (const [path, content] of Object.entries(backups)) {
      expect(backupsOf(run, path)).toEqual([Buffer.from(content).toString('latin1')])
      expect(warning).toContain(path)
      expect(warning).toContain(join('backups', run.id))
    }
    expect(run.host.list()).toHaveLength(Object.keys(backups).length > 0 ? 1 : 0)
    expect(existsSync(run.cwd)).toBe(false)
  })
})

describe('accept', () => {
  it('starts from the edits that were not committed yet', () => {
    const project = newProject({ 'a.txt': START }, { git: true })
    writeFileSync(join(project, 'a.txt'), 'uncommitted\ntwo\nthree\nfour\nfive\n')
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'uncommitted\ntwo\nthree\nfour\nagent\n')
    git(project, ['commit', '-am', 'later'])
    writeFileSync(join(project, 'a.txt'), 'uncommitted\nother\nthree\nfour\nfive\n')
    stopRun(run)
    accept(run, project)
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('uncommitted\nother\nthree\nfour\nagent\n')
    expect(backupsOf(run)).toEqual([])
  })

  it('keeps what a git pull brought in during the run', () => {
    const project = newProject({ 'a.txt': START, 'b.txt': START }, { git: true })
    const branch = git(project, ['branch', '--show-current'])
    git(project, ['checkout', '-b', 'upstream'])
    writeFiles(project, { 'a.txt': 'one\ntwo\nthree\nfour\npulled\n', 'b.txt': 'pulled\n', 'c.txt': 'pulled\n' })
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'upstream'])
    git(project, ['checkout', branch])
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\ntwo\nthree\nfour\nfive\n')
    git(project, ['merge', 'upstream'])
    stopRun(run)
    accept(run, project)
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('agent\ntwo\nthree\nfour\npulled\n')
    expect(readFileSync(join(project, 'b.txt'), 'utf8')).toBe('pulled\n')
    expect(readFileSync(join(project, 'c.txt'), 'utf8')).toBe('pulled\n')
  })

  it('combines two runs that are accepted one after the other', () => {
    const project = newProject({ 'parts.txt': START, 'same.txt': START }, { git: true })
    const runsDir = newRunsDir()
    const first = startRun(project, runsDir)
    const second = startRun(project, runsDir, first.host)
    writeFiles(first.cwd, { 'parts.txt': 'first\ntwo\nthree\nfour\nfive\n', 'same.txt': 'one\nfirst\nthree\nfour\nfive\n' })
    writeFiles(second.cwd, { 'parts.txt': 'one\ntwo\nthree\nfour\nsecond\n', 'same.txt': 'one\nsecond\nthree\nfour\nfive\n' })
    stopRun(first)
    stopRun(second)
    expect(accept(first, project)).toBe('')
    const warning = accept(second, project)
    expect(readFileSync(join(project, 'parts.txt'), 'utf8')).toBe('first\ntwo\nthree\nfour\nsecond\n')
    expect(readFileSync(join(project, 'same.txt'), 'utf8')).toBe('one\nsecond\nthree\nfour\nfive\n')
    expect(backupsOf(second)).toEqual(['one\nfirst\nthree\nfour\nfive\n'])
    expect(warning).toContain('same.txt')
    expect(warning).not.toContain('parts.txt')
  })

  it.skipIf(process.platform === 'win32')('combines a change of the mode with a change of the content', () => {
    const project = newProject({ 'agent.sh': START, 'other.sh': START })
    const run = startRun(project)
    chmodSync(join(run.cwd, 'agent.sh'), 0o755)
    writeFileSync(join(run.cwd, 'other.sh'), 'agent\n')
    writeFileSync(join(project, 'agent.sh'), 'other\n')
    chmodSync(join(project, 'other.sh'), 0o755)
    stopRun(run)
    accept(run, project)
    expect(readFileSync(join(project, 'agent.sh'), 'utf8')).toBe('other\n')
    expect(statSync(join(project, 'agent.sh')).mode & 0o777).toBe(0o755)
    expect(readFileSync(join(project, 'other.sh'), 'utf8')).toBe('agent\n')
    expect(statSync(join(project, 'other.sh')).mode & 0o777).toBe(0o755)
    expect(backupsOf(run)).toEqual([])
  })

  it('uses the agent version, with a backup, for a run that was saved without its starting content', () => {
    const project = newProject({ 'changed.txt': START, 'same.txt': START })
    const run = startRun(project)
    writeFiles(run.cwd, { 'changed.txt': 'agent\ntwo\nthree\nfour\nfive\n', 'same.txt': 'agent\n' })
    writeFileSync(join(project, 'changed.txt'), 'one\ntwo\nthree\nfour\nother\n')
    stopRun(run)
    rmSync(join(run.runsDir, run.id, 'start'), { recursive: true })
    const host = createAgentRunHost({ runsDir: run.runsDir })
    accept({ ...run, host }, project)
    expect(readFileSync(join(project, 'changed.txt'), 'utf8')).toBe('agent\ntwo\nthree\nfour\nfive\n')
    expect(readFileSync(join(project, 'same.txt'), 'utf8')).toBe('agent\n')
    expect(backupsOf(run)).toEqual(['one\ntwo\nthree\nfour\nother\n'])
  })

  it.runIf(canCreateSymlink())('replaces a link that took the place of a file, not what it points to', () => {
    const project = newProject({ 'a.txt': START, 'target.txt': 'target\n' })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
    stopRun(run)
    rmSync(join(project, 'a.txt'))
    symlinkSync('target.txt', join(project, 'a.txt'))
    expect(accept(run, project)).toContain('a.txt')
    expect(lstatSync(join(project, 'a.txt')).isFile()).toBe(true)
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('agent\n')
    expect(readFileSync(join(project, 'target.txt'), 'utf8')).toBe('target\n')
    expect(readlinkSync(join(run.runsDir, 'backups', run.id, '1/a.txt'))).toBe('target.txt')
  })

  it('changes nothing when a folder now stands where a parent file or the agent file goes', () => {
    const project = newProject({ 'a.txt': START, 'lib/b.txt': START })
    const run = startRun(project)
    writeFiles(run.cwd, { 'a.txt': 'agent\n', 'lib/b.txt': 'agent\n' })
    stopRun(run)
    change(project, { 'a.txt': null, 'a.txt/inside': 'other\n' })
    const before = readTree(project)
    expect(refused(run, project)).toContain('a.txt')
    expect(readTree(project)).toEqual(before)
    change(project, { 'a.txt': null, lib: null })
    writeFileSync(join(project, 'lib'), 'a file\n')
    expect(refused(run, project)).toContain('lib is not a folder')
    expect(readTree(project)).toEqual({ 'package.json': '{}\n', lib: 'a file\n' })
  })

  // A disk that ignores case would find the project's own .git here, and one that does not could be moved to one that does.
  it.each(['lib/.GIT/config', 'lib/GIT~1/config', 'git~1'])('refuses %s, another name of .git, on every disk', (path) => {
    const project = newProject({ 'a.txt': START })
    const run = startRun(project)
    writeFiles(run.cwd, { 'a.txt': 'agent\n', [path]: 'planted\n' })
    stopRun(run)
    expect(refused(run, project)).toContain('it would change .git in the open project')
    expect(readTree(project)).toEqual({ 'package.json': '{}\n', 'a.txt': START })
  })

  it('does not replace the .git file of a linked worktree through a short name', () => {
    const main = newProject({ 'a.txt': START }, { git: true })
    const project = `${main}-linked`
    git(main, ['worktree', 'add', '--detach', project])
    const link = readFileSync(join(project, '.git'), 'utf8')
    const run = startRun(project)
    // Windows counts up when GIT~1 is taken, so the name alone does not give every short name away.
    writeFiles(run.cwd, { 'a.txt': 'agent\n', 'GIT~2': 'gitdir: /planted\n' })
    stopRun(run)
    ignoreCaseIn(project, { 'GIT~2': '.git' })
    expect(refused(run, project)).toContain('it would change .git in the open project')
    expect(readFileSync(join(project, '.git'), 'utf8')).toBe(link)
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe(START)
  })

  it('does not write into a tool folder that the project disk finds under another spelling', () => {
    const project = newProject({ 'a.txt': START, 'node_modules/next/index.js': 'installed\n' })
    const run = startRun(project)
    writeFiles(run.cwd, { 'a.txt': 'agent\n', 'Node_Modules/next/index.js': 'planted\n' })
    stopRun(run)
    ignoreCaseIn(project)
    const before = readTree(project)
    expect(refused(run, project)).toContain('it would change node_modules in the open project')
    expect(readTree(project)).toEqual(before)
  })

  it.for([
    { label: 'two files', paths: ['Button.tsx', 'button.tsx'] },
    { label: 'two files in new folders', paths: ['New/Button.tsx', 'new/button.tsx'] },
    { label: 'a file and a folder', paths: ['Button', 'button/index.tsx'] }
  ])('changes nothing when the project disk cannot keep the names of $label apart', ({ paths }, { skip }) => {
    const project = newProject({ 'a.txt': START })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
    try {
      writeFiles(run.cwd, Object.fromEntries(paths.map((path) => [path, `${path}\n`])))
    } catch {
      // A disk that ignores case cannot hold a file and a folder of the same name.
    }
    // The real disk of the isolated copy must keep both names, which it does on Linux.
    skip(paths.some((path) => readTree(run.cwd)[path] === undefined), 'this disk ignores case itself')
    stopRun(run)
    ignoreCaseIn(project)
    expect(refused(run, project)).toContain('this disk cannot keep it next to')
    expect(readTree(project)).toEqual({ 'package.json': '{}\n', 'a.txt': START })
  })

  it('keeps a backup-only run listed until it is dismissed, also after a restart', () => {
    const project = newProject({ 'a.txt': START })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
    writeFileSync(join(project, 'a.txt'), 'other\n')
    stopRun(run)
    accept(run, project)
    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(host.list()).toMatchObject([{ id: run.id, settled: 'accepted', backups: ['a.txt'] }])
    expect(host.list()[0]?.warning).toContain(join(run.runsDir, 'backups', run.id))
    writeFileSync(join(project, 'a.txt'), 'edited after the accept\n')
    expect(host.discard(run.id)).toEqual({ ok: true, run: null })
    expect(host.list()).toEqual([])
    expect(backupsOf(run)).toEqual(['other\n'])
    expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toEqual([])
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('edited after the accept\n')
  })
})

describe('an accepted run whose isolated copy cannot be removed', () => {
  // Other files of the run can be what is left, after the folder the agent edited is already gone.
  it.each(['workspace', 'start'])('says so next to its backups, also after a restart, when %s is left', (left) => {
    const project = newProject({ 'a.txt': START })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
    writeFileSync(join(project, 'a.txt'), 'other\n')
    stopRun(run)
    const kept = join(run.runsDir, run.id, left)
    disk.before = (path, operation) => {
      if (operation === 'rmSync' && path === kept) {
        throw new Error('EBUSY')
      }
    }
    expect(refused(run, project)).toContain('the isolated copy could not be removed')
    const host = createAgentRunHost({ runsDir: run.runsDir })
    disk.before = null
    for (const listed of [run.host.list()[0], host.list()[0]]) {
      expect(listed).toMatchObject({ settled: 'accepted', copyLeft: true, backups: ['a.txt'] })
      expect(listed?.warning).toContain('The isolated copy still needs to be removed')
    }

    const next = createAgentRunHost({ runsDir: run.runsDir })
    expect(next.list()).toMatchObject([{ settled: 'accepted', copyLeft: false, backups: ['a.txt'] }])
    expect(existsSync(kept)).toBe(false)
    expect(backupsOf(run)).toEqual(['other\n'])
  })
})

// Windows cannot open a folder to flush it.
it.skipIf(process.platform === 'win32')('accepts, and keeps the run listed, when the first flush of each saved record fails', () => {
  const project = newProject({ 'a.txt': START })
  const run = startRun(project)
  writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
  writeFileSync(join(project, 'a.txt'), 'other\n')
  stopRun(run)
  let saved = ''
  const failed = new Set<string>()
  disk.before = (path, operation) => {
    // The flush right after the rename of a record is the one of its folder.
    if (operation === 'fsyncSync' && saved && !failed.has(saved)) {
      failed.add(saved)
      saved = ''
      throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
    }
    saved = operation === 'renameSync' && path.endsWith('.json') ? path : ''
  }
  accept(run, project)
  disk.before = null
  expect([...failed].sort()).toEqual(['accept.json', 'run.json'].map((name) => join(run.runsDir, run.id, name)))
  expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('agent\n')
  expect(createAgentRunHost({ runsDir: run.runsDir }).list()).toMatchObject([
    { id: run.id, settled: 'accepted', backups: ['a.txt'] }
  ])
  expect(backupsOf(run)).toEqual(['other\n'])
})

describe('a file that changes while accept runs', () => {
  it.each([
    ['different lines', 'one\ntwo\nthree\nfour\nsaved\n', 'agent\ntwo\nthree\nfour\nsaved\n', []],
    ['the same line', 'saved\ntwo\nthree\nfour\nfive\n', 'agent\ntwo\nthree\nfour\nfive\n', ['saved\ntwo\nthree\nfour\nfive\n']]
  ])('combines a save on %s between working out the result and writing it', (_label, saved, expected, backups) => {
    const project = newProject({ 'a.txt': START })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\ntwo\nthree\nfour\nfive\n')
    stopRun(run)
    let saves = 0
    disk.before = (path) => {
      // The temporary file next to a.txt holds the result that was already worked out.
      if (saves === 0 && path.startsWith(join(project, '.carbonide-accept-'))) {
        saves += 1
        writeFileSync(join(project, 'a.txt'), saved)
      }
    }
    const warning = accept(run, project)
    expect(saves).toBe(1)
    expect(readTree(project)).toEqual({ 'package.json': '{}\n', 'a.txt': expected })
    expect(backupsOf(run)).toEqual(backups)
    expect(warning.includes('a.txt')).toBe(backups.length > 0)
  })

  it.each(['deleted', 'saved'])('handles a file that is %s while its backup is made', (kind) => {
    const project = newProject({ 'a.txt': START })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
    writeFileSync(join(project, 'a.txt'), 'other\n')
    stopRun(run)
    let changes = 0
    disk.before = (path) => {
      if (changes === 0 && path.startsWith(join(run.runsDir, 'backups'))) {
        changes += 1
        if (kind === 'deleted') {
          rmSync(join(project, 'a.txt'))
        } else {
          writeFileSync(join(project, 'a.txt'), 'saved\n')
        }
      }
    }
    accept(run, project)
    expect(changes).toBe(1)
    expect(readTree(project)).toEqual({ 'package.json': '{}\n', 'a.txt': 'agent\n' })
    if (kind === 'saved') {
      expect(backupsOf(run)).toContain('saved\n')
    }
  })

  it('backs up the replaced content when the file changes only while it is copied', () => {
    const project = newProject({ 'a.txt': START })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
    writeFileSync(join(project, 'a.txt'), 'other\n')
    stopRun(run)
    const copy = join(run.runsDir, run.id, 'accept-backup')
    let changes = 0
    disk.before = (path, operation) => {
      if (changes === 0 && operation === 'copyFileSync' && path.startsWith(join(run.runsDir, run.id, '.carbonide-copy-'))) {
        changes += 1
        writeFileSync(join(project, 'a.txt'), 'between\n')
      } else if (changes === 1 && operation === 'renameSync' && path === copy) {
        changes += 1
        writeFileSync(join(project, 'a.txt'), 'other\n')
      }
    }
    accept(run, project)
    expect(changes).toBe(2)
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('agent\n')
    expect(backupsOf(run)).toEqual(['other\n'])
  })

  // Only Linux can say which file or folder a descriptor belongs to.
  it.runIf(process.platform === 'linux')('has the backup and its folders on the disk before it replaces the file', () => {
    const project = newProject({ 'lib/a.txt': START, 'lib/link.txt': START })
    const run = startRun(project)
    writeFiles(run.cwd, { 'lib/a.txt': 'agent\n', 'lib/link.txt': 'agent\n' })
    writeFileSync(join(project, 'lib/a.txt'), 'other\n')
    stopRun(run)
    rmSync(join(project, 'lib/link.txt'))
    symlinkSync('a.txt', join(project, 'lib/link.txt'))
    const backups = join(run.runsDir, 'backups', run.id, '1/lib')
    let unsaved: string[] = []
    let replaced = 0
    disk.before = (path, operation) => {
      if (path.startsWith(backups) && ['renameSync', 'symlinkSync'].includes(operation)) {
        unsaved = ['1/lib', '1', '.', '..', '../..'].map((folder) => join(run.runsDir, 'backups', run.id, folder))
      } else if (operation === 'fsyncSync') {
        const flushed = readlinkSync(`/proc/self/fd/${path}`)
        unsaved = unsaved.filter((folder) => folder !== flushed)
      } else if (operation === 'renameSync' && path.startsWith(join(project, 'lib'))) {
        replaced += 1
        expect(unsaved).toEqual([])
        expect(readdirSync(backups)).toHaveLength(replaced)
      }
    }
    accept(run, project)
    expect(replaced).toBe(2)
  })

  it('stops when a file never stops changing', () => {
    const project = newProject({ 'a.txt': START })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\ntwo\nthree\nfour\nfive\n')
    stopRun(run)
    let saves = 0
    disk.before = (path, operation) => {
      if (operation === 'fsyncSync' || path.startsWith(join(project, '.carbonide-accept-'))) {
        saves += 1
        writeFileSync(join(project, 'a.txt'), `one\ntwo\nthree\nfour\nsaved ${saves}\n`)
      }
    }
    expect(refused(run, project)).toContain('a.txt keeps changing')
    disk.before = null
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toContain('saved')
    accept(run, project)
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toMatch(/^agent\ntwo\nthree\nfour\nsaved \d+\n$/)
  })

  it.each([
    ['refuses an agent edit made just before the reviewed files are copied', 'accept-agent', false, 'one'],
    ['applies the reviewed content when the isolated copy changes after that', '.carbonide-accept-', true, 'reviewed']
  ])('%s', (_label, trigger, ok, firstLine) => {
    const project = newProject({ 'a.txt': START })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'reviewed\ntwo\nthree\nfour\nfive\n')
    stopRun(run)
    let edits = 0
    disk.before = (path, operation) => {
      if (edits === 0 && operation === 'copyFileSync' && path.includes(trigger)) {
        edits += 1
        writeFileSync(join(run.cwd, 'a.txt'), 'unreviewed\n')
      }
    }
    expect(run.host.accept(run.id, project).ok).toBe(ok)
    expect(edits).toBe(1)
    expect(readFileSync(join(project, 'a.txt'), 'utf8').split('\n')[0]).toBe(firstLine)
  })
})

describe('a run that changes the .gitignore of a submodule', () => {
  function startSubmoduleRun(ignore: string): { run: StartedRun; project: string } {
    const child = newProject({ 'index.ts': 'ui\n', '.gitignore': ignore }, { git: true })
    const project = newProject({}, { git: true })
    git(project, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(project, ['commit', '-m', 'submodule'])
    return { run: startRun(project), project }
  }

  it.each([
    { label: 'starts to ignore a reviewed file', before: 'dist/\n', after: 'dist/\nbuild/\n', applied: true },
    { label: 'stops ignoring a file that was left out', before: 'build/\n', after: 'dist/\n', applied: false }
  ])('removes the copy when the new rule $label', ({ before, after, applied }) => {
    const { run, project } = startSubmoduleRun(before)
    writeFiles(run.cwd, { 'libs/ui/.gitignore': after, 'libs/ui/build/out.js': 'built\n' })
    expect(stopRun(run).changed.includes('libs/ui/build/out.js')).toBe(applied)
    expect(run.host.accept(run.id, project)).toMatchObject({ ok: true, run: null })
    expect(readFileSync(join(project, 'libs/ui/.gitignore'), 'utf8')).toBe(after)
    expect(existsSync(join(project, 'libs/ui/build/out.js'))).toBe(applied)
    expect(existsSync(run.cwd)).toBe(false)
  })

  it('keeps the copy when a reviewed file that is now ignored was edited again', () => {
    const { run, project } = startSubmoduleRun('dist/\n')
    writeFiles(run.cwd, { 'libs/ui/.gitignore': 'build/\n', 'libs/ui/build/out.js': 'built\n' })
    stopRun(run)
    disk.before = (path, operation) => {
      if (operation === 'renameSync' && path === join(project, 'libs/ui/build/out.js')) {
        disk.before = null
        writeFiles(run.cwd, { 'libs/ui/build/out.js': 'later\n' })
      }
    }
    expect(run.host.accept(run.id, project)).toMatchObject({ ok: true, run: { copyKept: true } })
    expect(readFileSync(join(project, 'libs/ui/build/out.js'), 'utf8')).toBe('built\n')
    expect(readFileSync(join(run.cwd, 'libs/ui/build/out.js'), 'utf8')).toBe('later\n')
  })
})

describe('a failed lookup while the ignored files are listed', () => {
  // A chat discards an unchanged run without a question. The review reads the copy twice before this lookup.
  it.each([
    { label: 'the submodule', inCopy: false, path: 'libs/ui', failing: 1 },
    { label: 'its copy', inCopy: true, path: 'libs/ui', failing: 3 },
    { label: 'its .git', inCopy: false, path: 'libs/ui/.git', failing: 1 }
  ])('does not call a run with an ignored file unchanged when looking up $label fails', ({ inCopy, path, failing }) => {
    const child = newProject({ 'index.ts': 'ui\n', '.gitignore': 'dist/\n' }, { git: true })
    const project = newProject({}, { git: true })
    git(project, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(project, ['commit', '-m', 'submodule'])
    const run = startRun(project)
    writeFiles(run.cwd, { 'libs/ui/dist/out.js': 'built\n' })
    expect(stopRun(run).changed).toEqual([])
    const target = join(inCopy ? run.cwd : project, path)
    let lookups = 0
    disk.resolve = (current) => {
      lookups += current === target ? 1 : 0
      return current === target && lookups === failing ? unreadablePath(current) : current
    }
    const cleared = run.host.clear(run.id)
    disk.resolve = null
    expect(lookups).toBeGreaterThanOrEqual(failing)
    expect(cleared).toBe(false)
    expect(readFileSync(join(run.cwd, 'libs/ui/dist/out.js'), 'utf8')).toBe('built\n')
  })

  it.each([false, true])('keeps the copy for a newer file at the path of a nested repository (lookup fails: %s)', (fails) => {
    const project = newProject({ 'a.txt': START, '.gitignore': 'build/\n' }, { git: true })
    const nested = join(project, 'vendor')
    writeFiles(nested, { 'index.ts': 'nested\n' })
    commitAll(nested)
    const run = startRun(project)
    writeFiles(run.cwd, { 'a.txt': 'agent\n', 'vendor/note.txt': 'agent\n' })
    stopRun(run)
    let applied = false
    disk.before = (path, operation) => {
      if (!applied && operation === 'renameSync' && path === join(project, 'a.txt')) {
        applied = true
        writeFiles(run.cwd, { 'vendor/build/new.js': 'later\n' })
      }
    }
    let lookups = 0
    disk.resolve = (path) => {
      if (applied && path === join(nested, '.git')) {
        lookups += 1
        return fails ? unreadablePath(path) : path
      }
      return path
    }
    const accepted = run.host.accept(run.id, project)
    disk.before = null
    disk.resolve = null
    expect(lookups).toBeGreaterThanOrEqual(1)
    expect(accepted).toMatchObject({ ok: true, run: { settled: 'accepted', copyKept: true } })
    expect(readFileSync(join(run.cwd, 'vendor/build/new.js'), 'utf8')).toBe('later\n')
  })
})

describe('a project folder that is not the same any more', () => {
  it.each([true, false])('asks before the first accept into a folder that was cloned again (git: %s)', (useGit) => {
    const project = newProject({ 'a.txt': START, '.gitignore': 'ignored.txt\n' }, { git: useGit })
    const run = startRun(project)
    writeFiles(run.cwd, { 'a.txt': 'agent\ntwo\nthree\nfour\nfive\n', ...(useGit ? { 'ignored.txt': 'ignored\n' } : {}) })
    stopRun(run)
    const old = `${project}-old`
    renameSync(project, old)
    if (useGit) {
      git(old, ['clone', '--no-hardlinks', old, project])
    } else {
      cpSync(old, project, { recursive: true })
    }
    writeFileSync(join(project, 'a.txt'), 'one\ntwo\nthree\nfour\nnew clone\n')
    const before = readTree(project)
    expect(refused(run, project)).toContain('Choose Accept again')
    expect(readTree(project)).toEqual(before)
    accept(run, project)
    expect(readTree(project)).toEqual({ ...before, 'a.txt': 'agent\ntwo\nthree\nfour\nnew clone\n' })
    expect(readFileSync(join(old, 'a.txt'), 'utf8')).toBe(START)
  })

  it.each([true, false])('keeps the copy only for an edit outside the opened folder of a new clone (edit: %s)', (edited) => {
    const root = newProject({ 'web/a.txt': START, 'shared/b.txt': START }, { git: true })
    const project = join(root, 'web')
    const run = startRun(project)
    writeFiles(run.cwd, { 'a.txt': 'agent\n' })
    stopRun(run)
    const outside = join(run.cwd, '../shared/b.txt')
    if (edited) {
      writeFileSync(outside, 'later\n')
    }
    renameSync(root, `${root}-old`)
    git(`${root}-old`, ['clone', '--no-hardlinks', `${root}-old`, root])

    expect(refused(run, project)).toContain('Choose Accept again')
    const warning = accept(run, project)
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('agent\n')
    expect(readFileSync(join(root, 'shared/b.txt'), 'utf8')).toBe(START)
    expect(existsSync(outside)).toBe(edited)
    expect(warning.includes('could not be compared with the review')).toBe(edited)
  })

  it.each([true, false])('asks before the first accept into a folder that was moved (git: %s)', (useGit) => {
    const project = newProject({ 'a.txt': START }, { git: useGit })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
    stopRun(run)
    const moved = `${project}-moved`
    renameSync(project, moved)
    expect(run.host.relation(run.id, moved)).toBe('moved')
    expect(refused(run, moved)).toContain(`moved to ${moved}`)
    accept(run, moved)
    expect(readFileSync(join(moved, 'a.txt'), 'utf8')).toBe('agent\n')
    expect(existsSync(project)).toBe(false)
    if (useGit) {
      expect(git(moved, ['worktree', 'list'])).not.toContain(run.runsDir)
    }
  })

  it('stops and accepts a run whose git project was moved while it was running', () => {
    const project = newProject({ 'a.txt': START, '.gitignore': 'ignored.txt\n' }, { git: true })
    const run = startRun(project)
    writeFiles(run.cwd, { 'a.txt': 'agent\n', 'ignored.txt': 'ignored\n' })
    const moved = `${project}-moved`
    renameSync(project, moved)
    // Without the new folder there is no git data to read, and the run keeps running.
    expect(run.host.stop(run.id).ok).toBe(false)
    expect(run.host.list()[0]?.status).toBe('running')

    expect(run.host.stop(run.id, moved)).toMatchObject({ ok: true, run: { status: 'review', changed: ['a.txt'] } })
    expect(refused(run, moved)).toContain(`moved to ${moved}`)
    accept(run, moved)
    expect(readFileSync(join(moved, 'a.txt'), 'utf8')).toBe('agent\n')
    expect(existsSync(join(moved, 'ignored.txt'))).toBe(false)
    expect(git(moved, ['worktree', 'list'])).not.toContain(run.runsDir)
  })

  it('leaves the run of a new clone alone when an older run is accepted there', () => {
    const project = newProject({ 'a.txt': START, 'b.txt': START }, { git: true })
    const older = startRun(project)
    writeFileSync(join(older.cwd, 'a.txt'), 'older\n')
    stopRun(older)
    renameSync(project, `${project}-old`)
    git(`${project}-old`, ['clone', '--no-hardlinks', `${project}-old`, project])
    // Git gives both worktrees the same name, so the older one now seems to belong to the new clone.
    const newer = startRun(project, older.runsDir, older.host)
    writeFileSync(join(newer.cwd, 'b.txt'), 'newer\n')
    expect(readFileSync(join(newer.cwd, '.git'), 'utf8')).toBe(readFileSync(join(older.cwd, '.git'), 'utf8'))

    expect(refused(older, project)).toContain('Choose Accept again')
    accept(older, project)
    expect(git(newer.cwd, ['status', '--short'])).toBe('M b.txt')
    expect(stopRun(newer).changed).toEqual(['b.txt'])
    accept(newer, project)
    expect(readTree(project)).toEqual({ 'package.json': '{}\n', 'a.txt': 'older\n', 'b.txt': 'newer\n' })
  })

  // Git before 2.47 would connect the older run to the new clone here, and take over the entry of the newer run.
  it('leaves the run of a new clone alone when an older run is stopped and accepted in the renamed folder', () => {
    const project = newProject({ 'a.txt': START, 'b.txt': START }, { git: true })
    const older = startRun(project)
    writeFileSync(join(older.cwd, 'a.txt'), 'older\n')
    const renamed = `${project}-old`
    renameSync(project, renamed)
    git(renamed, ['clone', '--no-hardlinks', renamed, project])
    const newer = startRun(project, older.runsDir, older.host)
    writeFileSync(join(newer.cwd, 'b.txt'), 'newer\n')
    expect(readFileSync(join(newer.cwd, '.git'), 'utf8')).toBe(readFileSync(join(older.cwd, '.git'), 'utf8'))
    const entry = join(project, '.git/worktrees/tree/gitdir')
    const before = readFileSync(entry, 'utf8')

    expect(older.host.stop(older.id, renamed)).toMatchObject({ ok: true, run: { changed: ['a.txt'] } })
    expect(readFileSync(entry, 'utf8')).toBe(before)
    expect(git(older.cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).toBe(join(renamed, '.git'))
    expect(refused(older, renamed)).toContain(`moved to ${renamed}`)
    accept(older, renamed)
    expect(readFileSync(entry, 'utf8')).toBe(before)
    expect(readFileSync(join(renamed, 'a.txt'), 'utf8')).toBe('older\n')
    expect(git(renamed, ['worktree', 'list'])).not.toContain(older.runsDir)

    expect(stopRun(newer).changed).toEqual(['b.txt'])
    accept(newer, project)
    expect(readTree(project)).toEqual({ 'package.json': '{}\n', 'a.txt': START, 'b.txt': 'newer\n' })
  })

  it('asks again when the folder was replaced once more after the question', () => {
    const project = newProject({ 'a.txt': START })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
    stopRun(run)
    for (const name of ['first', 'second']) {
      renameSync(project, `${project}-${name}`)
      cpSync(`${project}-${name}`, project, { recursive: true })
      expect(refused(run, project)).toContain('Choose Accept again')
    }
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe(START)
    accept(run, project)
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('agent\n')
  })

  it.each(['moved', 'deleted', 'replaced'])('discards a run whose project folder was %s', (kind) => {
    const project = newProject({ 'a.txt': START }, { git: true })
    const run = startRun(project)
    writeFileSync(join(run.cwd, 'a.txt'), 'agent\n')
    stopRun(run)
    if (kind === 'deleted') {
      rmSync(project, { recursive: true })
    } else {
      renameSync(project, `${project}-moved`)
    }
    if (kind === 'replaced') {
      mkdirSync(project)
    }
    expect(run.host.discard(run.id)).toEqual({ ok: true, run: null })
    expect(existsSync(run.cwd)).toBe(false)
  })
})

describe('the review list', () => {
  it.each(['with', 'without'])('shows the kind of every change %s a saved review', (saved) => {
    const project = newProject({ 'edited.txt': START, 'deleted.txt': START })
    const run = startRun(project)
    change(run.cwd, { 'edited.txt': 'agent\n', 'deleted.txt': null, 'added.txt': 'agent\n' })
    stopRun(run)
    if (saved === 'without') {
      const path = join(run.runsDir, run.id, 'run.json')
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), reviewSnapshot: null }))
      // The review cannot be saved again while the disk refuses it.
      const hidden = `${run.cwd}-hidden`
      renameSync(run.cwd, hidden)
      run.host = createAgentRunHost({ runsDir: run.runsDir })
      renameSync(hidden, run.cwd)
      expect(JSON.parse(readFileSync(path, 'utf8')).reviewSnapshot).toBeNull()
    }
    expect(run.host.list()[0]?.changes).toEqual([
      { path: 'added.txt', kind: 'added', lines: { added: 1, removed: 0 } },
      { path: 'deleted.txt', kind: 'deleted', lines: { added: 0, removed: 5 } },
      { path: 'edited.txt', kind: 'edited', lines: { added: 1, removed: 5 } }
    ])
  })

  it('counts the changed lines of text files, and lists other files without a count', () => {
    const project = newProject({ 'a.txt': START, 'logo.png': PNG('old'), 'large.txt': 'x' })
    const run = startRun(project)
    change(run.cwd, {
      'a.txt': START.replace('two', 'agent').replace('four\n', 'four\nmore\n'),
      'logo.png': PNG('new'),
      'large.txt': 'line\n'.repeat(300_000)
    })
    stopRun(run)
    expect(run.host.list()[0]?.changes).toEqual([
      { path: 'a.txt', kind: 'edited', lines: { added: 2, removed: 1 } },
      { path: 'large.txt', kind: 'edited' },
      { path: 'logo.png', kind: 'edited' }
    ])
  })

  it('counts only the reviewed version of a file that was changed later', () => {
    const run = startRun(newProject({ 'a.txt': 'base\n' }))
    change(run.cwd, { 'a.txt': 'base\nreviewed\n' })
    stopRun(run)
    change(run.cwd, { 'a.txt': 'base\nlater\nextra\n' })
    run.host = createAgentRunHost({ runsDir: run.runsDir })
    expect(run.host.list()[0]?.changes).toEqual([{ path: 'a.txt', kind: 'edited' }])
    change(run.cwd, { 'a.txt': 'base\nreviewed\n' })
    expect(run.host.list()[0]?.changes).toEqual([{ path: 'a.txt', kind: 'edited', lines: { added: 1, removed: 0 } }])
  })

  it('has another review id once Accept found newer edits, also with the same list of changes', () => {
    const project = newProject({ 'a.txt': 'base\n' })
    const run = startRun(project)
    change(run.cwd, { 'a.txt': 'first\n' })
    stopRun(run)
    const before = run.host.list()[0]!
    expect(before.reviewId).toEqual(expect.any(String))
    expect(run.host.list()[0]?.reviewId).toBe(before.reviewId)
    change(run.cwd, { 'a.txt': 'later\n' })
    expect(run.host.accept(run.id, project)).toMatchObject({ ok: false })
    const after = run.host.list()[0]!
    expect(after.changes).toEqual(before.changes)
    expect(after.reviewId).not.toBe(before.reviewId)
  })

  it('does not count the versions of earlier turns toward the limit', () => {
    // Two turns together change more than the limit of 1,000.
    const paths = Array.from({ length: 501 }, (_, index) => `new/${index}.txt`)
    const run = startRun(newProject({ 'a.txt': START }))
    for (const turn of [1, 2]) {
      change(run.cwd, Object.fromEntries(paths.map((path) => [path, 'line\n'.repeat(turn)])))
      const { changes } = stopRun(run)
      expect(changes).toHaveLength(paths.length)
      expect(changes.filter(({ lines }) => lines?.added !== turn)).toEqual([])
      expect(run.host.resume(run.id).ok).toBe(true)
    }
  })

  it('counts no file that a link leads to outside the copy', () => {
    if (!canCreateSymlink()) {
      return
    }
    const run = startRun(newProject({ 'lib/a.txt': 'base\n' }))
    change(run.cwd, { 'lib/a.txt': 'base\nreviewed\n' })
    stopRun(run)
    // The same contents, so only the place of the file is wrong.
    const outside = newProject({ 'a.txt': 'base\nreviewed\n' })
    change(run.cwd, { lib: null })
    symlinkSync(outside, join(run.cwd, 'lib'), 'junction')
    run.host = createAgentRunHost({ runsDir: run.runsDir })
    expect(run.host.list()[0]?.changes).toEqual([{ path: 'lib/a.txt', kind: 'edited' }])
  })

  it.each([true, false])('names new files in tool folders before the only copy is deleted (git: %s)', (useGit) => {
    const project = newProject({ 'a.txt': START, '.vercel/kept.json': '{}\n' }, { git: useGit })
    const run = startRun(project)
    writeFiles(run.cwd, { '.vercel/project.json': '{}\n', 'node_modules/pkg/index.js': 'x\n' })
    for (let index = 0; index < 8; index += 1) {
      writeFiles(run.cwd, { [`.turbo/cache/${index}.log`]: 'log\n' })
    }
    const warning = stopRun(run).warning ?? ''
    expect(warning).toContain('.vercel/project.json')
    expect(warning).toContain('.turbo (8 files)')
    expect(warning).toContain('node_modules')
    expect(warning).not.toContain('node_modules/pkg')
    if (useGit) {
      expect(warning.split('deleted with the isolated copy')[1]).not.toContain('kept.json')
    }
    accept(run, project)
    expect(existsSync(join(project, '.vercel/project.json'))).toBe(false)
  })
})
