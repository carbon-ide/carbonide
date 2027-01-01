import { mkdtempSync, readdirSync, readFileSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import type { Graph } from '../shared/graph'
import { assemble } from './compilers/next/assemble'
import { largeProject } from './compilers/next/large.fixtures'
import { loadProject } from './compilers/next/load'
import { createMapStore, type MapStoreOptions, type SavedMap } from './map-store'

const ROOT = '/work/shop'
const DAY_MS = 24 * 60 * 60 * 1000

const newFolder = (): string => join(mkdtempSync(join(tmpdir(), 'carbonide-maps-')), 'maps')
const storeIn = (folder: string, options: Partial<MapStoreOptions> = {}) =>
  createMapStore({ folder, version: '1.0.0', delayMs: 0, ...options })
const mapsIn = (folder: string): string[] => readdirSync(folder).filter((name) => name.endsWith('.db'))

async function readFixture(): Promise<SavedMap> {
  const loaded = await loadProject('fixtures/bike-depot')
  if (!loaded.ok || !loaded.files) {
    throw new Error('The fixture could not be read.')
  }
  return { graph: loaded.graph, unreadable: loaded.unreadable, files: loaded.files }
}

/** A map with one node, to tell one save from another. */
const smallMap = (label: string): SavedMap => ({
  graph: {
    nodes: [
      {
        id: 'file:a.ts',
        kind: 'module',
        role: '',
        label,
        file: 'a.ts',
        snippet: '',
        badges: [],
        parent: null,
        showOnApp: true,
        group: null,
        doc: null,
        symbol: null
      }
    ],
    edges: [],
    groups: []
  },
  unreadable: [],
  files: new Map([['a.ts', label]])
})

async function saved(folder: string, map: SavedMap, root = ROOT, options: Partial<MapStoreOptions> = {}) {
  const store = storeIn(folder, options)
  store.save(root, map)
  await vi.waitFor(() => expect(store.read(root)?.files).toEqual(map.files), 15_000)
  return store
}

describe('a saved map', () => {
  it('comes back exactly as it was', async () => {
    const map = await readFixture()
    expect(map.graph.edges.some(({ kind }) => kind === 'opens')).toBe(true)
    const store = await saved(newFolder(), map)
    const read = store.read(ROOT)
    expect(read).toStrictEqual(map)
    // The order of the files counts too, which the comparison of maps leaves out.
    expect([...read!.files]).toEqual([...map.files])
  })

  it('keeps the models and the written names', async () => {
    const map = smallMap('a')
    map.graph.data = {
      models: [
        {
          name: 'Order',
          file: 'a.ts',
          line: 3,
          doc: 'What a customer wants',
          fields: [{ name: 'customerId', type: 'id', required: true, to: 'Customer' }]
        }
      ],
      uses: [{ from: 'fn:a.ts::save:0', model: 'Order', kind: 'changes', line: 9 }]
    }
    map.graph.processNames = { processes: { 'fn:a.ts::save:0': { name: 'Save', text: 'Saves the order' } }, steps: {} }
    const store = await saved(newFolder(), map)
    expect(store.read(ROOT)).toStrictEqual(map)
  })

  it('keeps texts and references that no table expects', async () => {
    const map = { ...smallMap('cut \ud83d'), files: new Map([['a.ts', 'print'], ['cut \udc00.ts', 'listed']]) }
    const [node] = map.graph.nodes as [Graph['nodes'][number]]
    map.graph.nodes.push(
      { ...node, id: '5', label: '=x', file: null, parent: '7', doc: 'nul \0 and 🚲', snippet: "it's" },
      {
        ...node,
        id: 'fn:b.ts::go:0',
        kind: 'function',
        file: 'b.ts',
        parent: 'file:a.ts',
        badges: ['component'],
        symbol: 'go',
        code: {
          line: 1,
          endLine: 3,
          exported: true,
          serverAction: false,
          uses: [
            { kind: 'calls', text: 'x\udc00', line: 2, to: 'gone' },
            { kind: 'passes', text: 'y', line: 3, to: null },
            { kind: 'shows', text: 'z', line: 3, to: 'file:a.ts' }
          ]
        }
      }
    )
    map.graph.edges.push({ kind: 'calls', from: 'nowhere', to: '5', label: '' })
    map.unreadable.push('secret')
    const store = await saved(newFolder(), map)
    expect(store.read(ROOT)).toStrictEqual(map)
  })

  it('is small, has the file of each row, and an index on both ends of a connection', async () => {
    const files = largeProject(300)
    const graph = assemble(files.map(([path]) => path), files, '', files)
    const map = { graph, unreadable: [], files: new Map(files.map(([path]) => [path, 'x'.repeat(43)])) }
    const folder = newFolder()
    await saved(folder, map)
    const path = join(folder, mapsIn(folder)[0]!)
    expect(statSync(path).size).toBeLessThan(JSON.stringify(graph).length / 2)

    const db = new DatabaseSync(path, { readOnly: true })
    const count = (query: string): unknown => db.prepare(query).get()?.count
    expect(count('SELECT count(*) AS count FROM nodes')).toBe(graph.nodes.length)
    expect(count('SELECT count(*) AS count FROM nodes WHERE file IS NULL')).toBe(0)
    expect(count('SELECT count(*) AS count FROM edges WHERE file IS NULL')).toBe(0)
    for (const end of ['source', 'target']) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM edges WHERE ${end} = 1`).get()
      expect(plan?.detail).toContain(`edges_${end}`)
    }
    db.close()
  })

  it.skipIf(process.platform === 'win32')('can be read only by the user', async () => {
    const folder = newFolder()
    await saved(folder, smallMap('one'))
    expect(statSync(folder).mode & 0o777).toBe(0o700)
    expect(statSync(join(folder, mapsIn(folder)[0]!)).mode & 0o777).toBe(0o600)
  })

  it('is not used by another version of Carbonide, which replaces it', async () => {
    const folder = newFolder()
    await saved(folder, smallMap('one'))
    expect(storeIn(folder, { version: '1.0.1' }).read(ROOT)).toBeNull()
    await saved(folder, smallMap('two'), ROOT, { version: '1.0.1' })
    expect(storeIn(folder).read(ROOT)).toBeNull()
    expect(mapsIn(folder)).toHaveLength(1)
  })

  it('belongs to one project', async () => {
    const folder = newFolder()
    const store = await saved(folder, smallMap('one'))
    expect(store.read('/work/other')).toBeNull()
  })

  it.each([
    ['cut in half', (path: string) => truncateSync(path, Math.floor(statSync(path).size / 2))],
    ['empty', (path: string) => truncateSync(path, 0)],
    ['another file', (path: string) => writeFileSync(path, 'not a database')],
    ['without a row', (path: string) => change(path, 'DELETE FROM edges WHERE id = 3')],
    ['without a node that others name', (path: string) => change(path, 'UPDATE nodes SET id = 99999 WHERE id = 1')],
    ['with a kind that does not exist', (path: string) => change(path, 'UPDATE nodes SET kind = 99 WHERE id = 1')],
    ['from other tables', (path: string) => change(path, 'PRAGMA user_version = 99')]
  ])('is ignored when it is damaged: %s', async (_name, damage) => {
    const folder = newFolder()
    const map = await readFixture()
    const store = await saved(folder, map)
    damage(join(folder, mapsIn(folder)[0]!))
    expect(store.read(ROOT)).toBeNull()

    store.save(ROOT, map)
    await vi.waitFor(() => expect(store.read(ROOT)).toStrictEqual(map), 15_000)
  })
})

function change(path: string, query: string): void {
  const db = new DatabaseSync(path)
  db.exec(query)
  db.close()
}

describe('a save', () => {
  it('says why it failed when the folder cannot be written to, and throws nothing', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'carbonide-maps-')), 'file')
    writeFileSync(file, '')
    const onError = vi.fn()
    const store = storeIn(join(file, 'maps'), { onError })
    store.save(ROOT, smallMap('one'))
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(ROOT, expect.any(String)))
    expect(store.read(ROOT)).toBeNull()
  })

  it('that is cut off leaves the map from before, and no other file', async () => {
    const folder = newFolder()
    const store = await saved(folder, smallMap('one'))
    const before = readFileSync(join(folder, mapsIn(folder)[0]!))
    store.save(ROOT, await readFixture())
    await vi.waitFor(() => expect(readdirSync(folder).some((name) => name.endsWith('.tmp'))).toBe(true), { interval: 1 })
    store.close()
    await vi.waitFor(() => expect(readdirSync(folder)).toEqual(mapsIn(folder)))
    expect(readFileSync(join(folder, mapsIn(folder)[0]!))).toEqual(before)
  })

  it('takes the place of an older one of the same project', async () => {
    const folder = newFolder()
    const store = storeIn(folder)
    store.save(ROOT, await readFixture())
    store.save(ROOT, smallMap('two'))
    store.save('/work/other', smallMap('other'))
    await vi.waitFor(() => expect(mapsIn(folder)).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(store.read(ROOT)?.graph.nodes[0]?.label).toBe('two')
    expect(store.read('/work/other')?.graph.nodes[0]?.label).toBe('other')
  })

  it('removes maps that were not used for long, and what a crash left', async () => {
    const folder = newFolder()
    const store = await saved(folder, smallMap('used'), '/work/used')
    await saved(folder, smallMap('old'), '/work/old')
    const makeOld = (): void => {
      const old = new Date(Date.now() - 31 * DAY_MS)
      mapsIn(folder).forEach((name) => utimesSync(join(folder, name), old, old))
    }
    makeOld()
    writeFileSync(join(folder, 'left.tmp'), '')
    writeFileSync(join(folder, 'running.tmp'), '')
    utimesSync(join(folder, 'left.tmp'), new Date(0), new Date(0))
    // Its age counts from this use.
    expect(store.read('/work/used')).not.toBeNull()

    store.save(ROOT, smallMap('new'))
    await vi.waitFor(() => expect(readdirSync(folder)).not.toContain('left.tmp'))
    expect(mapsIn(folder)).toHaveLength(2)
    expect(store.read('/work/old')).toBeNull()
    expect(store.read('/work/used')).not.toBeNull()
    expect(readdirSync(folder)).toContain('running.tmp')
    expect(readdirSync(folder)).not.toContain('left.tmp')
  })

  it('keeps the newest 20 maps', async () => {
    const folder = newFolder()
    await saved(folder, smallMap('one'))
    for (let index = 0; index < 25; index += 1) {
      const path = join(folder, `${index}.db`)
      const at = new Date(Date.now() - (index + 1) * 60_000)
      writeFileSync(path, '')
      utimesSync(path, at, at)
    }
    const store = storeIn(folder)
    store.save('/work/other', smallMap('two'))
    await vi.waitFor(() => expect(mapsIn(folder)).toHaveLength(20))
    expect(store.read(ROOT)).not.toBeNull()
    expect(store.read('/work/other')).not.toBeNull()
    expect(mapsIn(folder)).not.toContain('24.db')
  })
})
