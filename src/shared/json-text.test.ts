import { describe, expect, it } from 'vitest'
import { jsonValue, parseJsonText, setJsonText } from './json-text'

const read = (text: string): unknown => jsonValue(parseJsonText(text))

describe('parseJsonText', () => {
  it('reads JSON as JSON.parse does', () => {
    const value = { a: [1, -2.5e3, true, false, null, 'x\n"\\ü'], b: { c: {} }, d: [] }
    expect(read(JSON.stringify(value))).toEqual(value)
    expect(read(JSON.stringify(value, null, 2))).toEqual(value)
    expect(read('{"a": 1, "a": 2}')).toEqual({ a: 2 })
  })

  it('allows comments and commas at the end', () => {
    expect(read('\uFEFF// one\n{ /* two\n */ "a": "// no comment", // three\n "b": [1, 2,], }\n// four')).toEqual({
      a: '// no comment',
      b: [1, 2]
    })
  })

  it.each([
    ['{\n"a": 1\n"b": 2 }', 3],
    ['{ "a": }', 1],
    ['{ a: 1 }', 1],
    ['[1,,2]', 1],
    ['{} {}', 1],
    ['', 1],
    ['{ "a": "\\x" }', 1],
    ['/* open {}', 1]
  ])('names the line of what is wrong in %j', (text, line) => {
    expect(() => parseJsonText(text)).toThrow(`this is not valid JSON, see line ${line}`)
  })

  it('refuses thousands of nested brackets without overflowing the stack', () => {
    expect(() => parseJsonText('['.repeat(50_000))).toThrow('not valid JSON')
  })
})

describe('setJsonText', () => {
  const text = `{
    "$schema": "x",
    "name":   "Kelp",
    "later": { "keep": [1,2] },
    "colors": {
        "text": "#fff",
        "unknown": 7
    }
}
`

  it('replaces one value and leaves everything else as it was', () => {
    expect(setJsonText(text, ['colors', 'text'], '#000000')).toBe(text.replace('#fff', '#000000'))
  })

  it('adds an entry after the last one, with the indent of the file', () => {
    expect(setJsonText(text, ['colors', 'border'], '#111111')).toBe(
      text.replace('"unknown": 7', '"unknown": 7,\n        "border": "#111111"')
    )
    expect(setJsonText(text, ['code', 'string'], '#222222')).toBe(
      text.replace('7\n    }\n}', '7\n    },\n    "code": {\n        "string": "#222222"\n    }\n}')
    )
  })

  it('keeps an object on its line, fills an empty one, and keeps Windows line ends', () => {
    expect(setJsonText('{"colors":{"a":"b"}}', ['colors', 'c'], 'd')).toBe('{"colors":{"a":"b", "c": "d"}}')
    expect(setJsonText('{\r\n  "colors": {}\r\n}', ['colors', 'c'], 'd')).toBe(
      '{\r\n  "colors": {\r\n    "c": "d"\r\n  }\r\n}'
    )
    expect(read(setJsonText('{}', ['colors', 'c'], 'd'))).toEqual({ colors: { c: 'd' } })
  })

  it('keeps the comments of an object without entries', () => {
    expect(setJsonText('{"colors":{/* keep */}}', ['colors', 'c'], 'd')).toBe('{"colors":{\n  "c": "d"/* keep */}}')
    expect(setJsonText('{\n  // keep\n}', ['c'], 'd')).toBe('{\n  "c": "d"\n  // keep\n}')
  })

  it('changes the value that counts when a key is there twice', () => {
    expect(setJsonText('{"a": 1, "a": 2}', ['a'], 3)).toBe('{"a": 1, "a": 3}')
  })

  it('refuses a text that is broken, or a section that is no object', () => {
    expect(() => setJsonText('{', ['a'], 1)).toThrow('not valid JSON')
    expect(() => setJsonText('{"colors": 1}', ['colors', 'text'], 'x')).toThrow('"colors" is not an object')
    expect(() => setJsonText('[]', ['colors'], 'x')).toThrow('"The file" is not an object')
  })
})
