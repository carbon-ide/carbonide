/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ChatApi, ChatCatalog } from '../../../shared/chat'
import { MAX_CATALOG_FILES } from '../../../shared/chat'
import type { CarbonideApi, GraphSnapshot } from '../../../shared/ipc'
import { FilesPanel } from './FilesPanel'
import type { ChangedFile } from './fileTree'

const ROOT = '/work/app'

const read = vi.fn<ChatApi['folder']>()
beforeEach(() => {
  read.mockReset().mockRejectedValue(new Error('Not expected.'))
})

async function setup(first: Partial<ChatCatalog>, changes: Record<string, ChangedFile[]> = {}) {
  const onOpen = vi.fn()
  let catalog = first
  let changed: () => void = () => undefined
  const api = {
    chat: { catalog: async () => ({ files: [], skills: [], ...catalog }), folder: read },
    project: {
      onChanged: (listener: () => void) => {
        changed = listener
        return () => undefined
      }
    }
  } as unknown as CarbonideApi
  const panel = (made: Record<string, ChangedFile[]>, map: GraphSnapshot | null = null) => (
    <FilesPanel api={api} root={ROOT} map={map} changes={new Map(Object.entries(made))} visible onOpen={onOpen} />
  )
  const { rerender } = render(panel(changes))
  await act(async () => undefined)
  return {
    onOpen,
    user: userEvent.setup(),
    setChanges: (next: Record<string, ChangedFile[]>) => act(async () => rerender(panel(next))),
    /** The window gets a new map, and the host answers this from now on. */
    newMap: (next: Partial<ChatCatalog>) =>
      act(async () => {
        catalog = next
        rerender(panel(changes, { root: ROOT } as GraphSnapshot))
      }),
    /** Something in the project changes, and the host answers this from now on. */
    change: (next: Partial<ChatCatalog>) =>
      act(async () => {
        catalog = next
        changed()
      })
  }
}

const rows = (): Array<string | null> => screen.queryAllByRole('treeitem').map((row) => row.textContent)

it('opens a file with the keyboard that took the place of a folder', async () => {
  const { onOpen, user } = await setup({ files: ['pkg/', 'pkg/child.ts'] }, { pkg: [{ runId: 'run', cwd: '/copies/1' }] })
  const [folder, , file] = screen.getAllByRole('treeitem')
  act(() => file?.focus())
  await user.keyboard('{Enter}')
  expect(onOpen).toHaveBeenCalledExactlyOnceWith('pkg', 'run')
  expect(folder).toHaveAttribute('aria-expanded', 'true')
})

it('keeps the hidden text of a closed folder in its row, so it cannot make the page scroll', async () => {
  const styles = join(dirname(fileURLToPath(import.meta.url)), '../styles.css')
  const style = document.createElement('style')
  style.textContent = readFileSync(styles, 'utf8').replace(/@import[^;]*;/, '')
  document.head.append(style)
  try {
    const { user } = await setup({ files: ['pkg/', 'pkg/a.ts'] }, { 'pkg/a.ts': [{ runId: 'run', cwd: '/copies/1' }] })
    await user.click(screen.getByRole('treeitem', { name: 'pkg' }))
    const text = screen.getByText('has changes')
    expect(getComputedStyle(text).position).toBe('absolute')
    expect(getComputedStyle(text.closest('.ui-tree-item')!).position).toBe('relative')
  } finally {
    style.remove()
  }
})

it('has a row for each run that changed a file, and opens the version of that run', async () => {
  const { onOpen, user } = await setup(
    { files: ['a.ts'] },
    {
      'a.ts': [
        { runId: '11111111-aaaa', cwd: '/copies/1', lines: { added: 2, removed: 1 } },
        { runId: '22222222-bbbb', cwd: '/copies/2' },
        { runId: '33333333-cccc', cwd: '/copies/3', deleted: true }
      ]
    }
  )
  expect(rows()).toEqual(['a.tsRun 11111111 +2 -1', 'a.tsRun 22222222 changed', 'a.tsRun 33333333 deleted'])
  // The styles put the run on its own line, so the name of the file stays readable.
  for (const row of screen.getAllByRole('treeitem')) {
    expect(row).toHaveClass('files-panel__shared')
  }
  await user.click(screen.getByRole('treeitem', { name: /11111111/ }))
  await user.click(screen.getByRole('treeitem', { name: /33333333/ }))
  expect(onOpen.mock.calls).toEqual([
    ['a.ts', '11111111-aaaa'],
    ['a.ts', '33333333-cccc']
  ])
})

it('reads a folder that the list does not reach when it is opened, and again after a change', async () => {
  const listed = { files: ['a/', 'z/', 'a/1.ts'], partial: ['z/'] }
  const { change, user } = await setup(listed)
  expect(rows()).toEqual(['a', '1.ts', 'z'])
  expect(read).not.toHaveBeenCalled()

  read.mockImplementation(async (_root, folder) => ({
    files: folder === 'z/' ? ['z/deep/', 'z/target.ts'] : ['z/deep/b.ts'],
    more: false
  }))
  await user.click(screen.getByRole('treeitem', { name: 'z' }))
  expect(rows()).toEqual(['a', '1.ts', 'z', 'deep', 'target.ts'])
  expect(read).toHaveBeenCalledExactlyOnceWith(ROOT, 'z/', MAX_CATALOG_FILES)
  // The list does not name this folder at all.
  await user.click(screen.getByRole('treeitem', { name: 'deep' }))
  expect(rows()).toEqual(['a', '1.ts', 'z', 'deep', 'b.ts', 'target.ts'])

  read.mockResolvedValue({ files: ['z/new.ts'], more: false })
  await change(listed)
  expect(rows()).toEqual(['a', '1.ts', 'z', 'new.ts'])
  read.mockResolvedValue({ files: [], more: false, unreadable: true })
  await change(listed)
  expect(rows()).toEqual(['a', '1.ts', 'z', 'new.ts'])
  expect(screen.getByText('Could not be read: z/')).toBeInTheDocument()
})

it('shows more files of a folder that has too many', async () => {
  const { user } = await setup({ files: ['a.ts'], partial: [''] })
  expect(rows()).toEqual(['a.ts', 'Show more files'])
  read.mockResolvedValue({ files: ['a.ts', 'b.ts'], more: true })
  await user.click(screen.getByRole('treeitem', { name: 'Show more files' }))
  expect(read).toHaveBeenLastCalledWith(ROOT, '', 2 * MAX_CATALOG_FILES)
  expect(rows()).toEqual(['a.ts', 'b.ts', 'Show more files'])
  read.mockResolvedValue({ files: ['a.ts', 'b.ts', 'c.ts'], more: false })
  await user.click(screen.getByRole('treeitem', { name: 'Show more files' }))
  expect(read).toHaveBeenLastCalledWith(ROOT, '', 3 * MAX_CATALOG_FILES)
  expect(rows()).toEqual(['a.ts', 'b.ts', 'c.ts'])
})

it.each([
  { files: ['content/', 'content/a/'], parent: 'content/' },
  { files: ['a/'], parent: '' }
])('shows all files of a changed folder that the list of "$parent" does not reach', async ({ files, parent }) => {
  const folder = `${parent}zebra/`
  const contents: Record<string, string[]> = {
    'content/': ['content/a/'],
    [folder]: [`${folder}deep/`, `${folder}index.mdx`, `${folder}other.mdx`]
  }
  read.mockImplementation(async (_root, path) => ({ files: contents[path] ?? [], more: path === 'content/' }))
  const listed = { files, partial: [parent] }
  const { change } = await setup(listed, { [`${folder}index.mdx`]: [{ runId: 'run', cwd: '/copies/1' }] })
  expect(rows()).toEqual(expect.arrayContaining(['zebra', 'deep', 'index.mdxchanged', 'other.mdx', 'Show more files']))

  // Only the change is left of a folder that is gone.
  delete contents[folder]
  await change(listed)
  expect(rows()).toContain('index.mdxchanged')
  expect(rows()).not.toContain('other.mdx')
})

it('keeps a closed folder past the limit until the user opens it and it is gone', async () => {
  const contents: Record<string, string[]> = {
    'content/': ['content/alpha/', 'content/other/'],
    'content/alpha/': ['content/alpha/a.ts']
  }
  read.mockImplementation(async (_root, path) => ({ files: contents[path] ?? [], more: path === 'content/' }))
  const listed = { files: ['content/'], partial: ['content/'] }
  const { change, user } = await setup(listed)
  await user.click(screen.getByRole('treeitem', { name: 'content' }))
  await user.click(screen.getByRole('treeitem', { name: 'alpha' }))
  // New files push the folder past the limit. It still exists.
  contents['content/'] = ['content/other/']
  await change(listed)
  expect(rows()).toEqual(['content', 'alpha', 'a.ts', 'other', 'Show more files'])
  await user.click(screen.getByRole('treeitem', { name: 'alpha' }))
  expect(rows()).toEqual(['content', 'alpha', 'other', 'Show more files'])
  expect(screen.getByRole('treeitem', { name: 'alpha' })).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(rows()).toEqual(['content', 'alpha', 'a.ts', 'other', 'Show more files'])
  await user.keyboard('{Enter}')

  delete contents['content/alpha/']
  await change(listed)
  expect(rows()).toEqual(['content', 'alpha', 'other', 'Show more files'])
  await user.keyboard('{Enter}')
  expect(rows()).toEqual(['content', 'other', 'Show more files'])
  expect(screen.getByRole('treeitem', { name: 'other' })).toHaveFocus()
})

it('leaves out a closed folder that is gone from the complete list of its parent, also if that fails later', async () => {
  const contents: Record<string, Awaited<ReturnType<ChatApi['folder']>>> = {
    'content/': { files: ['content/alpha/', 'content/other/'], more: false },
    'content/alpha/': { files: ['content/alpha/a.ts'], more: false }
  }
  read.mockImplementation(async (_root, path) => contents[path] ?? { files: [], more: false, unreadable: true })
  const listed = { files: ['content/'], partial: ['content/'] }
  const { change, user } = await setup(listed)
  await user.click(screen.getByRole('treeitem', { name: 'content' }))
  await user.click(screen.getByRole('treeitem', { name: 'alpha' }))
  expect(rows()).toEqual(['content', 'alpha', 'a.ts', 'other'])
  await user.click(screen.getByRole('treeitem', { name: 'alpha' }))
  contents['content/'] = { files: ['content/other/'], more: false }
  await change(listed)
  expect(rows()).toEqual(['content', 'other'])
  delete contents['content/']
  await change(listed)
  expect(rows()).toEqual(['content', 'other'])
})

it.each([
  { state: 'exists', files: ['zebra/index.mdx'], opened: ['zebra', 'index.mdx', 'a.ts', 'Show more files'], focus: 'zebra' },
  { state: 'is gone', files: [], opened: ['a.ts', 'Show more files'], focus: 'a.ts' }
])('keeps a folder past the limit that Accept closes, and opens it when it $state', async ({ files, opened, focus }) => {
  read.mockResolvedValue({ files: ['zebra/index.mdx'], more: false })
  const { setChanges, user } = await setup(
    { files: ['a.ts'], partial: [''] },
    { 'zebra/index.mdx': [{ runId: 'run', cwd: '/copies/1', deleted: files.length === 0 }] }
  )
  act(() => screen.getByRole('treeitem', { name: /index\.mdx/ }).focus())
  read.mockResolvedValue({ files, more: false })
  await setChanges({})
  expect(rows()).toEqual(['zebra', 'a.ts', 'Show more files'])
  expect(screen.getByRole('treeitem', { name: 'zebra' })).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(rows()).toEqual(opened)
  expect(screen.getByRole('treeitem', { name: focus })).toHaveFocus()
})

it.each([
  { state: 'was read as empty', first: async () => ({ files: [], more: false }) },
  { state: 'was not read yet', first: () => new Promise<never>(() => undefined) }
])('keeps a new folder past the limit that $state when Accept closes it', async ({ first }) => {
  read.mockImplementation(first)
  const listed = { files: ['a.ts'], partial: [''] }
  const { change, setChanges, user } = await setup(listed, { 'zebra/new.mdx': [{ runId: 'run', cwd: '/copies/1' }] })
  act(() => screen.getByRole('treeitem', { name: /new\.mdx/ }).focus())
  await setChanges({})
  await change(listed)
  expect(rows()).toEqual(['zebra', 'a.ts', 'Show more files'])
  expect(screen.getByRole('treeitem', { name: 'zebra' })).toHaveFocus()
  read.mockResolvedValue({ files: ['zebra/new.mdx'], more: false })
  await user.keyboard('{Enter}')
  expect(rows()).toEqual(['zebra', 'new.mdx', 'a.ts', 'Show more files'])

  // The row does not outlive a folder that is gone when it is opened.
  await user.keyboard('{Enter}')
  read.mockResolvedValue({ files: [], more: false })
  await user.keyboard('{Enter}')
  expect(rows()).toEqual(['a.ts', 'Show more files'])
})

it('leaves out what was read in a folder whose parent is gone', async () => {
  const contents: Record<string, string[]> = {
    'z/': ['z/deep/'],
    'z/deep/': ['z/deep/low/'],
    'z/deep/low/': ['z/deep/low/a.ts']
  }
  read.mockImplementation(async (_root, path) => ({ files: contents[path] ?? [], more: path === 'z/deep/' }))
  const listed = { files: ['z/'], partial: ['z/'] }
  const { change, user } = await setup(listed)
  for (const name of ['z', 'deep', 'low']) {
    await user.click(screen.getByRole('treeitem', { name }))
  }
  expect(rows()).toEqual(['z', 'deep', 'low', 'a.ts', 'Show more files'])
  contents['z/'] = ['z/new.ts']
  await change(listed)
  expect(rows()).toEqual(['z', 'new.ts'])
})

it('keeps the files of a folder that cannot be read any more, and names the folder', async () => {
  const { change } = await setup({ files: ['data/', 'lib/', 'data/a.txt', 'lib/b.ts'] })
  const files = ['data/', 'lib/']
  await change({ files, unreadable: ['data/'] })
  expect(rows()).toEqual(['data', 'a.txt', 'lib'])
  expect(screen.getByText('Could not be read: data/')).toBeInTheDocument()
  await change({ files })
  expect(rows()).toEqual(['data', 'lib'])
  expect(screen.queryByText(/Could not be read/)).not.toBeInTheDocument()
})

it('reads the files again when a new map arrives', async () => {
  const { newMap } = await setup({ files: ['a.ts'] })
  await newMap({ files: ['a.ts', 'b.ts'] })
  expect(rows()).toEqual(['a.ts', 'b.ts'])
})

it('keeps the whole list when the project folder cannot be read', async () => {
  const { change } = await setup({ files: ['a.ts'] })
  await change({ unreadable: [''] })
  expect(rows()).toEqual(['a.ts'])
  expect(screen.getByRole('alert')).toHaveTextContent('The files of the project could not be read.')
})