import { describe, expect, it } from 'vitest'
import { assemble } from './compilers/next/assemble'
import { loadProject } from './compilers/next/load'
import { createLoadLog, type LoadStep } from './load-log'

function setup(isReload = false) {
  const lines: string[] = []
  const clock = { now: 0 }
  const log = createLoadLog((line) => lines.push(line), { name: 'shop', isReload, now: () => clock.now })
  return { lines, clock, log }
}

describe('createLoadLog', () => {
  it('writes each step with its time, and how far a long one is', () => {
    const { lines, clock, log } = setup()
    clock.now = 200
    log.report('parse', 100, 2500)
    clock.now = 1100
    log.report('parse', 1000, 2500)
    clock.now = 1200
    log.report('parse', 1100, 2500)
    clock.now = 1500
    log.report('parse', 2500, 2500)
    clock.now = 1800
    log.report('links', 40, 40)
    log.end({ nodes: 1234, edges: 5 })
    expect(lines.slice(0, 4)).toEqual([
      '[map] Opening shop',
      '[map] Parsing the code: 1,000 of 2,500 files (1.1 s)',
      '[map] Parsed the code: 2,500 files in 1.5 s',
      '[map] Followed the links: 40 pages and layouts in 0.3 s'
    ])
    expect(lines[4]).toMatch(/^\[map\] Ready: shop in 1\.8 s, 1,234 nodes and 5 connections, [\d,]+ MB of memory$/)
    expect(lines).toHaveLength(5)
  })

  it('writes one line for a load after a change', () => {
    const { lines, clock, log } = setup(true)
    clock.now = 3000
    log.report('parse', 1, 2)
    log.report('parse', 2, 2)
    log.end({ nodes: 3, edges: 4 })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^\[map\] Read shop again in 3\.0 s, 3 nodes and 4 connections/)
  })

  it('says after a change how many files were parsed again', () => {
    const line = (parsed: number): string => {
      const { lines, log } = setup(true)
      log.end({ nodes: 3, edges: 4, parsed })
      return lines[0]!
    }
    expect(line(1)).toContain('Read shop again in 0.0 s, 1 file parsed again, 3 nodes')
    expect(line(1200)).toContain('1,200 files parsed again')
    expect(line(0)).toContain('0 files parsed again')
  })

  it('says whether a saved map is used, or only shown until the new one is ready', () => {
    const same = setup()
    same.log.end({ nodes: 3, edges: 4, changed: 0 })
    expect(same.lines[1]).toBe('[map] No file changed, so the saved map is used and the code is not parsed')
    expect(same.lines[2]).toMatch(/^\[map\] Ready: shop in/)

    const old = setup()
    old.clock.now = 400
    old.log.end({ nodes: 3, edges: 4, changed: 1200 })
    expect(old.lines.slice(1)).toEqual([
      '[map] 1,200 files changed, so the saved map of shop is shown after 0.4 s until the new one is ready'
    ])
  })

  it('says what went wrong', () => {
    const { lines, clock, log } = setup()
    clock.now = 20_000
    log.end({ error: 'The project graph could not be loaded in time.' })
    expect(lines[1]).toBe('[map] shop could not be read after 20.0 s: The project graph could not be loaded in time.')
  })

  it('writes no control characters of a folder name or an error', () => {
    const lines: string[] = []
    const log = createLoadLog((line) => lines.push(line), { name: 'shop\u001b[2J\nold', isReload: false, now: () => 0 })
    log.end({ error: 'No\r\u009bfile' })
    expect(lines).toEqual(['[map] Opening shop [2J old', '[map] shop [2J old could not be read after 0.0 s: No  file'])
  })
})

describe('the steps of a load', () => {
  it('end one after the other, and never go back', async () => {
    const steps: Array<[LoadStep, number, number]> = []
    const loaded = await loadProject('fixtures/bike-depot', (...step) => steps.push(step))
    expect(loaded.ok).toBe(true)
    const ended = steps.filter(([, done, total]) => done === total).map(([step]) => step)
    expect(ended).toEqual(['list', 'read', 'parse', 'connect', 'links', 'middleware', 'finish'])
    for (const step of ended) {
      const counts = steps.filter(([name]) => name === step).map(([, done]) => done)
      expect(counts).toEqual([...counts].sort((a, b) => a - b))
    }
  })

  it('end the one of the middleware, also when its matcher cannot be read', () => {
    const files = {
      'app/page.tsx': 'export default function Page() { return null }',
      'app/login/page.tsx': 'export default function Login() { return null }',
      'middleware.ts': [
        "import { NextResponse } from 'next/server'",
        "export function middleware(request) { return NextResponse.redirect(new URL('/login', request.url)) }",
        'export const config = { matcher: process.env.MATCHER }'
      ].join('\n')
    }
    const ended: LoadStep[] = []
    const graph = assemble(Object.keys(files), Object.entries(files), '{}', undefined, (step, done, total) => {
      if (done === total) {
        ended.push(step)
      }
    })
    expect(graph.linkGaps?.unreadable).toEqual([expect.objectContaining({ file: 'middleware.ts', line: 3 })])
    expect(ended).toEqual(['parse', 'connect', 'links', 'middleware', 'finish'])
  })
})
