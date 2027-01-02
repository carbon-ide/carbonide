import { cpSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BriefSnapshot } from '../shared/briefs'
import type { GraphSnapshot, HostEvent, HostRequest, HostResponse } from '../shared/ipc'
import { loadProject } from './compilers/next/load'
import * as parse from './graph/parse'
import { createMapStore } from './map-store'
import { createHostRuntime, type HostPort, type HostRuntimeOptions } from './runtime'

vi.mock('./graph/parse', async (importActual) => {
  const actual = await importActual<typeof import('./graph/parse')>()
  return { ...actual, parseFile: vi.fn(actual.parseFile) }
})

const parsed = vi.mocked(parse.parseFile)
const hosts: Array<ReturnType<typeof createHostRuntime>> = []
let root: string
let folder: string

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'carbonide-saved-map-'))
  root = join(dir, 'shop')
  folder = join(dir, 'maps')
  cpSync('fixtures/bike-depot', root, { recursive: true })
})

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stop()))
})

/** Starts a new host, as the app does, and opens the project. */
async function open({ version = '1', ...options }: HostRuntimeOptions & { version?: string } = {}) {
  const graphs: GraphSnapshot[] = []
  const briefs: BriefSnapshot[] = []
  const failures: string[] = []
  const responses: HostResponse[] = []
  const lines: string[] = []
  /** The events about the map, in the order in which they were sent. */
  const mapEvents: string[] = []
  const host = createHostRuntime({
    maps: createMapStore({ folder, version, delayMs: 0 }),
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
      const envelope = message as HostResponse | { type?: string; event?: HostEvent }
      if ('event' in envelope && envelope.event?.type.startsWith('graph.')) {
        mapEvents.push(envelope.event.type)
      }
      if ('id' in envelope) {
        responses.push(envelope)
      } else if (envelope.event?.type === 'graph.updated') {
        graphs.push(envelope.event.payload)
      } else if (envelope.event?.type === 'graph.failed') {
        failures.push(envelope.event.payload.error)
      } else if (envelope.event?.type === 'briefs.updated') {
        briefs.push(envelope.event.payload)
      }
    }
  }
  host.attachPort(port)
  parsed.mockClear()
  const ask = async (request: HostRequest): Promise<HostResponse | undefined> => {
    await host.handleRequest(request)
    return responses.find(({ id }) => id === request.id)
  }
  expect(await ask({ id: 'open', type: 'project.open', path: root })).toMatchObject({ type: 'project.opened' })
  return { host, graphs, briefs, failures, lines, mapEvents, ask }
}

const savedAt = (): number[] =>
  readdirSync(folder)
    .filter((name) => name.endsWith('.db'))
    .map((name) => statSync(join(folder, name)).ino)

/** Opens the project for the first time, and waits until its map is saved. */
async function openFirst(): Promise<GraphSnapshot> {
  const { host, graphs } = await open()
  expect(parsed).toHaveBeenCalled()
  await vi.waitFor(() => expect(savedAt()).toHaveLength(1), 15_000)
  await host.stop()
  return graphs[0]!
}

async function fullRead() {
  const loaded = await loadProject(root)
  if (!loaded.ok) {
    throw new Error(loaded.error)
  }
  return loaded
}

const write = (path: string, text: string): void => writeFileSync(join(root, path), text)
const has = (snapshot: GraphSnapshot | undefined, id: string): boolean =>
  snapshot?.graph.nodes.some((node) => node.id === id) ?? false

describe('a full read', () => {
  it('parses each file once and hashes none afterwards, also after a save', async () => {
    const { host, graphs, ask } = await open()
    /** Waits until the work after the map is done, and gives the files that were parsed since the last time. */
    const parsedFiles = async (): Promise<string[]> => {
      await ask({ id: 'parts', type: 'graph.parts', page: 'route:/' })
      await new Promise((resolve) => setTimeout(resolve, 100))
      const paths = parsed.mock.calls.map(([path]) => path)
      parsed.mockClear()
      return paths
    }
    // Hashing a file would parse it again.
    const first = await parsedFiles()
    expect(first).toContain('app/page.tsx')
    expect(first).toHaveLength(new Set(first).size)

    write('lib/db.ts', 'export function changed() {}\n')
    host.notifyChanged(root, ['lib/db.ts'])
    await vi.waitFor(() => expect(graphs).toHaveLength(2), 15_000)
    expect(await parsedFiles()).toEqual(['lib/db.ts'])
  })
})

describe('an unchanged project', () => {
  it('opens with the same map as a full read, without parsing the code', async () => {
    const first = await openFirst()
    // A checkout can change the date of a file without changing its text.
    utimesSync(join(root, 'app/page.tsx'), new Date(0), new Date(0))
    const { graphs, lines } = await open()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(parsed).not.toHaveBeenCalled()
    expect(graphs).toHaveLength(1)
    expect(graphs[0]).not.toHaveProperty('outdated')
    expect(lines).toContain('[map] No file changed, so the saved map is used and the code is not parsed')
    expect(lines.at(-1)).toMatch(/^\[map\] Ready: shop in/)

    const full = await fullRead()
    expect(graphs[0]!.graph).toStrictEqual(full.graph)
    expect(graphs[0]!.graph).toStrictEqual(first.graph)
    expect(graphs[0]!.unreadable).toEqual(full.unreadable)
  })

  it('brings its briefs as after a full read', async () => {
    await openFirst()
    const { briefs } = await open()
    await vi.waitFor(() => expect(briefs.length).toBeGreaterThan(0), 15_000)
  })

  it('reads the parts of its pages only when they are asked for', async () => {
    const page = 'route:/'
    const fresh = await open()
    const before = await fresh.ask({ id: 'parts', type: 'graph.parts', page })
    expect(before).toMatchObject({ answer: { parts: { page, isRead: true } } })
    await vi.waitFor(() => expect(savedAt()).toHaveLength(1), 15_000)
    await fresh.host.stop()

    const { graphs, ask } = await open()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(parsed).not.toHaveBeenCalled()
    const after = await ask({ id: 'parts', type: 'graph.parts', page })
    expect(parsed).toHaveBeenCalled()
    const { generation, hostId } = graphs[0]!
    const parts = before?.type === 'graph.parts' ? before.answer?.parts : null
    expect(after).toEqual({ id: 'parts', type: 'graph.parts', answer: { root, generation, hostId, parts } })
    expect(graphs).toHaveLength(1)
  })

  it('gives no parts of newer code for the saved map, but reads in full first', async () => {
    await openFirst()
    const { graphs, ask } = await open()
    // The watcher has not told about this file yet.
    mkdirSync(join(root, 'app/added'))
    write('app/added/page.tsx', 'export default function Added() { return null }\n')
    const page = 'route:/added'
    const [first, second] = await Promise.all([
      ask({ id: 'parts', type: 'graph.parts', page }),
      ask({ id: 'again', type: 'graph.parts', page })
    ])
    expect(graphs).toHaveLength(3)
    expect(graphs[1]).toEqual({ ...graphs[0], outdated: true })
    expect(graphs[2]).not.toHaveProperty('outdated')
    expect(has(graphs[2], page)).toBe(true)
    const answer = { generation: graphs[2]!.generation, parts: { page, isRead: true } }
    expect(first).toMatchObject({ answer })
    expect(second).toMatchObject({ answer })
  })

  it('has no parts when the code changed and the full read fails', async () => {
    await openFirst()
    const { ask, failures, graphs } = await open({
      load: async (path, report, reuse) =>
        reuse ? loadProject(path, report, reuse) : { ok: false, error: 'The project graph could not be loaded.' }
    })
    write('lib/added.ts', 'export const added = 1\n')
    expect(await ask({ id: 'parts', type: 'graph.parts', page: 'route:/' })).toMatchObject({ answer: null })
    expect(failures).toHaveLength(1)
    expect(graphs.at(-1)).toMatchObject({ outdated: true })
    expect(await ask({ id: 'graph', type: 'graph.get' })).toMatchObject({ snapshot: { outdated: true } })
  })

  it('reads in full again once a file changes while it is open', async () => {
    await openFirst()
    const { host, graphs, mapEvents } = await open()
    const before = savedAt()
    write('lib/extra.ts', 'export function extra() {}\n')
    host.notifyChanged(root, ['lib/extra.ts'])
    await vi.waitFor(() => expect(graphs).toHaveLength(2), 15_000)
    // Only the open says so, and before its map.
    expect(mapEvents).toEqual(['graph.opening', 'graph.updated', 'graph.updated'])
    expect(has(graphs[1], 'file:lib/extra.ts')).toBe(true)
    await vi.waitFor(() => expect(savedAt()).not.toEqual(before), 15_000)
  })

  it('shows a change at once while a request waits for the parts of a page', async () => {
    await openFirst()
    const { host, graphs, ask } = await open()
    const waiting = ask({ id: 'parts', type: 'graph.parts', page: 'route:/' })
    write('lib/extra.ts', 'export function extra() {}\n')
    host.notifyChanged(root, ['lib/extra.ts'])
    const answered = await waiting
    expect(graphs).toHaveLength(2)
    const { generation } = graphs[1]!
    expect(answered).toMatchObject({ answer: { generation, parts: { page: 'route:/', isRead: true } } })
  })
})

describe('a changed project', () => {
  const changes: Array<[string, number, () => void]> = [
    ['one file changed', 1, () => write('lib/db.ts', 'export function changed() {}\n')],
    ['a style changed', 1, () => write('app/new.css', '/* Two. */\n')],
    ['a file added', 1, () => write('lib/added.ts', 'export const added = 1\n')],
    ['a file added that is only listed', 1, () => write('logo.svg', '<svg />')],
    ['a file removed', 1, () => rmSync(join(root, 'lib/leave-form.ts'))],
    ['a file renamed', 2, () => renameSync(join(root, 'lib/tracker.ts'), join(root, 'lib/follower.ts'))],
    ['a changed tsconfig.json', 1, () => write('tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./lib/*"] } } }')],
    ['a changed next.config', 1, () => write('next.config.ts', "export default { basePath: '/depot' }\n")]
  ]

  it.each(changes)('shows the saved map at once and then the new one: %s', async (_name, count, change) => {
    write('app/new.css', '/* One. */\n')
    const first = await openFirst()
    change()
    const { graphs, lines } = await open()
    expect(parsed).not.toHaveBeenCalled()
    expect(graphs).toHaveLength(1)
    expect(graphs[0]).toMatchObject({ outdated: true })
    expect(graphs[0]!.graph).toStrictEqual(first.graph)
    const files = count === 1 ? '1 file' : `${count} files`
    expect(lines.at(-1)).toContain(`[map] ${files} changed, so the saved map of shop is shown`)

    await vi.waitFor(() => expect(graphs).toHaveLength(2), 15_000)
    expect(graphs[1]).not.toHaveProperty('outdated')
    expect(graphs[1]!.generation).toBeGreaterThan(graphs[0]!.generation)
    expect(graphs[1]!.graph).toStrictEqual((await fullRead()).graph)
    expect(lines.at(-1)).toMatch(/^\[map\] Read shop again in/)
  })

  it('opens with the new map the next time', async () => {
    await openFirst()
    write('lib/added.ts', 'export const added = 1\n')
    const before = savedAt()
    const second = await open()
    await vi.waitFor(() => expect(savedAt()).not.toEqual(before), 15_000)
    await second.host.stop()
    const { graphs } = await open()
    expect(graphs[0]).not.toHaveProperty('outdated')
    expect(has(graphs[0], 'file:lib/added.ts')).toBe(true)
  })

  it('waits with the full read until the window asked for the old map', async () => {
    await openFirst()
    write('lib/added.ts', 'export const added = 1\n')
    const { graphs, ask } = await open({ refreshWaitMs: 60_000 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(parsed).not.toHaveBeenCalled()
    expect(await ask({ id: 'graph', type: 'graph.get' })).toMatchObject({ snapshot: { outdated: true } })
    await vi.waitFor(() => expect(graphs).toHaveLength(2), 15_000)
  })

  it('reads only once when a file changes while the old map is shown', async () => {
    await openFirst()
    write('lib/added.ts', 'export const added = 1\n')
    const { host, graphs } = await open()
    host.notifyChanged(root, ['lib/added.ts'])
    await vi.waitFor(() => expect(graphs).toHaveLength(2), 15_000)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(graphs).toHaveLength(2)
  })

  it('has no briefs, and takes none, until the new map is there', async () => {
    await openFirst()
    write('lib/added.ts', 'export const added = 1\n')
    const { host, graphs, briefs, ask } = await open({ refreshWaitMs: 300 })
    const waits = { ok: false, error: 'The map is still being updated. Try again in a moment.' }
    const brief = { root, node: 'file:lib/db.ts', line: 'x', revision: 1 }
    const { hostId } = graphs[0]!
    expect(await ask({ id: 'confirm', type: 'briefs.confirm', ...brief, hostId })).toMatchObject({ result: waits })
    expect(await host.saveBriefs({ target: { kind: 'file', path: 'lib/db.ts' }, drafts: {} })).toEqual(waits)
    expect(briefs).toEqual([])
    await vi.waitFor(() => expect(briefs.length).toBeGreaterThan(0), 15_000)
    expect(graphs).toHaveLength(2)
  })

  it('stays marked as old when the full read fails', async () => {
    await openFirst()
    write('lib/added.ts', 'export const added = 1\n')
    const { ask, failures } = await open({
      load: async (path, report, reuse) =>
        reuse ? loadProject(path, report, reuse) : { ok: false, error: 'The project graph could not be loaded.' }
    })
    await vi.waitFor(() => expect(failures).toHaveLength(1))
    expect(await ask({ id: 'graph', type: 'graph.get' })).toMatchObject({ snapshot: { outdated: true } })
  })

  it('waits while another project opens, and is read again when that one is refused', async () => {
    await openFirst()
    write('lib/added.ts', 'export const added = 1\n')
    const other = join(root, '..', 'other')
    cpSync('fixtures/bike-depot', other, { recursive: true })
    let refuse: (error: Error) => void = () => undefined
    const ready = new Promise<void>((_resolve, reject) => {
      refuse = reject
    })
    const watch = vi.fn((path: string) => ({
      ready: path === other ? ready : Promise.resolve(),
      failed: () => false,
      close: async () => undefined
    }))
    const { graphs, ask } = await open({ watch, refreshWaitMs: 50 })
    const opening = ask({ id: 'other', type: 'project.open', path: other })
    await vi.waitFor(() => expect(watch.mock.lastCall?.[0]).toBe(other))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(parsed).not.toHaveBeenCalled()
    expect(graphs).toHaveLength(1)

    refuse(new Error('The project could not be watched.'))
    expect(await opening).toMatchObject({ type: 'project.rejected' })
    await vi.waitFor(() => expect(graphs).toHaveLength(2), 15_000)
    expect(graphs[1]).toMatchObject({ root })
    expect(graphs[1]).not.toHaveProperty('outdated')
    expect(has(graphs[1], 'file:lib/added.ts')).toBe(true)
  })

  it('gives the parts of a page from the new map', async () => {
    await openFirst()
    mkdirSync(join(root, 'app/added'))
    write('app/added/page.tsx', 'export default function Added() { return null }\n')
    const { graphs, ask } = await open({ refreshWaitMs: 60_000 })
    const answered = await ask({ id: 'parts', type: 'graph.parts', page: 'route:/added' })
    expect(graphs).toHaveLength(2)
    const { generation } = graphs[1]!
    expect(answered).toMatchObject({ answer: { generation, parts: { page: 'route:/added', isRead: true } } })
  })

  it('answers without parts when the full read fails or the project closes', async () => {
    await openFirst()
    write('lib/added.ts', 'export const added = 1\n')
    const { ask, failures } = await open({
      refreshWaitMs: 60_000,
      load: async (path, report, reuse) =>
        reuse ? loadProject(path, report, reuse) : { ok: false, error: 'The project graph could not be loaded.' }
    })
    const none = { type: 'graph.parts', answer: null }
    expect(await ask({ id: 'failed', type: 'graph.parts', page: 'route:/' })).toMatchObject(none)
    expect(failures).toHaveLength(1)
    const waiting = ask({ id: 'closed', type: 'graph.parts', page: 'route:/' })
    await ask({ id: 'close', type: 'project.close' })
    expect(await waiting).toMatchObject(none)
  })

  it('is not read again once it is closed', async () => {
    await openFirst()
    write('lib/added.ts', 'export const added = 1\n')
    const { graphs, ask } = await open()
    await ask({ id: 'close', type: 'project.close' })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(parsed).not.toHaveBeenCalled()
    expect(graphs).toHaveLength(1)
  })
})

describe('a saved map that cannot be used', () => {
  it('without files is read anew, so a project that has code by now is not shown as empty', async () => {
    rmSync(root, { recursive: true })
    mkdirSync(join(root, '.git'), { recursive: true })
    const first = await open()
    expect(first.graphs[0]!.graph.nodes).toEqual([])
    await vi.waitFor(() => expect(savedAt()).toHaveLength(1), 15_000)
    await first.host.stop()

    write('package.json', '{ "dependencies": { "next": "16.0.0" } }')
    mkdirSync(join(root, 'app'))
    write('app/page.tsx', 'export default function Page() { return null }\n')
    const { graphs } = await open()
    expect(has(graphs[0], 'file:app/page.tsx')).toBe(true)
    expect(graphs[0]).not.toHaveProperty('outdated')
  })

  it('of another Carbonide version is read anew', async () => {
    await openFirst()
    const { graphs, lines } = await open({ version: '2' })
    expect(parsed).toHaveBeenCalled()
    expect(graphs[0]).not.toHaveProperty('outdated')
    expect(lines.some((line) => line.includes('saved map'))).toBe(false)
  })

  it('that is damaged is read anew', async () => {
    const first = await openFirst()
    readdirSync(folder).forEach((name) => writeFileSync(join(folder, name), 'damaged'))
    const { graphs, failures } = await open()
    expect(parsed).toHaveBeenCalled()
    expect(graphs[0]!.graph).toStrictEqual(first.graph)
    expect(failures).toEqual([])
  })

  it('in a folder that cannot be written to is read anew each time', async () => {
    mkdirSync(join(folder, '..'), { recursive: true })
    writeFileSync(folder, 'a file is in the way')
    for (const _ of [1, 2]) {
      const { graphs, failures } = await open()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(parsed).toHaveBeenCalled()
      expect(graphs).toHaveLength(1)
      expect(graphs[0]).not.toHaveProperty('outdated')
      expect(failures).toEqual([])
    }
  })
})
