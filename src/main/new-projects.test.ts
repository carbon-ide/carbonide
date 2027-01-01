import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canCreateSymlink } from '../host/agent-runs.fixtures'
import type { CloneProgress } from '../shared/start'
import { readProgress, runGit } from './git'
import { buildFolder, createNewProjects, recentProjects, type NewProjects } from './new-projects'
import { forgetRecentProject, readSettings, rememberOpenedProject } from './persist'

/** The errors of the next renames. */
const { renameErrors } = vi.hoisted(() => ({ renameErrors: [] as string[] }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    rename: async (from: string, to: string): Promise<void> => {
      const code = renameErrors.shift()
      if (code) {
        throw Object.assign(new Error(`${code}: rename`), { code })
      }
      return fs.rename(from, to)
    }
  }
})

const samplePath = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/bike-depot')
const ADDRESS = 'https://example.com/owner/shop.git'

let dir: string
let home: string
let projects: string

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-start-')))
  home = join(dir, 'home')
  projects = join(home, 'projects')
  mkdirSync(home)
})

afterEach(() => {
  renameErrors.length = 0
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

function make(gitEnv?: NodeJS.ProcessEnv): NewProjects {
  return createNewProjects({ userDataDir: join(dir, 'data'), home, samplePath, gitEnv })
}

/** Sends the address to a repository on this disk, through Git's own configuration. */
function localRepository(): NodeJS.ProcessEnv {
  const source = join(dir, 'source')
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: source, stdio: 'ignore' })
  }
  mkdirSync(source)
  git('init')
  writeFileSync(join(source, 'package.json'), '{}')
  git('add', '.')
  git('commit', '-m', 'First')
  return {
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(source).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: ADDRESS
  }
}

/** An ssh that waits, with a child of its own, as if the server did not answer. */
function slowSsh(): { env: NodeJS.ProcessEnv; pids: () => number[] } {
  const script = join(dir, 'ssh.sh')
  const pids = join(dir, 'pids')
  writeFileSync(script, `#!/bin/sh\nsleep 60 &\necho "$$ $!" > '${pids}'\nwait\n`)
  chmodSync(script, 0o755)
  return {
    env: { GIT_SSH_COMMAND: `'${script}'`, GIT_SSH_VARIANT: 'simple' },
    pids: () => (existsSync(pids) ? readFileSync(pids, 'utf8').trim().split(' ').map(Number) : [])
  }
}

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('the planned folder', () => {
  it('is in ~/projects until the user chooses another place', async () => {
    const start = make()
    expect(start.folder()).toEqual({ path: projects, label: '~/projects' })
    expect(await start.plan('shop')).toEqual({ ok: true, path: join(projects, 'shop') })
    expect(existsSync(projects)).toBe(false)

    start.setFolder(join(dir, 'work'))
    expect(make().folder()).toEqual({ path: join(dir, 'work'), label: join(dir, 'work') })
  })

  it('skips a folder with files and a file, and takes an empty folder', async () => {
    mkdirSync(join(projects, 'shop'), { recursive: true })
    expect(await make().plan('shop')).toEqual({ ok: true, path: join(projects, 'shop') })
    writeFileSync(join(projects, 'shop', 'mine.txt'), 'mine')
    writeFileSync(join(projects, 'shop-2'), 'mine')
    expect(await make().plan('shop')).toEqual({ ok: true, path: join(projects, 'shop-3') })
  })

  it.each(['../shop', '..', '', 7])('refuses the name %j', async (name) => {
    expect(await make().plan(name)).toMatchObject({ ok: false })
  })
})

describe('a new project', () => {
  it('is a git repository in exactly the planned folder', async () => {
    const path = join(projects, 'shop')
    expect(await make().create(path)).toEqual({ ok: true, path })
    expect(readdirSync(path)).toEqual(['.git'])
    expect(readdirSync(projects)).toEqual(['shop'])
  })

  it('never uses a folder that got files after it was shown', async () => {
    const path = join(projects, 'shop')
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'mine.txt'), 'mine')
    expect(await make().create(path)).toMatchObject({ ok: false, error: expect.stringContaining('already has files') })
    expect(readdirSync(projects)).toEqual(['shop'])
    expect(readdirSync(path)).toEqual(['mine.txt'])
  })

  it('keeps files that arrive while the project is made', async () => {
    const path = join(projects, 'shop')
    const fill = async (folder: string): Promise<void> => {
      writeFileSync(join(folder, 'new.txt'), 'new')
      mkdirSync(path)
      writeFileSync(join(path, 'mine.txt'), 'mine')
    }
    await expect(buildFolder(path, fill)).rejects.toThrow('already has files')
    expect(readdirSync(projects)).toEqual(['shop'])
    expect(readdirSync(path)).toEqual(['mine.txt'])
  })

  describe('while Windows refuses the rename', () => {
    const path = (): string => join(projects, 'shop')
    const fill = async (folder: string): Promise<void> => writeFileSync(join(folder, 'new.txt'), 'new')
    beforeEach(() => void vi.spyOn(process, 'platform', 'get').mockReturnValue('win32'))

    it('tries again, so the finished folder is not lost', async () => {
      renameErrors.push('EPERM', 'EACCES', 'EBUSY')
      await buildFolder(path(), fill)
      expect(readdirSync(projects)).toEqual(['shop'])
      expect(readdirSync(path())).toEqual(['new.txt'])
    })

    it('can be canceled between two tries', async () => {
      renameErrors.push(...Array<string>(10).fill('EBUSY'))
      const abort = new AbortController()
      const building = buildFolder(path(), fill, abort.signal)
      const refused = expect(building).rejects.toThrow('Canceled')
      await vi.waitFor(() => expect(renameErrors.length).toBeLessThan(10))
      abort.abort(new Error('Canceled'))
      await refused
      expect(readdirSync(home)).toEqual([])
    })

    it('does not try again after another error', async () => {
      renameErrors.push('ENOSPC', 'ENOSPC')
      await expect(buildFolder(path(), fill)).rejects.toThrow('ENOSPC')
      expect(renameErrors).toHaveLength(1)
    })
  })

  it.runIf(canCreateSymlink())('does not replace a link', async () => {
    mkdirSync(projects)
    mkdirSync(join(dir, 'elsewhere'))
    symlinkSync(join(dir, 'elsewhere'), join(projects, 'shop'))
    expect(await make().create(join(projects, 'shop'))).toMatchObject({ ok: false })
    expect(await make().plan('shop')).toEqual({ ok: true, path: join(projects, 'shop-2') })
  })

  it('refuses a folder that was not planned', async () => {
    for (const path of [join(dir, 'shop'), `${projects}/../shop`, `${projects}/a/shop`, projects, 'shop', null]) {
      expect(await make().create(path)).toMatchObject({ ok: false, error: expect.stringContaining('not the one') })
    }
    expect(readdirSync(home)).toEqual([])
  })

  it('says when Git is missing, and leaves nothing', async () => {
    expect(await make({ PATH: join(dir, 'nothing') }).create(join(projects, 'shop'))).toMatchObject({
      ok: false,
      error: expect.stringContaining('Git is not installed')
    })
    expect(readdirSync(home)).toEqual([])
  })
})

describe('the sample project', () => {
  it('is a copy, and a second one gets a folder of its own', async () => {
    const before = readFileSync(join(samplePath, 'package.json'), 'utf8')
    const path = join(projects, 'bike-depot')
    expect(await make().sample()).toEqual({ ok: true, path })
    expect(readdirSync(path, { recursive: true }).sort()).toEqual(readdirSync(samplePath, { recursive: true }).sort())
    writeFileSync(join(path, 'package.json'), 'changed')
    expect(readFileSync(join(samplePath, 'package.json'), 'utf8')).toBe(before)
    expect(await make().sample()).toEqual({ ok: true, path: `${path}-2` })
    expect(readFileSync(join(path, 'package.json'), 'utf8')).toBe('changed')
  })
})

describe('a clone', () => {
  it('reports its progress and ends up in the planned folder', async () => {
    const seen: CloneProgress[] = []
    const path = join(projects, 'shop')
    const cloned = await make(localRepository()).clone(ADDRESS, path, (progress) => seen.push(progress))
    expect(cloned).toEqual({ ok: true, path })
    expect(readdirSync(path).sort()).toEqual(['.git', 'package.json'])
    expect(readdirSync(projects)).toEqual(['shop'])
    expect(seen).toContainEqual({ step: 'Receiving objects', percent: 100 })
  })

  it.each(['file:///etc', 'ext::sh -c id', '--upload-pack=id', 'https://token@example.com/a/b'])(
    'does not start Git for %s',
    async (address) => {
      expect(await make().clone(address, join(projects, 'b'), vi.fn())).toMatchObject({ ok: false, canceled: false })
      expect(readdirSync(home)).toEqual([])
    }
  )

  it('lets Git itself refuse any other protocol, also after its configuration replaced the address', async () => {
    const { GIT_ALLOW_PROTOCOL: _allowed, ...env } = localRepository()
    expect(await make(env).clone(ADDRESS, join(projects, 'shop'), vi.fn())).toMatchObject({
      ok: false,
      error: expect.stringContaining("'file' not allowed")
    })
  })

  it('says why it failed, and removes only what it created', async () => {
    mkdirSync(projects)
    writeFileSync(join(projects, 'mine.txt'), 'mine')
    const env = localRepository()
    rmSync(join(dir, 'source'), { recursive: true })
    const failed = await make(env).clone(ADDRESS, join(projects, 'shop'), vi.fn())
    expect(failed).toMatchObject({ ok: false, canceled: false, error: expect.stringContaining('fatal:') })
    expect(readdirSync(projects)).toEqual(['mine.txt'])
  })

  it.skipIf(process.platform === 'win32').each([
    ['Host key verification failed.', 'Host key verification failed. fatal: Could not read from remote repository.'],
    [
      'Connection closed by 192.0.2.1 port 22',
      'Connection closed by 192.0.2.1 port 22 fatal: Could not read from remote repository.'
    ],
    [
      'git@example.com: Permission denied (publickey).',
      'Git could not sign in to this repository. Sign in with Git on this computer, then try again.'
    ]
  ])('gives the reason of ssh: %s', async (line, error) => {
    const script = join(dir, 'ssh.sh')
    writeFileSync(script, `#!/bin/sh\necho '${line}' >&2\nexit 255\n`)
    chmodSync(script, 0o755)
    const start = make({ GIT_SSH_COMMAND: `'${script}'`, GIT_SSH_VARIANT: 'simple' })
    expect(await start.clone('git@example.com:owner/shop.git', join(projects, 'shop'), vi.fn())).toEqual({
      ok: false,
      canceled: false,
      error
    })
    expect(readdirSync(home)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('can be canceled, which ends its processes and keeps other files', async () => {
    mkdirSync(join(projects, 'shop'), { recursive: true })
    writeFileSync(join(projects, 'mine.txt'), 'mine')
    const ssh = slowSsh()
    const start = make(ssh.env)
    const cloning = start.clone('git@example.com:owner/shop.git', join(projects, 'shop'), vi.fn())
    await vi.waitFor(() => expect(ssh.pids()).toHaveLength(2), 10_000)
    // Only one folder is made at a time.
    expect(await start.sample()).toMatchObject({ ok: false, error: expect.stringContaining('still being created') })
    await start.cancel()
    expect(await cloning).toEqual({ ok: false, canceled: true })
    expect(ssh.pids().filter(runs)).toEqual([])
    expect(readdirSync(projects).sort()).toEqual(['mine.txt', 'shop'])
    // The next one can start.
    expect(await start.sample()).toMatchObject({ ok: true })
  })

  it.skipIf(process.platform === 'win32')('removes the folders above it that it created', async () => {
    const ssh = slowSsh()
    const start = make(ssh.env)
    const cloning = start.clone('git@example.com:owner/shop.git', join(projects, 'shop'), vi.fn())
    await vi.waitFor(() => expect(ssh.pids()).toHaveLength(2), 10_000)
    await start.cancel()
    await cloning
    expect(readdirSync(home)).toEqual([])
  })
})

describe('Git', () => {
  it('reads its progress', () => {
    expect(readProgress('Receiving objects:  45% (9/20), 1.20 MiB | 1 MiB/s')).toEqual({
      step: 'Receiving objects',
      percent: 45
    })
    expect(readProgress('remote: Counting objects: 100% (20/20), done.')).toEqual({ step: 'Counting objects', percent: 100 })
    expect(readProgress('remote: Enumerating objects: 20, done.')).toEqual({ step: 'Enumerating objects', percent: null })
    expect(readProgress("Cloning into 'shop'...")).toBeNull()
  })

  it('does not start after an abort', async () => {
    await expect(runGit(['--version'], { cwd: dir, signal: AbortSignal.abort(new Error('Canceled')) })).rejects.toThrow('Canceled')
  })
})

describe('recent projects', () => {
  it('have the time of the last open, and a missing one can be taken off the list', async () => {
    const data = join(dir, 'data')
    mkdirSync(projects)
    writeFileSync(join(dir, 'file'), '')
    const before = Date.now()
    for (const path of [join(dir, 'gone'), join(dir, 'file'), projects]) {
      rememberOpenedProject(data, path)
    }
    const listed = await recentProjects(data)
    expect(listed.map(({ path, missing }) => [path, missing])).toEqual([
      [projects, false],
      [join(dir, 'file'), true],
      [join(dir, 'gone'), true]
    ])
    expect(listed[0]?.openedAt).toBeGreaterThanOrEqual(before)

    forgetRecentProject(data, join(dir, 'gone'))
    expect(readSettings(data)).toMatchObject({ lastProjectPath: projects, recentProjects: [projects, join(dir, 'file')] })
    forgetRecentProject(data, projects)
    const { lastProjectPath, projectsOpenedAt } = readSettings(data)
    expect(lastProjectPath).toBeNull()
    expect(Object.keys(projectsOpenedAt)).toEqual([join(dir, 'file')])
    expect(existsSync(projects)).toBe(true)
  })
})
