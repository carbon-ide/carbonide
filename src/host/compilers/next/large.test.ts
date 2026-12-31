import { describe, expect, it } from 'vitest'
import { assemble } from './assemble'
import { largeProject } from './large.fixtures'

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
})
