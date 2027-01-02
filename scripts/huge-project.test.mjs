import { appendFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createLoadMemory } from '../src/host/compilers/memory'
import { loadProject } from '../src/host/compilers/next/load'
import { createMapStore } from '../src/host/map-store'
import { EDGE_KINDS, NODE_KINDS } from '../src/shared/graph'
import { MAX_STEPS, openSavedMap } from './affected.mjs'
import { HUGE_PROJECT, HUGE_PROJECT_FILES, hugeProject, writeHugeProject } from './huge-project.mjs'

const FILES = 500
const SMALL = { largeFunctions: 30 }

/** Counts work instead of time, because times differ between computers. */
describe('the project of the speed test, in small', () => {
  const temp = mkdtempSync(join(tmpdir(), 'carbonide-huge-'))
  const root = join(temp, 'shop')
  const memory = createLoadMemory()
  let first

  /** Reads again after a change, and says what was done for it. */
  async function change(file) {
    const before = memory.get().origins
    appendFileSync(join(root, file), '\n// Changed.\n')
    const loaded = await loadProject(root, undefined, undefined, { memory })
    const followed = [...memory.get().origins].filter(([key, origin]) => before.get(key) !== origin).map(([key]) => key)
    return { parsed: loaded.parsed, followed }
  }

  beforeAll(async () => {
    writeHugeProject(root, FILES, SMALL)
    first = await loadProject(root, undefined, undefined, { memory })
  })
  afterAll(() => rmSync(temp, { recursive: true, force: true }))

  it('has the number of files that it should, and is the same each time', () => {
    const files = hugeProject()
    expect(files).toHaveLength(HUGE_PROJECT_FILES)
    expect(new Set(files.map(([path]) => path)).size).toBe(HUGE_PROJECT_FILES)
    expect(hugeProject(FILES, SMALL)).toEqual(hugeProject(FILES, SMALL))
    expect(() => writeHugeProject(root, FILES, SMALL)).toThrow('already has files')
  })

  it('has links behind functions of other files, and layouts in layouts', () => {
    const { graph } = first
    const opens = graph.edges.filter(({ kind }) => kind === 'opens')
    const from = (id) => opens.filter((edge) => edge.from === id).map(({ to }) => to)
    expect(from('route:/fleet/bikes-0')).toEqual(expect.arrayContaining(['route:/', 'route:/fleet/bikes-0/[id]']))
    expect(from('route:/fleet/bikes-0/[id]')).toContain('route:/people/riders-1/[id]')
    expect(opens.some((edge) => edge.from.startsWith('middleware:') && edge.to === 'route:/login')).toBe(true)
    expect(graph.edges.filter(({ kind, to }) => kind === 'wraps' && to === 'layout:app/(app)/fleet/bikes-0/[id]/layout.tsx')).toHaveLength(1)
    expect(graph.linkGaps).toMatchObject({ unreadable: [], noPage: [] })
  })

  it('parses nothing when nothing changed', async () => {
    const steps = new Set()
    const reuse = (files) => ({
      ok: true,
      graph: first.graph,
      unreadable: [],
      changed: [...files].filter(([path, print]) => first.files.get(path) !== print).length
    })
    const again = await loadProject(root, (step) => steps.add(step), reuse, { memory: createLoadMemory() })
    expect(again.changed).toBe(0)
    expect([...steps]).toEqual(['list', 'read'])
  })

  it('answers what a function affects, as a walk through the map does', async () => {
    const maps = join(temp, 'maps')
    const failed = vi.fn()
    const store = createMapStore({ folder: maps, version: '1', delayMs: 0, onError: failed })
    store.save(root, first)
    await vi.waitFor(() => expect(store.read(root)).not.toBeNull(), 15_000)
    expect(failed).not.toHaveBeenCalled()

    const { file, name } = HUGE_PROJECT.askedFunction
    const { nodes, edges } = first.graph
    const steps = new Map([[nodes.find((node) => node.file === file && node.label === name).id, 0]])
    for (let step = 1; step <= MAX_STEPS; step += 1) {
      const reached = edges.filter(({ kind, from, to }) => ['calls', 'shows', 'passes'].includes(kind) && steps.has(to) && !steps.has(from))
      reached.forEach(({ from }) => steps.set(from, step))
    }
    const files = new Set(nodes.filter(({ id }) => steps.has(id)).map((node) => node.file))
    const pages = nodes.filter((node) => node.kind === 'route' && files.has(node.file)).map((node) => node.file)

    const map = openSavedMap(join(maps, readdirSync(maps)[0]), { edgeKinds: EDGE_KINDS, nodeKinds: NODE_KINDS })
    try {
      const answer = map.affects({ file, name })
      expect(answer.pages.sort()).toEqual(pages.sort())
      expect(answer.pages.length).toBeGreaterThan(60)
      // Otherwise the speed test would time a shorter walk than it says.
      expect(Math.max(...answer.functions.map((found) => found.steps))).toBe(MAX_STEPS)
      expect(answer.functions.map((found) => found.steps).sort()).toEqual([...steps.values()].filter((step) => step > 0).sort())
      expect(() => map.affects({ file, name: 'missing' })).toThrow('no function missing')
    } finally {
      map.close()
    }
  })

  it('parses one file again after a change, and follows only the links of the pages that use it', async () => {
    const pages = first.graph.nodes.filter(({ kind }) => kind === 'route').length
    const one = await change(HUGE_PROJECT.usedByOnePage)
    expect(one.parsed).toBe(1)
    expect(one.followed).toHaveLength(1)
    const nearlyAll = await change(HUGE_PROJECT.usedByNearlyAllPages)
    expect(nearlyAll.parsed).toBe(1)
    // All pages but the one to sign in.
    expect(nearlyAll.followed).toHaveLength(pages - 1)
  })
})
