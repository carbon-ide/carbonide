import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import type { ChatCatalog } from '../../../shared/chat'
import type { CarbonideApi } from '../../../shared/ipc'
import { stubFilesApi } from '../chat.fixtures'
import { FilesPanel } from './FilesPanel'
import type { ChangedFile } from './fileTree'

const ROOT = '/work/app'

async function setup(first: Partial<ChatCatalog>, changes: Record<string, ChangedFile> = {}) {
  const filesApi = stubFilesApi()
  let catalog = first
  let changed: () => void = () => undefined
  const api = {
    chat: { catalog: async () => ({ files: [], skills: [], ...catalog }) },
    files: filesApi,
    project: {
      onChanged: (listener: () => void) => {
        changed = listener
        return () => undefined
      }
    },
    graph: { onUpdated: () => () => undefined }
  } as unknown as CarbonideApi
  render(<FilesPanel api={api} root={ROOT} changes={new Map(Object.entries(changes))} visible />)
  await act(async () => undefined)
  return {
    preview: filesApi.preview,
    user: userEvent.setup(),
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
  const { preview, user } = await setup({ files: ['pkg/', 'pkg/child.ts'] }, { pkg: { cwd: '/copies/1' } })
  const [folder, , file] = screen.getAllByRole('treeitem')
  act(() => file?.focus())
  await user.keyboard('{Enter}')
  expect(preview).toHaveBeenCalledExactlyOnceWith({ path: 'pkg', bases: ['/copies/1', ROOT] })
  expect(folder).toHaveAttribute('aria-expanded', 'true')
})

it('says that a file was deleted, and shows the one of the project', async () => {
  const { preview, user } = await setup({ files: ['old.ts'] }, { 'old.ts': { cwd: '/copies/1', deleted: true } })
  await user.click(screen.getByRole('treeitem', { name: /old\.ts ?deleted/ }))
  expect(preview).toHaveBeenCalledExactlyOnceWith({ path: 'old.ts', bases: [ROOT] })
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

it('keeps the whole list when the project folder cannot be read', async () => {
  const { change } = await setup({ files: ['a.ts'] })
  await change({ unreadable: [''] })
  expect(rows()).toEqual(['a.ts'])
  expect(screen.getByRole('alert')).toHaveTextContent('The files of the project could not be read.')
})

it('says when the project has more files than the list can hold', async () => {
  const { change } = await setup({ files: ['a.ts'], full: true })
  expect(screen.getByText(/^The list ends at 10,000 files and folders/)).toBeInTheDocument()
  await change({ files: ['a.ts'], full: false })
  expect(screen.queryByText(/^The list ends/)).not.toBeInTheDocument()
})
