import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_SEARCH_LINES, type SearchResult } from '../shared/search'
import { canCreateSymlink, commitAll, initGitProject } from './agent-runs.fixtures'
import { openChat } from './chat.fixtures'
import { createProjectSearch, matchingLines, type SearchQuery } from './search'

/** Runs after each folder that the search lists, with its path. */
const afterListing = vi.hoisted(() => ({ run: (_folder: string): void => undefined }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  const readdir = async (...args: unknown[]): Promise<unknown> => {
    const entries = await (original.readdir as (...all: unknown[]) => Promise<unknown>)(...args)
    afterListing.run(String(args[0]))
    return entries
  }
  return { ...original, readdir }
})
afterEach(() => {
  afterListing.run = () => undefined
})

const query = (text: string, options: Partial<SearchQuery> = {}): SearchQuery => ({
  text,
  matchCase: false,
  wholeWord: false,
  ...options
})

function tempFolder(files: Record<string, string | Buffer> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-search-')))
  write(root, files)
  return root
}

function write(root: string, files: Record<string, string | Buffer>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

const find = (root: string, text: string, options?: Partial<SearchQuery>): Promise<SearchResult> =>
  createProjectSearch().find(root, query(text, options))

/** Each match as its path and line. */
function placesOf(result: SearchResult): string[] {
  if (!result.ok) {
    throw new Error(JSON.stringify(result))
  }
  return result.files.flatMap(({ path, lines }) => lines.map(({ line }) => `${path}:${line}`))
}

describe('the lines with a match', () => {
  const numbers = (content: string, text: string, options?: Partial<SearchQuery>): number[] =>
    matchingLines(content, query(text, options)).map(({ line }) => line)

  it('follow match case and whole word', () => {
    const content = 'greet\nGreet\ngreeting\nre-greet()\n_greet\n'
    expect(numbers(content, 'greet')).toEqual([1, 2, 3, 4, 5])
    expect(numbers(content, 'greet', { matchCase: true })).toEqual([1, 3, 4, 5])
    expect(numbers(content, 'greet', { wholeWord: true })).toEqual([1, 2, 4])
    expect(numbers(content, 'greet', { matchCase: true, wholeWord: true })).toEqual([1, 4])
    // Letters outside of English are part of a word too.
    expect(numbers('é\nété\n', 'É', { wholeWord: true })).toEqual([1])
    // The end of the text that is no part of a word needs no space around it.
    expect(numbers('call(greet)\n', '(greet)', { wholeWord: true })).toEqual([1])
  })

  it('have the text as it is written, never as a pattern', () => {
    expect(numbers('a.c\nabc\n', 'a.c')).toEqual([1])
    for (const text of ['.*', '[a-z]+', '(', '\\', '$&', '^a|b$', '{2}', 'a/b-c']) {
      expect(numbers(`abc\n${text}\n`, text)).toEqual([2])
    }
  })

  it('have the numbers of the file tab, whatever ends the lines', () => {
    expect(numbers('one\r\ntwo\rx\n\nx', 'x')).toEqual([3, 5])
  })

  it('show the part around the first match, with every match in it', () => {
    expect(matchingLines('\t  const a = a\n', query('a'))).toEqual([{ line: 1, text: 'const a = a', cut: false, marks: [[6, 7], [10, 11]] }])
    const [long] = matchingLines(`${'x'.repeat(5000)}needle${'y'.repeat(5000)}needle`, query('needle'))
    expect(long).toMatchObject({ line: 1, cut: true, marks: [[8, 14]] })
    expect(long?.text).toHaveLength(200)
    // The space in front of a line can be the match itself.
    expect(matchingLines('    a', query('  '))[0]).toMatchObject({ text: '    a', marks: [[0, 2], [2, 4]] })
  })
})

describe('the search in a project', () => {
  it('leaves out what git ignores, the folders of tools and binary files', async () => {
    const root = tempFolder({
      '.gitignore': 'dist/\n.env\n',
      'app/page.tsx': 'needle\n',
      'dist/page.js': 'needle\n',
      '.env': 'needle\n',
      'node_modules/pkg/index.js': 'needle\n',
      'image.png': Buffer.from('needle\0needle'),
      'latin.txt': Buffer.from([0xe9, ...Buffer.from('needle')])
    })
    commitAll(root)
    // Git knows nothing of this file yet, but does not ignore it.
    write(root, { 'lib/new.ts': 'one\nneedle\n' })
    expect(placesOf(await find(root, 'needle'))).toEqual(['app/page.tsx:1', 'lib/new.ts:2'])
  })

  it('works without a repository', async () => {
    const root = tempFolder({ 'b.ts': 'needle\n', 'app/a.ts': 'needle\n', 'node_modules/x.js': 'needle\n' })
    expect(placesOf(await find(root, 'needle'))).toEqual(['b.ts:1', 'app/a.ts:1'])
  })

  it('says so when git cannot list the files, because a list without git has what it ignores', async () => {
    const root = initGitProject('one')
    writeFileSync(join(root, '.git/index'), 'broken')
    await expect(find(root, 'one')).resolves.toMatchObject({
      ok: false,
      canceled: false,
      error: expect.stringContaining('Git could not list the files')
    })
  })

  it.each(['-e', '--output=stolen.txt', '-', '$(touch stolen.txt)', '`touch stolen.txt`', '; touch stolen.txt', '"\' && x'])(
    'finds the text %s, which is no option and no command',
    async (text) => {
      const root = tempFolder({ 'a.txt': `first\n${text}\n` })
      commitAll(root)
      expect(placesOf(await find(root, text))).toEqual(['a.txt:2'])
      expect(existsSync(join(root, 'stolen.txt'))).toBe(false)
    }
  )

  it.skipIf(!canCreateSymlink()).each([true, false])('follows no link out of the project, with git: %s', async (withGit) => {
    const outside = tempFolder({ 'secret.txt': 'needle\n', 'app/page.tsx': 'needle\n' })
    const root = tempFolder({ 'in.txt': 'needle\n', 'app/page.tsx': 'needle\n' })
    symlinkSync(join(outside, 'secret.txt'), join(root, 'file.txt'))
    symlinkSync(outside, join(root, 'folder'))
    if (withGit) {
      commitAll(root)
    }
    // Git still lists the file in this folder.
    renameSync(join(root, 'app'), join(outside, 'moved'))
    symlinkSync(join(outside, 'app'), join(root, 'app'))
    expect(placesOf(await find(root, 'needle'))).toEqual(['in.txt:1'])

    const link = join(outside, 'project')
    symlinkSync(root, link)
    await expect(find(link, 'needle')).resolves.toMatchObject({ ok: false, canceled: false })
  })

  it.skipIf(!canCreateSymlink())('lists no folder that became a link after it was found', async () => {
    const outside = tempFolder({ 'deep/secret.txt': 'needle\n' })
    const root = tempFolder({ 'in.txt': 'needle\n', 'app/deep/page.tsx': 'needle\n', 'lib/a.ts': 'needle\n' })
    const listed: string[] = []
    afterListing.run = (folder) => {
      listed.push(folder)
      // The walk knows `app/deep` by now, and the folder around it changes.
      if (folder === join(root, 'app')) {
        renameSync(join(root, 'app'), join(outside, 'moved'))
        symlinkSync(outside, join(root, 'app'))
      }
    }
    expect(placesOf(await find(root, 'needle'))).toEqual(['in.txt:1', 'lib/a.ts:1'])
    expect(listed).toEqual([root, join(root, 'app'), join(root, 'lib')])
  })

  it('stops in folders without files when it is canceled', async () => {
    const root = tempFolder()
    mkdirSync(join(root, 'a/b/c/d'), { recursive: true })
    const search = createProjectSearch()
    const listed: string[] = []
    afterListing.run = (folder) => {
      listed.push(folder)
      if (folder === join(root, 'a')) {
        search.cancel()
      }
    }
    await expect(search.find(root, query('needle'))).resolves.toEqual({ ok: false, canceled: true })
    expect(listed).toEqual([root, join(root, 'a')])
  })

  it('ends at the limit and says that there is more', async () => {
    const root = tempFolder({ 'a.txt': 'needle\n'.repeat(MAX_SEARCH_LINES - 1), 'b.txt': 'needle\n' })
    const full = await find(root, 'needle')
    expect(placesOf(full)).toHaveLength(MAX_SEARCH_LINES)
    expect(full).toMatchObject({ more: false })
    write(root, { 'c.txt': 'needle\n' })
    const cut = await find(root, 'needle')
    expect(placesOf(cut)).toHaveLength(MAX_SEARCH_LINES)
    expect(cut).toMatchObject({ more: true })
  })

  it('counts the files that are too large', async () => {
    const root = tempFolder({ 'a.txt': 'needle\n', 'data.sql': 'needle\n'.repeat(400_000) })
    const result = await find(root, 'needle')
    expect(placesOf(result)).toEqual(['a.txt:1'])
    expect(result).toMatchObject({ tooLarge: 1, more: false })
  })

  it('cancels the search before it, and stops when it is told to', async () => {
    const root = initGitProject('one')
    const search = createProjectSearch()
    const canceled = { ok: false, canceled: true }
    const first = search.find(root, query('return'))
    const second = search.find(root, query('return'))
    await expect(first).resolves.toEqual(canceled)
    expect(placesOf(await second)).toEqual(['app/page.tsx:1'])

    const third = search.find(root, query('return'))
    search.cancel()
    await expect(third).resolves.toEqual(canceled)
  })

  it('lets the host do other work, which can cancel it in the middle of the files', async () => {
    const files = Array.from({ length: 3000 }, (_, index) => [`${index}.txt`, 'some text\n'.repeat(200)] as const)
    const root = tempFolder(Object.fromEntries(files))
    const search = createProjectSearch()
    let isDone = false
    let turns = 0
    const work = (): void => {
      turns += 1
      if (turns === 5) {
        search.cancel()
      }
      if (!isDone) {
        setTimeout(work, 1)
      }
    }
    setTimeout(work, 1)
    await expect(search.find(root, query('missing'))).resolves.toEqual({ ok: false, canceled: true })
    isDone = true
    expect(turns).toBeGreaterThanOrEqual(5)
  })
})

describe('the host', () => {
  it('searches only the open project, and cancels the search when it closes', async () => {
    const { root, request } = await openChat([])
    const wanted = { type: 'search.find', root, ...query('return') } as const
    const found = await request(wanted)
    expect(found.type === 'search.done' && placesOf(found.result)).toEqual(['app/page.tsx:1'])
    const refused = { type: 'search.done', result: { ok: false, canceled: false, error: 'That project is not open.' } }
    await expect(request({ ...wanted, root: '/etc' })).resolves.toMatchObject(refused)

    const canceled = { type: 'search.done', result: { ok: false, canceled: true } }
    const running = request(wanted)
    await expect(request({ type: 'search.cancel' })).resolves.toMatchObject(canceled)
    await expect(running).resolves.toMatchObject(canceled)

    const last = request(wanted)
    await request({ type: 'project.close' })
    await expect(last).resolves.toMatchObject(canceled)
    await expect(request(wanted)).resolves.toMatchObject(refused)
  })
})
