import { expect, it } from 'vitest'
import { MAP_OPENING } from '../../src/shared/map-log'
import { lastMapSteps, median, report, slowerCases, summary } from './report.mjs'

it('takes only the steps of the project that Carbonide opened last', () => {
  const log = `${MAP_OPENING} other\n[map] Ready: other\n[memory] 1 MB\n${MAP_OPENING} one\n[map] Ready: one\n`
  expect(lastMapSteps(log, 'one')).toEqual([`${MAP_OPENING} one`, '[map] Ready: one'])
  expect(lastMapSteps('', 'one')).toEqual([])
})

it('takes no steps of another project when the measured one was never opened', () => {
  expect(lastMapSteps(`${MAP_OPENING} other\n[map] Ready: other\n`, 'one')).toEqual([])
})

const row = (editor, name, times) => ({ editor, size: 'small', case: name, window: 100, files: 200, understood: 300, memory: 500, error: 40, isIdle: true, ...times })
const result = (rows, more) => ({
  startedAt: '2027-01-02T10:00:00.000Z',
  computer: 'A Mac.',
  repeats: 5,
  missing: ['Cursor'],
  editors: [
    { id: 'carbonide', name: 'Carbonide', version: '0.1.0', understood: 'the map is shown' },
    { id: 'zed', name: 'Zed', version: '1.0', understood: 'go to definition works' }
  ],
  sizes: [{ id: 'small', files: 15 }],
  rows,
  ...more
})

it('gives the median, the range, and how often a step was not reached', () => {
  expect(median([9, 1, 5])).toBe(5)
  expect(median([4, 1, 2, 9])).toBe(3)
  expect(summary([3, 1, 2], 's')).toBe('2 s (1 to 3)')
  expect(summary([3, null, 2, 1], 's')).toBe('2 s (1 to 3), not reached in 1 of 4')
  expect(summary([null, null], 's')).toBe('not reached in 2 of 2')
  expect(summary([], 's')).toBe('not measured')
})

it('has every case of every editor, and where Carbonide is slower', () => {
  const rows = [
    row('carbonide', 'first', { understood: 2500, steps: ['[map] Parsed the code'] }),
    row('zed', 'first', { window: 90, understood: 1200 }),
    row('carbonide', 'second', { files: null }),
    row('zed', 'second', { isIdle: false })
  ]
  const text = report(result(rows))
  expect(text).toContain('Editors: Carbonide 0.1.0, Zed 1.0. Not installed: Cursor.')
  expect(text).toContain('### Small project, 15 files')
  expect(text).toContain('| First open | Carbonide | 0.10 s (0.10 to 0.10) | 0.20 s (0.20 to 0.20) | 2.50 s (2.50 to 2.50) | the map is shown | 500 MB (500 to 500) |')
  expect(text.split('\n').filter((line) => line.startsWith('| App already running'))).toHaveLength(2)
  expect(text).toContain('not measured')
  expect(text).toContain('up to 0.04 s too long')
  expect(text).toContain('In 1 of 4 repeats')
  expect(text).toContain('- First open, small project, project understood: 2.50 s, and 1.20 s in Zed')
  expect(text).toContain('- Second open, small project, files usable: not reached, and 0.20 s in Zed')
  expect(text).toContain('[map] Parsed the code')
  expect(text).not.toContain('less than the 5')
})

it('leaves out a repeat that could not begin as its case says, and names it', () => {
  const failed = (name) => ({ editor: 'carbonide', size: 'small', case: name, problem: 'it was not open' })
  const text = report(result([row('carbonide', 'running'), failed('running'), row('zed', 'running'), failed('second'), failed('second'), row('zed', 'second')]))
  expect(text).toContain('| App already running | Carbonide | 0.10 s (0.10 to 0.10) |')
  expect(text).toContain('| Second open | Carbonide | not measured |')
  expect(text).toContain('- Carbonide, app already running, small project: it was not open (1 repeat)')
  expect(text).toContain('- Carbonide, second open, small project: it was not open (2 repeats)')
  expect(text).not.toContain('not reached')
  expect(text).toContain('In no case that was measured.')
})

it('compares nothing without another editor, and says when there are too few repeats', () => {
  const alone = result([row('carbonide', 'first')], { repeats: 2 })
  expect(slowerCases(alone)).toEqual([])
  expect(report(alone)).toContain('less than the 5')
  expect(report(result([row('carbonide', 'first'), row('zed', 'first')]))).toContain('In no case that was measured.')
})
