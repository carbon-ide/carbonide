/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { BriefSnapshot } from '../../../shared/ipc'
import type { Graph } from '../../../shared/graph'
import { buildBoard, nextCard, type Board, type BoardInput, type Card, type FolderCard } from './board'
import { briefOf, briefText, projectFiles, touchedFiles, withChanged } from './files'
import { MAX_FILE_CARDS, placeOfFiles, scopeOfFile, WHOLE_PROJECT } from './folders'
import { textOf } from './heads'
import { fileNode, largeGraph, link, moduleNode, smallGraph } from './map.fixtures'

function board(graph: Graph, change: Partial<BoardInput> = {}, changed: string[] = []): Board {
  return buildBoard({
    project: withChanged(projectFiles(graph), changed),
    changed: new Set(changed),
    scope: WHOLE_PROJECT,
    filter: 'all',
    openHeights: new Map(),
    saved: {},
    ...change
  })
}

const ids = ({ cards }: Board): string[] => cards.map(({ id }) => id).sort()
const folder = ({ cards }: Board, id: string): FolderCard => cards.find((card) => card.id === id) as FolderCard

function overlaps(cards: Card[]): string[] {
  return cards.flatMap((a, index) =>
    cards.slice(index + 1).flatMap((b) => {
      const apart =
        a.position.x + a.size.width <= b.position.x ||
        b.position.x + b.size.width <= a.position.x ||
        a.position.y + a.size.height <= b.position.y ||
        b.position.y + b.size.height <= a.position.y
      return apart ? [] : [`${a.id} and ${b.id}`]
    })
  )
}

describe('the files of a project', () => {
  it('have one card each, in the group of their place in the app', () => {
    const { files } = projectFiles(smallGraph())
    expect([...files.values()].map(({ path, group, head }) => `${group} ${textOf(head)} ${path}`)).toEqual([
      'pages Layout app/layout.tsx',
      'pages /about app/about/page.tsx',
      'pages / app/page.tsx',
      'api GET /api/hello app/api/hello/route.ts',
      'shared Button({ label }) components/Button.tsx',
      'shared greet(name) lib/greet.ts',
      'before middleware middleware.ts'
    ])
  })

  it('keep their head when a function without a symbol name has the name of the file', () => {
    const graph = smallGraph()
    graph.nodes.push(
      fileNode('fn:lib/greet.ts::Greet:0', 'function', 'lib/greet.ts', 'Greet', {
        parent: 'file:lib/greet.ts',
        snippet: 'export default memo(() => null)'
      }),
      moduleNode('components/Card.tsx'),
      fileNode('fn:components/Card.tsx::Card:0', 'function', 'components/Card.tsx', 'Card', {
        parent: 'file:components/Card.tsx',
        snippet: 'Card = memo((props) => null)'
      })
    )
    const { files } = projectFiles(graph)
    expect(textOf(files.get('lib/greet.ts')!.head)).toBe('greet(name)')
    expect(files.get('components/Card.tsx')?.head).toEqual([{ text: 'Card', tone: 'plain' }])
  })

  it('are all there for the example project, also with what they use', () => {
    // The tests run from the root of the repository.
    const graph = JSON.parse(readFileSync(join(process.cwd(), 'fixtures/mini-next.graph.json'), 'utf8')) as Graph
    const project = projectFiles(graph)
    expect(project.files.get('app/page.tsx')?.group).toBe('pages')
    expect(project.usedBy.get('lib/greet.ts')).toContain('app/page.tsx')
    expect(project.wrappedBy.get('app/page.tsx')).toEqual(['app/layout.tsx'])
  })

  it('stay the same when the graph has links between pages', () => {
    const graph = smallGraph()
    const before = projectFiles(graph)
    const shown = board(graph)
    graph.edges.push({
      ...link('route:/', 'route:/about', 'opens'),
      label: 'About',
      link: { kind: 'link', automatic: false, labelFrom: 'code', file: 'app/page.tsx', line: 3 }
    })
    expect(projectFiles(graph)).toEqual(before)
    expect(board(graph)).toEqual(shown)
  })

  it('have the brief of any of their nodes, else their comment, else say that there is none', () => {
    const project = projectFiles(smallGraph())
    const briefs: BriefSnapshot = {
      root: '/work',
      hostId: 'host',
      settled: true,
      briefs: {
        'file:app/page.tsx': { status: 'stale', line: 'Greets the visitor' },
        'route:/': { status: 'missing', line: null }
      },
      marks: ['file:app/page.tsx', 'route:/'],
      revision: 1,
      notices: []
    }
    const brief = (path: string) => briefOf(project.files.get(path)!, briefs)
    expect(brief('app/page.tsx')).toEqual({ text: 'Greets the visitor', mark: 'stale' })
    expect(brief('components/Button.tsx')).toEqual({ text: 'The one button we use', mark: null })
    expect(brief('lib/greet.ts')).toEqual({ text: null, mark: 'missing' })
    expect(briefText(brief('app/page.tsx'), true)).toBe('Greets the visitor')
    expect(briefText(brief('lib/greet.ts'), true)).toBe('No brief yet')
    expect(briefText(brief('lib/greet.ts'), false)).toBe('')
  })
})

describe('the map of a small project', () => {
  it('stands in groups, with the changed file first and nothing on top of each other', () => {
    const shown = board(smallGraph(), { openHeights: new Map([['lib/greet.ts', 250]]) }, ['lib/greet.ts'])
    expect(shown.labels.map(({ group }) => group)).toEqual(['pages', 'api', 'before', 'shared'])
    expect(overlaps(shown.cards)).toEqual([])
    const at = (id: string): Card => shown.cards.find((card) => card.id === id)!
    expect(at('lib/greet.ts').position.y).toBeLessThan(at('components/Button.tsx').position.y)
    expect(at('lib/greet.ts').size).toEqual({ width: 376, height: 250 })
    expect(at('app/page.tsx').position.x).toBeLessThan(at('app/api/hello/route.ts').position.x)
  })

  it('marks the links to the files of the change', () => {
    const { links } = board(smallGraph(), {}, ['lib/greet.ts'])
    expect(links.map(({ from, to, toChange }) => [from, to, toChange])).toEqual([
      ['app/page.tsx', 'lib/greet.ts', true],
      ['app/page.tsx', 'components/Button.tsx', false],
      ['app/api/hello/route.ts', 'lib/greet.ts', true]
    ])
  })

  it('has a card for a new file that the graph does not know yet', () => {
    const shown = board(smallGraph(), {}, ['lib/new.ts'])
    expect(shown.labels.at(-1)?.group).toBe('new')
    expect(ids(shown)).toContain('lib/new.ts')
  })

  it('puts a card where the user left it', () => {
    const shown = board(smallGraph(), { saved: { files: { 'lib/greet.ts': [5, 7] } } })
    expect(shown.canvas).toBe('files')
    expect(shown.cards.filter(({ moved }) => moved)).toMatchObject([{ id: 'lib/greet.ts', position: { x: 5, y: 7 } }])
  })

  it('keeps many cards of one group apart', () => {
    const paths = Array.from({ length: MAX_FILE_CARDS }, (_, index) => `lib/file${index}.ts`)
    expect(overlaps(board({ nodes: paths.map((path) => moduleNode(path)), edges: [], groups: [] }).cards)).toEqual([])
  })
})

describe('This change', () => {
  it('keeps the changed files, what uses them and what they use', () => {
    const graph = smallGraph()
    graph.nodes.push(moduleNode('lib/words.ts'), moduleNode('lib/letters.ts'))
    graph.edges.push(link('file:lib/greet.ts', 'file:lib/words.ts'), link('file:lib/words.ts', 'file:lib/letters.ts'))
    const kept = ['app/api/hello/route.ts', 'app/page.tsx', 'lib/greet.ts', 'lib/words.ts']
    expect([...touchedFiles(projectFiles(graph), ['lib/greet.ts'])].sort()).toEqual(kept)
    const shown = board(graph, { filter: 'change' }, ['lib/greet.ts'])
    expect(ids(shown)).toEqual(kept)
    expect(shown.canvas).toBeNull()
  })

  it('shows the files themselves when only a few of a large project are left', () => {
    const graph = largeGraph(['app/shop', 'lib/db'], 40)
    expect(ids(board(graph, { filter: 'change' }, ['app/shop/file3.ts']))).toEqual(['app/shop/file3.ts', 'lib/db/file0.ts'])
  })
})

describe('the map of a large project', () => {
  const graph = largeGraph(['app/shop', 'components/cart', 'lib/orders/deep'], 30)

  it('has a card for each folder, with the number of its files and the changed ones first', () => {
    const shown = board(graph, {}, ['lib/orders/deep/file7.ts'])
    expect(ids(shown)).toEqual(['app/shop', 'components/cart', 'lib/orders'])
    const orders = folder(shown, 'lib/orders')
    expect(orders.folder.paths).toHaveLength(30)
    // The file that most others use comes next.
    expect(orders.first.map(({ path }) => path).slice(0, 2)).toEqual(['lib/orders/deep/file7.ts', 'lib/orders/deep/file0.ts'])
    expect([...orders.changed]).toEqual(['lib/orders/deep/file7.ts'])
    expect(overlaps(shown.cards)).toEqual([])
    expect(shown.canvas).toBe('folders')
  })

  it('counts the links that one between folders stands for', () => {
    const { links } = board(graph, {}, ['components/cart/file0.ts'])
    expect(links.map(({ from, to, count, toChange }) => [from, to, count, toChange])).toEqual([
      ['app/shop', 'components/cart', 30, true],
      ['components/cart', 'lib/orders', 30, false]
    ])
  })

  it('shows the files of an opened folder', () => {
    const shown = board(graph, { scope: { folder: 'app/shop', direct: false } })
    expect(shown.cards).toHaveLength(30)
    expect(shown.canvas).toBe('files:app/shop')
    expect(shown.cards.every(({ type }) => type === 'file')).toBe(true)
  })

  it('has a card of its own for the files next to the folders', () => {
    const mixed = largeGraph(['app', 'app/shop', 'src/lib/db', 'src/lib'], 20)
    mixed.nodes.push(moduleNode('next.config.ts'), moduleNode('hooks/useUser.ts'))
    const shown = board(mixed)
    expect(ids(shown)).toEqual(['/*', 'app/*', 'app/shop', 'hooks', 'src/lib/*', 'src/lib/db'])
    const total = shown.cards.reduce((sum, card) => sum + (card as FolderCard).folder.paths.length, 0)
    expect(total).toBe(82)
    expect(board(mixed, { scope: { folder: 'app', direct: true } }).cards).toHaveLength(20)
  })

  it('has folder cards also when no folder is inside another', () => {
    const flat = largeGraph(['app', 'lib'], 40)
    expect(ids(board(flat))).toEqual(['app', 'lib'])
    expect(board(flat, { scope: { folder: 'app', direct: false } }).cards).toHaveLength(40)
    expect(scopeOfFile(flat.nodes.map(({ file }) => file!), 'lib/file3.ts')).toEqual({ folder: 'lib', direct: false })
  })

  it('goes on with folders inside a folder that is still too large', () => {
    const deep = largeGraph(['app/shop/cart', 'app/shop/pay', 'lib/db'], 40)
    expect(ids(board(deep))).toEqual(['app/shop', 'lib/db'])
    expect(ids(board(deep, { scope: { folder: 'app/shop', direct: false } }))).toEqual(['app/shop/cart', 'app/shop/pay'])
    const paths = deep.nodes.map(({ file }) => file!)
    expect(scopeOfFile(paths, 'app/shop/pay/file3.ts')).toEqual({ folder: 'app/shop/pay', direct: false })
    expect(scopeOfFile(paths, 'not/there.ts')).toEqual(WHOLE_PROJECT)
  })

  it('reveals files at the deepest level that has a card for each of them', () => {
    const paths = largeGraph(['app/shop/cart', 'app/shop/pay', 'lib/db'], 40).nodes.map(({ file }) => file!)
    const [cart, pay, db] = ['app/shop/cart/file1.ts', 'app/shop/pay/file2.ts', 'lib/db/file3.ts'] as const
    const cartToo = 'app/shop/cart/file9.ts'
    expect(placeOfFiles(paths, [cart, cartToo])).toEqual({
      scope: { folder: 'app/shop/cart', direct: false },
      cards: [cart, cartToo]
    })
    expect(placeOfFiles(paths, [pay, cart, 'package.json'])).toEqual({
      scope: { folder: 'app/shop', direct: false },
      cards: ['app/shop/cart', 'app/shop/pay']
    })
    expect(placeOfFiles(paths, [cart, db])).toEqual({ scope: WHOLE_PROJECT, cards: ['app/shop', 'lib/db'] })
    expect(placeOfFiles(paths, ['package.json'])).toEqual({ scope: WHOLE_PROJECT, cards: [] })
    // In a small project, each file has its own card from the start.
    expect(placeOfFiles([cart, db], [cart, db])).toEqual({ scope: WHOLE_PROJECT, cards: [cart, db] })
  })

  it('is laid out quickly for 2,000 files', () => {
    const names = Array.from({ length: 40 }, (_, index) => `area${index % 8}/part${index}`)
    const huge = projectFiles(largeGraph(names, 50))
    const started = performance.now()
    const shown = buildBoard({
      project: huge,
      changed: new Set(),
      scope: WHOLE_PROJECT,
      filter: 'all',
      openHeights: new Map(),
      saved: {}
    })
    // Far above what it takes, so only a cost that grows with the square of the files fails here.
    expect(performance.now() - started).toBeLessThan(500)
    expect(shown.cards).toHaveLength(40)
    expect(overlaps(shown.cards)).toEqual([])
  })
})

describe('the arrow keys', () => {
  it('lead to the closest card in their direction', () => {
    const { cards } = board(smallGraph())
    expect(nextCard(cards, 'app/layout.tsx', 'down')).toBe('app/about/page.tsx')
    expect(nextCard(cards, 'app/about/page.tsx', 'up')).toBe('app/layout.tsx')
    expect(nextCard(cards, 'app/layout.tsx', 'right')).toBe('app/api/hello/route.ts')
    expect(nextCard(cards, 'app/layout.tsx', 'left')).toBeNull()
  })
})
