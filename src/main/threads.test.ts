import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EMPTY_DRAFT,
  EMPTY_THREAD_STORE,
  isThreadsChange,
  type Thread,
  type ThreadsChange
} from '../shared/threads'
import { folderHash } from './layout'
import {
  pageFilePath,
  readProjectThreads,
  threadFilePath,
  threadsFolder,
  threadsIndexPath,
  writeProjectThreads
} from './threads'

const THREAD: Thread = {
  id: 'thread-1',
  title: 'Rename the page',
  titleFixed: false,
  provider: 'claude',
  model: null,
  branch: 'main',
  runId: 'run-1',
  items: [{ kind: 'user', text: 'Rename the page', files: ['/tmp/a.png'] }],
  context: [],
  undelivered: [{ from: 'context', text: 'A result' }],
  draft: EMPTY_DRAFT,
  createdAt: 1,
  activeAt: 2,
  running: false,
  unread: true,
  pinned: 0,
  settledAt: null,
  neverSettle: true,
  snoozedUntil: 5,
  archivedAt: null,
  limit: { resetsAt: 9, resume: true },
  parentId: null
}
const OTHER: Thread = { ...THREAD, id: 'thread-2', title: 'Other', createdAt: 2 }

const change = (ids: string[], changed: Thread[], openThreadId: string | null = null): ThreadsChange => ({
  index: { version: 1, openThreadId, threads: ids },
  changed
})

const temporary = (): string => mkdtempSync(join(tmpdir(), 'carbonide-threads-'))

/** A project with both threads. */
function saved() {
  const dir = temporary()
  const root = temporary()
  const { key } = readProjectThreads(dir, root)
  const folder = threadsFolder(dir, key)
  writeProjectThreads(dir, key, change([THREAD.id, OTHER.id], [THREAD, OTHER], THREAD.id))
  return { dir, key, folder, load: () => readProjectThreads(dir, root) }
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('project threads', () => {
  it('keeps the threads of each project apart, and reads them back as they were', () => {
    const { dir, key, load } = saved()
    const store = { version: 1, openThreadId: THREAD.id, threads: [THREAD, OTHER] }
    expect(load()).toEqual({ key, store, notices: [], writable: true })
    expect(readProjectThreads(dir, temporary()).store).toEqual(EMPTY_THREAD_STORE)
    expect(readdirSync(join(dir, 'threads'))).toEqual([key])
  })

  it('writes only the threads that changed, and deletes the file of a removed one', () => {
    const { dir, key, folder, load } = saved()
    const fileOf = (id: string): number => statSync(threadFilePath(folder, id)).ino
    const before = [fileOf(THREAD.id), fileOf(OTHER.id)]
    const renamed = { ...OTHER, title: 'Renamed' }
    writeProjectThreads(dir, key, change([OTHER.id, THREAD.id], [renamed]))
    expect(load().store.threads).toEqual([renamed, THREAD])
    expect(fileOf(THREAD.id)).toBe(before[0])
    expect(fileOf(OTHER.id)).not.toBe(before[1])

    writeProjectThreads(dir, key, change([OTHER.id], []))
    expect(load().store.threads).toEqual([renamed])
    expect(readdirSync(folder).sort()).toEqual(['index.json', `thread-${OTHER.id}.json`])
  })

  it('keeps a long page in a file of its own until no thread needs it', () => {
    const { dir, key, folder, load } = saved()
    const visual = (pageId: string): Thread['items'][number] => ({ kind: 'visual', title: 'Sales', pageId, text: '' })
    const first = { ...THREAD, items: [visual('one')] }
    const second = { ...OTHER, items: [visual('two')] }
    const both = { ...change([THREAD.id, OTHER.id], [first, second]), pages: { one: '<p>1</p>', two: '<p>2</p>' } }
    expect(isThreadsChange(both)).toBe(true)
    expect(isThreadsChange({ ...both, pages: { '../one': '' } })).toBe(false)
    writeProjectThreads(dir, key, both)
    expect(load()).toMatchObject({ pages: both.pages, notices: [] })

    // The user can still undo this, so the page goes away only with the next launch.
    writeProjectThreads(dir, key, change([OTHER.id], []))
    expect(existsSync(pageFilePath(folder, 'one'))).toBe(true)
    expect(load().pages).toEqual({ two: '<p>2</p>' })
    expect(existsSync(pageFilePath(folder, 'one'))).toBe(false)

    // A thread that was set aside can be repaired by hand.
    writeFileSync(threadFilePath(folder, OTHER.id), `${JSON.stringify(second)}}`)
    load()
    load()
    expect(existsSync(pageFilePath(folder, 'two'))).toBe(true)
  })

  it('still loads a thread when the file of its page is missing, says so, and reads the file once it is back', () => {
    const { dir, key, folder, load } = saved()
    const items: Thread['items'] = [{ kind: 'visual', title: 'Sales', pageId: 'gone', text: '' }]
    writeProjectThreads(dir, key, change([THREAD.id], [{ ...THREAD, items }]))
    expect(load()).toMatchObject({
      store: { threads: [{ id: THREAD.id, items }] },
      pages: {},
      notices: [expect.stringContaining('could not be read')],
      writable: true
    })
    writeFileSync(pageFilePath(folder, 'gone'), '"<p>1</p>"')
    expect(load()).toMatchObject({ pages: { gone: '<p>1</p>' }, notices: [] })
    expect(existsSync(pageFilePath(folder, 'gone'))).toBe(true)
  })

  it('accepts a page as its HTML or as an id, but not as both or as an id that leads out of the folder', () => {
    const accepts = (page: object): boolean[] =>
      [
        { kind: 'visual', title: 'Sales', text: '', ...page },
        {
          kind: 'tool',
          callId: 'c',
          name: 'cart',
          target: null,
          subagentId: null,
          status: 'completed',
          output: '',
          exitCode: null,
          diff: null,
          app: { server: 'shop', tool: 'cart', input: {}, result: null, ...page }
        }
      ].map((item) => isThreadsChange({ ...change([THREAD.id], []), changed: [{ ...THREAD, items: [item] }] }))
    expect(accepts({ html: 'x' })).toEqual([true, true])
    expect(accepts({ pageId: 'one' })).toEqual([true, true])
    for (const page of [{}, { html: 'x', pageId: 'one' }, { pageId: '../one' }, { pageId: 7 }]) {
      expect(accepts(page)).toEqual([false, false])
    }
  })

  it.each([
    ['text that is not JSON', '{nope'],
    ['a thread without a title', JSON.stringify({ ...THREAD, title: undefined })],
    ['a thread with another id', JSON.stringify(OTHER)]
  ])('sets %s aside and keeps the other threads', (_name, text) => {
    const { folder, load } = saved()
    const path = threadFilePath(folder, THREAD.id)
    writeFileSync(path, text)
    const loaded = load()
    expect(loaded).toMatchObject({ store: { threads: [OTHER] }, writable: true })
    expect(loaded.notices).toEqual([expect.stringContaining('set aside')])
    expect(readFileSync(`${path}.damaged`, 'utf8')).toBe(text)
  })

  it('says that the file of a thread is missing', () => {
    const { folder, load } = saved()
    rmSync(threadFilePath(folder, THREAD.id))
    expect(load()).toMatchObject({
      store: { threads: [OTHER] },
      notices: [expect.stringContaining('missing')],
      writable: true
    })
  })

  it.each([
    ['damaged', (path: string) => writeFileSync(path, '')],
    ['missing', (path: string) => rmSync(path)]
  ])('makes a side chat a thread of its own only when the file of its parent is %s', (_name, lose) => {
    const { dir, key, folder, load } = saved()
    const side: Thread = { ...THREAD, id: 'side-1', parentId: THREAD.id }
    const otherSide: Thread = { ...THREAD, id: 'side-2', parentId: OTHER.id }
    writeProjectThreads(dir, key, change([THREAD.id, OTHER.id, side.id, otherSide.id], [side, otherSide]))
    expect(load().store.threads).toEqual([THREAD, OTHER, side, otherSide])
    lose(threadFilePath(folder, THREAD.id))
    expect(load().store.threads).toEqual([OTHER, { ...side, parentId: null }, otherSide])
  })

  it('leaves out an unused side chat whose parent was not loaded, but not one with a draft', () => {
    const { dir, key, folder, load } = saved()
    const context: Thread['context'] = [{ from: 'user', text: 'Rename the page' }]
    const unused: Thread = { ...THREAD, id: 'side-1', items: [], context, parentId: THREAD.id }
    const drafted: Thread = { ...unused, id: 'side-2', draft: { ...EMPTY_DRAFT, text: 'Why?' } }
    writeProjectThreads(dir, key, change([THREAD.id, OTHER.id, unused.id, drafted.id], [unused, drafted]))
    expect(load().store.threads).toEqual([THREAD, OTHER, unused, drafted])
    rmSync(threadFilePath(folder, THREAD.id))
    expect(load().store.threads).toEqual([OTHER, { ...drafted, parentId: null }])
  })

  it.each(['{nope', JSON.stringify(change([THREAD.id, THREAD.id], []).index)])(
    'still finds the threads when the index is damaged: %s',
    (text) => {
      const { folder, load } = saved()
      const path = threadsIndexPath(folder)
      writeFileSync(path, text)
      const loaded = load()
      // The newest one is first.
      expect(loaded).toMatchObject({ store: { openThreadId: null, threads: [OTHER, THREAD] }, writable: true })
      expect(loaded.notices).toEqual([expect.stringContaining('set aside')])
      expect(readFileSync(`${path}.damaged`, 'utf8')).toBe(text)
    }
  )

  it('leaves a newer format alone and says that nothing is saved', () => {
    const dir = temporary()
    const root = temporary()
    const folder = threadsFolder(dir, folderHash(root))
    mkdirSync(folder, { recursive: true })
    writeFileSync(threadsIndexPath(folder), '{"version":99}')
    expect(readProjectThreads(dir, root)).toMatchObject({ writable: false, store: EMPTY_THREAD_STORE })
    expect(readFileSync(threadsIndexPath(folder), 'utf8')).toBe('{"version":99}')
  })

  it('accepts only complete threads that the index names, and no id that leads out of the folder', () => {
    expect(isThreadsChange(change([THREAD.id], [THREAD]))).toBe(true)
    for (const fields of [{ id: '' }, { items: [{ kind: 'other', text: '' }] }, { limit: {} }, { snoozedUntil: 'x' }]) {
      expect(isThreadsChange({ ...change([THREAD.id], []), changed: [{ ...THREAD, ...fields }] })).toBe(false)
    }
    expect(isThreadsChange(change([OTHER.id], [THREAD]))).toBe(false)
    expect(isThreadsChange(change(['../state'], [{ ...THREAD, id: '../state' }]))).toBe(false)
  })
})
