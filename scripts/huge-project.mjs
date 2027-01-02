#!/usr/bin/env node
// Makes a project that is built like a real large one. It is the same each time: nothing in it is random, and it has no
// dates. `npm run perf:project -- <new folder>` writes the one with 10,000 files.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const HUGE_PROJECT_FILES = 10_000

/** What the speed test changes and asks about. Each path is in a project of any size. */
export const HUGE_PROJECT = {
  /** Only the history page of one feature shows it. */
  usedByOnePage: 'components/bikes-0/history-list.tsx',
  /** All pages but the sign-in page show it. */
  usedByNearlyAllPages: 'components/ui/page-shell.tsx',
  /** All pages need a signed-in user, and this is six calls below that check. So its callers go as deep as the question. */
  askedFunction: { file: 'lib/auth/token.ts', name: 'bytesOf' }
}

const NOUNS = ['bikes', 'riders', 'stations', 'repairs', 'parts', 'orders', 'invoices', 'teams', 'routes', 'reports', 'zones', 'shifts']
const AREAS = ['fleet', 'people', 'places', 'workshop', 'stock', 'sales', 'billing', 'staff', 'planning', 'insights']
const UI = ['badge', 'card', 'table', 'dialog', 'field', 'select', 'tabs', 'toast', 'tooltip', 'avatar', 'skeleton', 'pagination']
const TOPICS = ['money', 'dates', 'units', 'text', 'lists', 'files', 'maps', 'mail', 'search', 'flags', 'audit', 'limits']

const pascal = (text) => text.replace(/(^|-)(\w)/g, (_, _dash, letter) => letter.toUpperCase())
const range = (count) => Array.from({ length: count }, (_, index) => index)
/** Spreads sizes over the files, without chance. */
const spread = (seed, limit) => (Math.imul(seed + 1, 2_654_435_761) >>> 8) % limit

/** Exactly `count` files as pairs of a path and a text. A feature has 40 files, and 6 of them are pages. */
export function hugeProject(count = HUGE_PROJECT_FILES, { largeFiles = 6, largeFunctions = 600 } = {}) {
  const shared = sharedFiles({ largeFiles, largeFunctions })
  const features = Math.floor((count - shared.length - AREAS.length * 2) / 40)
  if (features < AREAS.length) {
    throw new Error('The project is too small for its shared files.')
  }
  const all = range(features).map((index) => ({
    index,
    key: `${NOUNS[index % NOUNS.length]}-${index}`,
    area: AREAS[index % AREAS.length]
  }))
  const files = [
    ...shared,
    ...AREAS.flatMap((area) => areaFiles(area, all.filter((feature) => feature.area === area))),
    ...all.flatMap((feature) => featureFiles(feature, all[(feature.index + 1) % all.length]))
  ]
  // What is left are helpers that no page uses, as every large project has some.
  for (let index = 0; files.length < count; index += 1) {
    files.push([`lib/old/helper-${index}.ts`, helpers(`old${index}`, 3 + spread(index, 6)).join('\n')])
  }
  return files
}

export function writeHugeProject(target, count, options) {
  if (existsSync(target) && readdirSync(target).length > 0) {
    throw new Error(`${target} already has files in it. Name a new folder.`)
  }
  for (const [file, text] of hugeProject(count, options)) {
    mkdirSync(dirname(join(target, file)), { recursive: true })
    writeFileSync(join(target, file), text.endsWith('\n') ? text : `${text}\n`)
  }
  return target
}

/** Functions of the length that helpers in real projects have. Each one uses the one before it. */
function helpers(name, count) {
  return range(count).map(
    (index) => `
/** Adds the total of step ${index} to each row of ${name}. */
export function ${name}Step${index}(rows: Row[], options: { sorted?: boolean; limit?: number } = {}) {
  const known = ${index === 0 ? 'rows' : `${name}Step${index - 1}(rows, options)`}.filter((row) => row.id !== null)
  const added = known.map((row) => ({ ...row, label: \`\${row.name} x${index}\`, total: row.a * ${index + 1} + row.b }))
  if (options.sorted) {
    added.sort((left, right) => left.total - right.total)
  }
  if (options.limit !== undefined && added.length > options.limit) {
    return added.slice(0, options.limit)
  }
  return added
}`
  ).concat('\ntype Row = { id: string | null; name: string; a: number; b: number }')
}

function sharedFiles({ largeFiles, largeFunctions }) {
  return [
    ['package.json', '{ "name": "made-up", "private": true, "dependencies": { "next": "16.0.0", "react": "19.0.0" } }'],
    ['tsconfig.json', '{ "compilerOptions": { "strict": true, "jsx": "preserve", "paths": { "@/*": ["./*"] } } }'],
    ['next.config.ts', 'export default { reactStrictMode: true }'],
    ['app/globals.css', '/* The colors of the whole app. */\n:root { --ink: #111; --paper: #fff; }'],
    [
      'middleware.ts',
      `import { NextResponse, type NextRequest } from 'next/server'
import { hasSession } from '@/lib/auth/cookies'
import { isBot } from '@/lib/auth/bots'
import { paths } from '@/lib/navigation/paths'

export function middleware(request: NextRequest) {
  const path = request.nextUrl.pathname
  if (isBot(request.headers.get('user-agent') ?? '') || path === paths.login()) {
    return NextResponse.next()
  }
  if (!hasSession(request)) {
    return NextResponse.redirect(new URL(paths.login(), request.url))
  }
  return NextResponse.next()
}

export const config = { matcher: [${AREAS.map((area) => `'/${area}/:path*'`).join(', ')}] }`
    ],
    [
      'app/layout.tsx',
      `import type { ReactNode } from 'react'
import './globals.css'
import { ToastProvider } from '@/components/ui/toast'

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body><ToastProvider>{children}</ToastProvider></body></html>
}`
    ],
    [
      'app/page.tsx',
      `import { PageShell } from '@/components/ui/page-shell'
import { LinkButton } from '@/components/ui/link-button'
import { paths } from '@/lib/navigation/paths'

export default function Home() {
  return <PageShell title="Home"><LinkButton href={paths.area('fleet')}>Open the fleet</LinkButton></PageShell>
}`
    ],
    [
      'app/login/page.tsx',
      `import { signIn } from './actions'

export default function Login() {
  return <form action={signIn}><input name="email" /><button>Sign in</button></form>
}`
    ],
    [
      'app/login/actions.ts',
      `'use server'
import { redirect } from 'next/navigation'
import { startSession } from '@/lib/auth/session'
import { paths } from '@/lib/navigation/paths'

export async function signIn(form: FormData) {
  await startSession(String(form.get('email')))
  redirect(paths.home())
}`
    ],
    [
      'app/(app)/layout.tsx',
      `import type { ReactNode } from 'react'
import { redirect } from 'next/navigation'
import { Sidebar } from '@/components/navigation/sidebar'
import { getUser } from '@/lib/auth/session'
import { paths } from '@/lib/navigation/paths'

export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await getUser()
  if (!user) {
    redirect(paths.login())
  }
  return <div><Sidebar name={user.name} /><main>{children}</main></div>
}`
    ],
    [
      'components/navigation/sidebar.tsx',
      `import Link from 'next/link'
import { paths } from '@/lib/navigation/paths'
import { Avatar } from '@/components/ui/avatar'

const AREAS = [
${AREAS.map((area) => `  { href: paths.area('${area}'), label: '${pascal(area)}' }`).join(',\n')}
]

export function Sidebar({ name }: { name: string }) {
  return (
    <nav aria-label="Main">
      <Link href={paths.home()}>Home</Link>
      {AREAS.map((area) => <Link key={area.href} href={area.href}>{area.label}</Link>)}
      <Avatar>{name}</Avatar>
    </nav>
  )
}`
    ],
    [
      'lib/navigation/paths.ts',
      `export const paths = {
  home: () => '/',
  login: () => '/login',
  area: (area: string) => \`/\${area}\`
}`
    ],
    [
      'lib/auth/cookies.ts',
      `export const SESSION = 'session'
export const hasSession = (request: { cookies: { has: (name: string) => boolean } }) => request.cookies.has(SESSION)`
    ],
    [
      'lib/auth/bots.ts',
      `const BOTS = [${range(30).map((index) => `'bot-${index}'`).join(', ')}]
export const isBot = (agent: string) => BOTS.some((bot) => agent.includes(bot))`
    ],
    [
      'lib/auth/session.ts',
      `import { cookies } from 'next/headers'
import { query } from '@/lib/db/query'
import { SESSION } from './cookies'
import { openToken, signatureOf } from './token'

export async function getUser() {
  const session = openToken((await cookies()).get(SESSION)?.value ?? '')
  return session ? query('select * from users where session = $1', [session]).then(([user]) => user ?? null) : null
}

export async function requireUser() {
  const user = await getUser()
  if (!user) {
    throw new Error('Sign in first.')
  }
  return user
}

export async function startSession(email: string) {
  const [session] = await query('insert into sessions (email) values ($1) returning id', [email])
  ;(await cookies()).set(SESSION, \`\${session.id}.\${signatureOf(session.id)}\`)
}`
    ],
    [
      'lib/auth/token.ts',
      `export function bytesOf(text: string) {
  return new TextEncoder().encode(text)
}

function digestOf(text: string) {
  return bytesOf(text).reduce((sum, byte) => (sum * 31 + byte) % 1_000_003, 7)
}

export function signatureOf(id: string) {
  return digestOf(id).toString(36)
}

function isSigned(id: string, signature: string) {
  return signatureOf(id) === signature
}

/** The session that a cookie names, or null when somebody changed the cookie. */
export function openToken(token: string) {
  const [id, signature] = token.split('.')
  return isSigned(id, signature) ? id : null
}`
    ],
    [
      'lib/db/query.ts',
      `import { Pool } from 'pg'
import { record } from './record'

const pool = new Pool()

export async function query(text: string, values: unknown[] = []) {
  const startedAt = performance.now()
  const { rows } = await pool.query(text, values)
  record(text, performance.now() - startedAt)
  return rows
}`
    ],
    ['lib/db/record.ts', `export function record(text: string, took: number) {\n  if (took > 200) {\n    console.warn(text, took)\n  }\n}`],
    [
      'components/ui/page-shell.tsx',
      `import type { ReactNode } from 'react'
import { LinkButton } from './link-button'
import { paths } from '@/lib/navigation/paths'

/** The frame of a page, with its title and the way back to the start. */
export function PageShell({ title, children }: { title: string; children: ReactNode }) {
  return <section><header><h1>{title}</h1><LinkButton href={paths.home()}>Back to the start</LinkButton></header>{children}</section>
}`
    ],
    [
      'components/ui/link-button.tsx',
      `import Link from 'next/link'
import type { ReactNode } from 'react'

export function LinkButton({ href, children }: { href: string; children: ReactNode }) {
  return <Link className="button" href={href}>{children}</Link>
}`
    ],
    [
      'components/ui/button.tsx',
      `'use client'
import type { ReactNode } from 'react'

export function Button({ onClick, children }: { onClick?: () => void; children: ReactNode }) {
  return <button onClick={onClick}>{children}</button>
}`
    ],
    ...UI.map((name) => [
      `components/ui/${name}.tsx`,
      `import type { ReactNode } from 'react'

export function ${pascal(name)}({ children, tone = 'plain' }: { children?: ReactNode; tone?: string }) {
  return <div className={\`${name} \${tone}\`}>{children}</div>
}

export function ${pascal(name)}Provider({ children }: { children: ReactNode }) {
  return <>{children}</>
}`
    ]),
    ...TOPICS.map((topic) => [`lib/shared/${topic}.ts`, helpers(topic, 12).join('\n')]),
    // Such as a client that a tool writes for an API.
    ...range(largeFiles).map((index) => [
      `lib/generated/client-${index}.ts`,
      `import { query } from '@/lib/db/query'\n${range(largeFunctions)
        .map(
          (call) => `
/** Calls endpoint ${call} of service ${index}. */
export async function call${index}x${call}(input: { id: string; page?: number; size?: number }) {
  const size = Math.min(input.size ?? 20, 100)
  const offset = (input.page ?? 0) * size
  const rows = await query('select * from service_${index}_${call} where id = $1 limit $2 offset $3', [input.id, size, offset])
  return { rows, hasMore: rows.length === size }
}`
        )
        .join('\n')}`
    ])
  ]
}

function areaFiles(area, features) {
  return [
    [
      `app/(app)/${area}/layout.tsx`,
      `import type { ReactNode } from 'react'
import Link from 'next/link'
${features.map(({ key }) => `import { ${camel(key)}Paths } from '@/lib/${key}/paths'`).join('\n')}

const LINKS = [
${features.map(({ key }) => `  { href: ${camel(key)}Paths.list(), label: '${pascal(key)}' }`).join(',\n')}
]

export default function ${pascal(area)}Layout({ children }: { children: ReactNode }) {
  return <div><nav>{LINKS.map((link) => <Link key={link.href} href={link.href}>{link.label}</Link>)}</nav>{children}</div>
}`
    ],
    [
      `app/(app)/${area}/page.tsx`,
      `import { PageShell } from '@/components/ui/page-shell'
import { requireUser } from '@/lib/auth/session'

export default async function ${pascal(area)}Page() {
  const user = await requireUser()
  return <PageShell title="${pascal(area)}">{user.name}</PageShell>
}`
    ]
  ]
}

function camel(key) {
  return key.replace(/-(\w)/g, (_, letter) => letter.toUpperCase())
}

/** 40 files: 12 of the app folder, 1 endpoint, 15 components, 8 files with its logic and 4 tests. */
function featureFiles({ index, key, area }, next) {
  const Name = pascal(key)
  const name = camel(key)
  const app = `app/(app)/${area}/${key}`
  const ui = `components/${key}`
  const lib = `lib/${key}`
  const topic = TOPICS[index % TOPICS.length]
  const shell = "import { PageShell } from '@/components/ui/page-shell'"
  const user = "import { requireUser } from '@/lib/auth/session'"
  const service = index % 6
  const more = (part, seed) => helpers(`${name}${part}`, 2 + spread(index * 40 + seed, 7)).join('\n')
  const page = (file, title, imports, body, extra = '') => [
    `${app}/${file}`,
    `${shell}
${user}
${imports}

export default async function ${title.replace(/\W/g, '')}Page({ params }: { params: Promise<{ id: string }> }) {
  await requireUser()
  const { id } = await params
${extra}  return <PageShell title="${title}">${body}</PageShell>
}`
  ]
  const component = (file, title, body, { imports = '', props = 'rows', isClient = false, seed = 0 } = {}) => [
    `${ui}/${file}.tsx`,
    `${isClient ? "'use client'\n" : ''}${imports}
import type { ${Name} } from '@/${lib}/types'
${more(title, seed)}

export function ${Name}${title}({ ${props} }: { rows?: ${Name}[]; row?: ${Name}; id?: string }) {
  return ${body}
}`
  ]
  const link = `import { LinkButton } from '@/components/ui/link-button'\nimport { ${name}Paths } from '@/${lib}/paths'`
  const actions = `@/${app}/actions`
  return [
    [
      `${app}/layout.tsx`,
      `import type { ReactNode } from 'react'
import { ${Name}Tabs } from '@/${ui}/tabs'

export default function ${Name}Layout({ children }: { children: ReactNode }) {
  return <div><${Name}Tabs />{children}</div>
}`
    ],
    page('page.tsx', `${Name} list`, `import { ${Name}Table } from '@/${ui}/table'\nimport { list${Name} } from '@/${lib}/queries'`, `<${Name}Table rows={rows} />`, `  const rows = await list${Name}(id)\n`),
    page('new/page.tsx', `New ${Name}`, `import { ${Name}Form } from '@/${ui}/form'`, `<${Name}Form id={id} />`),
    [
      `${app}/[id]/layout.tsx`,
      `import type { ReactNode } from 'react'
import { ${Name}Header } from '@/${ui}/header'

export default async function ${Name}DetailLayout({ children, params }: { children: ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params
  return <div><${Name}Header id={id} />{children}</div>
}`
    ],
    page('[id]/page.tsx', `${Name} details`, `import { ${Name}Details } from '@/${ui}/details'\nimport { get${Name} } from '@/${lib}/queries'`, `<${Name}Details row={row} />`, `  const row = await get${Name}(id)\n`),
    page('[id]/edit/page.tsx', `Edit ${Name}`, `import { ${Name}EditForm } from '@/${ui}/edit-form'`, `<${Name}EditForm id={id} />`),
    page('[id]/history/page.tsx', `${Name} history`, `import { ${Name}HistoryList } from '@/${ui}/history-list'\nimport { history${Name} } from '@/${lib}/queries'`, `<${Name}HistoryList rows={rows} />`, `  const rows = await history${Name}(id)\n`),
    page('[id]/settings/page.tsx', `${Name} settings`, `import { ${Name}Settings } from '@/${ui}/settings'`, `<${Name}Settings id={id} />`),
    [`${app}/loading.tsx`, `import { Skeleton } from '@/components/ui/skeleton'\n\nexport default function Loading() {\n  return <Skeleton />\n}`],
    [`${app}/error.tsx`, `'use client'\nimport { Button } from '@/components/ui/button'\n\nexport default function Failed({ reset }: { reset: () => void }) {\n  return <Button onClick={reset}>Try again</Button>\n}`],
    [`${app}/[id]/not-found.tsx`, `${link}\n\nexport default function NotFound() {\n  return <LinkButton href={${name}Paths.list()}>All of them</LinkButton>\n}`],
    [
      `${app}/actions.ts`,
      `'use server'
import { redirect } from 'next/navigation'
import { ${name}Paths } from '@/${lib}/paths'
import { insert${Name}, remove${Name}, update${Name} } from '@/${lib}/mutations'

export async function create${Name}(form: FormData) {
  const id = await insert${Name}(String(form.get('name')))
  redirect(${name}Paths.detail(id))
}

export async function save${Name}(form: FormData) {
  await update${Name}(String(form.get('id')), String(form.get('name')))
  redirect(${name}Paths.detail(String(form.get('id'))))
}

export async function delete${Name}(id: string) {
  await remove${Name}(id)
  redirect(${name}Paths.list())
}`
    ],
    [
      `app/api/${key}/route.ts`,
      `import { NextResponse } from 'next/server'
${user}
import { list${Name} } from '@/${lib}/queries'

export async function GET(request: Request) {
  await requireUser()
  return NextResponse.json(await list${Name}(new URL(request.url).searchParams.get('owner') ?? ''))
}`
    ],
    component('tabs', 'Tabs', `<Tabs><LinkButton href={${name}Paths.list()}>All</LinkButton><LinkButton href={${name}Paths.create()}>New</LinkButton></Tabs>`, { imports: `${link}\nimport { Tabs } from '@/components/ui/tabs'`, props: '', seed: 1 }),
    component('table', 'Table', `<Table>{rows?.map((item) => <${Name}Row key={item.id} row={item} />)}</Table>`, { imports: `import { Table } from '@/components/ui/table'\nimport { ${Name}Row } from './row'`, seed: 2 }),
    component('row', 'Row', `<tr><td><LinkButton href={${name}Paths.detail(row?.id ?? '')}>{row?.name}</LinkButton></td><td><${Name}Status row={row} /></td></tr>`, { imports: `${link}\nimport { ${Name}Status } from './status'`, props: 'row', seed: 3 }),
    component('status', 'Status', `<Badge tone={${name}Tone(row?.total ?? 0)}>{row?.total}</Badge>`, { imports: `import { Badge } from '@/components/ui/badge'\nimport { ${name}Tone } from '@/${lib}/format'`, props: 'row', seed: 4 }),
    component('header', 'Header', `<Card><LinkButton href={${name}Paths.edit(id ?? '')}>Edit</LinkButton><LinkButton href={${name}Paths.history(id ?? '')}>History</LinkButton><LinkButton href={${name}Paths.settings(id ?? '')}>Settings</LinkButton></Card>`, { imports: `${link}\nimport { Card } from '@/components/ui/card'`, props: 'id', seed: 5 }),
    component('details', 'Details', `<Card><${Name}Status row={row} /><${Name}Summary row={row} /><LinkButton href={${camel(next.key)}Paths.detail(row?.id ?? '')}>Related</LinkButton></Card>`, { imports: `import { Card } from '@/components/ui/card'\nimport { LinkButton } from '@/components/ui/link-button'\nimport { ${camel(next.key)}Paths } from '@/lib/${next.key}/paths'\nimport { ${Name}Status } from './status'\nimport { ${Name}Summary } from './summary'`, props: 'row', seed: 6 }),
    component('summary', 'Summary', `<p className={styles.summary}>{row?.name}</p>`, { imports: "import styles from './styles.module.css'", props: 'row', seed: 7 }),
    component('form', 'Form', `<form action={create${Name}}><${Name}Fields /><button>Create</button></form>`, { imports: `import { create${Name} } from '${actions}'\nimport { ${Name}Fields } from './fields'`, props: '', isClient: true, seed: 8 }),
    component('edit-form', 'EditForm', `<form action={save${Name}}><input type="hidden" name="id" value={id} /><${Name}Fields /><button>Save</button></form>`, { imports: `import { save${Name} } from '${actions}'\nimport { ${Name}Fields } from './fields'`, props: 'id', isClient: true, seed: 9 }),
    component('fields', 'Fields', '<Field><input name="name" /></Field>', { imports: "import { Field } from '@/components/ui/field'", props: '', seed: 10 }),
    component('history-list', 'HistoryList', '<ul>{rows?.map((item) => <li key={item.id}>{item.name}</li>)}</ul>', { seed: 11 }),
    component('settings', 'Settings', `<Dialog><${Name}DeleteButton id={id} /></Dialog>`, { imports: `import { Dialog } from '@/components/ui/dialog'\nimport { ${Name}DeleteButton } from './delete-button'`, props: 'id', seed: 12 }),
    component('delete-button', 'DeleteButton', `<Button onClick={() => delete${Name}(id ?? '')}>Delete</Button>`, { imports: `import { Button } from '@/components/ui/button'\nimport { delete${Name} } from '${actions}'`, props: 'id', isClient: true, seed: 13 }),
    [`${ui}/index.ts`, `export { ${Name}Table } from './table'\nexport { ${Name}Details } from './details'\nexport { ${Name}Form } from './form'`],
    [`${ui}/styles.module.css`, `/* The look of ${key}. */\n.summary { color: var(--ink); }`],
    [`${lib}/types.ts`, `export type ${Name} = { id: string; name: string; total: number }`],
    [
      `${lib}/paths.ts`,
      `const base = '/${area}/${key}'
export const ${name}Paths = {
  list: () => base,
  create: () => \`\${base}/new\`,
  detail: (id: string) => \`\${base}/\${id}\`,
  edit: (id: string) => \`\${base}/\${id}/edit\`,
  history: (id: string) => \`\${base}/\${id}/history\`,
  settings: (id: string) => \`\${base}/\${id}/settings\`
}`
    ],
    [
      `${lib}/queries.ts`,
      `import { query } from '@/lib/db/query'
${user}
import { call${service}x${index % 20} } from '@/lib/generated/client-${service}'
import { ${topic}Step3 } from '@/lib/shared/${topic}'
import { can${Name} } from './permissions'

export async function list${Name}(owner: string) {
  const user = await requireUser()
  return can${Name}(user) ? ${topic}Step3(await query('select * from ${name} where owner = $1', [owner])) : []
}

export async function get${Name}(id: string) {
  await requireUser()
  const [row] = await query('select * from ${name} where id = $1', [id])
  return row ?? null
}

export async function history${Name}(id: string) {
  const { rows } = await call${service}x${index % 20}({ id })
  return rows
}`
    ],
    [
      `${lib}/mutations.ts`,
      `import { query } from '@/lib/db/query'
${user}
import { check${Name} } from './schema'

export async function insert${Name}(name: string) {
  await requireUser()
  const [row] = await query('insert into ${name} (name) values ($1) returning id', [check${Name}(name)])
  return row.id
}

export async function update${Name}(id: string, name: string) {
  await requireUser()
  await query('update ${name} set name = $2 where id = $1', [id, check${Name}(name)])
}

export async function remove${Name}(id: string) {
  await requireUser()
  await query('delete from ${name} where id = $1', [id])
}`
    ],
    [`${lib}/permissions.ts`, `export function can${Name}(user: { role: string }) {\n  return ['admin', '${area}'].includes(user.role)\n}`],
    [`${lib}/schema.ts`, `export function check${Name}(name: string) {\n  if (name.trim() === '') {\n    throw new Error('A name is missing.')\n  }\n  return name.trim()\n}\n${more('Check', 14)}`],
    [`${lib}/format.ts`, `export function ${name}Tone(total: number) {\n  return total > 10 ? 'good' : 'plain'\n}\n${more('Format', 15)}`],
    [`${lib}/report.ts`, `import { ${topic}Step5 } from '@/lib/shared/${topic}'\n\nexport const report${Name} = (rows: Parameters<typeof ${topic}Step5>[0]) => ${topic}Step5(rows, { sorted: true })\n${more('Report', 16)}`],
    ...['queries', 'mutations', 'format', 'schema'].map((file) => [
      `tests/${key}/${file}.test.ts`,
      `import { expect, it } from 'vitest'\nimport * as ${file} from '@/${lib}/${file}'\n\nit('has ${file} for ${key}', () => {\n  expect(Object.keys(${file}).length).toBeGreaterThan(0)\n})`
    ])
  ]
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [target, ...rest] = process.argv.slice(2)
  if (!target || rest.length > 0) {
    console.error('Usage: npm run perf:project -- <new folder>')
    process.exit(1)
  }
  try {
    writeHugeProject(resolve(target))
    console.log(`Made a project with ${HUGE_PROJECT_FILES.toLocaleString('en-US')} files in ${resolve(target)}`)
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
