import { win32 } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceCall } from '../shared/workspace'
import type { AgentRunHost, RunWorkspace } from './agent-runs'
import type { Checkpoints } from './checkpoints'
import { placeInside } from './run-files'
import { createWorkspaceHost } from './workspace'

const touched = vi.hoisted((): string[] => [])
/** The text of each link on the disk, by its path. */
const links = vi.hoisted(() => new Map<string, string>())

// The host then handles paths as it does on Windows, and every look at the disk is noted. It finds the links and all
// folders, which are the paths without a dot, but no files.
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
          const link = links.get(String(path))
          if (name === 'readlinkSync' && link !== undefined) {
            return link
          }
          if (name === 'lstatSync' && (link !== undefined || !String(path).includes('.'))) {
            return { isSymbolicLink: () => link !== undefined, isFile: () => false }
          }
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
  links.clear()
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
    expect(touched).toEqual([root, `${root}\\app`, `${root}\\app\\page.tsx`])
  })

  it('can also start with the path that the user opened, when that leads to a network path', () => {
    const handle = open('\\\\server\\share\\project', 'Z:\\project')
    const request = { runId: null, path: 'Z:\\project\\app\\page.tsx' }
    expect(handle({ method: 'read', request })).toMatchObject({ missing: true })
    expect(touched.at(-1)).toBe('\\\\server\\share\\project\\app\\page.tsx')
    expect(touched.filter((path) => path.startsWith('Z:'))).toEqual([])
  })

  describe('that is a link or behind one', () => {
    const RUN = 'C:\\runs\\run\\tree'
    const PROJECT = 'C:\\work\\project'
    const calls = (path: string): WorkspaceCall[] => {
      const request = { runId: 'run', path, text: 'x' }
      return [
        { method: 'read', request: { runId: 'run', path } },
        { method: 'save', request: { ...request, base: 'x' } },
        { method: 'resolve', request: { ...request, keep: 'mine', hash: null } }
      ]
    }

    it.each([
      ['a file', `${RUN}\\app\\page.tsx`, '\\\\host\\share\\page.tsx'],
      ['a folder', `${RUN}\\app`, '\\\\host\\share'],
      ['a folder, by a device path', `${RUN}\\app`, '\\\\?\\UNC\\host\\share'],
      ['the whole copy', RUN, '//host/share'],
      ['a folder on another drive', `${RUN}\\app`, 'D:\\host'],
      ['a folder next to the copy', `${RUN}\\app`, '..\\..\\host'],
      ['a folder that has the copy in it', `${RUN}\\app`, '..\\..']
    ])('is refused without a look at the target: %s', (_name, link, target) => {
      links.set(link, target)
      const handle = open(PROJECT, PROJECT, { cwd: RUN, folder: RUN })
      for (const call of calls('app/page.tsx')) {
        expect(handle(call)).toMatchObject({ ok: false, error: expect.stringContaining('link') })
      }
      // Discarding the user's own text does not need the file, and also must not look for it.
      const request = { runId: 'run', path: 'app/page.tsx', keep: 'agent', text: 'x', hash: null } as const
      expect(handle({ method: 'resolve', request })).toEqual({ ok: true })
      expect(touched).not.toEqual([])
      expect(touched.filter((path) => /host|^D:/i.test(path) || path === `${link}\\page.tsx`)).toEqual([])
    })

    it('is refused in the open project too', () => {
      links.set(`${PROJECT}\\app`, '\\\\host\\share')
      const read = open(PROJECT)({ method: 'read', request: { runId: null, path: 'app/page.tsx' } })
      expect(read).toMatchObject({ ok: false, error: expect.stringContaining('outside the workspace') })
      expect(touched.filter((path) => path.includes('host'))).toEqual([])
    })

    it('is refused when a link inside leads on to the network', () => {
      links.set(`${RUN}\\app`, 'lib')
      links.set(`${RUN}\\lib`, '\\\\host\\share')
      const [read] = calls('app/page.tsx').map(open(PROJECT, PROJECT, { cwd: RUN, folder: RUN }))
      expect(read).toMatchObject({ ok: false, error: expect.stringContaining('outside the workspace') })
      expect(touched.filter((path) => path.includes('host'))).toEqual([])
    })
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
      expect(touched.at(-1)).toBe(absolute)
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
