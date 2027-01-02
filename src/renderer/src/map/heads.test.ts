import { describe, expect, it } from 'vitest'
import type { GraphNode } from '../../../shared/graph'
import { fitHead, headOf, parametersOf, shortenName, shortenParts, textOf } from './heads'

function node(change: Partial<GraphNode>): GraphNode {
  return {
    id: 'x',
    kind: 'module',
    role: '',
    label: '',
    file: 'lib/greet.ts',
    snippet: '',
    badges: [],
    parent: null,
    showOnApp: true,
    group: null,
    doc: null,
    symbol: null,
    ...change
  }
}

describe('the head of a card', () => {
  it('names what the file stands for, without quotes', () => {
    const heads = [
      node({ kind: 'route', label: '/about' }),
      node({ kind: 'endpoint', label: '/api/hello', badges: ['server', 'GET', 'POST'] }),
      node({ kind: 'layout', label: 'layout /' }),
      node({ kind: 'slot', label: '@modal' }),
      node({ kind: 'middleware', label: 'middleware', file: 'middleware.ts' }),
      node({ kind: 'config', label: 'next.config.ts', file: 'next.config.ts' })
    ].map((entry) => headOf(entry, []))
    expect(heads.map(textOf)).toEqual([
      '/about',
      'GET POST /api/hello',
      'Layout',
      '@modal',
      'middleware',
      'next.config.ts'
    ])
    expect(heads[1]!.map(({ tone }) => tone)).toEqual(['keyword', 'plain', 'plain'])
  })

  it('shows the function that has the name of the file, else the first that is exported', () => {
    const helper = node({ kind: 'function', label: 'trim', snippet: 'function trim(text: string) {}' })
    const other = node({ kind: 'function', label: 'wave', snippet: 'export function wave() {}' })
    const greet = node({ kind: 'function', label: 'greet', snippet: 'export function greet(name: string) {}' })
    expect(textOf(headOf(node({}), [helper, other, greet]))).toBe('greet(name)')
    expect(textOf(headOf(node({}), [helper, other]))).toBe('wave()')
    expect(textOf(headOf(node({ file: 'lib/index.ts' }), []))).toBe('lib')
  })

  it.each([
    ['export function Button({ label }: { label: string }) { return <button classNa...', 'Button', '({ label })'],
    ['export function pay(amount: number, to = "x,y", ...rest: Array<[string, number]>) {}', 'pay', '(amount, to, ...rest)'],
    ['useCart = async <T,>(id?: string) => id', 'useCart', '(id?)'],
    ['total: Sum = (a, { b = 1, c: d }) => a', 'total', '(a, { b, c })'],
    ['export default function Long({ children, title }: { children: React.ReactNode ...', 'Long', '({ children, title }, …)'],
    ['export function save(order: Order, custo...', 'save', '(order, custo, …)'],
    ['export const limit = 4', 'limit', ''],
    ['export function port(host: string) {}', 'port', '(host)'],
    ['export function 𝒳run(no: string) {} function run(yes: string) {}', 'run', '(yes)'],
    ['export const $ = (query: string) => query', '$', '(query)'],
    ['export function wrap(end = ")", start = \'(\', text = `}`) {}', 'wrap', '(end, start, text)'],
    ['export function join(mark = "\\"),", list: string[]) {}', 'join', '(mark, list)'],
    ['export function cut(end = ")", star...', 'cut', '(end, star, …)']
  ])('has the names of the parameters of %s', (snippet, name, parameters) => {
    expect(parametersOf(snippet, name)).toBe(parameters)
  })
})

describe('long names', () => {
  const width = 194
  const pixels = ({ head, file }: ReturnType<typeof fitHead>): number => textOf(head).length * 7.5 + file.length * 6.3

  it('are cut so that the head and the file name never overlap', () => {
    for (const [head, file] of [
      ['a'.repeat(80), 'b'.repeat(80) + '.tsx'],
      ['a', 'b'.repeat(80) + '.tsx'],
      ['a'.repeat(80), 'page.tsx']
    ] as const) {
      const fitted = fitHead([{ text: head, tone: 'function' }], file, width)
      expect(pixels(fitted)).toBeLessThanOrEqual(width - 14)
      expect(fitted.file).toMatch(/\.tsx$/)
    }
    const url = `/api/${'products/'.repeat(9)}[id]`
    for (const kind of ['route', 'endpoint'] as const) {
      const fitted = fitHead(headOf(node({ kind, label: url, badges: ['GET'] }), []), 'route.ts', width)
      expect(pixels(fitted)).toBeLessThanOrEqual(width - 14)
      expect(textOf(fitted.head)).toMatch(/^(GET )?\/api\/pro.*[^"]…$/)
      expect(fitted.file).toBe('route.ts')
    }
  })

  it('stay as they are when they fit', () => {
    const head = headOf(node({ kind: 'route', label: '/about' }), [])
    expect(fitHead(head, 'page.tsx', width)).toEqual({ head, file: 'page.tsx' })
  })

  it('end with one mark, and keep the extension of a file', () => {
    const parts = headOf(node({ kind: 'endpoint', label: '/api/products/[id]', badges: ['GET'] }), [])
    expect(textOf(shortenParts(parts, 14))).toBe('GET /api/prod…')
    expect(shortenName('product-recommendations.test.tsx', 16)).toBe('product-rec….tsx')
  })
})
