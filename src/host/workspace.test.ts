import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { WorkspaceCall, WorkspaceMethod, WorkspaceRequest, WorkspaceResult } from '../shared/workspace'
import { canCreateSymlink, initGitProject, writeNextFiles } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'
import { createWorkspaceHost } from './workspace'

const PAGE = 'app/page.tsx'

function openWorkspace(project: string) {
  const { host, id: runId, cwd, checkpoints } = openCheckpoints(project)
  const workspace = createWorkspaceHost({
    agentRuns: host,
    checkpoints,
    projectRoot: () => project,
    openedRoot: () => project
  })
  const call = <Method extends WorkspaceMethod>(method: Method, request: WorkspaceRequest<Method>) =>
    workspace.handle({ method, request } as WorkspaceCall) as WorkspaceResult<Method>
  return { runId, cwd, call }
}

describe('the list of files', () => {
  it('has the files of an opened folder that the repository around it ignores', () => {
    const repository = initGitProject('one')
    writeFileSync(join(repository, '.gitignore'), 'playground/\n')
    const project = join(repository, 'playground')
    writeNextFiles(project, 'two')
    mkdirSync(join(project, 'node_modules'))
    writeFileSync(join(project, 'node_modules/x.js'), 'x\n')
    const { runId, call } = openWorkspace(project)
    const listed = { ok: true, paths: [PAGE, 'package.json'] }
    expect(call('files', { runId: null })).toEqual(listed)
    expect(call('files', { runId })).toEqual(listed)
  })

  it('says when it does not have all files', () => {
    const project = initGitProject('one')
    const { call } = openWorkspace(project)
    // Two files are there already, and the list ends at 20,000.
    for (let index = 0; index < 19_998; index += 1) {
      writeFileSync(join(project, `${index}.txt`), '')
    }
    const full = call('files', { runId: null })
    expect(full.ok && [full.paths.length, full.cut]).toEqual([20_000, undefined])
    writeFileSync(join(project, 'zebra.txt'), '')
    const cut = call('files', { runId: null })
    expect(cut.ok && [cut.paths.length, cut.cut]).toEqual([20_000, true])
  })
})

it('shows the changes of a run after its project was moved, and after it was moved back', () => {
  const project = initGitProject('one')
  const { host, id: runId, cwd, checkpoints } = openCheckpoints(project)
  writeFileSync(join(cwd, PAGE), 'new\n')
  const moved = `${project}-moved`
  let opened = moved
  const { handle } = createWorkspaceHost({
    agentRuns: host,
    checkpoints,
    projectRoot: () => opened,
    openedRoot: () => opened
  })
  const look = (): void => {
    expect(handle({ method: 'history', request: { runId } })).toMatchObject({ ok: true, commits: [{ title: 'init' }] })
    const diff = handle({ method: 'diff', request: { runId, scope: { type: 'uncommitted' } } })
    expect(diff).toMatchObject({ ok: true, files: [{ path: PAGE, status: 'edited' }] })
  }
  renameSync(project, moved)
  look()
  renameSync(moved, project)
  opened = project
  look()
})

describe('a file outside the folder of a run', () => {
  it('opens from the rest of the copy and from the open project', () => {
    const repository = initGitProject('one')
    writeFileSync(join(repository, 'README.md'), 'project\n')
    const project = join(repository, 'app')
    const { runId, cwd, call } = openWorkspace(project)
    writeFileSync(join(cwd, '../README.md'), 'copy\n')
    writeFileSync(join(cwd, 'page.tsx'), 'copy\n')

    const beside = { path: '../README.md', text: 'copy\n' }
    expect(call('read', { runId, path: '../README.md' })).toMatchObject({ ok: true, file: beside })
    const page = join(project, 'page.tsx')
    const opened = call('read', { runId, path: page })
    const text = readFileSync(page, 'utf8')
    expect(text).not.toBe('copy\n')
    // The path stays absolute, because the relative one names the file of the copy.
    expect(opened).toMatchObject({ ok: true, file: { path: page, text } })
    expect(call('read', { runId, path: join(repository, 'README.md') })).toMatchObject({ ok: false })
  })
})

describe.skipIf(!canCreateSymlink())('a link in the copy of a run', () => {
  it('that stays in the copy or leads into the open project is read', () => {
    const project = initGitProject('one')
    const { runId, cwd, call } = openWorkspace(project)
    writeFileSync(join(cwd, PAGE), 'copy\n')
    symlinkSync('app', join(cwd, 'relative'))
    symlinkSync(join(cwd, 'relative'), join(cwd, 'absolute'))
    symlinkSync('app/page.tsx', join(cwd, 'file.tsx'))
    symlinkSync(join(project, 'package.json'), join(cwd, 'project.json'))
    for (const [path, text] of [
      ['relative/page.tsx', 'copy\n'],
      ['absolute/page.tsx', 'copy\n'],
      ['file.tsx', 'copy\n'],
      ['project.json', readFileSync(join(project, 'package.json'), 'utf8')]
    ] as const) {
      expect(call('read', { runId, path })).toMatchObject({ ok: true, file: { path, text } })
    }
  })

  it('with .. behind another link leads to the same file as on the disk', () => {
    const { runId, cwd, call } = openWorkspace(initGitProject('one'))
    mkdirSync(join(cwd, 'deep/inner'), { recursive: true })
    writeFileSync(join(cwd, 'target.txt'), 'wrong\n')
    writeFileSync(join(cwd, 'deep/target.txt'), 'right\n')
    symlinkSync('deep/inner', join(cwd, 'd'))
    symlinkSync('d/../target.txt', join(cwd, 'relative.txt'))
    symlinkSync(`${cwd}/d/../target.txt`, join(cwd, 'absolute.txt'))
    symlinkSync('d/../../package.json', join(cwd, 'up.json'))
    symlinkSync('app/page.tsx/../page.tsx', join(cwd, 'behind-file.tsx'))
    symlinkSync('d/../../../../outside.txt', join(cwd, 'outside.txt'))
    for (const path of ['relative.txt', 'absolute.txt', 'up.json']) {
      const text = readFileSync(join(cwd, path), 'utf8')
      expect(call('read', { runId, path })).toMatchObject({ ok: true, file: { path, text } })
    }
    expect(readFileSync(join(cwd, 'relative.txt'), 'utf8')).toBe('right\n')
    expect(call('read', { runId, path: 'behind-file.tsx' })).toMatchObject({ ok: false, missing: true })
    expect(call('read', { runId, path: 'outside.txt' })).toMatchObject({
      error: expect.stringContaining('outside the workspace')
    })
  })

  it('that leaves the copy and comes back is followed only while each step is known', () => {
    const { runId, cwd, call } = openWorkspace(initGitProject('one'))
    symlinkSync(`../../${runId}/${basename(cwd)}/package.json`, join(cwd, 'back.json'))
    // Nothing looks outside, so nobody knows where a step back from this folder leads.
    symlinkSync(`../../elsewhere/../${runId}/${basename(cwd)}/package.json`, join(cwd, 'unknown.json'))
    expect(call('read', { runId, path: 'back.json' })).toMatchObject({ ok: true, file: { path: 'back.json' } })
    expect(call('read', { runId, path: 'unknown.json' })).toMatchObject({
      error: expect.stringContaining('outside the workspace')
    })
  })

  it('that leads to itself is refused, and one to a missing file says so', () => {
    const { runId, cwd, call } = openWorkspace(initGitProject('one'))
    symlinkSync('b', join(cwd, 'a'))
    symlinkSync('a', join(cwd, 'b'))
    symlinkSync('gone.txt', join(cwd, 'c'))
    expect(call('read', { runId, path: 'a' })).toMatchObject({ error: expect.stringContaining('too many links') })
    expect(call('read', { runId, path: 'c' })).toMatchObject({ ok: false, missing: true })
  })

  it('in place of a folder hides the tracked files of that folder from the list', () => {
    const { runId, cwd, call } = openWorkspace(initGitProject('one'))
    renameSync(join(cwd, 'app'), join(cwd, 'moved'))
    symlinkSync('moved', join(cwd, 'app'))
    expect(call('files', { runId })).toEqual({ ok: true, paths: ['moved/page.tsx', 'package.json'] })
  })
})
