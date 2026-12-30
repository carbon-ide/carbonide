import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type BigIntStats
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadProject } from './load'

const hooks = vi.hoisted(() => ({
  afterListing: undefined as (() => void) | undefined,
  beforeRead: undefined as (() => void) | undefined,
  hideDescriptorPaths: false,
  hideFileIds: false
}))

vi.mock('../../graph/discover', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../graph/discover')>()
  return {
    ...actual,
    inventory: (root: string) => {
      const listed = actual.inventory(root)
      hooks.afterListing?.()
      return listed
    }
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  function withoutFileId<T>(stat: T): T {
    if (hooks.hideFileIds && typeof (stat as BigIntStats).ino === 'bigint') {
      ;(stat as BigIntStats).ino = 0n
    }
    return stat
  }
  return {
    ...actual,
    fstatSync: ((...args: Parameters<typeof actual.fstatSync>) =>
      withoutFileId(actual.fstatSync(...args))) as typeof actual.fstatSync,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) =>
      withoutFileId(actual.lstatSync(...args))) as typeof actual.lstatSync,
    readSync: ((...args: Parameters<typeof actual.readSync>) => {
      hooks.beforeRead?.()
      return actual.readSync(...args)
    }) as typeof actual.readSync,
    realpathSync: ((path: string) => {
      if (hooks.hideDescriptorPaths && path.startsWith('/proc/self/fd/')) {
        throw Object.assign(new Error('descriptor path unavailable'), { code: 'ENOENT' })
      }
      return actual.realpathSync(path)
    }) as typeof actual.realpathSync
  }
})

afterEach(() => {
  hooks.afterListing = undefined
  hooks.beforeRead = undefined
  hooks.hideDescriptorPaths = false
  hooks.hideFileIds = false
})

function makeProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'carbonide-swapped-'))
  mkdirSync(join(root, 'app/docs'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
  // A stylesheet is in the graph only when a code file imports it.
  writeFileSync(
    join(root, 'app/page.tsx'),
    'import "./docs/swapped.css"\nexport default function Page() { return null }\n'
  )
  for (const [path, text] of Object.entries(files)) {
    writeFileSync(join(root, path), text)
  }
  return root
}

function swapForLink(path: string, target: string): void {
  rmSync(path)
  symlinkSync(target, path)
}

async function load(root: string) {
  const loaded = await loadProject(root)
  if (!loaded.ok) {
    throw new Error(loaded.error)
  }
  return loaded
}

const CODE = {
  kind: 'code file',
  path: 'app/docs/swapped.ts',
  text: (word: string) => `/** ${word} words. */\nexport function ${word}() { return 1 }\n`
}
const STYLE = {
  kind: 'stylesheet',
  path: 'app/docs/swapped.css',
  text: (word: string) => `/* ${word} words. */\n`
}
const MDX = {
  kind: 'MDX file',
  path: 'app/docs/page.mdx',
  text: (word: string) => `{/* ${word} words. */}\n# ${word}\n`
}

const DRIVES = [
  { how: '', hideDescriptorPaths: false, hideFileIds: false },
  { how: ' without descriptor paths', hideDescriptorPaths: true, hideFileIds: false },
  { how: ' without file IDs', hideDescriptorPaths: true, hideFileIds: true }
]

describe('loadProject with files that change between listing and reading', () => {
  for (const { kind, path, text } of [CODE, STYLE, MDX]) {
    for (const { how, hideDescriptorPaths, hideFileIds } of DRIVES) {
      it(`does not read a ${kind} swapped for an outside link${how}`, async () => {
        const root = makeProject({ [path]: text('original') })
        // Its text reaches the graph when nothing is swapped.
        expect(JSON.stringify((await load(root)).graph)).toContain('original words')

        const secret = join(mkdtempSync(join(tmpdir(), 'carbonide-away-')), 'secret.txt')
        writeFileSync(secret, text('leaked'))
        hooks.hideDescriptorPaths = hideDescriptorPaths
        hooks.hideFileIds = hideFileIds
        hooks.afterListing = () => swapForLink(join(root, path), secret)
        const loaded = await load(root)
        expect(JSON.stringify(loaded.graph)).not.toContain('leaked')
        expect(loaded.unreadable).toEqual([path])
        expect(loaded.hashes?.().files[path]).toBeUndefined()
        expect(loaded.graph.nodes.some((node) => node.id === 'route:/')).toBe(true)
      })

      it(`does not read a ${kind} in a folder swapped for an outside link${how}`, async () => {
        const root = makeProject({ [path]: text('original') })
        const folder = join(root, dirname(path))
        const away = mkdtempSync(join(tmpdir(), 'carbonide-away-'))
        writeFileSync(join(away, basename(path)), text('leaked'))
        hooks.hideDescriptorPaths = hideDescriptorPaths
        hooks.hideFileIds = hideFileIds
        hooks.afterListing = () => {
          renameSync(folder, `${folder}-moved`)
          symlinkSync(away, folder)
        }
        const loaded = await load(root)
        expect(JSON.stringify(loaded.graph)).not.toContain('leaked')
        expect(loaded.unreadable).toEqual([path])
      })
    }
  }

  it('does not read a file swapped for a link to a file the list leaves out', async () => {
    const root = makeProject({ [CODE.path]: CODE.text('original'), '.env': CODE.text('leaked') })
    hooks.afterListing = () => swapForLink(join(root, CODE.path), join(root, '.env'))
    const loaded = await load(root)
    expect(JSON.stringify(loaded.graph)).not.toContain('leaked')
    expect(loaded.unreadable).toEqual([CODE.path])
  })

  for (const { kind, path, text } of [STYLE, MDX]) {
    it(`does not read a ${kind} that grows past the limit after it was listed`, async () => {
      const root = makeProject({ [path]: text('original') })
      hooks.afterListing = () => appendFileSync(join(root, path), 'a{}\n'.repeat(300_000))
      const loaded = await load(root)
      expect(JSON.stringify(loaded.graph)).not.toContain('original words')
      expect(loaded.graph.nodes.some((node) => node.file === path)).toBe(true)
      expect(loaded.hashes?.().files[path]).toBeUndefined()
      expect(loaded.unreadable).toEqual([])
    })
  }

  for (const { kind, path, text } of [STYLE, MDX]) {
    it(`reads only the checked size of a ${kind} that grows during the read`, async () => {
      const root = makeProject({ [path]: text('original') })
      const original = (await load(root)).hashes?.().files[path]
      expect(original).toEqual(expect.any(String))
      hooks.afterListing = () => {
        // The file in app/docs is the first one that is read after the listing.
        hooks.beforeRead = () => {
          hooks.beforeRead = undefined
          appendFileSync(join(root, path), 'a{}\n'.repeat(300_000))
        }
      }
      const loaded = await load(root)
      expect(hooks.beforeRead).toBeUndefined()
      expect(loaded.unreadable).toEqual([])
      expect(loaded.hashes?.().files[path]).toBe(original)
    })
  }

  it('opens a project on a drive that reports no file IDs', async () => {
    const root = makeProject({
      [CODE.path]: CODE.text('code'),
      [STYLE.path]: STYLE.text('style'),
      [MDX.path]: MDX.text('mdx')
    })
    hooks.hideDescriptorPaths = true
    hooks.hideFileIds = true
    const loaded = await load(root)
    expect(loaded.unreadable).toEqual([])
    for (const word of ['code', 'style', 'mdx']) {
      expect(JSON.stringify(loaded.graph)).toContain(`${word} words`)
    }
  })

  for (const { how, hideDescriptorPaths, hideFileIds } of DRIVES) {
    it(`reads the new file when an editor replaces a file during the read${how}`, async () => {
      const root = makeProject({ [CODE.path]: CODE.text('original') })
      const target = join(root, CODE.path)
      hooks.hideDescriptorPaths = hideDescriptorPaths
      hooks.hideFileIds = hideFileIds
      hooks.afterListing = () => {
        // The code file is the first one that is read after the listing.
        hooks.beforeRead = () => {
          hooks.beforeRead = undefined
          writeFileSync(`${target}.tmp`, CODE.text('saved'))
          renameSync(`${target}.tmp`, target)
        }
      }
      const loaded = await load(root)
      expect(hooks.beforeRead).toBeUndefined()
      expect(loaded.unreadable).toEqual([])
      expect(JSON.stringify(loaded.graph)).toContain('saved words')
      expect(JSON.stringify(loaded.graph)).not.toContain('original words')
    })
  }
})
