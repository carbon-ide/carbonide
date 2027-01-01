import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HOST_MESSAGE } from '../shared/ipc'
import type { MapStoreOptions } from './map-store'

const runtime = vi.hoisted(() => ({ stop: vi.fn(), attachPort: vi.fn() }))
const createMapStore = vi.hoisted(() => vi.fn<(options: MapStoreOptions) => void>())
const writeSync = vi.hoisted(() => vi.fn())
vi.mock('./runtime', () => ({ createHostRuntime: () => runtime }))
vi.mock('./map-store', () => ({ createMapStore }))
vi.mock('node:fs', async (importActual) => ({ ...(await importActual<typeof import('node:fs')>()), writeSync }))

describe('host entry', () => {
  afterEach(() => {
    Reflect.deleteProperty(process, 'parentPort')
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('uses the private runs folder from the environment', () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'index.ts'), 'utf8')
    expect(source).toContain('process.env.CARBONIDE_AGENT_RUNS_DIR')
    expect(source).toContain('createHostRuntime({ ...(runsDir ? { runsDir } : {}), log, maps })')
  })

  it('stops the runtime on a shutdown message, and exits only after that', async () => {
    let receive: (event: { data: unknown; ports: unknown[] }) => void = () => undefined
    const postMessage = vi.fn()
    Object.defineProperty(process, 'parentPort', {
      configurable: true,
      value: {
        postMessage,
        on: (_: string, listener: typeof receive) => {
          receive = listener
        }
      }
    })
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    let finishStop: () => void = () => undefined
    runtime.stop.mockReturnValue(
      new Promise<void>((resolve) => {
        finishStop = resolve
      })
    )
    await import('./index')
    const host = { pid: process.pid, startedAt: expect.any(Number), started: expect.any(String) }
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenLastCalledWith({ type: HOST_MESSAGE.processes, host, agents: [] })
    )

    const port = {}
    receive({ data: { type: 'carbonide.host.port' }, ports: [port] })
    expect(runtime.attachPort).toHaveBeenCalledWith(port)
    expect(runtime.stop).not.toHaveBeenCalled()

    receive({ data: { type: HOST_MESSAGE.shutdown }, ports: [] })
    expect(runtime.stop).toHaveBeenCalledOnce()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(exit).not.toHaveBeenCalled()
    finishStop()
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
  })

  it('says once that a map could not be saved, without the control characters of a folder name', async () => {
    vi.stubEnv('CARBONIDE_MAPS_DIR', '/maps')
    vi.stubEnv('CARBONIDE_MAPS_VERSION', '1')
    vi.resetModules()
    await import('./index')
    const { onError } = createMapStore.mock.lastCall![0]
    onError?.('/work/shop\u001b[2J\n[map] old', 'The disk\ris full')
    onError?.('/work/shop\u001b[2J\n[map] old', 'The disk\ris full')
    expect(writeSync.mock.calls.map(([, text]) => text)).toEqual([
      '[map] The map of shop [2J [map] old could not be saved, so the next open parses the code again: The disk is full\n'
    ])
  })
})
