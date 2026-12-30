import { describe, expect, it } from 'vitest'
import { parseFile } from './parse'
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
})
