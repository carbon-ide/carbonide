import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GIT_MISSING_WARNING } from '../shared/agent-runs'
import { createAgentRunHost } from './agent-runs'
import { canCreateSymlink, folderBytes, git, initGitProject, writeNextFiles } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'

describe('agent runs in unusual projects', () => {
  it('refuses to replace a folder that still contains node_modules', () => {
    const project = initGitProject('keep-modules')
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
    expect(host.stop(started.run.id).ok).toBe(true)
    mkdirSync(join(project, 'config/node_modules'))
    writeFileSync(join(project, 'config/node_modules/private-data'), 'keep\n')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'config/node_modules/private-data'), 'utf8')).toBe('keep\n')
    expect(readFileSync(join(project, 'config/value.ts'), 'utf8')).toContain('value = 1')
    host.discard(started.run.id)
  })

  it('reviews a run after restart even when the saved pid is still alive', () => {
    const project = initGitProject('owner-stop')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const metaPath = join(runsDir, started.run.id, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { ownerPid: number }
    record.ownerPid = process.ppid
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const other = createAgentRunHost({ runsDir })
    expect(other.list()[0]?.status).toBe('review')
    expect(other.stop(started.run.id).ok).toBe(true)
    other.discard(started.run.id)
  })

  it('accepts a run when an ignored symlink appears after stop', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('late-venv')
    writeFileSync(join(project, '.gitignore'), '.venv\n')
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
    expect(host.stop(started.run.id).ok).toBe(true)
    symlinkSync('/usr/bin/python3', join(started.run.cwd, '.venv'))
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
    expect(existsSync(join(project, '.venv'))).toBe(false)
  })

  it('accepts a top-level edit when the project was opened through a symlink', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('linked-root')
    const link = join(mkdtempSync(join(tmpdir(), 'carbonide-link-')), 'app')
    symlinkSync(project, link)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(link)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' }, private: true }))
    expect(host.stop(started.run.id).ok).toBe(true)
    expect(host.accept(started.run.id, link).ok).toBe(true)
    expect(readFileSync(join(project, 'package.json'), 'utf8')).toContain('"private":true')
  })

  it('copies an edit to a committed file that also matches gitignore', () => {
    const project = initGitProject('tracked-ignored')
    writeFileSync(join(project, '.gitignore'), '.env*\n')
    writeFileSync(join(project, '.env.example'), 'example=1\n')
    git(project, ['add', '-f', '.gitignore', '.env.example'])
    git(project, ['commit', '-m', 'env'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, '.env.example'), 'example=2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('.env.example')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, '.env.example'), 'utf8')).toBe('example=2\n')
  })

  it('starts a folder without git when one directory cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = mkdtempSync(join(tmpdir(), 'carbonide-unreadable-copy-'))
    writeNextFiles(project, 'copy')
    mkdirSync(join(project, 'pgdata'))
    writeFileSync(join(project, 'pgdata/data'), 'keep\n')
    chmodSync(join(project, 'pgdata'), 0o000)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    chmodSync(join(project, 'pgdata'), 0o755)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning).toContain('pgdata')
    expect(existsSync(join(started.run.cwd, 'pgdata'))).toBe(false)
    host.discard(started.run.id)
  })

  it('reviews a run after restart when its saved pid belongs to another program', () => {
    const project = initGitProject('reused-pid')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const metaPath = join(runsDir, started.run.id, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { ownerPid: number; startedAt: number; status: string }
    record.ownerPid = process.ppid
    record.startedAt = 1
    record.status = 'running'
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const restarted = createAgentRunHost({ runsDir })
    expect(restarted.list()[0]?.status).toBe('review')
    expect(restarted.stop(started.run.id).ok).toBe(true)
    restarted.discard(started.run.id)
  })

  it('does not run a git filter defined in a submodule config', () => {
    if (process.platform === 'win32') {
      return
    }
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-filter-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-filter-child-'))
    const marker = join(tmpdir(), `carbonide-sub-filter-${Date.now()}`)
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    writeFileSync(join(child, '.gitattributes'), 'index.ts filter=demo\n')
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
    const submodule = join(parent, 'libs/ui')
    git(submodule, ['config', 'filter.demo.clean', `sh -c 'touch "${marker}"; cat'`])
    git(submodule, ['config', 'filter.demo.smudge', 'cat'])
    writeFileSync(join(submodule, 'index.ts'), 'export const ui = 2\n')
    rmSync(marker, { force: true })
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok).toBe(true)
    expect(existsSync(marker)).toBe(false)
    if (started.ok) {
      host.discard(started.run.id)
    }
  })

  it('deletes a removed folder even when ignored files remain in it', () => {
    const project = initGitProject('ignored-leftover')
    mkdirSync(join(project, 'packages/legacy'), { recursive: true })
    writeFileSync(join(project, 'packages/legacy/a.ts'), 'export const a = 1\n')
    writeFileSync(join(project, '.gitignore'), 'node_modules\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'legacy'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'packages/legacy/node_modules'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'packages/legacy/node_modules/x'), 'ignored\n')
    git(started.run.cwd, ['rm', 'packages/legacy/a.ts'])
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('packages/legacy/a.ts')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(existsSync(join(project, 'packages/legacy/a.ts'))).toBe(false)
  })

  it('retries cleanup of a finished run after a restart', () => {
    const project = initGitProject('settled-cleanup')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const id = '22222222-2222-4222-8222-222222222222'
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
          status: 'review',
          gitRoot: project,
          worktreeRoot: tree,
          snapshot: {},
          worktreeSnapshot: null,
          startLinks: {},
          reviewSnapshot: {},
          ownerPid: process.pid,
          starting: false,
          settled: 'accepted'
        },
        null,
        2
      )}\n`
    )
    const host = createAgentRunHost({ runsDir })
    expect(host.list()).toEqual([])
    expect(existsSync(tree)).toBe(false)
  })

  it('removes the old spelling after an uncommitted case-only rename', () => {
    const project = initGitProject('linux-case')
    writeFileSync(join(project, 'Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', 'Button.tsx'])
    git(project, ['commit', '-m', 'button'])
    // Case-insensitive disks keep one spelling, and this rename is a Linux case.
    if (existsSync(join(project, 'button.tsx'))) {
      return
    }
    git(project, ['mv', 'Button.tsx', 'button.tsx'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const names = readdirSync(started.run.cwd)
    expect(names).toContain('button.tsx')
    expect(names).not.toContain('Button.tsx')
    host.discard(started.run.id)
  })

  it('refuses to start when the repository config defines a hook or a conditional include', () => {
    const hooked = initGitProject('config-hook')
    git(hooked, ['config', 'hook.demo.event', 'post-checkout'])
    git(hooked, ['config', 'hook.demo.command', 'touch hook-ran'])
    const includeProject = initGitProject('include-if')
    const includeFile = join(includeProject, 'included.config')
    writeFileSync(includeFile, '[filter "demo"]\n\tclean = cat\n')
    git(includeProject, ['config', 'includeIf.gitdir:**/worktrees/**.path', includeFile])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const hookedStart = host.start(hooked)
    const includeStart = host.start(includeProject)
    expect(hookedStart.ok).toBe(false)
    expect(includeStart.ok).toBe(false)
    if (!hookedStart.ok) {
      expect(hookedStart.error).toContain('hook')
    }
    if (!includeStart.ok) {
      expect(includeStart.error).toContain('conditional include')
    }
  })

  it('does not run a global git lfs filter when starting a run', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('lfs-filter')
    writeFileSync(join(project, '.gitattributes'), 'app/page.tsx filter=lfs\n')
    git(project, ['add', '.gitattributes'])
    git(project, ['commit', '-m', 'lfs'])
    const marker = join(tmpdir(), `carbonide-lfs-${Date.now()}`)
    const globalConfig = join(tmpdir(), `carbonide-lfs-config-${Date.now()}`)
    writeFileSync(
      globalConfig,
      `[filter "lfs"]\n\tclean = cat\n\tsmudge = "touch ${marker}; cat"\n\trequired = false\n`
    )
    const previous = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    rmSync(marker, { force: true })
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    try {
      const host = createAgentRunHost({ runsDir })
      const started = host.start(project)
      expect(started.ok).toBe(true)
      expect(existsSync(marker)).toBe(false)
      if (started.ok) {
        expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('lfs-filter')
        host.discard(started.run.id)
      }
    } finally {
      if (previous === undefined) {
        delete process.env.GIT_CONFIG_GLOBAL
      } else {
        process.env.GIT_CONFIG_GLOBAL = previous
      }
      rmSync(marker, { force: true })
      rmSync(globalConfig, { force: true })
    }
  })

  it('leaves submodule build output out of review and accept', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-ignore-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-ignore-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    writeFileSync(join(child, '.gitignore'), 'dist/\nindex.ts\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '-f', '.'])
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
    mkdirSync(join(started.run.cwd, 'libs/ui/dist'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'libs/ui/dist/out.js'), 'built\n')
    symlinkSync('out.js', join(started.run.cwd, 'libs/ui/dist/latest.js'))
    writeFileSync(join(started.run.cwd, 'libs/ui/index.ts'), 'export const ui = 2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('libs/ui/index.ts')
    expect(stopped.run.changed).not.toContain('libs/ui/dist/out.js')
    expect(stopped.run.changed).not.toContain('libs/ui/dist/latest.js')
    expect(host.accept(started.run.id, parent).ok).toBe(true)
    expect(readFileSync(join(parent, 'libs/ui/index.ts'), 'utf8')).toContain('ui = 2')
    expect(existsSync(join(parent, 'libs/ui/dist/out.js'))).toBe(false)
    expect(existsSync(join(parent, 'libs/ui/dist/latest.js'))).toBe(false)
  })

  it('still deletes a listed file when ignored output appears after stop', () => {
    const project = initGitProject('ignored-after-stop')
    mkdirSync(join(project, 'packages/legacy'), { recursive: true })
    writeFileSync(join(project, 'packages/legacy/a.ts'), 'export const a = 1\n')
    writeFileSync(join(project, '.gitignore'), 'dist/\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'legacy'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    git(started.run.cwd, ['rm', '-r', 'packages/legacy'])
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('packages/legacy/a.ts')
    mkdirSync(join(started.run.cwd, 'packages/legacy/dist'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'packages/legacy/dist/out.js'), 'built\n')
    const accepted = host.accept(started.run.id, project)
    if (!accepted.ok) {
      expect(host.accept(started.run.id, project).ok).toBe(true)
    }
    expect(existsSync(join(project, 'packages/legacy/a.ts'))).toBe(false)
  })

  it('starts a run when a submodule contains another submodule', () => {
    const inner = mkdtempSync(join(tmpdir(), 'carbonide-sub-inner-'))
    const mid = mkdtempSync(join(tmpdir(), 'carbonide-sub-mid-'))
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-nested-'))
    writeFileSync(join(inner, 'n.ts'), 'export const n = 1\n')
    git(inner, ['init'])
    git(inner, ['config', 'user.email', 'carbonide@example.com'])
    git(inner, ['config', 'user.name', 'Carbonide'])
    git(inner, ['add', '.'])
    git(inner, ['commit', '-m', 'inner'])
    writeFileSync(join(mid, 'm.ts'), 'export const m = 1\n')
    writeFileSync(join(mid, '.gitignore'), 'dist/\n')
    git(mid, ['init'])
    git(mid, ['config', 'user.email', 'carbonide@example.com'])
    git(mid, ['config', 'user.name', 'Carbonide'])
    git(mid, ['add', '.'])
    git(mid, ['commit', '-m', 'mid'])
    git(mid, ['-c', 'protocol.file.allow=always', 'submodule', 'add', inner, 'vendor/inner'])
    git(mid, ['commit', '-m', 'nested'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', mid, 'libs/ui'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive'])
    git(parent, ['commit', '-m', 'submodule'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'libs/ui/dist'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'libs/ui/dist/out.js'), 'built\n')
    writeFileSync(join(started.run.cwd, 'libs/ui/vendor/inner/n.ts'), 'export const n = 2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('libs/ui/vendor/inner/n.ts')
    expect(stopped.run.changed).not.toContain('libs/ui/dist/out.js')
    host.discard(started.run.id)
  })

  it('starts a run when a submodule is not checked out', () => {
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-empty-child-'))
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-empty-parent-'))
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
    git(parent, ['submodule', 'deinit', '-f', 'libs/ui'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (started.ok) {
      host.discard(started.run.id)
    }
  })

  it('starts a run when the repository config only has the git lfs filter', () => {
    const project = initGitProject('lfs-local')
    git(project, ['config', 'filter.lfs.clean', 'git-lfs clean -- %f'])
    git(project, ['config', 'filter.lfs.smudge', 'git-lfs smudge -- %f'])
    git(project, ['config', 'filter.lfs.process', 'git-lfs filter-process'])
    git(project, ['config', 'filter.lfs.required', 'true'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (started.ok) {
      host.discard(started.run.id)
    }
  })

  it('still refuses a differently cased lfs filter name', () => {
    const project = initGitProject('lfs-cased')
    git(project, ['config', 'filter.LFS.smudge', 'cat'])
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    expect(host.start(project).ok).toBe(false)
  })

  it('refuses an lfs filter name that only looks exempt', () => {
    const project = initGitProject('lfs-formfeed')
    const marker = join(tmpdir(), `carbonide-lfs-formfeed-${Date.now()}`)
    writeFileSync(join(project, '.gitattributes'), '* filter=lfs.clean\fx\n')
    git(project, ['add', '.gitattributes'])
    git(project, ['commit', '-m', 'attrs'])
    git(project, ['config', 'filter.lfs.clean\fx.smudge', `touch ${marker}`])
    git(project, ['config', 'filter.lfs.clean\fx.clean', 'cat'])
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    expect(host.start(project).ok).toBe(false)
    expect(existsSync(marker)).toBe(false)
  })

  it('starts a run when a submodule checkout cannot be read', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-unreadable-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-unreadable-child-'))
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
    writeFileSync(join(parent, 'libs/ui/.git'), 'gitdir: /tmp/carbonide-missing-submodule-git\n')
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning).toContain('libs/ui')
    expect(host.stop(started.run.id).ok).toBe(true)
    host.discard(started.run.id)
  })

  it('keeps a committed submodule file that matches that submodule ignore rule', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-tracked-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-tracked-child-'))
    writeFileSync(join(child, '.gitignore'), '.env*\n')
    writeFileSync(join(child, '.env.example'), 'EXAMPLE=1\n')
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '-f', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    writeFileSync(join(parent, 'libs/ui/.env'), 'SECRET=1\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(existsSync(join(started.run.cwd, 'libs/ui/.env'))).toBe(false)
    expect(existsSync(join(started.run.cwd, 'libs/ui/.env.example'))).toBe(true)
    writeFileSync(join(started.run.cwd, 'libs/ui/.env.example'), 'EXAMPLE=2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('libs/ui/.env.example')
    expect(stopped.run.warning ?? '').not.toContain('libs/ui/.env')
    expect(host.accept(started.run.id, parent).ok).toBe(true)
    expect(readFileSync(join(parent, 'libs/ui/.env.example'), 'utf8')).toBe('EXAMPLE=2\n')
    expect(readFileSync(join(parent, 'libs/ui/.env'), 'utf8')).toBe('SECRET=1\n')
  })

  it('does not warn when a tracked submodule file was deleted', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-deleted-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-deleted-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    writeFileSync(join(child, 'gone.ts'), 'export const gone = 1\n')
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
    rmSync(join(parent, 'libs/ui/gone.ts'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning ?? '').not.toContain('libs/ui/gone.ts')
    expect(existsSync(join(started.run.cwd, 'libs/ui/gone.ts'))).toBe(false)
    host.discard(started.run.id)
  })

  it('accepts an ignored symlink created inside a submodule', () => {
    if (!canCreateSymlink()) {
      return
    }
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-link-ignore-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-link-ignore-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    writeFileSync(join(child, '.gitignore'), '.venv/\n')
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
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'libs/ui/.venv/bin'), { recursive: true })
    symlinkSync('/usr/bin/python3', join(started.run.cwd, 'libs/ui/.venv/bin/python'))
    writeFileSync(join(started.run.cwd, 'libs/ui/index.ts'), 'export const ui = 2\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    expect(host.accept(started.run.id, parent).ok).toBe(true)
    expect(readFileSync(join(parent, 'libs/ui/index.ts'), 'utf8')).toContain('ui = 2')
  })

  it('keeps a staged file that sits in an ignored folder', () => {
    const project = initGitProject('staged-ignore')
    writeFileSync(join(project, '.gitignore'), 'generated/\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    mkdirSync(join(project, 'generated'))
    writeFileSync(join(project, 'generated/api.ts'), 'export const api = 1\n')
    git(project, ['add', '-f', 'generated/api.ts'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'generated/api.ts'), 'utf8')).toContain('api = 1')
    writeFileSync(join(started.run.cwd, 'generated/api.ts'), 'export const api = 2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('generated/api.ts')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'generated/api.ts'), 'utf8')).toContain('api = 2')
  })

  it('stops a run that replaced a submodule symlink with a folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-link-folder-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-link-folder-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    mkdirSync(join(parent, 'packages/shared'), { recursive: true })
    writeFileSync(join(parent, 'packages/shared/index.ts'), 'export const shared = 1\n')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    symlinkSync('../../packages/shared', join(parent, 'libs/ui/shared'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'libs/ui/shared'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'libs/ui/shared/index.ts'), 'export const shared = 2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok, stopped.ok ? '' : stopped.error).toBe(true)
    const accepted = host.accept(started.run.id, parent)
    expect(accepted.ok).toBe(false)
    if (!accepted.ok) {
      expect(accepted.error).toContain('not safe to update')
    }
    host.discard(started.run.id)
  })

  it.skipIf(process.platform === 'win32').each([
    ['is not on the path', null],
    ['is the macOS stub without developer tools', 'xcode-select: note: No developer tools were found, requesting install.'],
    [
      'is the macOS stub with a missing tools folder',
      'xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun'
    ]
  ])('copies the folder when git %s', (_label, message) => {
    const project = mkdtempSync(join(tmpdir(), 'carbonide-no-git-'))
    writeNextFiles(project, 'nogit')
    const bin = mkdtempSync(join(tmpdir(), 'carbonide-no-git-bin-'))
    if (message) {
      writeFileSync(join(bin, 'git'), `#!/bin/sh\necho '${message}' >&2\nexit 1\n`, { mode: 0o755 })
    }
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const previous = process.env.PATH
    process.env.PATH = bin
    try {
      const started = host.start(project)
      expect(started.ok, started.ok ? '' : started.error).toBe(true)
      if (!started.ok) {
        return
      }
      expect(started.run.isolation).toBe('copy')
      expect(started.run.warning).toBe(GIT_MISSING_WARNING)
      expect(folderBytes(started.run.cwd)).toEqual(folderBytes(project))
      expect(host.discard(started.run.id).ok).toBe(true)
    } finally {
      process.env.PATH = previous
    }
  })

  it('warns that committed files in skipped folders are not carried over', () => {
    const project = initGitProject('tracked-skipped')
    mkdirSync(join(project, '.vercel'))
    writeFileSync(join(project, '.vercel/project.json'), '{"projectId":"one"}\n')
    git(project, ['add', '-f', '.vercel/project.json'])
    git(project, ['commit', '-m', 'vercel'])
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(project)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning).toContain('.vercel/project.json')
    writeFileSync(join(started.run.cwd, '.vercel/project.json'), '{"projectId":"two"}\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (stopped.ok) {
      expect(stopped.run.warning).toContain('.vercel/project.json')
      expect(stopped.run.warning).toContain('not reviewed or accepted')
    }
    host.discard(started.run.id)
  })

  it('copies git lfs files outside the opened monorepo folder', () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-lfs-mono-'))
    const project = join(repo, 'apps/web')
    mkdirSync(project, { recursive: true })
    mkdirSync(join(repo, 'packages/assets'), { recursive: true })
    writeNextFiles(project, 'lfs-mono')
    writeFileSync(join(repo, '.gitattributes'), '*.png filter=lfs\n')
    const logo = join(repo, 'packages/assets/logo.png')
    writeFileSync(logo, 'real image\n')
    // An old timestamp lets git trust its index instead of reading the file again.
    const old = new Date(Date.now() - 60_000)
    utimesSync(logo, old, old)
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'carbonide@example.com'])
    git(repo, ['config', 'user.name', 'Carbonide'])
    // An installed git-lfs sets filter.lfs.process for the machine. Git prefers it over clean, even when it is empty.
    git(repo, ['-c', 'filter.lfs.clean=echo pointer', 'add', '.'], {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1'
    })
    git(repo, ['commit', '-m', 'init'])
    expect(git(repo, ['show', 'HEAD:packages/assets/logo.png'])).toBe('pointer')
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(project)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, '../../packages/assets/logo.png'), 'utf8')).toBe('real image\n')
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok, accepted.ok ? '' : accepted.error).toBe(true)
    expect(readFileSync(logo, 'utf8')).toBe('real image\n')
  })

  it('leaves no checkpoint in a repository that was moved before the run was discarded', () => {
    const project = initGitProject('moved-discard')
    const { host, id, workspace, checkpoints } = openCheckpoints(project)
    expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
    expect(host.stop(id).ok).toBe(true)
    const moved = `${project}-moved`
    renameSync(project, moved)
    const refs = (): string => git(moved, ['for-each-ref', '--format=%(refname)', 'refs/carbonide'])
    expect(refs()).toContain(id)
    expect(host.discard(id, false, undefined, moved)).toEqual({ ok: true, run: null })
    expect(refs()).toBe('')
    expect(git(moved, ['worktree', 'list', '--porcelain'])).not.toContain(id)
  })

  it.each([
    { action: 'discard', restarts: false, opened: true },
    { action: 'accept', restarts: false, opened: true },
    { action: 'discard', restarts: true, opened: true },
    { action: 'accept', restarts: true, opened: true },
    { action: 'discard', restarts: true, opened: false }
  ])(
    'leaves no checkpoint in a repository that was moved, used and moved back before $action, restarts: $restarts, opened: $opened',
    ({ action, restarts, opened }) => {
      const project = initGitProject(`moved-back-${action}`)
      const { host: first, runsDir, id, cwd, workspace, checkpoints } = openCheckpoints(project)
      let host = first
      // The next host removes a run without edits by itself.
      writeFileSync(join(cwd, 'edit.txt'), 'edit\n')
      expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
      const moved = `${project}-moved`
      renameSync(project, moved)
      expect(host.workspace(id, moved)).not.toBeNull()
      // This saves the record with the other path.
      expect(host.stop(id, moved).ok).toBe(true)
      renameSync(moved, project)
      if (restarts) {
        if (opened) {
          // The look repairs the link, so the next host sees nothing wrong with it.
          expect(host.workspace(id, project)).not.toBeNull()
        }
        host = createAgentRunHost({ runsDir })
      }
      const refs = (): string => git(project, ['for-each-ref', '--format=%(refname)', 'refs/carbonide'])
      expect(refs()).toContain(id)
      const result =
        action === 'discard' ? host.discard(id, false, undefined, opened ? project : null) : host.accept(id, project)
      expect(result).toMatchObject({ ok: true, run: null })
      expect(refs()).toBe('')
      expect(git(project, ['worktree', 'list', '--porcelain'])).not.toContain(id)
    }
  )

  it.each([
    { action: 'discard', reason: 'a hook' },
    { action: 'accept', reason: 'a hook' },
    { action: 'discard', reason: 'a lock' },
    { action: 'accept', reason: 'a lock' },
    { action: 'discard', reason: 'an unreadable repository' }
  ])('says which checkpoints stay after $action because of $reason', ({ action, reason }) => {
    const project = initGitProject(`kept-refs-${action}`)
    const { host, runsDir, id, cwd, workspace, checkpoints } = openCheckpoints(project)
    expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
    expect(host.stop(id).ok).toBe(true)
    const head = readFileSync(join(project, '.git/HEAD'))
    if (reason === 'a hook') {
      git(project, ['config', 'hook.demo.event', 'reference-transaction'])
      git(project, ['config', 'hook.demo.command', 'touch hook-ran'])
    } else if (reason === 'a lock') {
      // A git that was killed leaves this behind.
      writeFileSync(join(project, '.git/packed-refs.lock'), '')
    } else {
      rmSync(join(project, '.git/HEAD'))
    }
    const result = action === 'discard' ? host.discard(id, false, undefined, project) : host.accept(id, project)
    expect(result.ok).toBe(true)
    expect(existsSync(cwd)).toBe(false)
    // A restart keeps the message too.
    const restarted = createAgentRunHost({ runsDir })
    for (const [run] of [host.list(), restarted.list()]) {
      expect(run).toMatchObject({ settled: `${action}ed`, copyLeft: false, refsKept: true, backups: [] })
      expect(run?.warning).toContain(
        `Git could not remove the hidden references of this run, refs/carbonide/checkpoints/${id}, from the repository`
      )
    }
    expect(restarted.discard(id, false, undefined, project)).toEqual({ ok: true, run: null })
    expect(restarted.list()).toEqual([])
    expect(createAgentRunHost({ runsDir }).list()).toEqual([])
    // The folder of the run stays, so a later start can still delete the references.
    expect(existsSync(join(runsDir, id))).toBe(true)
    writeFileSync(join(project, '.git/HEAD'), head)
    const refs = (): string => git(project, ['for-each-ref', '--format=%(refname)', 'refs/carbonide'])
    expect(refs()).toContain(`${id}/first`)
    rmSync(join(project, '.git/packed-refs.lock'), { force: true })
    if (reason === 'a hook') {
      git(project, ['config', '--remove-section', 'hook.demo'])
    }
    expect(createAgentRunHost({ runsDir }).list()).toEqual([])
    expect(refs()).toBe('')
    expect(existsSync(join(runsDir, id))).toBe(false)
  })

  it('tries to delete kept checkpoints again when the run is dismissed', () => {
    const project = initGitProject('kept-refs-again')
    const { host, runsDir, id, workspace, checkpoints } = openCheckpoints(project)
    expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
    const lock = join(project, '.git/packed-refs.lock')
    writeFileSync(lock, '')
    expect(host.discard(id, false, undefined, project)).toEqual({ ok: true, run: null })
    expect(host.list()).toMatchObject([{ refsKept: true }])
    rmSync(lock)
    expect(host.discard(id, false, undefined, project)).toEqual({ ok: true, run: null })
    expect(git(project, ['for-each-ref', '--format=%(refname)', 'refs/carbonide'])).toBe('')
    expect(existsSync(join(runsDir, id))).toBe(false)
  })

  it('keeps the folder of a run without a record until its checkpoints can be deleted', () => {
    const project = initGitProject('leftover-refs')
    const { runsDir, id, workspace, checkpoints } = openCheckpoints(project)
    expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
    rmSync(join(runsDir, id, 'run.json'))
    const lock = join(project, '.git/packed-refs.lock')
    writeFileSync(lock, '')
    expect(createAgentRunHost({ runsDir }).list()).toEqual([])
    expect(existsSync(join(runsDir, id))).toBe(true)
    rmSync(lock)
    expect(createAgentRunHost({ runsDir }).list()).toEqual([])
    expect(existsSync(join(runsDir, id))).toBe(false)
    expect(git(project, ['for-each-ref', '--format=%(refname)', 'refs/carbonide'])).toBe('')
  })

  it('names the checkpoints after discard when the repository is gone, until the run is dismissed', () => {
    const project = initGitProject('gone-repository')
    const { host, id, workspace, checkpoints } = openCheckpoints(project)
    expect(checkpoints.save(workspace(), 'first')).toEqual({ ok: true })
    rmSync(project, { recursive: true, force: true })
    expect(host.discard(id)).toEqual({ ok: true, run: null })
    expect(host.list()).toMatchObject([
      { settled: 'discarded', refsKept: true, warning: expect.stringContaining(`refs/carbonide/checkpoints/${id}`) }
    ])
    expect(host.discard(id)).toEqual({ ok: true, run: null })
    expect(host.list()).toEqual([])
  })

  it('keeps separate folders that differ only in case when one of them is opened', () => {
    const project = initGitProject('separate-case')
    writeFileSync(join(project, 'CaseProbe'), '1')
    const ignoresCase = existsSync(join(project, 'caseprobe'))
    rmSync(join(project, 'CaseProbe'))
    if (ignoresCase) {
      return
    }
    mkdirSync(join(project, 'web'))
    mkdirSync(join(project, 'Web'))
    writeFileSync(join(project, 'web/page.tsx'), 'export const lower = 1\n')
    writeFileSync(join(project, 'Web/page.tsx'), 'export const upper = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'both'])
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(join(project, 'Web'))
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'page.tsx'), 'utf8')).toContain('upper')
    expect(readFileSync(join(started.run.cwd, '../web/page.tsx'), 'utf8')).toContain('lower')
    host.discard(started.run.id)
  })
})
