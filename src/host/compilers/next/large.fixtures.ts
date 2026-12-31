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
