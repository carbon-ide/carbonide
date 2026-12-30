import { describe, expect, it } from 'vitest'
import type { ChatItem } from './chatState'
import { chatEntries } from './chatView'
import { triggerAt } from './composerMenu'
import { EMPTY_DRAFT, toMessage } from './draft'
import { csvRows } from './FilePreview'
import { markdownParts } from './liveMarkdown'
import { shownMedia, textParts } from './transcriptText'

describe('live Markdown', () => {
  it('marks each part and changes no character', () => {
    const source = [
      '# Title',
      '- [ ] do **this** and *that*',
      '1. one',
      '> quoted',
      'snake_case_name, 2 * 3 * 4, `code`, [a](b)',
      '```ts',
      '# not a heading',
      '```',
      '',
      'end'
    ].join('\n')
    const parts = markdownParts(source)
    expect(parts.map((part) => part.text).join('')).toBe(source)
    expect(parts.filter((part) => part.kind !== 'text')).toEqual([
      { kind: 'heading', text: '# Title' },
      { kind: 'marker', text: '- [ ] ' },
      { kind: 'strong', text: '**this**' },
      { kind: 'emphasis', text: '*that*' },
      { kind: 'marker', text: '1. ' },
      { kind: 'quote', text: '> quoted' },
      { kind: 'code', text: '`code`' },
      { kind: 'link', text: '[a](b)' },
      { kind: 'fence', text: '```ts' },
      { kind: 'fence', text: '# not a heading' },
      { kind: 'fence', text: '```' }
    ])
  })

  it('keeps a link whose target has parentheses or that holds an image', () => {
    const links = (text: string): string[] =>
      markdownParts(text).flatMap((part) => (part.kind === 'link' ? [part.text] : []))
    expect(links('[page](app/(marketing)/page.tsx) and ![b](b.png)')).toEqual(['[page](app/(marketing)', '![b](b.png)'])
    expect(links('[![b](b.png)](https://x.y) [a [c](d)')).toEqual(['![b](b.png)', '[c](d)'])
  })

  it.each(['[', '![', '[a](', '[a](b', '[a]'])('takes little time for a long line of %s', (sign) => {
    const line = sign.repeat(Math.ceil((1024 * 1024) / sign.length))
    const start = performance.now()
    expect(markdownParts(line)).toEqual([{ kind: 'text', text: line }])
    // When each bracket reads the rest of the line, this takes minutes.
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

describe('formulas in a reply', () => {
  const formulas = (text: string): Array<[string, boolean]> => {
    const parts = textParts(text)
    expect(parts.map((part) => part.text).join('')).toBe(text)
    return parts.flatMap(({ math }) => (math ? [[math.tex, math.display]] : []))
  }

  it('finds each kind of delimiter', () => {
    expect(formulas('So $x^2$, \\(y\\), $$\nz\n$$ and \\[w\\].')).toEqual([
      ['x^2', false],
      ['y', false],
      ['\nz\n', true],
      ['w', true]
    ])
  })

  it.each(['It costs $5 and $10.', 'From $5-$10', '`$a$` and `$b$`', '```sh\necho $A$ $B$\n```', '$HOME:$PATH', '$ a $'])(
    'leaves %s as text',
    (text) => expect(formulas(text)).toEqual([])
  )

  it('keeps the links next to a formula', () => {
    expect(textParts('$x$ in [a](src/a.ts)')).toEqual([
      { text: '$x$', math: { tex: 'x', display: false } },
      { text: ' in ' },
      { text: '[a](src/a.ts)', path: 'src/a.ts' }
    ])
  })

  it.each(['$', '\\(', '\\[', '`', '$a '])('takes little time for a long reply of %s', (sign) => {
    const text = sign.repeat(Math.ceil((256 * 1024) / sign.length))
    const start = performance.now()
    expect(formulas(text)).toEqual([])
    expect(performance.now() - start).toBeLessThan(3000)
  })
})

describe('the Zen display', () => {
  const shown = (items: ChatItem[]): number[] => chatEntries(items, 'zen').map(({ index }) => index)

  it('shows only the last message of the agent before each message of the user', () => {
    const kinds = ['agent', 'user', 'agent', 'reasoning', 'note', 'agent', 'plan', 'user', 'agent', 'error', 'agent'] as const
    expect(shown(kinds.map((kind) => ({ kind, text: kind })))).toEqual([0, 1, 4, 5, 6, 7, 9, 10])
  })

  it('reads a long conversation only a few times', () => {
    let reads = 0
    const items = Array.from({ length: 1000 }, (_, index): ChatItem => ({ kind: index % 2 ? 'agent' : 'user', text: '' }))
    const counted = new Proxy(items, {
      get: (target, key, receiver) => {
        reads += 1
        return Reflect.get(target, key, receiver) as unknown
      }
    })
    expect(shown(counted)).toHaveLength(items.length)
    expect(reads).toBeLessThan(10 * items.length)
  })
})

describe('files in a reply', () => {
  it('finds links, code, and full paths, and drops the line number', () => {
    const text = 'See [a](src/a.ts#L3), `src/b.ts:12`, `chat.send`, /tmp/c.log and [d](file:///tmp/my%20file.md) [e](mailto:x@y.z)'
    const parts = textParts(text)
    expect(parts.map((part) => part.text).join('')).toBe(text)
    expect(parts.flatMap((part) => part.path ?? [])).toEqual(['src/a.ts', 'src/b.ts', '/tmp/c.log', '/tmp/my file.md'])
  })

  it.each([
    ['See [page](app/(marketing)/page.tsx).', 'app/(marketing)/page.tsx'],
    ['[app/blog/[slug]/page.tsx](app/blog/[slug]/page.tsx)', 'app/blog/[slug]/page.tsx'],
    ['[app/[[...all]]/page.tsx](app/[[...all]]/page.tsx:3)', 'app/[[...all]]/page.tsx'],
    ['[photo](app/(..)(..)photo/[id]/page.tsx)', 'app/(..)(..)photo/[id]/page.tsx'],
    ['([notes](notes.md))', 'notes.md'],
    ['[notes](file:///C:/app/my%20notes.md)', 'C:/app/my notes.md'],
    ['[notes](file:///c%3A/app/notes.md)', 'c:/app/notes.md'],
    ['[notes](file:///tmp/notes%23draft.md#L3)', '/tmp/notes#draft.md'],
    ['[notes](docs/100%.md)', 'docs/100%.md'],
    ['[users](fixtures/api%2Fusers.json)', 'fixtures/api/users.json'],
    ['`fixtures/api%2Fusers.json`', 'fixtures/api%2Fusers.json'],
    ['`notes#draft.md`', 'notes#draft.md'],
    ['`notes#draft.md:12`', 'notes#draft.md'],
    ['[notes](notes.md#draft)', 'notes.md'],
    ['`file:///tmp/notes.md#draft.md`', '/tmp/notes.md'],
    ['`file:///tmp/my%20file.md`', '/tmp/my file.md'],
    ['`file:///c%3A/app/my%20notes.md`', 'c:/app/my notes.md']
  ])('finds the whole path in %s', (text, path) => {
    const parts = textParts(text)
    expect(parts.map((part) => part.text).join('')).toBe(text)
    expect(parts.flatMap((part) => part.path ?? [])).toEqual([path])
  })

  it('shows an image in a route group, and one inside a link', () => {
    expect(shownMedia('![a](app/(shop)/a.png) [![b](b.png)](https://x.y)')).toEqual(['app/(shop)/a.png', 'b.png'])
  })

  it('shows only local images and videos', () => {
    expect(shownMedia('![a](a.png) ![b](https://x.y/b.png) ![c](c.txt) ![d](C:\\d.webm) ![a](a.png)')).toEqual([
      'a.png',
      'C:\\d.webm'
    ])
  })
})

describe('the picker trigger', () => {
  it.each([
    ['/cl', '/', 'cl'],
    ['use $up', '$', 'up'],
    [':in', '$', 'in'],
    ['a @src/a', '@', 'src/a']
  ])('opens for %s', (text, kind, query) => {
    expect(triggerAt(text, text.length)).toMatchObject({ kind, query })
  })

  it.each(['say /clear', 'me@example.com', 'note: ', 'a :', 'Looks good :D', 'Thanks :-D', '@file done'])('stays closed for %s', (text) => {
    expect(triggerAt(text, text.length)).toBeNull()
  })
})

describe('messages', () => {
  it('keeps the indentation of the first line', () => {
    expect(toMessage({ ...EMPTY_DRAFT, text: '\n  \n    code\n\n' }).prompt).toBe('    code')
  })

  it('finds skills whose names have spaces or signs, and takes the longest that fits', () => {
    const skills = ['Code', 'Code Review', 'c++ (new)', 'update'].map((name) => ({ name, description: '', path: name }))
    const used = (text: string): string[] =>
      [...(toMessage({ ...EMPTY_DRAFT, text }, skills).context ?? '').matchAll(/skill "([^"]+)"/g)].map((match) => match[1] ?? '')
    expect(used('$Code Review the page, then $c++ (new)')).toEqual(['Code Review', 'c++ (new)'])
    expect(used('$Code, $update.')).toEqual(['Code', 'update'])
    expect(used('$updates cost$update $Codes')).toEqual([])
  })

  it('reads quoted CSV cells', () => {
    expect(csvRows('a,"b ""c"", d"\r\n1,\n')).toEqual([
      ['a', 'b "c", d'],
      ['1', '']
    ])
    expect(csvRows('a,b\tc\n', '\t')).toEqual([['a,b', 'c']])
  })

  it('keeps a quoted empty CSV record, but no blank line', () => {
    expect(csvRows('name\r\n""\r\n\r\nnext\r\n')).toEqual([['name'], [''], ['next']])
    expect(csvRows('name\n""')).toEqual([['name'], ['']])
    expect(csvRows(',\n')).toEqual([['', '']])
    expect(csvRows('')).toEqual([])
  })
})
