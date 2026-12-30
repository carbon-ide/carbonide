import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { relativeInventoryPath } from '../../graph/discover'
import { HASH_TEXT_LIMIT, sourceHash } from '../../graph/sourceHash'
import { loadProject } from './load'
import { structuralNodes } from './routes'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../fixtures')

describe('loadProject', () => {
  it('projects the Stage 2 mini-next fixture', async () => {
    const loaded = await loadProject(join(fixturesDir, 'mini-next'))
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    const graph = loaded.graph
    const summary = graph.nodes.map((node) => `${node.kind} ${node.id}`).join('\n')

    const home = graph.nodes.find((node) => node.id === 'route:/')
    expect(home?.kind).toBe('route')
    expect(home?.badges).toContain('server')

    expect(graph.nodes.some((node) => node.id === 'route:/blog/[slug]')).toBe(true)
    expect(graph.nodes.some((node) => node.id === 'route:/about')).toBe(true)
    expect(graph.nodes.some((node) => node.id === 'slot:app/@modal')).toBe(true)

    const endpoint = graph.nodes.find((node) => node.id === 'endpoint:/api/hello')
    expect(endpoint?.badges).toContain('GET')
    expect(endpoint?.badges).toContain('POST')

    expect(graph.nodes.some((node) => node.id === 'middleware:middleware.ts')).toBe(true)
    expect(graph.nodes.some((node) => node.id === 'config:next.config.ts')).toBe(true)

    const button = graph.nodes.find((node) => node.id === 'file:components/Button.tsx')
    expect(button?.showOnApp).toBe(true)
    expect(button?.badges).toContain('client')

    expect(
      graph.edges.some(
        (edge) =>
          edge.kind === 'wraps' && edge.from === 'layout:app/layout.tsx' && edge.to === 'route:/'
      )
    ).toBe(true)
    expect(
      graph.edges.some(
        (edge) =>
          edge.kind === 'imports' &&
          edge.from === 'route:/' &&
          edge.to === 'file:components/Button.tsx'
      )
    ).toBe(true)
    expect(
      graph.edges.some(
        (edge) =>
          edge.kind === 'styles' &&
          edge.from === 'file:components/Button.tsx' &&
          edge.to === 'style:components/button.module.css'
      )
    ).toBe(true)
    expect(graph.edges.some((edge) => edge.kind === 'calls' && edge.to.includes(':greet:'))).toBe(
      true
    )
    expect(graph.nodes.some((node) => node.kind === 'function' && node.label === 'Page')).toBe(true)
    expect(graph.nodes.every((node) => node.kind !== 'function' || node.role === '')).toBe(true)
    expect(summary.length).toBeGreaterThan(0)
    expect(loaded.unreadable).toEqual([])
  })

  it('matches the committed mini-next golden graph exactly', async () => {
    const loaded = await loadProject(join(fixturesDir, 'mini-next'))
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    const golden = JSON.parse(
      readFileSync(join(fixturesDir, 'mini-next.graph.json'), 'utf8')
    ) as unknown
    expect(loaded.graph).toEqual(golden)
    expect(JSON.stringify(loaded.graph)).toBe(JSON.stringify(golden))
    expect(loaded.unreadable).toEqual([])
  })

  it('gives byte-identical JSON from two loads of the same files', async () => {
    const root = join(fixturesDir, 'mini-next')
    const first = await loadProject(root)
    const second = await loadProject(root)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) {
      return
    }
    expect(JSON.stringify(first.graph)).toBe(JSON.stringify(second.graph))
  })

  it('gives byte-identical JSON from copies at two absolute paths', async () => {
    const left = mkdtempSync(join(tmpdir(), 'carbonide-golden-a-'))
    const right = mkdtempSync(join(tmpdir(), 'carbonide-golden-b-'))
    cpSync(join(fixturesDir, 'mini-next'), left, { recursive: true })
    cpSync(join(fixturesDir, 'mini-next'), right, { recursive: true })
    const first = await loadProject(left)
    const second = await loadProject(right)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) {
      return
    }
    expect(JSON.stringify(first.graph)).toBe(JSON.stringify(second.graph))
    const serialized = JSON.stringify(first.graph)
    expect(serialized.includes(left)).toBe(false)
    expect(serialized.includes(right)).toBe(false)
    expect(serialized.includes(fixturesDir)).toBe(false)
  })

  it('loads the same graph when files are created in a different order', async () => {
    const firstRoot = mkdtempSync(join(tmpdir(), 'carbonide-order-a-'))
    const secondRoot = mkdtempSync(join(tmpdir(), 'carbonide-order-b-'))
    writeMiniProject(firstRoot, ['lib/greet.ts', 'app/page.tsx', 'package.json'])
    writeMiniProject(secondRoot, ['package.json', 'app/page.tsx', 'lib/greet.ts'])
    const first = await loadProject(firstRoot)
    const second = await loadProject(secondRoot)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) {
      return
    }
    expect(JSON.stringify(first.graph)).toBe(JSON.stringify(second.graph))
  })

  it('keeps the first path when two files claim the same URL', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-url-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'app/(home)'), { recursive: true })
    writeFileSync(
      join(root, 'app/(home)/page.tsx'),
      'export default function Grouped() { return null }\n'
    )
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Home() { return null }\n')
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    const home = loaded.graph.nodes.find((node) => node.id === 'route:/')
    expect(home?.file).toBe('app/(home)/page.tsx')
    expect(loaded.graph.nodes.filter((node) => node.id === 'route:/')).toHaveLength(1)
  })

  it('numbers repeated function names in one file by position', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-dup-fn-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'app'), { recursive: true })
    writeFileSync(
      join(root, 'app/page.tsx'),
      [
        'export default function Page() { return null }',
        'export function greet() { return 1 }',
        'export function greet() { return 2 }'
      ].join('\n')
    )
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.graph.nodes.some((node) => node.id === 'fn:app/page.tsx::greet:0')).toBe(true)
    expect(loaded.graph.nodes.some((node) => node.id === 'fn:app/page.tsx::greet:1')).toBe(true)
  })

  it('reports an unreadable file and still loads the rest of the project', async () => {
    if (!canTestPermissions()) {
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'carbonide-unreadable-file-'))
    writeMiniProject(root, ['package.json', 'app/page.tsx', 'lib/greet.ts'])
    const secret = join(root, 'lib/greet.ts')
    chmodSync(secret, 0)
    try {
      const loaded = await loadProject(root)
      expect(loaded.ok).toBe(true)
      if (!loaded.ok) {
        return
      }
      expect(loaded.unreadable).toContain('lib/greet.ts')
      expect(loaded.hashes?.().files['lib/greet.ts']).toBeUndefined()
      expect(loaded.hashes?.().files['app/page.tsx']).toEqual(expect.any(String))
      expect(loaded.graph.nodes.some((node) => node.id === 'route:/')).toBe(true)
      expect(loaded.graph.nodes.some((node) => node.label === 'greet')).toBe(false)
    } finally {
      chmodSync(secret, 0o644)
    }
  })

  it('keeps a readable non-code file without requiring its contents as text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-noncode-probe-'))
    writeMiniProject(root, ['package.json', 'app/page.tsx', 'lib/greet.ts'])
    mkdirSync(join(root, 'public'), { recursive: true })
    writeFileSync(join(root, 'public/blob.bin'), Buffer.from([0xff, 0xfe, 0x00, 0x80]))
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.unreadable).toEqual([])
    expect(loaded.graph.nodes.some((node) => node.id === 'route:/')).toBe(true)
  })

  it('reports an unreadable non-code file and still loads the rest of the project', async () => {
    if (!canTestPermissions()) {
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'carbonide-unreadable-css-'))
    writeMiniProject(root, ['package.json', 'app/page.tsx', 'lib/greet.ts'])
    mkdirSync(join(root, 'components'), { recursive: true })
    writeFileSync(join(root, 'components/button.module.css'), 'button { color: red }\n')
    writeFileSync(
      join(root, 'app/page.tsx'),
      'import "../components/button.module.css"\nexport default function Page() { return null }\n'
    )
    const stylesheet = join(root, 'components/button.module.css')
    chmodSync(stylesheet, 0)
    try {
      const loaded = await loadProject(root)
      expect(loaded.ok).toBe(true)
      if (!loaded.ok) {
        return
      }
      expect(loaded.unreadable).toContain('components/button.module.css')
      expect(loaded.graph.nodes.some((node) => node.id === 'route:/')).toBe(true)
    } finally {
      chmodSync(stylesheet, 0o644)
    }
  })

  it('reports an unreadable folder and still loads the rest of the project', async () => {
    if (!canTestPermissions()) {
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'carbonide-unreadable-dir-'))
    writeMiniProject(root, ['package.json', 'app/page.tsx', 'lib/greet.ts'])
    const folder = join(root, 'lib')
    chmodSync(folder, 0)
    try {
      const loaded = await loadProject(root)
      expect(loaded.ok).toBe(true)
      if (!loaded.ok) {
        return
      }
      expect(loaded.unreadable).toContain('lib')
      expect(loaded.graph.nodes.some((node) => node.id === 'route:/')).toBe(true)
      expect(loaded.graph.nodes.some((node) => node.file === 'lib/greet.ts')).toBe(false)
    } finally {
      chmodSync(folder, 0o755)
    }
  })

  it('refuses a project without next', async () => {
    const loaded = await loadProject(join(fixturesDir, 'not-next'))
    expect(loaded.ok).toBe(false)
    if (loaded.ok) {
      return
    }
    expect(loaded.error).toContain('not a Next.js app')
  })

  it('loads Pages Router index and API files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-pages-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'pages/api'), { recursive: true })
    writeFileSync(
      join(root, 'pages/index.tsx'),
      'export default function Home() { return <p>home</p> }\n'
    )
    writeFileSync(
      join(root, 'pages/api/hello.ts'),
      "export default function handler(_req: unknown, res: { end(body: string): void }) { res.end('ok') }\n"
    )
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.graph.nodes.some((node) => node.id === 'route:/')).toBe(true)
    expect(loaded.graph.nodes.some((node) => node.id === 'endpoint:/api/hello')).toBe(true)
  })

  it('keeps route ids stable after a file rewrite', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-reload-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'app'), { recursive: true })
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    const first = await loadProject(root)
    writeFileSync(
      join(root, 'app/page.tsx'),
      'export default function Page() { return "saved" }\nexport function extra() { return 1 }\n'
    )
    const second = await loadProject(root)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) {
      return
    }
    expect(second.graph.nodes.some((node) => node.id === 'route:/')).toBe(true)
    expect(second.graph.nodes.some((node) => node.label === 'extra')).toBe(true)
  })

  it('skips private App Router folders and keeps nested slot pages', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-private-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'app/_components'), { recursive: true })
    mkdirSync(join(root, 'app/@team/settings'), { recursive: true })
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    writeFileSync(
      join(root, 'app/_components/page.tsx'),
      'export default function Hidden() { return null }\n'
    )
    writeFileSync(join(root, 'app/@team/page.tsx'), 'export default function Team() { return null }\n')
    writeFileSync(
      join(root, 'app/@team/settings/page.tsx'),
      'export default function Settings() { return null }\n'
    )
    writeFileSync(join(root, 'proxy.ts'), 'export function proxy() {}\n')
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.graph.nodes.some((node) => node.id === 'route:/_components')).toBe(false)
    expect(loaded.graph.nodes.some((node) => node.id === 'slot:app/@team')).toBe(true)
    expect(loaded.graph.nodes.some((node) => node.id === 'slot:app/@team/settings')).toBe(true)
    expect(loaded.graph.nodes.some((node) => node.id === 'middleware:proxy.ts')).toBe(true)
    expect(loaded.graph.nodes.find((node) => node.id === 'middleware:proxy.ts')?.label).toBe('proxy')
    expect(loaded.graph.nodes.find((node) => node.id === 'slot:app/@team')?.label).toBe('@team')
    expect(loaded.graph.nodes.find((node) => node.id === 'slot:app/@team/settings')?.label).toBe(
      '@team/settings'
    )
  })

  it('resolves dotted imports, baseUrl paths, and imported call targets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-resolve-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@/*': ['*'], '@/ui/*': ['./components/*'] }
        }
      })
    )
    mkdirSync(join(root, 'app'), { recursive: true })
    mkdirSync(join(root, 'lib'), { recursive: true })
    mkdirSync(join(root, 'components'), { recursive: true })
    mkdirSync(join(root, 'content'), { recursive: true })
    writeFileSync(
      join(root, 'app/page.tsx'),
      [
        'import { greet } from "@/lib/user.service"',
        'import { Button } from "@/ui/Button"',
        'import Intro from "../content/intro.mdx"',
        'export default function Page() {',
        '  greet("hi")',
        '  Button()',
        '  return Intro',
        '}'
      ].join('\n')
    )
    writeFileSync(join(root, 'lib/user.service.ts'), 'export function greet(name: string) { return name }\n')
    writeFileSync(join(root, 'lib/other.ts'), 'export function redirect() { return 1 }\n')
    writeFileSync(join(root, 'components/Button.tsx'), 'export function Button() { return null }\n')
    writeFileSync(join(root, 'content/intro.mdx'), '# Intro\n')
    mkdirSync(join(root, 'app/about'), { recursive: true })
    writeFileSync(
      join(root, 'app/about/page.tsx'),
      'export default function About() { redirect(); return null }\n'
    )
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(
      loaded.graph.edges.some(
        (edge) =>
          edge.kind === 'imports' &&
          edge.from === 'route:/' &&
          edge.to === 'file:lib/user.service.ts'
      )
    ).toBe(true)
    expect(
      loaded.graph.edges.some(
        (edge) =>
          edge.kind === 'imports' && edge.from === 'route:/' && edge.to === 'file:components/Button.tsx'
      )
    ).toBe(true)
    expect(
      loaded.graph.edges.some(
        (edge) =>
          edge.kind === 'imports' &&
          edge.from === 'route:/' &&
          edge.to === 'content:content/intro.mdx'
      )
    ).toBe(true)
    expect(
      loaded.graph.edges.some(
        (edge) => edge.kind === 'calls' && edge.to.includes(':greet:')
      )
    ).toBe(true)
    expect(
      loaded.graph.edges.some(
        (edge) => edge.kind === 'calls' && edge.to.includes(':redirect:')
      )
    ).toBe(false)
  })

  it('prefers a directory index over a style file for an extensionless import', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-probe-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'app'), { recursive: true })
    mkdirSync(join(root, 'widget'), { recursive: true })
    writeFileSync(
      join(root, 'app/page.tsx'),
      'import Widget from "../widget"\nexport default function Page() { return Widget }\n'
    )
    writeFileSync(join(root, 'widget.css'), 'body { color: red }\n')
    writeFileSync(join(root, 'widget/index.tsx'), 'export default function Widget() { return null }\n')
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(
      loaded.graph.edges.some(
        (edge) =>
          edge.kind === 'imports' && edge.from === 'route:/' && edge.to === 'file:widget/index.tsx'
      )
    ).toBe(true)
    expect(
      loaded.graph.edges.some(
        (edge) => edge.kind === 'imports' && edge.from === 'route:/' && edge.to === 'style:widget.css'
      )
    ).toBe(false)
  })

  it('does not inventory a symbolic link to a file outside the project', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-link-'))
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'app'), { recursive: true })
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    writeFileSync(join(outside, 'secret.ts'), 'export function leaked() { return 1 }\n')
    symlinkSync(join(outside, 'secret.ts'), join(root, 'app/secret.ts'))
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.graph.nodes.some((node) => node.file === 'app/secret.ts')).toBe(false)
    expect(loaded.graph.nodes.some((node) => node.label === 'leaked')).toBe(false)
  })

  it('does not rewrite a literal backslash in a POSIX filename into a nested path', async () => {
    if (process.platform === 'win32') {
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'carbonide-backslash-'))
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-backslash-out-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'app'), { recursive: true })
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    writeFileSync(join(outside, 'secret.ts'), 'export function leaked() { return 1 }\n')
    const outsideName = outside.slice(outside.lastIndexOf('/') + 1)
    const sneaky = `..\\${outsideName}\\secret.ts`
    writeFileSync(join(root, sneaky), 'export function inside() { return 1 }\n')
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.graph.nodes.some((node) => node.label === 'leaked')).toBe(false)
    expect(loaded.graph.nodes.some((node) => node.file === sneaky)).toBe(true)
  })

  it('keeps a nested coverage route and reads aliases from jsconfig.json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-jsconfig-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(
      join(root, 'jsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['*'] } } })
    )
    mkdirSync(join(root, 'app/coverage'), { recursive: true })
    mkdirSync(join(root, 'lib'), { recursive: true })
    writeFileSync(
      join(root, 'app/page.tsx'),
      'import { greet } from "@/lib/greet"\nexport default function Page() { greet(); return null }\n'
    )
    writeFileSync(
      join(root, 'app/coverage/page.tsx'),
      'export default function Coverage() { return null }\n'
    )
    writeFileSync(join(root, 'lib/greet.ts'), 'export function greet() { return 1 }\n')
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.graph.nodes.some((node) => node.id === 'route:/coverage')).toBe(true)
    expect(
      loaded.graph.edges.some(
        (edge) => edge.kind === 'imports' && edge.from === 'route:/' && edge.to === 'file:lib/greet.ts'
      )
    ).toBe(true)
    expect(loaded.graph.nodes.find((node) => node.id === 'file:lib/greet.ts')?.showOnApp).toBe(true)
  })

  it('does not follow a linked tsconfig.json outside the project', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-tsconfig-link-'))
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-tsconfig-out-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'app'), { recursive: true })
    mkdirSync(join(root, 'lib'), { recursive: true })
    writeFileSync(
      join(root, 'app/page.tsx'),
      'import { greet } from "@/lib/greet"\nexport default function Page() { return null }\n'
    )
    writeFileSync(join(root, 'lib/greet.ts'), 'export function greet() { return 1 }\n')
    writeFileSync(
      join(outside, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['*'] } } })
    )
    symlinkSync(join(outside, 'tsconfig.json'), join(root, 'tsconfig.json'))
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(
      loaded.graph.edges.some(
        (edge) => edge.kind === 'imports' && edge.from === 'route:/' && edge.to === 'file:lib/greet.ts'
      )
    ).toBe(false)
  })

  it('adds doc and symbol on nodes and keeps source hashes in the load result', async () => {
    const loaded = await loadProject(join(fixturesDir, 'mini-next'))
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    const greet = loaded.graph.nodes.find((node) => node.id === 'fn:lib/greet.ts::greet:0')
    expect(greet?.symbol).toBe('greet')
    expect(greet?.doc).toBeNull()
    expect(loaded.graph.nodes.find((node) => node.id === 'file:lib/greet.ts')?.symbol).toBeNull()
    expect(loaded.hashes).toBeDefined()
    expect(loaded.hashes?.().files['lib/greet.ts']).toEqual(expect.any(String))
    expect(loaded.hashes?.().symbols['fn:lib/greet.ts::greet:0']).toEqual(expect.any(String))
    expect(loaded.hashes?.().groups['feat:shared:lib']).toEqual(expect.any(String))
    expect(JSON.stringify(loaded.graph).includes('sourceHash')).toBe(false)
    expect(JSON.stringify(loaded.graph).includes(loaded.hashes?.().files['lib/greet.ts'] ?? 'missing')).toBe(
      false
    )
  })

  it('changes a group hash when a member joins or leaves, and not when a member is edited', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-group-hash-'))
    mkdirSync(join(root, 'app'))
    mkdirSync(join(root, 'lib'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    writeFileSync(join(root, 'lib/greet.ts'), 'export function greet() { return 1 }\n')
    writeFileSync(
      join(root, 'app/page.tsx'),
      'import { greet } from "../lib/greet"\nexport default function Page() { greet(); return null }\n'
    )

    const first = await loadProject(root)
    expect(first.ok).toBe(true)
    if (!first.ok) {
      return
    }
    expect(first.hashes).toBeDefined()
    if (!first.hashes) {
      return
    }
    const group = first.hashes().groups['feat:shared:lib']
    const fileHash = first.hashes().files['lib/greet.ts']

    writeFileSync(join(root, 'lib/greet.ts'), 'export function greet() { return 2 }\n')
    const edited = await loadProject(root)
    expect(edited.ok).toBe(true)
    if (!edited.ok) {
      return
    }
    expect(edited.hashes).toBeDefined()
    if (!edited.hashes) {
      return
    }
    expect(edited.hashes().groups['feat:shared:lib']).toBe(group)
    expect(edited.hashes().groups['cap:shared']).toBe(first.hashes().groups['cap:shared'])
    expect(edited.hashes().files['lib/greet.ts']).not.toBe(fileHash)

    writeFileSync(join(root, 'lib/wave.ts'), 'export function wave() { return 1 }\n')
    writeFileSync(
      join(root, 'app/page.tsx'),
      [
        'import { greet } from "../lib/greet"',
        'import { wave } from "../lib/wave"',
        'export default function Page() { greet(); wave(); return null }'
      ].join('\n')
    )
    const added = await loadProject(root)
    expect(added.ok).toBe(true)
    if (!added.ok) {
      return
    }
    expect(added.hashes).toBeDefined()
    if (!added.hashes) {
      return
    }
    expect(added.hashes().groups['feat:shared:lib']).not.toBe(group)
    expect(added.hashes().groups['cap:shared']).not.toBe(first.hashes().groups['cap:shared'])
  })

  it('skips a file that cannot be hashed and still hashes the others', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-deep-hash-'))
    mkdirSync(join(root, 'app'))
    mkdirSync(join(root, 'lib'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    writeFileSync(
      join(root, 'lib/deep.ts'),
      `export function greet() { return 1 }\nexport const deep = ${Array(20000).fill('1').join(' + ')}\n`
    )
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.hashes?.().files['lib/deep.ts']).toBeUndefined()
    expect(loaded.hashes?.().files['app/page.tsx']).toEqual(expect.any(String))
    expect(loaded.hashes?.().symbols['fn:lib/deep.ts::greet:0']).toEqual(expect.any(String))
  })

  it('keeps an oversized stylesheet in the graph without a doc or a hash', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-large-css-'))
    mkdirSync(join(root, 'app'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(
      join(root, 'app/page.tsx'),
      'import "./large.css"\nimport "./small.css"\nexport default function Page() { return null }\n'
    )
    writeFileSync(join(root, 'app/small.css'), '/* Small sheet. */\n')
    writeFileSync(join(root, 'app/large.css'), `/* Large sheet. */\n${'a{}\n'.repeat(300000)}`)
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    const doc = (id: string): string | null | undefined =>
      loaded.graph.nodes.find((node) => node.id === id)?.doc
    expect(doc('style:app/small.css')).toBe('Small sheet.')
    expect(doc('style:app/large.css')).toBeNull()
    expect(loaded.hashes?.().files['app/small.css']).toEqual(expect.any(String))
    expect(loaded.hashes?.().files['app/large.css']).toBeUndefined()
    expect(loaded.unreadable).toEqual([])
  })

  it('keeps an oversized code file in the graph with its symbols, but does not hash it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-large-code-'))
    mkdirSync(join(root, 'app'))
    mkdirSync(join(root, 'lib'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    writeFileSync(
      join(root, 'lib/bundle.js'),
      `export function greet() { return 1 }\n/* ${'x'.repeat(HASH_TEXT_LIMIT)} */\n`
    )
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    const symbol = 'fn:lib/bundle.js::greet:0'
    expect(loaded.graph.nodes.some((node) => node.id === symbol)).toBe(true)
    const hashes = loaded.hashes?.()
    expect(Object.keys(hashes?.files ?? {})).toEqual(['app/page.tsx'])
    expect(hashes?.symbols[symbol]).toBeUndefined()
  })

  it('does not read binary files while collecting brief facts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-binary-facts-'))
    mkdirSync(join(root, 'app'))
    mkdirSync(join(root, 'public'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    writeFileSync(join(root, 'public/demo.mp4'), Buffer.from([0, 1, 2, 3, 4, 5]))
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.hashes?.().files['public/demo.mp4']).toBeUndefined()
    expect(loaded.unreadable).toEqual([])
  })

  it('puts docs and symbols on file, style, class, method, and duplicate nodes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-brief-nodes-'))
    mkdirSync(join(root, 'app'))
    mkdirSync(join(root, 'lib'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'content'))
    writeFileSync(join(root, 'app/globals.css'), '/* Shared colors. */\nbody {}\n')
    writeFileSync(join(root, 'content/intro.mdx'), '{/* Product introduction. */}\n# Intro\n')
    writeFileSync(join(root, 'next.config.mjs'), '/** Image hosts. */\nexport default {}\n')
    mkdirSync(join(root, 'app/about'))
    writeFileSync(join(root, 'app/about/page.mdx'), '{/* About page. */}\n# About\n')
    writeFileSync(
      join(root, 'app/page.tsx'),
      '// Home page.\nimport "./globals.css"\nexport default function Page() { return null }\n'
    )
    writeFileSync(
      join(root, 'lib/button.ts'),
      [
        '/** Draws buttons. */',
        'export class Button {',
        '  /** Draws one. */',
        '  render() { return 1 }',
        '}',
        'export function greet() { return 1 }',
        '/** Greets again. */',
        'export function greet() { return 2 }'
      ].join('\n')
    )
    const loaded = await loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    const facts = (id: string): unknown[] => {
      const node = loaded.graph.nodes.find((item) => item.id === id)
      return [node?.symbol, node?.doc]
    }
    expect(facts('route:/')).toEqual([null, 'Home page.'])
    expect(facts('file:app/page.tsx')).toEqual([null, 'Home page.'])
    expect(facts('config:next.config.mjs')).toEqual([null, 'Image hosts.'])
    expect(facts('route:/about')).toEqual([null, 'About page.'])
    expect(facts('style:app/globals.css')).toEqual([null, 'Shared colors.'])
    expect(facts('content:content/intro.mdx')).toEqual([null, 'Product introduction.'])
    expect(facts('class:lib/button.ts:Button:0')).toEqual(['Button', 'Draws buttons.'])
    expect(facts('fn:lib/button.ts:Button:render:0')).toEqual(['Button.render', 'Draws one.'])
    expect(facts('fn:lib/button.ts::greet:1')).toEqual(['greet#2', 'Greets again.'])
    const button = readFileSync(join(root, 'lib/button.ts'), 'utf8')
    expect(loaded.hashes?.().symbols['fn:lib/button.ts:Button:render:0']).toBe(
      sourceHash('lib/button.ts', button, 'Button.render')
    )
    expect(loaded.hashes?.().symbols['fn:lib/button.ts::greet:1']).toBe(
      sourceHash('lib/button.ts', button, 'greet#2')
    )
    expect(loaded.hashes?.().files['package.json']).toBeUndefined()
  })
})

function canTestPermissions(): boolean {
  return process.platform !== 'win32' && process.getuid?.() !== 0
}

function writeMiniProject(root: string, order: string[]): void {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
    'app/page.tsx':
      'import { greet } from "../lib/greet"\nexport default function Page() { greet(); return null }\n',
    'lib/greet.ts': 'export function greet() { return 1 }\n'
  }
  for (const path of order) {
    const full = join(root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, files[path] ?? '')
  }
}

describe('relativeInventoryPath', () => {
  it('strips a Windows leading slash after converting separators', () => {
    expect(relativeInventoryPath('C:\\proj', 'C:\\proj\\app\\page.tsx', 'win32')).toBe('app/page.tsx')
  })

  it('keeps a POSIX backslash as part of the file name', () => {
    expect(relativeInventoryPath('/proj', '/proj/app\\page.tsx', 'linux')).toBe('app\\page.tsx')
  })
})

describe('structuralNodes', () => {
  it('strips route groups and keeps dynamic segments', () => {
    const nodes = structuralNodes(['app/(marketing)/about/page.tsx', 'app/blog/[slug]/page.tsx'])
    expect(nodes.find((node) => node.file.endsWith('about/page.tsx'))?.label).toBe('/about')
    expect(nodes.find((node) => node.file.endsWith('[slug]/page.tsx'))?.label).toBe('/blog/[slug]')
  })
})
