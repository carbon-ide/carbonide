import { describe, expect, it } from 'vitest'
import { assemble, assembleProject } from './assemble'
import { largeProject, largeProjectWithParts } from './large.fixtures'
import { readAll, told } from './parts.fixtures'

const PAGES = 300

describe('a large project', () => {
  it('is read quickly, with all of its links', () => {
    const files = largeProject(PAGES)
    const start = performance.now()
    const graph = assemble(files.map(([path]) => path), files, '', files)
    const took = performance.now() - start

    const opens = graph.edges.filter(({ kind }) => kind === 'opens')
    const isFrom = (id: string) => opens.filter(({ from }) => from === id)
    expect(isFrom('route:/area-5/page-5').map(({ to }) => to)).toContain('route:/area-6/page-6')
    // The 20 links of the menu without the one to the page itself, and its own link to the next page is in the menu too.
    expect(new Set(isFrom('route:/area-5/page-5').map(({ to }) => to)).size).toBe(19)
    expect(new Set(isFrom('route:/area-7/page-207').map(({ to }) => to)).size).toBe(21)
    expect(opens.some(({ from, to }) => from.startsWith('middleware:') && to === 'route:/login')).toBe(true)
    // It takes about a second. The limit is wide, because a busy computer is slower.
    expect(took).toBeLessThan(10_000)
  })

  it('has parts that are too many to send at once, and that are read quickly', () => {
    // 2,000 files, and three that all pages share.
    const files = largeProjectWithParts(400)
    const { graph, parts } = assembleProject(files.map(([path]) => path), files, '', files)
    const start = performance.now()
    readAll(parts)
    const took = performance.now() - start
    const pages = graph.nodes.filter(({ kind }) => kind === 'route')
    const sizes = pages.map(({ id }) => JSON.stringify(parts.of(id)).length)
    const all = sizes.reduce((sum, size) => sum + size, 0)
    // All of them are 4.7 MB, more than the 3.4 MB of the graph itself. One page has 12 kB at most.
    expect(all).toBeGreaterThan(JSON.stringify(graph).length)
    expect(Math.max(...sizes)).toBeLessThan(20_000)

    const page = parts.of('route:/bike-7/[id]')
    expect(page && told(page)).toEqual({
      parts: ['reads getBike7', 'reads getRides7', 'shows Header7', 'shows RideChart', 'shows Actions7', 'does restart7', 'does rename7'],
      connections: [
        'getBike7 gives Header7',
        'getRides7 gives RideChart',
        'getBike7 gives Actions7',
        'Actions7 runs restart7 "Restart"',
        'Actions7 runs rename7 "Rename"',
        'Header7 opens /bike-8/[id] "Next"'
      ],
      smaller: '1 components, 0 functions'
    })
    expect(page?.isRead && page.parts.find(({ name }) => name === 'RideChart')?.alsoOn).toHaveLength(399)
    // It takes about a second for all pages together, only once.
    expect(took).toBeLessThan(10_000)
  })
})
