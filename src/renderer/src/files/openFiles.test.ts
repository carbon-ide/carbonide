import { beforeEach, describe, expect, it } from 'vitest'
import { fileLabels, fileTab, moveTab, pathOfTab, readOpenFiles, saveOpenFiles, versionOf } from './openFiles'

beforeEach(() => localStorage.clear())

it('knows the tabs of files', () => {
  expect(pathOfTab(fileTab('app/page.tsx'))).toBe('app/page.tsx')
  expect(pathOfTab('settings')).toBeNull()
})

it('adds as much of the path to a name as it takes to tell files apart', () => {
  const paths = ['app/page.tsx', 'app/about/page.tsx', 'lib/greet.ts', 'a/lib/x.ts', 'b/lib/x.ts']
  expect([...fileLabels(paths).values()]).toEqual(['app/page.tsx', 'about/page.tsx', 'greet.ts', 'a/lib/x.ts', 'b/lib/x.ts'])
})

it('moves a tab next to another one', () => {
  const tabs = ['a', 'b', 'c']
  expect(moveTab(tabs, 'a', 'c', true)).toEqual(['b', 'c', 'a'])
  expect(moveTab(tabs, 'c', 'a', false)).toEqual(['c', 'a', 'b'])
  expect(moveTab(tabs, 'a', 'gone', true)).toBe(tabs)
  expect(moveTab(tabs, 'gone', 'a', true)).toBe(tabs)
})

describe('the saved files', () => {
  it('come back for their own project', () => {
    const files = { open: ['a.ts', 'b.ts'], active: 'b.ts' }
    saveOpenFiles('/one', files)
    expect(readOpenFiles('/one')).toEqual(files)
    expect(readOpenFiles('/two')).toEqual({ open: [], active: null })
    saveOpenFiles('/one', { open: [], active: null })
    expect(localStorage).toHaveLength(0)
  })

  it.each([
    ['not JSON', '{', { open: [], active: null }],
    ['another shape', '{"open":"a.ts"}', { open: [], active: null }],
    ['broken entries', '{"open":["a.ts",1,"","a.ts"],"active":"b.ts"}', { open: ['a.ts'], active: null }]
  ])('leave out what cannot be read: %s', (_name, text, expected) => {
    localStorage.setItem('carbonide.tabs:/one', text)
    expect(readOpenFiles('/one')).toEqual(expected)
  })
})

describe('versionOf', () => {
  const first = { runId: '11111111-a', cwd: '/copies/1' }
  const second = { runId: '22222222-b', cwd: '/copies/2' }
  const deleted = { runId: '33333333-c', cwd: '/copies/3', deleted: true }
  it('shows the change unless the user chose something else', () => {
    expect(versionOf([first, second], undefined)).toEqual({ ...first, note: null })
    expect(versionOf([first, second], second.runId)).toEqual({ ...second, note: null })
    expect(versionOf([first, second], null)).toEqual({ runId: null, cwd: null, note: null })
    // The chosen run is accepted or discarded.
    expect(versionOf([second], first.runId)).toEqual({ ...second, note: null })
    expect(versionOf([], first.runId)).toEqual({ runId: null, cwd: null, note: null })
  })
  it('says that a run deleted the file', () => {
    expect(versionOf([deleted], undefined)).toEqual({
      runId: null,
      cwd: null,
      note: 'Run 33333333 deleted this file. This is the version in the project.'
    })
  })
})
