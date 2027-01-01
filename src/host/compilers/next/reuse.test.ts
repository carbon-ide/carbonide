import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as parse from '../../graph/parse'
import * as values from '../../graph/values'
import { createMapStore } from '../../map-store'
import { atOnce } from '../../turns'
import { createLoadMemory, type LoadMemory } from '../memory'
import type { LoadedMap } from '../types'
import { assembleSteps } from './assemble'
import { loadProject } from './load'

vi.mock('../../graph/parse', async (importActual) => {
  const actual = await importActual<typeof import('../../graph/parse')>()
  return { ...actual, parseFile: vi.fn(actual.parseFile) }
})
vi.mock('../../graph/values', async (importActual) => {
  const actual = await importActual<typeof import('../../graph/values')>()
  return { ...actual, createReader: vi.fn(actual.createReader) }
})

const parsed = vi.mocked(parse.parseFile)
const readers = vi.mocked(values.createReader)
let root: string

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'carbonide-reuse-')), 'shop')
  cpSync('fixtures/bike-depot', root, { recursive: true })
})

const read = (path: string): string => readFileSync(join(root, path), 'utf8')
const write = (path: string, text: string): void => {
  mkdirSync(join(root, path, '..'), { recursive: true })
  writeFileSync(join(root, path), text)
}
const change = (path: string, from: string, to: string): void => {
  const text = read(path)
  expect(text).toContain(from)
  write(path, text.replace(from, to))
}

async function load(memory?: LoadMemory): Promise<LoadedMap> {
  parsed.mockClear()
  readers.mockClear()
  const loaded = await loadProject(root, undefined, undefined, { memory })
  if (!loaded.ok) {
    throw new Error(loaded.error)
  }
  return loaded
}

/** Reads with the memory, compares the map with the one of a full read, and gives the files that were parsed. */
async function expectSame(memory: LoadMemory): Promise<string[]> {
  const again = await load(memory)
  const paths = parsed.mock.calls.map(([path]) => path)
  expect(again.parsed).toBe(paths.length)
  const full = await load()
  expect(again.graph).toStrictEqual(full.graph)
  expect(again.unreadable).toEqual(full.unreadable)
  return paths
}

const LINK = "import Link from 'next/link'\n"

/** One after the other, each on top of the ones before. */
const CHANGES: Array<[name: string, parsed: string[], change: () => void]> = [
  ['a changed function', ['lib/bikes.ts'], () => write('lib/bikes.ts', `${read('lib/bikes.ts')}\nexport function added() { return 1 }\n`)],
  ['a new export that hides another one', ['components/bike/index.ts'], () => write('components/bike/index.ts', `${LINK}export const BikeHeader = () => <Link href="/help">Help</Link>\n`)],
  ['a changed link in a component of all pages', ['components/Sidebar.tsx'], () => write('components/Sidebar.tsx', `${LINK}export function Sidebar() { return <aside><Link href="/help">Help</Link></aside> }\n`)],
  ['a renamed file', ['lib/people.ts'], () => renameSync(join(root, 'lib/riders.ts'), join(root, 'lib/people.ts'))],
  ['a removed file', [], () => rmSync(join(root, 'components/OpenBikeButton.tsx'))],
  ['the file that is back', ['components/OpenBikeButton.tsx'], () => cpSync('fixtures/bike-depot/components/OpenBikeButton.tsx', join(root, 'components/OpenBikeButton.tsx'))],
  ['a new file that takes the place of a folder', ['components/bike.tsx'], () => write('components/bike.tsx', `${LINK}export const BikeHeader = () => <Link href="/login">Sign in</Link>\n`)],
  ['a new page', ['app/imprint/page.tsx'], () => write('app/imprint/page.tsx', `${LINK}export default function Page() { return <Link href="/help">Help</Link> }\n`)],
  ['a page that is gone', [], () => rmSync(join(root, 'app/help'), { recursive: true })],
  ['a changed next.config', ['next.config.ts'], () => write('next.config.ts', "export default { redirects: async () => [{ source: '/help', destination: '/login', permanent: true }] }\n")],
  ['a changed proxy', ['proxy.ts'], () => write('proxy.ts', "import { NextResponse } from 'next/server'\nexport function proxy(request) { if (request.nextUrl.pathname.startsWith('/bikes') && !request.cookies.get('session')) return NextResponse.redirect(new URL('/login', request.url)) }\n")],
  ['a style sheet', [], () => write('app/new.css', '/* One. */\n')],
  ['a changed tsconfig.json', [], () => write('tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./lib/*"] } } }')],
  ['a tsconfig.json that is back', [], () => cpSync('fixtures/bike-depot/tsconfig.json', join(root, 'tsconfig.json'))]
]

describe('a read after a change', () => {
  it('parses one file when one changed, and no file when none did', async () => {
    const memory = createLoadMemory()
    expect((await load(memory)).parsed).toBeGreaterThan(50)
    expect(await expectSame(memory)).toEqual([])
    write('lib/bikes.ts', `${read('lib/bikes.ts')}\n// Changed.\n`)
    expect(await expectSame(memory)).toEqual(['lib/bikes.ts'])
  })

  it('gives the map of a full read after one change after the other', async () => {
    const memory = createLoadMemory()
    await load(memory)
    for (const [name, files, apply] of CHANGES) {
      apply()
      expect([name, await expectSame(memory)]).toEqual([name, files])
    }
  })

  it('does so too when what it remembers was saved in between', async () => {
    const store = createMapStore({ folder: join(root, '..', 'maps'), version: '1', delayMs: 0 })
    const first = await load(createLoadMemory())
    let last = first
    for (const [name, files, apply] of [['nothing', [], () => undefined] as const, ...CHANGES]) {
      store.save(root, { graph: last.graph, unreadable: last.unreadable, files: last.files!, remembered: last.remembered })
      await vi.waitFor(() => expect(store.read(root)?.files).toEqual(last.files), { timeout: 15_000, interval: 5 })
      expect(store.read(root)).toStrictEqual({ graph: last.graph, unreadable: last.unreadable, files: last.files })
      const remembered = store.readRemembered(root)
      expect(remembered).toStrictEqual(last.remembered)
      apply()
      const memory = createLoadMemory(() => remembered)
      last = await load(memory)
      expect([name, parsed.mock.calls.map(([path]) => path)]).toEqual([name, files])
      expect(last.graph).toStrictEqual((await load()).graph)
    }
  })

  it('follows only the links that the change can affect', async () => {
    const memory = createLoadMemory()
    await load(memory)
    // One reader is always for the config.
    const followed = async (): Promise<number> => {
      await load(memory)
      return readers.mock.calls.length - 1
    }
    expect(await followed()).toBe(0)
    write('app/help/page.tsx', `${LINK}export default function Page() { return <Link href="/bikes">Bikes</Link> }\n`)
    expect(await followed()).toBe(1)
    write('lib/unused.ts', 'export const unused = 1\n')
    expect(await followed()).toBe(0)
    // The addresses of the pages are what the proxy is read for.
    write('app/imprint/page.tsx', 'export default function Page() { return null }\n')
    expect(await followed()).toBe(1)
  })

  it('remembers nothing of files that are gone, and no syntax tree', async () => {
    const memory = createLoadMemory()
    await load(memory)
    rmSync(join(root, 'components/OpenBikeButton.tsx'))
    rmSync(join(root, 'app/help'), { recursive: true })
    await load(memory)
    const { files, origins } = memory.get()
    expect([...files.keys()].filter((path) => /OpenBikeButton|app\/help/.test(path))).toEqual([])
    expect([...origins.keys()].filter((key) => key.includes('app/help'))).toEqual([])
    const all = { files: [...files], origins: [...origins] }
    expect(JSON.parse(JSON.stringify(all))).toEqual(all)
  })

  it('can be stopped, and what it found out until then is used', async () => {
    const memory = createLoadMemory()
    const controller = new AbortController()
    const loaded = await loadProject(root, (step, done, total) => step === 'parse' && done === total && controller.abort(), undefined, {
      memory,
      signal: controller.signal
    })
    expect(loaded).toMatchObject({ ok: false, isStopped: true })
    expect(await expectSame(memory)).toEqual([])
  })
})

describe('each file of the sample project', () => {
  it('can be emptied, removed and brought back without a difference to a full read', async () => {
    const { remembered, files } = await load(createLoadMemory())
    const all = [...files!.keys()].filter((path) => path !== 'tsconfig.json')
    const code = new Map([...remembered!.files.keys()].map((path) => [path, read(path)]))
    const tsconfig = read('tsconfig.json')
    const memory = createLoadMemory()
    const assemble = (texts: ReadonlyMap<string, string>, used?: LoadMemory) => {
      const paths = all.filter((path) => !code.has(path) || texts.has(path))
      const sources = [...texts]
      return atOnce(assembleSteps({ files: paths, sources, texts: sources, tsconfig, prints: new Map(sources) }, undefined, used)).graph
    }
    assemble(code, memory)
    for (const path of code.keys()) {
      const emptied = new Map(code).set(path, '')
      const removed = new Map(code)
      removed.delete(path)
      for (const texts of [emptied, removed]) {
        expect({ path, graph: assemble(texts, memory) }).toStrictEqual({ path, graph: assemble(texts) })
      }
    }
    expect(assemble(code, memory)).toStrictEqual(assemble(code))
  })
})

/** The map of made-up files, by their path. */
function assembleFiles(files: Record<string, string>, used?: LoadMemory) {
  const sources = Object.entries(files)
  const input = { files: Object.keys(files), sources, texts: sources, tsconfig: '', prints: new Map(sources) }
  return atOnce(assembleSteps(input, undefined, used)).graph
}

describe('code that leads back to itself', () => {
  it('gives the same links whichever page is read again', () => {
    const files: Record<string, string> = {
      'lib/a.ts': "import { b } from './b'\nexport const a = b ?? '/one'\nexport const walk = (n) => (n ? walk(n - 1) : a)",
      'lib/b.ts': "import { a } from './a'\nexport const b = a ?? '/two'",
      'app/one/page.tsx': `${LINK}import { a, walk } from '../../lib/a'\nexport default () => <p><Link href={a}>A</Link><Link href={walk(9)}>W</Link></p>`,
      'app/two/page.tsx': `${LINK}import { b } from '../../lib/b'\nexport default () => <Link href={b}>B</Link>`,
      'app/three/page.tsx': `${LINK}import { a, walk } from '../../lib/a'\nimport { b } from '../../lib/b'\nexport default () => <p><Link href={walk(3)}>W</Link><Link href={b}>B</Link><Link href={a}>A</Link></p>`
    }
    const memory = createLoadMemory()
    assembleFiles(files, memory)
    for (const page of ['app/one/page.tsx', 'app/two/page.tsx', 'app/three/page.tsx']) {
      files[page] += '\n// Changed.'
      expect(assembleFiles(files, memory)).toStrictEqual(assembleFiles(files))
    }
  })
})

describe('a page or route handler whose own code stays the same', () => {
  const opens = (graph: LoadedMap['graph']) => graph.edges.filter(({ kind }) => kind === 'opens')

  it('notices that a dynamic import leads to another file', () => {
    const files: Record<string, string> = {
      'app/page.tsx': "import dynamic from 'next/dynamic'\nconst Menu = dynamic(() => import('../components/menu'))\nexport default () => <Menu />",
      'app/one/page.tsx': 'export default () => null',
      'app/two/page.tsx': 'export default () => null',
      'components/menu/index.tsx': `${LINK}export default () => <Link href="/one">One</Link>`
    }
    const memory = createLoadMemory()
    const before = assembleFiles(files, memory)
    files['components/menu.tsx'] = `${LINK}export default () => <Link href="/two">Two</Link>`
    const full = assembleFiles(files)
    expect(opens(before)).toHaveLength(1)
    expect(opens(full)).toHaveLength(1)
    expect(opens(full)).not.toEqual(opens(before))
    expect(assembleFiles(files, memory)).toStrictEqual(full)
  })

  it('notices the first redirect in code that a route handler leads to', () => {
    const files: Record<string, string> = {
      'app/page.tsx': 'export default () => <a href="/api/go">Go</a>',
      'app/one/page.tsx': 'export default () => null',
      'app/two/page.tsx': 'export default () => null',
      'app/api/go/route.ts': `import { NextResponse } from 'next/server'
import { go } from '../../../lib/go'
export const GET = (request) => go(request)
export const POST = (request) => NextResponse.redirect(new URL('/one', request.url))`,
      'lib/go.ts': "import { answer } from './answer'\nexport function go(request) { return answer(request) }",
      'lib/answer.ts': 'export function answer(request) { return null }'
    }
    const memory = createLoadMemory()
    const before = assembleFiles(files, memory)
    files['lib/answer.ts'] = `import { NextResponse } from 'next/server'
export function answer(request) { return NextResponse.redirect(new URL('/two', request.url)) }`
    const full = assembleFiles(files)
    expect(opens(full)).not.toEqual(opens(before))
    expect(assembleFiles(files, memory)).toStrictEqual(full)
  })
})
