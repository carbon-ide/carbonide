import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, type TestContext } from 'vitest'
import type { AdapterEvent } from '../shared/adapters'
import { HOST_MESSAGE, type GraphSnapshot, type HostEvent, type HostRequest, type HostResponse } from '../shared/ipc'
import { createFakeAdapter } from './adapters/fake'
import type { AgentAdapter } from './adapters/types'
import { commitAll } from './agent-runs.fixtures'
import { heapUsed } from './briefs/testkit'
import { loadCompiledProject } from './compilers'
import { sourceHash } from './graph/sourceHash'
import { createHostRuntime, type HostPort } from './runtime'
import { watchProject } from './watch'

const hosts: Array<ReturnType<typeof createHostRuntime>> = []

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.stop()))
  hosts.length = 0
})

function writeNextApp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `carbonide-host-${label}-`))
  mkdirSync(join(root, 'app'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
  writeFileSync(
    join(root, 'app/page.tsx'),
    `export default function ${label}() { return null }\n`
  )
  return root
}

const LARGE_APP_PARTS = 20
const LARGE_FILE_PADDING = 500_000
/** Half of the app's source text. A host that has let go of the text grows by less. */
const RELEASED_GROWTH = LARGE_APP_PARTS * LARGE_FILE_PADDING

/** Each name and stylesheet doc is one long word, which V8 can keep as a reference to the whole source. */
function writeLargeApp(): string {
  const root = writeNextApp('large')
  const padding = `/* ${'x'.repeat(LARGE_FILE_PADDING)} */\n`
  const styles: string[] = []
  mkdirSync(join(root, 'lib'))
  for (let idx = 0; idx < LARGE_APP_PARTS; idx += 1) {
    writeFileSync(
      join(root, `lib/part${idx}.ts`),
      `/** Describes one part of the app. */\nexport function describeTheAppPart${idx}() { return null }\n${padding}`
    )
    writeFileSync(join(root, `lib/part${idx}.css`), `/* Styles-for-one-app-part. */\n${padding}`)
    styles.push(`import '../lib/part${idx}.css'\n`)
  }
  writeFileSync(
    join(root, 'app/page.tsx'),
    `${styles.join('')}export default function Large() { return null }\n`
  )
  return root
}

/** Runs `onFirstGraph` while the host publishes its first graph, before any file is hashed. */
function portWithFirstGraph(recorder: ReturnType<typeof createRecorder>, onFirstGraph: () => void): HostPort {
  let called = false
  return {
    on: recorder.port.on,
    start: recorder.port.start,
    postMessage: (message) => {
      recorder.port.postMessage(message)
      if (!called && recorder.snapshots.length > 0) {
        called = true
        onFirstGraph()
      }
    }
  }
}

const LONGER_THAN_A_TURN_MS = 15
const PART_WAY_FILES = 40

function workFor(ms: number): void {
  const end = performance.now() + ms
  while (performance.now() < end) {
    // Keeps the thread busy, like hashing does.
  }
}

/** Opens an app and returns after its first file is hashed. `hashed` counts the files of each load. */
async function openWhileHashing(): Promise<{
  host: ReturnType<typeof createHostRuntime>
  recorder: ReturnType<typeof createRecorder>
  root: string
  hashed: number[]
}> {
  const root = writeNextApp('one')
  mkdirSync(join(root, 'lib'))
  for (let idx = 1; idx < PART_WAY_FILES; idx += 1) {
    writeFileSync(join(root, `lib/part${idx}.ts`), `export function part${idx}() { return ${idx} }\n`)
  }
  const hashed: number[] = []
  let started: () => void = () => undefined
  const firstFile = new Promise<void>((resolve) => {
    started = resolve
  })
  const host = createHostRuntime({
    load: async (path) => {
      const loaded = await loadCompiledProject(path)
      if (!loaded.ok) {
        return loaded
      }
      const load = hashed.push(0) - 1
      return {
        ...loaded,
        hashNext: () => {
          const more = loaded.hashNext?.() ?? false
          if (more) {
            hashed[load] = (hashed[load] ?? 0) + 1
            workFor(LONGER_THAN_A_TURN_MS)
            started()
          }
          return more
        }
      }
    },
    watch: () => silentWatch()
  })
  hosts.push(host)
  const recorder = createRecorder()
  host.attachPort(recorder.port)
  const opening = host.handleRequest({ id: 'open', type: 'project.open', path: root })
  await firstFile
  await opening
  return { host, recorder, root, hashed }
}

function pageMarker(root: string): string {
  const text = readFileSync(join(root, 'app/page.tsx'), 'utf8')
  if (text.includes('three')) {
    return 'three'
  }
  if (text.includes('two')) {
    return 'two'
  }
  return 'one'
}

function silentWatch(): {
  ready: Promise<void>
  failed: () => boolean
  close: () => Promise<void>
} {
  return {
    ready: Promise.resolve(),
    failed: () => false,
    close: async () => undefined
  }
}

function createRecorder(): {
  port: HostPort
  snapshots: GraphSnapshot[]
  responses: HostResponse[]
  changes: Array<{ root: string; paths: string[] }>
  failures: Array<{ root: string; error: string }>
  runUpdates: Array<{ runs: Array<{ id: string; status: string; projectRoot: string }> }>
  adapterEvents: AdapterEvent[]
  post: (request: { id: string; type: string; path?: string }) => void
} {
  const snapshots: GraphSnapshot[] = []
  const responses: HostResponse[] = []
  const changes: Array<{ root: string; paths: string[] }> = []
  const failures: Array<{ root: string; error: string }> = []
  const runUpdates: Array<{ runs: Array<{ id: string; status: string; projectRoot: string }> }> = []
  const adapterEvents: AdapterEvent[] = []
  let listener: ((event: { data: unknown }) => void) | undefined
  const port: HostPort = {
    on(_event, next) {
      listener = next
    },
    start() {},
    postMessage(message: unknown) {
      const envelope = message as HostResponse | { type?: string; event?: HostEvent }
      if ('id' in envelope) {
        responses.push(envelope)
        return
      }
      if (envelope.event?.type === 'graph.updated') {
        snapshots.push(envelope.event.payload)
      }
      if (envelope.event?.type === 'graph.failed') {
        failures.push(envelope.event.payload)
      }
      if (envelope.event?.type === 'project.changed') {
        changes.push(envelope.event.payload)
      }
      if (envelope.event?.type === 'agent-run.updated') {
        runUpdates.push(envelope.event.payload)
      }
      if (envelope.event?.type === 'adapter.event') {
        adapterEvents.push(envelope.event.payload)
      }
    }
  }
  return {
    port,
    snapshots,
    responses,
    changes,
    failures,
    runUpdates,
    adapterEvents,
    post: (request) => {
      listener?.({ data: { type: HOST_MESSAGE.request, request } })
    }
  }
}

describe('host graph loads', () => {
  it('shows only the new project when switching during a slow load', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let firstLoads = 0
    const host = createHostRuntime({
      load: async (root) => {
        if (root === first) {
          firstLoads += 1
          if (firstLoads > 1) {
            await gate
          }
        }
        return loadCompiledProject(root)
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    host.notifyChanged(first, ['app/page.tsx'])
    await waitFor(() => firstLoads > 1)
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    release?.()
    await opening
    await waitFor(() => recorder.snapshots.at(-1)?.root === second)

    const latest = recorder.snapshots.at(-1)
    const secondAt = recorder.snapshots.findIndex((snapshot) => snapshot.root === second)
    expect(latest?.root).toBe(second)
    expect(secondAt).toBeGreaterThanOrEqual(0)
    expect(recorder.snapshots.slice(secondAt).every((snapshot) => snapshot.root === second)).toBe(
      true
    )
    expect(latest?.graph.nodes.some((node) => node.label === 'second')).toBe(true)
    expect(latest?.graph.nodes.some((node) => node.label === 'first')).toBe(false)
  })

  it('ends with the newest graph when a save arrives during a slow load', async () => {
    const root = writeNextApp('one')
    let release: (() => void) | undefined
    let holdNextReload = false
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const seen: string[] = []
    const host = createHostRuntime({
      load: async (path) => {
        const loaded = await loadCompiledProject(path)
        seen.push(pageMarker(path))
        if (holdNextReload) {
          holdNextReload = false
          await gate
        }
        return loaded
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    holdNextReload = true
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return "two" }\n')
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() => seen.includes('two'))
    writeFileSync(
      join(root, 'app/page.tsx'),
      'export default function Extra() { return "three" }\nexport function extra() { return 1 }\n'
    )
    host.notifyChanged(root, ['app/page.tsx'])
    release?.()
    await waitFor(() =>
      recorder.snapshots.some((snapshot) => snapshot.graph.nodes.some((node) => node.label === 'extra'))
    )

    const latest = recorder.snapshots.at(-1)
    expect(latest?.root).toBe(root)
    expect(latest?.graph.nodes.some((node) => node.label === 'extra')).toBe(true)
    expect(seen.at(-1)).toBe('three')
  })

  it('publishes a change on the new project after an outgoing slow reload ends', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let firstLoads = 0
    const host = createHostRuntime({
      load: async (root) => {
        if (root === first) {
          firstLoads += 1
          if (firstLoads > 1) {
            await gate
          }
        }
        return loadCompiledProject(root)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    host.notifyChanged(first, ['app/page.tsx'])
    await waitFor(() => firstLoads > 1)
    await host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    writeFileSync(
      join(second, 'app/page.tsx'),
      'export default function second() { return null }\nexport function extra() { return 1 }\n'
    )
    host.notifyChanged(second, ['app/page.tsx'])
    release?.()
    await waitFor(() =>
      recorder.snapshots.some(
        (snapshot) =>
          snapshot.root === second && snapshot.graph.nodes.some((node) => node.label === 'extra')
      )
    )

    const latest = recorder.snapshots.at(-1)
    expect(latest?.root).toBe(second)
    expect(latest?.graph.nodes.some((node) => node.label === 'extra')).toBe(true)
  })

  it('reloads the new project before an outgoing slow reload finishes', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let firstLoads = 0
    const host = createHostRuntime({
      load: async (root) => {
        if (root === first) {
          firstLoads += 1
          if (firstLoads > 1) {
            await gate
          }
        }
        return loadCompiledProject(root)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    host.notifyChanged(first, ['app/page.tsx'])
    await waitFor(() => firstLoads > 1)
    await host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    writeFileSync(
      join(second, 'app/page.tsx'),
      'export default function second() { return null }\nexport function extra() { return 1 }\n'
    )
    host.notifyChanged(second, ['app/page.tsx'])
    await waitFor(() =>
      recorder.snapshots.some(
        (snapshot) =>
          snapshot.root === second && snapshot.graph.nodes.some((node) => node.label === 'extra')
      )
    )

    const latest = recorder.snapshots.at(-1)
    expect(latest?.root).toBe(second)
    expect(latest?.graph.nodes.some((node) => node.label === 'extra')).toBe(true)
    release?.()
  })

  it('keeps the published graph when a later reload fails', async () => {
    const root = writeNextApp('one')
    let loads = 0
    const host = createHostRuntime({
      load: async (path) => {
        loads += 1
        if (loads > 1) {
          return { ok: false, error: 'The project graph could not be loaded.' }
        }
        return loadCompiledProject(path)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() => loads > 1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    await host.handleRequest({ id: 'graph', type: 'graph.get' })

    expect(recorder.responses.at(-1)).toMatchObject({
      id: 'graph',
      type: 'graph.state',
      snapshot: { root }
    })
    expect(recorder.snapshots).toHaveLength(1)
  })

  it('keeps source hashes in the host and off the canvas snapshot', async () => {
    const root = writeNextApp('one')
    const host = createHostRuntime({ watch: () => silentWatch() })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await waitFor(() => recorder.snapshots.length > 0)

    const hashes = host.getSourceHashes()
    expect(hashes?.files['app/page.tsx']).toEqual(expect.any(String))
    expect(JSON.stringify(recorder.snapshots[0]).includes(hashes?.files['app/page.tsx'] ?? 'missing')).toBe(
      false
    )
    expect(recorder.snapshots[0]?.graph.nodes.every((node) => 'doc' in node && 'symbol' in node)).toBe(
      true
    )

    await host.handleRequest({ id: 'close', type: 'project.close' })
    expect(host.getSourceHashes()).toBeNull()
  })

  it('publishes the graph before hashing, then hashes once without a request', async () => {
    const root = writeNextApp('one')
    const recorder = createRecorder()
    let runs = 0
    let graphsAtFirstHash: number | undefined
    const host = createHostRuntime({
      load: async (path) => {
        const loaded = await loadCompiledProject(path)
        if (!loaded.ok || !loaded.hashes) {
          return loaded
        }
        const { hashes, hashNext } = loaded
        return {
          ...loaded,
          hashes: () => {
            runs += 1
            return hashes()
          },
          hashNext: () => {
            graphsAtFirstHash ??= recorder.snapshots.length
            return hashNext?.() ?? false
          }
        }
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await waitFor(() => runs > 0)
    expect(recorder.snapshots).toHaveLength(1)
    expect(graphsAtFirstHash).toBe(1)

    const hashes = host.getSourceHashes()
    expect(hashes?.files['app/page.tsx']).toEqual(expect.any(String))
    expect(host.getSourceHashes()).toBe(hashes)
    expect(runs).toBe(1)
  })

  it('releases the source text after a load, without a request for hashes', async () => {
    const root = writeLargeApp()
    const host = createHostRuntime({ watch: () => silentWatch() })
    hosts.push(host)
    const recorder = createRecorder()
    let atPublish = 0
    const before = heapUsed()
    host.attachPort(
      portWithFirstGraph(recorder, () => {
        atPublish = heapUsed()
      })
    )

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    // The text is still held here, so the measurement can see it.
    expect(atPublish - before).toBeGreaterThan(RELEASED_GROWTH)
    await waitFor(() => heapUsed() - before < RELEASED_GROWTH, 10000)

    const labels = recorder.snapshots[0]?.graph.nodes.map((node) => node.label)
    expect(labels).toContain('describeTheAppPart0')
    expect(Object.keys(host.getSourceHashes()?.files ?? {})).toHaveLength(LARGE_APP_PARTS * 2 + 1)
  }, 20000)

  it('releases the source text after a failed reload and keeps the hashes of the kept graph', async () => {
    const root = writeLargeApp()
    let loads = 0
    const host = createHostRuntime({
      load: async (path) => {
        loads += 1
        const loaded = await loadCompiledProject(path)
        return loads > 1 ? { ok: false, error: 'The project graph could not be loaded.' } : loaded
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(
      portWithFirstGraph(recorder, () => {
        queueMicrotask(() => host.notifyChanged(root, ['app/page.tsx']))
      })
    )
    const before = heapUsed()

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await waitFor(() => recorder.failures.length > 0, 10000)
    await waitFor(() => heapUsed() - before < RELEASED_GROWTH, 10000)

    expect(recorder.snapshots).toHaveLength(1)
    expect(Object.keys(host.getSourceHashes()?.files ?? {})).toHaveLength(LARGE_APP_PARTS * 2 + 1)
  }, 20000)

  it('answers requests between the files it hashes', async () => {
    const root = writeNextApp('one')
    const recorder = createRecorder()
    let hashed = 0
    let hashedAtAnswer: number | undefined
    const host = createHostRuntime({
      load: async (path) => {
        const loaded = await loadCompiledProject(path)
        return {
          ...loaded,
          hashNext: () => {
            if (hashed === 5) {
              return false
            }
            hashed += 1
            if (hashed === 1) {
              setImmediate(() => recorder.post({ id: 'during', type: 'project.get' }))
            }
            workFor(LONGER_THAN_A_TURN_MS)
            return true
          }
        }
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    host.attachPort({
      ...recorder.port,
      postMessage: (message) => {
        recorder.port.postMessage(message)
        if (recorder.responses.at(-1)?.id === 'during') {
          hashedAtAnswer ??= hashed
        }
      }
    })

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await waitFor(() => hashed === 5 && hashedAtAnswer !== undefined)
    expect(hashedAtAnswer).toBeLessThan(5)
  })

  it('stops hashing a project that is closed part-way', async () => {
    const { host, hashed } = await openWhileHashing()

    await host.handleRequest({ id: 'close', type: 'project.close' })
    const atClose = hashed[0]
    expect(atClose).toBeLessThan(PART_WAY_FILES)
    expect(host.getSourceHashes()).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(hashed).toEqual([atClose])
  })

  it('stops hashing the old graph when a save replaces it part-way', async () => {
    const { host, hashed, recorder, root } = await openWhileHashing()

    const saved = 'export default function two() { return 2 }\n'
    writeFileSync(join(root, 'app/page.tsx'), saved)
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() => recorder.snapshots.length > 1)
    const oldFiles = hashed[0]
    expect(oldFiles).toBeLessThan(PART_WAY_FILES)
    await waitFor(() => hashed[1] === PART_WAY_FILES)

    expect(hashed).toEqual([oldFiles, PART_WAY_FILES])
    expect(host.getSourceHashes()?.files['app/page.tsx']).toBe(sourceHash('app/page.tsx', saved))
  })

  it('returns every hash when they are requested part-way', async () => {
    const { host, root } = await openWhileHashing()
    const loaded = await loadCompiledProject(root)

    const hashes = host.getSourceHashes()
    expect(Object.keys(hashes?.files ?? {})).toHaveLength(PART_WAY_FILES)
    expect(hashes).toEqual(loaded.ok ? loaded.hashes?.() : null)
  })

  it('hashes the source the graph was built from when a file is edited afterwards', async () => {
    const root = writeNextApp('one')
    const page = join(root, 'app/page.tsx')
    const original = readFileSync(page, 'utf8')
    const host = createHostRuntime({ watch: () => silentWatch() })
    hosts.push(host)
    host.attachPort(
      portWithFirstGraph(createRecorder(), () => {
        writeFileSync(page, 'export default function two() { return 2 }\n')
      })
    )

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(readFileSync(page, 'utf8')).not.toBe(original)
    expect(host.getSourceHashes()?.files['app/page.tsx']).toBe(sourceHash('app/page.tsx', original))
  })

  it('replaces source hashes after a reload and keeps them when a reload fails', async () => {
    const root = writeNextApp('one')
    let loads = 0
    const host = createHostRuntime({
      load: async (path) => {
        loads += 1
        if (loads > 2) {
          return { ok: false, error: 'The project graph could not be loaded.' }
        }
        return loadCompiledProject(path)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await waitFor(() => recorder.snapshots.length > 0)
    const first = host.getSourceHashes()?.files['app/page.tsx']
    expect(first).toEqual(expect.any(String))

    writeFileSync(join(root, 'app/page.tsx'), 'export default function two() { return null }\n')
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() => loads > 1 && recorder.snapshots.length > 1)
    const second = host.getSourceHashes()?.files['app/page.tsx']
    expect(second).toEqual(expect.any(String))
    expect(second).not.toBe(first)

    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() => loads > 2)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(host.getSourceHashes()?.files['app/page.tsx']).toBe(second)
  })

  it('does not publish an older initial graph after a newer reload fails', async () => {
    const root = writeNextApp('one')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let loads = 0
    const host = createHostRuntime({
      load: async (path) => {
        loads += 1
        if (loads === 1) {
          const loaded = await loadCompiledProject(path)
          await gate
          return loaded
        }
        return { ok: false, error: 'The project graph could not be loaded.' }
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    const opening = host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await waitFor(() => loads > 0)
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() => loads > 1)
    release?.()
    await opening
    await host.handleRequest({ id: 'graph', type: 'graph.get' })

    expect(recorder.snapshots).toHaveLength(0)
    expect(recorder.responses.at(-1)).toEqual({ id: 'graph', type: 'graph.state', snapshot: null })
  })

  it('rejects an open that does not finish compiling in time', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({
      openTimeoutMs: 40,
      load: async (root) => {
        if (root === second) {
          await gate
        }
        return loadCompiledProject(root)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    await host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    release?.()
    await host.handleRequest({ id: 'project', type: 'project.get' })

    expect(recorder.responses[1]).toEqual({
      id: 'open-2',
      type: 'project.rejected',
      error: 'The project could not be opened in time.'
    })
    expect(recorder.responses.at(-1)).toMatchObject({ id: 'project', type: 'project.state', root: first })
    expect(recorder.snapshots.at(-1)?.root).toBe(first)
  })

  it('acknowledges the new project without waiting for the previous reload', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let firstLoads = 0
    const host = createHostRuntime({
      load: async (root) => {
        if (root === first) {
          firstLoads += 1
          if (firstLoads > 1) {
            await gate
          }
        }
        return loadCompiledProject(root)
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    host.notifyChanged(first, ['app/page.tsx'])
    await waitFor(() => firstLoads > 1)
    await host.handleRequest({ id: 'open-2', type: 'project.open', path: second })

    expect(recorder.responses.at(-1)).toMatchObject({
      id: 'open-2',
      type: 'project.opened',
      root: second
    })
    release?.()
  })

  it('rejects an open when the watcher fails during the initial load', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let failSecond: (() => void) | undefined
    let secondLoads = 0
    const host = createHostRuntime({
      load: async (root) => {
        if (root === second) {
          secondLoads += 1
          await gate
        }
        return loadCompiledProject(root)
      },
      watch: (root, onChange, debounceMs, onError) => {
        const watched = watchProject(root, onChange, debounceMs, onError)
        if (root !== second) {
          return watched
        }
        let failed = false
        failSecond = () => {
          failed = true
          onError?.(new Error('Project watch failed'))
        }
        return {
          ready: watched.ready,
          failed: () => failed || watched.failed(),
          close: () => watched.close()
        }
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    await waitFor(() => secondLoads > 0 && failSecond !== undefined)
    failSecond?.()
    release?.()
    await opening

    expect(recorder.responses.at(-1)).toEqual({
      id: 'open-2',
      type: 'project.rejected',
      error: 'The project could not be watched.'
    })
    await host.handleRequest({ id: 'project', type: 'project.get' })
    expect(recorder.responses.at(-1)).toMatchObject({ id: 'project', type: 'project.state', root: first })
  })

  it('ignores a close-time flush so the next project can reload immediately', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let firstLoads = 0
    const host = createHostRuntime({
      load: async (root) => {
        if (root === first) {
          firstLoads += 1
          if (firstLoads > 1) {
            await gate
          }
        }
        return loadCompiledProject(root)
      },
      watch: (root, onChange) => ({
        ready: Promise.resolve(),
        failed: () => false,
        close: async () => {
          if (root === first) {
            onChange(['app/page.tsx'])
          }
        }
      })
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    await host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    writeFileSync(
      join(second, 'app/page.tsx'),
      'export default function second() { return null }\nexport function extra() { return 1 }\n'
    )
    host.notifyChanged(second, ['app/page.tsx'])
    await waitFor(() =>
      recorder.snapshots.some(
        (snapshot) =>
          snapshot.root === second && snapshot.graph.nodes.some((node) => node.label === 'extra')
      )
    )

    expect(firstLoads).toBe(1)
    expect(recorder.snapshots.at(-1)?.graph.nodes.some((node) => node.label === 'extra')).toBe(true)
    release?.()
  })

  it('acknowledges an open without waiting for a reload started during the initial load', async () => {
    const root = writeNextApp('one')
    let releaseInitial: (() => void) | undefined
    let releaseReload: (() => void) | undefined
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve
    })
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve
    })
    let loads = 0
    const host = createHostRuntime({
      load: async (path) => {
        loads += 1
        const loaded = await loadCompiledProject(path)
        if (loads === 1) {
          await initialGate
        } else {
          await reloadGate
        }
        return loaded
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    const opening = host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await waitFor(() => loads > 0)
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() => loads > 1)
    releaseInitial?.()
    await opening

    expect(recorder.responses.at(-1)).toMatchObject({ id: 'open', type: 'project.opened', root })
    releaseReload?.()
  })

  it('acknowledges an open when a reload publishes before the initial load returns', async () => {
    const root = writeNextApp('one')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let loads = 0
    const host = createHostRuntime({
      openTimeoutMs: 80,
      load: async (path) => {
        loads += 1
        if (loads === 1) {
          await gate
        }
        return loadCompiledProject(path)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    const opening = host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await waitFor(() => loads > 0)
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() => recorder.snapshots.length > 0)
    await opening

    expect(recorder.responses.at(-1)).toMatchObject({ id: 'open', type: 'project.opened', root })
    expect(recorder.snapshots.at(-1)?.root).toBe(root)
    release?.()
  })

  it('rejects a hung detector without dropping the open project', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({
      detectTimeoutMs: 40,
      detect: async (root) => {
        if (root === second) {
          await gate
        }
        return { ok: true }
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    recorder.post({ id: 'open-2', type: 'project.open', path: second })
    recorder.post({ id: 'project', type: 'project.get' })
    await waitFor(() => recorder.responses.some((response) => response.id === 'project'))

    expect(recorder.responses.find((response) => response.id === 'open-2')).toEqual({
      id: 'open-2',
      type: 'project.rejected',
      error: 'The project could not be opened in time.'
    })
    expect(recorder.responses.find((response) => response.id === 'project')).toMatchObject({
      id: 'project',
      type: 'project.state',
      root: first
    })
    release?.()
  })

  it('fails a hung reload so a later change can publish', async () => {
    const root = writeNextApp('one')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let loads = 0
    const host = createHostRuntime({
      reloadTimeoutMs: 40,
      load: async (path) => {
        loads += 1
        if (loads === 2) {
          await gate
        }
        return loadCompiledProject(path)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() => recorder.failures.length > 0)
    writeFileSync(
      join(root, 'app/page.tsx'),
      'export default function one() { return null }\nexport function extra() { return 1 }\n'
    )
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() =>
      recorder.snapshots.some((snapshot) => snapshot.graph.nodes.some((node) => node.label === 'extra'))
    )

    expect(recorder.failures[0]).toEqual({
      root,
      error: 'The project graph could not be loaded in time.'
    })
    expect(recorder.snapshots.at(-1)?.graph.nodes.some((node) => node.label === 'extra')).toBe(true)
    release?.()
  })

  it('replies when the initial compiler load rejects', async () => {
    const root = writeNextApp('one')
    const host = createHostRuntime({
      load: async () => {
        throw new Error('The compiler load rejected.')
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await host.handleRequest({ id: 'project', type: 'project.get' })

    expect(recorder.responses[0]).toMatchObject({ id: 'open', type: 'project.opened', root })
    expect(recorder.responses.at(-1)).toMatchObject({ id: 'project', type: 'project.state', root })
  })

  it('rejects an open when the compiler detector rejects', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    const host = createHostRuntime({
      detect: async (root) => {
        if (root === second) {
          throw new Error('The compiler detector rejected.')
        }
        return { ok: true }
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    await host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    await host.handleRequest({ id: 'project', type: 'project.get' })

    expect(recorder.responses[1]).toEqual({
      id: 'open-2',
      type: 'project.rejected',
      error: 'The compiler detector rejected.'
    })
    expect(recorder.responses.at(-1)).toMatchObject({ id: 'project', type: 'project.state', root: first })
  })

  it('restores the previous project without waiting for a failed watcher compile', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let failSecond: (() => void) | undefined
    let secondLoads = 0
    const host = createHostRuntime({
      load: async (root) => {
        if (root === second) {
          secondLoads += 1
          await gate
        }
        return loadCompiledProject(root)
      },
      watch: (root, _onChange, _debounceMs, onError) => {
        if (root !== second) {
          return silentWatch()
        }
        let failed = false
        failSecond = () => {
          failed = true
          onError?.(new Error('Project watch failed'))
        }
        return {
          ready: Promise.resolve(),
          failed: () => failed,
          close: async () => undefined
        }
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    await waitFor(() => secondLoads > 0 && failSecond !== undefined)
    failSecond?.()
    await opening

    expect(recorder.responses.at(-1)).toEqual({
      id: 'open-2',
      type: 'project.rejected',
      error: 'The project could not be watched.'
    })
    await host.handleRequest({ id: 'project', type: 'project.get' })
    expect(recorder.responses.at(-1)).toMatchObject({ id: 'project', type: 'project.state', root: first })
    release?.()
  })

  it('stops only runs started in a project whose open was rejected', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let secondLoads = 0
    const host = createHostRuntime({
      openTimeoutMs: 80,
      load: async (root) => {
        if (root === second) {
          secondLoads += 1
          await gate
        }
        return loadCompiledProject(root)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    await host.handleRequest({
      id: 'kept-before',
      type: 'adapter.start',
      provider: 'fake',
      cwd: second,
      prompt: 'Already running in the next project',
      permissionMode: 'auto'
    })
    await host.handleRequest({
      id: 'kept-open',
      type: 'adapter.start',
      provider: 'fake',
      cwd: first,
      prompt: 'Stay with the open project',
      permissionMode: 'auto'
    })
    const before = recorder.responses.filter((response) => response.type === 'adapter.started')
    expect(before).toHaveLength(2)

    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    await waitFor(() => secondLoads > 0)
    await host.handleRequest({
      id: 'during',
      type: 'adapter.start',
      provider: 'fake',
      cwd: second,
      prompt: 'Started while the open was pending',
      permissionMode: 'auto'
    })
    const during = recorder.responses.find(
      (response) => response.id === 'during' && response.type === 'adapter.started'
    )
    expect(during?.type).toBe('adapter.started')
    await opening
    release?.()

    expect(recorder.responses.find((response) => response.id === 'open-2')).toEqual({
      id: 'open-2',
      type: 'project.rejected',
      error: 'The project could not be opened in time.'
    })
    if (!during || during.type !== 'adapter.started') {
      return
    }
    await waitFor(() =>
      recorder.adapterEvents.some(
        (event) => event.type === 'session.ended' && event.sessionId === during.sessionId
      )
    )
    const keptIds = before
      .filter((response) => response.type === 'adapter.started')
      .map((response) => response.sessionId)
    expect(
      recorder.adapterEvents.some(
        (event) => event.type === 'session.ended' && keptIds.includes(event.sessionId)
      )
    ).toBe(false)
  })

  it('keeps a same-root run when a reopen is rejected', async () => {
    const root = writeNextApp('one')
    let loads = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({
      openTimeoutMs: 80,
      load: async (path) => {
        loads += 1
        if (loads === 2) {
          await gate
        }
        return loadCompiledProject(path)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: root })
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: root })
    await waitFor(() => loads > 1)
    await host.handleRequest({
      id: 'during',
      type: 'adapter.start',
      provider: 'fake',
      cwd: root,
      prompt: 'Started during the same-root reopen',
      permissionMode: 'auto'
    })
    const started = recorder.responses.find(
      (response) => response.id === 'during' && response.type === 'adapter.started'
    )
    await opening
    release?.()
    await waitFor(() => loads > 2)

    expect(recorder.responses.find((response) => response.id === 'open-2')).toMatchObject({
      type: 'project.rejected'
    })
    await host.handleRequest({ id: 'project', type: 'project.get' })
    expect(recorder.responses.at(-1)).toMatchObject({ id: 'project', type: 'project.state', root })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      started &&
        started.type === 'adapter.started' &&
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
    ).toBe(false)
  })

  it('keeps a nested run when an ancestor open is rejected', async () => {
    const parent = writeNextApp('parent')
    const nested = join(parent, 'app')
    let release: (() => void) | undefined
    let parentLoads = 0
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({
      detect: async () => ({ ok: true }),
      openTimeoutMs: 80,
      load: async (root) => {
        if (root === parent) {
          parentLoads += 1
          await gate
        }
        return loadCompiledProject(root === nested ? parent : root)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: nested })
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: parent })
    await waitFor(() => parentLoads > 0)
    await host.handleRequest({
      id: 'nested-run',
      type: 'adapter.start',
      provider: 'fake',
      cwd: nested,
      prompt: 'Stay in the restored nested project',
      permissionMode: 'auto'
    })
    await host.handleRequest({
      id: 'parent-run',
      type: 'adapter.start',
      provider: 'fake',
      cwd: parent,
      prompt: 'Started in the rejected ancestor',
      permissionMode: 'auto'
    })
    const nestedStarted = recorder.responses.find(
      (response) => response.id === 'nested-run' && response.type === 'adapter.started'
    )
    const parentStarted = recorder.responses.find(
      (response) => response.id === 'parent-run' && response.type === 'adapter.started'
    )
    await opening
    release?.()

    expect(recorder.responses.find((response) => response.id === 'open-2')).toMatchObject({
      type: 'project.rejected'
    })
    if (parentStarted?.type === 'adapter.started') {
      await waitFor(() =>
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === parentStarted.sessionId
        )
      )
    }
    expect(
      parentStarted &&
        parentStarted.type === 'adapter.started' &&
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === parentStarted.sessionId
        )
    ).toBe(true)
    expect(
      nestedStarted &&
        nestedStarted.type === 'adapter.started' &&
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === nestedStarted.sessionId
        )
    ).toBe(false)
  })

  it('stops a run started while a rejected watcher failed during load', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let failSecond: (() => void) | undefined
    let secondLoads = 0
    const host = createHostRuntime({
      load: async (root) => {
        if (root === second) {
          secondLoads += 1
          await gate
        }
        return loadCompiledProject(root)
      },
      watch: (root, onChange, debounceMs, onError) => {
        const watched = watchProject(root, onChange, debounceMs, onError)
        if (root !== second) {
          return watched
        }
        let failed = false
        failSecond = () => {
          failed = true
          onError?.(new Error('Project watch failed'))
        }
        return {
          ready: watched.ready,
          failed: () => failed || watched.failed(),
          close: () => watched.close()
        }
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    await waitFor(() => secondLoads > 0 && failSecond !== undefined)
    await host.handleRequest({
      id: 'during',
      type: 'adapter.start',
      provider: 'fake',
      cwd: second,
      prompt: 'Started while the watcher failed',
      permissionMode: 'auto'
    })
    const started = recorder.responses.find(
      (response) => response.id === 'during' && response.type === 'adapter.started'
    )
    failSecond?.()
    release?.()
    await opening

    expect(recorder.responses.find((response) => response.id === 'open-2')).toMatchObject({
      type: 'project.rejected'
    })
    if (started?.type === 'adapter.started') {
      await waitFor(() =>
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
      )
    }
    expect(
      started &&
        started.type === 'adapter.started' &&
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
    ).toBe(true)
  })

  it('stops a run started while a rejected watch was starting', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({
      watch: (root) => {
        if (root !== second) {
          return silentWatch()
        }
        return {
          ready: gate.then(() => {
            throw new Error('The project could not be watched.')
          }),
          failed: () => false,
          close: async () => undefined
        }
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    await host.handleRequest({
      id: 'during',
      type: 'adapter.start',
      provider: 'fake',
      cwd: second,
      prompt: 'Started while the watch was starting',
      permissionMode: 'auto'
    })
    const started = recorder.responses.find(
      (response) => response.id === 'during' && response.type === 'adapter.started'
    )
    release?.()
    await opening

    expect(recorder.responses.find((response) => response.id === 'open-2')).toMatchObject({
      type: 'project.rejected'
    })
    if (started?.type === 'adapter.started') {
      await waitFor(() =>
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
      )
    }
    expect(
      started &&
        started.type === 'adapter.started' &&
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
    ).toBe(true)
  })

  it('stops a run started while detection of another project is rejected', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({
      detect: async (root) => {
        if (root === second) {
          await gate
          throw new Error('The compiler detector rejected.')
        }
        return { ok: true }
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    await host.handleRequest({
      id: 'kept',
      type: 'adapter.start',
      provider: 'fake',
      cwd: second,
      prompt: 'Already running before detection',
      permissionMode: 'auto'
    })
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    await host.handleRequest({
      id: 'during',
      type: 'adapter.start',
      provider: 'fake',
      cwd: second,
      prompt: 'Started while detection was pending',
      permissionMode: 'auto'
    })
    const kept = recorder.responses.find(
      (response) => response.id === 'kept' && response.type === 'adapter.started'
    )
    const started = recorder.responses.find(
      (response) => response.id === 'during' && response.type === 'adapter.started'
    )
    release?.()
    await opening

    expect(recorder.responses.find((response) => response.id === 'open-2')).toMatchObject({
      type: 'project.rejected'
    })
    if (started?.type === 'adapter.started') {
      await waitFor(() =>
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
      )
    }
    expect(
      kept &&
        kept.type === 'adapter.started' &&
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === kept.sessionId
        )
    ).toBe(false)
  })

  it('keeps the open project run when an alias reopen is accepted', async () => {
    const root = writeNextApp('alias-open')
    const alias = join(mkdtempSync(join(tmpdir(), 'carbonide-host-alias-')), 'project')
    symlinkSync(root, alias)
    const host = createHostRuntime({ watch: () => silentWatch() })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: root })
    await host.handleRequest({
      id: 'run',
      type: 'adapter.start',
      provider: 'fake',
      cwd: root,
      prompt: 'Stay through the alias reopen',
      permissionMode: 'auto'
    })
    const started = recorder.responses.find(
      (response) => response.id === 'run' && response.type === 'adapter.started'
    )
    await host.handleRequest({ id: 'open-2', type: 'project.open', path: alias })

    expect(recorder.responses.find((response) => response.id === 'open-2')).toMatchObject({
      id: 'open-2',
      type: 'project.opened',
      root: alias
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      started &&
        started.type === 'adapter.started' &&
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
    ).toBe(false)
  })

  it('stops a run when the opened project alias is gone', async () => {
    const root = writeNextApp('alias-close')
    const alias = join(mkdtempSync(join(tmpdir(), 'carbonide-host-close-alias-')), 'project')
    symlinkSync(root, alias)
    const host = createHostRuntime({ watch: () => silentWatch() })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open', type: 'project.open', path: alias })
    await host.handleRequest({
      id: 'run',
      type: 'adapter.start',
      provider: 'fake',
      cwd: alias,
      prompt: 'Leave when the alias is closed',
      permissionMode: 'auto'
    })
    const started = recorder.responses.find(
      (response) => response.id === 'run' && response.type === 'adapter.started'
    )
    unlinkSync(alias)
    await host.handleRequest({ id: 'close', type: 'project.close' })

    if (started?.type === 'adapter.started') {
      await waitFor(() =>
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
      )
    }
    expect(started?.type).toBe('adapter.started')
  })

  it('ends every session before it reports that it stopped', async () => {
    const host = createHostRuntime({ watch: () => silentWatch() })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)
    await host.handleRequest({
      id: 'run',
      type: 'adapter.start',
      provider: 'fake',
      cwd: writeNextApp('quit'),
      prompt: 'Leave with the app',
      permissionMode: 'auto'
    })
    expect(recorder.adapterEvents.some((event) => event.type === 'session.ended')).toBe(false)
    await host.stop()
    expect(recorder.adapterEvents.at(-1)).toMatchObject({ type: 'session.ended', reason: 'cancelled' })
  })

  it('keeps a run started after a project close released the project', async () => {
    const root = writeNextApp('one')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({ watch: () => ({ ...silentWatch(), close: () => gate }) })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)
    const start = async (id: string): Promise<string> => {
      await host.handleRequest({
        id,
        type: 'adapter.start',
        provider: 'fake',
        cwd: root,
        prompt: 'Work in the project',
        permissionMode: 'auto'
      })
      const response = recorder.responses.find((candidate) => candidate.id === id)
      if (response?.type !== 'adapter.started') {
        throw new Error('The fake run did not start.')
      }
      return response.sessionId
    }
    const hasEnded = (sessionId: string): boolean =>
      recorder.adapterEvents.some((event) => event.type === 'session.ended' && event.sessionId === sessionId)

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    const before = await start('before')
    const closing = host.handleRequest({ id: 'close', type: 'project.close' })
    const after = await start('after')
    release?.()
    await closing

    await waitFor(() => hasEnded(before))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(hasEnded(after)).toBe(false)
  })

  it('does not commit an open that finishes after the caller deadline', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({
      openCommitDeadlineMs: 40,
      load: async (root) => {
        if (root === second) {
          await gate
        }
        return loadCompiledProject(root)
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    // This open must succeed, so it does not use the 40 ms limit, which a busy computer can pass.
    await host.handleRequest({
      id: 'open-1',
      type: 'project.open',
      path: first,
      deadline: Date.now() + 60_000
    })
    await host.handleRequest({
      id: 'run',
      type: 'adapter.start',
      provider: 'fake',
      cwd: first,
      prompt: 'Stay if the later open is too late',
      permissionMode: 'auto'
    })
    const started = recorder.responses.find(
      (response) => response.id === 'run' && response.type === 'adapter.started'
    )
    const opening = host.handleRequest({
      id: 'open-2',
      type: 'project.open',
      path: second,
      deadline: Date.now() - 1
    })
    release?.()
    await opening

    expect(recorder.responses.find((response) => response.id === 'open-2')).toEqual({
      id: 'open-2',
      type: 'project.rejected',
      error: 'The project could not be opened in time.'
    })
    await host.handleRequest({ id: 'project', type: 'project.get' })
    expect(recorder.responses.at(-1)).toMatchObject({ id: 'project', type: 'project.state', root: first })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      started &&
        started.type === 'adapter.started' &&
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
    ).toBe(false)
  })

  it('stops a run started through an alias that disappears during detection', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    const alias = join(mkdtempSync(join(tmpdir(), 'carbonide-host-detect-alias-')), 'project')
    symlinkSync(second, alias)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({
      detect: async (root) => {
        if (root === alias) {
          await gate
          throw new Error('The compiler detector rejected.')
        }
        return { ok: true }
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: alias })
    await host.handleRequest({
      id: 'during',
      type: 'adapter.start',
      provider: 'fake',
      cwd: alias,
      prompt: 'Started through the alias',
      permissionMode: 'auto'
    })
    const started = recorder.responses.find(
      (response) => response.id === 'during' && response.type === 'adapter.started'
    )
    unlinkSync(alias)
    release?.()
    await opening

    if (started?.type === 'adapter.started') {
      await waitFor(() =>
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
      )
    }
    expect(started?.type).toBe('adapter.started')
  })

  it('rejects an open when the project alias changes during detection', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    const third = writeNextApp('third')
    const alias = join(mkdtempSync(join(tmpdir(), 'carbonide-host-retarget-')), 'project')
    symlinkSync(second, alias)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({
      detect: async (root) => {
        if (root === alias) {
          await gate
        }
        return { ok: true }
      },
      watch: () => silentWatch()
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: alias })
    await host.handleRequest({
      id: 'during',
      type: 'adapter.start',
      provider: 'fake',
      cwd: alias,
      prompt: 'Started before the alias moved',
      permissionMode: 'auto'
    })
    const started = recorder.responses.find(
      (response) => response.id === 'during' && response.type === 'adapter.started'
    )
    unlinkSync(alias)
    symlinkSync(third, alias)
    release?.()
    await opening

    expect(recorder.responses.find((response) => response.id === 'open-2')).toEqual({
      id: 'open-2',
      type: 'project.rejected',
      error: 'The project path changed while it was opening.'
    })
    await host.handleRequest({ id: 'project', type: 'project.get' })
    expect(recorder.responses.at(-1)).toMatchObject({ id: 'project', type: 'project.state', root: first })
    expect(started?.type).toBe('adapter.started')
    if (started?.type === 'adapter.started') {
      await waitFor(() =>
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
        )
      )
    }
  })

  it('releases the project when its watch fails during a reopen whose alias moves', async () => {
    const root = writeNextApp('first')
    const other = writeNextApp('second')
    const alias = join(mkdtempSync(join(tmpdir(), 'carbonide-host-fault-alias-')), 'project')
    symlinkSync(root, alias)
    let failWatch: (() => void) | undefined
    let watchClosed = false
    let aliasWatched = false
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = createHostRuntime({
      watch: (watchedRoot, _onChange, _debounceMs, onError) => {
        if (watchedRoot === alias) {
          aliasWatched = true
          return { ...silentWatch(), ready: gate }
        }
        let failed = false
        failWatch = () => {
          failed = true
          onError?.(new Error('Project watch failed'))
        }
        return {
          ready: Promise.resolve(),
          failed: () => failed,
          close: async () => {
            watchClosed = true
          }
        }
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: root })
    await host.handleRequest({
      id: 'run',
      type: 'adapter.start',
      provider: 'fake',
      cwd: root,
      prompt: 'Running when the watch failed',
      permissionMode: 'auto'
    })
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: alias })
    await waitFor(() => aliasWatched)
    failWatch?.()
    unlinkSync(alias)
    symlinkSync(other, alias)
    release?.()
    await opening

    expect(recorder.responses.at(-1)).toEqual({
      id: 'open-2',
      type: 'project.rejected',
      error: 'The project path changed while it was opening.'
    })
    expect(watchClosed).toBe(true)
    await waitFor(() => recorder.adapterEvents.some((event) => event.type === 'session.ended'))
    await host.handleRequest({ id: 'project', type: 'project.get' })
    expect(recorder.responses.at(-1)).toMatchObject({ id: 'project', type: 'project.state', root: null })
  })

  it('releases the project when its watch and the replacement watch both fail during a reopen', async () => {
    const root = writeNextApp('shared-fault')
    let failWatch: (() => void) | undefined
    let watchClosed = false
    let replacementWatched = false
    let rejectReady: ((error: Error) => void) | undefined
    const replacementReady = new Promise<void>((_, reject) => {
      rejectReady = reject
    })
    const host = createHostRuntime({
      watch: (_root, _onChange, _debounceMs, onError) => {
        if (failWatch) {
          replacementWatched = true
          return { ...silentWatch(), ready: replacementReady }
        }
        let failed = false
        failWatch = () => {
          failed = true
          onError?.(new Error('Project watch failed'))
        }
        return {
          ready: Promise.resolve(),
          failed: () => failed,
          close: async () => {
            watchClosed = true
          }
        }
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: root })
    await host.handleRequest({
      id: 'run',
      type: 'adapter.start',
      provider: 'fake',
      cwd: root,
      prompt: 'Running when both watches failed',
      permissionMode: 'auto'
    })
    const started = recorder.responses.find((response) => response.id === 'run')
    if (started?.type !== 'adapter.started') {
      throw new Error('The fake run did not start.')
    }
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: root })
    await waitFor(() => replacementWatched)
    failWatch?.()
    expect(watchClosed).toBe(false)
    rejectReady?.(new Error('Project watch failed'))
    await opening

    expect(recorder.responses.find((response) => response.id === 'open-2')).toEqual({
      id: 'open-2',
      type: 'project.rejected',
      error: 'Project watch failed'
    })
    expect(watchClosed).toBe(true)
    await waitFor(() =>
      recorder.adapterEvents.some(
        (event) => event.type === 'session.ended' && event.sessionId === started.sessionId
      )
    )
    await host.handleRequest({ id: 'project', type: 'project.get' })
    expect(recorder.responses.at(-1)).toMatchObject({ id: 'project', type: 'project.state', root: null })
  })

  it('does not let a delayed watch fault stop a run started after recovery', async () => {
    const root = writeNextApp('watch-fault')
    let failWatch: (() => void) | undefined
    let releaseClose: (() => void) | undefined
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve
    })
    const host = createHostRuntime({
      watch: (watchedRoot, _onChange, _debounceMs, onError) => {
        if (watchedRoot !== root || failWatch) {
          return silentWatch()
        }
        failWatch = () => onError?.(new Error('Project watch failed'))
        return {
          ready: Promise.resolve(),
          failed: () => false,
          close: () => closeGate
        }
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    await host.handleRequest({
      id: 'before',
      type: 'adapter.start',
      provider: 'fake',
      cwd: root,
      prompt: 'Running when the watch failed',
      permissionMode: 'auto'
    })
    const before = recorder.responses.find(
      (response) => response.id === 'before' && response.type === 'adapter.started'
    )
    expect(before?.type).toBe('adapter.started')
    failWatch?.()
    if (before?.type === 'adapter.started') {
      await waitFor(() =>
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === before.sessionId
        )
      )
    }
    await host.handleRequest({ id: 'reopen', type: 'project.open', path: root })
    expect(recorder.responses.find((response) => response.id === 'reopen')).toMatchObject({
      id: 'reopen',
      type: 'project.opened',
      root
    })
    await host.handleRequest({
      id: 'after',
      type: 'adapter.start',
      provider: 'fake',
      cwd: root,
      prompt: 'Started after recovery',
      permissionMode: 'auto'
    })
    const after = recorder.responses.find(
      (response) => response.id === 'after' && response.type === 'adapter.started'
    )
    releaseClose?.()

    if (before?.type === 'adapter.started') {
      await waitFor(() =>
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === before.sessionId
        )
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      after &&
        after.type === 'adapter.started' &&
        recorder.adapterEvents.some(
          (event) => event.type === 'session.ended' && event.sessionId === after.sessionId
        )
    ).toBe(false)
  })

  it('records a retiring watcher flush without reloading the outgoing project', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let firstLoads = 0
    const host = createHostRuntime({
      load: async (root) => {
        if (root === first) {
          firstLoads += 1
        }
        return loadCompiledProject(root)
      },
      watch: (root, onChange) => ({
        ready: Promise.resolve(),
        failed: () => false,
        close: async () => {
          if (root === first) {
            onChange(['app/page.tsx'])
          }
        }
      })
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    await host.handleRequest({ id: 'open-2', type: 'project.open', path: second })

    expect(recorder.changes).toContainEqual({ root: first, paths: ['app/page.tsx'] })
    expect(firstLoads).toBe(1)
    expect(recorder.snapshots.at(-1)?.root).toBe(second)
  })
})

describe('agent run isolation', () => {
  it('keeps the open project graph unchanged until accept', async () => {
    const root = writeNextApp('one')
    execFileSync('git', ['init'], { cwd: root })
    execFileSync('git', ['config', 'user.email', 'carbonide@example.com'], { cwd: root })
    execFileSync('git', ['config', 'user.name', 'Carbonide'], { cwd: root })
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root })
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-host-runs-'))
    const host = createHostRuntime({ watch: silentWatch, runsDir })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    expect(recorder.runUpdates.length).toBeGreaterThan(0)
    const updatesBeforeOpen = recorder.runUpdates.length
    await host.handleRequest({ id: 'open-run', type: 'project.open', path: root })
    expect(recorder.runUpdates.length).toBeGreaterThan(updatesBeforeOpen)
    const before = recorder.snapshots.at(-1)?.generation
    await host.handleRequest({ id: 'start-run', type: 'agent-run.start' })
    const started = recorder.responses.find((response) => response.type === 'agent-run.started')
    expect(started?.type).toBe('agent-run.started')
    if (started?.type !== 'agent-run.started') {
      return
    }
    expect(recorder.runUpdates.at(-1)?.runs).toContainEqual(
      expect.objectContaining({ id: started.run.id, status: 'running' })
    )
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function two() { return null }\n')
    expect(readFileSync(join(root, 'app/page.tsx'), 'utf8')).toContain('one')
    expect(recorder.snapshots.at(-1)?.generation).toBe(before)

    await host.handleRequest({ id: 'stop-run', type: 'agent-run.stop', runId: started.run.id })
    expect(recorder.responses).toContainEqual(expect.objectContaining({ id: 'stop-run', type: 'agent-run.updated' }))
    expect(recorder.runUpdates.at(-1)?.runs).toContainEqual(
      expect.objectContaining({ id: started.run.id, status: 'review' })
    )
    await host.handleRequest({ id: 'accept-run', type: 'agent-run.accept', runId: started.run.id })
    expect(recorder.responses).toContainEqual({
      id: 'accept-run',
      type: 'agent-run.accepted',
      run: null,
      changed: ['app/page.tsx']
    })
    expect(readFileSync(join(root, 'app/page.tsx'), 'utf8')).toContain('two')
    expect(recorder.runUpdates.at(-1)?.runs ?? []).toEqual([])
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() =>
      Boolean(recorder.snapshots.at(-1)?.graph.nodes.some((node) => node.label === 'two'))
    )
  })

  it('replies with agent-run.rejected when accept throws', async () => {
    const root = writeNextApp('throw')
    const host = createHostRuntime({
      watch: silentWatch,
      agentRuns: {
        start: () => ({
          ok: true,
          run: {
            id: 'run-throw',
            projectRoot: root,
            cwd: root,
            isolation: 'copy',
            warning: null,
            status: 'review',
            changed: [],
            changes: [],
            canonicalRoot: root,
            settled: null,
            copyLeft: false,
            backups: [],
            projectMissing: false
          }
        }),
        stop: () => ({ ok: false, error: 'unused' }),
        resume: () => ({ ok: false, error: 'unused', finished: true }),
        unchanged: () => false,
        list: () => [],
        unreadable: () => [],
        relation: () => 'own',
        folder: () => null,
        foldersOf: () => [],
        workspace: () => null,
        refreshReview: () => undefined,
        blocksAgents: () => null,
        accept: () => {
          throw new Error('The isolated edits could not be applied.')
        },
        discard: () => ({ ok: false, error: 'unused' })
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)
    await host.handleRequest({ id: 'open-throw', type: 'project.open', path: root })
    await host.handleRequest({ id: 'accept-throw', type: 'agent-run.accept', runId: 'run-throw' })
    expect(recorder.responses).toContainEqual({
      id: 'accept-throw',
      type: 'agent-run.rejected',
      error: 'The isolated edits could not be applied.'
    })
  })

  it('lists and discards a run, and refuses start when no project is open', async () => {
    const root = writeNextApp('list')
    execFileSync('git', ['init'], { cwd: root })
    execFileSync('git', ['config', 'user.email', 'carbonide@example.com'], { cwd: root })
    execFileSync('git', ['config', 'user.name', 'Carbonide'], { cwd: root })
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root })
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-host-runs-'))
    const host = createHostRuntime({ watch: silentWatch, runsDir })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'start-closed', type: 'agent-run.start' })
    expect(recorder.responses).toContainEqual({
      id: 'start-closed',
      type: 'agent-run.rejected',
      error: 'Open a project before starting an agent run.'
    })

    await host.handleRequest({ id: 'open-list', type: 'project.open', path: root })
    await host.handleRequest({ id: 'start-list', type: 'agent-run.start' })
    const started = recorder.responses.find((response) => response.id === 'start-list')
    expect(started?.type).toBe('agent-run.started')
    if (started?.type !== 'agent-run.started') {
      return
    }
    await host.handleRequest({ id: 'list-runs', type: 'agent-run.list' })
    const listed = recorder.responses.find((response) => response.id === 'list-runs')
    expect(listed?.type).toBe('agent-run.state')
    if (listed?.type === 'agent-run.state') {
      expect(listed.runs.map((run) => run.id)).toContain(started.run.id)
    }
    expect(recorder.runUpdates.at(-1)?.runs).toContainEqual(
      expect.objectContaining({ id: started.run.id, status: 'running' })
    )
    await host.handleRequest({ id: 'discard-list', type: 'agent-run.discard', runId: started.run.id })
    expect(recorder.responses).toContainEqual({ id: 'discard-list', type: 'agent-run.discarded' })
    expect(recorder.runUpdates.at(-1)?.runs ?? []).toEqual([])
    await host.handleRequest({ id: 'list-empty', type: 'agent-run.list' })
    const empty = recorder.responses.find((response) => response.id === 'list-empty')
    expect(empty?.type).toBe('agent-run.state')
    if (empty?.type === 'agent-run.state') {
      expect(empty.runs).toEqual([])
    }
  })

  it('refuses to stop or discard a run while another project is open', async () => {
    const root = writeNextApp('run-owner')
    const other = writeNextApp('run-other')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-host-runs-'))
    const host = createHostRuntime({ watch: silentWatch, runsDir })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)
    await host.handleRequest({ id: 'open-owner', type: 'project.open', path: root })
    await host.handleRequest({ id: 'start-owner', type: 'agent-run.start' })
    const started = recorder.responses.find((response) => response.id === 'start-owner')
    expect(started?.type).toBe('agent-run.started')
    if (started?.type !== 'agent-run.started') {
      return
    }
    const runId = started.run.id
    await host.handleRequest({ id: 'open-other', type: 'project.open', path: other })
    await host.handleRequest({ id: 'stop-other', type: 'agent-run.stop', runId })
    await host.handleRequest({ id: 'discard-other', type: 'agent-run.discard', runId })
    for (const id of ['stop-other', 'discard-other']) {
      expect(recorder.responses).toContainEqual(expect.objectContaining({ id, type: 'agent-run.rejected' }))
    }
    expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('run-owner')

    await host.handleRequest({ id: 'close-other', type: 'project.close' })
    await host.handleRequest({ id: 'discard-closed', type: 'agent-run.discard', runId })
    expect(recorder.responses).toContainEqual({ id: 'discard-closed', type: 'agent-run.discarded' })
  })

  it('keeps a run on the open project when that project is opened through a symlink', async (context) => {
    const root = writeNextApp('symlink-run')
    execFileSync('git', ['init'], { cwd: root })
    execFileSync('git', ['config', 'user.email', 'carbonide@example.com'], { cwd: root })
    execFileSync('git', ['config', 'user.name', 'Carbonide'], { cwd: root })
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root })
    const linkParent = mkdtempSync(join(tmpdir(), 'carbonide-host-link-'))
    const link = join(linkParent, 'project')
    try {
      symlinkSync(root, link)
    } catch (error) {
      skipWithoutSymlinks(context, error)
    }
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-host-runs-'))
    const host = createHostRuntime({ watch: silentWatch, runsDir })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-real', type: 'project.open', path: root })
    await host.handleRequest({ id: 'start-link', type: 'agent-run.start' })
    const started = recorder.responses.find((response) => response.id === 'start-link')
    expect(started?.type).toBe('agent-run.started')
    if (started?.type !== 'agent-run.started') {
      return
    }
    expect(started.run.projectRoot).toBe(root)
    await host.handleRequest({ id: 'open-link', type: 'project.open', path: link })
    const published = recorder.runUpdates.at(-1)?.runs.find((run) => run.id === started.run.id)
    expect(published?.projectRoot).toBe(link)
    expect(realpathSync(published?.projectRoot ?? '')).toBe(realpathSync(root))
    await host.handleRequest({ id: 'discard-link', type: 'agent-run.discard', runId: started.run.id })
  })

  it('refuses to stop or discard a run after its link is pointed at another project', async (context) => {
    const first = writeNextApp('retarget-first')
    const second = writeNextApp('retarget-second')
    const link = join(mkdtempSync(join(tmpdir(), 'carbonide-host-link-')), 'project')
    try {
      symlinkSync(first, link)
    } catch (error) {
      skipWithoutSymlinks(context, error)
    }
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-host-runs-'))
    const host = createHostRuntime({ watch: silentWatch, runsDir })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)
    await host.handleRequest({ id: 'open-first', type: 'project.open', path: link })
    await host.handleRequest({ id: 'start-first', type: 'agent-run.start' })
    const started = recorder.responses.find((response) => response.id === 'start-first')
    expect(started?.type).toBe('agent-run.started')
    if (started?.type !== 'agent-run.started') {
      return
    }
    const runId = started.run.id
    unlinkSync(link)
    symlinkSync(second, link)
    await host.handleRequest({ id: 'open-second', type: 'project.open', path: link })
    const published = recorder.runUpdates.at(-1)?.runs.find((run) => run.id === runId)
    expect(published?.projectRoot).toBe(realpathSync(first))
    await host.handleRequest({ id: 'stop-second', type: 'agent-run.stop', runId })
    await host.handleRequest({ id: 'discard-second', type: 'agent-run.discard', runId })
    for (const id of ['stop-second', 'discard-second']) {
      expect(recorder.responses).toContainEqual(expect.objectContaining({ id, type: 'agent-run.rejected' }))
    }
    expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('retarget-first')
    await host.handleRequest({ id: 'open-owner', type: 'project.open', path: first })
    await host.handleRequest({ id: 'discard-owner', type: 'agent-run.discard', runId })
    expect(recorder.responses).toContainEqual({ id: 'discard-owner', type: 'agent-run.discarded' })
  })
})

describe('a live session in the folder of a run', () => {
  let onCancel: (() => void) | undefined

  afterEach(() => {
    onCancel = undefined
  })

  /** After a cancel, this agent still writes one file before it ends. A stuck one never ends. */
  function lateWriter(stuck = false): AgentAdapter {
    return {
      ...createFakeAdapter(),
      start: async (context) => ({
        sessionId: context.sessionId,
        cwd: context.cwd,
        answerPermission: () => undefined,
        answerQuestion: () => undefined,
        cancel: () => {
          onCancel?.()
          if (stuck) {
            return
          }
          setTimeout(() => {
            writeFileSync(join(context.cwd, 'late.txt'), 'late\n')
            context.emit({ type: 'session.ended', sessionId: context.sessionId, reason: 'cancelled' })
          }, 50)
        }
      })
    }
  }

  async function startLiveRun(stuck = false, git = false, watch: typeof watchProject = silentWatch) {
    const root = writeNextApp('live')
    if (git) {
      commitAll(root)
    }
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-host-runs-'))
    const host = createHostRuntime({
      watch,
      runsDir,
      adapters: [lateWriter(stuck)],
      sessionEndTimeoutMs: stuck ? 30 : 5000
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)
    const respond = async (request: HostRequest): Promise<HostResponse | undefined> => {
      await host.handleRequest(request)
      return recorder.responses.find((response) => response.id === request.id)
    }
    await respond({ id: 'open', type: 'project.open', path: root })
    const started = await respond({ id: 'start', type: 'agent-run.start' })
    if (started?.type !== 'agent-run.started') {
      throw new Error('The run did not start.')
    }
    const { id: runId, cwd } = started.run
    const work = (id: string) =>
      respond({ id, type: 'adapter.start', provider: 'fake', cwd, prompt: 'Work', permissionMode: 'auto' })
    const ended = (): number => recorder.adapterEvents.filter((event) => event.type === 'session.ended').length
    return { root, runId, cwd, runsDir, respond, work, ended }
  }

  it.each([false, true])('cannot start while the Accept of its run is not finished (git: %s)', async (git) => {
    const { root, runId, cwd, runsDir, respond, work } = await startLiveRun(false, git)
    writeFileSync(join(cwd, 'reviewed.txt'), 'reviewed\n')
    await respond({ id: 'stop', type: 'agent-run.stop', runId })
    // A folder in the place of the record keeps the run from being saved as accepted.
    const record = join(runsDir, runId, 'run.json')
    const saved = readFileSync(record, 'utf8')
    rmSync(record)
    mkdirSync(join(record, 'blocked'), { recursive: true })
    expect(await respond({ id: 'accept', type: 'agent-run.accept', runId })).toMatchObject({ type: 'agent-run.rejected' })
    expect(existsSync(join(root, 'reviewed.txt'))).toBe(true)
    expect(await work('refused')).toMatchObject({
      type: 'adapter.rejected',
      error: expect.stringContaining('Finish the Accept or discard the run first')
    })

    // Another run is not affected.
    const other = await respond({ id: 'start-other', type: 'agent-run.start' })
    const otherCwd = other?.type === 'agent-run.started' ? other.run.cwd : ''
    const started = await respond({
      id: 'other-work',
      type: 'adapter.start',
      provider: 'fake',
      cwd: otherCwd,
      prompt: 'Work',
      permissionMode: 'auto'
    })
    expect(started).toMatchObject({ type: 'adapter.started' })

    rmSync(record, { recursive: true })
    writeFileSync(record, saved)
    expect(await respond({ id: 'accept-again', type: 'agent-run.accept', runId })).toMatchObject({
      type: 'agent-run.accepted',
      run: null
    })
  })

  it('removes a kept copy only when the request says that the question about it was shown', async () => {
    const { runId, cwd, runsDir, respond } = await startLiveRun()
    writeFileSync(join(cwd, 'reviewed.txt'), 'reviewed\n')
    await respond({ id: 'stop', type: 'agent-run.stop', runId })
    // The first Accept cannot be saved, and the copy is edited before the next one.
    const record = join(runsDir, runId, 'run.json')
    const saved = readFileSync(record, 'utf8')
    rmSync(record)
    mkdirSync(join(record, 'blocked'), { recursive: true })
    await respond({ id: 'accept', type: 'agent-run.accept', runId })
    writeFileSync(join(cwd, 'newer.txt'), 'newer\n')
    rmSync(record, { recursive: true })
    writeFileSync(record, saved)
    expect(await respond({ id: 'accept-again', type: 'agent-run.accept', runId })).toMatchObject({
      type: 'agent-run.accepted',
      run: { copyKept: true }
    })

    for (const id of ['remove', 'remove-again']) {
      expect(await respond({ id, type: 'agent-run.discard', runId })).toMatchObject({
        type: 'agent-run.rejected',
        asksAboutCopy: true
      })
      expect(existsSync(join(cwd, 'newer.txt'))).toBe(true)
    }
    expect(
      await respond({ id: 'remove-shown', type: 'agent-run.discard', runId, copyQuestionShown: true })
    ).toEqual({ id: 'remove-shown', type: 'agent-run.discarded' })
    expect(existsSync(cwd)).toBe(false)
  })

  it('discards a run with applied edits only when the request has the current warning', async () => {
    const { runId, cwd, runsDir, respond } = await startLiveRun()
    writeFileSync(join(cwd, 'reviewed.txt'), 'reviewed\n')
    await respond({ id: 'stop', type: 'agent-run.stop', runId })
    // The edits are applied, but the Accept cannot be saved.
    const record = join(runsDir, runId, 'run.json')
    const saved = readFileSync(record, 'utf8')
    rmSync(record)
    mkdirSync(join(record, 'blocked'), { recursive: true })
    const failed = await respond({ id: 'accept', type: 'agent-run.accept', runId })
    expect(failed).toMatchObject({ type: 'agent-run.rejected', discardToken: expect.any(String) })
    const { discardToken } = failed as { discardToken?: string }
    rmSync(record, { recursive: true })
    writeFileSync(record, saved)

    expect(await respond({ id: 'reloaded', type: 'agent-run.discard', runId })).toMatchObject({
      type: 'agent-run.rejected',
      error: expect.stringContaining('This run was not discarded yet'),
      discardToken
    })
    expect(existsSync(cwd)).toBe(true)
    expect(await respond({ id: 'shown', type: 'agent-run.discard', runId, discardToken })).toEqual({
      id: 'shown',
      type: 'agent-run.discarded'
    })
    expect(existsSync(cwd)).toBe(false)
  })

  it('ends before Stop reviews the edits', async () => {
    const { runId, respond, work, ended } = await startLiveRun()
    await work('session')
    const stopped = await respond({ id: 'stop', type: 'agent-run.stop', runId })
    expect(ended()).toBe(1)
    expect(stopped).toMatchObject({ type: 'agent-run.updated', run: { changed: ['late.txt'] } })
  })

  it('ends before Accept compares and applies the edits', async () => {
    const { root, cwd, runId, respond, work, ended } = await startLiveRun()
    writeFileSync(join(cwd, 'reviewed.txt'), 'reviewed\n')
    await respond({ id: 'stop', type: 'agent-run.stop', runId })
    await work('session')
    const refused = await respond({ id: 'accept', type: 'agent-run.accept', runId })
    expect(ended()).toBe(1)
    expect(refused).toMatchObject({ type: 'agent-run.rejected', error: expect.stringContaining('changed after') })
    expect(existsSync(join(root, 'reviewed.txt'))).toBe(false)
    const accepted = await respond({ id: 'accept-again', type: 'agent-run.accept', runId })
    expect(accepted).toMatchObject({ type: 'agent-run.accepted', changed: ['late.txt', 'reviewed.txt'] })
  })

  it('ends before Discard removes the folder', async () => {
    const { cwd, runId, respond, work, ended } = await startLiveRun()
    await work('session')
    expect(await respond({ id: 'discard', type: 'agent-run.discard', runId })).toMatchObject({
      type: 'agent-run.discarded'
    })
    expect(ended()).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(existsSync(cwd)).toBe(false)
  })

  it.each(['close', 'switch'])('ends before a project %s is answered', async (kind) => {
    const { cwd, respond, work, ended } = await startLiveRun()
    await work('session')
    const answer = await respond(
      kind === 'close'
        ? { id: 'leave', type: 'project.close' }
        : { id: 'leave', type: 'project.open', path: writeNextApp('next') }
    )
    expect(answer?.type).toBe(kind === 'close' ? 'project.closed' : 'project.opened')
    expect(ended()).toBe(1)
    expect(readFileSync(join(cwd, 'late.txt'), 'utf8')).toBe('late\n')
  })

  it.each(['close', 'switch'])('does not keep the user in the project on a %s when it never ends', async (kind) => {
    const { runId, respond, work } = await startLiveRun(true)
    await work('session')
    const answer = await respond(
      kind === 'close'
        ? { id: 'leave', type: 'project.close' }
        : { id: 'leave', type: 'project.open', path: writeNextApp('next') }
    )
    expect(answer?.type).toBe(kind === 'close' ? 'project.closed' : 'project.opened')
    if (kind === 'close') {
      // The run itself stays protected while the agent can still write.
      expect(await respond({ id: 'discard', type: 'agent-run.discard', runId })).toMatchObject({
        type: 'agent-run.rejected',
        error: expect.stringContaining('did not stop in time')
      })
    }
  })

  it.each([
    { label: 'watcher fails', error: 'The project could not be watched.' },
    { label: 'link is changed', error: 'The project path changed while it was opening.' }
  ])('goes back to the previous project when the new $label while it ends', async ({ label, error }) => {
    const next = join(mkdtempSync(join(tmpdir(), 'carbonide-host-link-')), 'project')
    symlinkSync(writeNextApp('next'), next)
    let failWatch: (() => void) | undefined
    const { root, respond, work, ended } = await startLiveRun(false, false, (path, _onChange, _debounceMs, onError) => {
      let failed = false
      if (path === next) {
        failWatch = () => {
          failed = true
          onError?.(new Error('Project watch failed'))
        }
      }
      return { ...silentWatch(), failed: () => failed }
    })
    await work('session')
    let cancelled = 0
    // The host cancels the session once the new project is open, and then waits for it to end.
    onCancel = () => {
      cancelled += 1
      if (label === 'watcher fails') {
        failWatch?.()
      } else {
        unlinkSync(next)
        symlinkSync(writeNextApp('other'), next)
      }
    }
    expect(await respond({ id: 'switch', type: 'project.open', path: next })).toEqual({
      id: 'switch',
      type: 'project.rejected',
      error
    })
    expect(cancelled).toBe(1)
    expect(ended()).toBe(1)
    expect(await respond({ id: 'project', type: 'project.get' })).toMatchObject({ root })
  })

  it('keeps everything as it is when the session does not end', async () => {
    const { root, cwd, runId, respond, work } = await startLiveRun(true)
    writeFileSync(join(cwd, 'new.txt'), 'new\n')
    await work('session')
    for (const type of ['agent-run.stop', 'agent-run.accept', 'agent-run.discard'] as const) {
      expect(await respond({ id: type, type, runId })).toMatchObject({
        type: 'agent-run.rejected',
        error: expect.stringContaining('did not stop in time')
      })
    }
    expect(readFileSync(join(cwd, 'new.txt'), 'utf8')).toBe('new\n')
    expect(existsSync(join(root, 'new.txt'))).toBe(false)
  })

  it('stops a running git run after its project was moved and opened again', async () => {
    const { root, cwd, runId, respond } = await startLiveRun(false, true)
    writeFileSync(join(cwd, 'new.txt'), 'new\n')
    await respond({ id: 'close', type: 'project.close' })
    renameSync(root, `${root}-moved`)
    await respond({ id: 'reopen', type: 'project.open', path: `${root}-moved` })
    expect(await respond({ id: 'stop', type: 'agent-run.stop', runId })).toMatchObject({
      type: 'agent-run.updated',
      run: { status: 'review', changed: ['new.txt'] }
    })
  })

  it('leaves nothing in a repository that was moved and opened again before the run was discarded', async () => {
    const { root, runId, respond } = await startLiveRun(false, true)
    // A Stop after the move would already connect the run to the moved repository.
    await respond({ id: 'stop', type: 'agent-run.stop', runId })
    await respond({ id: 'close', type: 'project.close' })
    const moved = `${root}-moved`
    renameSync(root, moved)
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: moved, encoding: 'utf8' })
    git('update-ref', `refs/carbonide/checkpoints/${runId}/first`, 'HEAD')
    await respond({ id: 'reopen', type: 'project.open', path: moved })
    expect(git('worktree', 'list', '--porcelain')).toContain(runId)
    expect(await respond({ id: 'discard', type: 'agent-run.discard', runId })).toMatchObject({
      type: 'agent-run.discarded'
    })
    expect(git('for-each-ref', 'refs/carbonide')).toBe('')
    expect(git('worktree', 'list', '--porcelain')).not.toContain(runId)
  })

  it('stops and discards a run whose project folder is gone while another project is open', async () => {
    const { root, cwd, runId, respond } = await startLiveRun()
    await respond({ id: 'switch', type: 'project.open', path: writeNextApp('next') })
    rmSync(root, { recursive: true })
    expect(await respond({ id: 'stop', type: 'agent-run.stop', runId })).toMatchObject({
      type: 'agent-run.updated',
      run: { projectMissing: true }
    })
    expect(await respond({ id: 'discard', type: 'agent-run.discard', runId })).toMatchObject({
      type: 'agent-run.discarded'
    })
    expect(existsSync(cwd)).toBe(false)
  })
})

// Windows refuses links without Developer Mode, and some filesystems do not support them.
function skipWithoutSymlinks(context: TestContext, error: unknown): never {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  if (['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code)) {
    context.skip('This system cannot create symbolic links.')
  }
  throw error
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (check()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for the host graph.')
}
