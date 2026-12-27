import { describe, expect, it } from 'vitest'
import { parsePatch, splitRows } from './diff'

const PATCH = [
  '@@ -1,3 +1,3 @@ title',
  ' one',
  '--- two',
  '+++ 2',
  ' three',
  '\\ No newline at end of file',
  '@@ -10 +10,2 @@',
  '-ten',
  '+10',
  '+11',
  ''
].join('\n')

describe('parsePatch', () => {
  it('numbers the lines, also when a changed line looks like a header', () => {
    const [first, second, ...others] = parsePatch(PATCH)
    expect(others).toEqual([])
    expect(first?.lines).toEqual([
      { kind: 'context', text: 'one', old: 1, new: 1 },
      { kind: 'removed', text: '-- two', old: 2, new: null },
      { kind: 'added', text: '++ 2', old: null, new: 2 },
      { kind: 'context', text: 'three', old: 3, new: 3 }
    ])
    expect(second?.lines.map((line) => [line.kind, line.old, line.new])).toEqual([
      ['removed', 10, null],
      ['added', null, 10],
      ['added', null, 11]
    ])
  })
})

describe('splitRows', () => {
  it('puts replaced lines next to each other', () => {
    const [first, second] = parsePatch(PATCH)
    expect(splitRows(first!.lines).map(({ left, right }) => [left?.text, right?.text])).toEqual([
      ['one', 'one'],
      ['-- two', '++ 2'],
      ['three', 'three']
    ])
    expect(splitRows(second!.lines).map(({ left, right }) => [left?.text, right?.text])).toEqual([
      ['ten', '10'],
      [undefined, '11']
    ])
  })
})
