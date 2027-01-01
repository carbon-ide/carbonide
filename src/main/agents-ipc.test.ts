import type { BrowserWindow } from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../shared/ipc'
import { registerAgentsIpc } from './agents-ipc'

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
const agents = {
  list: vi.fn(() => []),
  offer: vi.fn(async () => ({ ok: false, error: 'offline' }) as const),
  add: vi.fn(async () => ({ ok: true }) as const),
  cancel: vi.fn(async () => undefined),
  remove: vi.fn(async () => ({ ok: true }) as const)
}
const host = { signIn: vi.fn(async () => ({ ok: true }) as const), cancelSignIn: vi.fn(async () => undefined) }
const openExternal = vi.fn(async () => undefined)
const send = (channel: string, ...args: unknown[]): unknown => handlers.get(channel)?.({ senderFrame: page }, ...args)

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  registerAgentsIpc({ agents, host, getWindow: () => window, openExternal })
})

it('takes only the name of an agent, never a package or an address', async () => {
  for (const name of [undefined, 'fake', '@evil/package', 'https://evil.test/a.tgz', { provider: 'claude' }]) {
    expect(await send(IPC_CHANNELS.agentsAdd, name, false)).toMatchObject({ ok: false })
    expect(await send(IPC_CHANNELS.agentsRemove, name)).toMatchObject({ ok: false })
    expect(await send(IPC_CHANNELS.agentsSignIn, name)).toMatchObject({ ok: false })
    await send(IPC_CHANNELS.agentsTerms, name)
  }
  expect(agents.add).not.toHaveBeenCalled()
  expect(agents.remove).not.toHaveBeenCalled()
  expect(host.signIn).not.toHaveBeenCalled()
  expect(openExternal).not.toHaveBeenCalled()

  expect(await send(IPC_CHANNELS.agentsAdd, 'claude', 'yes')).toEqual({ ok: true })
  expect(agents.add).toHaveBeenCalledExactlyOnceWith('claude', false)
  await send(IPC_CHANNELS.agentsTerms, 'cursor')
  expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://cursor.com/terms-of-service')
})

it('answers no other page', async () => {
  const other = { senderFrame: { name: 'the page of an agent' } }
  expect(await handlers.get(IPC_CHANNELS.agentsAdd)?.(other, 'claude', false)).toMatchObject({ ok: false })
  expect(await handlers.get(IPC_CHANNELS.agentsSignIn)?.(other, 'claude')).toMatchObject({ ok: false })
  expect(agents.add).not.toHaveBeenCalled()
  expect(host.signIn).not.toHaveBeenCalled()
})
