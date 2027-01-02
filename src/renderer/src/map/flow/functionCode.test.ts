import { expect, it } from 'vitest'
import { functionCode } from './functionCode'

const text = ['const a = 1', '  function load() {', '', '    return a', '  }', ''].join('\n')
const linesOf = (line: number, endLine: number): string[] | undefined =>
  functionCode('a.ts', text, line, endLine)?.parts?.map((parts) => parts.map((part) => part.text).join(''))

it('has the lines of the function without the space before all of them', () => {
  expect(linesOf(2, 5)).toEqual(['function load() {', '', '  return a', '}'])
  expect(functionCode('a.ts', text, 2, 5)!.firstLine).toBe(2)
})

it('is null when the file has become shorter', () => {
  expect(functionCode('a.ts', text, 20, 24)).toBeNull()
})
