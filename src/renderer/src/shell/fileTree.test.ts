import { describe, expect, it } from 'vitest'
import type { AgentRunSnapshot } from '../../../shared/agent-runs'
import { changeText, changesToReview, fileTree, folderName, openByDefault, type FileNode } from './fileTree'

function run(fields: Partial<AgentRunSnapshot>): AgentRunSnapshot {
  return {
    id: 'run',
    projectRoot: '/work/app',
    canonicalRoot: '/work/app',
    cwd: '/copies/1',
    isolation: 'worktree',
    warning: null,
    status: 'review',
    changed: [],
    changes: [],
    settled: null,
    copyLeft: false,
    backups: [],
    projectMissing: false,
    ...fields
  }
}

const drawn = (nodes: FileNode[], indent = ''): string[] =>
  nodes.flatMap((node) => [
    `${indent}${node.name}${node.children ? '/' : ''}${node.hasChanges ? ' *' : ''}`,
    ...drawn(node.children ?? [], `${indent}  `)
  ])

describe('the project tree', () => {
  const paths = ['package.json', 'lib/', 'app/', 'app/page.tsx', 'lib/greet.ts', 'app/api/', 'app/api/route.ts', 'empty/']

  it('has the folders first and marks the way to each changed file, also to a new one', () => {
    const changes = changesToReview(
      [
        run({
          changes: [
            { path: 'lib/greet.ts', kind: 'edited', lines: { added: 2, removed: 1 } },
            { path: 'app/new/page.tsx', kind: 'added', lines: { added: 4, removed: 0 } }
          ]
        })
      ],
      '/work/app'
    )
    const tree = fileTree(paths, changes)
    expect(drawn(tree)).toEqual([
      'app/ *',
      '  api/',
      '    route.ts',
      '  new/ *',
      '    page.tsx *',
      '  page.tsx',
      'empty/',
      'lib/ *',
      '  greet.ts *',
      'package.json'
    ])
    expect(openByDefault(tree)).toEqual(['app/', 'app/new/', 'empty/', 'lib/'])
  })

  it.each([
    ['a folder became a file', ['pkg/', 'pkg/child.ts'], ['pkg']],
    ['a file became a folder', ['pkg'], ['pkg', 'pkg/child.ts']]
  ])('tells a file from a folder with the same name when %s', (_when, listed, changed) => {
    const tree = fileTree(listed, new Map(changed.map((path) => [path, { cwd: '/copies/1' }])))
    expect(tree.map(({ path }) => path)).toEqual(['pkg/', 'pkg'])
    expect(tree[0]?.children?.map(({ path }) => path)).toEqual(['pkg/child.ts'])
  })

  it('starts with a large folder closed, unless a change is in it', () => {
    const many = Array.from({ length: 40 }, (_, index) => `docs/${index}.md`)
    expect(openByDefault(fileTree(many, new Map()))).toEqual([])
    expect(openByDefault(fileTree(many, new Map([['docs/3.md', { cwd: '/copies/1' }]])))).toEqual(['docs/'])
  })
})

describe('the changes to review', () => {
  const change = { path: 'a.ts', kind: 'edited' as const, lines: { added: 2, removed: 1 } }

  it('are those of the finished runs of the project that nobody accepted or discarded', () => {
    const changes = changesToReview(
      [
        run({ changes: [change] }),
        run({ changes: [{ ...change, lines: { added: 1, removed: 0 } }] }),
        run({ status: 'running', changes: [{ ...change, path: 'b.ts' }] }),
        run({ settled: 'accepted', changes: [{ ...change, path: 'c.ts' }] }),
        run({ projectRoot: '/other', canonicalRoot: '/other', changes: [{ ...change, path: 'd.ts' }] }),
        run({ projectRoot: '/link', changes: [{ path: 'logo.png', kind: 'edited' }] }),
        run({ changes: [{ path: 'old.ts', kind: 'deleted', lines: { added: 0, removed: 5 } }] })
      ],
      '/work/app'
    )
    expect([...changes].map(([path, entry]) => `${path} ${changeText(entry)}`)).toEqual([
      'a.ts +3 -1',
      'logo.png changed',
      'old.ts deleted'
    ])
  })

  it('name only the side that has lines', () => {
    expect(changeText({ cwd: '', lines: { added: 0, removed: 12 } })).toBe('-12')
    expect(changeText({ cwd: '', lines: { added: 0, removed: 0 } })).toBe('changed')
  })
})

it('names a folder on every system', () => {
  expect(folderName('/work/mini-next')).toBe('mini-next')
  expect(folderName('C:\\work\\mini-next\\')).toBe('mini-next')
  expect(folderName('/')).toBe('/')
})
