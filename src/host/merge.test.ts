import { describe, expect, it } from 'vitest'
import { canMergeLines, mergeLines } from './merge'

function merge(start: string, agent: string, current: string): { text: string; replaced: boolean } {
  const { content, replaced } = mergeLines(Buffer.from(start), Buffer.from(agent), Buffer.from(current))
  return { text: content.toString('utf8'), replaced }
}

describe('mergeLines', () => {
  it.each([
    ['only the agent changed the file', 'a\nb\nc\n', 'a\nB\nc\n', 'a\nb\nc\n', 'a\nB\nc\n', false],
    ['only someone else changed the file', 'a\nb\nc\n', 'a\nb\nc\n', 'a\nB\nc\n', 'a\nB\nc\n', false],
    ['both changed different lines', 'a\nb\nc\nd\n', 'A\nb\nc\nd\n', 'a\nb\nc\nD\n', 'A\nb\nc\nD\n', false],
    ['both changed lines next to each other', 'a\nb\nc\n', 'A\nb\nc\n', 'a\nB\nc\n', 'A\nB\nc\n', false],
    ['both changed the same line', 'a\nb\nc\n', 'a\nagent\nc\n', 'a\nother\nc\n', 'a\nagent\nc\n', true],
    ['both made the same change', 'a\nb\nc\n', 'a\nB\nc\n', 'a\nB\nc\n', 'a\nB\nc\n', false],
    ['both inserted at the same place', 'a\nb\n', 'a\nagent\nb\n', 'a\nother\nb\n', 'a\nagent\nb\n', true],
    ['the agent deleted lines that someone else changed', 'a\nb\nc\nd\n', 'a\nd\n', 'a\nb\nC\nd\n', 'a\nd\n', true],
    ['someone else deleted lines the agent changed', 'a\nb\nc\nd\n', 'a\nb\nC\nd\n', 'a\nd\n', 'a\nb\nC\nd\n', true],
    ['someone else also changed the next line', 'a\nb\nc\nd\n', 'a\nB\nc\nd\n', 'a\nX\nC\nd\n', 'a\nB\nc\nd\n', true],
    ['both made one change and someone else the next', 'a\nb\nc\nd\n', 'a\nB\nc\nd\n', 'a\nB\nC\nd\n', 'a\nB\nc\nd\n', true],
    ['someone else changed the lines around an insertion', 'a\nb\nc\nd\n', 'a\nb\nnew\nc\nd\n', 'a\nB\nC\nd\n', 'a\nb\nnew\nc\nd\n', true],
    ['someone else made one line out of two', 'a\nb\nc\nd\n', 'a\nB\nc\nd\n', 'a\nX\nd\n', 'a\nB\nc\nd\n', true],
    ['one change covers two changes on the other side', 'a\nb\nc\nd\n', 'w\nx\ny\nz\n', 'A\nb\nc\nD\n', 'w\nx\ny\nz\n', true],
    ['a same-line change sits beside separate ones', '1\n2\n3\n4\n5\n', '1\nA\n3\n4\n5\n', '0\n1\nB\n3\n4\n6\n', '0\n1\nA\n3\n4\n6\n', true]
  ])('combines when %s', (_label, start, agent, current, expected, replaced) => {
    expect(merge(start, agent, current)).toEqual({ text: expected, replaced })
  })

  it('keeps Windows line endings on both sides', () => {
    expect(merge('a\r\nb\r\nc\r\n', 'A\r\nb\r\nc\r\n', 'a\r\nb\r\nC\r\n')).toEqual({
      text: 'A\r\nb\r\nC\r\n',
      replaced: false
    })
  })

  it('does not treat converted line endings as changed lines', () => {
    expect(merge('a\nb\nc\n', 'A\nb\nc\n', 'a\r\nb\r\nC\r\n')).toEqual({ text: 'A\r\nb\r\nC\r\n', replaced: false })
    expect(merge('a\nb\nc\n', 'A\r\nb\r\nc\r\n', 'a\nb\nC\n')).toEqual({ text: 'A\r\nb\r\nC\r\n', replaced: false })
  })

  it('does not join lines when the last line has no newline', () => {
    expect(merge('a\nb\n', 'a\nb\nc\n', 'a\nB')).toEqual({ text: 'a\nB\nc\n', replaced: false })
    expect(merge('a\nb', 'A\nb', 'a\nB')).toEqual({ text: 'A\nB', replaced: false })
  })

  it('combines separate edits in a large file', () => {
    const lines = Array.from({ length: 50_000 }, (_, index) => `line ${index}\n`)
    const agent = [...lines]
    const current = [...lines]
    agent[10] = 'agent\n'
    current[49_000] = 'other\n'
    const both = [...agent]
    both[49_000] = 'other\n'
    expect(merge(lines.join(''), agent.join(''), current.join(''))).toEqual({ text: both.join(''), replaced: false })
  })

  // Passing this many lines as function arguments would overflow the stack.
  it.each([
    ['near the top', 1, 5],
    ['near the end', 199_990, 199_995],
    ['on the same line', 100_000, 100_000]
  ])('combines edits %s of a file with very many lines', (_label, agentLine, otherLine) => {
    const lines = Array.from({ length: 200_000 }, (_, index) => `${index}\n`)
    const edit = (changes: Record<number, string>): string => Object.assign([...lines], changes).join('')
    const { text, replaced } = merge(
      lines.join(''),
      edit({ [agentLine]: 'agent\n' }),
      edit({ [otherLine]: 'other\n' })
    )
    expect(text === edit({ [otherLine]: 'other\n', [agentLine]: 'agent\n' })).toBe(true)
    expect(replaced).toBe(agentLine === otherLine)
  })

  it('combines an insertion of very many lines', () => {
    const added = Array.from({ length: 200_000 }, (_, index) => `${index}\n`).join('')
    const separate = merge('a\nb\nc\n', `a\n${added}b\nc\n`, 'a\nb\nC\n')
    expect(separate.text === `a\n${added}b\nC\n`).toBe(true)
    expect(separate.replaced).toBe(false)
    const same = merge('a\nb\n', `a\n${added}b\n`, 'a\nother\nb\n')
    expect(same.text === `a\n${added}b\n`).toBe(true)
    expect(same.replaced).toBe(true)
  })

  it('uses the agent version when two files have almost nothing in common', () => {
    const side = (name: string): string => Array.from({ length: 4000 }, (_, index) => `${name} ${index}\n`).join('')
    expect(merge(side('start'), side('agent'), side('other'))).toEqual({ text: side('agent'), replaced: true })
  })

  it('uses the whole agent block when the lines of the other block shifted', () => {
    const start = "import { a } from './a'\nimport { b } from './b'\n\nrun()\n"
    const agent = "import { a, a3 } from './a'\nimport { b } from './b'\n\nrun()\n"
    const current = "import type { X } from './x'\nimport { a, a2 } from './a'\n\nrun()\n"
    expect(merge(start, agent, current)).toEqual({ text: agent, replaced: true })
  })

  it('uses the whole agent block when the comparison gives up on a reordered list', () => {
    const lines = Array.from({ length: 4000 }, (_, index) => `${index}\n`)
    const agent = [...lines]
    agent[10] = 'agent\n'
    const { text, replaced } = merge(lines.join(''), agent.join(''), [...lines].reverse().join(''))
    expect(text === agent.join('')).toBe(true)
    expect(replaced).toBe(true)
  })

  // Every pair of edits is checked against the rules, not against another implementation of the merge.
  it('keeps every change that does not touch the same lines', () => {
    let seed = 7
    const random = (max: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % max
    }
    for (let round = 0; round < 500; round += 1) {
      const start = Array.from({ length: 12 }, (_, index) => `${round}-${index}\n`)
      const split = 1 + random(10)
      const agent = [...start]
      const current = [...start]
      const both = [...start]
      const edit = (index: number, name: string): string => ['', `${name}\n`, `${name}\n${name}2\n`][random(3)] + String(index) + '\n'
      for (let index = 0; index < start.length; index += 1) {
        if (random(3) !== 0) {
          continue
        }
        const own = index < split ? agent : current
        const text = edit(index, index < split ? 'agent' : 'other')
        own[index] = text
        both[index] = text
      }
      const result = merge(start.join(''), agent.join(''), current.join(''))
      expect(result).toEqual({ text: both.join(''), replaced: false })
    }
  })
})

describe('mergeLines with repeated lines', () => {
  it('gives back a version exactly when the other side changed nothing', () => {
    let seed = 11
    const random = (max: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return (seed >> 8) % max
    }
    const text = (): string => Array.from({ length: random(14) }, () => `${'abc'[random(3)]}\n`).join('')
    for (let round = 0; round < 3000; round += 1) {
      const start = text()
      const edited = text()
      expect(merge(start, edited, start)).toEqual({ text: edited, replaced: false })
      expect(merge(start, start, edited)).toEqual({ text: edited, replaced: false })
      expect(merge(start, edited, edited)).toEqual({ text: edited, replaced: false })
    }
  })
})

describe('canMergeLines', () => {
  it('refuses binary files and text it cannot decode', () => {
    expect(canMergeLines(Buffer.from('héllo\n'))).toBe(true)
    expect(canMergeLines(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]))).toBe(false)
    expect(canMergeLines(Buffer.from([0x68, 0xe9, 0x6c]))).toBe(false)
  })
})
