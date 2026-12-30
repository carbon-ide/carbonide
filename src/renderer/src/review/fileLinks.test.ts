import { describe, expect, it } from 'vitest'
import { fileLinks, lineInProject } from './fileLinks'
import { parseCsv, prettyJson } from './previews'

describe('fileLinks', () => {
  it.each([
    ['See `src/a.ts:12`.', ['See ', { label: 'src/a.ts:12', path: 'src/a.ts', line: 12 }, '.']],
    ['`a.ts:12:5`', [{ label: 'a.ts:12:5', path: 'a.ts', line: 12 }]],
    ['[page](app/%5Bid%5D/page.tsx#L3-L9)', [{ label: 'page', path: 'app/[id]/page.tsx', line: 3 }]],
    ['[a](file:///tmp/a.md)', [{ label: 'a', path: '/tmp/a.md', line: null }]],
    ['[page](app/(marketing)/page.tsx).', [{ label: 'page', path: 'app/(marketing)/page.tsx', line: null }, '.']],
    ['[it](<app/(a)/my page.tsx>)', [{ label: 'it', path: 'app/(a)/my page.tsx', line: null }]],
    ['`app/(shop)/(.)cart/page.tsx:4`', [{ label: 'app/(shop)/(.)cart/page.tsx:4', path: 'app/(shop)/(.)cart/page.tsx', line: 4 }]],
    [
      '[app/blog/[slug]/page.tsx](app/blog/[slug]/page.tsx)',
      [{ label: 'app/blog/[slug]/page.tsx', path: 'app/blog/[slug]/page.tsx', line: null }]
    ],
    ['[docs](app/docs/[[...slug]]/page.tsx)', [{ label: 'docs', path: 'app/docs/[[...slug]]/page.tsx', line: null }]],
    ['[Dockerfile](Dockerfile)', [{ label: 'Dockerfile', path: 'Dockerfile', line: null }]],
    ['[the rules](.gitignore)', [{ label: 'the rules', path: '.gitignore', line: null }]],
    [
      '```ts\na[b](c/d.ts)\n```\nSee [a](src/a.ts)',
      ['```ts\na[b](c/d.ts)\n```\nSee ', { label: 'a', path: 'src/a.ts', line: null }]
    ],
    ...['1.', '2)', '-', '*', '+', '> -', '- 1.'].map((marker): [string, unknown[]] => [
      `${marker} \`\`\`sh\n   a[b](c/d.ts)\n   \`\`\`\n${marker} Open \`src/a.ts\``,
      [
        `${marker} \`\`\`sh\n   a[b](c/d.ts)\n   \`\`\`\n${marker} Open `,
        { label: 'src/a.ts', path: 'src/a.ts', line: null }
      ]
    ])
  ])('finds the file in %s', (text, parts) => {
    expect(fileLinks(text)).toEqual(parts)
  })

  it.each([
    'Read [the docs](https://example.com/a.ts) and [x](carbonide://thread/a)',
    'Call `Array.from` or `npm`, and match `src/**/*.ts`',
    'Go to [the part](#install)',
    'See [src/app/page.tsx](//203.0.113.5/share/page.tsx) and [a](<\\\\host\\share\\a.ts>)',
    'See [a](/\\host/share/a.ts), [b](\\/host/share/b.ts) and [c](%5C%5Chost/share/c.ts)',
    'See [a](%2F%2Fhost/share/a.ts)',
    'See [a](file:////host/share/a.ts) and `//host/share/a.ts:3`',
    'So const r = handlers[event.type](payload) runs',
    'Use `handlers[type](src/a.ts)` or ``a ` [b](c/d.ts)`` or `require(a.ts`',
    '```ts\nconst r = handlers[event.type](src/a.ts)\n```',
    '- Like this:\n\n  ~~~\n  [a](src/a.ts)\n  ~~~',
    'Still writing:\n```\n[a](src/a.ts)\n`src/b.ts`'
  ])('leaves %s as it is', (text) => {
    expect(fileLinks(text)).toEqual([text])
  })
})

describe('lineInProject', () => {
  const BASES = ['/runs/run', 'C:\\work\\shop']

  it.each([
    ['`app/page.tsx:2`', 'app/page.tsx', 2],
    ['[page](app/page.tsx#L3-L9)', 'app/page.tsx', 3],
    ['[notes](docs/notes%23draft.md#L3)', 'docs/notes#draft.md', 3],
    ['[page](app/%40modal/page.tsx:12)', 'app/@modal/page.tsx', 12],
    ['/runs/run/app/page.tsx:4', '/runs/run/app/page.tsx', 4],
    ['`c:/work/shop/app/page.tsx:5`', 'c:/work/shop/app/page.tsx', 5]
  ])('finds the line in %s', (link, path, line) => {
    expect(lineInProject(link, BASES)).toEqual({ path, line })
  })

  it.each([
    '`app/page.tsx`',
    '`../other/page.tsx:2`',
    '/runs/running/page.tsx:2',
    '/runs/run/../two/page.tsx:2',
    // Another folder on a disk that tells upper and lower case apart.
    '/runs/Run/app/page.tsx:2'
  ])('leaves %s to the preview', (link) => {
    expect(lineInProject(link, BASES)).toBeNull()
  })
})

describe('prettyJson', () => {
  it('indents the text like JSON.stringify', () => {
    const value = { a: [1, -2.5, { b: null }], 'c "{,:': 'x\\"[1, 2]', empty: [{}, []], yes: true }
    expect(prettyJson(JSON.stringify(value))).toBe(JSON.stringify(value, null, 2))
    expect(prettyJson(' [ ]\n')).toBe('[]')
    expect(prettyJson('"text"')).toBe('"text"')
    expect(prettyJson('{"a":1,}')).toBeNull()
  })

  it('keeps long numbers, keys that are there twice and the order of the keys', () => {
    expect(prettyJson('{"b":1234567890123456789,"1":1.0,"b":2}')).toBe(
      '{\n  "b": 1234567890123456789,\n  "1": 1.0,\n  "b": 2\n}'
    )
  })

  it('gives up on many levels and on a long result', () => {
    const nested = (depth: number): string => '['.repeat(depth) + ']'.repeat(depth)
    expect(prettyJson(nested(200))).not.toBeNull()
    expect(prettyJson(nested(201))).toBeNull()
    // Indented, this would be longer than a string can be.
    expect(prettyJson(nested(20_000))).toBeNull()
    expect(prettyJson(JSON.stringify('x'.repeat(2 * 1024 * 1024)))).toBeNull()
  })
})

describe('parseCsv', () => {
  it('reads quoted fields with commas, quotes and line breaks', () => {
    expect(parseCsv('a,"b,\n""c""",\r\nd')).toEqual([['a', 'b,\n"c"', ''], ['d']])
    expect(parseCsv('a\nb\nc', 2)).toEqual([['a'], ['b']])
  })

  it('keeps a last row that is only a quoted empty field', () => {
    expect(parseCsv('a\n""')).toEqual([['a'], ['']])
    expect(parseCsv('""')).toEqual([['']])
    expect(parseCsv('a\n""\n')).toEqual([['a'], ['']])
    expect(parseCsv('a\n')).toEqual([['a']])
  })
})
