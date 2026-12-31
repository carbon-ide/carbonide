import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { briefRequest } from '../../shared/brief-request'
import type { BriefConfirmResult, BriefSnapshot } from '../../shared/briefs'
import type { Graph } from '../../shared/graph'
import { createAgentRunHost } from '../agent-runs'
import { loadCompiledProject } from '../compilers'
import { inventory } from '../graph/discover'
import { HASH_TEXT_LIMIT, HASH_TURN_MS } from '../graph/sourceHash'
import { gitHeadStamp } from './git'
import { createBriefIndex, type BriefIndex, type BriefIndexOptions } from './index'
import {
  GREET,
  GREET_DRAFTS,
  briefFile,
  commitAll,
  git,
  heapUsed,
  interruptGit,
  makeProject,
  put,
  waitFor,
  writeBriefs
} from './testkit'

/** Called with the path of each file the index hashes. A spy would keep the source text in memory. */
const hashing = vi.hoisted((): { onFile: (path: string) => void } => ({ onFile: () => undefined }))

vi.mock('../graph/sourceHash', async (importOriginal) => {
  const original = await importOriginal<typeof import('../graph/sourceHash')>()
  return {
    ...original,
    hashSourceFile: (path: string, source: string) => {
      hashing.onFile(path)
      return original.hashSourceFile(path, source)
    }
  }
})

const GREET_PATH = 'lib/greet.ts'
const FILE = `file:${GREET_PATH}`
const HI = `fn:${GREET_PATH}::greet:0`
const BYE = `fn:${GREET_PATH}::bye:0`
const CHANGED = GREET.replace('"hi"', '"hello"')

type Opened = BriefIndex & {
  updates: BriefSnapshot[]
  reload: () => Promise<void>
  status: (id: string) => string | undefined
  /** Without a revision, the user has seen the latest briefs. */
  confirm: (id: string, line: string, revision?: number) => Promise<BriefConfirmResult>
}

const indexes: BriefIndex[] = []

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  hashing.onFile = () => undefined
  for (const index of indexes.splice(0)) {
    index.close()
  }
})

async function open(
  root: string,
  cleanupDelayMs = 60000,
  change: (graph: Graph) => Graph = (graph) => graph,
  markDelayMs?: number,
  timing: Pick<BriefIndexOptions, 'gitPollMs' | 'gitRetryMs'> = {}
): Promise<Opened> {
  let shown: { graph: Graph; unreadable: string[] } | null = null
  const updates: BriefSnapshot[] = []
  const index = createBriefIndex({
    root,
    hostId: 'host-a',
    graph: () => shown,
    publish: (snapshot) => updates.push(snapshot),
    onGitMoved: () => void index.refresh(),
    cleanupDelayMs,
    markDelayMs,
    gitPollMs: 20,
    ...timing
  })
  indexes.push(index)
  const reload = async (): Promise<void> => {
    const loaded = await loadCompiledProject(root)
    if (!loaded.ok) {
      throw new Error(loaded.error)
    }
    // The rest of the load is left out, because its hasher holds the source text.
    shown = { graph: change(loaded.graph), unreadable: loaded.unreadable }
    await index.refresh(true)
  }
  await reload()
  return {
    ...index,
    updates,
    reload,
    status: (id) => index.snapshot()?.briefs[id]?.status,
    confirm: (id, line, revision = index.snapshot()?.revision ?? 0) => index.confirm(id, line, revision)
  }
}

/** The cards that requests to agents leave out. */
function ignoredIds(index: BriefIndex): string[] {
  return Object.entries(index.snapshot()?.briefs ?? {}).flatMap(([id, brief]) => (brief.ignored ? [id] : []))
}

function read(root: string, path: string): string {
  return readFileSync(join(root, path), 'utf8')
}

describe('saving briefs', () => {
  it('leaves byte-identical files when the same briefs are saved twice', async () => {
    const root = makeProject()
    const index = await open(root)
    const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
    expect(await index.save(request)).toEqual({ ok: true, kept: [] })
    const first = read(root, briefFile(GREET_PATH))
    const { mtimeMs } = statSync(join(root, briefFile(GREET_PATH)))
    const updates = index.updates.length

    expect(await index.save(request)).toEqual({ ok: true, kept: [] })
    expect(read(root, briefFile(GREET_PATH))).toBe(first)
    expect(statSync(join(root, briefFile(GREET_PATH))).mtimeMs).toBe(mtimeMs)
    expect(index.updates).toHaveLength(updates)
    expect(index.snapshot()?.briefs[HI]).toEqual({ status: 'current', line: 'Says hi' })
    expect(readdirSync(join(root, '.carbon/briefs/files/lib'))).toEqual(['greet.ts.json'])
  })

  it('leaves the styling of a formatter alone', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const styled = JSON.stringify(JSON.parse(read(root, briefFile(GREET_PATH))), null, 4)
    put(root, briefFile(GREET_PATH), styled)
    const index = await open(root)
    await index.save({ target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS })
    expect(read(root, briefFile(GREET_PATH))).toBe(styled)
  })

  it('saves files with brackets in their names and groups', async () => {
    const page = 'app/blog/[slug]/page.tsx'
    const root = makeProject({ [page]: 'export default function Post() { return null }\n' })
    const index = await open(root)
    await index.save({ target: { kind: 'file', path: page }, drafts: { brief: { line: 'One post' } } })
    await index.save({ target: { kind: 'group', id: 'feat:pages:blog' }, drafts: { brief: { line: 'The blog' } } })
    expect(existsSync(join(root, '.carbon/briefs/files/app/blog/[slug]/page.tsx.json'))).toBe(true)
    expect(existsSync(join(root, '.carbon/briefs/groups/feat/pages/blog.json'))).toBe(true)
    expect(index.status(`file:${page}`)).toBe('current')
    expect(index.snapshot()?.briefs['feat:pages:blog']).toEqual({ status: 'current', line: 'The blog' })
  })

  it('refuses a draft with a text field, a path outside the project, and an unknown target', async () => {
    const root = makeProject()
    const index = await open(root)
    const drafts = { brief: { line: 'Greets', text: 'More' } } as never
    expect((await index.save({ target: { kind: 'file', path: GREET_PATH }, drafts })).ok).toBe(false)
    const brief = { brief: { line: 'Greets' } }
    expect((await index.save({ target: { kind: 'file', path: '../x.ts' }, drafts: brief })).ok).toBe(false)
    expect((await index.save({ target: { kind: 'file', path: 'lib/no.ts' }, drafts: brief })).ok).toBe(false)
    expect((await index.save({ target: { kind: 'group', id: 'cap:no' }, drafts: brief })).ok).toBe(false)
    expect(existsSync(join(root, '.carbon'))).toBe(false)
  })

  it('refuses briefs that would make the file too large to read again', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const before = read(root, briefFile(GREET_PATH))
    const index = await open(root)
    const symbols = Object.fromEntries(Array.from({ length: 6000 }, (_, count) => [`name${count}`, { line: 'One' }]))
    const saved = await index.save({ target: { kind: 'file', path: GREET_PATH }, drafts: { symbols } })
    expect(saved).toEqual({ ok: false, error: `${briefFile(GREET_PATH)} would be too large.` })
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
  })

  it('refuses symlinked folders and files', async () => {
    const root = makeProject()
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    symlinkSync(outside, join(root, '.carbon'))
    const index = await open(root)
    const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
    expect((await index.save(request)).ok).toBe(false)
    expect(readdirSync(outside)).toEqual([])
    expect(index.snapshot()?.notices.join()).toContain('symlink')

    unlinkSync(join(root, '.carbon'))
    writeBriefs(root, 'app/page.tsx', { brief: { line: 'Home' } })
    renameSync(join(root, briefFile('app/page.tsx')), join(outside, 'page.json'))
    symlinkSync(join(outside, 'page.json'), join(root, briefFile('app/page.tsx')))
    await index.refresh()
    expect(index.status('file:app/page.tsx')).toBe('missing')
    expect(index.snapshot()?.notices.join()).toContain('page.tsx.json is a symlink')
  })

  it('leaves conflicts and invalid files alone and names them', async () => {
    const root = makeProject()
    const conflict = '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> other\n'
    put(root, briefFile(GREET_PATH), conflict)
    put(root, briefFile('app/page.tsx'), '{ nope')
    const index = await open(root, 0)
    expect(index.snapshot()?.notices).toEqual([
      `${briefFile('app/page.tsx')} is not valid JSON. It was left alone.`,
      `${briefFile(GREET_PATH)} has conflict markers. It was left alone.`
    ])
    const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
    expect((await index.save(request)).ok).toBe(false)
    expect(read(root, briefFile(GREET_PATH))).toBe(conflict)
    expect(read(root, briefFile('app/page.tsx'))).toBe('{ nope')
  })
})

describe('marking briefs', () => {
  it('marks only the changed function and its file, and keeps a reformat current', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root)
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])
    expect(index.status('file:app/page.tsx')).toBe('missing')

    put(root, GREET_PATH, `// A comment\n${GREET.replace('  return "hi"', "    return 'hi';")}`)
    await index.refresh()
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])

    put(root, GREET_PATH, CHANGED)
    await index.refresh()
    expect([FILE, HI, BYE].map(index.status)).toEqual(['stale', 'stale', 'current'])
  })

  it('has no brief for wrapped functions and functions inside others, and asks for none', async () => {
    const card = [
      "import { memo } from 'react'",
      'export const Card = memo(() => null)',
      'export function Panel() { function open() {} return <a onClick={open} /> }'
    ].join('\n')
    const root = makeProject({ 'components/Card.tsx': card })
    writeBriefs(root, 'components/Card.tsx', {
      brief: { line: 'Cards' },
      symbols: { Panel: { line: 'Opens' } }
    })
    let graph: Graph | undefined
    const index = await open(root, 60000, (loaded) => (graph = loaded))
    const ids = graph?.nodes.filter(({ file }) => file === 'components/Card.tsx').map(({ id }) => id) ?? []
    const [panel, wrapped, inner] = ['Panel', 'Card', 'open'].map((name) => `fn:components/Card.tsx::${name}:0`)
    expect(ids).toEqual(expect.arrayContaining([panel, wrapped, inner]))
    expect(['file:components/Card.tsx', panel!].map(index.status)).toEqual(['current', 'current'])
    expect([wrapped!, inner!].map(index.status)).toEqual([undefined, undefined])
    expect(briefRequest(graph!, index.snapshot()?.briefs ?? {}, ids)).toBeNull()
  })

  it('stays current when only the line endings change', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    put(root, GREET_PATH, GREET.replaceAll('\n', '\r\n'))
    const index = await open(root)
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])
  })

  for (const [name, folder, initArgs, ending] of [
    ['Windows line endings', '', [], '\r\n'],
    ['Windows line endings in a folder of the repository', 'packages/web', [], '\r\n'],
    ['SHA-256', '', ['--object-format=sha256'], '\n']
  ] as const) {
    it(`finds the old version of a file that git stores with ${name}`, async () => {
      const top = folder ? mkdtempSync(join(tmpdir(), 'carbonide-top-')) : makeProject()
      const root = join(top, folder)
      if (folder) {
        put(root, 'package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }))
        put(root, 'app/page.tsx', 'export default function Page() { return null }\n')
      }
      const path = 'lib/[id] (1).ts'
      const text = (source: string): string => source.replaceAll('\n', ending)
      put(root, path, text(GREET))
      writeBriefs(root, path, GREET_DRAFTS)
      git(top, 'init', '-q', '-b', 'main', ...initArgs)
      commitAll(top)
      put(root, path, text(`// A comment\n${CHANGED}`))
      commitAll(top)
      const index = await open(root)
      const nodes = [`file:${path}`, `fn:${path}::greet:0`, `fn:${path}::bye:0`]
      expect(nodes.map(index.status)).toEqual(['stale', 'stale', 'current'])
      put(root, path, text(`// A comment\n${GREET}`))
      await index.refresh()
      expect(nodes.map(index.status)).toEqual(['current', 'current', 'current'])
    })
  }

  it('finds the old version of a file whose line endings changed together with its code', async () => {
    const root = makeProject({ [GREET_PATH]: GREET.replaceAll('\n', '\r\n') })
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    put(root, GREET_PATH, CHANGED)
    commitAll(root)
    const index = await open(root)
    expect([FILE, HI, BYE].map(index.status)).toEqual(['stale', 'stale', 'current'])
  })

  it('marks the whole file when the old version was never committed or there is no git', async () => {
    const plain = makeProject()
    const repository = makeProject()
    commitAll(repository)
    put(repository, GREET_PATH, GREET.replace('"bye"', '"see you"'))
    // Staging stores the version in this clone only, so it must not count.
    git(repository, 'add', '-A')
    for (const root of [plain, repository]) {
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      const index = await open(root)
      expect(index.status(BYE)).toBe('current')
      put(root, GREET_PATH, CHANGED.replace('"bye"', '"see you"'))
      await index.refresh()
      expect([FILE, HI, BYE].map(index.status)).toEqual(['stale', 'stale', 'stale'])
    }
  })

  it('marks the same briefs in two clones', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    put(root, GREET_PATH, CHANGED)
    commitAll(root)
    const clone = join(mkdtempSync(join(tmpdir(), 'carbonide-clone-')), 'clone')
    git(root, 'clone', '-q', root, clone)
    const [first, second] = [await open(root), await open(clone)]
    expect(second.snapshot()?.briefs).toEqual(first.snapshot()?.briefs)
    expect([FILE, HI, BYE].map(second.status)).toEqual(['stale', 'stale', 'current'])
  })

  it('marks a group when a member joins or leaves, not when one is edited', async () => {
    const root = makeProject({ 'app/blog/page.tsx': 'export default function Blog() { return null }\n' })
    const index = await open(root)
    const blog = 'feat:pages:blog'
    await index.save({ target: { kind: 'group', id: blog }, drafts: { brief: { line: 'The blog' } } })
    put(root, 'app/blog/page.tsx', 'export default function Blog() { return 1 }\n')
    await index.reload()
    expect(index.status(blog)).toBe('current')
    put(root, 'app/blog/new/page.tsx', 'export default function New() { return null }\n')
    await index.reload()
    expect(index.status(blog)).toBe('stale')
    rmSync(join(root, 'app/blog/new'), { recursive: true })
    await index.reload()
    expect(index.status(blog)).toBe('current')
  })

  it('keeps a line a person wrote after the code changes', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    put(root, briefFile(GREET_PATH), read(root, briefFile(GREET_PATH)).replace('Says hi', 'My own words'))
    put(root, GREET_PATH, CHANGED)
    const index = await open(root)
    expect(index.snapshot()?.briefs[HI]).toEqual({ status: 'stale', line: 'My own words', edited: true })
    const saved = await index.save({ target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS })
    expect(saved).toEqual({ ok: true, kept: ['greet'] })
    expect(index.snapshot()?.briefs[HI]).toEqual({ status: 'stale', line: 'My own words', edited: true })
    expect(index.status(FILE)).toBe('current')
  })

  it('confirms the line of an agent, of a person and of a group, and leaves each line alone', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    put(root, briefFile(GREET_PATH), read(root, briefFile(GREET_PATH)).replace('Says hi', 'My own words'))
    put(root, GREET_PATH, CHANGED)
    const index = await open(root)
    expect([FILE, HI].map(index.status)).toEqual(['stale', 'stale'])
    const before = JSON.parse(read(root, briefFile(GREET_PATH)))
    const fileLine = index.snapshot()?.briefs[FILE]?.line ?? ''

    expect(await index.confirm(HI, 'My own words')).toEqual({ ok: true })
    expect(index.snapshot()?.briefs[HI]).toEqual({ status: 'current', line: 'My own words', edited: true })
    expect(index.status(FILE)).toBe('stale')
    expect(await index.confirm(FILE, fileLine)).toEqual({ ok: true })
    expect(index.snapshot()?.briefs[FILE]).toEqual({ status: 'current', line: fileLine })
    const after = JSON.parse(read(root, briefFile(GREET_PATH)))
    expect(after.brief).toEqual({ ...before.brief, inputHash: expect.any(String) })
    expect(after.brief.inputHash).not.toBe(before.brief.inputHash)

    const group = 'feat:shared:lib'
    await index.save({ target: { kind: 'group', id: group }, drafts: { brief: { line: 'Shared' } } })
    put(root, 'lib/more.ts', 'export const more = 1\n')
    put(root, 'app/page.tsx', "import { more } from '../lib/more'\nexport default function Page() { return more }\n")
    await index.reload()
    expect(index.status(group)).toBe('stale')
    expect(await index.confirm(group, 'Shared')).toEqual({ ok: true })
    expect(index.snapshot()?.briefs[group]).toEqual({ status: 'current', line: 'Shared' })
  })

  it('does not confirm a line that changed since the user saw it, or a card that is gone', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    put(root, GREET_PATH, CHANGED)
    const index = await open(root)
    put(root, briefFile(GREET_PATH), read(root, briefFile(GREET_PATH)).replace('Says hi', 'From git'))
    const before = read(root, briefFile(GREET_PATH))
    expect(await index.confirm(HI, 'Says hi')).toEqual({ ok: false, error: expect.stringContaining('changed') })
    expect(await index.confirm('fn:lib/greet.ts::gone:0', 'Says hi')).toEqual({
      ok: false,
      error: 'That card is no longer on the map.'
    })
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
  })

  it('does not confirm a line for code that the user has not seen, or without code to compare', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    put(root, GREET_PATH, CHANGED)
    const index = await open(root)
    const before = read(root, briefFile(GREET_PATH))
    const seen = index.snapshot()
    put(root, GREET_PATH, CHANGED.replace('"hello"', '"hey"'))
    expect(await index.confirm(HI, 'Says hi')).toEqual({ ok: false, error: expect.stringContaining('The code changed') })

    // The briefs look the same as before, but they were judged with the new code.
    await index.refresh()
    expect(index.snapshot()?.briefs).toEqual(seen?.briefs)
    const refused = { ok: false, error: expect.stringContaining('The briefs changed') }
    expect(await index.confirm(HI, 'Says hi', seen?.revision)).toEqual(refused)
    // This card has no brief, so nothing was judged.
    expect(await index.confirm('file:app/page.tsx', 'Says hi')).toEqual(refused)
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
    expect(await index.confirm(HI, 'Says hi')).toEqual({ ok: true })
  })

  it('does not mark briefs as missing while their brief file is left alone', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root, 60000, undefined, 50)
    const group = 'feat:shared:lib'
    await index.save({ target: { kind: 'group', id: group }, drafts: { brief: { line: 'Shared' } } })
    const groupFile = '.carbon/briefs/groups/feat/shared/lib.json'
    const tooLong = 'x'.repeat(61)
    put(root, briefFile(GREET_PATH), read(root, briefFile(GREET_PATH)).replace('Says hi', tooLong))
    put(root, groupFile, read(root, groupFile).replace('Shared', tooLong))
    index.sourcesChanged([GREET_PATH])
    await index.refresh()
    await new Promise((resolve) => setTimeout(resolve, 100))
    await index.refresh()
    expect(index.snapshot()?.notices).toHaveLength(2)
    expect(index.snapshot()?.marks).toEqual([])

    rmSync(join(root, briefFile(GREET_PATH)))
    rmSync(join(root, groupFile))
    await index.refresh()
    await waitFor(() => [FILE, HI, BYE, group].every((id) => index.snapshot()?.marks.includes(id)))
  })

  it('does not mark a stylesheet that never had a brief when its import goes and comes back', async () => {
    const page = 'import "./page.css"\nexport default function Page() { return null }\n'
    const root = makeProject({ 'app/page.css': 'a { color: red }\n', 'app/page.tsx': page })
    const index = await open(root, 60000, undefined, 50)
    const style = 'style:app/page.css'
    expect(index.status(style)).toBe('missing')
    for (const text of [page.replace('import "./page.css"\n', ''), page]) {
      put(root, 'app/page.tsx', text)
      index.sourcesChanged(['app/page.tsx'])
      await index.reload()
      expect(index.status(style)).toBe(text === page ? 'missing' : undefined)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    await index.refresh()
    expect(index.snapshot()?.marks).toContain('file:app/page.tsx')
    expect(index.snapshot()?.marks).not.toContain(style)
  })

  it('names a symlinked folder of briefs, and does not mark its briefs as missing', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const folder = join(root, '.carbon/briefs/files/lib')
    const outside = join(mkdtempSync(join(tmpdir(), 'carbonide-outside-')), 'lib')
    renameSync(folder, outside)
    symlinkSync(outside, folder)
    const index = await open(root, 60000, undefined, 50)
    expect(index.snapshot()?.notices).toEqual(['.carbon/briefs/files/lib is a symlink. It was left alone.'])
    index.sourcesChanged([GREET_PATH, 'app/page.tsx'])
    await index.refresh()
    await waitFor(() => index.snapshot()?.marks.includes('file:app/page.tsx') === true)
    expect([FILE, HI, BYE].filter((id) => index.snapshot()?.marks.includes(id))).toEqual([])
  })

  it('says when git ignores the briefs', async () => {
    const root = makeProject({ '.gitignore': '.carbon/\n' })
    commitAll(root)
    const index = await open(root)
    expect(index.snapshot()?.notices).toEqual([
      'Git ignores .carbon/ in this project, so teammates will not get its briefs.'
    ])
  })

  it('names ignored files, and groups that have one, only when agent runs leave them out', async () => {
    const page = 'import { load } from "../../lib/client"\nexport default function Page() { return load() }\n'
    const root = makeProject({
      '.gitignore': 'next-env.d.ts\nlib/client.ts\n',
      'next-env.d.ts': 'declare const env: string\n',
      'lib/client.ts': 'export function load() { return 1 }\n',
      'app/one/page.tsx': page,
      'app/two/page.tsx': page
    })
    git(root, 'init', '-q', '-b', 'main')
    const index = await open(root)
    // Without commits, a run copies the whole folder.
    expect(ignoredIds(index)).toEqual([])

    commitAll(root)
    await index.reload()
    expect(ignoredIds(index)).toEqual(
      expect.arrayContaining(['cap:shared', 'file:next-env.d.ts', 'file:lib/client.ts', 'fn:lib/client.ts::load:0'])
    )
    expect(ignoredIds(index)).not.toContain(FILE)
    expect(ignoredIds(index)).not.toContain('cap:pages')
  })

  it('names files and groups whose brief files git ignores, although it has the source', async () => {
    const top = mkdtempSync(join(tmpdir(), 'carbonide-mono-'))
    const root = join(top, 'frontend')
    // Python templates ignore every `lib` folder.
    put(top, '.gitignore', 'lib/\n!frontend/lib/\ncap/\n')
    put(root, 'package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }))
    put(root, 'app/page.tsx', 'import { greet } from "../lib/greet"\nexport default function Page() { return greet() }\n')
    put(root, GREET_PATH, GREET)
    commitAll(top)
    expect(git(root, 'ls-files', GREET_PATH)).toContain(GREET_PATH)
    const index = await open(root)
    expect(ignoredIds(index)).toEqual(expect.arrayContaining([FILE, HI, BYE, 'cap:pages']))
    expect(ignoredIds(index)).not.toContain('file:app/page.tsx')

    // A brief that is committed anyway is in the copy, and Accept takes its changes.
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    git(root, 'add', '-f', briefFile(GREET_PATH))
    commitAll(top)
    await index.reload()
    expect(ignoredIds(index)).not.toContain(FILE)
  })

  it('names ignored files in a project with a submodule, which has its own rules', async () => {
    const library = makeProject({ '.gitignore': 'gen.ts\n', 'index.ts': 'export const ui = 1\n' })
    commitAll(library)
    const root = makeProject({ '.gitignore': 'next-env.d.ts\nindex.ts\n', 'next-env.d.ts': 'declare const env: string\n' })
    commitAll(root)
    git(root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'libs/ui')
    commitAll(root)
    put(root, 'libs/ui/gen.ts', 'export const gen = 1\n')
    const index = await open(root)
    expect(index.snapshot()?.briefs['file:libs/ui/index.ts']).toBeDefined()
    expect(ignoredIds(index).filter((id) => id.startsWith('file:'))).toEqual(['file:libs/ui/gen.ts', 'file:next-env.d.ts'])
  })

  it('names files of another repository in the project, but not ones that the project tracks', async () => {
    const root = makeProject({ 'vendor/own/index.ts': 'export const own = 1\n' })
    commitAll(root)
    put(root, 'vendor/lib/src/index.ts', 'export const lib = 1\n')
    commitAll(join(root, 'vendor/lib'))
    // This one was tracked before it got a repository of its own, so a run has its files, also the new ones.
    git(join(root, 'vendor/own'), 'init', '-q', '-b', 'main')
    put(root, 'vendor/own/new.ts', 'export const fresh = 1\n')
    const index = await open(root)
    expect(index.snapshot()?.briefs['file:vendor/own/new.ts']).toBeDefined()
    expect(ignoredIds(index).filter((id) => id.startsWith('file:'))).toEqual(['file:vendor/lib/src/index.ts'])

    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(root)
    if (!started.ok) {
      throw new Error(started.error)
    }
    const { id, cwd } = started.run
    expect(['vendor/lib/src/index.ts', 'vendor/own/new.ts'].map((path) => existsSync(join(cwd, path)))).toEqual([false, true])
    host.discard(id)
  })

  it('names files of another repository in a submodule', async () => {
    const library = makeProject({ 'index.ts': 'export const ui = 1\n' })
    commitAll(library)
    const root = makeProject()
    commitAll(root)
    git(root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'libs/ui')
    commitAll(root)
    put(root, 'libs/ui/new.ts', 'export const fresh = 1\n')
    put(root, 'libs/ui/vendor/lib/index.ts', 'export const lib = 1\n')
    commitAll(join(root, 'libs/ui/vendor/lib'))
    const index = await open(root)
    expect(index.snapshot()?.briefs['file:libs/ui/new.ts']).toBeDefined()
    expect(ignoredIds(index).filter((id) => id.startsWith('file:'))).toEqual(['file:libs/ui/vendor/lib/index.ts'])

    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(root)
    if (!started.ok) {
      throw new Error(started.error)
    }
    const { id, cwd } = started.run
    const copied = ['libs/ui/vendor/lib/index.ts', 'libs/ui/new.ts'].map((path) => existsSync(join(cwd, path)))
    expect(copied).toEqual([false, true])
    host.discard(id)
  })

  it('names files of another repository also when git cannot read one of the submodules', async () => {
    const library = makeProject({ 'index.ts': 'export const ui = 1\n' })
    commitAll(library)
    const root = makeProject()
    commitAll(root)
    // Git lists the broken one first, so the other one is asked after the failure.
    for (const folder of ['libs/broken', 'libs/ui']) {
      git(root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, folder)
    }
    commitAll(root)
    for (const folder of ['vendor/lib', 'libs/ui/vendor/lib']) {
      put(root, `${folder}/index.ts`, 'export const lib = 1\n')
      commitAll(join(root, folder))
    }
    put(root, 'libs/broken/.git', `gitdir: ${join(root, 'missing')}\n`)
    const index = await open(root)
    expect(index.snapshot()?.briefs['file:libs/broken/index.ts']).toBeDefined()
    const ids = ignoredIds(index).filter((id) => id.startsWith('file:'))
    expect(ids.sort()).toEqual(['file:libs/ui/vendor/lib/index.ts', 'file:vendor/lib/index.ts'])
  })

  it('names ignored files in a folder of the repository, but not when git ignores the whole project', async () => {
    const top = mkdtempSync(join(tmpdir(), 'carbonide-mono-'))
    put(top, '.gitignore', 'next-env.d.ts\nsandbox/\n')
    for (const path of ['packages/web', 'sandbox/app']) {
      put(top, `${path}/package.json`, JSON.stringify({ dependencies: { next: '15.0.0' } }))
      put(top, `${path}/app/page.tsx`, 'export default function Page() { return null }\n')
      put(top, `${path}/next-env.d.ts`, 'declare const env: string\n')
    }
    commitAll(top)
    const files = async (path: string): Promise<string[]> =>
      ignoredIds(await open(join(top, path))).filter((id) => id.startsWith('file:'))
    expect(await files('packages/web')).toEqual(['file:next-env.d.ts'])
    // A run copies the whole folder there.
    expect(await files('sandbox/app')).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('asks again later when git could not tell which files it ignores', async () => {
    const root = makeProject({ '.gitignore': 'next-env.d.ts\n', 'next-env.d.ts': 'declare const env: string\n' })
    commitAll(root)
    interruptGit('*"check-ignore -z"*', 1, 'exit 128')
    // The second question, without submodules, has to fail as well.
    interruptGit('*"ls-files --stage"*', 1, 'exit 128')
    const index = await open(root, 60000, undefined, undefined, { gitPollMs: 60000, gitRetryMs: 50 })
    expect(ignoredIds(index)).toEqual([])
    await waitFor(() => ignoredIds(index).includes('file:next-env.d.ts'))
  })

  it.skipIf(process.platform === 'win32').each(['core.sparseCheckout', 'core.sparseCheckoutCone'])(
    'asks again later when git could not tell %s',
    async (setting) => {
      const root = makeProject({ '.gitignore': 'next-env.d.ts\n', 'next-env.d.ts': 'declare const env: string\n' })
      commitAll(root)
      git(root, 'config', 'core.sparseCheckout', 'true')
      interruptGit(`*"--get ${setting}"`, 1, 'exit 128')
      const index = await open(root, 60000, undefined, undefined, { gitPollMs: 60000, gitRetryMs: 50 })
      expect(ignoredIds(index)).toEqual([])
      await waitFor(() => ignoredIds(index).includes('file:next-env.d.ts'))
    }
  )

  it.skipIf(process.platform === 'win32')('asks again later when git could not tell whether runs use a worktree', async () => {
    const root = makeProject({ '.gitignore': 'next-env.d.ts\n', 'next-env.d.ts': 'declare const env: string\n' })
    commitAll(root)
    interruptGit('*show-prefix*', 1, 'exit 128')
    const index = await open(root, 60000, undefined, undefined, { gitPollMs: 60000, gitRetryMs: 50 })
    expect(ignoredIds(index)).toEqual([])
    await waitFor(() => ignoredIds(index).includes('file:next-env.d.ts'))
  })

  it.skipIf(process.platform === 'win32')('marks no card when git could not tell whether it ignores the whole project', async () => {
    const top = mkdtempSync(join(tmpdir(), 'carbonide-mono-'))
    put(top, '.gitignore', 'sandbox/\n')
    put(top, 'sandbox/app/package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }))
    put(top, 'sandbox/app/app/page.tsx', 'export default function Page() { return null }\n')
    commitAll(top)
    // The first two of these questions are about the files, and the third one is about `package.json`.
    interruptGit('*"check-ignore -z"*', 3, 'kill -9 $$')
    const index = await open(join(top, 'sandbox/app'))
    expect(index.snapshot()?.briefs['file:app/page.tsx']).toBeDefined()
    expect(ignoredIds(index)).toEqual([])
  })

  it('never lists .carbon files in the inventory', () => {
    const root = makeProject({ 'packages/web/.carbon/briefs/files/a.ts.json': '{}' })
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    expect(inventory(root).files.filter((path) => path.includes('.carbon'))).toEqual([])
  })
})

describe('moving briefs', () => {
  it('moves the briefs of a moved file, with and without git', async () => {
    for (const commit of [true, false]) {
      const root = makeProject()
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      if (commit) {
        commitAll(root)
      }
      const index = await open(root)
      renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
      await index.reload()
      expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
      expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })
      expect(index.status('file:lib/hello.ts')).toBe('current')
    }
  })

  it('moves the brief of a renamed function, also before its first commit', async () => {
    for (const commit of [true, false]) {
      const root = makeProject()
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      if (commit) {
        commitAll(root)
      }
      const index = await open(root)
      put(root, GREET_PATH, GREET.replace('greet', 'welcome'))
      await index.reload()
      const renamed = `fn:${GREET_PATH}::welcome:0`
      expect(index.snapshot()?.briefs[renamed]).toEqual({ status: 'current', line: 'Says hi' })
      expect(read(root, briefFile(GREET_PATH))).not.toContain('"greet"')
    }
  })

  it('moves the briefs of functions, but not of the file, when the old file only re-exports them', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root)
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    put(root, GREET_PATH, "export * from './hello'\n")
    await index.reload()
    expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })
    expect(index.snapshot()?.briefs['fn:lib/hello.ts::bye:0']).toEqual({ status: 'current', line: 'Says bye' })
    expect(index.status('file:lib/hello.ts')).toBe('missing')
    expect(index.status(FILE)).toBe('stale')
  })

  it('moves a brief again after its file changed extension before the first commit', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root)
    renameSync(join(root, GREET_PATH), join(root, 'lib/greet.tsx'))
    await index.reload()
    expect(index.status('fn:lib/greet.tsx::greet:0')).toBe('current')

    put(root, 'lib/greet.tsx', GREET.replace('greet', 'welcome'))
    await index.reload()
    expect(index.snapshot()?.briefs['fn:lib/greet.tsx::welcome:0']).toEqual({ status: 'current', line: 'Says hi' })
  })

  it('releases the text of briefed files, and still moves their briefs before the first commit', async () => {
    const files = 40
    const padding = 500_000
    const large = (name: string): string => `export function ${name}() { return null }\n/* ${'x'.repeat(padding)} */\n`
    const root = makeProject()
    for (let idx = 0; idx < files; idx += 1) {
      put(root, `lib/part${idx}.ts`, large(`part${idx}`))
      writeBriefs(root, `lib/part${idx}.ts`, { symbols: { [`part${idx}`]: { line: `Part ${idx}` } } })
    }
    const before = heapUsed()
    const index = await open(root)
    expect(index.status('fn:lib/part0.ts::part0:0')).toBe('current')
    await waitFor(() => heapUsed() - before < (files * padding) / 2, 'the text to be released')

    put(root, 'lib/part0.ts', large('renamed'))
    await index.reload()
    expect(index.snapshot()?.briefs['fn:lib/part0.ts::renamed:0']).toEqual({ status: 'current', line: 'Part 0' })
  }, 20000)

  it('hashes an oversized briefed file only when its brief is lost, and still moves the brief', async () => {
    const large = (name: string): string =>
      `export function ${name}() { return null }\n/* ${'x'.repeat(HASH_TEXT_LIMIT)} */\n`
    const root = makeProject({ 'lib/big.ts': large('big'), 'lib/small.ts': 'export function small() { return 1 }\n' })
    writeBriefs(root, 'lib/big.ts', { symbols: { big: { line: 'Big' } } })
    writeBriefs(root, 'lib/small.ts', { symbols: { small: { line: 'Small' } } })
    const hashed: string[] = []
    hashing.onFile = (path) => hashed.push(path)
    const index = await open(root)
    await waitFor(() => hashed.includes('lib/small.ts'), 'the small file to be hashed')
    // Both files get their turn in here, whichever comes first.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(hashed).toEqual(['lib/small.ts'])

    put(root, 'lib/big.ts', large('renamed'))
    await index.reload()
    expect(index.snapshot()?.briefs['fn:lib/big.ts::renamed:0']).toEqual({ status: 'current', line: 'Big' })
  }, 20000)

  it('lets other work run between the briefed files it hashes, and stops when it is closed', async () => {
    const files = 10
    const root = makeProject()
    for (let idx = 0; idx < files; idx += 1) {
      put(root, `lib/part${idx}.ts`, `export function part${idx}() { return ${idx} }\n`)
      writeBriefs(root, `lib/part${idx}.ts`, { symbols: { [`part${idx}`]: { line: `Part ${idx}` } } })
    }
    let hashed = 0
    let hashedAtClose: number | undefined
    hashing.onFile = () => {
      hashed += 1
      if (hashed === 1) {
        setImmediate(() => {
          hashedAtClose = hashed
          indexes.at(-1)?.close()
        })
      }
      const end = performance.now() + HASH_TURN_MS + 5
      while (performance.now() < end) {
        // Keeps the thread busy, like hashing a larger file does.
      }
    }
    await open(root)
    await waitFor(() => hashedAtClose !== undefined, 'other work to run')
    expect(hashedAtClose).toBeLessThan(files)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(hashed).toBe(hashedAtClose)
  })

  it('follows a rename that only changes case on a disk that ignores case', async () => {
    const button = 'export function Button() { return null }\n'
    const root = makeProject({ 'components/button.tsx': button })
    writeBriefs(root, 'components/button.tsx', { symbols: { Button: { line: 'A button' } } })
    let renamed = false
    // A second name for one file stands in for such a disk. The graph lists only the real name.
    const index = await open(root, 0, (graph) => ({
      ...graph,
      nodes: graph.nodes.filter((node) => !renamed || node.file !== 'components/button.tsx')
    }))
    renamed = true
    if (existsSync(join(root, 'Components'))) {
      renameSync(join(root, 'components'), join(root, 'Components'))
      renameSync(join(root, 'Components/button.tsx'), join(root, 'Components/Button.tsx'))
    } else {
      mkdirSync(join(root, 'Components'))
      linkSync(join(root, 'components/button.tsx'), join(root, 'Components/Button.tsx'))
    }
    await index.reload()
    expect(index.snapshot()?.briefs['fn:Components/Button.tsx::Button:0']).toEqual({
      status: 'current',
      line: 'A button'
    })
    expect(readdirSync(join(root, '.carbon/briefs/files'))).toEqual(['Components'])
    expect(readdirSync(join(root, '.carbon/briefs/files/Components'))).toEqual(['Button.tsx.json'])
  })

  it('leaves two files alone whose names differ only in case', async (context) => {
    const root = makeProject({ 'lib/Greet.ts': 'export function other() { return 1 }\n' })
    if (read(root, GREET_PATH) !== GREET) {
      // This disk ignores case, so there is only one file.
      context.skip()
    }
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root)
    rmSync(join(root, GREET_PATH))
    await index.reload()
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(true)
    expect(index.status('file:lib/Greet.ts')).toBe('missing')
  })

  it('moves a brief to the only copy, also one that was already there', async () => {
    const [modal, team] = ['app/@modal/default.tsx', 'app/@team/default.tsx']
    const empty = 'export default function Default() { return null }\n'
    const root = makeProject({ [modal]: empty, [team]: empty })
    writeBriefs(root, modal, { symbols: { Default: { line: 'Renders nothing' } } })
    commitAll(root)
    const index = await open(root)
    rmSync(join(root, modal))
    await index.reload()
    expect(index.snapshot()?.briefs[`fn:${team}::Default:0`]).toEqual({ status: 'current', line: 'Renders nothing' })
    expect(existsSync(join(root, briefFile(modal)))).toBe(false)
  })

  it('moves briefs back when a rename is undone, and follows a copy whose original goes a moment later', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root)
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    await index.reload()
    renameSync(join(root, 'lib/hello.ts'), join(root, GREET_PATH))
    await index.reload()
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])

    put(root, 'lib/copy.ts', GREET)
    await index.reload()
    rmSync(join(root, GREET_PATH))
    await index.reload()
    expect(index.status('fn:lib/copy.ts::greet:0')).toBe('current')
  })

  for (const closed of [false, true]) {
    it(`moves briefs to a name that had other code before${closed ? ', also while closed' : ''}`, async () => {
      const date = (first: string, second: string): string =>
        `export function ${first}() {\n  return 1\n}\n\nexport function ${second}() {\n  return 2\n}\n`
      const card = (text: string): string =>
        `export function Card() { return "${text}" }\n\nexport function CardHeader() { return null }\n`
      const root = makeProject({
        'lib/date.ts': date('formatDate', 'formatDateV2'),
        'components/Card.tsx': card('old'),
        'components/NewCard.tsx': card('new')
      })
      writeBriefs(root, 'lib/date.ts', { symbols: { formatDateV2: { line: 'Formats a date' } } })
      writeBriefs(root, 'components/NewCard.tsx', {
        brief: { line: 'Cards' },
        symbols: { Card: { line: 'A card' }, CardHeader: { line: 'Its header' } }
      })
      commitAll(root)
      let index = await open(root)
      if (closed) {
        index.close()
      }
      put(root, 'lib/date.ts', date('formatDate', 'x').split('\n\n')[0]?.replace('1', '2') + '\n')
      renameSync(join(root, 'components/NewCard.tsx'), join(root, 'components/Card.tsx'))
      if (closed) {
        index = await open(root)
      } else {
        await index.reload()
      }
      const line = (id: string): unknown => index.snapshot()?.briefs[id]
      expect(line('fn:lib/date.ts::formatDate:0')).toEqual({ status: 'current', line: 'Formats a date' })
      expect(line('file:components/Card.tsx')).toEqual({ status: 'current', line: 'Cards' })
      expect(line('fn:components/Card.tsx::Card:0')).toEqual({ status: 'current', line: 'A card' })
      expect(line('fn:components/Card.tsx::CardHeader:0')).toEqual({ status: 'current', line: 'Its header' })
    })
  }

  it('moves the briefs of a file that replaces another one and changes with it', async () => {
    const card = (name: string): string =>
      `export function ${name}() { return "new" }\n\nexport function CardHeader() { return null }\n`
    const root = makeProject({
      'components/Card.tsx': card('Card').replace('new', 'old'),
      'components/NewCard.tsx': card('NewCard')
    })
    writeBriefs(root, 'components/NewCard.tsx', {
      symbols: { NewCard: { line: 'A card' }, CardHeader: { line: 'Its header' } }
    })
    commitAll(root)
    const index = await open(root)
    rmSync(join(root, 'components/NewCard.tsx'))
    put(root, 'components/Card.tsx', card('Card'))
    await index.reload()
    const line = (id: string): unknown => index.snapshot()?.briefs[id]
    expect(line('fn:components/Card.tsx::Card:0')).toEqual({ status: 'current', line: 'A card' })
    expect(line('fn:components/Card.tsx::CardHeader:0')).toEqual({ status: 'current', line: 'Its header' })
  })

  it('moves a brief that is merged in after its code was renamed', async () => {
    const root = makeProject()
    writeBriefs(root, 'app/page.tsx', { brief: { line: 'Home' } })
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'teammate')
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    commitAll(root)
    const index = await open(root)
    git(root, 'merge', '-q', '--no-edit', 'teammate')
    await index.reload()
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
    expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })
  })

  for (const ending of ['\n', '\r\n']) {
    it(`finds moved code in git after a rename while closed, with ${ending === '\n' ? 'plain' : 'Windows'} line endings`, async () => {
      const text = (source: string): string => source.replaceAll('\n', ending)
      const root = makeProject({ [GREET_PATH]: text(GREET) })
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      commitAll(root)
      rmSync(join(root, GREET_PATH))
      put(root, 'lib/hello.ts', text(GREET.replace('"bye"', '"see you"')))
      commitAll(root)
      const index = await open(root)
      expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })
      expect(index.status('fn:lib/hello.ts::bye:0')).toBe('missing')
    })
  }

  for (const [name, pattern] of [
    ['run', '*'],
    ['walk the history', '*rev-list*'],
    ['read the old version', "*'cat-file --batch'"]
  ] as const) {
    it(`keeps briefs while git cannot ${name}, and decides once it can`, async (context) => {
      if (process.platform === 'win32') {
        context.skip()
      }
      const root = makeProject()
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      commitAll(root)
      const before = read(root, briefFile(GREET_PATH))
      rmSync(join(root, GREET_PATH))
      put(root, 'lib/hello.ts', GREET.replace('"bye"', '"see you"'))
      const path = process.env.PATH ?? ''
      const real = path.split(delimiter).map((folder) => join(folder, 'git')).find((file) => existsSync(file))
      const tools = mkdtempSync(join(tmpdir(), 'carbonide-git-'))
      put(tools, 'git', `#!/bin/sh\ncase "$*" in ${pattern}) exit 128;; esac\nexec '${real}' "$@"\n`)
      chmodSync(join(tools, 'git'), 0o755)
      process.env.PATH = `${tools}${delimiter}${path}`
      let index: Opened
      try {
        index = await open(root, 0)
        await index.refresh()
        expect(read(root, briefFile(GREET_PATH))).toBe(before)
        expect(existsSync(join(root, briefFile('lib/hello.ts')))).toBe(false)
      } finally {
        process.env.PATH = path
      }
      commitAll(root)
      await index.refresh()
      expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })
      // The other function changed, so its brief has no match and is removed.
      expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
    })
  }

  it('follows code whose old place goes long after the new one appeared', async () => {
    const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60))
    // Written first, and the old file is deleted after more than the cleanup delay.
    const copied = makeProject()
    writeBriefs(copied, GREET_PATH, GREET_DRAFTS)
    let index = await open(copied, 20)
    put(copied, 'lib/hello.ts', GREET)
    await index.reload()
    await pause()
    rmSync(join(copied, GREET_PATH))
    await index.reload()
    expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })

    // Renamed while another function does not parse for longer than that.
    const typing = makeProject()
    writeBriefs(typing, GREET_PATH, GREET_DRAFTS)
    index = await open(typing, 20)
    const welcome = GREET.replace('greet', 'welcome')
    put(typing, GREET_PATH, `${welcome}export function half( {\n`)
    await index.reload()
    await pause()
    put(typing, GREET_PATH, welcome)
    await index.reload()
    expect(index.snapshot()?.briefs[`fn:${GREET_PATH}::welcome:0`]).toEqual({ status: 'current', line: 'Says hi' })
  })

  it('removes the brief of code that was moved and changed at the same time', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root, 0)
    rmSync(join(root, GREET_PATH))
    put(root, 'lib/hello.ts', CHANGED)
    await index.reload()
    const line = (id: string): unknown => index.snapshot()?.briefs[id]
    expect(line('file:lib/hello.ts')).toEqual({ status: 'missing', line: null })
    expect(line('fn:lib/hello.ts::greet:0')).toEqual({ status: 'missing', line: null })
    expect(line('fn:lib/hello.ts::bye:0')).toEqual({ status: 'current', line: 'Says bye' })
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
  })

  it('moves the brief of a file that is not code when it was renamed while closed', async () => {
    const [about, company] = ['content/about.mdx', 'content/company.mdx']
    const root = makeProject({
      [about]: '# About\n',
      'app/about/page.tsx': 'import About from "../../content/about.mdx"\nexport default function Page() { return About }\n'
    })
    writeBriefs(root, about, { brief: { line: 'Who we are' } })
    commitAll(root)
    renameSync(join(root, about), join(root, company))
    put(root, 'app/about/page.tsx', read(root, 'app/about/page.tsx').replace('about.mdx', 'company.mdx'))
    const index = await open(root)
    expect(index.snapshot()?.briefs[`content:${company}`]).toEqual({ status: 'current', line: 'Who we are' })
    expect(existsSync(join(root, briefFile(about)))).toBe(false)
  })

  for (const problem of ['is read-only', 'has a conflict'] as const) {
    it(`keeps a brief while the file for its new place ${problem}, and moves it afterwards`, async (context) => {
      if (problem === 'is read-only' && (process.platform === 'win32' || process.getuid?.() === 0)) {
        context.skip()
      }
      const root = makeProject({ 'other/one.ts': 'export function one() { return 1 }\n' })
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      writeBriefs(root, 'other/one.ts', { symbols: { one: { line: 'One' } } })
      const before = read(root, briefFile(GREET_PATH))
      const index = await open(root, 0)
      const folder = join(root, '.carbon/briefs/files/other')
      const target = briefFile('other/hello.ts')
      if (problem === 'is read-only') {
        chmodSync(folder, 0o555)
      } else {
        put(root, target, '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> other\n')
      }
      try {
        renameSync(join(root, GREET_PATH), join(root, 'other/hello.ts'))
        await index.reload()
        await index.refresh()
        expect(read(root, briefFile(GREET_PATH))).toBe(before)
        expect(index.snapshot()?.notices.join()).toContain(target)
      } finally {
        chmodSync(folder, 0o755)
      }
      rmSync(join(root, target), { force: true })
      await index.refresh()
      expect(index.snapshot()?.briefs['fn:other/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })
      expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
    })
  }

  it('reports a move that keeps failing for the same reason once', async (context) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip()
    }
    const root = makeProject({ 'other/one.ts': 'export function one() { return 1 }\n' })
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    writeBriefs(root, 'other/one.ts', { symbols: { one: { line: 'One' } } })
    const index = await open(root)
    const folder = join(root, '.carbon/briefs/files/other')
    chmodSync(folder, 0o555)
    try {
      renameSync(join(root, GREET_PATH), join(root, 'other/hello.ts'))
      await index.reload()
      const updates = index.updates.length
      expect(index.snapshot()?.notices).toEqual([
        `${briefFile('other/hello.ts')} could not be written: EACCES: permission denied`
      ])
      await index.refresh()
      await index.refresh()
      expect(index.updates).toHaveLength(updates)
    } finally {
      chmodSync(folder, 0o755)
    }
  })

  /** An agent described the file and `bye`, and a person rewrote the line of `greet`. */
  function makePersonProject(files: Record<string, string> = {}): string {
    const root = makeProject(files)
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    put(root, briefFile(GREET_PATH), read(root, briefFile(GREET_PATH)).replace('Says hi', 'My own words'))
    return root
  }

  it("moves a person's line to the renamed code and never to a described copy", async () => {
    const root = makePersonProject({ 'lib/copy.ts': GREET })
    writeBriefs(root, 'lib/copy.ts', GREET_DRAFTS)
    const copy = read(root, briefFile('lib/copy.ts'))
    const index = await open(root, 0)
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    await index.reload()
    const line = (): unknown => index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']
    expect(line()).toEqual({ status: 'current', line: 'My own words', edited: true })
    put(root, 'lib/hello.ts', CHANGED)
    await index.reload()
    expect(line()).toEqual({ status: 'stale', line: 'My own words', edited: true })
    expect(read(root, briefFile('lib/copy.ts'))).toBe(copy)
  })

  it("keeps a person's line hidden when an agent described the renamed code first, and shows it after an undo", async () => {
    const root = makePersonProject()
    const index = await open(root, 0)
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    writeBriefs(root, 'lib/hello.ts', { symbols: { greet: { line: 'Returns hi' } } })
    await index.reload()
    await index.refresh()
    expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Returns hi' })
    expect(read(root, briefFile(GREET_PATH))).toContain('My own words')

    renameSync(join(root, 'lib/hello.ts'), join(root, GREET_PATH))
    await index.reload()
    expect(index.snapshot()?.briefs[HI]).toEqual({ status: 'current', line: 'My own words', edited: true })
  })

  it("moves an agent's line with a second rename while closed, and leaves a person's hidden line in its old file", async () => {
    const root = makePersonProject()
    const index = await open(root, 0)
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    writeBriefs(root, 'lib/hello.ts', { symbols: { greet: { line: 'Returns hi' } } })
    await index.reload()
    await index.refresh()
    index.close()

    renameSync(join(root, 'lib/hello.ts'), join(root, 'lib/welcome.ts'))
    const again = await open(root, 0)
    await again.refresh()
    expect(again.snapshot()?.briefs['fn:lib/welcome.ts::greet:0']).toEqual({ status: 'current', line: 'Returns hi' })
    expect(read(root, briefFile(GREET_PATH))).toContain('My own words')
  })

  for (const writer of ['agents', 'people'] as const) {
    it(`moves nothing when two lines that ${writer} wrote lose their code together and fit the same new place`, async () => {
      const copy = 'lib/copy.ts'
      const root = makeProject({ [copy]: GREET })
      for (const [path, line] of [[GREET_PATH, 'First line'], [copy, 'Second line']] as const) {
        writeBriefs(root, path, { symbols: { greet: { line } } })
        if (writer === 'people') {
          put(root, briefFile(path), read(root, briefFile(path)).replace(line, `${line} by hand`))
        }
      }
      const files = [GREET_PATH, copy].map(briefFile)
      const before = files.map((file) => read(root, file))
      const index = await open(root)
      renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
      rmSync(join(root, copy))
      await index.reload()
      await index.refresh()
      expect(index.status('fn:lib/hello.ts::greet:0')).toBe('missing')
      expect(existsSync(join(root, briefFile('lib/hello.ts')))).toBe(false)
      expect(files.map((file) => read(root, file))).toEqual(before)
    })
  }

  it("stops looking for the code of a person's line after the delay, until the project is opened again", async () => {
    const root = makePersonProject()
    const index = await open(root, 0)
    rmSync(join(root, GREET_PATH))
    await index.reload()
    put(root, 'lib/hello.ts', GREET)
    await index.reload()
    expect(index.status('fn:lib/hello.ts::greet:0')).toBe('missing')
    expect(read(root, briefFile(GREET_PATH))).toContain('My own words')
    index.close()

    const again = await open(root, 0)
    expect(again.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'My own words', edited: true })
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
  })

  it("follows a person's line again after its code returned", async () => {
    const root = makePersonProject()
    const index = await open(root, 0)
    rmSync(join(root, GREET_PATH))
    await index.reload()
    put(root, GREET_PATH, GREET)
    await index.reload()
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    await index.reload()
    expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'My own words', edited: true })
  })

  it("keeps a person's later line at a name whose earlier line moved away, when its code goes too", async () => {
    const root = makePersonProject()
    const index = await open(root, 0)
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    await index.reload()
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)

    put(root, GREET_PATH, CHANGED)
    writeBriefs(root, GREET_PATH, { symbols: { greet: { line: 'Says hello' } } })
    put(root, briefFile(GREET_PATH), read(root, briefFile(GREET_PATH)).replace('Says hello', 'My later words'))
    await index.reload()
    expect(index.snapshot()?.briefs[HI]).toEqual({ status: 'current', line: 'My later words', edited: true })
    rmSync(join(root, GREET_PATH))
    await index.reload()
    await index.refresh()
    expect(read(root, briefFile(GREET_PATH))).toContain('My later words')
    expect(read(root, briefFile('lib/hello.ts'))).toContain('My own words')
  })

  for (const newPlaceGoes of [false, true]) {
    it(`${newPlaceGoes ? 'keeps' : 'removes'} the old entry of a person's line that could not be removed after its move${newPlaceGoes ? ' when the new place goes too' : ''}`, async (context) => {
      if (process.platform === 'win32' || process.getuid?.() === 0) {
        context.skip()
      }
      const root = makePersonProject({ 'other/one.ts': 'export function one() { return 1 }\n' })
      const index = await open(root, 0)
      const folder = join(root, '.carbon/briefs/files/lib')
      chmodSync(folder, 0o555)
      try {
        renameSync(join(root, GREET_PATH), join(root, 'other/hello.ts'))
        await index.reload()
      } finally {
        chmodSync(folder, 0o755)
      }
      expect(read(root, briefFile('other/hello.ts'))).toContain('My own words')
      expect(read(root, briefFile(GREET_PATH))).toContain('My own words')
      if (newPlaceGoes) {
        rmSync(join(root, 'other/hello.ts'))
      }
      await index.reload()
      await index.refresh()
      expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(newPlaceGoes)
      expect(read(root, briefFile('other/hello.ts'))).toContain('My own words')
    })
  }

  it.skipIf(process.platform === 'win32')('leaves a brief with its file when the code returns while its move waits for git', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const before = read(root, briefFile(GREET_PATH))
    const index = await open(root)
    const [old, moved] = [join(root, GREET_PATH), join(root, 'lib/hello.ts')]
    // The second conflict check is the last thing before the move.
    interruptGit('*"ls-files --unmerged"*', 2, `cp '${moved}' '${old}'`)
    renameSync(old, moved)
    await index.reload()
    expect(existsSync(old)).toBe(true)
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
    expect(existsSync(join(root, briefFile('lib/hello.ts')))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('drops a planned move when a new graph arrives while it waits for git', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const before = read(root, briefFile(GREET_PATH))
    let graphs = 0
    const index = await open(root, 60000, (graph) => {
      graphs += 1
      return graph
    })
    const signals = mkdtempSync(join(tmpdir(), 'carbonide-signals-'))
    const [waiting, go] = [join(signals, 'waiting'), join(signals, 'go')]
    interruptGit('*"ls-files --unmerged"*', 2, `touch '${waiting}'; while [ ! -f '${go}' ]; do sleep 0.02; done`)
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    const first = index.reload()
    await waitFor(() => existsSync(waiting), 'the move to wait')
    // With a second copy nobody can tell where the brief belongs.
    put(root, 'lib/two.ts', GREET)
    const second = index.reload()
    await waitFor(() => graphs === 3, 'the new graph')
    put(signals, 'go', '')
    await Promise.all([first, second])
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
    expect(existsSync(join(root, briefFile('lib/hello.ts')))).toBe(false)
  })

  for (const [name, pattern, turn] of [
    ['first conflict check', '*"ls-files --unmerged"*', 1],
    ['conflict check before writing', '*"ls-files --unmerged"*', 2],
    ['cherry-pick check', '*CHERRY_PICK_HEAD*', 1],
    ['revert check before writing', '*REVERT_HEAD*', 2],
    ['search for old versions', '*batch-check*', 1]
  ] as const) {
    it.skipIf(process.platform === 'win32')(`tries a move again on its own when only the ${name} failed`, async () => {
      const root = makeProject()
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      commitAll(root)
      if (pattern.includes('_HEAD')) {
        // Only this folder makes the index ask git for these refs. Git before 2.45 cannot create the format.
        mkdirSync(join(root, '.git/reftable'))
      }
      renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
      put(root, 'lib/hello.ts', GREET.replace('"bye"', '"see you"'))
      interruptGit(pattern, turn, 'exit 128')
      // Without the poll, only the retry can start another pass.
      const index = await open(root, 60000, undefined, undefined, { gitPollMs: 60000, gitRetryMs: 50 })
      expect(index.status('fn:lib/hello.ts::greet:0')).toBe('missing')
      await waitFor(() => index.status('fn:lib/hello.ts::greet:0') === 'current')
    })
  }

  it('moves nothing when two places match', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root)
    const before = read(root, briefFile(GREET_PATH))
    rmSync(join(root, GREET_PATH))
    put(root, 'lib/one.ts', GREET)
    put(root, 'lib/two.ts', GREET)
    await index.reload()
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
    expect(index.status('file:lib/one.ts')).toBe('missing')
    expect(index.status('file:lib/two.ts')).toBe('missing')
  })
})

describe('removing briefs', () => {
  it('removes the brief of deleted code only after the delay', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root, 300)
    put(root, GREET_PATH, 'export function greet() {\n  return "hi"\n}\n')
    await index.reload()
    expect(read(root, briefFile(GREET_PATH))).toContain('Says bye')
    await waitFor(() => !read(root, briefFile(GREET_PATH)).includes('Says bye'))
    expect(read(root, briefFile(GREET_PATH))).toContain('Says hi')

    rmSync(join(root, GREET_PATH))
    await index.reload()
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(true)
    await waitFor(() => !existsSync(join(root, briefFile(GREET_PATH))))
  })

  it("never removes a person's line, and shows it again when its code returns", async () => {
    const blog = 'app/blog/page.tsx'
    const page = 'export default function Blog() { return null }\n'
    const root = makeProject({ [blog]: page })
    const group = 'feat:pages:blog'
    const groupFile = '.carbon/briefs/groups/feat/pages/blog.json'
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const first = await open(root, 0)
    await first.save({ target: { kind: 'group', id: group }, drafts: { brief: { line: 'The blog' } } })
    put(root, groupFile, read(root, groupFile).replace('The blog', 'My blog'))
    put(root, briefFile(GREET_PATH), read(root, briefFile(GREET_PATH)).replace('Says hi', 'My own words'))
    rmSync(join(root, GREET_PATH))
    rmSync(join(root, 'app/blog'), { recursive: true })
    await first.reload()
    await first.refresh()
    expect(read(root, briefFile(GREET_PATH))).toContain('My own words')
    expect(read(root, briefFile(GREET_PATH))).not.toContain('Says bye')
    expect(read(root, groupFile)).toContain('My blog')
    expect(first.snapshot()?.briefs[HI]).toBeUndefined()
    first.close()

    const second = await open(root, 0)
    await second.refresh()
    put(root, GREET_PATH, GREET)
    put(root, blog, page)
    await second.reload()
    expect(second.snapshot()?.briefs[HI]).toEqual({ status: 'current', line: 'My own words', edited: true })
    expect(second.snapshot()?.briefs[group]).toEqual({ status: 'current', line: 'My blog', edited: true })
  })

  it('keeps the brief of a file that comes back while git is asked', async (context) => {
    if (process.platform === 'win32') {
      context.skip()
    }
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const before = read(root, briefFile(GREET_PATH))
    const index = await open(root, 0)
    const path = process.env.PATH ?? ''
    const real = path.split(delimiter).map((folder) => join(folder, 'git')).find((file) => existsSync(file))
    const tools = mkdtempSync(join(tmpdir(), 'carbonide-git-'))
    const [away, home] = [join(tools, 'away.ts'), join(root, GREET_PATH)]
    // The conflict check comes after the sources were read, so the file is back only after that.
    put(
      tools,
      'git',
      `#!/bin/sh\ncase "$*" in *"ls-files --unmerged"*) [ -f '${away}' ] && mv '${away}' '${home}';; esac\nexec '${real}' "$@"\n`
    )
    chmodSync(join(tools, 'git'), 0o755)
    renameSync(home, away)
    process.env.PATH = `${tools}${delimiter}${path}`
    try {
      await index.refresh()
    } finally {
      process.env.PATH = path
    }
    expect(existsSync(home)).toBe(true)
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
  })

  it('keeps the brief of a group whose files come back right before it is removed', async (context) => {
    if (process.platform === 'win32') {
      context.skip()
    }
    const root = makeProject({
      'app/blog/page.tsx': 'export default function Blog() { return null }\n',
      'app/api/users/route.ts': 'export function GET() { return null }\n'
    })
    commitAll(root)
    const first = await open(root)
    const files = ['pages/blog', 'api/users'].map((name) => `.carbon/briefs/groups/feat/${name}.json`)
    for (const id of ['feat:pages:blog', 'feat:api:users']) {
      expect((await first.save({ target: { kind: 'group', id }, drafts: { brief: { line: 'One' } } })).ok).toBe(true)
    }
    first.close()
    const path = process.env.PATH ?? ''
    const real = path.split(delimiter).map((folder) => join(folder, 'git')).find((file) => existsSync(file))
    const tools = mkdtempSync(join(tmpdir(), 'carbonide-git-'))
    const [away, checked] = [join(tools, 'away'), join(tools, 'checked')]
    // The second conflict check is the last thing before the removal.
    put(
      tools,
      'git',
      `#!/bin/sh
case "$*" in *"ls-files --unmerged"*)
  if [ -f '${checked}' ] && [ -d '${away}' ]; then mv '${away}'/* '${join(root, 'app')}' && rmdir '${away}'; fi
  touch '${checked}';;
esac
exec '${real}' "$@"
`
    )
    chmodSync(join(tools, 'git'), 0o755)
    mkdirSync(away)
    for (const name of ['blog', 'api']) {
      renameSync(join(root, 'app', name), join(away, name))
    }
    process.env.PATH = `${tools}${delimiter}${path}`
    try {
      await open(root, 0)
    } finally {
      process.env.PATH = path
    }
    expect(existsSync(away)).toBe(false)
    expect(files.map((file) => existsSync(join(root, file)))).toEqual([true, true])
  })

  it('starts the delay again after a checkout, which can bring the code back under a new name', async () => {
    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    const root = makeProject()
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'renamed')
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root, 1500)
    rmSync(join(root, GREET_PATH))
    await index.reload()
    await pause(900)
    git(root, 'switch', '-q', 'renamed')
    // The first delay is over after this, and the graph does not have the new file yet.
    await pause(900)
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(true)
    await index.reload()
    expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })
  })

  for (const place of ['lib/hello.ts', 'lib/other.ts']) {
    const known = place === 'lib/other.ts'
    it(`keeps a brief while its code is back in a ${known ? 'known' : 'new'} file, until the graph has it`, async () => {
      const other = 'export function other() { return 1 }\n'
      const root = makeProject({ 'lib/other.ts': other })
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      const index = await open(root, 300)
      rmSync(join(root, GREET_PATH))
      await index.reload()
      put(root, place, known ? `${other}${GREET}` : GREET)
      await new Promise((resolve) => setTimeout(resolve, 600))
      expect(read(root, briefFile(GREET_PATH))).toContain('Says hi')
      await index.reload()
      expect(index.snapshot()?.briefs[`fn:${place}::greet:0`]).toEqual({ status: 'current', line: 'Says hi' })
      expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
    })
  }

  for (const renamed of ['home.css', 'page.scss']) {
    it(`keeps the brief of a stylesheet renamed to ${renamed} until its import is fixed, and removes it with the file`, async () => {
      const page = 'import "./page.css"\nexport default function Page() { return null }\n'
      const root = makeProject({ 'app/page.css': 'a { color: red }\n', 'app/page.tsx': page })
      writeBriefs(root, 'app/page.css', { brief: { line: 'Red links' } })
      const index = await open(root, 0)
      renameSync(join(root, 'app/page.css'), join(root, `app/${renamed}`))
      await index.reload()
      await index.refresh()
      expect(existsSync(join(root, briefFile('app/page.css')))).toBe(true)

      put(root, 'app/page.tsx', page.replace('page.css', renamed))
      await index.reload()
      expect(index.snapshot()?.briefs[`style:app/${renamed}`]).toEqual({ status: 'current', line: 'Red links' })
      expect(existsSync(join(root, briefFile('app/page.css')))).toBe(false)

      rmSync(join(root, `app/${renamed}`))
      // Another stylesheet that nothing imports does not hold the brief back.
      put(root, 'app/other.css', 'a { color: blue }\n')
      await index.reload()
      expect(existsSync(join(root, briefFile(`app/${renamed}`)))).toBe(false)
    })
  }

  it('keeps briefs after a failed load and while the file has syntax errors', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root, 0)
    put(root, GREET_PATH, 'export function greet( {\n')
    await index.reload()
    await index.refresh()
    expect(read(root, briefFile(GREET_PATH))).toContain('Says bye')
    rmSync(join(root, GREET_PATH))
    await index.refresh(false)
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(true)
    await index.refresh(true)
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
  })

  it('never removes the brief of a file that cannot be read', async (context) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip()
    }
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root, 0)
    for (const path of [GREET_PATH, 'lib']) {
      const mode = statSync(join(root, path)).mode
      chmodSync(join(root, path), 0)
      try {
        await index.reload()
        await index.refresh()
      } finally {
        chmodSync(join(root, path), mode)
      }
      expect(read(root, briefFile(GREET_PATH))).toContain('Says bye')
    }
  })

  it('keeps the brief of a shared group without imports, and removes it with its files', async () => {
    const root = makeProject()
    const index = await open(root, 0)
    const groups = ['feat:shared:lib', 'cap:shared']
    for (const id of groups) {
      expect((await index.save({ target: { kind: 'group', id }, drafts: { brief: { line: 'Shared' } } })).ok).toBe(true)
    }
    const page = read(root, 'app/page.tsx')
    put(root, 'app/page.tsx', 'export default function Page() { return null }\n')
    await index.reload()
    await index.refresh()
    expect(index.snapshot()?.briefs['feat:shared:lib']).toBeUndefined()
    put(root, 'app/page.tsx', page)
    await index.reload()
    expect(groups.map(index.status)).toEqual(['current', 'current'])

    rmSync(join(root, GREET_PATH))
    await index.reload()
    await index.refresh()
    expect(existsSync(join(root, '.carbon/briefs/groups/feat/shared/lib.json'))).toBe(false)
  })

  it('removes the brief of a group without hashing the files of the project', async () => {
    const root = makeProject({ 'app/blog/page.tsx': 'export default function Blog() { return null }\n' })
    const index = await open(root, 0)
    const file = join(root, '.carbon/briefs/groups/feat/pages/blog.json')
    await index.save({ target: { kind: 'group', id: 'feat:pages:blog' }, drafts: { brief: { line: 'The blog' } } })
    expect(existsSync(file)).toBe(true)
    const hashed: string[] = []
    hashing.onFile = (path) => hashed.push(path)
    rmSync(join(root, 'app/blog'), { recursive: true })
    await index.reload()
    await index.refresh()
    expect(existsSync(file)).toBe(false)
    expect(hashed).toEqual([])
  })

  it('keeps the brief of a group while its files cannot be read, and removes it when they are gone', async (context) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip()
    }
    const root = makeProject({ 'app/blog/page.tsx': 'export default function Blog() { return null }\n' })
    const index = await open(root, 0)
    const file = join(root, '.carbon/briefs/groups/feat/pages/blog.json')
    await index.save({ target: { kind: 'group', id: 'feat:pages:blog' }, drafts: { brief: { line: 'The blog' } } })
    chmodSync(join(root, 'app/blog'), 0)
    try {
      await index.reload()
      await index.refresh()
    } finally {
      chmodSync(join(root, 'app/blog'), 0o755)
    }
    expect(existsSync(file)).toBe(true)
    rmSync(join(root, 'app/blog'), { recursive: true })
    await index.reload()
    await index.refresh()
    expect(existsSync(file)).toBe(false)
  })

  it('keeps briefs when a branch is switched and switched back', async () => {
    const root = makeProject()
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'without')
    rmSync(join(root, GREET_PATH))
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const before = read(root, briefFile(GREET_PATH))
    // Only the clock stands still, so a slow computer cannot use up the delay between the switches.
    vi.useFakeTimers({ toFake: ['Date'] })
    const index = await open(root, 400)

    git(root, 'switch', '-q', 'without')
    await index.reload()
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
    git(root, 'switch', '-q', 'main')
    await index.reload()
    vi.setSystemTime(Date.now() + 600)
    await new Promise((resolve) => setTimeout(resolve, 600))
    await index.refresh()
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
    expect(index.status(HI)).toBe('current')
  })
})

describe('git operations', () => {
  function conflicted(): string {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'other')
    put(root, GREET_PATH, CHANGED)
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    put(root, GREET_PATH, GREET.replace('"hi"', '"hey"'))
    commitAll(root)
    return root
  }

  for (const place of ['checkout', 'worktree'] as const) {
    for (const operation of ['merge', 'rebase', 'cherry-pick'] as const) {
      it(`writes nothing during a ${operation} in a ${place}, and settles when it is finished`, async () => {
        const main = conflicted()
        let root = main
        if (place === 'worktree') {
          root = join(mkdtempSync(join(tmpdir(), 'carbonide-worktree-')), 'tree')
          git(main, 'worktree', 'add', '-q', '-b', 'tree', root)
        }
        const index = await open(root, 0)
        expect(index.snapshot()?.settled).toBe(true)
        expect(() => git(root, operation, 'other')).toThrow()

        put(root, GREET_PATH, 'export function greet() {\n  return "both"\n}\n')
        const before = read(root, briefFile(GREET_PATH))
        await index.reload()
        await index.refresh()
        expect(index.snapshot()?.settled).toBe(false)
        const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
        expect((await index.save(request)).ok).toBe(false)
        expect(read(root, briefFile(GREET_PATH))).toBe(before)

        git(root, 'add', '-A')
        git(root, operation, '--continue')
        // Nothing in the working tree changes here. The index has to notice git itself.
        await waitFor(() => index.snapshot()?.settled === true)
        expect(index.status(HI)).toBe('stale')
        // Git can finish in the middle of a pass. That pass is settled, but only the next one writes.
        await waitFor(() => !read(root, briefFile(GREET_PATH)).includes('Says bye'))
      })
    }
  }

  for (const operation of ['squash merge', 'stash pop'] as const) {
    it(`writes nothing while a ${operation} has conflicts, and settles when they are resolved`, async () => {
      const root = conflicted()
      if (operation === 'stash pop') {
        put(root, GREET_PATH, CHANGED)
        git(root, 'stash', 'push', '-q')
        put(root, GREET_PATH, GREET.replace('"hi"', '"hey there"'))
        commitAll(root)
      }
      const index = await open(root, 0)
      const args = operation === 'stash pop' ? ['stash', 'pop'] : ['merge', '--squash', 'other']
      expect(() => git(root, ...args)).toThrow()

      put(root, GREET_PATH, 'export function greet() {\n  return "both"\n}\n')
      const before = read(root, briefFile(GREET_PATH))
      await index.reload()
      await index.refresh()
      expect(index.snapshot()?.settled).toBe(false)
      const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
      expect((await index.save(request)).ok).toBe(false)
      expect(read(root, briefFile(GREET_PATH))).toBe(before)

      git(root, 'add', '-A')
      await waitFor(() => index.snapshot()?.settled === true)
      await waitFor(() => !read(root, briefFile(GREET_PATH)).includes('Says bye'))
    })
  }

  it('writes nothing while git cannot check for conflicts, but still saves without git', async () => {
    const root = conflicted()
    put(root, GREET_PATH, CHANGED)
    git(root, 'stash', 'push', '-q')
    put(root, GREET_PATH, GREET.replace('"hi"', '"hey there"'))
    commitAll(root)
    expect(() => git(root, 'stash', 'pop')).toThrow()
    const plain = makeProject()
    const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
    const path = process.env.PATH
    process.env.PATH = mkdtempSync(join(tmpdir(), 'carbonide-no-git-'))
    try {
      const index = await open(root)
      expect(index.snapshot()?.settled).toBe(false)
      const before = read(root, briefFile(GREET_PATH))
      const saved = await index.save(request)
      expect(saved).toMatchObject({ ok: false, error: expect.stringContaining('could not check') })
      expect(read(root, briefFile(GREET_PATH))).toBe(before)
      expect((await (await open(plain)).save(request)).ok).toBe(true)
    } finally {
      process.env.PATH = path
    }
  })

  it.skipIf(process.platform === 'win32')('names an unfinished merge when the check for conflicts fails too', async () => {
    const root = makeProject()
    commitAll(root)
    const index = await open(root, 60000, undefined, undefined, { gitPollMs: 60000 })
    put(root, '.git/MERGE_HEAD', '')
    interruptGit('*"ls-files --unmerged"*', 1, 'exit 128')
    const saved = await index.save({ target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS })
    expect(saved).toEqual({ ok: false, error: 'Finish the git operation before saving briefs.' })
  })

  it('saves, moves and removes briefs when git may not look in the repository above the project', async () => {
    const top = realpathSync(conflicted())
    expect(() => git(top, 'merge', 'other')).toThrow()
    const root = join(top, 'packages/web')
    put(root, 'package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }))
    put(root, 'app/page.tsx', 'export default function Page() { return null }\n')
    put(root, GREET_PATH, GREET)
    vi.stubEnv('GIT_CEILING_DIRECTORIES', top)
    const index = await open(root, 0)
    expect(index.snapshot()?.settled).toBe(true)
    const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
    expect(await index.save(request)).toEqual({ ok: true, kept: [] })

    rmSync(join(root, GREET_PATH))
    put(root, 'lib/hello.ts', GREET.replace('"bye"', '"see you"'))
    await index.reload()
    expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })
    // The other function changed, so its brief has no match and is removed.
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('asks git again where the repository is after only that check failed', async () => {
    const top = realpathSync(conflicted())
    expect(() => git(top, 'merge', 'other')).toThrow()
    const root = join(top, 'packages/web')
    put(root, 'package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }))
    put(root, 'app/page.tsx', 'export default function Page() { return null }\n')
    put(root, GREET_PATH, GREET)
    vi.stubEnv('GIT_CEILING_DIRECTORIES', top)
    interruptGit('*absolute-git-dir*', 1, 'exit 128')
    // The search on disk finds the repository above, which git may not use. Only the retry can correct that.
    const index = await open(root, 60000, undefined, undefined, { gitPollMs: 60000, gitRetryMs: 50 })
    expect(index.snapshot()?.settled).toBe(false)
    await waitFor(() => index.snapshot()?.settled === true)
    const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
    expect(await index.save(request)).toEqual({ ok: true, kept: [] })
  })

  it.skipIf(process.platform === 'win32')('says when git could not name the ignored files, until it can again', async () => {
    const root = makeProject()
    put(root, '.gitignore', `${GREET_PATH}\n`)
    commitAll(root)
    interruptGit('*"check-ignore -z"*', 1, 'exit 128')
    const index = await open(root, 60000, undefined, undefined, { gitPollMs: 60000, gitRetryMs: 50 })
    expect(index.snapshot()?.ignoredUnknown).toBe(true)
    await waitFor(() => index.snapshot()?.ignoredUnknown === undefined)
    expect(ignoredIds(index)).toContain(HI)
  })

  it.skipIf(process.platform === 'win32')('looks at HEAD again on its own when only that check failed', async () => {
    const root = makeProject()
    commitAll(root)
    // Without the poll, only the retry can start another pass.
    const index = await open(root, 60000, undefined, 50, { gitPollMs: 60000, gitRetryMs: 50 })
    git(root, 'commit', '-q', '--allow-empty', '-m', 'Empty')
    interruptGit('*symbolic-ref*', 1, 'exit 128')
    await index.refresh()
    expect(index.snapshot()?.marks).toEqual([])
    await waitFor(() => index.snapshot()?.marks.includes(HI) === true)
  })

  it('sees conflicts outside a project that is a folder of the repository', async () => {
    const root = conflicted()
    put(root, 'packages/web/package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }))
    put(root, 'packages/web/app/page.tsx', 'export default function Page() { return null }\n')
    commitAll(root)
    const index = await open(join(root, 'packages/web'), 0)
    expect(index.snapshot()?.settled).toBe(true)
    expect(() => git(root, 'merge', '--squash', 'other')).toThrow()
    await index.refresh()
    expect(index.snapshot()?.settled).toBe(false)
  })

  it('notices a cherry-pick in a repository with the reftable format', async (context) => {
    const root = makeProject()
    try {
      git(root, 'init', '-q', '-b', 'main', '--ref-format=reftable')
    } catch {
      // Git before 2.45 does not know this format.
      context.skip()
    }
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'other')
    put(root, GREET_PATH, CHANGED)
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    put(root, GREET_PATH, GREET.replace('"hi"', '"hey"'))
    commitAll(root)
    const index = await open(root)
    expect(() => git(root, 'cherry-pick', 'other')).toThrow()
    // Resolved but not finished, so only the ref tells that the operation goes on.
    git(root, 'add', '-A')
    await index.refresh()
    expect(index.snapshot()?.settled).toBe(false)
    git(root, 'cherry-pick', '--skip')
    await waitFor(() => index.snapshot()?.settled === true)
  })

  for (const format of ['files', 'reftable'] as const) {
    it(`marks briefs that were missing all along only when HEAD really moves, with ${format} refs`, async (context) => {
      const root = makeProject()
      if (format === 'reftable') {
        try {
          git(root, 'init', '-q', '-b', 'main', '--ref-format=reftable')
        } catch {
          // Git before 2.45 does not know this format.
          context.skip()
        }
      }
      commitAll(root)
      const gitDir = join(root, '.git')
      const index = await open(root, 60000, undefined, 50)
      const stamp = gitHeadStamp(gitDir)
      // The first one is logged for HEAD. The second one rewrites the tables, as a fetch does.
      git(root, 'reset', '-q', '--hard')
      git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
      expect(gitHeadStamp(gitDir)).not.toBe(stamp)
      await index.refresh()
      await new Promise((resolve) => setTimeout(resolve, 200))
      await index.refresh()
      expect(index.snapshot()?.marks).toEqual([])

      git(root, 'commit', '-q', '--allow-empty', '-m', 'Empty')
      await waitFor(() => index.snapshot()?.marks.includes(HI) === true)
    })
  }

  for (const [place, format] of [
    ['repository', 'files'],
    ['worktree', 'files'],
    ['worktree', 'reftable']
  ] as const) {
    it(`sees HEAD move in a ${place} without a reflog, with ${format} refs`, (context) => {
      const main = makeProject()
      if (format === 'reftable') {
        try {
          git(main, 'init', '-q', '-b', 'main', '--ref-format=reftable')
        } catch {
          // Git before 2.45 does not know this format.
          context.skip()
        }
      }
      commitAll(main)
      git(main, 'config', 'core.logAllRefUpdates', 'false')
      let root = main
      if (place === 'worktree') {
        root = join(mkdtempSync(join(tmpdir(), 'carbonide-tree-')), 'tree')
        git(main, 'worktree', 'add', '-q', '-b', 'tree', root)
      }
      const gitDir = git(root, 'rev-parse', '--absolute-git-dir').trim()
      // Git still adds to a log that exists.
      rmSync(join(gitDir, 'logs'), { recursive: true, force: true })
      const stamps = [gitHeadStamp(gitDir)]
      for (const args of [
        ['commit', '-q', '--allow-empty', '-m', 'Empty'],
        ['switch', '-q', '-c', 'next'],
        ['switch', '-q', '--detach'],
        ['commit', '-q', '--allow-empty', '-m', 'Detached']
      ]) {
        git(root, ...args)
        stamps.push(gitHeadStamp(gitDir))
      }
      expect(existsSync(join(gitDir, 'logs/HEAD'))).toBe(false)
      expect(new Set(stamps).size).toBe(stamps.length)
    })
  }

  for (const state of ['a detached HEAD', 'a branch without commits'] as const) {
    it(`marks briefs that were missing all along after a commit on ${state}`, async () => {
      const root = makeProject()
      if (state === 'a detached HEAD') {
        commitAll(root)
        git(root, 'switch', '-q', '--detach')
      } else {
        git(root, 'init', '-q', '-b', 'main')
      }
      const index = await open(root, 60000, undefined, 50)
      await new Promise((resolve) => setTimeout(resolve, 100))
      await index.refresh()
      expect(index.snapshot()?.marks).toEqual([])

      git(root, 'add', '-A')
      git(root, 'commit', '-q', '--allow-empty', '-m', 'Next')
      await waitFor(() => index.snapshot()?.marks.includes(HI) === true)
    })
  }

  it('marks an edited file when git cannot run, but not during an operation', async () => {
    const root = conflicted()
    put(root, GREET_PATH, GREET)
    const path = process.env.PATH
    process.env.PATH = mkdtempSync(join(tmpdir(), 'carbonide-no-git-'))
    try {
      const index = await open(root, 60000, undefined, 100)
      put(root, GREET_PATH, CHANGED)
      index.sourcesChanged([GREET_PATH])
      await index.refresh()
      expect(index.snapshot()?.marks).toEqual([])
      await waitFor(() => index.snapshot()?.marks.includes(HI) === true)
      expect(index.snapshot()?.marks).toEqual([FILE, HI])
      expect(index.snapshot()?.settled).toBe(false)

      put(root, '.git/MERGE_HEAD', '')
      put(root, GREET_PATH, GREET.replace('"hi"', '"howdy"'))
      index.sourcesChanged([GREET_PATH])
      await index.refresh()
      await new Promise((resolve) => setTimeout(resolve, 200))
      await index.refresh()
      expect(index.snapshot()?.marks).toEqual([])
      rmSync(join(root, '.git/MERGE_HEAD'))
      await waitFor(() => index.snapshot()?.marks.includes(HI) === true)
    } finally {
      process.env.PATH = path
    }
  })

  it('does not mark a brief as out of date while its code cannot be read', async (context) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip()
    }
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root, 60000, undefined, 50)
    const full = join(root, GREET_PATH)
    const mode = statSync(full).mode
    chmodSync(full, 0)
    try {
      index.sourcesChanged([GREET_PATH])
      await index.reload()
      await new Promise((resolve) => setTimeout(resolve, 100))
      await index.refresh()
      expect(index.status(FILE)).toBe('stale')
      expect(index.snapshot()?.marks).toEqual([])
    } finally {
      chmodSync(full, mode)
    }
    put(root, GREET_PATH, CHANGED)
    await index.reload()
    await waitFor(() => index.snapshot()?.marks.includes(FILE) === true)
  })

  it('reads code again on its own after it could not be read, and keeps a mark meanwhile', async (context) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip()
    }
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root, 60000, undefined, 50)
    const full = join(root, GREET_PATH)
    const mode = statSync(full).mode
    put(root, GREET_PATH, CHANGED)
    chmodSync(full, 0)
    try {
      index.sourcesChanged([GREET_PATH])
      await index.refresh()
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(index.snapshot()?.marks).toEqual([])
      // Nothing tells the index about this, as when another program lets go of a file.
      chmodSync(full, mode)
      await waitFor(() => index.snapshot()?.marks.includes(FILE) === true)

      chmodSync(full, 0)
      await index.refresh()
      expect(index.snapshot()?.marks).toContain(FILE)
    } finally {
      chmodSync(full, mode)
    }
  })

  it('corrects the mark of a group once its code can be read again and the graph reloads', async (context) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip()
    }
    const page = 'export default function Page() { return null }\n'
    const root = makeProject({ 'app/blog/page.tsx': page, 'app/blog/new/page.tsx': page })
    const group = 'feat:pages:blog'
    const index = await open(root, 60000, undefined, 50)
    await index.save({ target: { kind: 'group', id: group }, drafts: { brief: { line: 'The blog' } } })
    expect(index.status(group)).toBe('current')
    const folder = join(root, 'app/blog/new')
    const mode = statSync(folder).mode
    chmodSync(folder, 0)
    try {
      await index.reload()
      expect(index.status(group)).toBe('stale')
      await waitFor(() => index.snapshot()?.marks.includes(group) === true)
    } finally {
      chmodSync(folder, mode)
    }
    await index.reload()
    expect(index.status(group)).toBe('current')
    expect(index.snapshot()?.marks).not.toContain(group)
  })

  it('marks code that changed before the project opened only once git gives the old version', async () => {
    const root = conflicted()
    const path = process.env.PATH
    const noGit = mkdtempSync(join(tmpdir(), 'carbonide-no-git-'))
    process.env.PATH = noGit
    try {
      const index = await open(root, 60000, undefined, 50)
      await new Promise((resolve) => setTimeout(resolve, 100))
      await index.refresh()
      expect(index.snapshot()?.marks).toEqual([])

      process.env.PATH = path
      await index.refresh()
      await waitFor(() => index.snapshot()?.marks.includes(HI) === true)
      expect(index.snapshot()?.marks).toEqual([FILE, HI])

      // The old version was read once, so another failure changes nothing.
      process.env.PATH = noGit
      await index.refresh()
      await new Promise((resolve) => setTimeout(resolve, 100))
      await index.refresh()
      expect(index.snapshot()?.settled).toBe(false)
      expect(index.snapshot()?.marks).toEqual([FILE, HI])
    } finally {
      process.env.PATH = path
    }
  })

  it('shows a brief as current when git fails but a version seen before has the same code', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root)
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])
    vi.stubEnv('PATH', mkdtempSync(join(tmpdir(), 'carbonide-no-git-')))
    put(root, GREET_PATH, CHANGED)
    await index.refresh()
    expect([FILE, HI, BYE].map(index.status)).toEqual(['stale', 'stale', 'current'])
    expect(index.snapshot()?.briefs[HI]).toEqual({ status: 'stale', line: 'Says hi' })
  })

  it('still sees an operation when git cannot run', async () => {
    const root = conflicted()
    expect(() => git(root, 'merge', 'other')).toThrow()
    const path = process.env.PATH
    process.env.PATH = mkdtempSync(join(tmpdir(), 'carbonide-no-git-'))
    try {
      const index = await open(root)
      expect(index.snapshot()?.settled).toBe(false)
    } finally {
      process.env.PATH = path
    }
  })

  it('marks new source as missing and matching briefs as current after a pull', async () => {
    const upstream = makeProject()
    commitAll(upstream)
    const root = join(mkdtempSync(join(tmpdir(), 'carbonide-pull-')), 'clone')
    git(upstream, 'clone', '-q', upstream, root)
    const index = await open(root)

    put(upstream, 'lib/extra.ts', 'export function extra() { return 1 }\n')
    writeBriefs(upstream, GREET_PATH, GREET_DRAFTS)
    commitAll(upstream)
    git(root, 'pull', '-q', '--ff-only')
    await index.reload()
    expect(index.status('file:lib/extra.ts')).toBe('missing')
    expect(index.status('fn:lib/extra.ts::extra:0')).toBe('missing')
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])
    expect(index.snapshot()?.settled).toBe(true)

    put(upstream, GREET_PATH, CHANGED)
    commitAll(upstream)
    git(root, 'pull', '-q', '--ff-only')
    await index.reload()
    expect([FILE, HI, BYE].map(index.status)).toEqual(['stale', 'stale', 'current'])
    expect(git(root, 'status', '--porcelain')).toBe('')
  })

  it('leaves the git index alone when it saves', async () => {
    const root = makeProject()
    commitAll(root)
    const index = await open(root)
    await index.save({ target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS })
    expect(git(root, 'status', '--porcelain')).toBe('?? .carbon/\n')
    expect(git(root, 'rev-list', '--count', 'HEAD').trim()).toBe('1')
  })
})
