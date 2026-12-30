import type { BrowserWindow } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS, type ProjectSnapshot } from '../shared/ipc'
import type { TestStart } from '../shared/tests'
import { registerTestsIpc } from './tests-ipc'

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  dialog: {},
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler)
  }
}))

const page = { name: 'the page of the window' }
const window = { webContents: { mainFrame: page } } as unknown as BrowserWindow
const tests = {
  state: vi.fn((root: string) => ({ root, unavailable: null, run: null })),
  run: vi.fn(async (_root: string, check: () => Promise<string | null>): Promise<TestStart> => {
    const error = await check()
    return error === null ? { ok: true } : { ok: false, error }
  }),
  stop: vi.fn(async () => undefined)
}
const getProject = vi.fn(async (): Promise<ProjectSnapshot> => ({ root: '/project' }))
const send = (channel: string, ...args: unknown[]): unknown => handlers.get(channel)?.({ senderFrame: page }, ...args)

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  registerTestsIpc({ tests, getWindow: () => window, getProject })
})

describe('messages about the tests', () => {
  it('runs the tests of the open project only', async () => {
    expect(await send(IPC_CHANNELS.testsRun, '/project')).toEqual({ ok: true })
    expect(await send(IPC_CHANNELS.testsRun, '/etc')).toEqual({ ok: false, error: 'That project is not open.' })
    getProject.mockRejectedValueOnce(new Error('Host request timed out'))
    expect(await send(IPC_CHANNELS.testsRun, '/project')).toMatchObject({ ok: false })
    tests.run.mockClear()
    for (const root of [undefined, '', 7, { root: '/project' }]) {
      expect(await send(IPC_CHANNELS.testsRun, root)).toMatchObject({ ok: false })
    }
    expect(tests.run).not.toHaveBeenCalled()
  })

  it('looks only at the open project, and starts nothing by that', async () => {
    expect(await send(IPC_CHANNELS.testsGet, '/project')).toEqual({ root: '/project', unavailable: null, run: null })
    expect(await send(IPC_CHANNELS.testsGet, '/etc')).toBeNull()
    expect(tests.state).toHaveBeenCalledExactlyOnceWith('/project')
    expect(tests.run).not.toHaveBeenCalled()
  })

  it('refuses every message that does not come from the page of the window', async () => {
    for (const senderFrame of [{ name: 'the page of an agent' }, null, undefined]) {
      expect(await handlers.get(IPC_CHANNELS.testsRun)?.({ senderFrame }, '/project')).toMatchObject({ ok: false })
      expect(await handlers.get(IPC_CHANNELS.testsGet)?.({ senderFrame }, '/project')).toBeNull()
      await handlers.get(IPC_CHANNELS.testsStop)?.({ senderFrame })
    }
    expect(tests.run).not.toHaveBeenCalled()
    expect(tests.stop).not.toHaveBeenCalled()
    await send(IPC_CHANNELS.testsStop)
    expect(tests.stop).toHaveBeenCalledOnce()
  })
})
