import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { WorkspaceCall, WorkspaceMethod, WorkspaceRequest, WorkspaceResult } from '../shared/workspace'
import { initGitProject, writeNextFiles } from './agent-runs.fixtures'
import { ignoresFolderPermissions, openCheckpoints } from './checkpoints.fixtures'
import { createWorkspaceHost } from './workspace'

const PAGE = 'app/page.tsx'

function openWorkspace(project: string) {
  const { host, id: runId, cwd, checkpoints } = openCheckpoints(project)
  const workspace = createWorkspaceHost({
    agentRuns: host,
    checkpoints,
    projectRoot: () => project,
    openedRoot: () => project,
    publishRuns: () => undefined
  })
  const call = <Method extends WorkspaceMethod>(method: Method, request: WorkspaceRequest<Method>) =>
    workspace.handle({ method, request } as WorkspaceCall) as WorkspaceResult<Method>
  const hashOf = (path: string): string => {
    const read = call('read', { runId, path })
    return read.ok ? read.file.hash : ''
  }
  return { host, runId, cwd, workspace, call, hashOf }
}

/** A turn that ended after the user and the agent both changed the page. */
function openConflict() {
  const opened = openWorkspace(initGitProject('one'))
  const { host, runId, cwd, workspace, call, hashOf } = opened
  expect(call('save', { runId, path: PAGE, text: 'user\n', base: hashOf(PAGE) })).toMatchObject({ ok: true })
  writeFileSync(join(cwd, PAGE), 'agent\n')
  expect(host.stop(runId).ok).toBe(true)
  expect(workspace.turnEnded(runId)).toMatchObject([{ path: PAGE, mine: 'user\n', agent: 'agent\n' }])
  return opened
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
})

describe('a file outside the folder of a run', () => {
  it('opens read-only from the rest of the copy and from the open project', () => {
    const repository = initGitProject('one')
    writeFileSync(join(repository, 'README.md'), 'project\n')
    const project = join(repository, 'app')
    const { runId, cwd, call } = openWorkspace(project)
    writeFileSync(join(cwd, '../README.md'), 'copy\n')
    writeFileSync(join(cwd, 'page.tsx'), 'copy\n')

    const beside = { path: '../README.md', text: 'copy\n', editable: false }
    expect(call('read', { runId, path: '../README.md' })).toMatchObject({ ok: true, file: beside })
    const page = join(project, 'page.tsx')
    const opened = call('read', { runId, path: page })
    const text = readFileSync(page, 'utf8')
    expect(text).not.toBe('copy\n')
    // The path stays absolute, because the relative one names the file of the copy.
    expect(opened).toMatchObject({ ok: true, file: { path: page, text, editable: false } })
    expect(call('read', { runId, path: join(repository, 'README.md') })).toMatchObject({ ok: false })

    for (const path of ['../README.md', page]) {
      expect(call('save', { runId, path, text: 'x', base: 'x' })).toMatchObject({ ok: false })
    }
  })
})

describe('the line ends of a file', () => {
  it.each([
    ['LF', 'a\nb\n', true],
    ['CRLF', 'a\r\nb\r\n', true],
    ['none', 'a', true],
    ['CRLF first, then LF', 'a\r\nb\nc\n', false],
    ['LF first, then CRLF', 'a\nb\r\n', false],
    ['CR', 'a\rb\r', false]
  ])('decide whether it can be edited: %s', (_name, text, editable) => {
    const { runId, cwd, call } = openWorkspace(initGitProject('one'))
    writeFileSync(join(cwd, PAGE), text)
    const note = editable ? null : expect.stringContaining('do not all end with LF or all with CRLF')
    expect(call('read', { runId, path: PAGE })).toMatchObject({ ok: true, file: { text, editable, note } })
  })
})

describe('a file that the user and the agent both changed', () => {
  it.skipIf(ignoresFolderPermissions)('keeps the text of the user when it cannot be written', () => {
    const { runId, cwd, workspace, call, hashOf } = openConflict()
    const answer = { runId, path: PAGE, keep: 'mine', text: 'user\n', hash: hashOf(PAGE) } as const
    chmodSync(join(cwd, 'app'), 0o555)
    try {
      expect(call('resolve', answer)).toMatchObject({ ok: false })
    } finally {
      chmodSync(join(cwd, 'app'), 0o755)
    }
    expect(workspace.conflicts(runId)).toMatchObject([{ path: PAGE, mine: 'user\n', agent: 'agent\n' }])
    expect(call('resolve', answer)).toEqual({ ok: true })
    expect(workspace.conflicts(runId)).toEqual([])
    expect(readFileSync(join(cwd, PAGE), 'utf8')).toBe('user\n')
  })

  it.each(['mine', 'agent'] as const)('can be answered when the content of the agent is not text: %s', (keep) => {
    const { runId, cwd, call } = openWorkspace(initGitProject('one'))
    const content = Buffer.from('\ufeffagent\n', 'utf16le')
    writeFileSync(join(cwd, PAGE), content)
    const read = call('read', { runId, path: PAGE })
    expect(read).toMatchObject({ ok: true, file: { kind: 'binary', editable: false } })
    const hash = read.ok ? read.file.hash : null
    expect(call('resolve', { runId, path: PAGE, keep, text: 'user\n', hash })).toEqual({ ok: true })
    expect(readFileSync(join(cwd, PAGE))).toEqual(keep === 'mine' ? Buffer.from('user\n') : content)
  })

  it('has nothing left to choose once the user saved it after the turn', () => {
    const { runId, workspace, call, hashOf } = openConflict()
    expect(call('save', { runId, path: PAGE, text: 'both\n', base: hashOf(PAGE) })).toMatchObject({ ok: true })
    expect(workspace.conflicts(runId)).toEqual([])
  })
})
