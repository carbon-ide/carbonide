/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { highlightLines, languageOf, type Language } from './highlight'

/** Each part that has a color, with its tone. */
function toned(text: string, language: Language = 'script'): string[] {
  return highlightLines(text, language)
    .flat()
    .filter(({ tone }) => tone !== 'plain')
    .map(({ text, tone }) => `${tone} ${text}`)
}

it('colors code like the picture of an open file', () => {
  expect(toned("import { getPost } from '../lib/posts'")).toEqual(['keyword import', 'keyword from', "string '../lib/posts'"])
  expect(toned('type Props = { params: Promise<{ slug: string }> }')).toEqual([
    'keyword type',
    'function Promise',
    'keyword string'
  ])
  expect(toned('export default async function Post({ params }: Props) {')).toEqual([
    'keyword export',
    'keyword default',
    'keyword async',
    'keyword function',
    'function Post'
  ])
  expect(toned('return <Button label="Back to the blog" />')).toEqual([
    'keyword return',
    'weak <',
    'function Button',
    'keyword label',
    'weak =',
    'string "Back to the blog"',
    'weak />'
  ])
})

it('reads elements with text, and goes on with the code after them', () => {
  const code = "return (\n  <p>\n    Don't {name ? 'a' : <b>x</b>} stop\n  </p>\n)\nconst after = 'text'"
  expect(toned(code)).toEqual([
    'keyword return',
    'weak <',
    'function p',
    'weak >',
    "string 'a'",
    'weak <',
    'function b',
    'weak >',
    'weak </',
    'function b',
    'weak >',
    'weak </',
    'function p',
    'weak >',
    'keyword const',
    "string 'text'"
  ])
})

it('keeps comments and templates together over several lines', () => {
  const lines = highlightLines('/* one\ntwo */ `a ${b(`c`)}\nd`', 'script')
  expect(lines.map((line) => line.map(({ text, tone }) => [tone, text]))).toEqual([
    [['comment', '/* one']],
    [
      ['comment', 'two */'],
      ['plain', ' '],
      ['string', '`a ${'],
      ['function', 'b'],
      ['plain', '('],
      ['string', '`c`'],
      ['plain', ')'],
      ['string', '}']
    ],
    [['string', 'd`']]
  ])
})

it('does not take a regular expression, a comparison or a type for something else', () => {
  expect(toned("const quote = /['\"`]/g; a < b; b / c / d")).toEqual(['keyword const', "string /['\"`]/g"])
  expect(toned('const same = <T,>(value: T): T => value')).toEqual(['keyword const'])
  expect(toned('it.type = set')).toEqual([])
})

it.each([
  ['type parameters', 'const id = <T>(value: T): T => value', 'const'],
  ['a type assertion', 'const id = <Foo>value', 'const'],
  ['a function type', 'type F = <T>(x: T) => T', 'type']
])('goes on with the colors after %s in a file without elements', (_name, code, keyword) => {
  for (const path of ['a.ts', 'a.mts', 'a.cts']) {
    expect(toned(`${code}\n// next\nconst after = 'text'`, languageOf(path))).toEqual([
      `keyword ${keyword}`,
      'comment // next',
      'keyword const',
      "string 'text'"
    ])
  }
})

it('colors JSON and styles', () => {
  expect(toned('{ "a": ["b", true, 1] }', 'json')).toEqual(['function "a"', 'string "b"', 'keyword true'])
  expect(toned('.card { color: red; }\n@media print { a { top: 0; } }', 'css')).toEqual([
    'function .card',
    'keyword color',
    'keyword @media',
    'function print',
    'function a',
    'keyword top'
  ])
  expect(languageOf('lib/a.test.TSX')).toBe('script')
  expect(languageOf('Makefile')).toBe('plain')
})

it.each([
  ['many words', 'a '.repeat(50_000)],
  ['one long word', 'a'.repeat(3_000)],
  ['many spaces', ' '.repeat(100_000)]
])('reads a CSS value of %s quickly', (_name, value) => {
  const started = performance.now()
  highlightLines(`.card { background: ${value}`, 'css')
  // Far above what it takes, so only a cost that grows with the square of the length fails here.
  expect(performance.now() - started).toBeLessThan(500)
})

it('tells the names in styles from the values', () => {
  expect(toned('a:hover, .b { --x: red; /* { */ color : blue }\n&-c { top: 1px; left: 0 }', 'css')).toEqual([
    'function a',
    'function hover',
    'function .b',
    'keyword --x',
    'comment /* { */',
    'function &-c',
    'keyword top',
    'keyword left'
  ])
})

it.each(['src/renderer/src/ProductWindow.tsx', 'src/host/checkpoints.ts', 'src/renderer/src/styles.css', 'package.json'])(
  'loses no letter of %s',
  (path) => {
    const text = readFileSync(join(process.cwd(), path), 'utf8')
    const lines = highlightLines(text, languageOf(path))
    expect(lines.map((line) => line.map((part) => part.text).join('')).join('\n')).toBe(text)
  }
)
