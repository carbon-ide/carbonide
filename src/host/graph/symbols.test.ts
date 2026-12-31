import { describe, expect, it } from 'vitest'
import { parseFile } from './parse'
import { sourceHash } from './sourceHash'
import { listBriefSymbols } from './symbols'

describe('brief symbols', () => {
  it('names functions, methods, and classes, and suffixes later duplicates with #2', () => {
    const parsed = parseFile(
      'lib/dup.ts',
      [
        'export function greet() { return 1 }',
        'export function greet() { return 2 }',
        'export class Button {',
        '  render() { return 1 }',
        '  render() { return 2 }',
        '}',
        'export class Button {',
        '  render() { return 3 }',
        '}'
      ].join('\n')
    )
    expect(listBriefSymbols(parsed).map((item) => item.symbol)).toEqual([
      'Button',
      'Button#2',
      'greet',
      'greet#2',
      'Button.render',
      'Button.render#2',
      'Button.render#3'
    ])
  })

  it('leaves out wrapped functions and functions inside others, so names and hashes stay the same', () => {
    const lines = [
      "import { memo } from 'react'",
      'const Memo = memo(() => null)',
      'export function around() { function greet() { return 1 } return greet }',
      'export function greet() { return 2 }',
      'export default () => null'
    ]
    const source = lines.join('\n')
    const names = listBriefSymbols(parseFile('lib/a.tsx', source)).map(({ symbol }) => symbol)
    expect(names).toEqual(['around', 'greet'])
    expect(sourceHash('lib/a.tsx', source, 'greet')).toBe(sourceHash('lib/a.tsx', lines[3]!, 'greet'))
    expect(sourceHash('lib/a.tsx', source, 'Memo')).toBeNull()
  })
})
