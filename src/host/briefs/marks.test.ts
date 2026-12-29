import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBriefMarks, type BriefMarks, type GitState, type MarkPlace } from './marks'

const QUIET = 30000
const GIT: GitState = { settled: true, head: 'one' }

function place(key: string, status: MarkPlace['status'], version = ''): MarkPlace {
  return { key, status, path: key.startsWith('feat:') ? null : key, version }
}

describe('createBriefMarks', () => {
  let marks: BriefMarks

  beforeEach(() => {
    vi.useFakeTimers()
    marks = createBriefMarks(QUIET)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const marked = (places: MarkPlace[], git = GIT): string[] => [...marks.update(places, git).marked]
  const wait = (ms: number): void => void vi.advanceTimersByTime(ms)

  it('marks a stale brief after 30 quiet seconds, and starts again with every edit', () => {
    marked([place('a.ts', 'current')])
    marks.filesChanged(['a.ts'])
    expect(marks.update([place('a.ts', 'stale')], GIT)).toEqual({ marked: new Set(), wait: QUIET })
    wait(20000)
    marks.filesChanged(['a.ts'])
    wait(20000)
    expect(marks.update([place('a.ts', 'stale')], GIT)).toEqual({ marked: new Set(), wait: 10000 })
    wait(10000)
    expect(marks.update([place('a.ts', 'stale')], GIT)).toEqual({ marked: new Set(['a.ts']), wait: null })

    marks.filesChanged(['a.ts'])
    expect(marked([place('a.ts', 'stale')])).toEqual([])
    wait(QUIET)
    expect(marked([place('a.ts', 'stale')])).toEqual(['a.ts'])
    expect(marked([place('a.ts', 'current')])).toEqual([])
  })

  it('marks what was stale when the project opened after 30 seconds', () => {
    expect(marked([place('a.ts', 'stale')])).toEqual([])
    wait(QUIET)
    expect(marked([place('a.ts', 'stale')])).toEqual(['a.ts'])
  })

  it.each([-3_600_000, 3_600_000])('waits as long when the clock of the computer is moved by %i ms', (shift) => {
    marked([place('a.ts', 'current')])
    marks.filesChanged(['a.ts'])
    marked([place('a.ts', 'stale')])
    vi.setSystemTime(Date.now() + shift)
    expect(marks.update([place('a.ts', 'stale')], GIT)).toEqual({ marked: new Set(), wait: QUIET })
    wait(QUIET)
    expect(marked([place('a.ts', 'stale')])).toEqual(['a.ts'])
  })

  it('leaves briefs alone that were missing all along, until something happens to them', () => {
    const missing = ['edited.ts', 'untouched.ts'].map((path) => place(path, 'missing'))
    expect(marks.update(missing, GIT).wait).toBeNull()
    wait(QUIET * 10)
    marks.filesChanged(['edited.ts'])
    expect(marked(missing)).toEqual([])
    wait(QUIET)
    expect(marked(missing)).toEqual(['edited.ts'])
  })

  it('marks a brief that was removed', () => {
    marked([place('a.ts', 'current')])
    wait(QUIET)
    expect(marked([place('a.ts', 'missing')])).toEqual([])
    wait(QUIET)
    expect(marked([place('a.ts', 'missing')])).toEqual(['a.ts'])
  })

  it('remembers a place that leaves the graph and comes back', () => {
    marked([place('never.css', 'missing'), place('had.css', 'current')])
    wait(QUIET)
    marked([])
    wait(QUIET)
    const back = [place('never.css', 'missing'), place('had.css', 'missing')]
    expect(marks.update(back, GIT)).toEqual({ marked: new Set(), wait: QUIET })
    wait(QUIET)
    // The second one lost its brief in the meantime.
    expect(marked(back)).toEqual(['had.css'])
  })

  it('never marks an unknown brief, and goes on from what was known before', () => {
    const unknown = [place('had.ts', 'unknown'), place('never.ts', 'unknown')]
    const missing = [place('had.ts', 'missing'), place('never.ts', 'missing')]
    marked([place('had.ts', 'current'), place('never.ts', 'missing')])
    marked(unknown)
    wait(QUIET * 2)
    expect(marks.update(unknown, GIT)).toEqual({ marked: new Set(), wait: null })
    expect(marked(missing)).toEqual([])
    wait(QUIET)
    expect(marked(missing)).toEqual(['had.ts'])
  })

  it('keeps only a stale mark while the code is unreadable, and asks for another look', () => {
    const before = [place('old.ts', 'stale'), place('fine.ts', 'current'), place('new.ts', 'missing')]
    marked(before)
    marks.filesChanged(['new.ts'])
    wait(QUIET)
    expect(marked(before)).toEqual(['old.ts', 'new.ts'])

    const unreadable = before.map(({ key }) => place(key, 'unreadable'))
    marks.filesChanged(['old.ts', 'fine.ts'])
    expect(marks.update(unreadable, GIT)).toEqual({ marked: new Set(['old.ts']), wait: QUIET })
    wait(QUIET)
    expect(marks.update(unreadable, GIT)).toEqual({ marked: new Set(['old.ts']), wait: QUIET })
    expect(marked([place('old.ts', 'current')])).toEqual([])
  })

  it('does not mark a missing brief because its brief file was unreadable when the project opened', () => {
    marked([place('a.ts', 'unknown')])
    marked([place('a.ts', 'missing')])
    wait(QUIET * 2)
    expect(marked([place('a.ts', 'missing')])).toEqual([])
  })

  it('marks missing and stale briefs after git moved HEAD, not current ones', () => {
    const places = [place('a.ts', 'missing'), place('b.ts', 'stale'), place('c.ts', 'current')]
    marked(places)
    const git = { settled: true, head: 'two' }
    expect(marked(places, git)).toEqual([])
    wait(QUIET)
    expect(marked(places, git)).toEqual(['a.ts', 'b.ts'])
    // Another commit does not make the marks blink.
    expect(marked(places, { settled: true, head: 'three' })).toEqual(['a.ts', 'b.ts'])
  })

  it('waits 30 seconds from the end of a git update, however long it takes', () => {
    marked([place('a.ts', 'missing')])
    const busy = { settled: false, head: 'two' }
    marks.filesChanged(['b.ts'])
    const places = [place('a.ts', 'missing'), place('b.ts', 'stale')]
    marked(places, busy)
    wait(QUIET * 5)
    expect(marked(places, busy)).toEqual([])
    const done = { settled: true, head: 'two' }
    expect(marked(places, done)).toEqual([])
    wait(QUIET - 1)
    expect(marked(places, done)).toEqual([])
    wait(1)
    expect(marked(places, done)).toEqual(['a.ts', 'b.ts'])
  })

  it('keeps a mark while git is busy with something else', () => {
    marked([place('a.ts', 'stale')])
    wait(QUIET)
    expect(marked([place('a.ts', 'stale')])).toEqual(['a.ts'])
    expect(marked([place('a.ts', 'stale')], { ...GIT, settled: false })).toEqual(['a.ts'])
  })

  it('drops a mark whose code changed during a git update, also when the next look comes late', () => {
    const places = [place('a.ts', 'stale')]
    const busy = { ...GIT, settled: false }
    marked(places)
    wait(QUIET)
    expect(marked(places)).toEqual(['a.ts'])
    marks.filesChanged(['a.ts'])
    wait(QUIET * 2)
    expect(marks.update(places, busy)).toEqual({ marked: new Set(), wait: QUIET })
    expect(marked(places)).toEqual([])
    wait(QUIET)
    expect(marked(places)).toEqual(['a.ts'])
  })

  it('drops the mark of code that changed during a git update, also when the next look comes late', () => {
    marked([place('a.ts', 'stale')])
    wait(QUIET)
    expect(marked([place('a.ts', 'stale')])).toEqual(['a.ts'])
    const busy = { ...GIT, settled: false }
    marks.filesChanged(['a.ts'])
    wait(QUIET)
    expect(marked([place('a.ts', 'stale')], busy)).toEqual([])
    wait(QUIET)
    expect(marked([place('a.ts', 'stale')], busy)).toEqual([])
    expect(marked([place('a.ts', 'stale')])).toEqual([])
    wait(QUIET)
    expect(marked([place('a.ts', 'stale')])).toEqual(['a.ts'])
  })

  it('does not take a short index lock for a finished update', () => {
    marked([place('a.ts', 'missing')])
    marked([place('a.ts', 'missing')], { ...GIT, settled: false })
    marked([place('a.ts', 'missing')])
    wait(QUIET * 2)
    expect(marked([place('a.ts', 'missing')])).toEqual([])
  })

  it('marks a group once its members were unchanged for 30 seconds', () => {
    marked([place('feat:shared:lib', 'current', 'a')])
    expect(marked([place('feat:shared:lib', 'stale', 'b')])).toEqual([])
    wait(20000)
    expect(marked([place('feat:shared:lib', 'stale', 'c')])).toEqual([])
    wait(20000)
    expect(marked([place('feat:shared:lib', 'stale', 'c')])).toEqual([])
    wait(10000)
    expect(marked([place('feat:shared:lib', 'stale', 'c')])).toEqual(['feat:shared:lib'])
  })
})
