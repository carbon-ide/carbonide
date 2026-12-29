import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentRunHost } from '../agent-runs'
import {
  checkedOutBranch,
  createGitHistory,
  findGitDir,
  gitHeadStamp,
  gitIgnoredPaths,
  gitLinkAsFile,
  gitRunsUseWorktree,
  resolveGit
} from './git'
import { GREET, commitAll, git, interruptGit, makeProject, put } from './testkit'

const GREET_PATH = 'lib/greet.ts'

describe('finding git', () => {
  it('takes git on Windows only from an absolute folder in PATH, never by its bare name', () => {
    const tools = mkdtempSync(join(tmpdir(), 'carbonide-tools-'))
    put(tools, 'git.exe', '')
    expect(resolveGit({ PATH: `.;;bin;"${tools}"` }, 'win32')).toBe(join(tools, 'git.exe'))
    expect(resolveGit({ Path: tools }, 'win32')).toBe(join(tools, 'git.exe'))
    expect(resolveGit({ PATH: '.;;bin' }, 'win32')).toBeNull()
    expect(resolveGit({}, 'linux')).toBe('git')
  })
})

describe('finding the git directory', () => {
  it('does not follow a .git file that is too large', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-git-file-'))
    put(root, 'elsewhere/HEAD', 'ref: refs/heads/main\n')
    put(root, '.git', 'gitdir: elsewhere\n')
    // Git refuses this folder because it is not a whole repository, so the file is read here.
    expect(await findGitDir(root)).toBe(join(root, 'elsewhere'))
    put(root, '.git', `gitdir: elsewhere\n${'a'.repeat(1024 * 1024)}`)
    expect(await findGitDir(root)).toBeNull()
  })

  it('follows a .git that is a symlink to a file with a gitdir line', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-git-link-'))
    put(root, 'elsewhere/HEAD', 'ref: refs/heads/main\n')
    put(root, 'link/target', 'gitdir: elsewhere\n')
    symlinkSync(join(root, 'link/target'), join(root, '.git'))
    // Git refuses this folder too, so the link is followed here.
    expect(await findGitDir(root)).toBe(join(root, 'elsewhere'))
  })
})

describe('whether agent runs use a worktree', () => {
  /** Every answer has to be what a real run does. */
  async function usesWorktree(root: string): Promise<boolean> {
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(root)
    if (!started.ok) {
      throw new Error(started.error)
    }
    host.discard(started.run.id)
    const answer = await gitRunsUseWorktree(root)
    const isWorktree = started.run.isolation === 'worktree'
    expect(answer).toBe(isWorktree)
    return isWorktree
  }

  function subfolder(path: string, ignore: string): { top: string; root: string } {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-mono-')))
    put(top, '.gitignore', ignore)
    put(top, `${path}/package.json`, JSON.stringify({ dependencies: { next: '15.0.0' } }))
    put(top, `${path}/app/page.tsx`, 'export default function Page() { return null }\n')
    commitAll(top)
    return { top, root: join(top, path) }
  }

  it('is not so without a repository, or without commits', async () => {
    const root = makeProject()
    expect(await usesWorktree(root)).toBe(false)
    git(root, 'init', '-q', '-b', 'main')
    expect(await usesWorktree(root)).toBe(false)
  })

  it('is so for a normal folder of the repository, also when git ignores files in it', async () => {
    const { root } = subfolder('packages/web', 'next-env.d.ts\n')
    put(root, 'next-env.d.ts', 'declare const env: string\n')
    expect(await usesWorktree(root)).toBe(true)
  })

  it('is not so for a project in an ignored folder, until git tracks its package.json', async () => {
    const { top, root } = subfolder('sandbox/app', 'sandbox/\n')
    expect(await usesWorktree(root)).toBe(false)
    git(top, 'add', '-f', 'sandbox/app/app/page.tsx')
    commitAll(top)
    expect(await usesWorktree(root)).toBe(false)
    git(top, 'add', '-f', 'sandbox/app/package.json')
    commitAll(top)
    expect(await usesWorktree(root)).toBe(true)
  })

  it('is not so when git ignores only what is in the folder', async () => {
    const { root } = subfolder('sandbox/app', 'sandbox/app/*\n')
    expect(await usesWorktree(root)).toBe(false)
  })
})

describe('which paths git ignores', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('leaves out committed files, also when a rule matches them', async () => {
    const root = makeProject({ '.gitignore': 'lib/\ngen.ts\n' })
    git(root, 'init', '-q', '-b', 'main')
    git(root, 'add', '-f', GREET_PATH)
    commitAll(root)
    const paths = ['app/page.tsx', GREET_PATH, 'lib/new.ts', 'gen.ts']
    expect(await gitIgnoredPaths(root, paths)).toEqual({ ignored: ['lib/new.ts', 'gen.ts'], failed: false })
  })

  it('answers when a file is in the place of a folder', async () => {
    const root = makeProject({ '.gitignore': 'gen.ts\n', '.carbon': '' })
    commitAll(root)
    const paths = ['.carbon/skills/update/SKILL.md', 'gen.ts']
    expect(await gitIgnoredPaths(root, paths)).toEqual({ ignored: ['gen.ts'], failed: false })
  })

  it('follows a .gitignore that a sparse checkout has only in the index', async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-sparse-')))
    put(top, '.gitignore', '.carbon/\ngen.ts\n')
    put(top, 'frontend/package.json', '{}')
    commitAll(top)
    git(top, 'sparse-checkout', 'set', '--no-cone', '/frontend/')
    expect(existsSync(join(top, '.gitignore'))).toBe(false)
    const paths = ['package.json', 'gen.ts', '.carbon/briefs/files/gen.ts.json']
    expect(await gitIgnoredPaths(join(top, 'frontend'), paths)).toEqual({ ignored: paths.slice(1), failed: false })

    // Cone mode has that file on disk, so the first question does without the index.
    // `set` knows `--cone` only since Git 2.35.
    git(top, 'sparse-checkout', 'init', '--cone')
    git(top, 'sparse-checkout', 'set', 'frontend')
    expect(existsSync(join(top, '.gitignore'))).toBe(true)
    expect(await gitIgnoredPaths(join(top, 'frontend'), paths)).toEqual({ ignored: paths.slice(1), failed: false })
    if (process.platform !== 'win32') {
      interruptGit('*"check-ignore -z --no-index"*', 1, 'exit 128')
      expect(await gitIgnoredPaths(join(top, 'frontend'), paths)).toEqual({ ignored: [], failed: true })
    }
  })

  it('is unknown without a repository', async () => {
    expect(await gitIgnoredPaths(makeProject(), [GREET_PATH])).toEqual({ ignored: [], failed: true })
  })
})

describe('a link in git without links on disk', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  /**
   * Puts a git first in PATH that notes the arguments of each command, and fails the ones with `failing` in them. The
   * arguments are matched with a space after them, so `--batch ` does not match `--batch-check`.
   */
  function noteCommands(failing = 'nothing'): () => string[] {
    const path = process.env.PATH ?? ''
    const real = path.split(delimiter).map((folder) => join(folder, 'git')).find((file) => existsSync(file))
    const tools = mkdtempSync(join(tmpdir(), 'carbonide-git-'))
    const log = join(tools, 'commands')
    put(tools, 'commands', '')
    put(
      tools,
      'git',
      `#!/bin/sh
case "$* " in *'${failing}'*) echo "$* (failed)" >> '${log}'; exit 128;; esac
echo "$*" >> '${log}'
exec '${real}' "$@"
`
    )
    chmodSync(join(tools, 'git'), 0o755)
    vi.stubEnv('PATH', `${tools}${delimiter}${path}`)
    return () => readFileSync(log, 'utf8').split('\n').filter(Boolean)
  }

  it('has no target when its text is longer than a path can be', async () => {
    const root = makeProject()
    git(root, 'init', '-q')
    git(root, 'config', 'core.symlinks', 'false')
    const record = (text: string): void => {
      put(root, 'AGENTS.md', text)
      const id = git(root, 'hash-object', '-w', 'AGENTS.md').trim()
      git(root, 'update-index', '--add', '--cacheinfo', `120000,${id},AGENTS.md`)
    }
    record('a'.repeat(4096))
    expect(await gitLinkAsFile(root, 'AGENTS.md')).toEqual({ target: 'a'.repeat(4096) })
    record('a'.repeat(4097))
    expect(await gitLinkAsFile(root, 'AGENTS.md')).toEqual({ target: null })
  })

  it.skipIf(process.platform === 'win32')('is not loaded when its text is longer than a path can be', async () => {
    const root = makeProject()
    git(root, 'init', '-q')
    git(root, 'config', 'core.symlinks', 'false')
    const reads: number[] = []
    for (const length of [4096, 4097]) {
      put(root, 'AGENTS.md', 'a'.repeat(length))
      const id = git(root, 'hash-object', '-w', 'AGENTS.md').trim()
      git(root, 'update-index', '--add', '--cacheinfo', `120000,${id},AGENTS.md`)
      const commands = noteCommands()
      await gitLinkAsFile(root, 'AGENTS.md')
      reads.push(commands().filter((command) => command.endsWith('cat-file --batch')).length)
      vi.unstubAllEnvs()
    }
    expect(reads).toEqual([1, 0])
  })

  it('gets an answer when the command line is too long to start git', async () => {
    const root = makeProject()
    expect(await gitLinkAsFile(root, 'a'.repeat(4 * 1024 * 1024))).toBeNull()
    git(root, 'init', '-q')
    expect(await gitLinkAsFile(root, 'a'.repeat(4 * 1024 * 1024))).toBe('unknown')
  })

  it.skipIf(process.platform === 'win32').each(['ls-files', 'config --type', 'cat-file --batch-check', 'cat-file --batch '])(
    'is unknown when git %s fails in a repository, and only there',
    async (failing) => {
      const root = makeProject({ 'AGENTS.md': 'CLAUDE.md' })
      git(root, 'init', '-q')
      git(root, 'config', 'core.symlinks', 'false')
      const id = git(root, 'hash-object', '-w', 'AGENTS.md').trim()
      git(root, 'update-index', '--add', '--cacheinfo', `120000,${id},AGENTS.md`)
      expect(await gitLinkAsFile(root, 'AGENTS.md')).toEqual({ target: 'CLAUDE.md' })
      const commands = noteCommands(failing)
      expect(await gitLinkAsFile(root, 'AGENTS.md')).toBe('unknown')
      const noted = commands()
      expect(noted[0]).toContain('ls-files')
      expect(noted.filter((command) => command.endsWith('(failed)'))).toEqual([expect.stringContaining(failing)])
      // Nothing runs after the failure, so it is what made the answer unknown.
      expect(noted.at(-1)).toContain(failing)
      expect(await gitLinkAsFile(makeProject(), 'AGENTS.md')).toBeNull()
    }
  )

  it('is unknown when git cannot find the blob of the link', async () => {
    const root = makeProject()
    git(root, 'init', '-q')
    git(root, 'config', 'core.symlinks', 'false')
    git(root, 'update-index', '--add', '--cacheinfo', `120000,${'a'.repeat(40)},AGENTS.md`)
    expect(await gitLinkAsFile(root, 'AGENTS.md')).toBe('unknown')
  })

  it('is unknown in a repository, and only there, when git is not installed', async () => {
    const [plain, repository] = [makeProject(), makeProject()]
    git(repository, 'init', '-q')
    vi.stubEnv('PATH', mkdtempSync(join(tmpdir(), 'carbonide-empty-')))
    expect(await gitLinkAsFile(plain, 'AGENTS.md')).toBeNull()
    expect(await gitLinkAsFile(join(repository, 'lib'), 'AGENTS.md')).toBe('unknown')
  })
})

describe('the branch that is checked out', () => {
  it.each([
    ['a branch', 'ref: refs/heads/feat/shell\n', 'feat/shell'],
    ['a detached HEAD', 'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3\n', null],
    ['the reftable format', 'ref: refs/heads/.invalid\n', null]
  ])('is read from %s', (_what, head, branch) => {
    const gitDir = mkdtempSync(join(tmpdir(), 'carbonide-branch-'))
    put(gitDir, 'HEAD', head)
    expect(checkedOutBranch(gitDir)).toBe(branch)
  })
})

describe('noticing that HEAD moved', () => {
  it('looks at the tables of a worktree and at those of the main git directory', () => {
    // Written by hand, because git before 2.45 does not know the reftable format.
    const main = mkdtempSync(join(tmpdir(), 'carbonide-reftable-'))
    const gitDir = join(main, 'worktrees/tree')
    put(gitDir, 'HEAD', 'ref: refs/heads/.invalid\n')
    put(gitDir, 'commondir', '../..\n')
    put(gitDir, 'reftable/tables.list', '0x01-0x01-aaaaaaaa.ref\n')
    put(main, 'reftable/tables.list', '0x01-0x01-aaaaaaaa.ref\n')
    const first = gitHeadStamp(gitDir)
    put(main, 'reftable/tables.list', '0x01-0x02-bbbbbbbb.ref\n')
    const second = gitHeadStamp(gitDir)
    put(gitDir, 'reftable/tables.list', '0x01-0x02-cccccccc.ref\n')
    expect(new Set([first, second, gitHeadStamp(gitDir)]).size).toBe(3)
  })

  it('reads the branch that HEAD names, but never a file outside the git directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-escape-'))
    const gitDir = join(root, '.git')
    put(gitDir, 'refs/heads/main', 'inside')
    put(root, 'outside', 'outside')
    put(gitDir, 'HEAD', 'ref: refs/heads/main\n')
    expect(gitHeadStamp(gitDir)).toMatch(/\|inside$/)
    put(gitDir, 'HEAD', 'ref: refs/../../outside\n')
    expect(gitHeadStamp(gitDir)).toMatch(/\|$/)
  })

  it('does not read a branch that is too large', () => {
    const gitDir = mkdtempSync(join(tmpdir(), 'carbonide-large-'))
    put(gitDir, 'HEAD', 'ref: refs/heads/main\n')
    put(gitDir, 'refs/heads/main', 'a'.repeat(1024 * 1024 + 1))
    expect(gitHeadStamp(gitDir)).toMatch(/\|$/)
  })

  it('does not read a file that is too large through a symlinked folder', () => {
    const gitDir = mkdtempSync(join(tmpdir(), 'carbonide-linked-'))
    const elsewhere = mkdtempSync(join(tmpdir(), 'carbonide-elsewhere-'))
    put(gitDir, 'refs/heads/other', '')
    symlinkSync(elsewhere, join(gitDir, 'refs/heads/x'), 'junction')
    put(gitDir, 'HEAD', 'ref: refs/heads/x/main\n')
    put(elsewhere, 'main', 'a'.repeat(1024 * 1024))
    expect(gitHeadStamp(gitDir)).toMatch(/\|a+$/)
    put(elsewhere, 'main', 'a'.repeat(1024 * 1024 + 1))
    expect(gitHeadStamp(gitDir)).toMatch(/\|$/)
  })

  it.skipIf(process.platform === 'win32')('does not wait for a file that is not a regular one', () => {
    const gitDir = mkdtempSync(join(tmpdir(), 'carbonide-pipe-'))
    put(gitDir, 'HEAD', 'ref: refs/heads/main\n')
    put(gitDir, 'refs/heads/other', '')
    put(gitDir, 'reftable/other', '')
    // A blocking read of a pipe that nobody writes to would never return.
    execFileSync('mkfifo', [join(gitDir, 'refs/heads/main'), join(gitDir, 'reftable/tables.list')])
    expect(gitHeadStamp(gitDir)).toBe('|ref: refs/heads/main|||')
  })
})

describe('choosing the repository', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('uses the folder it runs in, whatever repository the environment names', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'carbonide-elsewhere-'))
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) {
      vi.stubEnv(name, join(elsewhere, name))
    }
    const root = makeProject()
    commitAll(root)
    const id = git(root, 'rev-parse', `HEAD:${GREET_PATH}`).trim()
    const version = { id, path: GREET_PATH }
    expect(await createGitHistory(root).committed([version])).toEqual({ found: new Set([id]), unknown: new Set() })
    expect(readdirSync(elsewhere)).toEqual([])
  })
})

describe.skipIf(process.platform === 'win32')('walking the history', () => {
  const path = process.env.PATH ?? ''

  afterEach(() => {
    process.env.PATH = path
  })

  /** Puts a git first in PATH that notes each walk, and that never finishes one when `slow` is set. */
  function noteWalks(slow: boolean): () => number {
    const real = path.split(delimiter).map((folder) => join(folder, 'git')).find((file) => existsSync(file))
    const tools = mkdtempSync(join(tmpdir(), 'carbonide-git-'))
    const log = join(tools, 'walks')
    put(tools, 'walks', '')
    put(
      tools,
      'git',
      `#!/bin/sh\ncase "$*" in *rev-list*) echo walk >> '${log}'${slow ? '; exec sleep 20' : ''};; esac\nexec '${real}' "$@"\n`
    )
    chmodSync(join(tools, 'git'), 0o755)
    process.env.PATH = `${tools}${delimiter}${path}`
    return () => readFileSync(log, 'utf8').split('\n').length - 1
  }

  it('does not start for a version this clone does not have', async () => {
    const root = makeProject()
    commitAll(root)
    const walks = noteWalks(false)
    const version = { id: 'a'.repeat(40), path: GREET_PATH }
    expect(await createGitHistory(root).committed([version])).toEqual({ found: new Set(), unknown: new Set() })
    expect(walks()).toBe(0)
  })

  it('is not repeated for the same HEAD after it ran out of time', async () => {
    const root = makeProject()
    commitAll(root)
    const id = git(root, 'rev-parse', `HEAD:${GREET_PATH}`).trim()
    const walks = noteWalks(true)
    const history = createGitHistory(root, 200)
    const version = { id, path: GREET_PATH }
    expect(await history.committed([version])).toEqual({ found: new Set(), unknown: new Set([id]) })
    expect(await history.committed([version])).toEqual({ found: new Set(), unknown: new Set([id]) })
    expect(walks()).toBe(1)

    process.env.PATH = path
    put(root, GREET_PATH, `${GREET}// More\n`)
    commitAll(root)
    expect(await history.committed([version])).toEqual({ found: new Set([id]), unknown: new Set() })
  })

  it('tells a project without commits from one where git cannot run', async () => {
    const root = makeProject()
    const version = { id: 'a'.repeat(40), path: GREET_PATH }
    const none = { found: new Set(), unknown: new Set() }
    expect(await createGitHistory(root).committed([version])).toEqual(none)
    git(root, 'init', '-q', '-b', 'main')
    expect(await createGitHistory(root).committed([version])).toEqual(none)
    process.env.PATH = mkdtempSync(join(tmpdir(), 'carbonide-no-git-'))
    const unknown = new Set([version.id])
    expect(await createGitHistory(root).committed([version])).toEqual({ found: new Set(), unknown })
  })

  it('never runs a program that the config of the project names', async () => {
    const root = makeProject()
    commitAll(root)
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
    put(tools, 'program', `${script.join('\n')}\n`)
    chmodSync(program, 0o755)
    // Windows line endings, so the search for versions that are stored differently runs too.
    put(root, GREET_PATH, GREET.replaceAll('\n', '\r\n'))
    git(root, 'add', '-A')
    git(root, '-c', `gpg.program=${program}`, 'commit', '-q', '-S', '-m', 'Signed')
    rmSync(ran)
    git(root, 'config', 'gpg.program', program)
    git(root, 'config', 'log.showSignature', 'true')
    git(root, 'config', 'filter.x.clean', program)
    put(root, '.gitattributes', '*.ts filter=x\n')
    put(root, GREET_PATH, 'export const changed = 1\n')

    const history = createGitHistory(root)
    const id = git(root, 'rev-parse', `HEAD~1:${GREET_PATH}`).trim()
    const versions = [id, 'a'.repeat(40)].map((version) => ({ id: version, path: GREET_PATH }))
    expect(await history.committed(versions)).toEqual({ found: new Set([id]), unknown: new Set() })
    expect(await history.read([id])).toEqual(new Map([[id, GREET]]))
    expect(existsSync(ran)).toBe(false)
    // Git does run the program for a plain command, so the test proves something.
    git(root, 'log', '-1')
    expect(existsSync(ran)).toBe(true)
  })
})
