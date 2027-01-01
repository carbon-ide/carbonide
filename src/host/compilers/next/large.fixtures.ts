/** A made-up project where each page has five files: itself, what it reads, two components and its actions. */
export function largeProjectWithParts(pages: number): Array<[string, string]> {
  const files: Array<[string, string]> = [
    ['lib/db.ts', "import postgres from 'postgres'\nexport const sql = postgres('')"],
    ['components/ui/button.tsx', 'export const Button = ({ onClick, children }) => <button onClick={onClick}>{children}</button>'],
    ['components/chart.tsx', 'export const RideChart = ({ days }) => <div>{days.map((day) => <span key={day}>{day}</span>)}</div>']
  ]
  for (let index = 0; index < pages; index += 1) {
    const next = (index + 1) % pages
    files.push(
      [
        `app/bike-${index}/[id]/page.tsx`,
        `import { RideChart } from '../../../components/chart'
import { Header${index} } from '../../../components/bike-${index}/header'
import { Actions${index} } from '../../../components/bike-${index}/actions'
import { getBike${index}, getRides${index} } from '../../../lib/bike-${index}'
export default async function Page({ params }) {
  const { id } = await params
  const [bike, rides] = await Promise.all([getBike${index}(id), getRides${index}(id)])
  return <main><Header${index} bike={bike} /><RideChart days={rides} /><Actions${index} id={id} name={bike.name} /></main>
}`
      ],
      [
        `lib/bike-${index}.ts`,
        `import { sql } from './db'
export async function getBike${index}(id) { const [bike] = await sql\`select * from bikes where id = \${id}\`; return bike ?? null }
export async function getRides${index}(id) { return sql\`select * from rides where bike = \${id}\` }`
      ],
      [
        `components/bike-${index}/header.tsx`,
        `import Link from 'next/link'
export function Header${index}({ bike }) { return <header><h1>{bike.name}</h1><Link href={\`/bike-${next}/\${bike.next}\`}>Next</Link></header> }`
      ],
      [
        `components/bike-${index}/actions.tsx`,
        `'use client'
import { rename${index}, restart${index} } from '../../app/bike-${index}/[id]/actions'
import { Button } from '../ui/button'
export function Actions${index}({ id, name }) {
  return <section><Button onClick={() => restart${index}(id)}>Restart</Button><form action={rename${index}}><input name="name" defaultValue={name} /><button>Rename</button></form></section>
}`
      ],
      [
        `app/bike-${index}/[id]/actions.ts`,
        `'use server'
import { sql } from '../../../lib/db'
export async function restart${index}(id) { await sql\`insert into restarts (bike) values (\${id})\` }
export async function rename${index}(form) { await sql\`update bikes set name = \${form.get('name')}\` }`
      ]
    )
  }
  return files
}

/** A made-up project with many pages that share their menu, their helpers and one `middleware`, as large projects do. */
export function largeProject(pages: number): Array<[string, string]> {
  const names = Array.from({ length: pages }, (_, index) => `area-${index % 10}/page-${index}`)
  const helpers = Array.from({ length: 40 }, (_, index) => index)
  const files: Array<[string, string]> = [
    [
      'middleware.ts',
      `import { NextResponse } from 'next/server'
import { isBot } from './lib/bots'
import { record } from './lib/record'
export function middleware(request) {
  const path = request.nextUrl.pathname
  if (isBot(request)) return NextResponse.next()
  record({ request, path, send: () => fetch('/log') })
  if (path.startsWith('/area-3') && !request.cookies.get('session')) {
    return NextResponse.redirect(new URL('/login', request.url))
  }
}`
    ],
    [
      'lib/bots.ts',
      `const BOTS = [${helpers.map((index) => `'bot-${index}'`).join(', ')}]
export const isBot = (request) => {
  const agent = request.headers.get('user-agent')
  return BOTS.some((bot) => agent.includes(bot))
}`
    ],
    [
      'lib/record.ts',
      `import { all } from './helpers'
export async function record(event) {
  const saved = await all.save(event, () => event.send(), (row) => row.id)
  return saved.map((row) => all.format(row))
}`
    ],
    [
      'lib/helpers.ts',
      `import { wrap } from 'some-package'
${helpers.map((index) => `export const step${index} = wrap(${index === 0 ? '() => 0' : `step${index - 1}, step${index - 1}`}, (value) => value + ${index})`).join('\n')}
export const all = wrap(${helpers.map((index) => `step${index}`).join(', ')})`
    ],
    [
      'components/menu.tsx',
      `import Link from 'next/link'
import { all } from '../lib/helpers'
const LINKS = [${names.slice(0, 20).map((name) => `{ href: '/${name}', label: '${name}' }`).join(', ')}]
export function Menu({ onOpen }) {
  const rows = all.sorted(LINKS, () => onOpen())
  return <nav>{LINKS.map((link) => <Link key={link.href} href={link.href}>{link.label}</Link>)}{rows}</nav>
}`
    ],
    ['app/layout.tsx', `export default function Layout({ children }) { return <html><body>{children}</body></html> }`],
    ['app/page.tsx', `import Link from 'next/link'\nexport default function Home() { return <Link href="/login">Sign in</Link> }`],
    ['app/login/page.tsx', `export default function Login() { return <main>Sign in</main> }`]
  ]
  names.forEach((name, index) => {
    const next = names[(index + 1) % names.length]
    files.push([
      `app/${name}/page.tsx`,
      `import Link from 'next/link'
import { Menu } from '../../../components/menu'
import { all } from '../../../lib/helpers'
export default async function Page() {
  const rows = await all.load(() => ${index})
  if (!rows) return null
  return <main><Menu onOpen={() => all.track('${name}')} /><Link href="/${next}">Next</Link></main>
}`
    ])
  })
  return files
}
