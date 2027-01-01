import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GraphSnapshot, HostEvent, HostResponse } from '../shared/ipc'
import { heapUsed } from './briefs/testkit'
import { largeProject } from './compilers/next/large.fixtures'
import { loadProject } from './compilers/next/load'
import { createMapStore } from './map-store'
import { createHostRuntime, type HostPort, type HostRuntimeOptions } from './runtime'

const hosts: Array<ReturnType<typeof createHostRuntime>> = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stop()))
})

function makeProject(pages: number): string {
  const root = join(mkdtempSync(join(tmpdir(), 'carbonide-reuse-')), 'shop')
  const files: Array<[string, string]> = [['package.json', '{ "dependencies": { "next": "16.0.0" } }'], ...largeProject(pages)]
  for (const [path, text] of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

function start(root: string, options: HostRuntimeOptions = {}) {
  const graphs: GraphSnapshot[] = []
  const failures: string[] = []
  const answers: HostResponse[] = []
  const lines: string[] = []
  const host = createHostRuntime({
    maps: createMapStore({ folder: join(root, '..', 'maps'), version: '1', delayMs: 0 }),
    watch: () => ({ ready: Promise.resolve(), failed: () => false, close: async () => undefined }),
    refreshWaitMs: 20,
    log: (line) => lines.push(line),
    ...options
  })
  hosts.push(host)
  const port: HostPort = {
    on: () => undefined,
    start: () => undefined,
    postMessage: (message) => {
      const envelope = message as HostResponse | { event?: HostEvent }
      if ('id' in envelope) {
        answers.push(envelope)
      } else if (envelope.event?.type === 'graph.updated') {
        graphs.push(envelope.event.payload)
      } else if (envelope.event?.type === 'graph.failed') {
        failures.push(envelope.event.payload.error)
      }
    }
  }
  host.attachPort(port)
  return { host, graphs, failures, answers, lines }
}

async function fullRead(root: string) {
  const loaded = await loadProject(root)
  if (!loaded.ok) {
    throw new Error(loaded.error)
  }
  return loaded.graph
}

const PAGE = 'app/area-3/page-3/page.tsx'

describe('a large project that is read again', () => {
  it('lets the heartbeat and requests be answered within a second', async () => {
    const root = makeProject(300)
    const { host, graphs, answers, lines } = start(root)
    let longest = 0
    let asked = 0
    /** Asks again as soon as there is an answer, and notes how long each one took. */
    async function ask(until: () => boolean): Promise<void> {
      while (!until()) {
        const at = performance.now()
        asked += 1
        await new Promise((resolve) => setTimeout(resolve, 0))
        await host.handleRequest({ id: `beat-${asked}`, type: 'heartbeat' })
        longest = Math.max(longest, performance.now() - at)
      }
    }
    const opening = host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await Promise.all([opening, ask(() => graphs.length === 1)])
    const askedForOpen = asked
    expect(askedForOpen).toBeGreaterThan(5)

    // All pages have this menu, so this is the slowest change.
    appendFileSync(join(root, 'components/menu.tsx'), '\n// Changed.\n')
    host.notifyChanged(root, ['components/menu.tsx'])
    await ask(() => graphs.length === 2)
    expect(asked).toBeGreaterThan(askedForOpen)
    expect(answers.filter(({ id }) => id.startsWith('beat-'))).toHaveLength(asked)
    expect(longest).toBeLessThan(1000)
    expect(lines.at(-1)).toMatch(/^\[map\] Read shop again in [\d.]+ s, 1 file parsed again, /)
    expect(isDeepStrictEqual(graphs[1]!.graph, await fullRead(root))).toBe(true)
  })

  it('finishes only the newest state when files are saved quickly one after the other', async () => {
    const root = makeProject(150)
    const { host, graphs, failures, lines } = start(root)
    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    expect(graphs).toHaveLength(1)
    const menu = 'components/menu.tsx'
    for (let index = 0; index < 5; index += 1) {
      appendFileSync(join(root, menu), `\nexport const saved${index} = () => ${index}\n`)
      host.notifyChanged(root, [menu])
      // The read has started, and is not done, because it has to follow the links of all pages.
      await new Promise((resolve) => setImmediate(resolve))
    }
    await vi.waitFor(() => expect(graphs.length).toBeGreaterThan(1), 15_000)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(graphs).toHaveLength(2)
    expect(isDeepStrictEqual(graphs[1]!.graph, await fullRead(root))).toBe(true)
    expect(failures).toEqual([])
    expect(lines.filter((line) => line.includes('again in'))).toHaveLength(1)
  })

  it('shows new maps while files keep changing faster than a read takes', async () => {
    const root = makeProject(1)
    /** Whether each read was stopped. The first one is the open. */
    const stops: boolean[] = []
    const { host, graphs, failures } = start(root, {
      maxStaleMs: 300,
      load: async (path, report, _reuse, options) => {
        await new Promise((resolve) => setTimeout(resolve, 100))
        stops.push(options?.signal?.aborted === true)
        return loadProject(path, report, undefined, options)
      }
    })
    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    expect(graphs).toHaveLength(1)
    const saving = setInterval(() => host.notifyChanged(root, ['dev.log']), 20)
    try {
      await vi.waitFor(() => expect(graphs.length).toBeGreaterThan(2), 10_000)
    } finally {
      clearInterval(saving)
    }
    const firstNew = stops.indexOf(false, 1)
    expect(stops.slice(1, firstNew)).toContain(true)
    // The limit counts again after the first new map, so reads are stopped again too.
    expect(stops.slice(firstNew + 1)).toContain(true)
    expect(failures).toEqual([])
  })

  it('lets go of older maps while files keep changing faster than a read takes', async () => {
    const root = makeProject(1)
    /** The hashes and the parts of each read, which hold its source text until they are done. */
    const kept: Array<WeakRef<object>> = []
    const { host, graphs } = start(root, {
      // No read is stopped, because background work can get its turn while a stopped read ends.
      maxStaleMs: 0,
      load: async (path, report, _reuse, options) => {
        await new Promise((resolve) => setTimeout(resolve, 100))
        const loaded = await loadProject(path, report, undefined, options)
        if (loaded.ok && loaded.hashes && loaded.parts) {
          kept.push(new WeakRef(loaded.hashes), new WeakRef(loaded.parts))
        }
        return loaded
      }
    })
    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    const saving = setInterval(() => host.notifyChanged(root, ['dev.log']), 20)
    try {
      await vi.waitFor(() => expect(graphs.length).toBeGreaterThan(5), 10_000)
      heapUsed()
      expect(kept.length).toBeGreaterThan(10)
      // Two for the map on screen, and two for one that was just read.
      expect(kept.filter((work) => work.deref()).length).toBeLessThanOrEqual(4)
    } finally {
      clearInterval(saving)
    }
  })

  it('answers with the parts of a page while files keep changing faster than a read takes', async () => {
    const root = makeProject(1)
    const { host, graphs, answers } = start(root, {
      maxStaleMs: 0,
      load: async (path, report, _reuse, options) => {
        await new Promise((resolve) => setTimeout(resolve, 100))
        return loadProject(path, report, undefined, options)
      }
    })
    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    const saving = setInterval(() => host.notifyChanged(root, ['dev.log']), 20)
    try {
      await vi.waitFor(() => expect(graphs.length).toBeGreaterThan(1), 10_000)
      const page = graphs[0]!.graph.nodes.find(({ id }) => id.startsWith('route:'))!.id
      void host.handleRequest({ id: 'parts', type: 'graph.parts', page })
      await vi.waitFor(() => expect(answers.at(-1)?.id).toBe('parts'), 5000)
      expect(answers.at(-1)).toMatchObject({ type: 'graph.parts', answer: { root, parts: expect.anything() } })
    } finally {
      clearInterval(saving)
    }
  })

  it('answers with the parts of a page when each change comes shortly after a fast read', async () => {
    const root = makeProject(1)
    const { host, graphs, answers } = start(root, {
      load: async (path, report, _reuse, options) => {
        const loaded = await loadProject(path, report, undefined, options)
        if (!loaded.ok || !loaded.parts) {
          return loaded
        }
        const parts = loaded.parts
        let turns = 0
        /** Takes half a second for all pages, which is longer than the time between two changes. */
        const readNext = (): boolean => {
          const end = performance.now() + 50
          while (performance.now() < end) {
            // Keeps the process busy, as parsing does.
          }
          turns += 1
          return turns < 10 || parts.readNext()
        }
        return { ...loaded, parts: { ...parts, readNext } }
      }
    })
    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    const saving = setInterval(() => host.notifyChanged(root, ['dev.log']), 300)
    try {
      await vi.waitFor(() => expect(graphs.length).toBeGreaterThan(1), 10_000)
      const page = graphs[0]!.graph.nodes.find(({ id }) => id.startsWith('route:'))!.id
      void host.handleRequest({ id: 'parts', type: 'graph.parts', page })
      await vi.waitFor(() => expect(answers.at(-1)?.id).toBe('parts'), 5000)
      expect(answers.at(-1)).toMatchObject({ type: 'graph.parts', answer: { root, parts: expect.anything() } })
    } finally {
      clearInterval(saving)
    }
  })

  it('parses only what changed when it opens again', async () => {
    const root = makeProject(60)
    const first = start(root)
    await first.host.handleRequest({ id: 'open', type: 'project.open', path: root })
    const store = createMapStore({ folder: join(root, '..', 'maps'), version: '1' })
    await vi.waitFor(() => expect(store.readRemembered(root)).not.toBeNull(), 15_000)
    await first.host.stop()

    appendFileSync(join(root, PAGE), '\nexport const saved = () => 1\n')
    const { host, graphs, lines } = start(root)
    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    expect(graphs[0]).toMatchObject({ outdated: true })
    await vi.waitFor(() => expect(graphs).toHaveLength(2), 15_000)
    expect(lines.at(-1)).toContain(', 1 file parsed again, ')
    expect(isDeepStrictEqual(graphs[1]!.graph, await fullRead(root))).toBe(true)
  })
})
