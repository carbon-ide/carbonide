import { describe, expect, it } from 'vitest'
import { isGraph, type Graph, type GraphNode, type NodeCode } from '../../../shared/graph'
import { assemble } from './assemble'

const TSCONFIG = JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } })

/** The graph of files that are given as lines of code. */
function graphOf(files: Record<string, string[]>): Graph {
  const sources = Object.entries(files).map(([path, lines]): [string, string] => [path, lines.join('\n')])
  const graph = assemble(Object.keys(files), sources, TSCONFIG)
  expect(isGraph(graph)).toBe(true)
  return graph
}

function nodeOf(graph: Graph, id: string): GraphNode {
  const node = graph.nodes.find((item) => item.id === id)
  if (!node) {
    throw new Error(`${id} is missing. There are ${graph.nodes.map((item) => item.id).join(', ')}`)
  }
  return node
}

function codeOf(graph: Graph, id: string): NodeCode {
  const { code } = nodeOf(graph, id)
  if (!code) {
    throw new Error(`${id} has no code`)
  }
  return code
}

/** Each use as `kind text:line -> target`. */
function usesOf(graph: Graph, id: string): string[] {
  return codeOf(graph, id).uses.map(({ kind, text, line, to }) => `${kind} ${text}:${line} -> ${to}`)
}

function edgesFrom(graph: Graph, id: string): string[] {
  return graph.edges.filter((edge) => edge.from === id).map(({ kind, to }) => `${kind} ${to}`)
}

const PAGE = 'fn:app/page.tsx::Page:0'

describe('what a function uses', () => {
  it('has the components it shows and the functions it calls, each with its line', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { Header } from '@/components/Header'",
        "import { greet } from '@/lib/greet'",
        'export default function Page() {',
        '  greet()',
        '  return (',
        '    <main>',
        '      <Header />',
        '      <Header>text</Header>',
        '    </main>',
        '  )',
        '}'
      ],
      'components/Header.tsx': ['export function Header() { return null }'],
      'lib/greet.ts': ['export function greet() {}']
    })
    expect(usesOf(graph, PAGE)).toEqual([
      'calls greet:4 -> fn:lib/greet.ts::greet:0',
      'shows Header:7 -> fn:components/Header.tsx::Header:0',
      'shows Header:8 -> fn:components/Header.tsx::Header:0'
    ])
    expect(edgesFrom(graph, PAGE)).toEqual([
      'calls fn:lib/greet.ts::greet:0',
      'shows fn:components/Header.tsx::Header:0'
    ])
    expect(codeOf(graph, PAGE)).toMatchObject({ line: 3, endLine: 11, exported: true, serverAction: false })
  })

  it('has the functions that are handed over, and leaves out the values', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { limit, save } from '@/lib/save'",
        "import * as store from '@/lib/save'",
        'export default function Page() {',
        '  const bound = save.bind(null, limit)',
        '  return <form action={save} onReset={store.save} title={limit}>{[bound]}</form>',
        '}'
      ],
      'lib/save.ts': ['export const limit = 5', 'export function save() {}']
    })
    expect(usesOf(graph, PAGE)).toEqual([
      'passes save:4 -> fn:lib/save.ts::save:0',
      'calls save.bind:4 -> null',
      'passes save:5 -> fn:lib/save.ts::save:0',
      'passes store.save:5 -> fn:lib/save.ts::save:0'
    ])
  })

  it('has the calls of a chain in the order of the code', () => {
    const graph = graphOf({
      'lib/a.ts': ['function make() {}', 'export function run() {', '  make()', '    .start(make())', '    .stop()', '}']
    })
    const { uses } = codeOf(graph, 'fn:lib/a.ts::run:0')
    expect(uses.map(({ line, to }) => [line, to])).toEqual([
      [3, 'fn:lib/a.ts::make:0'],
      [4, null],
      [4, 'fn:lib/a.ts::make:0'],
      [5, null]
    ])
  })

  it('has the calls of a very long sum in the order of the code', () => {
    const sum = ['first()', ...Array<string>(20000).fill('1'), 'last()'].join(' + ')
    const graph = graphOf({ 'lib/a.ts': [`export function run() { return ${sum} }`, `const total = ${sum}`] })
    expect(usesOf(graph, 'fn:lib/a.ts::run:0')).toEqual(['calls first:1 -> null', 'calls last:1 -> null'])
  })

  it('makes no link by name alone', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { client } from '@/lib/client'",
        "import { restart } from '@/lib/actions'",
        'export default function Page() {',
        '  client.restart()',
        '  return null',
        '}',
        'export function Other() {',
        '  restart()',
        '  return null',
        '}'
      ],
      'lib/client.ts': ['export const client = { restart() {} }'],
      'lib/actions.ts': ['export function restart() {}']
    })
    expect(usesOf(graph, PAGE)).toEqual(['calls client.restart:4 -> null'])
    expect(edgesFrom(graph, PAGE)).toEqual([])
    expect(edgesFrom(graph, 'fn:app/page.tsx::Other:0')).toEqual(['calls fn:lib/actions.ts::restart:0'])
  })

  it('does not link a method of the own class or file by its name', () => {
    const graph = graphOf({
      'lib/a.ts': ['export class Job {', '  run() { this.stop() }', '  stop() { stop() }', '}', 'function stop() {}']
    })
    expect(usesOf(graph, 'fn:lib/a.ts:Job:run:0')).toEqual(['calls this.stop:2 -> null'])
    expect(usesOf(graph, 'fn:lib/a.ts:Job:stop:0')).toEqual(['calls stop:3 -> fn:lib/a.ts::stop:0'])
    expect(codeOf(graph, 'fn:lib/a.ts:Job:run:0')).toMatchObject({ line: 2, endLine: 2, exported: true })
    expect(codeOf(graph, 'class:lib/a.ts:Job:0')).toMatchObject({ line: 1, endLine: 4, exported: true })
  })

  it('keeps names that cannot be found as unresolved', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import Link from 'next/link'",
        "import { gone } from '@/lib/gone'",
        "import { missing } from '@/lib/greet'",
        'export default function Page() {',
        '  gone(); missing(); greet(); fetch("/api")',
        '  return <Link href="/"><Card.Title /></Link>',
        '}'
      ],
      'lib/greet.ts': ['export function greet() {}']
    })
    expect(usesOf(graph, PAGE)).toEqual([
      'calls gone:5 -> null',
      'calls missing:5 -> null',
      'calls greet:5 -> null',
      'calls fetch:5 -> null',
      'shows Link:6 -> null',
      'shows Card.Title:6 -> null'
    ])
    expect(edgesFrom(graph, PAGE)).toEqual([])
  })

  it('links a class that is shown as a component, and not one that is called', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { Chart } from '@/components/Chart'",
        'export default function Page() { Chart(); return <Chart /> }'
      ],
      'components/Chart.tsx': ['export class Chart extends Component { render() { return null } }']
    })
    expect(usesOf(graph, PAGE)).toEqual([
      'calls Chart:2 -> null',
      'shows Chart:2 -> class:components/Chart.tsx:Chart:0'
    ])
  })
})

describe('names that are declared again', () => {
  const uses = (...lines: string[]): string[] =>
    usesOf(
      graphOf({
        'app/page.tsx': ["import { save } from '@/lib/save'", ...lines],
        'lib/save.ts': ['export function save() {}']
      }),
      PAGE
    )
  const LINKED = 'fn:lib/save.ts::save:0'

  it.each([
    ['a parameter', 'export default function Page(save) { save() }'],
    ['a part of a parameter', 'export default function Page({ on: { save } }) { save() }'],
    ['a variable', 'export default function Page() { const save = load; save() }'],
    ['a variable below the call', 'export default function Page() { save(); var save = load }'],
    ['a var in an inner block', 'export default function Page() { if (a) { var save = load } save() }'],
    ['a parameter of a callback', 'export default function Page() { list.map((save) => save()) }'],
    ['the variable of a loop', 'export default function Page() { for (const save of list) save() }'],
    ['the error of a catch', 'export default function Page() { try {} catch (save) { save() } }'],
    ['a class', 'export default function Page() { class save {} save() }']
  ])('does not take %s for the import', (_name, code) => {
    expect(uses(code)).toContain('calls save:2 -> null')
    expect(uses(code).join()).not.toContain(LINKED)
  })

  it('links the import outside of the place where the name is declared again', () => {
    expect(uses('export default function Page() { { const save = load; save() }', 'save() }')).toEqual([
      'calls save:2 -> null',
      `calls save:3 -> ${LINKED}`
    ])
  })

  it('links the function that is declared closer by', () => {
    expect(uses('export default function Page() {', '  save()', '  function save() {}', '}')).toEqual([
      'calls save:3 -> fn:app/page.tsx::save:0'
    ])
  })

  it('links the import in the default value of a parameter, also when the body declares the name', () => {
    expect(uses('export default function Page(value = save()) {', '  function save() {}', '  save()', '}')).toEqual([
      `calls save:2 -> ${LINKED}`,
      'calls save:4 -> fn:app/page.tsx::save:0'
    ])
  })
})

describe('names that get a new value', () => {
  const SAVE = 'let save = () => {}'
  const page = (code: string): string => `export default function Page() { ${code} }`

  it.each([
    ['in the same function', [page(`${SAVE}; save = other; save()`)]],
    ['in a function inside', [page(`${SAVE}; const swap = () => { save = other }; save()`)]],
    ['as a part of a list', [page(`${SAVE}; [save] = others; save()`)]],
    ['as a part of an object', [page(`${SAVE}; ({ a: [save] } = others); save()`)]],
    ['as a part of an object by the same name', [page(`${SAVE}; ({ save } = others); save()`)]],
    ['from a loop', [page(`${SAVE}; for (save of others) save()`)]],
    ['only when they have none', [page(`${SAVE}; save ??= other; save()`)]],
    ['in another function of the file', [SAVE, page('save()'), 'function swap() { save = other }']],
    ['outside of all functions', [SAVE, 'if (other) { save = other }', page('save()')]],
    ['in a method of an object', [SAVE, 'export const bus = { on(fn) { save = fn } }', page('save()')]],
    ['in a default value of a pattern', [SAVE, 'const { on = () => { save = other } } = bus', page('save()')]],
    ['in a constructor', [SAVE, 'class Bus { constructor(fn) { save = fn } }', page('save()')]],
    ['in a setter', [SAVE, 'class Bus { set on(fn) { save = fn } }', page('save()')]],
    ['in a property of a class', [SAVE, 'class Bus { on = (fn) => { save = fn } }', page('save()')]],
    ['in the static block of a class', [SAVE, 'class Bus { static { save = other } }', page('save()')]],
    ['in what a class extends', [SAVE, 'class Bus extends mix(() => { save = other }) {}', page('save()')]],
    ['in a try block', [SAVE, 'try { save = other } catch {}', page('save()')]],
    ['in a loop outside of all functions', [SAVE, 'for (const fn of others) { save = fn }', page('save()')]],
    ['in a switch', [SAVE, 'switch (other) { case 1: save = other }', page('save()')]],
    ['in a namespace', [SAVE, 'namespace Bus { save = other }', page('save()')]]
  ])('are not linked when they get it %s', (_name, lines) => {
    const { uses } = codeOf(graphOf({ 'app/page.tsx': lines }), PAGE)
    expect(uses.map(({ kind, text, to }) => [kind, text, to])).toEqual([['calls', 'save', null]])
  })

  it('are still linked when only another one with the same name gets it', () => {
    const graph = graphOf({
      'app/page.tsx': [
        SAVE,
        page('save()'),
        'function swap(save) { save = other }',
        'setup(() => { let save; save = 1; function inner() {} })'
      ]
    })
    expect(usesOf(graph, PAGE)).toEqual(['calls save:2 -> fn:app/page.tsx::save:0'])
    const names = graph.nodes.filter(({ code }) => code).map(({ label }) => label)
    expect(names).toEqual(['save', 'Page', 'swap'])
  })

  it('are still linked when a class or namespace declares the same name for itself', () => {
    const graph = graphOf({
      'app/page.tsx': [
        SAVE,
        page('save(); return <Bus />'),
        'export class Bus { static { var save = 1; save = 2 } on = (save) => { save = other } }',
        'namespace Other { var save = 1; save = 2; function inner() {} }',
        'const bus = { on() { const inner = () => {} } }'
      ]
    })
    expect(usesOf(graph, PAGE)).toEqual([
      'calls save:2 -> fn:app/page.tsx::save:0',
      'shows Bus:2 -> class:app/page.tsx:Bus:0'
    ])
    const names = graph.nodes.filter(({ code }) => code).map(({ label }) => label)
    expect(names).toEqual(['Bus', 'save', 'Page'])
  })

  it('are not linked when a default export that is an object gives it to them', () => {
    const graph = graphOf({
      'lib/bus.ts': [SAVE, 'export default { on(fn) { save = fn } }', 'export function run() { save() }']
    })
    expect(usesOf(graph, 'fn:lib/bus.ts::run:0')).toEqual(['calls save:3 -> null'])
  })
})

describe('imports', () => {
  it('follows renamed, default and whole-file imports', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import start, { stop as halt, default as begin } from '@/lib/engine'",
        "import * as engine from '@/lib/engine'",
        "import Card from '@/components/Card'",
        'export default function Page() {',
        '  start(); halt(); begin(); engine.stop(); engine.default(); engine.gone()',
        '  return <Card />',
        '}'
      ],
      'lib/engine.ts': ['function run() {}', 'function end() {}', 'export { run as default, end as stop }'],
      'components/Card.tsx': ['export default function () { return null }']
    })
    const [run, end] = ['fn:lib/engine.ts::run:0', 'fn:lib/engine.ts::end:0']
    expect(usesOf(graph, PAGE)).toEqual([
      `calls start:5 -> ${run}`,
      `calls halt:5 -> ${end}`,
      `calls begin:5 -> ${run}`,
      `calls engine.stop:5 -> ${end}`,
      `calls engine.default:5 -> ${run}`,
      'calls engine.gone:5 -> null',
      'shows Card:6 -> fn:components/Card.tsx::default:0'
    ])
    expect(codeOf(graph, run).exported).toBe(true)
  })

  it('reads a name from a whole file through parentheses and type assertions', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import * as engine from '@/lib/engine'",
        'export default function Page() {',
        '  (engine).stop(); engine!.stop(); (engine as Engine).stop()',
        '}'
      ],
      'lib/engine.ts': ['export function stop() {}']
    })
    const stop = 'fn:lib/engine.ts::stop:0'
    expect(codeOf(graph, PAGE).uses.map(({ to }) => to)).toEqual([stop, stop, stop])
  })

  it('follows names through files that pass them on', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { Button, Card, Panel, forms, Local } from '@/ui'",
        'export default function Page() {',
        '  return <><Button /><Card /><Panel /><forms.Field /><Local /></>',
        '}'
      ],
      'ui/index.ts': [
        "export { Button } from './Button'",
        "export { default as Card } from './Card'",
        "export * from './more'",
        "export * as forms from './forms'",
        "import { Inner } from './Button'",
        'export { Inner as Local }'
      ],
      'ui/Button.tsx': ['export function Button() { return null }', 'export const Inner = () => null'],
      'ui/Card.tsx': ['const Card = () => null', 'export default Card'],
      'ui/more.ts': ["export * from './Panel'"],
      'ui/Panel.tsx': ['export function Panel() { return null }'],
      'ui/forms.tsx': ['export function Field() { return null }']
    })
    expect(usesOf(graph, PAGE)).toEqual([
      'shows Button:3 -> fn:ui/Button.tsx::Button:0',
      'shows Card:3 -> fn:ui/Card.tsx::Card:0',
      'shows Panel:3 -> fn:ui/Panel.tsx::Panel:0',
      'shows forms.Field:3 -> fn:ui/forms.tsx::Field:0',
      'shows Local:3 -> fn:ui/Button.tsx::Inner:0'
    ])
  })

  it('comes to an end in a circle of files that pass names on', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { found, lost, twisted } from '@/lib/a'",
        'export default function Page() { found(); lost(); twisted() }'
      ],
      'lib/a.ts': ["export * from './b'", "export { twisted } from './b'"],
      'lib/b.ts': ["export * from './c'", "export { twisted } from './a'"],
      'lib/c.ts': ["export * from './a'", 'export function found() {}']
    })
    expect(usesOf(graph, PAGE)).toEqual([
      'calls found:2 -> fn:lib/c.ts::found:0',
      'calls lost:2 -> null',
      'calls twisted:2 -> null'
    ])
  })

  it.each([
    ['by its name', { 'lib/loop.ts': ["export { save } from './index'"] }],
    ['by an import', { 'lib/loop.ts': ["import { save } from './index'", 'export { save }'] }],
    [
      'through one more file',
      { 'lib/loop.ts': ["export { save } from './more'"], 'lib/more.ts': ["export * from './index'"] }
    ]
  ])('links a function next to a file that passes it back in a circle %s', (_, loop) => {
    const graph = graphOf({
      'app/page.tsx': ["import { save } from '@/lib'", 'export default function Page() { save() }'],
      'lib/index.ts': ["export * from './loop'", "export * from './origin'"],
      'lib/origin.ts': ['export function save() {}'],
      ...loop
    })
    expect(usesOf(graph, PAGE)).toEqual(['calls save:2 -> fn:lib/origin.ts::save:0'])
  })

  it('links nothing when two files pass on different things by one name', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { same, twice } from '@/lib'",
        'export default function Page() { same(); twice() }'
      ],
      'lib/index.ts': ["export * from './a'", "export * from './b'"],
      'lib/a.ts': ["export * from './same'", 'export function twice() {}'],
      'lib/b.ts': ["export * from './same'", 'export const twice = 2'],
      'lib/same.ts': ['export function same() {}']
    })
    expect(usesOf(graph, PAGE)).toEqual(['calls same:2 -> fn:lib/same.ts::same:0', 'calls twice:2 -> null'])
  })

  it('links a function that two files pass on by its name', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { save } from '@/lib'",
        'export default function Page() { save() }'
      ],
      'lib/index.ts': ["export * from './a'", "export * from './b'"],
      'lib/a.ts': ["export { save } from './origin'"],
      'lib/b.ts': ["export { save } from './origin'"],
      'lib/origin.ts': ['export function save() {}']
    })
    expect(usesOf(graph, PAGE)).toEqual(['calls save:2 -> fn:lib/origin.ts::save:0'])
  })

  it('does not link a type', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import type { save } from '@/lib/save'",
        'export default function Page() { save() }'
      ],
      'lib/save.ts': ['export function save() {}']
    })
    expect(usesOf(graph, PAGE)).toEqual(['calls save:2 -> null'])
  })
})

describe('functions in calls', () => {
  it('has an entry for a component that a call wraps', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { memo, forwardRef } from 'react'",
        "import { observer } from 'mobx-react-lite'",
        "import { load } from '@/lib/load'",
        'const Plain = () => null',
        'export const Memo = memo(function Inner() { load(); return <Plain /> })',
        'export const Field = memo(',
        '  forwardRef<Ref, Props>((props, ref) => null)',
        ')',
        'export const Store = observer(Plain)',
        'export default function Page() { return <><Memo /><Field /><Store /></> }'
      ],
      'lib/load.ts': ['export function load() {}']
    })
    const id = (name: string): string => `fn:app/page.tsx::${name}:0`
    expect(edgesFrom(graph, PAGE)).toEqual(['Memo', 'Field', 'Store'].map((name) => `shows ${id(name)}`))
    expect(usesOf(graph, id('Memo'))).toEqual([
      'calls memo:5 -> null',
      'calls load:5 -> fn:lib/load.ts::load:0',
      `shows Plain:5 -> ${id('Plain')}`
    ])
    expect(edgesFrom(graph, id('Store'))).toEqual([`shows ${id('Plain')}`])
    expect(codeOf(graph, id('Field'))).toMatchObject({ line: 6, endLine: 8, exported: true })
    expect(nodeOf(graph, id('Memo'))).toMatchObject({
      kind: 'function',
      badges: ['component'],
      parent: 'file:app/page.tsx',
      symbol: null
    })
  })

  it('has an entry for a component that a function further down wraps', () => {
    const graph = graphOf({
      'app/page.tsx': [
        'export const Card = wrap(() => null)',
        'function wrap(component) { return component }',
        'export default function Page() { return <Card /> }'
      ]
    })
    expect(usesOf(graph, PAGE)).toEqual(['shows Card:3 -> fn:app/page.tsx::Card:0'])
  })

  it('follows a default export with a call around it', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import Card from '@/ui/Card'",
        "import Panel from '@/ui/Panel'",
        "import Arrow from '@/ui/Arrow'",
        'export default function Page() { return <><Card /><Panel /><Arrow /></> }'
      ],
      'ui/Card.tsx': ["import { memo } from 'react'", 'function Card() { return null }', 'export default memo(Card)'],
      'ui/Panel.tsx': ["import { memo } from 'react'", 'export default memo(function Panel() { return null })'],
      'ui/Arrow.tsx': ['export default () => null']
    })
    expect(edgesFrom(graph, PAGE)).toEqual([
      'shows fn:ui/Card.tsx::Card:0',
      'shows fn:ui/Panel.tsx::Panel:0',
      'shows fn:ui/Arrow.tsx::default:0'
    ])
    expect(codeOf(graph, 'fn:ui/Card.tsx::Card:0').exported).toBe(true)
  })

  it('has an entry for a function in an imported call, and none for the result of other calls', () => {
    const graph = graphOf({
      'lib/a.ts': [
        "import { cache } from 'react'",
        "import postgres from 'postgres'",
        'export const getUser = cache(async () => sql`select 1`)',
        'export const sql = postgres("")',
        'const timer = setInterval(() => getUser(), 5)',
        'const names = list.map((item) => item.name)',
        "import * as mobx from 'mobx-react-lite'",
        "import { items } from './items'",
        'export const titles = items.map((item) => item.title)',
        'export const watch = mobx.observer(() => null)'
      ],
      'lib/items.ts': ['export const items = []']
    })
    const functions = graph.nodes.filter(({ kind }) => kind === 'function').map(({ label }) => label)
    expect(functions).toEqual(['getUser', 'watch'])
    expect(usesOf(graph, 'fn:lib/a.ts::getUser:0')).toEqual(['calls cache:3 -> null', 'calls sql:3 -> null'])
  })
})

describe('functions inside others', () => {
  it('have their own entry, and what they use is not mixed into the one around them', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { useCallback } from 'react'",
        "import { load, log } from '@/lib/load'",
        'export default function Page() {',
        '  function first() { load() }',
        '  const second = () => { first() }',
        '  const third = useCallback(() => { second() }, [])',
        '  return <a onClick={third} onBlur={() => log()} />',
        '}'
      ],
      'lib/load.ts': ['export function load() {}', 'export function log() {}']
    })
    const id = (name: string): string => `fn:app/page.tsx::${name}:0`
    expect(edgesFrom(graph, PAGE)).toEqual([
      ...['first', 'second', 'third'].map((name) => `contains ${id(name)}`),
      `passes ${id('third')}`,
      'calls fn:lib/load.ts::log:0'
    ])
    expect(edgesFrom(graph, id('first'))).toEqual(['calls fn:lib/load.ts::load:0'])
    expect(edgesFrom(graph, id('second'))).toEqual([`calls ${id('first')}`])
    expect(edgesFrom(graph, id('third'))).toEqual([`calls ${id('second')}`])
    expect(nodeOf(graph, id('second'))).toMatchObject({ parent: PAGE, symbol: null })
    expect(codeOf(graph, id('second'))).toMatchObject({ line: 5, endLine: 5, exported: false })
  })

  it('do not change the ids and names of the others', () => {
    const graph = graphOf({
      'lib/a.ts': [
        'export function around() { function greet() {} }',
        'export function greet() {}',
        'export const later = () => {}'
      ]
    })
    expect(nodeOf(graph, 'fn:lib/a.ts::greet:0')).toMatchObject({ symbol: 'greet', parent: 'file:lib/a.ts' })
    expect(nodeOf(graph, 'fn:lib/a.ts::greet:1')).toMatchObject({
      symbol: null,
      parent: 'fn:lib/a.ts::around:0'
    })
    expect(nodeOf(graph, 'fn:lib/a.ts::later:0').symbol).toBe('later')
  })
})

describe('server actions', () => {
  const actionsOf = (graph: Graph): string[] =>
    graph.nodes.filter(({ code }) => code?.serverAction).map(({ id }) => id)

  it('are the exported functions of a file with the directive', () => {
    const graph = graphOf({
      'app/actions.ts': [
        "'use server'",
        'export async function save() {}',
        'export const load = async () => {}',
        'function helper() {}',
        'async function late() {}',
        'export { late as remove }'
      ],
      'lib/text.ts': ['export function save() { return "use server" }', "// 'use server'"]
    })
    expect(actionsOf(graph)).toEqual(
      ['save', 'load', 'late'].map((name) => `fn:app/actions.ts::${name}:0`)
    )
  })

  it('are entries of their own inside a component, also without a name', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { store } from '@/lib/store'",
        'export default function Page() {',
        '  async function save() {',
        "    'use server'",
        '    store()',
        '  }',
        '  return <><form action={save} /><form action={async () => {',
        "    'use server'",
        '    store()',
        '  }} /></>',
        '}'
      ],
      'lib/store.ts': ['export function store() {}']
    })
    const [save, inline] = ['fn:app/page.tsx::save:0', 'fn:app/page.tsx::action:0']
    expect(actionsOf(graph)).toEqual([save, inline])
    expect(edgesFrom(graph, PAGE)).toEqual([`contains ${save}`, `contains ${inline}`, `passes ${save}`])
    expect(edgesFrom(graph, save)).toEqual(['calls fn:lib/store.ts::store:0'])
    expect(edgesFrom(graph, inline)).toEqual(['calls fn:lib/store.ts::store:0'])
    expect(codeOf(graph, inline)).toMatchObject({ line: 7, endLine: 10 })
  })
})

describe('a file with a syntax error', () => {
  it('still gives what can be read', () => {
    const graph = graphOf({
      'app/page.tsx': [
        "import { greet } from '@/lib/greet'",
        'export default function Page() {',
        '  greet()',
        '  return <div><Header</div>',
        '}',
        'export function Header( { return null }'
      ],
      'app/about/page.tsx': [
        "import { greet } from '@/lib/greet'",
        'export default function About() { greet() }'
      ],
      'lib/greet.ts': ['export function greet() {}', 'export function broken( {']
    })
    expect(usesOf(graph, PAGE)[0]).toBe('calls greet:3 -> fn:lib/greet.ts::greet:0')
    expect(edgesFrom(graph, 'fn:app/about/page.tsx::About:0')).toEqual(['calls fn:lib/greet.ts::greet:0'])
  })
})
