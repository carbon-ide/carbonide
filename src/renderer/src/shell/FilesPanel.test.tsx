import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import type { CarbonideApi } from '../../../shared/ipc'
import { stubFilesApi } from '../chat.fixtures'
import { FilesPanel } from './FilesPanel'
import type { ChangedFile } from './fileTree'

const ROOT = '/work/app'

async function setup(files: string[], changes: Record<string, ChangedFile> = {}) {
  const filesApi = stubFilesApi()
  const api = {
    chat: { catalog: vi.fn(async () => ({ files, skills: [] })) },
    files: filesApi,
    project: { onChanged: () => () => undefined },
    graph: { onUpdated: () => () => undefined }
  } as unknown as CarbonideApi
  render(<FilesPanel api={api} root={ROOT} changes={new Map(Object.entries(changes))} visible />)
  await act(async () => undefined)
  return { preview: filesApi.preview, user: userEvent.setup() }
}

it('opens a file with the keyboard that took the place of a folder', async () => {
  const { preview, user } = await setup(['pkg/', 'pkg/child.ts'], { pkg: { cwd: '/copies/1' } })
  const [folder, , file] = screen.getAllByRole('treeitem')
  act(() => file?.focus())
  await user.keyboard('{Enter}')
  expect(preview).toHaveBeenCalledExactlyOnceWith({ path: 'pkg', bases: ['/copies/1', ROOT] })
  expect(folder).toHaveAttribute('aria-expanded', 'true')
})

it('says that a file was deleted, and shows the one of the project', async () => {
  const { preview, user } = await setup(['old.ts'], { 'old.ts': { cwd: '/copies/1', deleted: true } })
  await user.click(screen.getByRole('treeitem', { name: /old\.ts ?deleted/ }))
  expect(preview).toHaveBeenCalledExactlyOnceWith({ path: 'old.ts', bases: [ROOT] })
})
