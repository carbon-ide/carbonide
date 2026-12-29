import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import type { SearchFile, SearchResult } from '../../../shared/search'
import { stubSearchApi } from './search.fixtures'
import { SearchPanel } from './SearchPanel'

const ROOT = '/work/app'
const FILES: SearchFile[] = [
  {
    path: 'app/page.tsx',
    lines: [
      { line: 3, text: 'greet(greet)', cut: false, marks: [[0, 5], [6, 11]] },
      { line: 12, text: 'return greet', cut: true, marks: [[7, 12]] }
    ]
  },
  { path: 'greet.ts', lines: [{ line: 1, text: 'function greet', cut: false, marks: [[9, 14]] }] }
]
const found = (fields: Partial<Extract<SearchResult, { ok: true }>> = {}): SearchResult => ({
  ok: true,
  files: FILES,
  more: false,
  tooLarge: 0,
  ...fields
})

function setup(result: SearchResult = found()) {
  const api = stubSearchApi()
  api.find.mockResolvedValue(result)
  const onOpen = vi.fn()
  const panel = (focusToken = 0) => <SearchPanel api={api} root={ROOT} focusToken={focusToken} onOpen={onOpen} />
  const { rerender, unmount } = render(panel())
  return {
    api,
    onOpen,
    unmount,
    user: userEvent.setup(),
    focus: () => rerender(panel(1)),
    field: screen.getByRole('searchbox', { name: 'Search the project' })
  }
}

const rows = (): Array<string | null> => screen.queryAllByRole('treeitem').map((row) => row.textContent)

it('shows the lines by file with the matches marked, and opens a file at a line with the keyboard', async () => {
  const { api, field, onOpen, user } = setup()
  await user.type(field, 'greet')
  expect(await screen.findByText('3 lines in 2 files')).toBeInTheDocument()
  expect(api.find).toHaveBeenCalledExactlyOnceWith({ root: ROOT, text: 'greet', matchCase: false, wholeWord: false })
  expect(rows()).toEqual([
    'page.tsx app2',
    'Line 3:3 greet(greet)',
    'Line 12:12 …return greet',
    'greet.ts1',
    'Line 1:1 function greet'
  ])
  expect(screen.getByRole('treeitem', { name: /^Line 1: function/ })).toBeInTheDocument()
  expect([...document.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(Array(4).fill('greet'))

  act(() => screen.getAllByRole('treeitem')[0]!.focus())
  await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
  expect(onOpen).toHaveBeenCalledExactlyOnceWith('app/page.tsx', 12)
})

it('searches again for each option and for Enter', async () => {
  const { api, field, user } = setup()
  await user.type(field, '-greet')
  await screen.findByRole('tree')
  await user.click(screen.getByRole('button', { name: 'Match case' }))
  await vi.waitFor(() => expect(api.find).toHaveBeenLastCalledWith(expect.objectContaining({ matchCase: true })))
  await user.click(screen.getByRole('button', { name: 'Whole word' }))
  await vi.waitFor(() =>
    expect(api.find).toHaveBeenLastCalledWith({ root: ROOT, text: '-greet', matchCase: true, wholeWord: true })
  )
  expect(screen.getByRole('button', { name: 'Whole word', pressed: true })).toBeInTheDocument()
  await user.type(field, '{Enter}')
  await vi.waitFor(() => expect(api.find).toHaveBeenCalledTimes(4))
})

it('cancels a running search for the next one, and ignores its late answer', async () => {
  const { api, field, unmount, user } = setup()
  const finish: Array<(result: SearchResult) => void> = []
  api.find.mockImplementation(() => new Promise((resolve) => finish.push(resolve)))
  await user.type(field, 'a')
  await vi.waitFor(() => expect(api.find).toHaveBeenCalledTimes(1))
  expect(api.cancel).not.toHaveBeenCalled()
  await user.type(field, 'b')
  expect(api.cancel).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(api.find).toHaveBeenCalledTimes(2))
  await act(async () => finish[0]!(found()))
  expect(rows()).toEqual([])
  expect(screen.getByRole('status')).toHaveTextContent('Searching')
  await act(async () => finish[1]!(found({ files: [] })))
  expect(screen.getByRole('status')).toHaveTextContent('Nothing found.')

  await user.type(field, 'c')
  await vi.waitFor(() => expect(api.find).toHaveBeenCalledTimes(3))
  unmount()
  expect(api.cancel).toHaveBeenCalledTimes(2)
})

it('keeps the focus in the panel when the next answer replaces the results', async () => {
  const { api, field, user } = setup()
  await user.type(field, 'greet')
  await screen.findByRole('tree')
  /** Searches again, and moves the focus to a row before the answer is there. */
  const answerWith = async (files: SearchFile[], row: RegExp): Promise<void> => {
    const finish: Array<(result: SearchResult) => void> = []
    api.find.mockImplementation(() => new Promise((resolve) => finish.push(resolve)))
    await user.type(field, '{Enter}')
    await vi.waitFor(() => expect(finish).toHaveLength(1))
    act(() => screen.getByRole('treeitem', { name: row }).focus())
    await act(async () => finish[0]!(found({ files })))
  }

  await user.click(screen.getByRole('treeitem', { name: /^greet\.ts/ }))
  expect(rows()).toHaveLength(4)
  await answerWith(structuredClone(FILES), /^Line 12:/)
  // Every file is open again.
  expect(rows()).toHaveLength(5)
  expect(screen.getByRole('treeitem', { name: /^Line 12:/ })).toHaveFocus()

  await answerWith([FILES[1]!], /^Line 12:/)
  expect(screen.getByRole('treeitem', { name: /^greet\.ts/ })).toHaveFocus()

  await answerWith([FILES[0]!], /^Line 1:/)
  expect(field).toHaveFocus()

  await answerWith([], /^Line 3:/)
  expect(field).toHaveFocus()
})

it('says when there is more, when files are too large, and when the search fails', async () => {
  const { api, field, user } = setup(found({ more: true, tooLarge: 2 }))
  await user.type(field, 'greet')
  expect(await screen.findByText('There are more. Search for a longer text to see them.')).toBeInTheDocument()
  expect(screen.getByText('2 files left out, too large to search.')).toBeInTheDocument()
  api.find.mockResolvedValue({ ok: false, canceled: false, error: 'Git could not list the files.' })
  await user.type(field, 's')
  expect(await screen.findByRole('alert')).toHaveTextContent('Git could not list the files.')
  expect(rows()).toEqual([])
  await user.clear(field)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByRole('status')).toBeEmptyDOMElement()
})

it('takes the focus when it is asked to', () => {
  const { field, focus } = setup()
  expect(field).not.toHaveFocus()
  focus()
  expect(field).toHaveFocus()
})
