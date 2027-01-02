import { describe, expect, it } from 'vitest'
import { groupSourceHash, hashSourceFile, sourceHash as hashAlone } from './sourceHash'

/** The hash of a file, or of a symbol in it, as the briefs get it. */
function sourceHash(path: string, source: string): string
function sourceHash(path: string, source: string, symbol: string): string | null
function sourceHash(path: string, source: string, symbol?: string): string | null {
  const { file, symbols } = hashSourceFile(path, source)
  return symbol === undefined ? file : (symbols.get(symbol) ?? null)
}

const greet = [
  'export function greet(name: string) {',
  '  return name;',
  '}',
  '',
  'export function farewell(name: string) {',
  '  return name;',
  '}'
].join('\n')

describe('hashSourceFile', () => {
  it('gives the same hashes as sourceHash, for the file and each symbol in it', () => {
    const source = [
      'export class Button { render() { return 1 } }',
      'export function greet() { return 1 }',
      'export function greet() { return 2 }'
    ].join('\n')
    const { file, symbols, broken } = hashSourceFile('lib/button.ts', source)
    expect(file).toBe(hashAlone('lib/button.ts', source))
    expect([...symbols.keys()].sort()).toEqual(['Button', 'Button.render', 'greet', 'greet#2'])
    for (const [symbol, hash] of symbols) {
      expect(hash, symbol).toBe(hashAlone('lib/button.ts', source, symbol))
    }
    expect(broken).toBe(false)
  })

  it('still hashes the symbols of a file that is too deep to hash', () => {
    const source = `export function greet() { return 1 }\nexport const deep = ${Array(20000).fill('1').join(' + ')}\n`
    const { file, symbols } = hashSourceFile('lib/deep.ts', source)
    expect(file).toBeNull()
    expect(symbols.get('greet')).toEqual(expect.any(String))
  })
})

describe('sourceHash', () => {
  it('ignores reformatting, comment edits, and CRLF line endings', () => {
    const compact = 'export function greet(name: string) { return name; }\n'
    const spaced = 'export function greet(name: string) {\n  return name;\n}\n'
    const commented = 'export function greet(name: string) {\n  // keep\n  return name;\n}\n'
    const documented = '/** Greets a person. */\nexport function greet(name: string) {\n  return name;\n}\n'
    const rewritten = '/** Says hello. */\nexport function greet(name: string) {\n  return name;\n}\n'
    const crlf = 'export function greet(name: string) {\r\n  return name;\r\n}\r\n'

    const file = sourceHash('lib/greet.ts', compact)
    expect(sourceHash('lib/greet.ts', spaced)).toBe(file)
    expect(sourceHash('lib/greet.ts', commented)).toBe(file)
    expect(sourceHash('lib/greet.ts', documented)).toBe(file)
    expect(sourceHash('lib/greet.ts', rewritten)).toBe(file)
    expect(sourceHash('lib/greet.ts', crlf)).toBe(file)
    expect(sourceHash('lib/greet.ts', compact, 'greet')).toBe(
      sourceHash('lib/greet.ts', spaced, 'greet')
    )
    expect(sourceHash('lib/greet.ts', documented, 'greet')).toBe(
      sourceHash('lib/greet.ts', rewritten, 'greet')
    )
    expect(sourceHash('lib/greet.ts', compact, 'greet')).toBe(
      sourceHash('lib/greet.ts', crlf, 'greet')
    )
  })

  it('changes a function hash and its file hash, and leaves a sibling alone', () => {
    const changed = greet.replace('return name;', 'return name.trim();')
    expect(sourceHash('lib/greet.ts', changed, 'greet')).not.toBe(
      sourceHash('lib/greet.ts', greet, 'greet')
    )
    expect(sourceHash('lib/greet.ts', changed)).not.toBe(sourceHash('lib/greet.ts', greet))
    expect(sourceHash('lib/greet.ts', changed, 'farewell')).toBe(
      sourceHash('lib/greet.ts', greet, 'farewell')
    )
  })

  it('changes when an operator, literal, or JSX text changes', () => {
    const sum = 'export function total(a: number, b: number) { return a + b }\n'
    const product = 'export function total(a: number, b: number) { return a * b }\n'
    expect(sourceHash('lib/total.ts', product, 'total')).not.toBe(
      sourceHash('lib/total.ts', sum, 'total')
    )

    const hello = 'export function label() { return "hello" }\n'
    const world = 'export function label() { return "world" }\n'
    expect(sourceHash('lib/label.ts', world, 'label')).not.toBe(
      sourceHash('lib/label.ts', hello, 'label')
    )

    const hi = 'export function Button() { return <button>Hi</button> }\n'
    const hey = 'export function Button() { return <button>Hey</button> }\n'
    expect(sourceHash('components/Button.tsx', hey, 'Button')).not.toBe(
      sourceHash('components/Button.tsx', hi, 'Button')
    )

    const spaced = 'export function Tail() { return <p><b>a</b> tail</p> }\n'
    const tight = 'export function Tail() { return <p><b>a</b>tail</p> }\n'
    expect(sourceHash('components/Tail.tsx', spaced, 'Tail')).not.toBe(
      sourceHash('components/Tail.tsx', tight, 'Tail')
    )

    const gap = 'export function Pair() { return <p><b>a</b> <i>b</i></p> }\n'
    const joined = 'export function Pair() { return <p><b>a</b><i>b</i></p> }\n'
    expect(sourceHash('components/Pair.tsx', gap, 'Pair')).not.toBe(
      sourceHash('components/Pair.tsx', joined, 'Pair')
    )
  })

  it('keeps hashes stable across multiline templates and JSX wrapping', () => {
    const compact = 'export function greet(name: string) { return `hi ${name}` }\n'
    const multiline = 'export function greet(name: string) {\n  return `hi\n${name}`\n}\n'
    const crlf = 'export function greet(name: string) {\r\n  return `hi\r\n${name}`\r\n}\r\n'
    expect(sourceHash('lib/greet.ts', multiline, 'greet')).not.toBe(
      sourceHash('lib/greet.ts', compact, 'greet')
    )
    expect(sourceHash('lib/greet.ts', crlf, 'greet')).toBe(sourceHash('lib/greet.ts', multiline, 'greet'))
    expect(sourceHash('lib/greet.ts', crlf)).toBe(sourceHash('lib/greet.ts', multiline))

    const inline = 'export function Greeting() { return <p>Hello world</p> }\n'
    const wrapped = 'export function Greeting() { return <p>\n      Hello world\n    </p> }\n'
    expect(sourceHash('components/Greeting.tsx', wrapped, 'Greeting')).toBe(
      sourceHash('components/Greeting.tsx', inline, 'Greeting')
    )

    const stacked = 'export function Stack() { return <p><b>a</b><i>b</i></p> }\n'
    const broken = 'export function Stack() { return <p>\n      <b>a</b>\n      <i>b</i>\n    </p> }\n'
    expect(sourceHash('components/Stack.tsx', broken, 'Stack')).toBe(
      sourceHash('components/Stack.tsx', stacked, 'Stack')
    )
  })

  it('hashes template strings and regular expressions', () => {
    const template = 'export function greet(name: string) { return `hi ${name}` }\n'
    const other = 'export function greet(name: string) { return `hey ${name}` }\n'
    expect(sourceHash('lib/greet.ts', template, 'greet')).not.toBe(
      sourceHash('lib/greet.ts', other, 'greet')
    )
    expect(sourceHash('lib/greet.ts', template, 'greet')).toBe(
      sourceHash('lib/greet.ts', 'export function greet(name: string) {\n  return `hi ${name}`\n}\n', 'greet')
    )

    const regex = 'export function ok(value: string) { return /ab+c/.test(value) }\n'
    const flags = 'export function ok(value: string) { return /ab+c/i.test(value) }\n'
    expect(sourceHash('lib/ok.ts', regex, 'ok')).not.toBe(sourceHash('lib/ok.ts', flags, 'ok'))
    expect(sourceHash('lib/ok.ts', regex, 'ok')).toBe(
      sourceHash('lib/ok.ts', 'export function ok(value: string) {\n  return /ab+c/.test(value)\n}\n', 'ok')
    )
  })

  it('keeps a symbol hash after a pure rename', () => {
    const original = 'export function greet(name: string) { return name }\n'
    const renamed = 'export function hello(name: string) { return name }\n'
    expect(sourceHash('lib/greet.ts', renamed, 'hello')).toBe(
      sourceHash('lib/greet.ts', original, 'greet')
    )

    const method = 'export class Button { render() { return null } }\n'
    const renamedMethod = 'export class Button { draw() { return null } }\n'
    expect(sourceHash('components/Button.tsx', renamedMethod, 'Button.draw')).toBe(
      sourceHash('components/Button.tsx', method, 'Button.render')
    )

    const recursive = 'function f(n: number) { return n ? f(n - 1) : 0 }\n'
    const renamedRecursive = 'function g(n: number) { return n ? g(n - 1) : 0 }\n'
    expect(sourceHash('lib/f.ts', renamedRecursive, 'g')).toBe(sourceHash('lib/f.ts', recursive, 'f'))

    const shadowed = 'function f() { const f = 1; return f }\n'
    const renamedShadowed = 'function g() { const f = 1; return f }\n'
    expect(sourceHash('lib/f.ts', renamedShadowed, 'g')).toBe(sourceHash('lib/f.ts', shadowed, 'f'))

    const row =
      'export function row<T>(data: T[], render: (row: T) => string) { return data.map(render) }\n'
    const tableRow =
      'export function tableRow<T>(data: T[], render: (row: T) => string) { return data.map(render) }\n'
    expect(sourceHash('lib/row.ts', tableRow, 'tableRow')).toBe(sourceHash('lib/row.ts', row, 'row'))

    const walk =
      'export class Tree { walk(nodes: Item[]) { nodes.forEach((node) => this.walk(node.children)) } }\n'
    const visit =
      'export class Tree { visit(nodes: Item[]) { nodes.forEach((node) => this.visit(node.children)) } }\n'
    expect(sourceHash('lib/tree.ts', visit, 'Tree.visit')).toBe(sourceHash('lib/tree.ts', walk, 'Tree.walk'))

    const privateWalk =
      'export class Tree { #walk(nodes: Item[]) { nodes.forEach((node) => this.#walk(node.children)) } }\n'
    const privateVisit =
      'export class Tree { #visit(nodes: Item[]) { nodes.forEach((node) => this.#visit(node.children)) } }\n'
    expect(sourceHash('lib/tree.ts', privateVisit, 'Tree.#visit')).toBe(
      sourceHash('lib/tree.ts', privateWalk, 'Tree.#walk')
    )

    const count =
      'export class Tree { static count(node: Item) { return node.children.reduce((sum, child) => sum + Tree.count(child), 1) } }\n'
    const size =
      'export class Tree { static size(node: Item) { return node.children.reduce((sum, child) => sum + Tree.size(child), 1) } }\n'
    expect(sourceHash('lib/tree.ts', size, 'Tree.size')).toBe(sourceHash('lib/tree.ts', count, 'Tree.count'))

    const privateVisitBare =
      'export class Tree { #visit(fn: () => void) { for (const child of this.children) child.#visit(fn) } }\n'
    const privateWalkBare =
      'export class Tree { #walk(fn: () => void) { for (const child of this.children) child.#walk(fn) } }\n'
    expect(sourceHash('lib/tree.ts', privateWalkBare, 'Tree.#walk')).toBe(
      sourceHash('lib/tree.ts', privateVisitBare, 'Tree.#visit')
    )

    const classShadowed =
      'export class Tree { static count(Tree: { count(value: unknown): unknown }) { return Tree.count(Tree) } }\n'
    const renamedClassShadowed =
      'export class Tree { static size(Tree: { count(value: unknown): unknown }) { return Tree.count(Tree) } }\n'
    expect(sourceHash('lib/tree.ts', renamedClassShadowed, 'Tree.size')).toBe(
      sourceHash('lib/tree.ts', classShadowed, 'Tree.count')
    )
  })

  it('changes when a newline ends a return, and ignores a comment-only JSX expression', () => {
    const inline = 'export function f() { return 1 }\n'
    const broken = 'export function f() { return\n1 }\n'
    expect(sourceHash('lib/f.ts', broken, 'f')).not.toBe(sourceHash('lib/f.ts', inline, 'f'))
    expect(sourceHash('lib/f.ts', broken)).not.toBe(sourceHash('lib/f.ts', inline))

    const plain = 'export function Box() { return <div></div> }\n'
    const noted = 'export function Box() { return <div>{/* note */}</div> }\n'
    expect(sourceHash('components/Box.tsx', noted, 'Box')).toBe(
      sourceHash('components/Box.tsx', plain, 'Box')
    )
    expect(sourceHash('components/Box.tsx', noted)).toBe(sourceHash('components/Box.tsx', plain))
  })

  it('keeps hashes stable when a bare return or call is only reformatted', () => {
    const compact = 'export function f(user: unknown) { if (!user) { return } }\n'
    const broken = 'export function f(user: unknown) {\n  if (!user) {\n    return\n  }\n}\n'
    expect(sourceHash('lib/f.ts', broken, 'f')).toBe(sourceHash('lib/f.ts', compact, 'f'))
    expect(sourceHash('lib/f.ts', broken)).toBe(sourceHash('lib/f.ts', compact))

    const inline = 'export function joinNames(first: string, last: string) { return join(first, last) }\n'
    const wrapped =
      'export function joinNames(first: string, last: string) {\n  return join(\n    first,\n    last,\n  )\n}\n'
    expect(sourceHash('lib/join.ts', wrapped, 'joinNames')).toBe(
      sourceHash('lib/join.ts', inline, 'joinNames')
    )

    const inlineProps =
      'export function Button({ label, onClick }: { label: string; onClick: () => void }) {\n  return <button onClick={onClick}>{label}</button>;\n}\n'
    const wrappedProps =
      'export function Button({\n  label,\n  onClick,\n}: {\n  label: string;\n  onClick: () => void;\n}) {\n  return <button onClick={onClick}>{label}</button>;\n}\n'
    expect(sourceHash('components/Button.tsx', wrappedProps, 'Button')).toBe(
      sourceHash('components/Button.tsx', inlineProps, 'Button')
    )
    expect(sourceHash('components/Button.tsx', wrappedProps)).toBe(
      sourceHash('components/Button.tsx', inlineProps)
    )

    const propertyThenCall = 'type T = { a; (x): void }\nexport function f(value: T) { return value }\n'
    const method = 'type T = { a(x): void }\nexport function f(value: T) { return value }\n'
    expect(sourceHash('lib/t.ts', propertyThenCall)).not.toBe(sourceHash('lib/t.ts', method))

    const inlineTable =
      'interface Table<Row extends object, Key extends keyof Row> { rows: Row[]; key: Key }\n'
    const wrappedTable =
      'interface Table<\n  Row extends object,\n  Key extends keyof Row,\n> {\n  rows: Row[];\n  key: Key;\n}\n'
    expect(sourceHash('lib/table.ts', wrappedTable)).toBe(sourceHash('lib/table.ts', inlineTable))

    const inlineFlags = 'type Flags<T> = { [K in keyof T]: boolean }\n'
    const wrappedFlags = 'type Flags<T> = {\n  [K in keyof T]: boolean;\n}\n'
    expect(sourceHash('lib/flags.ts', wrappedFlags)).toBe(sourceHash('lib/flags.ts', inlineFlags))

    const inlineMeter = 'type Meter = { get value(): number; set value(next: number) }\n'
    const wrappedMeter = 'type Meter = {\n  get value(): number;\n  set value(next: number);\n}\n'
    expect(sourceHash('lib/meter.ts', wrappedMeter)).toBe(sourceHash('lib/meter.ts', inlineMeter))

    const inlineTone = "type Tone = 'info' | 'danger'\n"
    const wrappedTone = "type Tone =\n  | 'info'\n  | 'danger'\n"
    expect(sourceHash('lib/tone.ts', wrappedTone)).toBe(sourceHash('lib/tone.ts', inlineTone))

    const inlineBoth = 'type Both = { a: string } & { b: number }\n'
    const wrappedBoth = 'type Both =\n  & { a: string }\n  & { b: number }\n'
    expect(sourceHash('lib/both.ts', wrappedBoth)).toBe(sourceHash('lib/both.ts', inlineBoth))
  })

  it('keeps a method rename stable when the body calls a different function of the old name', () => {
    const original = 'export class Api { getUser(id: string) { return getUser(id) } }\n'
    const renamed = 'export class Api { loadUser(id: string) { return getUser(id) } }\n'
    expect(sourceHash('lib/api.ts', renamed, 'Api.loadUser')).toBe(
      sourceHash('lib/api.ts', original, 'Api.getUser')
    )

    const recursive = 'export class Api { loadUser(id: string) { return loadUser(id) } }\n'
    expect(sourceHash('lib/api.ts', recursive, 'Api.loadUser')).not.toBe(
      sourceHash('lib/api.ts', original, 'Api.getUser')
    )
  })

  it('keeps a self-reference distinct from an identifier named self', () => {
    const returnsSelf = 'const self = 1;\nexport function f() { return f }\n'
    const returnsValue = 'const self = 1;\nexport function f() { return self }\n'
    expect(sourceHash('lib/f.ts', returnsSelf, 'f')).not.toBe(sourceHash('lib/f.ts', returnsValue, 'f'))
    const renamed = 'const self = 1;\nexport function g() { return g }\n'
    expect(sourceHash('lib/f.ts', renamed, 'g')).toBe(sourceHash('lib/f.ts', returnsSelf, 'f'))

    const privateWalk = 'export class Tree { #walk() { return this.#walk() } }\n'
    const privateOther = 'export class Tree { #walk() { return this.#self() } }\n'
    expect(sourceHash('lib/tree.ts', privateOther, 'Tree.#walk')).not.toBe(
      sourceHash('lib/tree.ts', privateWalk, 'Tree.#walk')
    )
  })

  it('does not treat a nested method receiver as the outer method', () => {
    const original =
      'export class Api { f() { return { f: 1, read() { return this.f } } } }\n'
    const renamed = 'export class Api { g() { return { f: 1, read() { return this.f } } } }\n'
    expect(sourceHash('lib/api.ts', renamed, 'Api.g')).toBe(sourceHash('lib/api.ts', original, 'Api.f'))
  })

  it('keeps the enclosing receiver in computed names and class heritage', () => {
    const hash = (name: string, body: string): string | null =>
      sourceHash('lib/api.ts', `export class Api { ${name}() { ${body} } }\n`, `Api.${name}`)
    const enclosing = [
      'return { [typeof this.NAME]() { return 1 } }',
      'return { get [this.NAME.name]() { return 1 } }',
      'return { set [this.NAME.name](value) {} }',
      'return () => ({ [typeof this.NAME]() { return 1 } })',
      'return class { [this.NAME.name]() { return 1 } }',
      'return class { static [this.NAME.name] = 1 }',
      'return class extends mixin(this.NAME) {}',
      'class Local extends mixin(this.NAME) {}'
    ]
    for (const body of enclosing) {
      expect(hash('g', body.replace('NAME', 'g'))).toBe(hash('f', body.replace('NAME', 'f')))
    }

    const nested = [
      'return { read() { return this.f } }',
      'return { read() { return { [typeof this.f]() { return 1 } } } }',
      'return class { read() { return this.f } }',
      'return class { value = this.f }',
      'return class { static { this.f } }',
      'return class { constructor() { this.f } }'
    ]
    for (const body of nested) {
      expect(hash('g', body)).toBe(hash('f', body))
      expect(hash('g', body.replace('this.f', 'this.g'))).not.toBe(hash('f', body))
    }
  })

  it('keeps a rename stable when a nested class, constructor, or setter reuses the name', () => {
    for (const body of [
      'return class f { copy() { return new f() } }',
      'return class { constructor(f) { save(f) } }',
      'return { set current(f) { save(f) } }'
    ]) {
      expect(sourceHash('lib/f.ts', `export function g() { ${body} }\n`, 'g')).toBe(
        sourceHash('lib/f.ts', `export function f() { ${body} }\n`, 'f')
      )
    }
    expect(
      sourceHash('lib/f.ts', 'export function g() { return class Inner extends g {} }\n', 'g')
    ).toBe(sourceHash('lib/f.ts', 'export function f() { return class Inner extends f {} }\n', 'f'))
  })

  it('keeps a rename stable when a loop or catch binding shadows the function', () => {
    const loop = 'export function f(xs: number[]) { for (const f of xs) { consume(f) } }\n'
    const renamedLoop = 'export function g(xs: number[]) { for (const f of xs) { consume(f) } }\n'
    expect(sourceHash('lib/f.ts', renamedLoop, 'g')).toBe(sourceHash('lib/f.ts', loop, 'f'))

    const caught = 'export function f() { try { run() } catch ({ f }) { consume(f) } }\n'
    const renamedCatch = 'export function g() { try { run() } catch ({ f }) { consume(f) } }\n'
    expect(sourceHash('lib/f.ts', renamedCatch, 'g')).toBe(sourceHash('lib/f.ts', caught, 'f'))
  })

  it('hashes the declaration each symbol names', () => {
    const source = [
      'export function greet() { return 1 }',
      'export class Button { render() { return 2 } }',
      'export function greet() { return 3 }'
    ].join('\n')
    const changedBy = (from: string, to: string): string[] => {
      const next = source.replace(from, to)
      return ['Button', 'greet', 'Button.render', 'greet#2'].filter(
        (symbol) =>
          sourceHash('lib/mixed.ts', next, symbol) !== sourceHash('lib/mixed.ts', source, symbol)
      )
    }
    expect(changedBy('return 1', 'return 9')).toEqual(['greet'])
    expect(changedBy('return 2', 'return 9')).toEqual(['Button', 'Button.render'])
    expect(changedBy('return 3', 'return 9')).toEqual(['greet#2'])
  })

  it('keeps a method rename stable when a nested function calls another name', () => {
    const original =
      'export class Api { getUser(id: string) { return { load() { return getUser(id) } } } }\n'
    const renamed =
      'export class Api { loadUser(id: string) { return { load() { return getUser(id) } } } }\n'
    expect(sourceHash('lib/api.ts', renamed, 'Api.loadUser')).toBe(
      sourceHash('lib/api.ts', original, 'Api.getUser')
    )
  })

  it('does not hash a type name or HTML tag as the function name', () => {
    const post =
      'import type { Post } from "./types"\nexport function Post({ post }: { post: Post }) { return <h1>{post.title}</h1> }\n'
    const postcard =
      'import type { Post } from "./types"\nexport function PostCard({ post }: { post: Post }) { return <h1>{post.title}</h1> }\n'
    expect(sourceHash('components/Post.tsx', postcard, 'PostCard')).toBe(
      sourceHash('components/Post.tsx', post, 'Post')
    )

    const header = 'const header = () => <header>Hi</header>\n'
    const banner = 'const banner = () => <header>Hi</header>\n'
    expect(sourceHash('components/header.tsx', banner, 'banner')).toBe(
      sourceHash('components/header.tsx', header, 'header')
    )

    const qualified = 'export function Post(value: ns.Post) { return value }\n'
    const card = 'export function Card(value: ns.Post) { return value }\n'
    expect(sourceHash('lib/post.ts', card, 'Card')).toBe(sourceHash('lib/post.ts', qualified, 'Post'))

    const imported =
      "export function Post({ post }: { post: import('./types').Post }) {\n  return <h1>{post.title}</h1>\n}\n"
    const importedCard =
      "export function PostCard({ post }: { post: import('./types').Post }) {\n  return <h1>{post.title}</h1>\n}\n"
    expect(sourceHash('components/Post.tsx', importedCard, 'PostCard')).toBe(
      sourceHash('components/Post.tsx', imported, 'Post')
    )
  })

  it('keeps a rename stable next to a qualified type or a method of the same name', () => {
    const user = 'export class User { static fromRow(row: db.User): User { return new User(row) } }\n'
    const account =
      'export class Account { static fromRow(row: db.User): Account { return new Account(row) } }\n'
    expect(sourceHash('lib/user.ts', account, 'Account')).toBe(sourceHash('lib/user.ts', user, 'User'))

    const load = 'export function load(id: string) { return { load() { return load(id) } } }\n'
    const fetchItem =
      'export function fetchItem(id: string) { return { load() { return fetchItem(id) } } }\n'
    expect(sourceHash('lib/load.ts', fetchItem, 'fetchItem')).toBe(sourceHash('lib/load.ts', load, 'load'))
  })

  it('keeps a method hash when only its class is renamed', () => {
    const hash = (name: string, body: string): string | null =>
      sourceHash('lib/user.ts', `export class ${name} { ${body} }\n`, `${name}.make`)
    for (const body of [
      'static make(row: db.User): SELF { return new SELF(row) }',
      'make(x: unknown) { return x instanceof SELF }',
      'make(x: string): SELF; make(x: unknown): SELF { return this }',
      'make(User: Row) { return User.id }'
    ]) {
      const user = hash('User', body.replaceAll('SELF', 'User'))
      expect(user).not.toBeNull()
      expect(hash('Account', body.replaceAll('SELF', 'Account'))).toBe(user)
    }
    expect(hash('User', 'make() { return new Account() }')).not.toBe(
      hash('User', 'make() { return new User() }')
    )
  })

  it('keeps a rename stable when a statement label has the same name', () => {
    const source = (name: string): string =>
      `export function ${name}(rows: Row[]) { scan: for (const row of rows) { if (row) continue scan; break scan } }\n`
    expect(sourceHash('lib/scan.ts', source('walk'), 'walk')).toBe(
      sourceHash('lib/scan.ts', source('scan'), 'scan')
    )
  })

  it('hashes stylesheet and MDX text, including comment edits, and ignores CRLF', () => {
    const css = '/* Shared colors. */\nbody { color: black }\n'
    const cssEdited = '/* Brand colors. */\nbody { color: black }\n'
    const cssCrlf = '/* Shared colors. */\r\nbody { color: black }\r\n'
    expect(sourceHash('app/globals.css', cssEdited)).not.toBe(sourceHash('app/globals.css', css))
    expect(sourceHash('app/globals.css', cssCrlf)).toBe(sourceHash('app/globals.css', css))

    const mdx = '{/* Product introduction. */}\n# Intro\n'
    const mdxEdited = '{/* Welcome. */}\n# Intro\n'
    const mdxCrlf = '{/* Product introduction. */}\r\n# Intro\r\n'
    expect(sourceHash('content/intro.mdx', mdxEdited)).not.toBe(sourceHash('content/intro.mdx', mdx))
    expect(sourceHash('content/intro.mdx', mdxCrlf)).toBe(sourceHash('content/intro.mdx', mdx))
  })

  it('changes when an overload signature changes', () => {
    const original =
      'export function f(x: string): string;\nexport function f(x: number): number;\nexport function f(x: unknown) { return x }\n'
    const changed =
      'export function f(x: string): string;\nexport function f(x: boolean): boolean;\nexport function f(x: unknown) { return x }\n'
    expect(sourceHash('lib/f.ts', changed, 'f')).not.toBe(sourceHash('lib/f.ts', original, 'f'))

    const method =
      'export class Api {\n  getUser(id: string): string;\n  getUser(id: number): number;\n  getUser(id: unknown) { return id }\n}\n'
    const methodChanged =
      'export class Api {\n  getUser(id: string): string;\n  getUser(id: boolean): boolean;\n  getUser(id: unknown) { return id }\n}\n'
    expect(sourceHash('lib/api.ts', methodChanged, 'Api.getUser')).not.toBe(
      sourceHash('lib/api.ts', method, 'Api.getUser')
    )
  })

  it('changes when an overload of a private, quoted, or computed method changes', () => {
    const source = (name: string, type: string): string =>
      [
        'export class Api {',
        `  ${name}(x: string): string;`,
        `  ${name}(x: ${type}): ${type};`,
        `  ${name}(x: unknown) { return x }`,
        '}'
      ].join('\n')
    for (const name of ['#f', "'get-user'", '42', '[Symbol.iterator]']) {
      const symbol = `Api.${name}`
      const original = sourceHash('lib/api.ts', source(name, 'number'), symbol)
      expect(original).not.toBeNull()
      expect(sourceHash('lib/api.ts', source(name, 'boolean'), symbol)).not.toBe(original)
    }
    expect(sourceHash('lib/api.ts', source('#g', 'number'), 'Api.#g')).toBe(
      sourceHash('lib/api.ts', source('#f', 'number'), 'Api.#f')
    )
  })

  it('changes when a line break moves an operator or ends a labelled break', () => {
    const postfix = 'export function f(a: number, b: number) {\n  a++\n  b\n}\n'
    const prefix = 'export function f(a: number, b: number) {\n  a\n  ++b\n}\n'
    expect(sourceHash('lib/f.ts', prefix, 'f')).not.toBe(sourceHash('lib/f.ts', postfix, 'f'))

    const labelled = 'export function f() { outer: for (;;) { break outer } }\n'
    const bare = 'export function f() { outer: for (;;) { break\nouter } }\n'
    expect(sourceHash('lib/f.ts', bare, 'f')).not.toBe(sourceHash('lib/f.ts', labelled, 'f'))

    const continued = 'export function f() { outer: for (;;) { continue outer } }\n'
    const continuedBare = 'export function f() { outer: for (;;) { continue\nouter } }\n'
    expect(sourceHash('lib/f.ts', continuedBare, 'f')).not.toBe(sourceHash('lib/f.ts', continued, 'f'))

    const yielded = 'export function* f() { yield 1 }\n'
    const yieldedBare = 'export function* f() { yield\n1 }\n'
    expect(sourceHash('lib/f.ts', yieldedBare, 'f')).not.toBe(sourceHash('lib/f.ts', yielded, 'f'))
  })

  it('keeps a JSX hash when Prettier wraps the returned element in parentheses', () => {
    const inline = 'export function Button({ label }: Props) { return <button type="button">{label}</button> }\n'
    const wrapped = [
      'export function Button({ label }: Props) {',
      '  return (',
      '    <button type="button">',
      '      {label}',
      '    </button>',
      '  )',
      '}',
      ''
    ].join('\n')
    expect(sourceHash('components/Button.tsx', wrapped, 'Button')).toBe(
      sourceHash('components/Button.tsx', inline, 'Button')
    )
    expect(sourceHash('components/Button.tsx', wrapped)).toBe(
      sourceHash('components/Button.tsx', inline)
    )

    const fragment = 'export function Pair() { return <><b>a</b><i>b</i></> }\n'
    const wrappedFragment = 'export function Pair() {\n  return (\n    <>\n      <b>a</b>\n      <i>b</i>\n    </>\n  )\n}\n'
    expect(sourceHash('components/Pair.tsx', wrappedFragment, 'Pair')).toBe(
      sourceHash('components/Pair.tsx', fragment, 'Pair')
    )
  })

  it('keeps a JSX hash when Prettier writes a space as an expression', () => {
    const hash = (body: string): string =>
      sourceHash('components/Help.tsx', `export function Help() { return ${body} }\n`)
    const inline = hash('<p>Read the <a href="/docs">docs</a> now</p>')
    expect(hash('<p>\n  Read the{" "}\n  <a href="/docs">docs</a>{" "}\n  now\n</p>')).toBe(inline)
    expect(hash('<p>\n  Read the\n  <a href="/docs">docs</a>{" "}\n  now\n</p>')).not.toBe(inline)
    expect(hash('<p>Read the {"new"}<a href="/docs">docs</a> now</p>')).not.toBe(inline)
  })

  it('ignores parentheses around a returned value, a thrown value, or an arrow body', () => {
    const hash = (source: string): string => sourceHash('components/Panel.tsx', source)
    for (const [bare, wrapped] of [
      [
        'function Panel() { return open && <Dialog /> }',
        'function Panel() {\n  return (\n    open && (\n      <Dialog />\n    )\n  )\n}'
      ],
      ['function fail() { throw a || b }', 'function fail() { throw (\n  a ||\n  b\n) }'],
      ['const pick = (x) => x ? a : b', 'const pick = (x) => (x ? a : b)']
    ] as const) {
      expect(hash(wrapped)).toBe(hash(bare))
    }
    expect(hash('const f = () => ({})')).not.toBe(hash('const f = () => {}'))
    expect(hash('run(() => (a, b))')).not.toBe(hash('run(() => a, b)'))
    expect(hash('function f() { return (a + b) * c }')).not.toBe(
      hash('function f() { return a + b * c }')
    )
  })

  it('ignores parentheses around a plain arrow parameter or && inside ||', () => {
    const hash = (source: string): string => sourceHash('lib/rows.ts', source)
    for (const [bare, wrapped] of [
      ['rows.map(row => row.id)', 'rows.map((row) => row.id)'],
      ['run(async row => row.id)', 'run(async (row) => row.id)'],
      ['const x = a && b || c', 'const x = (a && b) || c'],
      ['const x = a || b && c', 'const x = a || (b && c)']
    ] as const) {
      expect(hash(wrapped)).toBe(hash(bare))
    }
    const symbol = (source: string): string | null => sourceHash('lib/rows.ts', source, 'ids')
    expect(symbol('const ids = (rows) => rows.map((row) => row.id)')).toBe(
      symbol('const ids = rows => rows.map(row => row.id)')
    )
    expect(hash('const f = (...x) => x')).not.toBe(hash('const f = x => x'))
    expect(hash('const f = (x = 1) => x')).not.toBe(hash('const f = x => x'))
    expect(hash('const f = ({ x }) => x')).not.toBe(hash('const f = x => x'))
    expect(hash('const x = a && (b || c)')).not.toBe(hash('const x = a && b || c'))
  })

  it('ignores CRLF inside a JSX attribute, but not an escaped line break', () => {
    const lf = 'export function Icon() {\n  return <i className="flex\n    gap-2" />\n}\n'
    const crlf = lf.replaceAll('\n', '\r\n')
    expect(sourceHash('components/Icon.tsx', crlf)).toBe(sourceHash('components/Icon.tsx', lf))
    expect(sourceHash('components/Icon.tsx', crlf, 'Icon')).toBe(
      sourceHash('components/Icon.tsx', lf, 'Icon')
    )
    expect(sourceHash('lib/eol.ts', "const eol = '\\r\\n'")).not.toBe(
      sourceHash('lib/eol.ts', "const eol = '\\n'")
    )
  })

  it('ignores the quote style of a string', () => {
    const hash = (source: string): string => sourceHash('lib/text.tsx', source)
    expect(hash(`"use client"\nconst a = "it's"\nconst b = <i title="x" />`)).toBe(
      hash(`'use client'\nconst a = 'it\\'s'\nconst b = <i title='x' />`)
    )
    expect(hash("const a = 'one'")).not.toBe(hash("const a = 'two'"))
    expect(hash("const a = '1'")).not.toBe(hash('const a = 1'))
    expect(hash("const a = '\\n'")).not.toBe(hash("const a = '\\\\n'"))
  })

  it('ignores optional statement terminators', () => {
    const pairs = [
      ['export function f() { return 1 }', 'export function f() { return 1; }'],
      ['export function f() { return 1 }', 'export function f() { return 1 };'],
      ['export function f() { return 1 }', 'export function f() { return 1 };;'],
      ['export function f() {\n  let a = 1\n  a++\n  return\n}', 'export function f() { let a = 1; a++; return; }'],
      ['export function f() { do { g() } while (x) }', 'export function f() { do { g(); } while (x); }'],
      ['export function f() { for (;;) { break } }', 'export function f() { for (;;) { break; } }'],
      ['export function f() { if (x) {}\n;[1].map(g) }', 'export function f() { if (x) {}\n[1].map(g); }'],
      ['export function f() { a\n;(b) }', 'export function f() { a;\n(b); }'],
      ['export function f(x: string): void\nexport function f(x) {}', 'export function f(x: string): void;\nexport function f(x) {}'],
      ["import a from 'a'\nexport function f() {}\nexport { a }", "import a from 'a';\nexport function f() {}\nexport { a };"]
    ]
    for (const [bare = '', terminated = ''] of pairs) {
      expect(sourceHash('lib/f.ts', terminated)).toBe(sourceHash('lib/f.ts', bare))
      expect(sourceHash('lib/f.ts', terminated, 'f')).toBe(sourceHash('lib/f.ts', bare, 'f'))
    }

    const bareClass = 'export class A {\n  [key: string]: any\n  x = 1\n  m(a: string): void\n  m(a) {}\n}\n'
    const terminatedClass =
      'export class A {\n  [key: string]: any;\n  x = 1;\n  m(a: string): void;\n  m(a) {};\n}\n'
    expect(sourceHash('lib/a.ts', terminatedClass)).toBe(sourceHash('lib/a.ts', bareClass))
    expect(sourceHash('lib/a.ts', terminatedClass, 'A')).toBe(sourceHash('lib/a.ts', bareClass, 'A'))
    expect(sourceHash('lib/a.ts', terminatedClass, 'A.m')).toBe(sourceHash('lib/a.ts', bareClass, 'A.m'))
  })

  it('changes when a semicolon changes the parse', () => {
    const pairs = [
      ['a;\n(b)', 'a\n(b)'],
      ['a;\n[b]', 'a\n[b]'],
      ['return;\na', 'return a'],
      ['while (x);\ng()', 'while (x)\ng()'],
      ['for (;;);\ng()', 'for (;;)\ng()'],
      ['if (x);\ng()', 'if (x)\ng()'],
      ['for (a;;) {}', 'for (;a;) {}'],
      [";'use strict'", "'use strict'"]
    ]
    for (const [left, right] of pairs) {
      const first = `export function f() { ${left} }\n`
      const second = `export function f() { ${right} }\n`
      expect(sourceHash('lib/f.ts', first)).not.toBe(sourceHash('lib/f.ts', second))
      expect(sourceHash('lib/f.ts', first, 'f')).not.toBe(sourceHash('lib/f.ts', second, 'f'))
    }
  })

  it('resolves a computed member name in the enclosing scope', () => {
    const hash = (name: string, call = name): string | null =>
      sourceHash(
        'lib/f.ts',
        `export function ${name}(n: number): any { return n ? { [${call}(0)](f: number) { return f } } : 'key' }\n`,
        name
      )
    expect(hash('g')).toBe(hash('f'))
    expect(hash('g', 'f')).not.toBe(hash('f'))

    const method = (name: string): string | null =>
      sourceHash(
        'lib/api.ts',
        `export class Api { static ${name}() { return { [Api.${name}.name](Api) { return Api.f } } } }\n`,
        `Api.${name}`
      )
    expect(method('g')).toBe(method('f'))
  })

  it('keeps body variables out of parameter initializers', () => {
    const sources: Array<(name: string) => string> = [
      (name) => `export function ${name}(x = ${name}) { var f = 1; return f + x }`,
      (name) => `export const ${name} = (x = ${name}) => { var f = 1; return f + x }`,
      (name) => `export const ${name} = function (x = ${name}) { var f = 1; return f + x }`,
      (name) => `export function ${name}() { return function (x = ${name}) { var f = 1; return f + x } }`,
      (name) => `export function ${name}() { return (x = ${name}) => { var f = 1; return f + x } }`,
      (name) => `export function ${name}() { return () => (x = ${name}) => { var f = 1; return f + x } }`,
      (name) => `export function ${name}() { return { m(x = ${name}) { var f = 1; return f + x } } }`,
      (name) => `export function ${name}() { return class { constructor(x = ${name}) { var f = 1; use(f, x) } } }`,
      (name) => `export function ${name}(f, x = f) { return f + x }`
    ]
    for (const source of sources) {
      expect(sourceHash('lib/f.js', source('g'), 'g')).toBe(sourceHash('lib/f.js', source('f'), 'f'))
    }
  })

  it('tracks type parameters separately from values', () => {
    const hash = (name: string, body: string): string | null =>
      sourceHash('lib/user.ts', `export class ${name} { ${body.replaceAll('SELF', name)} }\n`, name)
    for (const body of [
      'id<User>(x: User): User { return x }',
      'id<User>(x: User) { return new SELF(x) }',
      'id<User>(x: typeof SELF): User { return x.make<User>() }',
      'id(User: string): SELF { return find(User) }',
      'id(x: <User>(value: User) => User): SELF { return x(this) }',
      'id(x: { [User in Keys]: User }): SELF { return x.a }',
      'id(x: Box extends Array<infer User> ? User : SELF): SELF { return x }',
      'id() { type User = string; const x: User = ""; return new SELF(x) }',
      'id() { return class<User> extends SELF implements Box<User> {} }'
    ]) {
      expect(hash('Account', body)).toBe(hash('User', body))
    }
    expect(hash('Account', 'id<User>(x: User) { return new User(x) }')).not.toBe(
      hash('User', 'id<User>(x: User) { return new User(x) }')
    )
  })

  it('hashes a file with more tokens than the argument stack can spread', () => {
    const source = Array.from({ length: 40000 }, (_, idx) => `const v${idx} = ${idx}`).join('\n')
    expect(sourceHash('lib/huge.ts', source)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('groupSourceHash', () => {
  it('changes when a member is added or removed, and not when membership is only reordered', () => {
    const members = ['app/page.tsx', 'app/layout.tsx']
    const hash = groupSourceHash(members)
    expect(groupSourceHash(['app/layout.tsx', 'app/page.tsx'])).toBe(hash)
    expect(groupSourceHash([...members, 'app/about/page.tsx'])).not.toBe(hash)
    expect(groupSourceHash(['app/page.tsx'])).not.toBe(hash)
  })
})
