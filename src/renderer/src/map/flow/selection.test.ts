// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { Graph } from '../../../../shared/graph'
import { fileNode } from '../map.fixtures'
import { flowGraph, opens } from './flow.fixtures'
import { readPages } from './pages'
import { leadsToWords, noStepsText, selectedText, selectPage, stepWords, wayInWords, type PageLink, type Words } from './selection'

/** The app of the pictures, smaller. */
function devices(): Graph {
  const graph = flowGraph(['/', '/login', '/accounts', '/devices', '/devices/[id]', '/devices/[id]/logs', '/devices/new', '/alerts', '/old'], {
    links: [
      opens('/', '/accounts', '', { automatic: true, condition: 'signed-in', labelFrom: 'none', file: 'app/page.tsx', line: 8 }),
      opens('/login', '/accounts', 'Sign in', { file: 'components/LoginForm.tsx', line: 18 }),
      opens('/devices', '/devices/[id]', 'a row', { labelFrom: 'row', file: 'components/DeviceTable.tsx', line: 9 }),
      opens('/alerts', '/devices/[id]', 'Open device'),
      opens('/devices/new', '/devices/[id]', 'after saving', { automatic: true, labelFrom: 'saving', kind: 'redirect' }),
      opens('/devices/[id]', '/devices/[id]/logs', '', { labelFrom: 'none' })
    ],
    paths: [
      ['/'],
      ['/login'],
      ['/login', '/accounts'],
      ['/login', '/accounts', '/devices'],
      ['/login', '/accounts', '/alerts'],
      ['/login', '/accounts', '/devices', '/devices/[id]'],
      ['/login', '/accounts', '/devices', '/devices/[id]', '/devices/[id]/logs']
    ],
    menus: [{ name: 'sidebar', pages: ['/accounts', '/devices', '/alerts'] }]
  })
  graph.nodes.push(fileNode('layout:0', 'layout', 'app/layout.tsx', 'layout /'))
  for (const [address, label] of [['/accounts', 'Accounts'], ['/devices', 'Devices'], ['/alerts', 'Alerts']] as const) {
    graph.edges.push({ ...opens('/', address, label, { file: 'components/Sidebar.tsx', line: 5 }), from: 'layout:0' })
  }
  return graph
}

const select = (graph: Graph, address: string) => selectPage(graph, readPages(graph), `route:${address}`)!
const say = (links: PageLink[], words: (link: PageLink) => Words): string[] =>
  links.map((link) => `${words(link).text} ${words(link).name}`)

describe('the way to a page', () => {
  it('goes through sign-in and the sidebar', () => {
    const found = select(devices(), '/devices/[id]')
    expect(say(found.steps, stepWords)).toEqual(['Click “Sign in” on /login', 'Click “Devices” in the sidebar', 'Click a row on /devices'])
    expect(found.steps.map(({ place }) => place)).toEqual([
      { file: 'components/LoginForm.tsx', line: 18 },
      { file: 'components/Sidebar.tsx', line: 5 },
      { file: 'components/DeviceTable.tsx', line: 9 }
    ])
    expect([...found.way].sort()).toEqual(['bar:layout:0', 'route:/accounts', 'route:/devices', 'route:/devices/[id]', 'route:/login'])
    expect(found.wayLines.size).toBe(3)
    expect(say(found.otherWaysIn, wayInWords)).toEqual(['“Open device” on /alerts', 'Sent on after saving from /devices/new'])
    expect(say(found.leadsTo, leadsToWords)).toEqual(['A link opens /devices/[id]/logs'])
    expect([...found.near].sort()).toEqual(['route:/alerts', 'route:/devices', 'route:/devices/[id]/logs', 'route:/devices/new'])
    expect(selectedText(found)).toBe('/devices/[id] selected. 3 steps lead there.')
  })

  it('names both pages in a step without a label', () => {
    const steps = say(select(devices(), '/devices/[id]/logs').steps, stepWords)
    expect(steps.at(-1)).toBe('Go from /devices/[id] to /devices/[id]/logs')
  })

  it('says when you are sent on, and has the sidebar as another way in', () => {
    const graph = devices()
    graph.pageFlow!.distances = [
      { page: 'route:/', clicks: 0, path: ['route:/'] },
      { page: 'route:/accounts', clicks: 0, path: ['route:/', 'route:/accounts'] }
    ]
    const found = select(graph, '/accounts')
    expect(say(found.steps, stepWords)).toEqual(['If signed in, you are sent on from / to /accounts'])
    expect(say(found.otherWaysIn, wayInWords)).toEqual(['“Sign in” on /login', '“Accounts” in the sidebar'])
    expect(found.near).toContain('bar:layout:0')
    expect(found.way).not.toContain('bar:layout:0')
    expect(selectedText(found)).toBe('/accounts selected. 1 step leads there.')
  })

  it('knows a step that only the settings of Next.js or a layout explain', () => {
    const graph = flowGraph(['/', '/start', '/setup'], {
      paths: [['/'], ['/', '/start'], ['/', '/start', '/setup']],
      clicks: { '/start': 0, '/setup': 0 }
    })
    graph.nodes.push(fileNode('layout:start', 'layout', 'app/start/layout.tsx', 'layout /start'))
    graph.edges.push({
      ...opens('/', '/setup', '', { automatic: true, labelFrom: 'none', file: 'app/start/layout.tsx', line: 4 }),
      from: 'layout:start'
    })
    const found = select(graph, '/setup')
    expect(say(found.steps, stepWords)).toEqual(['You are sent on from / to /start', 'You are sent on from /start to /setup'])
    expect(found.steps.map(({ place }) => place)).toEqual([null, { file: 'app/start/layout.tsx', line: 4 }])
    // Neither has a line on the map, so both get one.
    expect(found.lines.map(({ id }) => id)).toEqual([...found.wayLines])
    expect(found.otherWaysIn).toEqual([])
  })

  it('takes a redirect in the settings of Next.js as the step, but only when it is the only one to the page', () => {
    const graph = flowGraph(['/', '/start'], { paths: [['/'], ['/', '/start']], clicks: { '/start': 0 } })
    graph.nodes.push(fileNode('config:next.config.ts', 'config', 'next.config.ts', 'next.config'))
    const redirect = (line: number) => ({
      ...opens('/', '/start', '', { kind: 'redirect', automatic: true, labelFrom: 'none', file: 'next.config.ts', line }),
      from: 'config:next.config.ts'
    })
    graph.edges.push(redirect(5))
    const one = select(graph, '/start')
    expect(say(one.steps, stepWords)).toEqual(['You are sent on from / to /start'])
    expect(one.steps.map(({ place }) => place)).toEqual([{ file: 'next.config.ts', line: 5 }])
    expect(one.otherWaysIn).toEqual([])

    graph.edges.push(redirect(6))
    const two = select(graph, '/start')
    expect(two.steps.map(({ place }) => place)).toEqual([null])
    expect(two.otherWaysIn.map(({ place }) => place?.line)).toEqual([5, 6])
  })

  it('knows a step that proxy explains', () => {
    const graph = flowGraph(['/', '/start'], { paths: [['/'], ['/', '/start']], clicks: { '/start': 0 } })
    const check = { file: 'proxy.ts', line: 3 }
    graph.nodes.push(fileNode('middleware:proxy.ts', 'middleware', 'proxy.ts', 'proxy'))
    graph.edges.push({
      ...opens('/', '/start', '', { kind: 'redirect', automatic: true, labelFrom: 'none', ...check }),
      from: 'middleware:proxy.ts'
    })
    graph.pageFlow!.areas = [{ name: null, signInNeeded: false, to: 'route:/start', pages: ['route:/'], checks: [check] }]
    const found = select(graph, '/start')
    expect(found.steps.map(({ place }) => place)).toEqual([check])
    expect(found.otherWaysIn).toEqual([])
  })

  it('has a place with several unreadable links once', () => {
    const graph = devices()
    const gap = { from: 'route:/devices', kind: 'link' as const, automatic: false, labelFrom: 'code' as const }
    const place = { file: 'components/NavButton.tsx', line: 4 }
    graph.linkGaps!.unreadable = [{ ...gap, ...place, label: 'One' }, { ...gap, ...place, label: 'Two' }]
    expect(select(graph, '/devices').unreadable).toEqual([place])
  })

  it('takes a link of a layout only for the pages in its folder', () => {
    const graph = flowGraph(['/', '/a', '/b'], { links: [opens('/a', '/b')], paths: [['/'], ['/', '/a'], ['/', '/a', '/b']] })
    graph.nodes.push(fileNode('layout:b', 'layout', 'app/b/layout.tsx', 'layout /b'))
    graph.edges.push({ ...opens('/', '/b', 'Here'), from: 'layout:b' })
    const found = select(graph, '/b')
    expect(say(found.steps, stepWords).at(-1)).toBe('Go from /a to /b')
    expect(say(found.otherWaysIn, wayInWords)).toEqual(['“Here” in app/b/layout.tsx'])
  })

  it('has no steps for a start, and says why there are none for a page without a path', () => {
    const graph = devices()
    graph.linkGaps!.withoutLink = ['route:/old']
    expect(noStepsText(select(graph, '/login'))).toBe('You can start here.')
    expect(selectedText(select(graph, '/login'))).toBe('/login selected. You can start here.')
    const old = select(graph, '/old')
    expect([...old.way]).toEqual(['route:/old'])
    expect([old.steps, old.otherWaysIn, old.leadsTo, old.lines]).toEqual([[], [], [], []])
    expect(noStepsText(old)).toBe('Links that could not be read may still lead here.')
    expect(selectedText(old)).toBe('/old selected. No link found.')
    expect(selectedText(select(graph, '/devices/new'))).toBe('/devices/new selected. Needs no link.')
    expect(noStepsText(select(graph, '/devices/new'))).toBe('It is an error page, or it opens over another page.')
    expect(selectPage(graph, readPages(graph), 'route:/gone')).toBeNull()
  })
})
