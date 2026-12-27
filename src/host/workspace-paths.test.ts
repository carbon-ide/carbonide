import { win32 } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceCall } from '../shared/workspace'
import type { AgentRunHost, RunWorkspace } from './agent-runs'
import type { Checkpoints } from './checkpoints'
import { placeInside } from './run-files'
import { createWorkspaceHost } from './workspace'

const touched = vi.hoisted((): string[] => [])

// The host then handles paths as it does on Windows, and every look at the disk is noted and finds nothing.
vi.mock('node:path', async (original) => {
  const { win32: paths } = await original<typeof import('node:path')>()
  return { ...paths, default: paths }
})
vi.mock('node:fs', async (original) => {
  const actual = await original<Record<string, unknown>>()
  const noted = Object.entries(actual).map(([name, value]) => [
    name,
    typeof value === 'function' && /^[a-z]/.test(name)
      ? (path: unknown) => {
          touched.push(String(path))
          throw Object.assign(new Error('Not found'), { code: 'ENOENT' })
        }
      : value
  ])
  return Object.fromEntries(noted) as Record<string, unknown>
})

const OUTSIDE = [
  '//host/share/page.tsx',
  '\\\\host\\share\\page.tsx',
  '/\\host/share\\page.tsx',
  '\\/host\\share/page.tsx',
  '//C:/work/project/app/page.tsx',
  '\\\\?\\C:\\work\\project\\app\\page.tsx',
  '//?/UNC/host/share/page.tsx',
  '\\\\.\\pipe\\page.tsx',
  'D:\\work\\project\\page.tsx',
  'D:page.tsx',
  'C:\\work\\project-two\\page.tsx',
  '/page.tsx',
  '../page.tsx',
  'app/../../page.tsx'
]

function open(root: string, openedRoot = root, copy = { cwd: root, folder: root }) {
  const run = { id: 'run', ...copy, locked: null } as RunWorkspace
  const host = createWorkspaceHost({
    agentRuns: { relation: () => 'own', workspace: () => run } as unknown as AgentRunHost,
    checkpoints: {} as Checkpoints,
    projectRoot: () => root,
    openedRoot: () => openedRoot,
    publishRuns: () => undefined
  })
  return (call: WorkspaceCall) => host.handle(call)
}

beforeEach(() => {
  touched.length = 0
})

describe('a path on Windows', () => {
  it.each(OUTSIDE)('is refused without a look at the disk or the network: %s', (path) => {
    const handle = open('C:\\work\\project')
    const request = { runId: 'run', path, text: 'x' }
    for (const call of [
      { method: 'read', request: { runId: null, path } },
      { method: 'read', request: { runId: 'run', path } },
      { method: 'save', request: { ...request, base: 'x' } },
      { method: 'resolve', request: { ...request, keep: 'mine', hash: null } },
      { method: 'resolve', request: { ...request, keep: 'agent', hash: null } }
    ] as WorkspaceCall[]) {
      expect(handle(call)).toMatchObject({ ok: false, error: expect.stringContaining('outside the workspace') })
    }
    expect(touched).toEqual([])
  })

  it.each([
    ['C:\\work\\project', 'app/page.tsx'],
    ['C:\\work\\project', 'c:/Work/Project/app/page.tsx'],
    ['\\\\server\\share\\project', 'app/page.tsx'],
    ['\\\\server\\share\\project', '//server/share/project/app/page.tsx']
  ])('is read in a project at %s: %s', (root, path) => {
    expect(open(root)({ method: 'read', request: { runId: null, path } })).toMatchObject({ missing: true })
    expect(touched).toEqual([`${root}\\app\\page.tsx`])
  })

  it('can also start with the path that the user opened, when that leads to a network path', () => {
    const handle = open('\\\\server\\share\\project', 'Z:\\project')
    const request = { runId: null, path: 'Z:\\project\\app\\page.tsx' }
    expect(handle({ method: 'read', request })).toMatchObject({ missing: true })
    expect(touched).toEqual(['\\\\server\\share\\project\\app\\page.tsx'])
  })

  describe('from a run in a subfolder of its copy', () => {
    const read = (path: string) =>
      open('C:\\work\\project', 'C:\\work\\project', { cwd: 'C:\\runs\\run\\apps\\web', folder: 'C:\\runs\\run' })({
        method: 'read',
        request: { runId: 'run', path }
      })

    it.each([
      ['page.tsx', 'C:\\runs\\run\\apps\\web\\page.tsx'],
      ['../../README.md', 'C:\\runs\\run\\README.md'],
      ['C:/work/project/page.tsx', 'C:\\work\\project\\page.tsx']
    ])('is read in the copy or in the open project: %s', (path, absolute) => {
      expect(read(path)).toMatchObject({ missing: true })
      expect(touched).toEqual([absolute])
    })

    it.each([...OUTSIDE.filter((path) => !path.includes('..')), '../../../page.tsx', 'C:\\runs\\run-two\\page.tsx'])(
      'is refused everywhere else without a look at the disk or the network: %s',
      (path) => {
        expect(read(path)).toMatchObject({ ok: false, error: expect.stringContaining('outside the workspace') })
        expect(touched).toEqual([])
      }
    )
  })

  it('on another share, server or drive is outside of a project on a network path', () => {
    for (const path of ['//server/other/project/a.ts', '//host/share/project/a.ts', 'C:/project/a.ts']) {
      expect(placeInside(['\\\\server\\share\\project'], path, win32)).toBeNull()
    }
  })
})
