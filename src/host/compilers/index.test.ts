import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { EMPTY_GRAPH } from '../../shared/graph'
import { COMPILERS, detectProject, loadCompiledProject } from './index'
import type { GraphCompiler } from './types'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '../../../fixtures')

describe('compiler list', () => {
  it('detects and loads a fake second compiler without host changes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-fake-compiler-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fake' }))
    const fake: GraphCompiler = {
      id: 'fake',
      async detect(path) {
        return path === root ? { ok: true } : { ok: false, code: 'not-fake', error: 'not fake' }
      },
      async load() {
        return {
          ok: true,
          graph: {
            nodes: [
              {
                id: 'file:fake.ts',
                kind: 'module',
                role: '',
                label: 'fake.ts',
                file: 'fake.ts',
                snippet: '',
                badges: [],
                parent: null,
                showOnApp: true,
                group: null,
                doc: null,
                symbol: null
              }
            ],
            edges: [],
            groups: []
          },
          unreadable: []
        }
      }
    }

    const compilers = [fake, ...COMPILERS]
    await expect(detectProject(root, compilers)).resolves.toEqual({ ok: true })
    const loaded = await loadCompiledProject(root, compilers)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.graph.nodes[0]?.id).toBe('file:fake.ts')
    expect(JSON.stringify(loaded.graph).includes(root)).toBe(false)
  })

  it('rejects a folder no compiler accepts with the current message', async () => {
    const loaded = await loadCompiledProject(join(fixturesDir, 'not-next'))
    expect(loaded).toEqual({
      ok: false,
      code: 'not-next',
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    })
    await expect(detectProject(join(fixturesDir, 'not-next'))).resolves.toEqual({
      ok: false,
      code: 'not-next',
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    })
  })

  it('keeps the Next compiler as the only built-in entry', () => {
    expect(COMPILERS.map((compiler) => compiler.id)).toEqual(['next'])
  })

  it('does not load Next when an earlier compiler accepts the folder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-next-skip-'))
    mkdirSync(join(root, 'app'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    const fake: GraphCompiler = {
      id: 'fake',
      async detect() {
        return { ok: true }
      },
      async load() {
        return { ok: true, graph: EMPTY_GRAPH, unreadable: [] }
      }
    }
    const loaded = await loadCompiledProject(root, [fake, ...COMPILERS])
    expect(loaded).toEqual({ ok: true, graph: EMPTY_GRAPH, unreadable: [] })
  })
})
