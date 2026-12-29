import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { IGNORED_FOLDER_WARNING, NON_GIT_WARNING } from '../shared/agent-runs'
import { createAgentRunHost } from './agent-runs'
import { canCreateSymlink, folderBytes, git, initGitProject, writeNextFiles } from './agent-runs.fixtures'

describe('createAgentRunHost', () => {
  it('keeps a git project edit in the worktree until accept', () => {
    const project = initGitProject('open')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)
    const commits = git(project, ['rev-list', '--count', 'HEAD'])

    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('worktree')
    expect(started.run.cwd).not.toBe(project)
    expect(started.run.warning).toBeNull()

    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(folderBytes(project)).toEqual(before)

    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('app/page.tsx')
    expect(folderBytes(project)).toEqual(before)

    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
    expect(existsSync(started.run.cwd)).toBe(false)
    expect(git(project, ['rev-list', '--count', 'HEAD'])).toBe(commits)
    expect(host.list()).toEqual([])
  })

  it('leaves a git project byte-identical after discard and removes the worktree', () => {
    const project = initGitProject('discard')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)

    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Gone() { return null }\n')
    host.stop(started.run.id)
    const discarded = host.discard(started.run.id)
    expect(discarded.ok).toBe(true)
    expect(folderBytes(project)).toEqual(before)
    expect(existsSync(started.run.cwd)).toBe(false)
    expect(host.list()).toEqual([])
  })

  it('gives two runs separate worktrees', () => {
    const project = initGitProject('two')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })

    const first = host.start(project)
    const second = host.start(project)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) {
      return
    }
    expect(first.run.cwd).not.toBe(second.run.cwd)
    writeFileSync(join(first.run.cwd, 'app/page.tsx'), 'export default function First() { return null }\n')
    expect(readFileSync(join(second.run.cwd, 'app/page.tsx'), 'utf8')).toContain('two')
    host.discard(first.run.id)
    host.discard(second.run.id)
  })

  it('warns for a non-git folder and still waits for accept or discard', () => {
    const project = mkdtempSync(join(tmpdir(), 'carbonide-nongit-'))
    writeNextFiles(project, 'plain')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)

    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('copy')
    expect(started.run.warning).toBe(NON_GIT_WARNING)
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Copied() { return null }\n')
    expect(folderBytes(project)).toEqual(before)

    host.stop(started.run.id)
    expect(folderBytes(project)).toEqual(before)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Copied')
  })

  it('leaves the open project unchanged after stop or a simulated crash', () => {
    const project = initGitProject('crash')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)

    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Crash() { return null }\n')
    host.stop(started.run.id)
    expect(folderBytes(project)).toEqual(before)

    const restarted = createAgentRunHost({ runsDir })
    expect(restarted.list()).toHaveLength(1)
    expect(folderBytes(project)).toEqual(before)
    restarted.discard(started.run.id)
    expect(folderBytes(project)).toEqual(before)
  })

  it('returns an interrupted run for review after a restart', () => {
    const project = initGitProject('reload')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Reload() { return null }\n')

    const restarted = createAgentRunHost({ runsDir })
    const listed = restarted.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]?.status).toBe('review')
    expect(listed[0]?.changed).toContain('app/page.tsx')
    restarted.discard(started.run.id)
  })

  it('isolates a project opened through a symlink', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('linked')
    const link = join(mkdtempSync(join(tmpdir(), 'carbonide-link-')), 'app')
    symlinkSync(project, link)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)

    const started = host.start(link)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.cwd.startsWith(realpathSync(runsDir))).toBe(true)
    expect(started.run.cwd).not.toBe(project)
    expect(started.run.cwd).not.toBe(link)
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Linked() { return null }\n')
    expect(folderBytes(project)).toEqual(before)
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, link)
    expect(accepted.ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Linked')
  })

  it('refuses accept when the isolated copy is gone', () => {
    const project = initGitProject('missing')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Missing() { return null }\n')
    host.stop(started.run.id)
    rmSync(started.run.cwd, { recursive: true, force: true })

    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    if (accepted.ok) {
      return
    }
    expect(accepted.error).toContain('no longer exists')
    expect(folderBytes(project)).toEqual(before)
    expect(host.discard(started.run.id).ok).toBe(true)
  })

  it('refuses accept when the isolated copy cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('unreadable')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    host.stop(started.run.id)
    chmodSync(started.run.cwd, 0o000)
    try {
      const accepted = host.accept(started.run.id, project)
      expect(accepted.ok).toBe(false)
      expect(folderBytes(project)).toEqual(before)
    } finally {
      chmodSync(started.run.cwd, 0o700)
    }
    host.discard(started.run.id)
  })

  it('keeps nested coverage edits and copies them on accept', () => {
    const project = initGitProject('coverage')
    mkdirSync(join(project, 'app/coverage'), { recursive: true })
    writeFileSync(join(project, 'app/coverage/page.tsx'), 'export default function Coverage() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'coverage'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(
      join(started.run.cwd, 'app/coverage/page.tsx'),
      'export default function Nested() { return null }\n'
    )
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('app/coverage/page.tsx')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/coverage/page.tsx'), 'utf8')).toContain('Nested')
  })

  it('creates the runs folder with owner-only permissions', () => {
    if (process.platform === 'win32') {
      return
    }
    const runsDir = join(mkdtempSync(join(tmpdir(), 'carbonide-mode-')), 'runs')
    createAgentRunHost({ runsDir })
    expect(statSync(runsDir).mode & 0o777).toBe(0o700)
  })

  it('ignores a planted run record whose paths leave the runs folder', () => {
    const project = mkdtempSync(join(tmpdir(), 'carbonide-victim-'))
    writeNextFiles(project, 'safe')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const plantedId = 'planted-run'
    mkdirSync(join(runsDir, plantedId))
    writeFileSync(
      join(runsDir, plantedId, 'run.json'),
      `${JSON.stringify(
        {
          id: plantedId,
          projectRoot: project,
          cwd: project,
          isolation: 'copy',
          warning: null,
          status: 'review',
          snapshot: { 'app/page.tsx': '00' }
        },
        null,
        2
      )}\n`
    )
    const host = createAgentRunHost({ runsDir })
    expect(host.list()).toEqual([])
    expect(host.discard(plantedId).ok).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('safe')
  })

  it('ignores a malformed run record instead of breaking list', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    mkdirSync(join(runsDir, 'broken'))
    writeFileSync(
      join(runsDir, 'broken', 'run.json'),
      `${JSON.stringify({ id: 'broken', cwd: join(runsDir, 'broken', 'workspace') })}\n`
    )
    const host = createAgentRunHost({ runsDir })
    expect(host.list()).toEqual([])
  })

  it('retries accept after a partial copy once the destination is writable', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('partial')
    writeFileSync(join(project, 'app/about.tsx'), 'export default function About() { return null }\n')
    mkdirSync(join(project, 'lib'))
    writeFileSync(join(project, 'lib/value.ts'), 'export const value = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'about'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function First() { return null }\n')
    writeFileSync(join(started.run.cwd, 'lib/value.ts'), 'export const value = 2\n')
    host.stop(started.run.id)
    chmodSync(join(project, 'lib'), 0o555)
    const first = host.accept(started.run.id, project)
    expect(first.ok).toBe(false)
    if (!first.ok) {
      expect(first.error).toContain('not writable')
    }
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).not.toContain('First')
    expect(readFileSync(join(project, 'lib/value.ts'), 'utf8')).toContain('value = 1')
    chmodSync(join(project, 'lib'), 0o755)
    const second = host.accept(started.run.id, project)
    expect(second.ok).toBe(true)
    expect(readFileSync(join(project, 'lib/value.ts'), 'utf8')).toContain('value = 2')
  })

  it('looks up git from a trusted working directory', () => {
    const source = readFileSync(new URL('./run-git.ts', import.meta.url), 'utf8')
    expect(source).toContain("spawnSync('git', ['-C', repoCwd, ...GIT_SAFE_ARGS, ...args]")
    expect(source).toContain("'core.fsmonitor=false'")
    expect(source).toContain("'core.hooksPath=/dev/null'")
    expect(source).toContain("'filter.lfs.smudge='")
    expect(source).toContain("'filter.lfs.required=false'")
    expect(source).toContain('cwd: tmpdir()')
    expect(source).toContain("LC_ALL: 'C'")
    expect(readFileSync(new URL('./agent-runs.ts', import.meta.url), 'utf8')).toContain('GIT_STATUS_TIMEOUT_MS')
    const project = initGitProject('gitcwd')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('worktree')
    host.discard(started.run.id)
  })

  it('refuses accept while a run is still running', () => {
    const project = initGitProject('running')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Early() { return null }\n')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    if (accepted.ok) {
      return
    }
    expect(accepted.error).toContain('review')
    expect(folderBytes(project)).toEqual(before)
    expect(existsSync(started.run.cwd)).toBe(true)
    host.discard(started.run.id)
  })

  it('refuses to drop monorepo edits outside the opened folder', () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-'))
    mkdirSync(join(repo, 'apps/web/app'), { recursive: true })
    mkdirSync(join(repo, 'packages/ui'), { recursive: true })
    writeFileSync(join(repo, 'apps/web/package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(repo, 'apps/web/app/page.tsx'), 'export default function Web() { return null }\n')
    writeFileSync(join(repo, 'packages/ui/index.ts'), 'export const ui = 1\n')
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'carbonide@example.com'])
    git(repo, ['config', 'user.name', 'Carbonide'])
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'init'])
    const project = join(repo, 'apps/web')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.cwd.endsWith(join('apps', 'web')) || started.run.cwd.endsWith('apps/web')).toBe(true)
    writeFileSync(join(started.run.cwd, '../../packages/ui/index.ts'), 'export const ui = 2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.warning).toContain('packages/ui/index.ts')
    expect(stopped.run.warning).toContain('Accept is blocked')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(repo, 'packages/ui/index.ts'), 'utf8')).toContain('ui = 1')
    host.discard(started.run.id)
  })

  it('refuses accept when a file is replaced with a symlink', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('symlink-file')
    writeFileSync(join(project, 'CLAUDE.md'), 'keep me\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'claude'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'CLAUDE.md'))
    symlinkSync('AGENTS.md', join(started.run.cwd, 'CLAUDE.md'))
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'CLAUDE.md'), 'utf8')).toBe('keep me\n')
    expect(lstatSync(join(project, 'CLAUDE.md')).isFile()).toBe(true)
    host.discard(started.run.id)
  })

  it('copies existing symlinks into a non-git isolated folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = mkdtempSync(join(tmpdir(), 'carbonide-nongit-link-'))
    writeNextFiles(project, 'plain')
    writeFileSync(join(project, 'AGENTS.md'), 'agents\n')
    symlinkSync('AGENTS.md', join(project, 'CLAUDE.md'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(lstatSync(join(started.run.cwd, 'CLAUDE.md')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(started.run.cwd, 'CLAUDE.md'))).toBe('AGENTS.md')
    host.discard(started.run.id)
  })

  it('applies a case-only rename on accept', () => {
    const project = initGitProject('rename')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(started.run.cwd, 'components/Button.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'components/Button.tsx'))
    writeFileSync(join(started.run.cwd, 'components/button.tsx'), original)
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(true)
    expect(existsSync(join(project, 'components/button.tsx'))).toBe(true)
    host.list()
  })

  it('starts a run when a dirty tracked file cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('stale')
    chmodSync(join(project, 'package.json'), 0o000)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    try {
      const started = host.start(project)
      expect(started.ok).toBe(true)
      if (!started.ok) {
        return
      }
      expect(readFileSync(join(started.run.cwd, 'package.json'), 'utf8')).toContain('next')
      host.discard(started.run.id)
      expect(git(project, ['worktree', 'list'])).not.toContain(runsDir)
    } finally {
      chmodSync(join(project, 'package.json'), 0o644)
    }
  })

  it('removes an emptied folder after accept deletes its last file', () => {
    const project = initGitProject('empty')
    mkdirSync(join(project, 'tmp-only'))
    writeFileSync(join(project, 'tmp-only/gone.ts'), 'export const gone = true\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'tmp'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'tmp-only/gone.ts'))
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(existsSync(join(project, 'tmp-only'))).toBe(false)
  })

  it('accepts added and deleted files', () => {
    const project = initGitProject('add-delete')
    writeFileSync(join(project, 'app/old.tsx'), 'export default function Old() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'old'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/new.tsx'), 'export default function New() { return null }\n')
    rmSync(join(started.run.cwd, 'app/old.tsx'))
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/new.tsx'), 'utf8')).toContain('New')
    expect(existsSync(join(project, 'app/old.tsx'))).toBe(false)
  })

  it('carries uncommitted edits into the worktree', () => {
    const project = initGitProject('dirty')
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Dirty() { return null }\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('Dirty')
    host.discard(started.run.id)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Dirty')
  })

  it('retries accept after a deletion already succeeded', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('delete-retry')
    writeFileSync(join(project, 'app/about.tsx'), 'export default function About() { return null }\n')
    mkdirSync(join(project, 'lib'))
    writeFileSync(join(project, 'lib/old.ts'), 'export const old = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'about'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'lib/old.ts'))
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Later() { return null }\n')
    host.stop(started.run.id)
    chmodSync(join(project, 'lib'), 0o555)
    const first = host.accept(started.run.id, project)
    expect(first.ok).toBe(false)
    if (!first.ok) {
      expect(first.error).toContain('not writable')
    }
    expect(existsSync(join(project, 'lib/old.ts'))).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).not.toContain('Later')
    chmodSync(join(project, 'lib'), 0o755)
    const second = host.accept(started.run.id, project)
    expect(second.ok).toBe(true)
    expect(existsSync(join(project, 'lib/old.ts'))).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Later')
  })

  it('replaces a directory with a file on accept', () => {
    const project = initGitProject('dir-file')
    mkdirSync(join(project, 'config'))
    writeFileSync(join(project, 'config/value.ts'), 'export const value = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'config'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'config'), { recursive: true, force: true })
    writeFileSync(join(started.run.cwd, 'config'), 'export const value = 2\n')
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'config'), 'utf8')).toContain('value = 2')
  })

  it('keeps a distinct case-variant file when a run only adds the other spelling', () => {
    const probe = mkdtempSync(join(tmpdir(), 'carbonide-case-probe-'))
    writeFileSync(join(probe, 'CaseProbe'), '1')
    if (existsSync(join(probe, 'caseprobe'))) {
      return
    }
    const project = initGitProject('case-add')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'components/button.tsx'), 'export function button() { return null }\n')
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'components/Button.tsx'), 'utf8')).toContain('Button')
    expect(readFileSync(join(project, 'components/button.tsx'), 'utf8')).toContain('button')
  })

  it('rebases an absolute project symlink into the isolated copy', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = mkdtempSync(join(tmpdir(), 'carbonide-abs-link-'))
    writeNextFiles(project, 'plain')
    symlinkSync(join(project, 'app/page.tsx'), join(project, 'alias.tsx'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = readFileSync(join(project, 'app/page.tsx'), 'utf8')
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Isolated() { return null }\n')
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toBe(before)
    expect(readlinkSync(join(started.run.cwd, 'alias.tsx')).includes(project)).toBe(false)
    host.discard(started.run.id)
  })

  it('does not write through a committed symlink when the open file replaced it', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('stale-link')
    symlinkSync(join(project, 'app/page.tsx'), join(project, 'alias.tsx'))
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'alias'])
    rmSync(join(project, 'alias.tsx'))
    writeFileSync(join(project, 'alias.tsx'), 'export const alias = 1\n')
    const before = readFileSync(join(project, 'app/page.tsx'), 'utf8')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toBe(before)
    expect(readFileSync(join(started.run.cwd, 'alias.tsx'), 'utf8')).toContain('alias = 1')
    host.discard(started.run.id)
  })

  it('refuses accept after a project symlink is retargeted', () => {
    if (!canCreateSymlink()) {
      return
    }
    const first = initGitProject('canon-a')
    const second = initGitProject('canon-b')
    const link = join(mkdtempSync(join(tmpdir(), 'carbonide-retarget-')), 'app')
    symlinkSync(first, link)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(link)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Moved() { return null }\n')
    host.stop(started.run.id)
    unlinkSync(link)
    symlinkSync(second, link)
    const accepted = host.accept(started.run.id, link)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(second, 'app/page.tsx'), 'utf8')).toContain('canon-b')
    host.discard(started.run.id)
  })

  it('refuses accept when a destination folder is replaced with a symlink', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('dest-link')
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    writeFileSync(join(outside, 'page.tsx'), readFileSync(join(project, 'app/page.tsx')))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Safe() { return null }\n')
    host.stop(started.run.id)
    rmSync(join(project, 'app'), { recursive: true, force: true })
    symlinkSync(outside, join(project, 'app'))
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(outside, 'page.tsx'), 'utf8')).toContain('dest-link')
    host.discard(started.run.id)
  })

  it('refuses accept when an isolated file cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('unread-file')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/secret.tsx'), 'export default function Secret() { return null }\n')
    chmodSync(join(started.run.cwd, 'app/secret.tsx'), 0o000)
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(false)
    chmodSync(join(started.run.cwd, 'app/secret.tsx'), 0o644)
    host.discard(started.run.id)
  })

  it('lists other runs when one worktree cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('list-safe')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const first = host.start(project)
    const second = host.start(project)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) {
      return
    }
    host.stop(first.run.id)
    host.stop(second.run.id)
    chmodSync(first.run.cwd, 0o000)
    try {
      expect(host.list()).toHaveLength(2)
    } finally {
      chmodSync(first.run.cwd, 0o700)
    }
    host.discard(first.run.id)
    host.discard(second.run.id)
  })

  it('refuses accept when isolated edits change after review', () => {
    const project = initGitProject('review-freeze')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Reviewed() { return null }\n')
    host.stop(started.run.id)
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Later() { return null }\n')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(folderBytes(project)).toEqual(before)
    expect(host.list()[0]?.changed).toContain('app/page.tsx')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Later')
  })

  it('refuses accept when replacing a directory would remove a later open-project file', () => {
    const project = initGitProject('dir-conflict')
    mkdirSync(join(project, 'config'))
    writeFileSync(join(project, 'config/value.ts'), 'export const value = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'config'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'config'), { recursive: true, force: true })
    writeFileSync(join(started.run.cwd, 'config'), 'export const value = 2\n')
    host.stop(started.run.id)
    writeFileSync(join(project, 'config/extra.ts'), 'export const extra = 1\n')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'config/value.ts'), 'utf8')).toContain('value = 1')
    expect(readFileSync(join(project, 'config/extra.ts'), 'utf8')).toContain('extra = 1')
    host.discard(started.run.id)
  })

  it('refuses accept while a different project is open', () => {
    const project = initGitProject('owner')
    const other = initGitProject('other')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, other)
    expect(accepted.ok).toBe(false)
    host.discard(started.run.id)
  })

  it('accepts edits made in a monorepo subfolder', () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-accept-'))
    mkdirSync(join(repo, 'apps/web/app'), { recursive: true })
    mkdirSync(join(repo, 'packages/ui'), { recursive: true })
    writeFileSync(join(repo, 'apps/web/package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(repo, 'apps/web/app/page.tsx'), 'export default function Web() { return null }\n')
    writeFileSync(join(repo, 'packages/ui/index.ts'), 'export const ui = 1\n')
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'carbonide@example.com'])
    git(repo, ['config', 'user.name', 'Carbonide'])
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'init'])
    const project = join(repo, 'apps/web')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
    expect(readFileSync(join(repo, 'packages/ui/index.ts'), 'utf8')).toContain('ui = 1')
  })

  it('accepts a run recovered after a restart', () => {
    const project = initGitProject('recover')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Recovered() { return null }\n')
    const restarted = createAgentRunHost({ runsDir })
    expect(restarted.list()[0]?.status).toBe('review')
    expect(restarted.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Recovered')
  })

  it('carries an uncommitted rename into the worktree', () => {
    const project = initGitProject('rename-dirty')
    git(project, ['mv', 'app/page.tsx', 'app/home.tsx'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(existsSync(join(started.run.cwd, 'app/home.tsx'))).toBe(true)
    expect(existsSync(join(started.run.cwd, 'app/page.tsx'))).toBe(false)
    host.discard(started.run.id)
  })

  it('starts when the repo has a gitignored link that points outside it', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('ignored-link')
    writeFileSync(join(project, '.gitignore'), '.venv\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    symlinkSync('/usr/bin/python3', join(project, '.venv'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    host.discard(started.run.id)
  })

  it('ignores gitignored monorepo output when accepting opened-folder edits', () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-ignore-'))
    mkdirSync(join(repo, 'apps/web/app'), { recursive: true })
    mkdirSync(join(repo, 'packages/ui'), { recursive: true })
    writeFileSync(join(repo, '.gitignore'), 'packages/ui/dist\n')
    writeFileSync(join(repo, 'apps/web/package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(repo, 'apps/web/app/page.tsx'), 'export default function Web() { return null }\n')
    writeFileSync(join(repo, 'packages/ui/index.ts'), 'export const ui = 1\n')
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'carbonide@example.com'])
    git(repo, ['config', 'user.name', 'Carbonide'])
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'init'])
    const project = join(repo, 'apps/web')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, '../../packages/ui/dist'), { recursive: true })
    writeFileSync(join(started.run.cwd, '../../packages/ui/dist/index.js'), 'built\n')
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.warning ?? '').not.toContain('Accept is blocked')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('starts when node_modules is a symlink and ignores a later node_modules link', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('modules')
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-modules-'))
    symlinkSync(outside, join(project, 'node_modules'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    symlinkSync(outside, join(started.run.cwd, 'node_modules'))
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('lists and copies .claude edits and a mode-only script change', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('claude-mode')
    mkdirSync(join(project, '.claude'))
    writeFileSync(join(project, '.claude/skill.md'), 'old\n')
    writeFileSync(join(project, 'script.sh'), '#!/bin/sh\n')
    chmodSync(join(project, 'script.sh'), 0o644)
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'skill'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, '.claude/skill.md'), 'new\n')
    chmodSync(join(started.run.cwd, 'script.sh'), 0o755)
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('.claude/skill.md')
    expect(stopped.run.changed).toContain('script.sh')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, '.claude/skill.md'), 'utf8')).toBe('new\n')
    expect(statSync(join(project, 'script.sh')).mode & 0o777).toBe(0o755)
  })

  it('starts a worktree even when post-checkout fails', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('hooks')
    mkdirSync(join(project, '.git/hooks'), { recursive: true })
    writeFileSync(join(project, '.git/hooks/post-checkout'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(project, '.git/hooks/post-checkout'), 0o755)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    host.discard(started.run.id)
  })

  it('does not throw when the runs folder cannot be created', () => {
    const project = initGitProject('no-runs')
    const runsDir = join(mkdtempSync(join(tmpdir(), 'carbonide-runs-file-')), 'runs')
    writeFileSync(runsDir, 'not a folder\n')
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(false)
  })

  it('reviews a run whose saved pid is still alive and discards a run whose isolated copy is gone', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('owner-live')
    const realRuns = mkdtempSync(join(tmpdir(), 'carbonide-runs-real-'))
    const linkParent = mkdtempSync(join(tmpdir(), 'carbonide-runs-link-'))
    const runsDir = join(linkParent, 'runs')
    symlinkSync(realRuns, runsDir)
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const metaPath = join(realRuns, started.run.id, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { ownerPid: number; status: string }
    record.ownerPid = process.ppid
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const other = createAgentRunHost({ runsDir })
    expect(other.list()[0]?.status).toBe('review')
    expect(other.stop(started.run.id).ok).toBe(true)
    rmSync(started.run.cwd, { recursive: true, force: true })
    expect(host.discard(started.run.id).ok).toBe(true)
  })

  it('rebases a committed absolute symlink in a git worktree', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('git-abs-link')
    symlinkSync(join(project, 'app/page.tsx'), join(project, 'alias.tsx'))
    git(project, ['add', 'alias.tsx'])
    git(project, ['commit', '-m', 'alias'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = readFileSync(join(project, 'app/page.tsx'), 'utf8')
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('worktree')
    expect(readlinkSync(join(started.run.cwd, 'alias.tsx')).includes(project)).toBe(false)
    writeFileSync(join(started.run.cwd, 'alias.tsx'), 'export default function Isolated() { return null }\n')
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toBe(before)
    host.discard(started.run.id)
  })

  it('accepts an edit when a clean file mode differs from the fresh checkout', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('filemode')
    git(project, ['config', 'core.filemode', 'false'])
    chmodSync(join(project, 'app/page.tsx'), 0o600)
    expect(git(project, ['status', '--porcelain'])).toBe('')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('does not block accept when the run creates a gitignored file the project already has', () => {
    const project = initGitProject('ignored-file')
    writeFileSync(join(project, '.gitignore'), '.env.local\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    writeFileSync(join(project, '.env.local'), 'SECRET=open\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(existsSync(join(started.run.cwd, '.env.local'))).toBe(false)
    writeFileSync(join(started.run.cwd, '.env.local'), 'SECRET=run\n')
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('app/page.tsx')
    expect(stopped.run.changed).not.toContain('.env.local')
    expect(stopped.run.warning).toContain('.env.local')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, '.env.local'), 'utf8')).toBe('SECRET=open\n')
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('copies an opened folder that the enclosing repository ignores', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-ignored-folder-'))
    writeFileSync(join(root, '.gitignore'), 'playground/\n')
    git(root, ['init'])
    git(root, ['config', 'user.email', 'carbonide@example.com'])
    git(root, ['config', 'user.name', 'Carbonide'])
    git(root, ['add', '.gitignore'])
    git(root, ['commit', '-m', 'ignore'])
    const project = join(root, 'playground')
    mkdirSync(project)
    writeNextFiles(project, 'playground')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('copy')
    expect(started.run.warning).toBe(IGNORED_FOLDER_WARNING)
    expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('playground')
    host.discard(started.run.id)
  })

  it('does not delete open project files when accept retries after a partial cleanup', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('partial-cleanup')
    const before = folderBytes(project)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/extra.tsx'), 'export default function Extra() { return null }\n')
    host.stop(started.run.id)
    chmodSync(started.run.cwd, 0o555)
    const first = host.accept(started.run.id, project)
    expect(first.ok).toBe(false)
    expect(readFileSync(join(project, 'app/extra.tsx'), 'utf8')).toContain('Extra')
    chmodSync(started.run.cwd, 0o755)
    rmSync(join(started.run.cwd, 'app/page.tsx'), { force: true })
    rmSync(join(started.run.cwd, 'package.json'), { force: true })
    host.accept(started.run.id, project)
    expect(folderBytes(project)).toEqual(before)
    expect(readFileSync(join(project, 'app/extra.tsx'), 'utf8')).toContain('Extra')
    host.discard(started.run.id)
  })

  it('refuses to overwrite an open file it cannot read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('unreadable')
    mkdirSync(join(project, 'data'))
    writeFileSync(join(project, 'data/dev.db'), 'secret\n')
    chmodSync(join(project, 'data/dev.db'), 0o000)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      chmodSync(join(project, 'data/dev.db'), 0o644)
      return
    }
    mkdirSync(join(started.run.cwd, 'data'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'data/dev.db'), 'from-run\n')
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, project)
    chmodSync(join(project, 'data/dev.db'), 0o644)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'data/dev.db'), 'utf8')).toBe('secret\n')
    host.discard(started.run.id)
  })

  it('removes a worktree left behind by a start that never finished', () => {
    const project = initGitProject('unfinished')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const id = '11111111-1111-4111-8111-111111111111'
    const runDir = join(runsDir, id)
    const tree = join(runDir, 'tree')
    mkdirSync(runDir, { recursive: true })
    git(project, ['worktree', 'add', '--detach', tree, 'HEAD'])
    writeFileSync(
      join(runDir, 'run.json'),
      `${JSON.stringify(
        {
          id,
          projectRoot: project,
          canonicalRoot: project,
          cwd: tree,
          isolation: 'worktree',
          warning: null,
          status: 'running',
          gitRoot: project,
          worktreeRoot: tree,
          snapshot: {},
          worktreeSnapshot: null,
          startLinks: {},
          reviewSnapshot: null,
          ownerPid: 999999,
          starting: true,
          settled: null
        },
        null,
        2
      )}\n`
    )
    const host = createAgentRunHost({ runsDir })
    expect(host.list()).toEqual([])
    expect(existsSync(tree)).toBe(false)
    expect(git(project, ['worktree', 'list'])).not.toContain(tree)
  })

  it('removes an unfinished start whose saved pid predates this boot', () => {
    const project = initGitProject('unfinished-reboot')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const id = '33333333-3333-4333-8333-333333333333'
    const runDir = join(runsDir, id)
    const tree = join(runDir, 'tree')
    mkdirSync(runDir, { recursive: true })
    git(project, ['worktree', 'add', '--detach', tree, 'HEAD'])
    writeFileSync(
      join(runDir, 'run.json'),
      `${JSON.stringify(
        {
          id,
          projectRoot: project,
          canonicalRoot: project,
          cwd: tree,
          isolation: 'worktree',
          warning: null,
          status: 'running',
          gitRoot: project,
          worktreeRoot: tree,
          snapshot: {},
          worktreeSnapshot: null,
          startLinks: {},
          reviewSnapshot: null,
          ownerPid: process.ppid,
          startedAt: 1,
          starting: true,
          settled: null
        },
        null,
        2
      )}\n`
    )
    const host = createAgentRunHost({ runsDir })
    expect(host.list()).toEqual([])
    expect(existsSync(tree)).toBe(false)
    expect(git(project, ['worktree', 'list'])).not.toContain(tree)
  })

  it('keeps accept available when an ignored file changes after stop', () => {
    const project = initGitProject('ignored-drift')
    writeFileSync(join(project, '.gitignore'), 'dev.log\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    writeFileSync(join(started.run.cwd, 'dev.log'), 'one\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    writeFileSync(join(started.run.cwd, 'dev.log'), 'two\n')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(existsSync(join(project, 'dev.log'))).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('stops a run when an ignored file cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('ignored-unreadable')
    writeFileSync(join(project, '.gitignore'), 'pgdata/\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'pgdata'))
    writeFileSync(join(started.run.cwd, 'pgdata/db'), 'secret\n')
    chmodSync(join(started.run.cwd, 'pgdata/db'), 0o000)
    const stopped = host.stop(started.run.id)
    chmodSync(join(started.run.cwd, 'pgdata/db'), 0o644)
    expect(stopped.ok).toBe(true)
    host.discard(started.run.id)
  })

  it('copies a folder whose contents are ignored', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-sandbox-'))
    writeFileSync(join(root, '.gitignore'), 'sandbox/*\n')
    git(root, ['init'])
    git(root, ['config', 'user.email', 'carbonide@example.com'])
    git(root, ['config', 'user.name', 'Carbonide'])
    git(root, ['add', '.gitignore'])
    git(root, ['commit', '-m', 'ignore'])
    const project = join(root, 'sandbox')
    mkdirSync(project)
    writeNextFiles(project, 'sandbox')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('copy')
    expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('sandbox')
    host.discard(started.run.id)
  })

  it('keeps a tracked link that the user replaced with a folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('link-folder')
    mkdirSync(join(project, 'lib'))
    writeFileSync(join(project, 'lib/a.ts'), 'export const a = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'lib'])
    rmSync(join(project, 'lib'), { recursive: true, force: true })
    mkdirSync(join(project, 'target'))
    writeFileSync(join(project, 'target/a.ts'), 'export const a = 1\n')
    git(project, ['add', 'target'])
    git(project, ['commit', '-m', 'target'])
    rmSync(join(project, 'lib'), { recursive: true, force: true })
    symlinkSync('target', join(project, 'lib'))
    git(project, ['add', 'lib'])
    git(project, ['commit', '-m', 'link'])
    unlinkSync(join(project, 'lib'))
    mkdirSync(join(project, 'lib'))
    writeFileSync(join(project, 'lib/a.ts'), 'export const a = 2\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'lib/a.ts'), 'utf8')).toContain('a = 2')
    host.discard(started.run.id)
  })

  it('blocks accept when a monorepo run changes a symlink outside the opened folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-link-'))
    mkdirSync(join(repo, 'apps/web/app'), { recursive: true })
    mkdirSync(join(repo, 'packages/ui'), { recursive: true })
    writeFileSync(join(repo, 'apps/web/package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(repo, 'apps/web/app/page.tsx'), 'export default function Web() { return null }\n')
    writeFileSync(join(repo, 'packages/ui/index.ts'), 'export const ui = 1\n')
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'carbonide@example.com'])
    git(repo, ['config', 'user.name', 'Carbonide'])
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'init'])
    const project = join(repo, 'apps/web')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    symlinkSync('index.ts', join(started.run.cwd, '../../packages/ui/CLAUDE.md'))
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.warning).toContain('packages/ui/CLAUDE.md')
    expect(host.accept(started.run.id, project).ok).toBe(false)
    host.discard(started.run.id)
  })

  it('accepts a submodule edit when the run also writes an ignored file', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-parent-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    writeFileSync(join(parent, '.gitignore'), 'tsconfig.tsbuildinfo\n')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'libs/ui/index.ts'), 'utf8')).toContain('ui = 1')
    writeFileSync(join(started.run.cwd, 'libs/ui/index.ts'), 'export const ui = 2\n')
    writeFileSync(join(started.run.cwd, 'tsconfig.tsbuildinfo'), '{}\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('libs/ui/index.ts')
    expect(stopped.run.changed).not.toContain('tsconfig.tsbuildinfo')
    expect(host.accept(started.run.id, parent).ok).toBe(true)
    expect(readFileSync(join(parent, 'libs/ui/index.ts'), 'utf8')).toContain('ui = 2')
    expect(existsSync(join(parent, 'tsconfig.tsbuildinfo'))).toBe(false)
  })

  it('marks deleted files on the review snapshot', () => {
    const project = initGitProject('deleted-kind')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'app/page.tsx'))
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changes).toContainEqual({
      path: 'app/page.tsx',
      kind: 'deleted',
      lines: { added: 0, removed: 1 }
    })
    host.discard(started.run.id)
  })

  it('warns when a project link points outside the copied folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = mkdtempSync(join(tmpdir(), 'carbonide-outside-link-'))
    writeNextFiles(project, 'outside')
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-target-'))
    writeFileSync(join(outside, 'logo.png'), 'png')
    symlinkSync(outside, join(project, 'media'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning).toContain('media')
    expect(existsSync(join(started.run.cwd, 'media'))).toBe(false)
    host.discard(started.run.id)
  })

  it('refuses accept after a failed discard left a settled run', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('discard-fail')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    host.stop(started.run.id)
    chmodSync(started.run.cwd, 0o555)
    const discarded = host.discard(started.run.id)
    expect(discarded.ok).toBe(false)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    if (!accepted.ok) {
      expect(accepted.error).toContain('discarded')
    }
    chmodSync(started.run.cwd, 0o755)
    expect(host.discard(started.run.id).ok).toBe(true)
  })

  it('takes a missing review snapshot instead of asking for Stop', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('missing-review')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    host.stop(started.run.id)
    const metaPath = join(runsDir, started.run.id, 'run.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { reviewSnapshot: unknown }
    meta.reviewSnapshot = null
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`)
    const blocked = join(started.run.cwd, 'app/page.tsx')
    chmodSync(blocked, 0o000)
    let restarted: ReturnType<typeof createAgentRunHost>
    try {
      restarted = createAgentRunHost({ runsDir })
    } finally {
      chmodSync(blocked, 0o644)
    }
    const first = restarted.accept(started.run.id, project)
    expect(first.ok).toBe(false)
    if (!first.ok) {
      expect(first.error).toContain('Check the updated list')
      expect(first.error).not.toContain('Stop this run')
    }
    expect(restarted.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('keeps a conflicted working-tree file in the isolated copy', () => {
    const project = initGitProject('conflict')
    git(project, ['checkout', '-b', 'other'])
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Other() { return null }\n')
    git(project, ['commit', '-am', 'other'])
    git(project, ['checkout', '-'])
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Main() { return null }\n')
    git(project, ['commit', '-am', 'main'])
    try {
      git(project, ['merge', 'other'])
    } catch {
      // The merge is expected to stop on a conflict.
    }
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Conflict() { return null }\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('Conflict')
    host.discard(started.run.id)
  })

  it('accepts a run that replaces a file with a folder', () => {
    const project = initGitProject('file-to-folder')
    writeFileSync(join(project, 'config'), 'old\n')
    git(project, ['add', 'config'])
    git(project, ['commit', '-m', 'config'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'config'))
    mkdirSync(join(started.run.cwd, 'config'))
    writeFileSync(join(started.run.cwd, 'config/value.ts'), 'export const value = 1\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'config/value.ts'), 'utf8')).toContain('value = 1')
  })

  it('does not apply a file that becomes ignored during the run', () => {
    const project = initGitProject('became-ignored')
    writeFileSync(join(project, '.env'), 'secret=1\n')
    git(project, ['add', '.env'])
    git(project, ['commit', '-m', 'env'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, '.gitignore'), '.env\n')
    rmSync(join(started.run.cwd, '.env'))
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).not.toContain('.env')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, '.env'), 'utf8')).toBe('secret=1\n')
  })

  it('stops a run when an ignored folder cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('ignored-folder')
    writeFileSync(join(project, '.gitignore'), 'pgdata/\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'pgdata'))
    writeFileSync(join(started.run.cwd, 'pgdata/db'), 'secret\n')
    chmodSync(join(started.run.cwd, 'pgdata'), 0o000)
    const stopped = host.stop(started.run.id)
    chmodSync(join(started.run.cwd, 'pgdata'), 0o755)
    expect(stopped.ok).toBe(true)
    host.discard(started.run.id)
  })

  it('warns when a committed git link points outside the repository', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('outside-git-link')
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-media-'))
    writeFileSync(join(outside, 'logo.png'), 'png')
    mkdirSync(join(project, 'public'))
    symlinkSync(outside, join(project, 'public/media'))
    git(project, ['add', 'public/media'])
    git(project, ['commit', '-m', 'media'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning).toContain('public/media')
    expect(existsSync(join(started.run.cwd, 'public/media'))).toBe(false)
    host.discard(started.run.id)
  })

  it('lets git status run in a copy that contains a submodule', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-status-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-status-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(git(started.run.cwd, ['status', '--porcelain'])).toBe('')
    expect(existsSync(join(started.run.cwd, 'libs/ui/.git'))).toBe(false)
    host.discard(started.run.id)
  })

  it('starts a folder without git when the process language is not English', () => {
    const project = mkdtempSync(join(tmpdir(), 'carbonide-nongit-lang-'))
    writeNextFiles(project, 'lang')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const previous = process.env.LANG
    process.env.LANG = 'de_DE.UTF-8'
    try {
      const started = host.start(project)
      expect(started.ok).toBe(true)
      if (!started.ok) {
        return
      }
      expect(started.run.isolation).toBe('copy')
      host.discard(started.run.id)
    } finally {
      if (previous === undefined) {
        delete process.env.LANG
      } else {
        process.env.LANG = previous
      }
    }
  })

  it('does not write through a committed absolute link replaced by a staged folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('staged-abs-link')
    mkdirSync(join(project, 'src/lib'), { recursive: true })
    writeFileSync(join(project, 'src/lib/a.ts'), 'export const a = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'lib'])
    symlinkSync(join(project, 'src/lib'), join(project, 'lib'))
    git(project, ['add', 'lib'])
    git(project, ['commit', '-m', 'link'])
    unlinkSync(join(project, 'lib'))
    mkdirSync(join(project, 'lib'))
    writeFileSync(join(project, 'lib/a.ts'), 'export const a = 2\n')
    git(project, ['add', 'lib'])
    const before = readFileSync(join(project, 'src/lib/a.ts'), 'utf8')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(project, 'src/lib/a.ts'), 'utf8')).toBe(before)
    expect(readFileSync(join(started.run.cwd, 'lib/a.ts'), 'utf8')).toContain('a = 2')
    host.discard(started.run.id)
  })

  it('replaces or removes a committed link that leads to nothing in the new worktree', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('ignored-link')
    writeFileSync(join(project, '.gitignore'), 'node_modules\n')
    mkdirSync(join(project, 'node_modules'))
    symlinkSync('../app', join(project, 'node_modules/app'))
    symlinkSync('node_modules/app', join(project, 'linked'))
    symlinkSync('missing', join(project, 'deleted'))
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'links'])
    unlinkSync(join(project, 'deleted'))
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(project)
    expect(started).toMatchObject({ ok: true, run: { warning: null } })
    if (!started.ok) {
      return
    }
    expect(readlinkSync(join(started.run.cwd, 'linked'))).toBe('app')
    expect(lstatSync(join(started.run.cwd, 'deleted'), { throwIfNoEntry: false })).toBeUndefined()
    host.discard(started.run.id)
  })

  it.each(['file', 'link'])('starts when a staged %s is in place of a committed folder', (kind) => {
    if (kind === 'link' && !canCreateSymlink()) {
      return
    }
    const project = initGitProject('folder-replaced')
    mkdirSync(join(project, 'config'))
    writeFileSync(join(project, 'config/value.ts'), 'export const value = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'config'])
    rmSync(join(project, 'config'), { recursive: true })
    if (kind === 'link') {
      symlinkSync('app/page.tsx', join(project, 'config'))
    } else {
      writeFileSync(join(project, 'config'), 'plain\n')
    }
    git(project, ['add', '-A'])
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(project)
    expect(started).toMatchObject({ ok: true, run: { isolation: 'worktree', warning: null } })
    if (!started.ok) {
      return
    }
    const copy = join(started.run.cwd, 'config')
    expect(lstatSync(copy).isSymbolicLink()).toBe(kind === 'link')
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(join(project, 'config'), 'utf8'))
    host.discard(started.run.id)
  })

  it('refuses to start when the repository config defines a git filter', () => {
    const project = initGitProject('local-filter')
    const marker = join(project, 'filter-ran')
    git(project, ['config', 'filter.demo.smudge', `sh -c 'touch ${marker}; cat'`])
    git(project, ['config', 'filter.demo.clean', 'cat'])
    writeFileSync(join(project, '.gitattributes'), 'app/page.tsx filter=demo\n')
    git(project, ['add', '.gitattributes'])
    git(project, ['commit', '-m', 'filter'])
    rmSync(marker, { force: true })
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(false)
    expect(existsSync(marker)).toBe(false)
  })

  it('does not run a repository fsmonitor script when starting a run', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('fsmonitor')
    const marker = join(tmpdir(), `carbonide-fsmonitor-${Date.now()}`)
    const script = join(project, 'fsmonitor.sh')
    writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\n`)
    chmodSync(script, 0o755)
    git(project, ['config', 'core.fsmonitor', script])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    expect(existsSync(marker)).toBe(false)
    if (started.ok) {
      host.discard(started.run.id)
    }
  })
})
