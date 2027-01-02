import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { build } from 'vite'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Graph } from '../shared/graph'
import type { GraphSnapshot, HostEvent, HostRequest, HostResponse } from '../shared/ipc'
import { largeProject, largeProjectWithParts } from './compilers/next/large.fixtures'
import { loadProject } from './compilers/next/load'
import { isCode } from './graph/discover'
import type { LoadStep } from './load-log'
import { createMapThread, type MapThreadOptions } from './map-client'
import { receiveGraph, sendGraph, type SentGraph } from './map-messages'
import { createHostRuntime, type HostPort } from './runtime'

const hosts: Array<ReturnType<typeof createHostRuntime>> = []
/** The built files, because a thread cannot start from TypeScript. */
let built: string

beforeAll(async () => {
  built = mkdtempSync(join(tmpdir(), 'carbonide-map-thread-'))
  // The thread takes `typescript` from there.
  symlinkSync(resolve('node_modules'), join(built, 'node_modules'), 'junction')
  await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      ssr: true,
      outDir: join(built, 'out'),
      minify: false,
      rollupOptions: {
        input: { real: resolve('src/host/map-thread.ts'), test: resolve('src/host/map-thread.fixtures.ts') },
        output: { format: 'es', entryFileNames: '[name].mjs', chunkFileNames: '[name].mjs' }
      }
    }
  })
}, 60_000)

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stop()))
})

function makeProject(files: Array<[string, string]>): string {
  const root = join(mkdtempSync(join(tmpdir(), 'carbonide-thread-')), 'shop')
  for (const [path, text] of [['package.json', '{ "dependencies": { "next": "16.0.0" } }'], ...files] as typeof files) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const makeDepot = (): string => {
  const root = join(mkdtempSync(join(tmpdir(), 'carbonide-thread-')), 'shop')
  cpSync('fixtures/bike-depot', root, { recursive: true })
  return root
}

/** Tells the test thread what to do once a load of the project comes to a step. */
function order(root: string, what: 'hold' | 'hang' | 'throw' | 'throw-later' | 'fill', step: LoadStep): void {
  rmSync(`${root}.reached`, { force: true })
  writeFileSync(`${root}.orders`, `${what} ${step}`)
}
const reached = (root: string): Promise<void> =>
  vi.waitFor(() => expect(existsSync(`${root}.reached`)).toBe(true), { timeout: 15_000, interval: 5 })
const release = (root: string): void => rmSync(`${root}.orders`, { force: true })

function start(options: Partial<MapThreadOptions> = {}) {
  const graphs: GraphSnapshot[] = []
  const failures: string[] = []
  const responses: HostResponse[] = []
  const lines: string[] = []
  const maps = { folder: mkdtempSync(join(tmpdir(), 'carbonide-thread-maps-')), version: '1' }
  const host = createHostRuntime({
    mapWork: createMapThread({
      path: join(built, 'out/test.mjs'),
      maps,
      onFailure: (reason) => lines.push(reason),
      ...options
    }),
    watch: () => ({ ready: Promise.resolve(), failed: () => false, close: async () => undefined }),
    log: (line) => lines.push(line)
  })
  hosts.push(host)
  const port: HostPort = {
    on: () => undefined,
    start: () => undefined,
    postMessage: (message) => {
      const envelope = message as HostResponse | { event?: HostEvent }
      if ('id' in envelope) {
        responses.push(envelope)
      } else if (envelope.event?.type === 'graph.updated') {
        graphs.push(envelope.event.payload)
      } else if (envelope.event?.type === 'graph.failed') {
        failures.push(envelope.event.payload.error)
      }
    }
  }
  host.attachPort(port)
  const ask = async (request: HostRequest): Promise<HostResponse | undefined> => {
    await host.handleRequest(request)
    return responses.filter(({ id }) => id === request.id).at(-1)
  }
  /** Asks one after the other, and gives how many were answered. */
  async function answered(count: number): Promise<number> {
    let answers = 0
    for (let index = 0; index < count; index += 1) {
      const answer = await ask({ id: `beat-${index}`, type: 'heartbeat' })
      answers += answer?.type === 'heartbeat' ? 1 : 0
      await new Promise((resolve) => setImmediate(resolve))
    }
    return answers
  }
  const open = (root: string) => ask({ id: 'open', type: 'project.open', path: root })
  const change = (root: string, path: string, text: string): void => {
    appendFileSync(join(root, path), text)
    host.notifyChanged(root, [path])
  }
  return { host, graphs, failures, lines, maps, ask, answered, open, change }
}

async function fullRead(root: string): Promise<Graph> {
  const loaded = await loadProject(root)
  if (!loaded.ok) {
    throw new Error(loaded.error)
  }
  return loaded.graph
}

const PAGE = 'app/page.tsx'
const has = (snapshot: GraphSnapshot | undefined, label: string): boolean =>
  snapshot?.graph.nodes.some((node) => node.label === label) ?? false
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 150))

describe('a load in the thread', () => {
  it('leaves the background process free in every step of a large project, and gives the same map', async () => {
    const files = [...largeProject(500), ...largeProjectWithParts(220)]
    expect(files.filter(([path]) => isCode(path)).length).toBeGreaterThan(1500)
    const root = makeProject(files)
    const { graphs, answered, open } = start()
    const steps: LoadStep[] = ['list', 'read', 'parse', 'connect', 'links', 'middleware', 'finish']
    order(root, 'hold', steps[0]!)
    const opening = open(root)
    for (const [index, step] of steps.entries()) {
      await reached(root)
      // The thread does not even give up its turn now, so no answer could come from a process that loads by itself.
      expect(await answered(100), step).toBe(100)
      expect(graphs).toEqual([])
      const next = steps[index + 1]
      if (next) {
        order(root, 'hold', next)
      } else {
        release(root)
      }
    }
    expect(await opening).toMatchObject({ type: 'project.opened' })
    expect(graphs).toHaveLength(1)
    expect(isDeepStrictEqual(graphs[0]!.graph, await fullRead(root))).toBe(true)
  }, 60_000)

  it('takes a large map over in short turns', async () => {
    const graph: Graph = {
      nodes: Array.from({ length: 2600 }, (_, index) => ({
        id: `file:${index}`, kind: 'module', role: '', label: `half \ud83d ${index}`, file: `${index}`, snippet: '', badges: [],
        parent: null, showOnApp: false, group: null, doc: null, symbol: null
      })),
      edges: Array.from({ length: 1200 }, (_, index) => ({ kind: 'imports', from: `file:${index}`, to: 'file:0', label: '' })),
      groups: []
    }
    let sent: SentGraph | undefined
    sendGraph(graph, (announced) => {
      sent = announced
    })
    // Each look at the clock is a new moment, as if each piece took long.
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 50))
    let turns = 0
    let isDone = false
    const count = (): void => {
      turns += 1
      if (!isDone) {
        setImmediate(count)
      }
    }
    setImmediate(count)
    const received = await receiveGraph(sent!, () => undefined)
    isDone = true
    clock.mockRestore()
    expect(sent!.pieces).toBe(9)
    expect(turns).toBeGreaterThanOrEqual(9)
    expect(received).toStrictEqual(graph)
  })

  it('answers other requests and finds text while a change is loaded', async () => {
    const root = makeDepot()
    const { graphs, ask, open, change } = start()
    await open(root)
    order(root, 'hold', 'parse')
    change(root, PAGE, '\nexport function added() {}\n')
    await reached(root)
    const found = await ask({ id: 'find', type: 'search.find', root, text: 'added', matchCase: true, wholeWord: true })
    expect(found).toMatchObject({ type: 'search.done', result: { ok: true } })
    expect(await ask({ id: 'graph', type: 'graph.get' })).toMatchObject({ snapshot: { generation: 1 } })
    expect(graphs).toHaveLength(1)
    release(root)
    await vi.waitFor(() => expect(has(graphs[1], 'added')).toBe(true), 15_000)
  })

  it('stops for a newer change, and only the newest state is finished', async () => {
    const root = makeDepot()
    const { graphs, failures, lines, open, change } = start()
    await open(root)
    order(root, 'hold', 'parse')
    change(root, PAGE, '\nexport function first() {}\n')
    await reached(root)
    change(root, PAGE, '\nexport function second() {}\n')
    release(root)
    await vi.waitFor(() => expect(graphs).toHaveLength(2), 15_000)
    await settle()
    expect(graphs).toHaveLength(2)
    expect(has(graphs[1], 'first') && has(graphs[1], 'second')).toBe(true)
    expect(graphs[1]!.graph).toStrictEqual(await fullRead(root))
    expect(lines.filter((line) => line.includes(' again in '))).toHaveLength(1)
    expect(failures).toEqual([])
  })

  it('stops when another project opens, and its map never comes', async () => {
    const [first, second] = [makeDepot(), makeProject([[PAGE, 'export default function Second() { return null }']])]
    const { graphs, failures, open, change } = start()
    await open(first)
    order(first, 'hold', 'connect')
    change(first, PAGE, '\nexport function late() {}\n')
    await reached(first)
    const opening = open(second)
    await settle()
    release(first)
    expect(await opening).toMatchObject({ type: 'project.opened', root: second })
    await settle()
    expect(graphs.map(({ root }) => root)).toEqual([first, second])
    expect(failures).toEqual([])
  })

  it('does not hold up closing the project, and ends then', async () => {
    const root = makeDepot()
    const { graphs, failures, lines, ask, answered, open, change } = start()
    await open(root)
    order(root, 'hold', 'parse')
    change(root, PAGE, '\nexport function late() {}\n')
    await reached(root)
    expect(await ask({ id: 'close', type: 'project.close' })).toMatchObject({ type: 'project.closed' })
    expect(await answered(20)).toBe(20)
    const before = lines.length
    release(root)
    await settle()
    expect(await ask({ id: 'graph', type: 'graph.get' })).toMatchObject({ snapshot: null })
    expect(graphs).toHaveLength(1)
    expect(failures).toEqual([])
    expect(lines).toHaveLength(before)
    expect(await open(root)).toMatchObject({ type: 'project.opened' })
    // The saved map can come first.
    await vi.waitFor(() => expect(has(graphs.at(-1), 'late')).toBe(true), 15_000)
  })
})

describe('a thread that fails', () => {
  it.each([
    ['throw', 'The thread that reads the code failed: This code is broken.'],
    ['fill', 'The thread that reads the code ran out of memory.']
  ] as const)('keeps the map and says why, and the next change tries again: %s', async (what, reason) => {
    const root = makeDepot()
    const { graphs, failures, lines, ask, answered, open, change } = start({ memoryLimitMb: 300 })
    await open(root)
    order(root, what, 'parse')
    change(root, PAGE, '\nexport function first() {}\n')
    await vi.waitFor(() => expect(failures).toEqual([reason]), 20_000)
    expect(lines.filter((line) => line.includes(reason))).toEqual([expect.stringMatching(/^\[map\] shop could not be read after /)])
    expect(await answered(20)).toBe(20)
    expect(await ask({ id: 'graph', type: 'graph.get' })).toMatchObject({ snapshot: { root, generation: 1 } })
    // What was not done yet for the map on the screen gets an answer too.
    expect(await ask({ id: 'parts', type: 'graph.parts', page: 'route:/' })).toMatchObject({ type: 'graph.parts' })

    change(root, PAGE, '\nexport function second() {}\n')
    await vi.waitFor(() => expect(graphs).toHaveLength(2), 15_000)
    expect(graphs[1]!.graph).toStrictEqual(await fullRead(root))
    expect(await ask({ id: 'parts', type: 'graph.parts', page: 'route:/' })).toMatchObject({ answer: { parts: { isRead: true } } })
  }, 40_000)

  it('is reported when no load was running', async () => {
    const root = makeDepot()
    const { graphs, failures, lines, open, change } = start()
    order(root, 'throw-later', 'finish')
    await open(root)
    await vi.waitFor(() => expect(lines.at(-1)).toBe('The thread that reads the code failed: This code is broken.'), 15_000)
    expect(failures).toEqual([])
    change(root, PAGE, '\nexport function next() {}\n')
    await vi.waitFor(() => expect(has(graphs[1], 'next')).toBe(true), 15_000)
  })

  it('is replaced when it never stops', async () => {
    const root = makeDepot()
    const { graphs, lines, ask, open, change } = start({ silenceMs: 0 })
    await open(root)
    order(root, 'hang', 'parse')
    change(root, PAGE, '\nexport function first() {}\n')
    await reached(root)
    await ask({ id: 'close', type: 'project.close' })
    await vi.waitFor(() => expect(lines.at(-1)).toBe('The thread that reads the code did not stop in time.'), 15_000)
    expect(await open(root)).toMatchObject({ type: 'project.opened' })
    await vi.waitFor(() => expect(has(graphs.at(-1), 'first')).toBe(true), 15_000)
  })

  it('rejects an open when it cannot start at all, and the process goes on', async () => {
    const root = makeDepot()
    const { failures, answered, open } = start({ path: join(built, 'out/missing.mjs') })
    await open(root)
    expect(failures).toEqual([expect.stringContaining('The thread that reads the code failed: ')])
    expect(await answered(5)).toBe(5)
  })
})

describe('the thread of the app', () => {
  it('saves the map, uses it again, and keeps what it knows between loads', async () => {
    const root = makeDepot()
    const path = join(built, 'out/real.mjs')
    const { host, graphs, lines, maps, ask, open, change } = start({ path })
    await open(root)
    const loaded = await loadProject(root)
    expect(graphs[0]!.graph).toStrictEqual(await fullRead(root))
    expect(await host.getSourceHashes()).toEqual(loaded.ok && loaded.hashes?.())
    const parts = await ask({ id: 'parts', type: 'graph.parts', page: 'route:/' })
    expect(parts).toMatchObject({ answer: { root, generation: 1, parts: { page: 'route:/', isRead: true } } })
    await vi.waitFor(() => expect(readdirSync(maps.folder).filter((name) => name.endsWith('.db'))).toHaveLength(1), 15_000)

    change(root, PAGE, '\nexport function added() {}\n')
    await vi.waitFor(() => expect(graphs).toHaveLength(2), 15_000)
    expect(lines.at(-1)).toContain(', 1 file parsed again, ')
    expect(await host.getSourceHashes()).not.toBeNull()

    await ask({ id: 'close', type: 'project.close' })
    expect(await host.getSourceHashes()).toBeNull()
    await open(root)
    expect(lines.some((line) => line.includes('saved map'))).toBe(true)
  })

  it('tells that the code changed after the saved map was opened, and reads in full before it gives parts', async () => {
    const root = makeDepot()
    const { graphs, maps, ask, open } = start({ path: join(built, 'out/real.mjs') })
    await open(root)
    await vi.waitFor(() => expect(readdirSync(maps.folder).filter((name) => name.endsWith('.db'))).toHaveLength(1), 15_000)
    await ask({ id: 'close', type: 'project.close' })
    await open(root)
    expect(graphs).toHaveLength(2)
    expect(graphs[1]).not.toHaveProperty('outdated')

    // The watcher has not told about this file yet.
    mkdirSync(join(root, 'app/added'))
    writeFileSync(join(root, 'app/added/page.tsx'), 'export default function Added() { return null }\n')
    const page = 'route:/added'
    const answer = await ask({ id: 'parts', type: 'graph.parts', page })
    expect(graphs).toHaveLength(4)
    expect(graphs[2]).toEqual({ ...graphs[1], outdated: true })
    expect(graphs[3]).not.toHaveProperty('outdated')
    expect(answer).toMatchObject({ answer: { generation: graphs[3]!.generation, parts: { page, isRead: true } } })
  })

  it('passes on why a map could not be saved', async () => {
    // Maps are saved under the real path, and the temporary folder of macOS is behind a link.
    const root = realpathSync(makeDepot())
    const folder = join(mkdtempSync(join(tmpdir(), 'carbonide-thread-maps-')), 'maps')
    writeFileSync(folder, 'a file is in the way')
    const onUnsaved = vi.fn()
    const { open } = start({ path: join(built, 'out/real.mjs'), maps: { folder, version: '1' }, onUnsaved })
    await open(root)
    await vi.waitFor(() => expect(onUnsaved).toHaveBeenCalledWith(root, expect.any(String)), 15_000)
  })
})
