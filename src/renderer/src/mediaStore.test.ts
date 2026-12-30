/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PreviewResult } from '../../shared/chat'
import { stubFilesApi } from './chat.fixtures'
import { createMediaStore, type Media } from './mediaStore'

/** The files have one byte for each unit of the limits here. */
function setup(limits: { maxReads: number; maxBytes: number }) {
  const files = stubFilesApi()
  const reads = new Map<string, (size: number | null) => void>()
  files.preview.mockImplementation(
    ({ path }) =>
      new Promise<PreviewResult>((resolve) => {
        reads.set(path, (size) => {
          reads.delete(path)
          resolve(
            size === null
              ? { ok: false, error: 'Gone.' }
              : {
                  ok: true,
                  preview: { kind: 'image', path, name: path, outside: false, mimeType: 'image/png', data: new Uint8Array(size) }
                }
          )
        })
      })
  )
  const store = createMediaStore(limits)
  const shown = new Map<string, Media | null>()
  return {
    files,
    store,
    add: (path: string) => store.add(files, { path, bases: [] }, (media) => shown.set(path, media)),
    /** The files that are read right now. */
    reading: () => [...reads.keys()],
    answer: async (path: string, size: number | null) => {
      reads.get(path)?.(size)
      await vi.waitFor(() => undefined)
      await Promise.resolve()
    },
    /** The files whose picture is on screen. */
    loaded: () => [...shown].flatMap(([path, media]) => (media?.url ? [path] : []))
  }
}

let urls = 0
beforeEach(() => {
  URL.createObjectURL = vi.fn(() => `blob:${(urls += 1)}`)
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the media store', () => {
  it('reads only what is near, and only a few files at once', async () => {
    const { add, reading, answer, loaded } = setup({ maxReads: 2, maxBytes: 100 })
    const entries = ['a', 'b', 'c', 'd'].map(add)
    expect(reading()).toEqual([])
    entries.slice(0, 3).forEach((entry) => entry.setNear(true))
    expect(reading()).toEqual(['a', 'b'])
    await answer('a', 1)
    expect(reading()).toEqual(['b', 'c'])
    await answer('b', 1)
    await answer('c', 1)
    expect(loaded()).toEqual(['a', 'b', 'c'])
    expect(reading()).toEqual([])
  })

  it('stops a read that is no longer needed, and starts none that still waited', async () => {
    const { files, add, reading, answer, loaded, store } = setup({ maxReads: 1, maxBytes: 100 })
    const [a, b, c] = [add('a'), add('b'), add('c')]
    for (const entry of [a, b, c]) {
      entry.setNear(true)
    }
    const { id } = files.preview.mock.calls[0]?.[0] ?? {}
    b.setNear(false)
    a.setNear(false)
    expect(files.stopPreview).toHaveBeenCalledExactlyOnceWith(id)
    // It still has its bytes until it ends, so the next one waits for that.
    expect(reading()).toEqual(['a'])
    await answer('a', 5)
    expect(reading()).toEqual(['c'])
    expect(loaded()).toEqual([])
    expect(store.keptBytes()).toBe(0)

    c.remove()
    expect(files.stopPreview).toHaveBeenCalledTimes(2)
    await answer('c', 5)
    expect(store.keptBytes()).toBe(0)
  })

  it('reads a file again that came back while its read was being stopped', async () => {
    const { add, reading, answer, loaded } = setup({ maxReads: 1, maxBytes: 100 })
    const a = add('a')
    a.setNear(true)
    a.setNear(false)
    a.setNear(true)
    await answer('a', null)
    expect(reading()).toEqual(['a'])
    await answer('a', 1)
    expect(loaded()).toEqual(['a'])
  })

  it('frees the ones that are not near for new ones, the oldest first, and never keeps more than the limit', async () => {
    const { add, answer, loaded, reading, store } = setup({ maxReads: 1, maxBytes: 10 })
    const [a, b, c, d] = [add('a'), add('b'), add('c'), add('d')]
    for (const [entry, path] of [[a, 'a'], [b, 'b']] as const) {
      entry.setNear(true)
      await answer(path, 4)
      entry.setNear(false)
    }
    expect(loaded()).toEqual(['a', 'b'])
    c.setNear(true)
    await answer('c', 4)
    expect(loaded()).toEqual(['b', 'c'])

    // This one does not fit next to `c`, which is near. So nothing goes away for it, and it is not read in a loop.
    d.setNear(true)
    await answer('d', 7)
    expect(loaded()).toEqual(['b', 'c'])
    expect(reading()).toEqual([])
    expect(store.keptBytes()).toBe(8)
    c.setNear(false)
    expect(reading()).toEqual(['d'])
    await answer('d', 7)
    expect(loaded()).toEqual(['d'])
    expect(store.keptBytes()).toBe(7)
  })

  it('frees what is far away, but not a video that plays', async () => {
    const { add, answer, loaded, store } = setup({ maxReads: 1, maxBytes: 10 })
    const a = add('a')
    a.setNear(true)
    await answer('a', 4)
    a.setBusy(true)
    a.setNear(false)
    a.free()
    expect(loaded()).toEqual(['a'])
    a.setBusy(false)
    expect(loaded()).toEqual([])
    expect(store.keptBytes()).toBe(0)
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce()
  })

  it('frees a paused video that was reported as far away before it was reported as not near', async () => {
    const { add, answer, loaded, store } = setup({ maxReads: 1, maxBytes: 10 })
    const a = add('a')
    a.setNear(true)
    await answer('a', 4)
    a.setBusy(true)
    a.free()
    a.setNear(false)
    expect(loaded()).toEqual(['a'])
    a.setBusy(false)
    expect(loaded()).toEqual([])
    expect(store.keptBytes()).toBe(0)
  })

  it('goes on after a file that cannot be read', async () => {
    const { add, answer, loaded, reading } = setup({ maxReads: 1, maxBytes: 10 })
    const [a, b] = [add('a'), add('b')]
    a.setNear(true)
    b.setNear(true)
    await answer('a', null)
    expect(reading()).toEqual(['b'])
    await answer('b', 1)
    expect(loaded()).toEqual(['b'])
  })
})

describe('the box of a picture in the conversation', () => {
  it('has a fixed height that its media cannot pass, so nothing jumps when the media comes or goes', () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'styles.css'), 'utf8')
    const rule = (selector: string): string => css.split(`\n${selector} {`)[1]?.split('}')[0] ?? ''
    const height = /^\s*height: (\d+px);$/m.exec(rule('.chat-media'))?.[1]
    expect(height).toBeDefined()
    expect(rule('.chat-media')).toMatch(/flex: none;/)
    expect(rule('.chat-media img,\n.chat-media video')).toContain(`max-height: ${height};`)
  })
})
