import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, describe, it, vi } from 'vitest'
import { git } from './briefs/testkit'
import { watchProject } from './watch'

const chokidar = vi.hoisted(() => ({ watch: vi.fn() }))
vi.mock('chokidar', () => chokidar)

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'carbonide-watch-ignored-'))
  const write = (path: string, text = 'export {}\n'): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  git(root, 'init', '-q')
  write('.gitignore', '.built/\n.carbon/\n')
  write('app/page.tsx')
  write('.built/a/index.js')
  const events = Object.assign(new EventEmitter(), { close: async () => undefined })
  chokidar.watch.mockReturnValue(events)
  const reported: string[][] = []
  const all: string[] = []
  const watcher = watchProject(
    root,
    (paths, forMap = paths) => {
      all.push(...paths.map((path) => path.slice(root.length + 1)))
      if (forMap.length > 0) {
        reported.push(forMap)
      }
    },
    60_000
  )
  /** Closing reports what is waiting. Gives the changes that count for the map. */
  const report = async (event: string, ...paths: string[]): Promise<string[][]> => {
    paths.forEach((path) => events.emit(event, join(root, path)))
    await watcher.close()
    return reported.splice(0).map((group) => group.map((path) => path.slice(root.length + 1)))
  }
  return { root, write, report, all }
}

describe('changes in folders that git ignores', () => {
  it('still reports them for the open files and the list of files', async () => {
    const { report, all } = setup()
    await report('change', '.built/a/index.js')
    expect(all).toEqual(['.built/a/index.js'])
  })

  it('leaves them out for the map and keeps the others', async () => {
    const { report } = setup()
    expect(await report('change', '.built/a/index.js')).toEqual([])
    expect(await report('change', '.built/a/index.js', 'app/page.tsx')).toEqual([['app/page.tsx']])
  })

  it('leaves out a folder that is new, and one that was removed', async () => {
    const { root, write, report } = setup()
    write('web/.built/b.js')
    expect(await report('add', 'web/.built/b.js')).toEqual([])
    rmSync(join(root, '.built'), { recursive: true })
    expect(await report('unlink', '.built/a/index.js')).toEqual([])
  })

  it('leaves out a removed folder whose files are reported after another change', async () => {
    const { root, write, report } = setup()
    rmSync(join(root, '.built'), { recursive: true })
    expect(await report('change', 'app/page.tsx')).toEqual([['app/page.tsx']])
    expect(await report('unlink', '.built/a/index.js')).toEqual([])
    write('.gitignore', '')
    write('.built/a/index.js')
    expect(await report('change', '.gitignore')).toEqual([['.gitignore']])
    expect(await report('change', '.built/a/index.js')).toEqual([['.built/a/index.js']])
  })

  it('reports the removal of the last tracked file, which makes its folder an ignored one', async () => {
    const { root, write, report } = setup()
    write('.gitignore', '.built/\ngen/\n')
    write('gen/client.ts')
    write('gen/other.ts')
    git(root, 'add', '-f', 'gen/client.ts')
    expect(await report('add', 'gen/client.ts')).toEqual([['gen/client.ts']])
    git(root, 'rm', '-q', '-f', 'gen/client.ts')
    expect(await report('unlink', 'gen/client.ts')).toEqual([['gen/client.ts']])
    expect(await report('change', 'gen/other.ts')).toEqual([])
  })

  it('reports a folder again when its rule is gone', async () => {
    const { write, report } = setup()
    write('.gitignore', '')
    expect(await report('change', '.gitignore')).toEqual([['.gitignore']])
    expect(await report('change', '.built/a/index.js')).toEqual([['.built/a/index.js']])
  })

  it('reports the briefs, also when git ignores them', async () => {
    const { write, report } = setup()
    write('.carbon/briefs/a.md')
    expect(await report('change', '.carbon/briefs/a.md')).toEqual([['.carbon/briefs/a.md']])
    expect(await report('change', '.carbon/briefs/a.md', '.built/a/index.js')).toEqual([['.carbon/briefs/a.md']])
  })
})
