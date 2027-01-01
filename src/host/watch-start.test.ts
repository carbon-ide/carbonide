import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchProject } from './watch'

const chokidar = vi.hoisted(() => ({ watch: vi.fn() }))
vi.mock('chokidar', () => chokidar)

const ROOT = '/projects/shop'
const START = 1_000_000_000
const at = (ms: number) => ({ ctimeMs: ms, mtimeMs: ms })

function setup() {
  const events = Object.assign(new EventEmitter(), { close: async () => undefined })
  chokidar.watch.mockReturnValue(events)
  const onChange = vi.fn()
  watchProject(ROOT, onChange, 10)
  return { events, onChange, page: join(ROOT, 'app', 'page.tsx') }
}

describe('files that the watcher reports as added', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: START })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('leaves out one that was there before the start', () => {
    const { events, onChange, page } = setup()
    events.emit('add', page, at(START - 60_000))
    vi.advanceTimersByTime(100)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('reads the times of a link on Windows, which are BigInt', () => {
    const { events, onChange, page } = setup()
    const bigAt = (ms: number) => ({ ctimeMs: BigInt(ms), mtimeMs: BigInt(ms) })
    const added = join(ROOT, 'AGENTS.md')
    events.emit('add', page, bigAt(START - 60_000))
    events.emit('add', added, bigAt(START + 5))
    vi.advanceTimersByTime(100)
    expect(onChange).toHaveBeenCalledExactlyOnceWith([added], [added])
  })

  it.each([
    ['a new one', at(START + 5)],
    ['one from just before the start', at(START - 1000)],
    ['an old one that was moved into the project', { ctimeMs: START + 5, mtimeMs: START - 60_000 }],
    ['one without times', undefined]
  ])('reports %s', (_name, stats) => {
    const { events, onChange, page } = setup()
    events.emit('add', page, stats)
    vi.advanceTimersByTime(100)
    expect(onChange).toHaveBeenCalledExactlyOnceWith([page], [page])
  })

  it('reports an old one that was removed, or that comes long after the start', () => {
    const { events, onChange, page } = setup()
    events.emit('unlink', page)
    events.emit('add', page, at(START - 60_000))
    vi.advanceTimersByTime(100)
    expect(onChange).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60_000)
    events.emit('add', join(ROOT, 'app', 'other.tsx'), at(START - 60_000))
    vi.advanceTimersByTime(100)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('reports the old files of a folder that was moved into the project', () => {
    const { events, onChange, page } = setup()
    const moved = join(ROOT, 'lib', 'deep', 'a.ts')
    events.emit('addDir', join(ROOT, 'app'), at(START - 60_000))
    events.emit('addDir', join(ROOT, 'lib'), { ctimeMs: START + 5, mtimeMs: START - 60_000 })
    events.emit('addDir', join(ROOT, 'lib', 'deep'), at(START - 60_000))
    events.emit('add', page, at(START - 60_000))
    events.emit('add', moved, at(START - 60_000))
    vi.advanceTimersByTime(100)
    expect(onChange).toHaveBeenCalledExactlyOnceWith([moved], [moved])
  })

  it('always reports a change', () => {
    const { events, onChange, page } = setup()
    events.emit('change', page, at(START - 60_000))
    vi.advanceTimersByTime(100)
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})
