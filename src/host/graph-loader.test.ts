import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { build } from 'vite'
import type { GraphSnapshot, HostEvent, HostResponse } from '../shared/ipc'
import { loadCompiledProject } from './compilers'
import { largeProject } from './compilers/next/large.fixtures'
import { createGraphLoader, type GraphLoader } from './graph-loader'
import { createHostRuntime } from './runtime'

const root = resolve(__dirname, '../..')
const miniNext = join(root, 'fixtures/mini-next')

let outDir: string
let workerPath: string
const loaders: GraphLoader[] = []
const folders: string[] = []

beforeAll(async () => {
  // Inside the repository, so that the built file finds the packages that it imports.
  const cache = join(root, 'node_modules/.cache')
  mkdirSync(cache, { recursive: true })
  outDir = mkdtempSync(join(cache, 'carbonide-graph-worker-'))
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    build: {
      ssr: resolve(root, 'src/host/graph-worker.ts'),
      outDir,
      minify: false,
      rollupOptions: { output: { format: 'es', entryFileNames: 'worker.mjs' } }
    }
  })
  workerPath = join(outDir, 'worker.mjs')
}, 60_000)

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(loaders.splice(0).map((loader) => loader.close()))
  folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true }))
})

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true })
})

function loaderFor(path: string): GraphLoader {
  const loader = createGraphLoader(path)
  loaders.push(loader)
  return loader
}

function newFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'carbonide-graph-loader-'))
  folders.push(folder)
  return folder
}

function writeLargeProject(pages: number): string {
  const folder = newFolder()
  const files: Array<[string, string]> = [
    ...largeProject(pages),
    ['package.json', JSON.stringify({ dependencies: { next: '16.0.0' } })]
  ]
  for (const [path, text] of files) {
    mkdirSync(dirname(join(folder, path)), { recursive: true })
    writeFileSync(join(folder, path), text)
  }
  return folder
}

/** A thread that does what the test needs. */
function writeWorker(code: string): string {
  const path = join(newFolder(), 'worker.cjs')
  writeFileSync(path, `const { parentPort } = require('node:worker_threads')\n${code}`)
  return path
}

describe('createGraphLoader', () => {
  it('gives the same graph and hashes as a load in the same thread', async () => {
    const loaded = await loaderFor(workerPath).load(miniNext)
    const expected = await loadCompiledProject(miniNext)
    if (!loaded.ok || !expected.ok) {
      throw new Error('The sample could not be loaded.')
    }
    expect(loaded.graph).toEqual(expected.graph)
    expect(loaded.unreadable).toEqual(expected.unreadable)
    expect(await loaded.hashesLater).toEqual(expected.hashes?.())
  })

  it('passes on why a project could not be loaded, and keeps the hashes of the graph before', async () => {
    const loader = loaderFor(workerPath)
    const first = await loader.load(miniNext)
    const failed = await loader.load(join(root, 'fixtures/not-next'))
    expect(failed).toMatchObject({ ok: false, code: 'not-next' })
    expect(first.ok && (await first.hashesLater)).toMatchObject({ files: expect.any(Object) })
  })

  it('does not wait for the project that was left', async () => {
    const path = writeWorker(`parentPort.on('message', ({ id, root }) => {
      if (root === 'slow') for (;;) {}
      parentPort.postMessage({ id, type: 'loaded', result: { ok: false, error: root } })
    })`)
    const loader = loaderFor(path)
    const left = loader.load('slow')
    expect(await loader.load('next')).toEqual({ ok: false, error: 'next' })
    expect(await left).toMatchObject({ ok: false })
  })

  it('fails only the load when the thread crashes, and starts another one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const path = writeWorker(`parentPort.on('message', ({ id, root }) => {
      if (root === 'crash') throw new Error('Out of memory')
      if (root === 'exit') process.exit(1)
      parentPort.postMessage({ id, type: 'loaded', result: { ok: false, error: root } })
    })`)
    const loader = loaderFor(path)
    expect(await loader.load('crash')).toEqual({
      ok: false,
      error: 'The project graph could not be loaded. Out of memory'
    })
    expect(await loader.load('exit')).toMatchObject({ ok: false })
    expect(await loader.load('next')).toEqual({ ok: false, error: 'next' })
  })

  it('lets the host answer a heartbeat while the graph of a project loads', async () => {
    const project = writeLargeProject(300)
    const loader = loaderFor(workerPath)
    const host = createHostRuntime({ load: loader.load, runsDir: newFolder() })
    const order: string[] = []
    let snapshot: GraphSnapshot | null = null
    let post: (request: unknown) => void = () => undefined
    host.attachPort({
      on: (_event, listener) => {
        post = (request) => listener({ data: { type: 'carbonide.host.request', request } })
      },
      start: () => undefined,
      postMessage: (message) => {
        const { id, event } = message as Partial<HostResponse> & { event?: HostEvent }
        if (id) {
          order.push(id)
        } else if (event?.type === 'graph.updated') {
          order.push('graph')
          snapshot = event.payload
        }
      }
    })
    try {
      const loading = vi.spyOn(Worker.prototype, 'postMessage')
      post({ id: 'open', type: 'project.open', path: project })
      // From here on the thread works on the graph.
      await vi.waitFor(() => expect(loading).toHaveBeenCalled(), { timeout: 10_000, interval: 5 })
      setImmediate(() => post({ id: 'heartbeat', type: 'heartbeat' }))
      await vi.waitFor(() => expect(order).toContain('open'), { timeout: 15_000 })
      expect(order).toEqual(['heartbeat', 'graph', 'open'])
      expect(snapshot).toMatchObject({ root: project })
      await vi.waitFor(() => expect(host.getSourceHashes()?.files['app/page.tsx']).toEqual(expect.any(String)), { timeout: 10_000 })
      post({ id: 'close', type: 'project.close' })
      await vi.waitFor(() => expect(order).toContain('close'))
      expect(host.getSourceHashes()).toBeNull()
    } finally {
      await host.stop()
    }
  })
})
