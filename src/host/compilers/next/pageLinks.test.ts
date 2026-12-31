import { describe, expect, it } from 'vitest'
import { isGraph, type Graph } from '../../../shared/graph'
import { assemble } from './assemble'

const TSCONFIG = JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } })
const LINK = "import Link from 'next/link'"
const ROUTER = "import { useRouter } from 'next/navigation'"

/** The graph of files that are given as lines of code. An empty list is a page without links. */
function graphOf(files: Record<string, string[]>): Graph {
  const sources = Object.entries(files)
    .filter(([path]) => /\.[jt]sx?$/.test(path))
    .map(([path, lines]): [string, string] => [
      path,
      lines.length > 0 ? lines.join('\n') : 'export default function Page() { return null }'
    ])
  const graph = assemble(Object.keys(files), sources, TSCONFIG)
  expect(isGraph(graph)).toBe(true)
  return graph
}

/** Pages without links, by their folder in `app`. */
function pages(...dirs: string[]): Record<string, string[]> {
  return Object.fromEntries(dirs.map((dir) => [`app/${dir}/page.tsx`, []]))
}

/** Each link as `from -> to "label"`. Dots stand for a link that nobody clicks. */
function linksOf(graph: Graph): string[] {
  return graph.edges.flatMap(({ from, to, label, link }) =>
    link ? [`${short(from)} ${link.automatic ? '..>' : '->'} ${short(to)} ${JSON.stringify(label)}`] : []
  )
}

function short(id: string): string {
  return id.replace(/^route:/, '')
}

/** What the links of a start page with this code are. */
function linksOfPage(jsx: string[], files: Record<string, string[]> = {}, top: string[] = []): string[] {
  return linksOf(graphOfPage(jsx, files, top))
}

function graphOfPage(jsx: string[], files: Record<string, string[]> = {}, top: string[] = []): Graph {
  return graphOf({
    ...pages('bikes', 'bikes/new', 'bikes/[id]', 'login'),
    'app/page.tsx': [LINK, ...top, 'export default function Page({ id, name, items }) {', '  return <>', ...jsx, '  </>', '}'],
    ...files
  })
}

const unreadable = (graph: Graph): string[] =>
  (graph.linkGaps?.unreadable ?? []).map(({ from, file, line }) => `${short(from)} ${file}:${line}`)
const noPage = (graph: Graph): string[] =>
  (graph.linkGaps?.noPage ?? []).map(({ from, address }) => `${short(from)} ${address}`)

describe('the kinds of links', () => {
  it('are Link and a plain a', () => {
    const graph = graphOfPage(['<Link href="/bikes">Bikes</Link>', '<a href="/login">Sign in</a>'])
    expect(linksOf(graph)).toEqual(['/ -> /bikes "Bikes"', '/ -> /login "Sign in"'])
    expect(graph.edges.flatMap(({ link }) => (link ? [link] : []))).toEqual([
      { kind: 'link', automatic: false, labelFrom: 'code', file: 'app/page.tsx', line: 4 },
      { kind: 'a', automatic: false, labelFrom: 'code', file: 'app/page.tsx', line: 5 }
    ])
  })

  it.each(['next/navigation', 'next/router'])('are push and replace of %s', (from) => {
    const graph = graphOf({
      ...pages('bikes', 'login'),
      'app/page.tsx': [
        `import { useRouter } from '${from}'`,
        'export default function Page() {',
        '  const router = useRouter()',
        '  const { replace } = useRouter()',
        '  function leave() { replace("/login") }',
        '  return <>',
        '    <button onClick={() => router.push("/bikes")}>Show bikes</button>',
        '    <button onClick={leave}>Leave</button>',
        '  </>',
        '}'
      ]
    })
    expect(linksOf(graph)).toEqual(['/ -> /bikes "Show bikes"', '/ -> /login "Leave"'])
    expect(graph.edges.flatMap(({ link }) => (link ? [link.kind] : []))).toEqual(['push', 'replace'])
  })

  it('are redirect and permanentRedirect, which nobody clicks', () => {
    const graph = graphOf({
      ...pages('bikes', 'login'),
      'app/page.tsx': [
        "import { redirect, permanentRedirect as move } from 'next/navigation'",
        'export default async function Page({ user }) {',
        '  if (user) redirect("/bikes")',
        '  move("/login")',
        '}'
      ]
    })
    expect(linksOf(graph)).toEqual(['/ ..> /bikes ""', '/ ..> /login ""'])
  })

  it('are automatic when the router runs without a click', () => {
    const graph = graphOf({
      ...pages('bikes'),
      'app/page.tsx': [
        "import { useEffect } from 'react'",
        ROUTER,
        'export default function Page() {',
        '  const router = useRouter()',
        '  useEffect(() => { router.replace("/bikes") }, [router])',
        '  return null',
        '}'
      ]
    })
    expect(linksOf(graph)).toEqual(['/ ..> /bikes ""'])
  })

  it('are not other things with the same name', () => {
    expect(
      linksOfPage(
        ['<Card href="/bikes">Bikes</Card>', '<button onClick={() => { list.push("/bikes"); redirect("/login") }}>Go</button>'],
        {},
        ["import { Card } from 'some-ui'", 'const list = []', 'function redirect(address) {}']
      )
    ).toEqual([])
  })
})

describe('the addresses', () => {
  it.each([
    ['a text', '"/bikes"', '/bikes'],
    ['a template', '{`/bikes/${id}`}', '/bikes/[id]'],
    ['a sum', '{"/bikes/" + id}', '/bikes/[id]'],
    ['an object', '{{ pathname: "/bikes", query: { state: "broken" } }}', '/bikes'],
    ['an object with the name of a part', '{{ pathname: "/bikes/[id]", query: { id } }}', '/bikes/[id]'],
    ['a constant', '{HOME}', '/bikes'],
    ['a constant of another file', '{ROUTES.login}', '/login'],
    ['a function that gives an address', '{bikeAddress(id)}', '/bikes/[id]'],
    ['a query', '"/bikes?state=broken"', '/bikes'],
    ['a query that is not known', '{`/bikes?${id}`}', '/bikes'],
    ['a part after #', '"/bikes#new"', '/bikes'],
    ['a slash at the end', '"/bikes/"', '/bikes']
  ])('can be %s', (_name, href, to) => {
    const files = {
      'lib/routes.ts': [
        "export const ROUTES = { login: '/login' } as const",
        'export const bikeAddress = (id: string) => `/bikes/${id}`'
      ]
    }
    const top = ["import { ROUTES, bikeAddress } from '@/lib/routes'", "const HOME = '/bikes'"]
    expect(linksOfPage([`<Link href=${href}>Go</Link>`], files, top)).toEqual([`/ -> ${to} "Go"`])
  })

  it.each([
    ['only the one of a finally that always returns', 'finally { return "/login" }', ['/login']],
    ['all when finally returns in one case', 'finally { if (id) return "/login" }', ['/bikes', '/login']],
    ['the one of try when finally returns nothing', 'finally { close() }', ['/bikes']]
  ])('are, for a function with try, %s', (_name, last, to) => {
    const top = [`function address(id) { try { return "/bikes" } ${last} }`]
    expect(linksOfPage(['<Link href={address(id)}>Go</Link>'], {}, top)).toEqual(to.map((page) => `/ -> ${page} "Go"`))
  })

  it.each([
    ['1 == "1"', true],
    ['1 === "1"', false],
    ['1 != "1"', false],
    ['1 !== "1"', true],
    ['null == undefined', true],
    ['null === undefined', false],
    ['null == 0', false]
  ])('follow the condition %s', (condition, holds) => {
    expect(linksOfPage([`<Link href={${condition} ? "/bikes" : "/login"}>Go</Link>`])).toEqual([
      `/ -> ${holds ? '/bikes' : '/login'} "Go"`
    ])
  })

  it.each([
    ['a reversed copy', '["/bikes", "/login"].toReversed()[0]', ['/ -> /login "Go"']],
    ['a sorted copy', '["/login", "/bikes"].toSorted()[0]', []],
    ['a list that is reversed in place', 'reversed[0]', []],
    ['a list that is sorted in place, inside an object', 'nav.main[0]', []],
    ['a filter that the running app decides', '["/bikes", "/login"].filter((item) => item !== id)[0]', []],
    ['a filter that the code decides', '["/bikes", "/login"].filter((item) => item !== "/bikes")[0]', ['/ -> /login "Go"']],
    ['a list after one that can be empty', '[...(id ? ["/bikes"] : []), "/login"][0]', []]
  ])('have the right place in %s', (_name, href, links) => {
    const top = [
      'const reversed = ["/bikes", "/login"]',
      'reversed.reverse()',
      'const nav = { main: ["/login", "/bikes"] }',
      'nav.main.sort()'
    ]
    const graph = graphOfPage([`<Link href={${href}}>Go</Link>`], {}, top)
    expect(linksOf(graph)).toEqual(links)
    expect(unreadable(graph)).toHaveLength(links.length > 0 ? 0 : 1)
  })

  it.each([
    ['the place in map', '{names.map((name, index) => <Link href={index === 0 ? "/bikes" : "/login"}>{name}</Link>)}'],
    ['the place in flatMap', '{names.flatMap((name, index) => [<Link href={index === 0 ? "/bikes" : "/login"}>{name}</Link>])}'],
    ['the list', '{names.map((name, index, all) => <Link href={name === all[0] ? "/bikes" : "/login"}>{name}</Link>)}'],
    [
      'the place in map and filter outside of JSX',
      '{names.map((name, index) => ({ name, href: index === 0 ? "/bikes" : "/login" })).filter((_, index) => index !== 2).map((item) => <Link href={item.href}>{item.name}</Link>)}'
    ]
  ])('can depend on %s', (_name, jsx) => {
    expect(linksOfPage([jsx], {}, ['const names = ["Bikes", "Login"]'])).toEqual(['/ -> /bikes "Bikes"', '/ -> /login "Login"'])
  })

  it('can depend on a place that only the running app knows', () => {
    const jsx = ['{names.sort().map((name, index) => <Link href={index === 0 ? "/bikes" : "/login"}>Go</Link>)}']
    expect(linksOfPage(jsx, {}, ['const names = ["Bikes", "Login"]'])).toEqual(['/ -> /bikes "Go"', '/ -> /login "Go"'])
  })

  it('are left out when a filter leaves out their place', () => {
    const jsx = ['{["/bikes", "/login"].filter((_, index) => index !== 0).map((href) => <Link href={href}>Go</Link>)}']
    expect(linksOfPage(jsx)).toEqual(['/ -> /login "Go"'])
  })

  it('can depend on the place in forEach', () => {
    const graph = graphOf({
      ...pages('bikes', 'login'),
      'app/page.tsx': [
        ROUTER,
        'export default function Page() {',
        '  const router = useRouter()',
        '  const go = () => ["a", "b"].forEach((_, index) => router.push(index === 0 ? "/bikes" : "/login"))',
        '  return <button onClick={go}>Go</button>',
        '}'
      ]
    })
    expect(linksOf(graph)).toEqual(['/ -> /bikes "Go"', '/ -> /login "Go"'])
  })

  it.each([
    ['an object', ['const target = { href: "/bikes" }', 'const alias = target', 'alias.href = "/login"'], 'target.href'],
    [
      'an alias of an alias',
      ['const target = { href: "/bikes" }', 'const first = target', 'const second = first', 'second.href = "/login"'],
      'target.href'
    ],
    ['the order of a list', ['const target = ["/bikes", "/login"]', 'const alias = target', 'alias.reverse()'], 'target[0]']
  ])('are unreadable when an alias changes %s', (_name, top, href) => {
    const graph = graphOfPage([`<Link href={${href}}>Go</Link>`], {}, top)
    expect(linksOf(graph)).toEqual([])
    expect(unreadable(graph)).toHaveLength(1)
  })

  it('are all known in a list that gets another order', () => {
    const top = ['const links = ["/login", "/bikes"]']
    const jsx = ['{links.sort().map((href) => <Link href={href}>Go</Link>)}']
    expect(linksOfPage(jsx, {}, top)).toEqual(['/ -> /login "Go"', '/ -> /bikes "Go"'])
  })

  it.each([
    ['a list', 'const links = [["/login", "Login"], ["/bikes", "Bikes"]]', 'links.sort()', 'links'],
    ['a list in an object', 'const nav = { main: [["/login", "Login"], ["/bikes", "Bikes"]] }', 'nav.main.reverse()', 'nav.main']
  ])('are known in the pairs of %s that gets another order', (_name, list, move, links) => {
    const jsx = [`{${links}.map(([href, label]) => <Link href={href}>{label}</Link>)}`]
    expect(linksOfPage(jsx, {}, [list, move])).toEqual(['/ -> /login "Login"', '/ -> /bikes "Bikes"'])
  })

  it.each([
    'links[0].reverse()',
    'links.reverse()[0].reverse()',
    'links.sort().reverse()[0].sort()',
    'links.reverse()[0].splice(0, 1)'
  ])('are unreadable when the pairs of a list change with %s', (change) => {
    const top = ['const links = [["/login", "/bikes"]]', change]
    const graph = graphOfPage(['{links.map(([href]) => <Link href={href}>Go</Link>)}'], {}, top)
    expect(linksOf(graph)).toEqual([])
    expect(unreadable(graph)).toHaveLength(1)
  })

  it('are kept apart for calls with other bound arguments', () => {
    const top = ['function pick(...all) { return all.length === 5 ? "/bikes" : "/login" }']
    const jsx = [
      '<Link href={pick.bind(null, 1)(1, 1, 1, 1)}>Five</Link>',
      '<Link href={pick.bind(null, 1, 1)(1, 1)}>Four</Link>'
    ]
    expect(linksOfPage(jsx, {}, top)).toEqual(['/ -> /bikes "Five"', '/ -> /login "Four"'])
  })

  it('can be two, when a condition chooses', () => {
    expect(linksOfPage(['<Link href={id ? "/bikes" : "/login"}>Go</Link>'])).toEqual([
      '/ -> /bikes "Go"',
      '/ -> /login "Go"'
    ])
  })

  it('can be a list of constants, each with the line of its entry', () => {
    const list = ['[', "  { href: '/bikes', label: 'Bikes' },", "  { href: '/login', label: 'Sign in' }", ']']
    const jsx = ['{links.map((link) => <Link key={link.href} href={link.href}>{link.label}</Link>)}']
    const places = (graph: Graph): string[] =>
      graph.edges.flatMap(({ link, label }) => (link ? [`${label} ${link.file}:${link.line}`] : []))
    const [first, ...rest] = list
    expect(places(graphOfPage(jsx, {}, [`const links = ${first}`, ...rest]))).toEqual([
      'Bikes app/page.tsx:3',
      'Sign in app/page.tsx:4'
    ])
    const files = { 'lib/links.ts': [`export const links = ${first}`, ...rest] }
    expect(places(graphOfPage(jsx, files, ["import { links } from '@/lib/links'"]))).toEqual([
      'Bikes lib/links.ts:2',
      'Sign in lib/links.ts:3'
    ])
    // A component that gets the list as a property.
    const nav = [LINK, `export function Nav({ links }) { return <nav>${jsx}</nav> }`]
    expect(
      places(
        graphOfPage(['<Nav links={links} />'], { ...files, 'components/Nav.tsx': nav }, [
          "import { links } from '@/lib/links'",
          "import { Nav } from '@/components/Nav'"
        ])
      )
    ).toEqual(['Bikes lib/links.ts:2', 'Sign in lib/links.ts:3'])
  })

  it('are not links between pages when they lead elsewhere', () => {
    const graph = graphOfPage(
      [
        '<a href="https://example.com/bikes">Website</a>',
        '<a href="//example.com">Website</a>',
        '<a href="mailto:a@example.com">Mail</a>',
        '<a href="#top">Top</a>',
        '<Link href="/">Home</Link>',
        '<a href="/report.pdf">Report</a>',
        '<a href="/files/manual">Manual</a>',
        '<a href="/api/export">Export</a>',
        '<a href="/bikes" download>Save</a>'
      ],
      { 'public/files/manual': [], 'app/api/export/route.ts': ['export function GET() {}'] }
    )
    expect(linksOf(graph)).toEqual([])
    expect(unreadable(graph)).toEqual([])
    expect(noPage(graph)).toEqual([])
  })

  it('are kept apart when no page has them', () => {
    const graph = graphOfPage(['<Link href="/riders">Riders</Link>', '<Link href={`/riders/${id}`}>Rider</Link>'])
    expect(linksOf(graph)).toEqual([])
    expect(unreadable(graph)).toEqual([])
    expect(noPage(graph)).toEqual(['/ /riders', '/ /riders/*'])
  })

  it.each([
    ['comes from outside', '{items.address}'],
    ['starts with an unknown part', '{`${id}/bikes`}'],
    ['goes on after a name', '{`/bikes${id}`}'],
    ['depends on the open page', '"new"'],
    ['is unknown in one of two cases', '{id ? "/bikes" : items.address}'],
    ['is a variable that changes', '{address}'],
    ['can be one of several fixed pages', '{`/${id}`}']
  ])('are unreadable when the address %s', (_name, href) => {
    const graph = graphOfPage([`<Link href=${href}>Go</Link>`], {}, ["let address = '/bikes'"])
    expect(linksOf(graph)).toEqual([])
    expect(unreadable(graph)).toEqual(['/ app/page.tsx:5'])
    expect(noPage(graph)).toEqual([])
  })

  it('are unreadable when a list is changed or comes from outside', () => {
    const jsx = ['{links.map((link) => <Link href={link.href}>Go</Link>)}', '{items.map((item) => <Link href={item.href}>Go</Link>)}']
    const graph = graphOfPage(jsx, {}, ["const links = [{ href: '/bikes' }]", 'links.push(more)'])
    expect(linksOf(graph)).toEqual([])
    expect(unreadable(graph)).toEqual(['/ app/page.tsx:6', '/ app/page.tsx:7'])
  })
})

describe('the page of an address', () => {
  const link = (href: string) => [LINK, `export default function Page({ id }) { return <Link href=${href}>Go</Link> }`]
  const all = pages('docs', 'docs/new', 'docs/[id]', 'docs/[id]/edit', 'files/[...path]', 'files/a', 'shop/[[...path]]', '(group)/about')

  it.each([
    ['a fixed page before [id]', '"/docs/new"', '/docs/new'],
    ['[id] for another value', '"/docs/other"', '/docs/[id]'],
    ['[id] for an unknown value', '{`/docs/${id}`}', '/docs/[id]'],
    ['[id] inside an address', '{`/docs/${id}/edit`}', '/docs/[id]/edit'],
    ['[...all] for one part', '{`/files/${id}`}', '/files/[...path]'],
    ['[...all] for several parts', '"/files/b/c"', '/files/[...path]'],
    ['a fixed page before [...all]', '"/files/a"', '/files/a'],
    ['[[...all]] without a part', '"/shop"', '/shop/[[...path]]'],
    ['[[...all]] with parts', '"/shop/a/b"', '/shop/[[...path]]'],
    ['a page in a route group', '"/about"', '/about']
  ])('is %s', (_name, href, to) => {
    expect(linksOf(graphOf({ ...all, 'app/page.tsx': link(href) }))).toEqual([`/ -> ${to} "Go"`])
  })

  it('needs a part for [...all]', () => {
    expect(noPage(graphOf({ ...all, 'app/page.tsx': link('"/files"') }))).toEqual(['/ /files'])
  })

  it('is not guessed when a partly known name can be two pages', () => {
    const graph = graphOf({ ...all, 'app/page.tsx': link('{`/docs/n${id}`}') })
    expect(linksOf(graph)).toEqual([])
    expect(unreadable(graph)).toEqual(['/ app/page.tsx:2'])
  })

  it.each([
    ['the start and the end', '{`/a${id}c`}', true],
    ['parts in between', '{`/${id}b${id}-${id}c`}', true],
    ['the parts in another order', '{`/${id}-${id}b${id}`}', false],
    ['a part only once', '{`/${id}b-c${id}c`}', false],
    ['another end', '{`/${id}b`}', false]
  ])('is compared with a fixed page that has %s', (_name, href, isPossible) => {
    const graph = graphOf({ ...pages('ab-c'), 'app/page.tsx': link(href) })
    expect([unreadable(graph).length, noPage(graph).length]).toEqual(isPossible ? [1, 0] : [0, 1])
  })

  it('is found quickly for an address with many unknown parts', () => {
    const graph = graphOf({ ...pages(`${'a'.repeat(61)}b`), 'app/page.tsx': link(`{\`/${'${id}a'.repeat(24)}\`}`) })
    expect(noPage(graph)).toEqual([`/ /${'*a'.repeat(24)}`])
  })

  it('is found quickly for an address with many unknown segments', () => {
    const page = Array.from({ length: 32 }, (_, index) => `part${index}`).join('/')
    const addressTo = (last: string): string => `{\`${'/${id}'.repeat(16)}/${last}\`}`
    const missing = graphOf({ ...pages(page), 'app/page.tsx': link(addressTo('missing')) })
    expect(noPage(missing)).toEqual([`/ ${'/*'.repeat(16)}/missing`])
    // An unknown part can have a slash in it, so this one can be the page.
    const possible = graphOf({ ...pages(page), 'app/page.tsx': link(addressTo('part31')) })
    expect(unreadable(possible)).toEqual(['/ app/page.tsx:2'])
  })

  it('is the page itself only with a query', () => {
    const graph = graphOf({
      'app/bikes/page.tsx': [
        LINK,
        'export default function Page() {',
        '  return <><Link href="/bikes">All</Link><Link href="/bikes?state=broken">Broken</Link></>',
        '}'
      ]
    })
    expect(linksOf(graph)).toEqual(['/bikes -> /bikes "Broken"'])
    expect(graph.linkGaps?.withoutLink).toEqual(['route:/bikes'])
  })

  it('is the page itself when an address is only a query', () => {
    const links = [
      '<Link href="?state=broken">Text</Link>',
      '<Link href={`?state=${id}`}>Template</Link>',
      '<Link href={{ query: { state: "broken" } }}>Object</Link>',
      '<a href="?state=broken">Plain</a>',
      '<Link href="#top">Part</Link>',
      '<Link href={{ hash: "top" }}>Part object</Link>'
    ]
    const graph = graphOf({
      'app/bikes/page.tsx': [LINK, 'export default function Page({ id }) { return <>', ...links, '</> }'],
      'app/layout.tsx': [LINK, 'export default function Layout() { return <Link href="?menu=open">Menu</Link> }']
    })
    expect(linksOf(graph)).toEqual([
      '/bikes -> /bikes "Text"',
      '/bikes -> /bikes "Template"',
      '/bikes -> /bikes "Object"',
      '/bikes -> /bikes "Plain"'
    ])
    expect(unreadable(graph)).toEqual([])
    expect(noPage(graph)).toEqual([])
  })

  it('counts a fixed basePath, which only a plain a names', () => {
    const jsx = ['<Link href="/bikes">Link</Link>', '<a href="/depot/login">With</a>', '<a href="/login">Without</a>']
    const graph = graphOfPage(jsx, { 'next.config.ts': ["const basePath = '/depot'", 'export default { basePath }'] })
    expect(linksOf(graph)).toEqual(['/ -> /bikes "Link"', '/ -> /login "With"'])
    expect(noPage(graph)).toEqual(['/ /login'])
    const unknown = graphOfPage(jsx, { 'next.config.js': ['module.exports = { basePath: process.env.BASE }'] })
    expect(linksOf(unknown)).toEqual(['/ -> /bikes "Link"', '/ -> /login "Without"'])
  })

  it.each([
    ['module.exports', ["module.exports = { basePath: '/depot' }"], true],
    ['a constant', ["const config = { basePath: '/depot' }", 'export default config'], true],
    ['a function', ["export default function config() { return { basePath: '/depot' } }"], true],
    [
      'a config that goes through plugins',
      [
        "import withDocs from 'docs'",
        "import { withErrors } from 'errors'",
        "const config = { basePath: '/depot' }",
        "const all = withErrors(withDocs({ basePath: '/assets' })(config), { basePath: '/errors' })",
        'export default all'
      ],
      true
    ],
    ['an object that is not the config', ["const options = { basePath: '/depot' }", 'export default {}'], false],
    ['an option inside the config', ["export default { images: { basePath: '/depot' } }"], false]
  ])('reads the basePath of %s', (_name, config, isRead) => {
    const graph = graphOfPage(['<a href="/depot/login">With</a>', '<a href="/login">Without</a>'], { 'next.config.js': config })
    expect(linksOf(graph)).toEqual([`/ -> /login "${isRead ? 'With' : 'Without'}"`])
  })

  it('is not needed for a public file behind the basePath', () => {
    const jsx = ['<a href="/depot/files/manual">With</a>', '<Link href="/files/manual">Link</Link>', '<a href="/files/manual">Without</a>']
    const graph = graphOfPage(jsx, { 'public/files/manual': [], 'next.config.ts': ["export default { basePath: '/depot' }"] })
    expect(linksOf(graph)).toEqual([])
    // The last one is not found when the app runs.
    expect(noPage(graph)).toEqual(['/ /files/manual'])
    expect(graph.linkGaps?.noPage.map(({ label }) => label)).toEqual(['Without'])
  })

  it('can be in a pages folder', () => {
    const graph = graphOf({
      'pages/index.tsx': [
        LINK,
        "import Router from 'next/router'",
        'export default function Home() {',
        '  return <><Link href="/bikes/1">Bike</Link><button onClick={() => Router.push("/about")}>About</button></>',
        '}'
      ],
      'pages/_app.tsx': [LINK, 'export default function App() { return <Link href="/bikes">Bikes</Link> }'],
      'pages/about.tsx': [],
      'pages/bikes/index.tsx': [],
      'pages/bikes/[id].tsx': [],
      'pages/404.tsx': [],
      'pages/team.tsx': []
    })
    expect(linksOf(graph).sort()).toEqual([
      '/ -> /about "About"',
      '/ -> /bikes/[id] "Bike"',
      'layout:pages/_app.tsx -> /bikes "Bikes"'
    ])
    expect(graph.linkGaps?.withoutLink).toEqual(['route:/team'])
  })
})

describe('the pages that a link belongs to', () => {
  const cards = [
    LINK,
    'export function BikeCard() { return <Link href="/bikes">Bikes</Link> }',
    'export function LoginCard() { return <Link href="/login">Sign in</Link> }'
  ]
  const show = (name: string): string[] => [
    "import { BikeCard, LoginCard } from '@/components'",
    `export default function Page() { return <main><${name} /></main> }`
  ]

  it('are all that show the component, and not the ones that show another one of the same file', () => {
    const graph = graphOf({
      ...pages('bikes', 'login'),
      'components/index.ts': ["export * from './cards'"],
      'components/cards.tsx': cards,
      'app/a/page.tsx': show('BikeCard'),
      'app/b/page.tsx': show('BikeCard'),
      'app/c/page.tsx': show('LoginCard')
    })
    expect(linksOf(graph)).toEqual(['/a -> /bikes "Bikes"', '/b -> /bikes "Bikes"', '/c -> /login "Sign in"'])
    expect(graph.linkGaps?.withoutLink).toEqual(['route:/a', 'route:/b', 'route:/c'])
  })

  it('are found through memo, lazy loading and a component around the page', () => {
    const graph = graphOf({
      ...pages('bikes', 'login'),
      'components/cards.tsx': [...cards, 'export default BikeCard'],
      'app/page.tsx': [
        "import dynamic from 'next/dynamic'",
        "import { memo } from 'react'",
        "import { withTheme } from 'some-ui'",
        "const Bikes = dynamic(() => import('@/components/cards'))",
        "const Login = memo(dynamic(() => import('@/components/cards').then((file) => file.LoginCard)))",
        'function Page() { return <><Bikes /><Login /></> }',
        'export default withTheme(Page)'
      ]
    })
    expect(linksOf(graph)).toEqual(['/ -> /bikes "Bikes"', '/ -> /login "Sign in"'])
  })

  it('have what a component of the project gets as an address, with the line that gives it', () => {
    const graph = graphOfPage(
      ['<TextLink href="/bikes">Bikes</TextLink>', '<TextLink href="/login">Sign in</TextLink>'],
      { 'components/TextLink.tsx': [LINK, 'export function TextLink({ children, ...rest }) { return <Link {...rest}>{children}</Link> }'] },
      ["import { TextLink } from '@/components/TextLink'"]
    )
    expect(linksOf(graph)).toEqual(['/ -> /bikes "Bikes"', '/ -> /login "Sign in"'])
    expect(graph.edges.flatMap(({ link }) => (link ? [link.line] : []))).toEqual([5, 6])
  })

  it('are the ones whose components use a server action that redirects', () => {
    const graph = graphOf({
      ...pages('bikes', 'other'),
      'app/actions.ts': [
        "'use server'",
        "import { redirect } from 'next/navigation'",
        'export async function save() { await store(); redirect("/bikes") }',
        'export async function check() {}'
      ],
      'app/page.tsx': [
        "import { useActionState } from 'react'",
        "import { save } from './actions'",
        'export default function Page() {',
        '  const [state, action] = useActionState(save, null)',
        '  return <form action={action}><button>Save</button></form>',
        '}'
      ],
      'app/other/page.tsx': [
        "import { check } from '../actions'",
        'export default function Page() { return <form action={check}><button>Check</button></form> }'
      ]
    })
    expect(linksOf(graph)).toEqual(['/ ..> /bikes "after saving"'])
  })

  it('do not get the links of their layout', () => {
    const graph = graphOf({
      ...pages('bikes', 'login'),
      'app/layout.tsx': [LINK, 'export default function Layout({ children }) { return <><Link href="/bikes">Bikes</Link>{children}</> }']
    })
    expect(linksOf(graph)).toEqual(['layout:app/layout.tsx -> /bikes "Bikes"'])
    expect(graph.linkGaps?.withoutLink).toEqual(['route:/login'])
  })

  it('come to an end when components show each other', () => {
    const tree = [
      LINK,
      'export function Tree({ path }) { return <><Link href="/bikes">Bikes</Link><Tree path={`${path}/a`} /><Branch /></> }',
      'function Branch() { return <Tree path="" /> }'
    ]
    const top = ["import { Tree } from '@/components/Tree'"]
    expect(linksOfPage(['<Tree path="/" />'], { 'components/Tree.tsx': tree }, top)).toEqual(['/ -> /bikes "Bikes"'])
  })

  it('are found when a function goes through a great many components', () => {
    // Without a limit, each of the more than a million ways through these components would be read.
    const count = 40
    const files = Object.fromEntries(
      Array.from({ length: count }, (_, index): [string, string[]] => {
        const next = [index + 1, index + 2].filter((item) => item < count)
        return [
          `components/C${index}.tsx`,
          [
            LINK,
            ...next.map((item) => `import { C${item} } from './C${item}'`),
            `export function C${index}({ onGo }) { return <>`,
            ...next.map((item) => `<C${item} onGo={() => onGo()} />`),
            index === count - 1 ? '<Link href="/bikes">Bikes</Link>' : '',
            '</> }'
          ]
        ]
      })
    )
    const top = ["import { C0 } from '@/components/C0'"]
    expect(linksOfPage(['<C0 onGo={() => {}} />'], files, top)).toEqual(['/ -> /bikes "Bikes"'])
  })
})

describe('the label of a link', () => {
  it.each([
    ['its text', '<Link href="/bikes"><Plus /> <b>All</b> bikes &amp; more</Link>', 'All bikes & more'],
    ['aria-label', '<Link href="/bikes" aria-label="All bikes"><Icon /></Link>', 'All bikes'],
    ['title', '<Link href="/bikes" title="All bikes"><Icon /></Link>', 'All bikes'],
    ['the alt of its image', '<Link href="/bikes"><img src="/a.png" alt="All bikes" /></Link>', 'All bikes'],
    ['the name instead of a loaded text', '<Link href="/bikes" aria-label="All bikes">{name}</Link>', 'All bikes']
  ])('is %s', (_name, jsx, label) => {
    expect(linksOfPage([jsx], {}, ["import { Icon, Plus } from 'icons'"])).toEqual([`/ -> /bikes ${JSON.stringify(label)}`])
  })

  it.each([
    ['a loaded text', '<Link href="/bikes">{name}</Link>'],
    ['a text with a loaded part', '<Link href="/bikes">Bike {name}</Link>'],
    ['a text that changes', '<Link href="/bikes">{id ? "More" : "Less"}</Link>'],
    ['only an icon', '<Link href="/bikes"><Icon /></Link>'],
    ['an image without alt', '<Link href="/bikes"><img src="/a.png" /></Link>'],
    ['a list item that is not repeated', '<ul><li><Link href="/bikes">{name}</Link></li></ul>'],
    ['a repeated box', '{items.map((item) => <div><Link href="/bikes">{item.name}</Link></div>)}'],
    ['a box in a repeated list item', '{items.map((item) => <li><div><Link href="/bikes">{item.name}</Link></div></li>)}'],
    ['a cell of a repeated table row', '{items.map((item) => <tr><td><Link href="/bikes">{item.name}</Link></td></tr>)}'],
    ['a component that only is called like a row', '{items.map((item) => <Row><Link href="/bikes">{item.name}</Link></Row>)}']
  ])('is missing for %s', (_name, jsx) => {
    const graph = graphOfPage([jsx], {}, ["import { Icon, Row } from 'some-ui'"])
    expect(linksOf(graph)).toEqual(['/ -> /bikes ""'])
    expect(graph.edges.find(({ link }) => link)?.link?.labelFrom).toBe('none')
  })

  it.each([
    ['in a repeated list item', '{items.map((item) => <li key={item.id}><Link href="/bikes">{item.name}</Link></li>)}'],
    ['around a repeated table row', '{items.map((item) => <Link href="/bikes" legacyBehavior><tr><td>{item.name}</td></tr></Link>)}'],
    ['in a component that is repeated', '{items.map((item) => <Item key={item.id} item={item} />)}'],
    ['behind a condition', '{items.map((item) => { return item.on && <li>{item.a ? <Link href="/bikes">{item.name}</Link> : null}</li> })}']
  ])('is a row %s', (_name, jsx) => {
    const top = ['function Item({ item }) { return <li><Link href="/bikes">{item.name}</Link></li> }']
    const graph = graphOfPage([jsx], {}, top)
    expect(linksOf(graph)).toEqual(['/ -> /bikes "a row"'])
    expect(graph.edges.find(({ link }) => link)?.link?.labelFrom).toBe('row')
  })

  /** A page that opens `/bikes` with the router. */
  const withRouter = (...jsx: string[]): string[] =>
    linksOf(
      graphOf({
        ...pages('bikes'),
        'components/ui.tsx': [
          'export function Button({ busy, children, ...rest }) { return <button {...rest}>{busy ? "Wait" : children}</button> }',
          'export function Confirm({ onConfirm }) { return <button onClick={() => onConfirm()}>Delete</button> }'
        ],
        'app/page.tsx': [
          ROUTER,
          "import { Button, Confirm } from '@/components/ui'",
          'export default function Page({ items }) {',
          '  const router = useRouter()',
          '  const open = async () => { await save(); router.push("/bikes") }',
          '  return <>',
          ...jsx,
          '  </>',
          '}'
        ]
      })
    )

  it.each([
    ['the text of the button', '<button onClick={open}>Open</button>', 'Open'],
    ['the text of a component that is a button', '<Button onClick={open}>Open</Button>', 'Open'],
    ['the button inside a component', '<Confirm onConfirm={open} />', 'Delete'],
    ['the only button of the form', '<form onSubmit={open}><button type="button">Help</button><button>Send</button></form>', 'Send'],
    ['a row that is clicked', '{items.map((item) => <tr onClick={open}><td>{item.name}</td></tr>)}', 'a row'],
    ['nothing for one of two buttons of a form', '<form onSubmit={open}><button>Save</button><button>Send</button></form>', ''],
    ['nothing for a field', '<select onChange={open}><option>One</option></select>', '']
  ])('is, for the router, %s', (_name, jsx, label) => {
    expect(withRouter(jsx)).toEqual([`/ -> /bikes ${JSON.stringify(label)}`])
  })

  /** A page with a server action. */
  const withAction = (body: string, jsx: string): string[] =>
    linksOf(
      graphOf({
        ...pages('bikes', 'login'),
        'app/page.tsx': [
          "import { redirect } from 'next/navigation'",
          'async function finish() { redirect("/bikes") }',
          `async function save() { 'use server'; ${body} }`,
          `export default function Page() { return ${jsx} }`
        ]
      })
    )

  it('is after saving for a redirect in the submit action of a form', () => {
    const body = 'await store(); redirect("/bikes")'
    expect(withAction(body, '<form action={save}><button>Save</button></form>')).toEqual(['/ ..> /bikes "after saving"'])
    expect(withAction(body, '<form action={save.bind(null, 1)} />')).toEqual(['/ ..> /bikes "after saving"'])
    expect(withAction(body, '<form><button formAction={save}>Save</button></form>')).toEqual(['/ ..> /bikes "after saving"'])
  })

  it('is missing for every other redirect', () => {
    const form = '<form action={save}><button>Save</button></form>'
    expect(withAction('redirect("/bikes")', '<button onClick={() => save()}>Go</button>')).toEqual(['/ ..> /bikes ""'])
    expect(withAction('await store(); await finish()', form)).toEqual(['/ ..> /bikes ""'])
    // Nothing is saved yet when a check sends the visitor away.
    expect(withAction('if (!user) { redirect("/login") } await store(); redirect("/bikes")', form)).toEqual([
      '/ ..> /login ""',
      '/ ..> /bikes "after saving"'
    ])
  })

  it.each([
    ['the check comes first', 'if (!user) { redirect("/login") } else { await store(); redirect("/bikes") }', ['""', '"after saving"']],
    ['the check comes last', 'if (user) { await store(); redirect("/login") } else redirect("/bikes")', ['"after saving"', '""']],
    [
      'both branches save',
      'if (isNew) { await add(); redirect("/login") } else { await store(); redirect("/bikes") }',
      ['"after saving"', '"after saving"']
    ]
  ])('is after saving only in the branch that saves when %s', (_name, body, [login, bikes]) => {
    expect(withAction(body, '<form action={save}><button>Save</button></form>')).toEqual([
      `/ ..> /login ${login}`,
      `/ ..> /bikes ${bikes}`
    ])
  })
})

describe('the redirects of a route handler', () => {
  /** A route handler with this code. */
  const withHandler = (body: string[], request = 'request'): Graph =>
    graphOf({
      ...pages('pricing', 'dashboard'),
      'app/api/checkout/route.ts': [
        "import { NextResponse } from 'next/server'",
        `export async function GET(${request}) {`,
        ...body,
        '}'
      ]
    })

  it('are read with the address of the request', () => {
    const graph = withHandler([
      '  if (!request.nextUrl.searchParams.get("id")) return NextResponse.redirect(new URL("/pricing", request.url))',
      '  try {',
      '    return NextResponse.redirect(new URL("/dashboard", request.url))',
      '  } catch {',
      '    return NextResponse.redirect(new URL("/error", request.url))',
      '  }'
    ])
    expect(linksOf(graph)).toEqual([
      'endpoint:/api/checkout ..> /pricing ""',
      'endpoint:/api/checkout ..> /dashboard ""'
    ])
    expect(noPage(graph)).toEqual(['endpoint:/api/checkout /error'])
    expect(unreadable(graph)).toEqual([])
  })

  it.each([
    ['nextUrl as the base', 'return NextResponse.redirect(new URL("/pricing", request.nextUrl))'],
    ['the origin of nextUrl', 'return NextResponse.redirect(new URL("/pricing", request.nextUrl.origin))'],
    ['a copy of nextUrl', 'const url = request.nextUrl.clone(); url.pathname = "/pricing"; return NextResponse.redirect(url)'],
    ['a changed URL', 'const url = new URL(request.url); url.pathname = "/pricing"; return NextResponse.redirect(url)'],
    ['a copy that can change', 'let url = request.nextUrl.clone(); url.pathname = "/pricing"; return NextResponse.redirect(url)'],
    ['a change before that ends the code', 'const url = new URL("/pricing", request.url); if (id) { url.pathname = "/x"; return } return NextResponse.redirect(url)'],
    ['another variable with the same name', 'const url = new URL("/pricing", request.url); { const url = new URL("/dashboard", request.url); url.pathname = "/x" } return NextResponse.redirect(url)'],
    ['the same name in a loop', 'const url = new URL("/pricing", request.url); for (const id of ids) { const url = new URL(id); url.pathname = id } return NextResponse.redirect(url)'],
    ['the same name around it', 'const url = new URL("/dashboard", request.url); { const url = new URL("/pricing", request.url); return NextResponse.redirect(url) }'],
    ['Response', 'return Response.redirect(new URL("/pricing", request.url))']
  ])('are read with %s', (_name, body) => {
    const graph = withHandler([body])
    expect(linksOf(graph)).toEqual(['endpoint:/api/checkout ..> /pricing ""'])
    expect(unreadable(graph)).toEqual([])
  })

  it('lead to both pages when a condition changes the address', () => {
    const graph = withHandler([
      'const url = new URL("/dashboard", request.url); if (!user) url.pathname = "/pricing"; return NextResponse.redirect(url)'
    ])
    expect(linksOf(graph).sort()).toEqual([
      'endpoint:/api/checkout ..> /dashboard ""',
      'endpoint:/api/checkout ..> /pricing ""'
    ])
    expect(unreadable(graph)).toEqual([])
  })

  it.each(['incoming, { params }', 'incoming, request'])('are read with another name for the request in (%s)', (names) => {
    const graph = withHandler(['return NextResponse.redirect(new URL("/pricing", incoming.url))'], names)
    expect(linksOf(graph)).toEqual(['endpoint:/api/checkout ..> /pricing ""'])
  })

  it.each([
    ['a fixed base', 'return NextResponse.redirect(new URL("/pricing", "https://example.com"))'],
    ['a base from outside', 'return NextResponse.redirect(new URL("/pricing", process.env.SHOP_URL))'],
    ['a base that leaves the website', 'return NextResponse.redirect(new URL("/pricing", new URL("https://example.com", request.url)))'],
    ['a base that can leave it', 'return NextResponse.redirect(new URL("/pricing", new URL(process.env.SHOP_URL, request.url)))'],
    ['a new path', 'const url = new URL("https://example.com"); url.pathname = "/pricing"; return NextResponse.redirect(url)'],
    ['a new path on a changing URL', 'let url = new URL(process.env.SHOP_URL); url.pathname = "/pricing"; return NextResponse.redirect(url)'],
    ['a new host', 'const url = new URL(request.url); url.hostname = "example.com"; url.pathname = "/pricing"; return NextResponse.redirect(url)'],
    ['a change in a loop', 'const url = new URL("/pricing", request.url); for (const id of ids) { url.pathname = id } return NextResponse.redirect(url)']
  ])('stay unknown for another website with %s', (_name, body) => {
    const graph = withHandler([body])
    expect(linksOf(graph)).toEqual([])
    expect(noPage(graph)).toEqual([])
    expect(unreadable(graph)).toEqual(['endpoint:/api/checkout app/api/checkout/route.ts:3'])
  })
})
