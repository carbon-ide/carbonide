import { describe, expect, it } from 'vitest'
import { isGraph, type Graph } from '../../../shared/graph'
import { assemble } from './assemble'

const TSCONFIG = JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } })
const LINK = "import Link from 'next/link'"
const REDIRECT = "import { redirect } from 'next/navigation'"
const ANSWER = "import { NextResponse } from 'next/server'"

/** The graph of files that are given as lines of code. An empty list is a page without links. */
function graphOf(files: Record<string, string[]>): Graph {
  const sources = Object.entries(files).map(([path, lines]): [string, string] => [
    path,
    lines.length > 0 ? lines.join('\n') : 'export default function Page() { return null }'
  ])
  const graph = assemble(Object.keys(files), sources, TSCONFIG)
  expect(isGraph(graph)).toBe(true)
  return graph
}

function pages(...dirs: string[]): Record<string, string[]> {
  return Object.fromEntries(dirs.map((dir) => [dir ? `app/${dir}/page.tsx` : 'app/page.tsx', []]))
}

/** A page or layout with links. */
const linking = (...to: string[]): string[] => [
  LINK,
  `export default function Part({ children }) { return <>${to.map((href) => `<Link href="${href}">Go</Link>`).join('')}{children}</> }`
]

const short = (id: string): string => id.replace(/^route:/, '')

/** Each area as `(name) needed -> /login: pages at file:line`. */
const areasOf = (graph: Graph): string[] =>
  (graph.pageFlow?.areas ?? []).map(
    ({ name, signInNeeded, to, pages: inside, checks }) =>
      `${name} ${signInNeeded ? 'needed' : 'may'} -> ${short(to)}: ${inside.map(short).join(' ')} at ${checks
        .map(({ file, line }) => `${file}:${line}`)
        .join(' ')}`
  )
const menusOf = (graph: Graph): string[] =>
  (graph.pageFlow?.menus ?? []).map(({ layout, name, pages: to }) => `${layout} ${name}: ${to.map(short).join(' ')}`)
const distancesOf = (graph: Graph): string[] =>
  (graph.pageFlow?.distances ?? []).map(({ clicks, path }) => `${clicks} ${path.map(short).join(' > ')}`)
/** Each automatic redirect with who it is for. */
const redirectsOf = (graph: Graph): string[] =>
  graph.edges.flatMap(({ from, to, link }) =>
    link?.automatic ? [`${short(from)} -> ${short(to)}${link.condition ? ` ${link.condition}` : ''}`] : []
  )
const unreadable = (graph: Graph): string[] =>
  (graph.linkGaps?.unreadable ?? []).map(({ from, file, line }) => `${from} ${file}:${line}`)

/** What a layout with this code does with the page `/bikes`. */
function withLayout(body: string[], files: Record<string, string[]> = {}, top: string[] = []): Graph {
  return graphOf({
    ...pages('', 'login', '(app)/bikes'),
    'app/(app)/layout.tsx': [
      REDIRECT,
      ...top,
      'export default async function Layout({ children, params }) {',
      ...body,
      '  return children',
      '}'
    ],
    ...files
  })
}

describe('the sign-in rule', () => {
  it.each([
    ['a user', 'const user = await getUser(); if (!user) redirect("/login")'],
    ['a session by another name', 'const me = await getSession(); if (!me) redirect("/login")'],
    ['the user of a session', 'const session = await auth(); if (!session?.user) redirect("/login")'],
    ['the user of a session by its key', 'const session = await auth(); const user = session["user"]; if (!user) redirect("/login")'],
    ['a session or its user', 'const session = await auth(); if (!session || !session.user) redirect("/login")'],
    ['an answer with data', 'const { data, error } = await api.auth.getUser(); if (error || !data?.user) redirect("/login")'],
    ['a user id', 'const { userId } = await auth(); if (!userId) redirect("/login")'],
    ['a comparison with null', 'const user = await getUser(); if (user === null) redirect("/login")'],
    ['a name for being signed in', 'const { isSignedIn } = await auth(); if (!isSignedIn) redirect("/login")'],
    ['a constant with the condition', 'const isAllowed = Boolean(await getUser()); if (!isAllowed) redirect("/login")'],
    ['a status', 'const { status } = useSession(); if (status === "unauthenticated") redirect("/login")'],
    ['a cookie', 'if (!(await cookies()).get("depot-session")) redirect("/login")'],
    ['an answer that is still loading', 'const { user, isLoading } = useUser(); if (!isLoading && !user) redirect("/login")'],
    ['what is left after the others go on', 'const user = await getUser(); if (user) return children; redirect("/login")'],
    ['the else of a present user', 'const user = await getUser(); if (user) { log() } else { redirect("/login") }'],
    ['one of several answers', 'const [user, bikes] = await Promise.all([getUser(), getBikes()]); if (!user) redirect("/login")'],
    ['the answer of a hook in a pattern', 'const [user] = useAuthState(auth); if (!user) redirect("/login")'],
    ['the answer of a hook in a constant', 'const state = useAuthState(auth); const [user] = state; if (!user) redirect("/login")'],
    [
      'a session with options in the same file',
      'const authOptions = { providers: [GitHub({ clientId: process.env.GITHUB_ID })] }; const session = await getServerSession(authOptions); if (!session) redirect("/login")'
    ],
    // Each `.user` once led back to the whole call, which took minutes.
    [
      'a user that is made from many parts of an answer',
      `const data = await load(); const user = toUser({ ${['role', 'plan', 'theme', 'locale', 'avatar', 'team', 'color', 'size']
        .map((part) => `${part}: data.user.${part}`)
        .join(', ')} }); if (!user) redirect("/login")`
    ]
  ])('is clear for %s', (_name, body) => {
    const graph = withLayout([body])
    expect(areasOf(graph)).toEqual(['(app) needed -> /login: /bikes at app/(app)/layout.tsx:3'])
    expect(redirectsOf(graph)).toEqual(['layout:app/(app)/layout.tsx -> /login signed-out'])
  })

  it.each([
    ['no condition', 'redirect("/login")'],
    ['another condition', 'if (!(await isOpen())) redirect("/login")'],
    ['a right of the user', 'const user = await getUser(); if (!user.isAdmin) redirect("/login")'],
    ['a missing user or right', 'const user = await getUser(); if (!user || !user.isAdmin) redirect("/login")'],
    ['a missing user in some cases', 'const user = await getUser(); if (!user && isClosed) redirect("/login")'],
    ['a present user', 'const user = await getUser(); if (user) redirect("/login")'],
    ['some other user', 'const { id } = await params; const user = await getUser(id); if (!user) redirect("/login")'],
    ['some other user by options', 'const options = { id: params.id }; const user = await getUser(options); if (!user) redirect("/login")'],
    [
      'some other user by a call in options',
      'const options = { where: eq(users.slug, params.slug) }; const user = await getUser(options); if (!user) redirect("/login")'
    ],
    ['a user from the database', 'const user = await db.user.findFirst(); if (!user) redirect("/login")'],
    ['the first row of a query', 'const rows = await load(); const user = rows[0]; if (!user) redirect("/login")'],
    ['the first row of a query in a pattern', 'const [user] = await loadUsers(); if (!user) redirect("/login")'],
    ['the first row of an answer', 'const { data } = await load(); const user = data[0]; if (!user) redirect("/login")'],
    ['the first row of a constant in a pattern', 'const result = await load(); const [user] = result; if (!user) redirect("/login")'],
    ['the first row of an answer in a pattern', 'const { data } = await load(); const [user] = data; if (!user) redirect("/login")'],
    ['the first row of a method called all', 'const [user] = await User.all(); if (!user) redirect("/login")'],
    ['a row of a tagged query', 'const [user] = await sql`select * from users`; if (!user) redirect("/login")'],
    ['names that lead back to each other', 'const user = session; const session = user; if (!user) redirect("/login")'],
    ['the user of something else', 'const post = await getPost(); if (!post.user) redirect("/login")'],
    ['another cookie', 'if (!(await cookies()).get("theme")) redirect("/login")'],
    ['a name that only has user in it', 'const userCount = await count(); if (!userCount) redirect("/login")'],
    ['pages that can be left out before', 'if (await isPublic()) return children; const user = await getUser(); if (!user) redirect("/login")'],
    ['an error that is caught', 'try { await load() } catch { redirect("/login") }']
  ])('is unclear for %s', (_name, body) => {
    const graph = withLayout([body])
    expect(areasOf(graph)).toEqual(['(app) may -> /login: /bikes at app/(app)/layout.tsx:3'])
    expect(redirectsOf(graph).filter((text) => text.endsWith('signed-out'))).toEqual([])
  })

  it('follows a check through another function, to the line of its redirect', () => {
    const graph = withLayout(
      ['  await requireStaff()'],
      {
        'lib/session.ts': [
          REDIRECT,
          'export async function requireStaff() {',
          '  const user = await getUser()',
          '  if (!user) {',
          '    redirect("/login")',
          '  }',
          '  return user',
          '}'
        ]
      },
      ["import { requireStaff } from '@/lib/session'"]
    )
    expect(areasOf(graph)).toEqual(['(app) needed -> /login: /bikes at lib/session.ts:5'])
  })

  it('does not trust the name of a function whose code checks something else', () => {
    const graph = withLayout(
      ['  await requireUser()'],
      { 'lib/session.ts': [REDIRECT, 'export async function requireUser() { if (await isClosed()) redirect("/login") }'] },
      ["import { requireUser } from '@/lib/session'"]
    )
    expect(areasOf(graph)).toEqual(['(app) may -> /login: /bikes at lib/session.ts:2'])
  })

  it.each([
    ['always redirects', 'function leave() { redirect("/login") }', true],
    ['is an arrow with only a redirect', 'const leave = () => redirect("/login")', true],
    ['can go back before', 'function leave() { if (isGuest()) return; redirect("/login") }', false],
    ['can go back from a block before', 'function leave() { try { return load() } catch {} redirect("/login") }', false],
    ['only makes an answer', 'function leave() { return NextResponse.redirect(new URL("/login", base)) }', false]
  ])('knows who is left after a function that %s', (_name, leave, isLeft) => {
    const graph = graphOf({
      ...pages('login', 'start', '(app)/bikes'),
      'app/(app)/layout.tsx': [
        REDIRECT,
        ANSWER,
        leave,
        'export default async function Layout({ children }) {',
        '  const user = await getUser()',
        '  if (!user) leave()',
        '  redirect("/start")',
        '}'
      ]
    })
    expect(redirectsOf(graph).at(-1)).toBe(`layout:app/(app)/layout.tsx -> /start${isLeft ? ' signed-in' : ''}`)
  })

  it('reads a component that sends visitors away after the page is shown', () => {
    const guard = [
      "import { useEffect } from 'react'",
      "import { useRouter } from 'next/navigation'",
      'export function Guard({ children }) {',
      '  const router = useRouter()',
      '  const { user, loading } = useAuth()',
      '  useEffect(() => { if (loading) return; if (!user) router.replace("/login") }, [user])',
      '  return children',
      '}'
    ]
    const graph = graphOf({
      ...pages('login', '(app)/bikes'),
      'components/Guard.tsx': guard,
      'app/(app)/layout.tsx': [
        "import { Guard } from '@/components/Guard'",
        'export default function Layout({ children }) { return <Guard>{children}</Guard> }'
      ]
    })
    expect(areasOf(graph)).toEqual(['(app) needed -> /login: /bikes at components/Guard.tsx:6'])
  })
})

describe('a sign-in area', () => {
  const check = 'const user = await getUser(); if (!user) redirect("/login")'
  const layout = (...body: string[]): string[] => [REDIRECT, 'export default async function Layout({ children }) {', ...body, 'return children }']

  it('is not made by a sign-out button of the layout', () => {
    const graph = withLayout([
      '  async function leave() { "use server"; await clear(); redirect("/login") }',
      '  return <form action={leave}><button>Sign out</button>{children}</form>'
    ])
    expect(areasOf(graph)).toEqual([])
    // Someone has to click first, so it is one click away.
    expect(distancesOf(graph)).toEqual(['0 /'])
  })

  it('goes on in nested layouts, and two groups stay apart', () => {
    const graph = graphOf({
      ...pages('', 'login', 'start', '(app)/bikes', '(app)/bikes/new', '(office)/reports'),
      'app/(app)/layout.tsx': layout(check),
      'app/(app)/bikes/new/layout.tsx': layout(check, 'if (!user.ready) redirect("/start")'),
      'app/(office)/layout.tsx': layout(check)
    })
    expect(areasOf(graph)).toEqual([
      '(app) needed -> /login: /bikes /bikes/new at app/(app)/layout.tsx:3 app/(app)/bikes/new/layout.tsx:3',
      '(office) needed -> /login: /reports at app/(office)/layout.tsx:3',
      'new may -> /start: /bikes/new at app/(app)/bikes/new/layout.tsx:4'
    ])
  })

  it('has no name when its pages share no folder, and leaves out the page where visitors are sent', () => {
    const graph = graphOf({ ...pages('bikes', 'login', 'riders'), 'app/layout.tsx': layout(check) })
    expect(areasOf(graph)).toEqual(['null needed -> /login: /bikes /riders at app/layout.tsx:3'])
  })

  it('gets no name from a layout whose check is unclear', () => {
    const graph = graphOf({
      ...pages('login', '(app)/bikes', '(app)/riders'),
      'app/layout.tsx': layout('if (await isClosed()) redirect("/login")'),
      'app/(app)/layout.tsx': layout(check)
    })
    expect(areasOf(graph)).toEqual(['(app) needed -> /login: /bikes /riders at app/(app)/layout.tsx:3'])
  })

  it('can be in the pages folder', () => {
    const graph = graphOf({
      'pages/index.tsx': [],
      'pages/login.tsx': [],
      'pages/bikes.tsx': [
        'export async function getServerSideProps({ req }) {',
        '  const session = await getServerSession(req)',
        '  if (!session) return { redirect: { destination: "/login", permanent: false } }',
        '  return { props: {} }',
        '}',
        'export default function Page() { return null }'
      ]
    })
    expect(redirectsOf(graph)).toEqual(['/bikes -> /login signed-out'])
  })

  it('is not needed for a redirect of the pages folder that an arrow gives back for everyone', () => {
    const graph = graphOf({
      'pages/login.tsx': [],
      'pages/bikes.tsx': [
        'export const getServerSideProps = async () => ({ redirect: { destination: "/login", permanent: false } })',
        'export default function Page() { return null }'
      ]
    })
    expect(redirectsOf(graph)).toEqual(['/bikes -> /login'])
  })
})

describe('middleware and proxy', () => {
  const all = pages('', 'login', 'bikes', 'bikes/[id]', 'riders')
  const proxy = (body: string[], config: string[] = []): Graph =>
    graphOf({ ...all, 'proxy.ts': [ANSWER, 'export function proxy(request) {', ...body, '}', ...config] })
  const toLogin = 'return NextResponse.redirect(new URL("/login", request.url))'
  const noSession = `if (!request.cookies.has("session")) ${toLogin}`

  it.each([
    ['a path with everything below it', '"/bikes/:path*"', '/bikes /bikes/[id]'],
    ['a list', '["/bikes", "/riders"]', '/bikes /riders'],
    ['a path without a part', '"/bikes/:id"', '/bikes/[id]'],
    ['everything but some paths', '["/((?!login|_next/static|.*\\\\.png$).+)"]', '/bikes /bikes/[id] /riders'],
    ['an entry that leaves out prefetches', '[{ source: "/riders", missing: [{ type: "header", key: "next-router-prefetch" }] }]', '/riders']
  ])('count for the pages of a matcher with %s', (_name, matcher, covered) => {
    for (const name of ['matcher', '"matcher"']) {
      const graph = proxy([noSession], [`export const config = { ${name}: ${matcher} }`])
      expect(areasOf(graph)).toHaveLength(1)
      expect(areasOf(graph)[0]).toContain(`needed -> /login: ${covered} at proxy.ts:3`)
      expect(unreadable(graph)).toEqual([])
    }
  })

  it.each([
    ['a value from outside', 'process.env.PATHS'],
    ['a pattern that is not valid', '"/bikes/("'],
    ['a pattern that could take very long', '"/((a+)+)"']
  ])('count for no page when the matcher has %s, and it is listed', (_name, matcher) => {
    const graph = proxy([noSession], ['export const config = {', `  matcher: ${matcher}`, '}'])
    expect(areasOf(graph)).toEqual([])
    expect(unreadable(graph)).toEqual(['middleware:proxy.ts proxy.ts:6'])
  })

  it.each([
    ['a query that has to be there', 'has: [{ type: "query", key: "a" }]'],
    ['a cookie that has to be missing', 'missing: [{ type: "cookie", key: "purpose" }]'],
    ['another value of a header', 'missing: [{ type: "header", key: "purpose", value: "preview" }]']
  ])('count for no page when an entry of the matcher has %s', (_name, condition) => {
    const graph = proxy([noSession], [`export const config = { matcher: [{ source: "/bikes", ${condition} }] }`])
    expect(areasOf(graph)).toEqual([])
  })

  it.each([
    ['a start', 'if (!request.nextUrl.pathname.startsWith("/bikes")) return NextResponse.next()', '/bikes /bikes/[id]'],
    ['a list', 'const { pathname } = request.nextUrl; if (["/", "/login"].includes(pathname)) return NextResponse.next()', '/bikes /bikes/[id] /riders'],
    ['a list of starts', 'if (["/login", "/riders"].some((path) => request.nextUrl.pathname.startsWith(path))) return', '/ /bikes /bikes/[id]'],
    ['a pattern', 'if (!/^\\/riders/.test(request.nextUrl.pathname)) return', '/riders']
  ])('count for the pages of a path check with %s', (_name, check, covered) => {
    const graph = proxy([`${check}`, noSession])
    expect(areasOf(graph)[0]).toContain(`needed -> /login: ${covered} at proxy.ts:4`)
    expect(unreadable(graph)).toEqual([])
  })

  it.each([
    ['a spread', '["/login", ...(process.env.BETA ? ["/bikes"] : [])].includes(path)'],
    ['a filter', '["/login", "/bikes"].filter((item) => isOpen(item)).map((item) => item).includes(path)']
  ])('do not count an entry of a list as there when %s can leave it out', (_name, check) => {
    const graph = proxy([`const path = request.nextUrl.pathname; if (${check}) return NextResponse.next()`, noSession])
    // For the other pages it is sure that the list does not have them.
    expect(areasOf(graph)).toEqual(['null needed -> /login: / /bikes/[id] /riders at proxy.ts:4'])
    expect(unreadable(graph)).toEqual(['middleware:proxy.ts proxy.ts:3'])
  })

  it('count for no page when a path check cannot be read, and it is listed', () => {
    const graph = proxy(['if (isPublic(request.nextUrl.pathname)) return', noSession])
    expect(areasOf(graph)).toEqual([])
    expect(unreadable(graph)).toEqual(['middleware:proxy.ts proxy.ts:3'])
  })

  const isAdmin = 'if (isAdmin(path) && !request.cookies.has("session"))'
  it.each([
    ['a changed copy', `const url = request.nextUrl.clone(); ${isAdmin.replace('path', 'url.pathname')} { url.pathname = "/login"; return NextResponse.redirect(url) }`],
    ['a changed request', `${isAdmin.replace('path', 'request.nextUrl.pathname')} { request.nextUrl.pathname = "/login"; return NextResponse.redirect(request.nextUrl) }`],
    ['the whole address', `${isAdmin.replace('path', 'request.url')} ${toLogin}`],
    ['the text of nextUrl', `${isAdmin.replace('path', 'request.nextUrl.href')} ${toLogin}`],
    ['a variable', `let path = request.nextUrl.pathname; ${isAdmin} ${toLogin}`],
    ['a callback', `const path = request.nextUrl.pathname; if (PATHS.some((item) => path.startsWith(item))) ${toLogin}`],
    ['a route matcher', `if (isPrivate(request)) ${toLogin}`]
  ])('count for no page when a path check with %s cannot be read, and it is listed', (_name, body) => {
    const graph = proxy(
      [body],
      ["import { createRouteMatcher } from '@clerk/nextjs/server'", 'const isPrivate = createRouteMatcher(["/bikes(.*)"])']
    )
    expect(areasOf(graph)).toEqual([])
    expect(unreadable(graph)).toEqual(['middleware:proxy.ts proxy.ts:3'])
  })

  const answer = 'const response = NextResponse.redirect(new URL("/login", request.url))'
  it.each([
    ['is given back', `${answer}; if (!request.cookies.has("session")) return response`, ['null needed']],
    ['is changed before', `${answer}; response.cookies.delete("a"); if (!request.cookies.has("session")) return response`, ['null needed']],
    ['is one of two answers', `${answer}; return request.cookies.has("session") ? NextResponse.next() : response`, ['null needed']],
    ['goes into a call', `${answer}; const last = withHeaders(response); return last`, ['null may']],
    ['is never used', `${answer}; return NextResponse.next()`, []]
  ])('count where an answer in a constant %s', (_name, body, kinds) => {
    const graph = proxy([body])
    expect(areasOf(graph)).toEqual(kinds.map((kind) => `${kind} -> /login: / /bikes /bikes/[id] /riders at proxy.ts:3`))
    expect(unreadable(graph)).toEqual([])
  })

  it.each([
    ['at once', 'return NextResponse.redirect(new URL(target(request), request.url))'],
    ['from a constant', 'const response = NextResponse.redirect(new URL(target(request), request.url)); return response']
  ])('read a redirect in the arguments of an answer that is given back %s', (_name, body) => {
    const graph = proxy(
      [body],
      [REDIRECT, 'function target(request) { if (!request.cookies.has("session")) redirect("/login"); return "/bikes" }']
    )
    expect(redirectsOf(graph)).toEqual(['middleware:proxy.ts -> /login signed-out', 'middleware:proxy.ts -> /bikes'])
  })

  it.each([
    [
      'both parts of a condition',
      'if (path === "/riders") { if (session) { return NextResponse.redirect(new URL("/", request.url)) } else { return NextResponse.next() } }'
    ],
    ['only its else part', 'if (path !== "/riders") { log() } else { return NextResponse.next() }']
  ])('do not read on for a page that %s always answers', (_name, check) => {
    const graph = proxy([
      `const path = request.nextUrl.pathname; const session = request.cookies.get("session"); ${check}`,
      `if (!session) ${toLogin}`
    ])
    expect(areasOf(graph)).toContain('null needed -> /login: / /bikes /bikes/[id] at proxy.ts:4')
    expect(unreadable(graph)).toEqual([])
  })

  it.each([
    ['the path', 'switch (request.nextUrl.pathname) { case "/old":', [], 1],
    ['the path in a case', 'switch (true) { case request.nextUrl.pathname.startsWith(OLD): return; default:', [], 1],
    ['something else', 'switch (request.method) { case "GET":', ['null may -> /login: / /bikes /bikes/[id] /riders at proxy.ts:3'], 0]
  ])('read a redirect in a switch over %s', (_name, start, areas, gaps) => {
    const graph = proxy([`${start} ${toLogin} }`])
    expect(areasOf(graph)).toEqual(areas)
    expect(unreadable(graph)).toEqual(Array(gaps).fill('middleware:proxy.ts proxy.ts:3'))
  })

  it.each([
    ['is known', 'path.startsWith("/bikes")', ['null may -> /login: / /riders at proxy.ts:4'], []],
    ['cannot be read', 'isPublic(path)', [], ['middleware:proxy.ts proxy.ts:4']]
  ])('stop in a case without braces after a path check that %s', (_name, check, areas, gaps) => {
    const graph = proxy([
      'const path = request.nextUrl.pathname; switch (request.cookies.get("role")?.value) { case "rider":',
      `if (${check}) return NextResponse.next(); ${toLogin} }`
    ])
    expect(areasOf(graph)).toEqual(areas)
    expect(unreadable(graph)).toEqual(gaps)
  })

  it('may send visitors away after a condition inside a path check lets some of them go on', () => {
    const graph = proxy([
      'if (request.nextUrl.pathname.startsWith("/bikes")) { if (request.nextUrl.searchParams.has("token")) return NextResponse.next() }',
      noSession
    ])
    expect(areasOf(graph)).toEqual([
      'null needed -> /login: / /riders at proxy.ts:4',
      'bikes may -> /login: /bikes /bikes/[id] at proxy.ts:4'
    ])
    expect(unreadable(graph)).toEqual([])
  })

  it.each([
    ['a nested condition', 'if (isOpen()) { if (request.headers.has("a")) return NextResponse.next() }'],
    ['the other part of a condition', 'if (isOpen()) { if (isNew()) return NextResponse.next() } else { throw new Error() }'],
    ['a loop', 'for (const name of NAMES) { if (request.headers.has(name)) return NextResponse.next() }'],
    ['a switch', 'switch (request.method) { case "POST": return NextResponse.next() }'],
    ['a try', 'try { if (await isOpen()) return NextResponse.next() } catch {}']
  ])('may send visitors away after %s lets some of them go on', (_name, body) => {
    const graph = proxy([body, noSession])
    expect(areasOf(graph)).toEqual(['null may -> /login: / /bikes /bikes/[id] /riders at proxy.ts:4'])
    expect(unreadable(graph)).toEqual([])
  })

  it.each([
    ['a nested condition', 'if (isOpen()) { if (isPublic(request.nextUrl.pathname)) return NextResponse.next() }'],
    ['a loop', 'for (const path of PUBLIC) { if (request.nextUrl.pathname === path) return NextResponse.next() }'],
    ['a switch', 'switch (request.nextUrl.pathname) { case "/riders": return NextResponse.next() }'],
    ['a try', 'try { if (isPublic(request.nextUrl.pathname)) return NextResponse.next() } catch {}']
  ])('count for no page after a path check in %s that cannot be read, and it is listed', (_name, body) => {
    const graph = proxy([body, noSession])
    expect(areasOf(graph)).toEqual([])
    expect(unreadable(graph)).toEqual(['middleware:proxy.ts proxy.ts:3'])
  })

  it.each([
    [
      'is known not to go back',
      'try { if (path === "/login") return NextResponse.next(); await refresh(request) } catch {}',
      ['null needed -> /login: / /bikes /bikes/[id] /riders at proxy.ts:4']
    ],
    [
      'only logs the path',
      'try { await verify(request); return NextResponse.next() } catch { console.error(path) }',
      ['null may -> /login: / /bikes /bikes/[id] /riders at proxy.ts:4']
    ],
    ['always goes back', 'try { return await answer(request) } catch { return NextResponse.next() }', []]
  ])('list no path check for a try that %s', (_name, body, areas) => {
    const graph = proxy([`const path = request.nextUrl.pathname; ${body}`, noSession])
    expect(areasOf(graph)).toEqual(areas)
    expect(unreadable(graph)).toEqual([])
  })

  it.each([
    ['a nested condition', 'if (isOpen()) { if (path.startsWith("/bikes") && !session.isAdmin) return NextResponse.next() }'],
    [
      'a constant with the nested condition',
      'const isLeft = path.startsWith("/bikes") && !session.isAdmin; if (isOpen()) { if (isLeft) return NextResponse.next() }'
    ],
    ['a condition', 'if (!(!path.startsWith("/bikes") || session.isAdmin)) return NextResponse.next()']
  ])('may send visitors away when only another part of %s is unknown', (_name, check) => {
    const graph = proxy([`const path = request.nextUrl.pathname; const session = load(); ${check}`, noSession])
    expect(areasOf(graph)).toEqual([
      'null needed -> /login: / /riders at proxy.ts:4',
      'bikes may -> /login: /bikes /bikes/[id] at proxy.ts:4'
    ])
    expect(unreadable(graph)).toEqual([])
  })

  it('may send visitors away for one of two reasons when the path check is known not to be met', () => {
    const graph = proxy([`if (request.nextUrl.pathname === "/old" || isBlocked(request)) ${toLogin}`])
    expect(areasOf(graph)).toEqual(['null may -> /login: / /bikes /bikes/[id] /riders at proxy.ts:3'])
    expect(unreadable(graph)).toEqual([])
  })

  it('do not take an address that is made from the request for a path check', () => {
    const graph = proxy([`const answer = await fetch(new URL("/api/me", request.url)); if (!answer.ok) ${toLogin}`])
    expect(areasOf(graph)).toEqual(['null may -> /login: / /bikes /bikes/[id] /riders at proxy.ts:3'])
    expect(unreadable(graph)).toEqual([])
  })

  it('read a function again when only one of its calls is behind a path check that cannot be read', () => {
    const graph = graphOf({
      ...all,
      'proxy.ts': [
        ANSWER,
        `function leave(request) { ${toLogin} }`,
        'export function proxy(request) {',
        '  if (!isAllowed(request.nextUrl.pathname)) return leave(request)',
        '  if (isBlocked(request)) return leave(request)',
        '}'
      ]
    })
    expect(areasOf(graph)).toEqual(['null may -> /login: / /bikes /bikes/[id] /riders at proxy.ts:2'])
    expect(unreadable(graph)).toEqual(['middleware:proxy.ts proxy.ts:4'])
  })

  it('are read with a changed address, one condition for all, and a function around them', () => {
    const graph = graphOf({
      ...all,
      'middleware.ts': [
        ANSWER,
        "import { auth } from '@/auth'",
        'export default auth(async (request) => {',
        '  const { data: { user } } = await client.auth.getUser()',
        '  if (!user && !request.nextUrl.pathname.startsWith("/login")) {',
        '    const url = request.nextUrl.clone()',
        '    url.pathname = "/login"',
        '    return NextResponse.redirect(url)',
        '  }',
        '})'
      ]
    })
    expect(areasOf(graph)).toEqual(['null needed -> /login: / /bikes /bikes/[id] /riders at middleware.ts:8'])
    expect(redirectsOf(graph)).toEqual(['middleware:middleware.ts -> /login signed-out'])
  })

  it('may send visitors away when their check is unclear', () => {
    const graph = proxy([`if (isBlocked(request)) ${toLogin}`], ['export const config = { matcher: "/riders" }'])
    expect(areasOf(graph)).toEqual(['riders may -> /login: /riders at proxy.ts:3'])
  })
})

describe('the menu of a layout', () => {
  const nav = '<Link href="/bikes">Bikes</Link><Link href="/riders">Riders</Link>'
  const withMenu = (jsx: string, top: string[] = [], files: Record<string, string[]> = {}): Graph =>
    graphOf({
      ...pages('', 'bikes', 'riders'),
      'app/layout.tsx': [LINK, ...top, `export default function Layout({ children }) { return <body>${jsx}{children}</body> }`],
      ...files
    })

  it.each([
    ['the component', '<AppSidebar />', [`function AppSidebar() { return <nav>${nav}</nav> }`]],
    ['the accessible name', `<nav aria-label="Sidebar">${nav}</nav>`, []],
    ['the element', `<aside>${nav}</aside>`, []],
    ['a component of a package', `<Sidebar>${nav}</Sidebar>`, ["import { Sidebar } from 'some-ui'"]]
  ])('is a sidebar by %s', (_name, jsx, top) => {
    expect(menusOf(withMenu(jsx, top))).toEqual(['layout:app/layout.tsx sidebar: /bikes /riders'])
  })

  it('is a sidebar by the file', () => {
    const files = { 'components/side-bar.tsx': [LINK, `export function Nav() { return <nav>${nav}</nav> }`] }
    expect(menusOf(withMenu('<Nav />', ["import { Nav } from '@/components/side-bar'"], files))).toEqual([
      'layout:app/layout.tsx sidebar: /bikes /riders'
    ])
  })

  it.each([
    ['a plain nav', `<nav>${nav}</nav>`],
    ['a part of a sidebar kit that stands around the page', `<SidebarProvider><SidebarInset>${nav}</SidebarInset></SidebarProvider>`]
  ])('is only a menu in %s', (_name, jsx) => {
    const top = ["import { SidebarInset, SidebarProvider } from 'some-ui'"]
    expect(menusOf(withMenu(jsx, top))).toEqual(['layout:app/layout.tsx menu in the layout: /bikes /riders'])
  })

  it('counts the same links in a sidebar and outside of it', () => {
    const jsx = '<nav>{links}</nav><aside>{links}<Link href="/">Start</Link></aside>'
    expect(menusOf(withMenu(jsx, [`const links = <>${nav}</>`]))).toEqual(['layout:app/layout.tsx sidebar: /bikes /riders /'])
  })

  it.each([
    ['a command palette', '<CommandPalette />', ['function CommandPalette() { const router = useRouter(); return <ul><li onClick={() => router.push("/riders")}>Riders</li></ul> }']],
    ['a button outside of the sidebar', '<Tour />', ['function Tour() { const router = useRouter(); return <button onClick={() => router.push("/riders")}>Go</button> }']],
    ['a dialog', '<HelpDialog />', ['function HelpDialog() { return <Link href="/riders">Riders</Link> }']],
    ['a dialog inside of the sidebar', '<aside><Dialog><Link href="/riders">Riders</Link></Dialog></aside>', ["import { Dialog } from 'some-ui'"]],
    ['breadcrumbs', '<nav aria-label="Breadcrumb"><Link href="/riders">Riders</Link></nav>', []]
  ])('has no links of %s, which still count as a way', (_name, jsx, top) => {
    const graph = withMenu(`<aside><Link href="/bikes">Bikes</Link></aside>${jsx}`, ["import { useRouter } from 'next/navigation'", ...top])
    expect(menusOf(graph)).toEqual(['layout:app/layout.tsx sidebar: /bikes'])
    expect(distancesOf(graph)).toContain('1 / > /riders')
  })

  it.each([
    ['a button of the sidebar', '<aside><button onClick={() => router.push("/bikes")}>Bikes</button></aside>', 'sidebar'],
    ['a sidebar that opens in a dialog', '<Dialog><Sidebar><Link href="/bikes">Bikes</Link></Sidebar></Dialog>', 'sidebar'],
    ['a provider of dialogs around it', '<DialogProvider><nav><Link href="/bikes">Bikes</Link></nav></DialogProvider>', 'menu in the layout']
  ])('has the links of %s', (_name, jsx, name) => {
    const graph = graphOf({
      ...pages('', 'bikes'),
      'app/layout.tsx': [
        LINK,
        "import { useRouter } from 'next/navigation'",
        "import { Dialog, DialogProvider, Sidebar } from 'some-ui'",
        `export default function Layout({ children }) { const router = useRouter(); return <body>${jsx}{children}</body> }`
      ]
    })
    expect(menusOf(graph)).toEqual([`layout:app/layout.tsx ${name}: /bikes`])
  })

  it('can be several, also nested, and is missing without links', () => {
    const graph = graphOf({
      ...pages('', 'bikes', 'bikes/new', 'riders'),
      'app/layout.tsx': linking('/bikes', '/riders'),
      'app/bikes/layout.tsx': [LINK, 'export default function Layout() { return <aside><Link href="/bikes/new">New</Link></aside> }'],
      'app/riders/layout.tsx': linking()
    })
    expect(menusOf(graph).sort()).toEqual([
      'layout:app/bikes/layout.tsx sidebar: /bikes/new',
      'layout:app/layout.tsx menu in the layout: /bikes /riders'
    ])
    expect(distancesOf(graph)).toEqual(['0 /', '1 / > /bikes', '1 / > /riders', '2 / > /bikes > /bikes/new'])
  })
})

describe('the redirects of the config', () => {
  it('are automatic, also for links to an address without a page', () => {
    const graph = graphOf({
      ...pages('bikes', 'bikes/[id]', 'old'),
      'app/page.tsx': linking('/cycles', '/old'),
      'next.config.ts': [
        'export default {',
        '  async redirects() {',
        '    return [',
        '      { source: "/cycles", destination: "/bikes", permanent: true },',
        '      { source: "/old", destination: "/bikes/1", permanent: true },',
        '      { source: process.env.OLD, destination: "/bikes", permanent: true }',
        '    ]',
        '  }',
        '}'
      ]
    })
    expect(redirectsOf(graph)).toEqual(['config:next.config.ts -> /bikes', 'config:next.config.ts -> /bikes/[id]'])
    expect(unreadable(graph)).toEqual(['config:next.config.ts next.config.ts:6'])
    expect(graph.linkGaps?.noPage).toEqual([])
    expect(distancesOf(graph)).toEqual(['0 /', '1 / > /bikes', '1 / > /old > /bikes/[id]', '1 / > /old'])
  })
})

describe('a redirect of the config', () => {
  const withRedirects = (entries: string[], files: Record<string, string[]>): Graph =>
    graphOf({
      ...files,
      'next.config.ts': [`export default { async redirects() { return [${entries.join(', ')}] } }`]
    })

  it.each([
    ['has', 'has: [{ type: "host", value: "app.example.com" }]'],
    ['missing', 'missing: [{ type: "cookie", key: "seen" }]']
  ])('moves no page for everyone with %s', (_name, condition) => {
    const graph = withRedirects([`{ source: "/", destination: "/bikes", ${condition} }`], pages('', 'bikes'))
    expect(redirectsOf(graph)).toEqual(['config:next.config.ts -> /bikes'])
    expect(distancesOf(graph)).toEqual(['0 /'])
  })

  const everywhere = '{ source: "/((?!closed).*)", destination: "/closed", permanent: false }'
  const withBody = (body: string): string => `export default { async redirects() { ${body} } }`
  it.each([
    ['a spread', withBody(`return [...(process.env.CLOSED === "1" ? [${everywhere}] : [])]`)],
    ['another list', withBody(`if (process.env.OPEN) return []; return [${everywhere}]`)],
    ['another entry', withBody(`return [process.env.OPEN ? { source: "/x", destination: "/closed" } : ${everywhere}]`)],
    ['another config', `export default (phase) => (phase === "dev" ? {} : { async redirects() { return [${everywhere}] } })`],
    ['another function', `export default { redirects: process.env.CLOSED ? async () => [${everywhere}] : async () => [] }`]
  ])('moves nobody for sure when %s can leave it out', (_name, config) => {
    const graph = graphOf({
      ...pages('closed', 'bikes'),
      'app/page.tsx': linking('/missing'),
      'next.config.ts': [config]
    })
    expect(new Set(redirectsOf(graph))).toEqual(new Set(['config:next.config.ts -> /closed']))
    expect(distancesOf(graph)).toEqual(['0 /'])
    expect(graph.linkGaps?.noPage.map(({ address }) => address)).toEqual(['/missing'])
  })

  it.each([
    ['the same list', '[FIXED, ...(process.env.BETA ? [BETA] : [])]'],
    ['a list that is spread into another one', '[...[FIXED, ...(process.env.BETA ? [BETA] : [])]]']
  ])('moves everyone when only another entry of %s can be missing', (_name, list) => {
    const entries = list
      .replace('FIXED', '{ source: "/docs", destination: "/intro" }')
      .replace('BETA]', '{ source: "/beta", destination: "/intro" }]')
    const graph = graphOf({
      ...pages('intro'),
      'app/page.tsx': linking('/docs', '/beta'),
      'next.config.ts': [`export default { async redirects() { return ${entries} } }`]
    })
    expect(distancesOf(graph)).toEqual(['0 /', '1 / > /intro'])
    expect(graph.linkGaps?.noPage.map(({ address }) => address)).toEqual(['/beta'])
  })

  it.each([
    ['another page', '/riders', ['0 /', '1 / > /old'], 1],
    ['the same page', '/bikes', ['0 /', '1 / > /bikes', '1 / > /old'], 0]
  ])('for some visitors to %s counts before one for everyone', (_name, first, distances, gaps) => {
    const entries = ['/old', '/gone'].flatMap((source) => [
      `{ source: "${source}", destination: "${first}", has: [{ type: "cookie", key: "a" }] }`,
      `{ source: "${source}", destination: "/bikes" }`
    ])
    const graph = withRedirects(entries, { ...pages('bikes', 'riders', 'old'), 'app/page.tsx': linking('/old', '/gone') })
    expect(distancesOf(graph)).toEqual(distances)
    expect(unreadable(graph)).toHaveLength(gaps)
  })

  it('for one host to another website leaves the ones after it as they are', () => {
    const graph = withRedirects(
      [
        '{ source: "/:path*", has: [{ type: "host", value: "www.example.com" }], destination: "https://example.com/:path*" }',
        '{ source: "/", destination: "/dashboard" }',
        '{ source: "/old", destination: "/bikes" }'
      ],
      { ...pages('', 'bikes'), 'app/dashboard/page.tsx': linking('/old') }
    )
    expect(distancesOf(graph)).toEqual(['0 /', '0 / > /dashboard', '1 / > /dashboard > /bikes'])
    expect(unreadable(graph)).toEqual([])
  })

  it('from outside of the base path leads into the app, and moves none of its pages', () => {
    const graph = graphOf({
      ...pages('', '[slug]', 'bikes'),
      'next.config.ts': [
        'export default { basePath: "/docs", async redirects() { return [',
        '{ source: "/", destination: "/docs", basePath: false, permanent: false },',
        '{ source: "/old", destination: "/docs/bikes", basePath: false, permanent: false }',
        '] } }'
      ]
    })
    expect(redirectsOf(graph)).toEqual(['config:next.config.ts -> /', 'config:next.config.ts -> /bikes'])
    expect(distancesOf(graph)).toEqual(['0 /'])
    expect(graph.linkGaps?.noPage).toEqual([])
  })

  it('counts before the ones after it, also when it opens no page', () => {
    const graph = withRedirects(
      ['{ source: "/old", destination: "/missing" }', '{ source: "/old", destination: "/bikes" }'],
      { ...pages('bikes', 'old'), 'app/page.tsx': linking('/old') }
    )
    expect(distancesOf(graph)).toEqual(['0 /', '1 / > /old'])
  })

  it.each([
    ['all values', '/old/:id', ['0 /', '1 / > /bikes'], 0],
    ['one value', '/old/some-name', ['0 /'], 1]
  ])('is followed by a link with an unknown part only when it is for %s', (_name, source, distances, gaps) => {
    const graph = withRedirects([`{ source: "${source}", destination: "/bikes" }`], {
      ...pages('bikes'),
      'app/page.tsx': [LINK, 'export default function Page({ id }) { return <Link href={`/old/${id}`}>Go</Link> }']
    })
    expect(distancesOf(graph)).toEqual(distances)
    expect(unreadable(graph)).toHaveLength(gaps)
  })
})

describe('the distance of a page', () => {
  it('comes to an end in a circle, and is missing without a path', () => {
    const graph = graphOf({
      ...pages('alone', 'island'),
      'app/page.tsx': linking('/a'),
      'app/a/page.tsx': linking('/b'),
      'app/b/page.tsx': linking('/a', '/'),
      'app/alone/page.tsx': linking('/island'),
      'app/island/page.tsx': linking('/alone')
    })
    expect(distancesOf(graph)).toEqual(['0 /', '1 / > /a', '2 / > /a > /b'])
    expect(menusOf(graph)).toEqual([])
  })

  it('starts at the links of the outermost layout without a start page', () => {
    const graph = graphOf({
      ...pages('riders'),
      'app/layout.tsx': linking('/bikes'),
      'app/bikes/page.tsx': linking('/bikes/new'),
      'app/bikes/layout.tsx': linking('/riders'),
      'app/bikes/new/page.tsx': []
    })
    expect(distancesOf(graph)).toEqual(['0 /bikes', '1 /bikes > /bikes/new', '1 /bikes > /riders'])
  })

  it('is missing everywhere without a start', () => {
    expect(distancesOf(graphOf({ ...pages('riders'), 'app/bikes/page.tsx': linking('/riders') }))).toEqual([])
  })

  it('takes the same one of two equally short paths, whatever the order of the code', () => {
    const files = (first: string, second: string): Record<string, string[]> => ({
      'app/page.tsx': linking(first, second),
      [`app${first}/page.tsx`]: linking('/z'),
      [`app${second}/page.tsx`]: linking('/z'),
      'app/z/page.tsx': []
    })
    const last = (graph: Graph): string | undefined => distancesOf(graph).at(-1)
    expect(last(graphOf(files('/b', '/a')))).toBe('2 / > /a > /z')
    expect(last(graphOf(files('/a', '/b')))).toBe('2 / > /a > /z')
  })

  it('is the same each time', () => {
    const read = (): string => JSON.stringify(withLayout(['const user = await getUser(); if (!user) redirect("/login")']))
    expect(read()).toBe(read())
  })
})
