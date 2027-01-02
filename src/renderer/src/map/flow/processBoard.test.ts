import { describe, expect, it } from 'vitest'
import { assemble } from '../../../../host/compilers/next/assemble'
import type { Graph, GraphNode } from '../../../../shared/graph'
import { fileNode, moduleNode } from '../map.fixtures'
import { codeNode, flowGraph, SHOP_DATA, shopCode, uses } from './flow.fixtures'
import { buildInside, type PartBoard } from './processBoard'
import { codeIndex, readableName } from './processes'

const SHOP = 'route:/shop'
const SAVE = 'fn:components/Panel.tsx::saveOrder:0'

function graphWith(nodes: GraphNode[]): Graph {
  const graph = flowGraph(['/shop'])
  return { ...graph, nodes: [...graph.nodes, ...nodes] }
}

function boardOf(graph: Graph, id: string): PartBoard {
  const board = buildInside(codeIndex(graph), id)
  expect(board).not.toBeNull()
  return board!
}

const cardsOf = ({ cards }: PartBoard): string[] =>
  cards.map(({ part }) => [part.name, part.detail, part.size].filter(Boolean).join(' | '))
const idOf = ({ cards }: PartBoard, name: string): string => cards.find(({ part, isOpen }) => !isOpen && part.name === name)!.id
function linesOf({ cards, lines }: PartBoard): string[] {
  const nameOf = (id: string): string => cards.find((card) => card.id === id)?.part.name ?? id
  return lines.map(({ from, to, label }) => `${nameOf(from)} > ${nameOf(to)}${label ? ` (${label.text})` : ''}`).sort()
}

/** Every map below an id, each one once. */
function everything(graph: Graph, from: string): Record<string, PartBoard> {
  const index = codeIndex(graph)
  const found: Record<string, PartBoard> = {}
  const waiting = [from]
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    const board = found[id] ? null : buildInside(index, id)
    if (board) {
      found[id] = board
      waiting.push(...board.cards.map((card) => card.id))
    }
  }
  return found
}

describe('what makes a page work', () => {
  it('shows processes, then steps, then functions', () => {
    const graph = graphWith(shopCode())
    const page = boardOf(graph, SHOP)
    expect(cardsOf(page)).toEqual([
      '/shop | Open page.tsx',
      'Save order | Screen → Server | 2 steps',
      'Mail | Background',
      'Log | Background',
      'Smaller parts | Screen | 1 part'
    ])
    expect(linesOf(page)).toEqual([
      '/shop > Save order',
      '/shop > Smaller parts',
      'Log > Mail (leaves a job)',
      'Mail > Log (leaves a job)',
      'Save order > Mail (leaves a job)'
    ])
    const process = boardOf(graph, idOf(page, 'Save order'))
    expect(cardsOf(process)).toEqual([
      'Save order | Open Panel.tsx',
      'Save order | Screen · Panel.tsx',
      'POST /api/shop | Server · route.ts | 2 functions',
      'Mail | Background'
    ])
    const step = boardOf(graph, idOf(process, 'POST /api/shop'))
    expect(cardsOf(step)).toEqual(['POST | route.ts', 'store | store.ts'])
  })

  it('gives the same maps when the code is read in another order', () => {
    const nodes = shopCode()
    const graphOf = (own: GraphNode[]): Graph => ({ ...graphWith(own), data: SHOP_DATA })
    const expected = everything(graphOf(nodes), SHOP)
    expect(Object.keys(expected).length).toBeGreaterThan(3)
    for (let turn = 1; turn < nodes.length; turn += 1) {
      const turned = [...nodes.slice(turn), ...nodes.slice(0, turn)]
      expect(everything(graphOf(turned), SHOP)).toEqual(expected)
      expect(everything(graphOf(turned.reverse()), SHOP)).toEqual(expected)
    }
  })

  it('takes written names without changing what belongs together', () => {
    const graph = graphWith(shopCode())
    const named: Graph = {
      ...graph,
      processNames: { processes: { [SAVE]: { name: 'Checkout', text: 'Saves the order' } }, steps: { [SAVE]: { name: 'Send it', text: '' } } }
    }
    const before = boardOf(graph, SHOP)
    const after = boardOf(named, SHOP)
    // A name can make a card taller, but every card keeps its column and its order.
    const placesOf = ({ cards }: PartBoard): unknown[] => cards.map(({ id, position }) => [id, position.x])
    const waysOf = ({ lines }: PartBoard): unknown[] => lines.map(({ from, to }) => [from, to])
    expect(placesOf(after)).toEqual(placesOf(before))
    expect(waysOf(after)).toEqual(waysOf(before))
    expect(after.cards[1]!.part).toMatchObject({ name: 'Checkout', text: 'Saves the order', briefId: null })
    expect(cardsOf(boardOf(named, idOf(after, 'Checkout')))).toContain('Send it | Screen · Panel.tsx')
  })

  it('leaves out code that is used everywhere', () => {
    const nodes = [
      ...shopCode(),
      codeNode('components/Button.tsx', 'Button'),
      ...['a', 'b', 'c', 'd', 'e'].map((name) => codeNode(`lib/${name}.tsx`, name, [uses('shows', 'Button', 'components/Button.tsx')]))
    ]
    nodes[1]!.code!.uses.push(uses('shows', 'Button', 'components/Button.tsx'))
    expect(Object.values(everything(graphWith(nodes), SHOP)).flatMap(cardsOf).join()).not.toContain('Button')
  })

  it('makes one process of what two others need', () => {
    const inPanel = { exported: false, parent: 'fn:components/Panel.tsx::Panel:0' }
    const reload = uses('calls', 'reload', 'lib/reload.ts')
    const board = boardOf(
      graphWith([
        ...shopCode().slice(0, 1),
        codeNode('components/Panel.tsx', 'Panel'),
        codeNode('components/Panel.tsx', 'add', [uses('requests', 'POST', 'app/api/shop/route.ts'), reload], inPanel),
        codeNode('components/Panel.tsx', 'remove', [uses('requests', 'DELETE', 'app/api/shop/route.ts'), reload], inPanel),
        codeNode('lib/reload.ts', 'reload', [uses('requests', 'GET', 'app/api/shop/route.ts')]),
        ...['GET', 'POST', 'DELETE'].map((name) => codeNode('app/api/shop/route.ts', name))
      ]),
      SHOP
    )
    expect(linesOf(board)).toEqual(['/shop > Add', '/shop > Remove', 'Add > Reload', 'Remove > Reload'])
  })

  it('shows a server action as a step on the server', () => {
    const inForm = { exported: false, parent: 'fn:components/Form.tsx::Form:0' }
    const action = codeNode('lib/actions.ts', 'createBike', [uses('calls', 'saveBike', 'lib/actions.ts')])
    action.code!.serverAction = true
    const graph = graphWith([
      codeNode('app/shop/page.tsx', 'ShopPage', [uses('shows', 'Form', 'components/Form.tsx')]),
      codeNode('components/Form.tsx', 'Form', [uses('passes', 'submit', 'components/Form.tsx')]),
      codeNode('components/Form.tsx', 'submit', [uses('calls', 'createBike', 'lib/actions.ts')], inForm),
      action,
      codeNode('lib/actions.ts', 'saveBike', [], { exported: false })
    ])
    const page = boardOf(graph, SHOP)
    expect(cardsOf(page)).toEqual(['/shop | Open page.tsx', 'Submit | Screen → Server | 2 steps'])
    expect(cardsOf(boardOf(graph, idOf(page, 'Submit'))).slice(1)).toEqual([
      'Submit | Screen · Form.tsx',
      'Create bike | Server · actions.ts | 2 functions'
    ])
  })

  it('shows what a server page loads on the server, also when the page shows several components', () => {
    const graphOf = (badge: string): Graph => {
      const graph = graphWith([
        codeNode('app/shop/page.tsx', 'ShopPage', [
          uses('calls', 'loadStats', 'lib/stats.ts'),
          uses('shows', 'Stats', 'components/Stats.tsx'),
          uses('shows', 'Rides', 'components/Rides.tsx')
        ]),
        codeNode('lib/stats.ts', 'loadStats'),
        codeNode('components/Stats.tsx', 'Stats'),
        codeNode('components/Rides.tsx', 'Rides')
      ])
      return { ...graph, nodes: graph.nodes.map((node) => (node.id === SHOP ? { ...node, badges: [badge] } : node)) }
    }
    expect(cardsOf(boardOf(graphOf('server'), SHOP))).toEqual(['/shop | Open page.tsx', 'Load stats | Server', 'Smaller parts | Screen | 2 parts'])
    expect(cardsOf(boardOf(graphOf('client'), SHOP))).toEqual(['/shop | Open page.tsx', 'Smaller parts | Screen | 3 parts'])
  })

  it('leaves out helpers that are used everywhere on a server page with several components', () => {
    const graph = graphWith([
      codeNode('app/shop/page.tsx', 'ShopPage', [
        uses('calls', 'loadStats', 'lib/stats.ts'),
        uses('calls', 'formatDate', 'lib/date.ts'),
        uses('shows', 'Stats', 'components/Stats.tsx'),
        uses('shows', 'Rides', 'components/Rides.tsx')
      ]),
      codeNode('lib/stats.ts', 'loadStats'),
      codeNode('lib/date.ts', 'formatDate'),
      codeNode('components/Stats.tsx', 'Stats'),
      codeNode('components/Rides.tsx', 'Rides'),
      ...['a', 'b', 'c', 'd', 'e'].map((name) => codeNode(`lib/${name}.ts`, name, [uses('calls', 'formatDate', 'lib/date.ts')]))
    ])
    const nodes = graph.nodes.map((node) => (node.id === SHOP ? { ...node, badges: ['server'] } : node))
    expect(cardsOf(boardOf({ ...graph, nodes }, SHOP))).toEqual(['/shop | Open page.tsx', 'Load stats | Server', 'Smaller parts | Screen | 2 parts'])
  })

  it('keeps what a page in the `pages` folder calls and passes on the screen', () => {
    const file = 'pages/shop.tsx'
    const api = 'app/api/shop/route.ts'
    const graph = graphWith([
      codeNode(file, 'ShopPage', [uses('passes', 'save', file), uses('calls', 'useShop', 'lib/useShop.ts'), uses('shows', 'Form', 'components/Form.tsx')]),
      codeNode(file, 'save', [uses('requests', 'POST', api)], { exported: false, parent: `fn:${file}::ShopPage:0` }),
      codeNode('lib/useShop.ts', 'useShop', [uses('requests', 'GET', api)]),
      codeNode('components/Form.tsx', 'Form'),
      codeNode(api, 'GET'),
      codeNode(api, 'POST')
    ])
    const nodes = graph.nodes.map((node) => (node.id === SHOP ? { ...node, file, badges: ['server'] } : node))
    const cards = cardsOf(boardOf({ ...graph, nodes }, SHOP))
    expect(cards).toContain('Save | Screen → Server | 2 steps')
    expect(cards).toContain('Use shop | Screen → Server | 2 steps')
  })

  it('keeps what a page with one component runs in the browser on the screen, and what it asks for on the server', () => {
    const api = 'app/api/shop/route.ts'
    const cardsFor = (file: string, badge: string): string[] => {
      const graph = graphWith([
        codeNode(file, 'ShopPage', [
          uses('calls', 'useShop', 'lib/useShop.ts'),
          uses('requests', 'POST', api),
          uses('shows', 'Form', 'components/Form.tsx')
        ]),
        codeNode('lib/useShop.ts', 'useShop', [uses('requests', 'GET', api)]),
        codeNode('components/Form.tsx', 'Form'),
        codeNode(api, 'GET'),
        codeNode(api, 'POST')
      ])
      const nodes = graph.nodes.map((node) => (node.id === SHOP ? { ...node, file, badges: [badge] } : node))
      return cardsOf(boardOf({ ...graph, nodes }, SHOP))
    }
    for (const cards of [cardsFor('pages/shop.tsx', 'server'), cardsFor('app/shop/page.tsx', 'client')]) {
      expect(cards).toContain('Use shop | Screen → Server | 2 steps')
      expect(cards.find((card) => card.startsWith('POST'))).toMatch(/\| Server/)
    }
  })

  it('puts what a component below a server page calls where that component runs', () => {
    const api = 'app/api/shop/route.ts'
    const cardsFor = (badge: string, ...others: string[]): string[] => {
      const graph = graphWith([
        codeNode('app/shop/page.tsx', 'ShopPage', [uses('calls', 'loadShop', 'lib/shop.ts'), uses('shows', 'View', 'components/View.tsx')]),
        moduleNode('components/View.tsx', { badges: [badge] }),
        codeNode('components/View.tsx', 'View', [uses('shows', 'Frame', 'components/Frame.tsx')]),
        // Without a mark of its own, a component runs where the one above it does.
        moduleNode('components/Frame.tsx', { badges: ['server'] }),
        codeNode('components/Frame.tsx', 'Frame', [
          uses('calls', 'readBikes', 'lib/bikes.ts'),
          ...['Table', ...others].map((name) => uses('shows', name, `components/${name}.tsx`))
        ]),
        ...['Table', ...others].map((name) => codeNode(`components/${name}.tsx`, name)),
        codeNode('lib/shop.ts', 'loadShop'),
        codeNode('lib/bikes.ts', 'readBikes', [uses('requests', 'GET', api)]),
        codeNode(api, 'GET')
      ])
      const nodes = graph.nodes.map((node) => (node.id === SHOP ? { ...node, badges: ['server'] } : node))
      return cardsOf(boardOf({ ...graph, nodes }, SHOP))
    }
    expect(cardsFor('client')).toContain('Read bikes | Screen → Server | 2 steps')
    expect(cardsFor('client')).toContain('Load shop | Server')
    expect(cardsFor('server')).toContain('Read bikes | Server | 2 steps')
    // With two components below it, `Frame` is the screen itself.
    expect(cardsFor('client', 'Filter')).toContain('Read bikes | Screen → Server | 2 steps')
    expect(cardsFor('server', 'Filter')).toContain('Read bikes | Server | 2 steps')
  })

  it('shows what `getServerSideProps` loads on the server, also when the page shows several components', () => {
    const file = 'pages/shop.tsx'
    const graph = graphWith([
      codeNode(file, 'getServerSideProps', [uses('calls', 'loadBikes', 'lib/bikes.ts')]),
      codeNode(file, 'ShopPage', [
        uses('calls', 'useTitle', 'lib/title.ts'),
        uses('shows', 'Stats', 'components/Stats.tsx'),
        uses('shows', 'BikeList', 'components/BikeList.tsx')
      ]),
      codeNode('lib/bikes.ts', 'loadBikes'),
      codeNode('lib/title.ts', 'useTitle'),
      codeNode('components/Stats.tsx', 'Stats'),
      codeNode('components/BikeList.tsx', 'BikeList')
    ])
    const nodes = graph.nodes.map((node) => (node.id === SHOP ? { ...node, file, badges: ['server'] } : node))
    const cards = cardsOf(boardOf({ ...graph, nodes }, SHOP))
    expect(cards).toContain('Load bikes | Server')
    expect(cards).toContain('Smaller parts | Screen | 3 parts')
  })

  it('tells the server part of a page from its browser part, also when they share a helper', () => {
    const file = 'pages/shop.tsx'
    const isActive = uses('calls', 'isActive', 'lib/isActive.ts')
    const graph = graphWith([
      codeNode(file, 'getServerSideProps', [uses('calls', 'loadBikes', 'lib/bikes.ts')]),
      codeNode(file, 'ShopPage', [uses('calls', 'useBikeSearch', 'lib/search.ts'), uses('shows', 'BikeList', 'components/BikeList.tsx')]),
      codeNode('lib/bikes.ts', 'loadBikes', [isActive]),
      codeNode('lib/search.ts', 'useBikeSearch', [isActive]),
      codeNode('lib/isActive.ts', 'isActive'),
      codeNode('components/BikeList.tsx', 'BikeList')
    ])
    const nodes = graph.nodes.map((node) => (node.id === SHOP ? { ...node, file, badges: ['server'] } : node))
    const own = { ...graph, nodes }
    const page = boardOf(own, SHOP)
    // No arrow, because the screen asks the server for nothing here.
    expect(cardsOf(page)).toContain('Load bikes | Screen and Server | 2 steps')
    const cards = cardsOf(boardOf(own, idOf(page, 'Load bikes'))).join()
    expect(cards).toContain('Load bikes | Server')
    expect(cards).toContain('Use bike search | Screen')
  })

  it('keeps what two loads of a server page share on the server', () => {
    const query = uses('calls', 'query', 'lib/query.ts')
    const graph = graphWith([
      codeNode('app/shop/page.tsx', 'ShopPage', [
        uses('calls', 'loadBikes', 'lib/bikes.ts'),
        uses('calls', 'loadStats', 'lib/stats.ts'),
        uses('shows', 'Form', 'components/Form.tsx')
      ]),
      codeNode('lib/bikes.ts', 'loadBikes', [query]),
      codeNode('lib/stats.ts', 'loadStats', [query]),
      codeNode('lib/query.ts', 'query'),
      codeNode('components/Form.tsx', 'Form')
    ])
    graph.data = { ...SHOP_DATA, uses: [{ from: 'fn:lib/query.ts::query:0', model: 'Order', kind: 'reads', line: 4 }] }
    const nodes = graph.nodes.map((node) => (node.id === SHOP ? { ...node, badges: ['server'] } : node))
    expect(cardsOf(boardOf({ ...graph, nodes }, SHOP))).toContain('Query | Server | 3 steps')
  })

  it('keeps what the screen itself calls on the screen, also when two loads of a server page share it', () => {
    const listBikes = uses('calls', 'listBikes', 'lib/list.ts')
    const graph = graphWith([
      codeNode('app/shop/page.tsx', 'ShopPage', [
        uses('calls', 'loadBikes', 'lib/bikes.ts'),
        uses('calls', 'loadStats', 'lib/stats.ts'),
        uses('shows', 'BikesView', 'components/BikesView.tsx')
      ]),
      moduleNode('components/BikesView.tsx', { badges: ['client'] }),
      codeNode('components/BikesView.tsx', 'BikesView', [listBikes]),
      codeNode('lib/bikes.ts', 'loadBikes', [listBikes]),
      codeNode('lib/stats.ts', 'loadStats', [listBikes]),
      codeNode('lib/list.ts', 'listBikes')
    ])
    graph.data = { ...SHOP_DATA, uses: [{ from: 'fn:lib/list.ts::listBikes:0', model: 'Order', kind: 'reads', line: 4 }] }
    const nodes = graph.nodes.map((node) => (node.id === SHOP ? { ...node, badges: ['server'] } : node))
    const own = { ...graph, nodes }
    const cards = cardsOf(boardOf(own, idOf(boardOf(own, SHOP), 'List bikes'))).join()
    expect(cards).toContain('List bikes | Screen')
    expect(cards).toContain('Load bikes | Server')
    expect(cards).toContain('Load stats | Server')
  })

  it('keeps a function written inside a server page on the server when two others inside it share it', () => {
    const cardsFor = (file: string, owner: string): string[] => {
      const inside = { exported: false, parent: `fn:${file}::${owner}:0` }
      const listBikes = uses('calls', 'listBikes', file)
      const graph = graphWith([
        codeNode(file, owner, [uses('calls', 'countFree', file), uses('calls', 'findLate', file)]),
        ...(owner === 'ShopPage' ? [] : [codeNode(file, 'ShopPage')]),
        codeNode(file, 'listBikes', [], inside),
        codeNode(file, 'countFree', [listBikes], inside),
        codeNode(file, 'findLate', [listBikes], inside)
      ])
      graph.data = { ...SHOP_DATA, uses: [{ from: `fn:${file}::listBikes:0`, model: 'Order', kind: 'reads', line: 4 }] }
      const nodes = graph.nodes.map((node) => (node.id === SHOP ? { ...node, file, badges: ['server'] } : node))
      return cardsOf(boardOf({ ...graph, nodes }, SHOP))
    }
    expect(cardsFor('app/shop/page.tsx', 'ShopPage')).toContain('List bikes | Server | 3 steps')
    expect(cardsFor('pages/shop.tsx', 'getServerSideProps')).toContain('List bikes | Server | 3 steps')
  })

  it('keeps an endpoint that the screen itself asks on the server, also when it shares a check with a function of the screen', () => {
    const api = 'app/api/shop/route.ts'
    const validate = uses('calls', 'validateOrder', 'lib/validate.ts')
    const graph = graphWith([
      codeNode('app/shop/page.tsx', 'ShopPage', [uses('shows', 'Form', 'components/Form.tsx')]),
      codeNode('components/Form.tsx', 'Form', [uses('requests', 'POST', api), uses('passes', 'submit', 'components/Form.tsx')]),
      codeNode('components/Form.tsx', 'submit', [validate], { exported: false, parent: 'fn:components/Form.tsx::Form:0' }),
      codeNode(api, 'POST', [validate]),
      codeNode('lib/validate.ts', 'validateOrder')
    ])
    const [, process] = boardOf(graph, SHOP).cards
    const cards = cardsOf(boardOf(graph, process!.id)).join()
    expect(cards).toContain('POST | Server')
    expect(cards).toContain('Submit | Screen')
  })

  it('keeps what a server load and a function of the browser share on the screen', () => {
    const listBikes = uses('calls', 'listBikes', 'lib/list.ts')
    const view = 'components/View.tsx'
    const graph = graphWith([
      codeNode('app/shop/page.tsx', 'ShopPage', [uses('calls', 'loadBikes', 'lib/bikes.ts'), uses('shows', 'View', view)]),
      moduleNode(view, { badges: ['client'] }),
      codeNode(view, 'View', [uses('passes', 'refresh', view)]),
      codeNode(view, 'refresh', [listBikes], { exported: false, parent: `fn:${view}::View:0` }),
      codeNode('lib/bikes.ts', 'loadBikes', [listBikes]),
      codeNode('lib/list.ts', 'listBikes')
    ])
    graph.data = { ...SHOP_DATA, uses: [{ from: 'fn:lib/list.ts::listBikes:0', model: 'Order', kind: 'reads', line: 4 }] }
    const nodes = graph.nodes.map((node) => (node.id === SHOP ? { ...node, badges: ['server'] } : node))
    const own = { ...graph, nodes }
    const cards = cardsOf(boardOf(own, idOf(boardOf(own, SHOP), 'List bikes'))).join()
    expect(cards).toContain('List bikes | Screen')
    expect(cards).toContain('Refresh | Screen')
    expect(cards).toContain('Load bikes | Server')
  })

  it('shows the models that the functions of a screen and the screen itself use', () => {
    const graph = graphWith(shopCode())
    const toggle = 'fn:components/Panel.tsx::toggle:0'
    graph.data = {
      ...SHOP_DATA,
      uses: [
        { from: toggle, model: 'Order', kind: 'changes', line: 4 },
        { from: 'fn:components/Panel.tsx::Panel:0', model: 'OrderLine', kind: 'reads', line: 5 }
      ]
    }
    const page = boardOf(graph, SHOP)
    expect(cardsOf(page)).toContain('Toggle | Screen | 1 function')
    expect(linesOf(page)).toContain('/shop > OrderLine (reads)')
    expect(linesOf(boardOf(graph, idOf(page, 'Toggle')))).toEqual(['toggle > Order (changes)'])
    expect(cardsOf(boardOf(graph, `model:${JSON.stringify([SHOP, 'Order'])}`))).toContain('Toggle | /shop · Screen | 1 function')
  })

  it('opens a model that only the screen itself uses, with the page on its map', () => {
    const graph = graphWith(shopCode())
    const todo = { name: 'Todo', file: 'amplify/data/resource.ts', line: 3, doc: null, fields: [] }
    graph.data = { models: [todo], uses: [{ from: 'fn:components/Panel.tsx::Panel:0', model: 'Todo', kind: 'reads', line: 5 }] }
    const page = boardOf(graph, SHOP)
    const model = boardOf(graph, idOf(page, 'Todo'))
    expect(model.areas.map(({ label }) => label)).toEqual(['Only read by · 1'])
    expect(cardsOf(model)).toEqual(['Todo | Open resource.ts', `/shop | Page | ${page.cards.length - 1} parts`])
    expect(idOf(model, '/shop')).toBe(SHOP)
  })

  it('leaves out what the entry of a cloud function hands out, but not what one action asks of another', () => {
    const file = 'amplify/data/handler.ts'
    const inPanel = { exported: false, parent: 'fn:components/Panel.tsx::Panel:0' }
    const graph = graphWith([
      ...shopCode().slice(0, 1),
      codeNode('components/Panel.tsx', 'Panel'),
      codeNode('components/Panel.tsx', 'ping', [uses('requests', 'handler', file)], inPanel),
      codeNode('components/Panel.tsx', 'moveAll', [uses('requests', 'move', file)], inPanel),
      codeNode('components/Panel.tsx', 'reload', [uses('requests', 'list', file)], inPanel),
      codeNode(file, 'handler', [uses('calls', 'move', file), uses('calls', 'list', file)]),
      codeNode(file, 'move', [uses('calls', 'save', file), uses('calls', 'list', file)], { exported: false }),
      codeNode(file, 'list', [], { exported: false }),
      codeNode(file, 'save', [], { exported: false })
    ])
    const page = boardOf(graph, SHOP)
    const functionsOf = (name: string): string[] => cardsOf(boardOf(graph, idOf(page, name))).slice(1)
    expect(functionsOf('Ping')).toEqual(['Ping | Screen · Panel.tsx', 'Data | Server · handler.ts'])
    expect(functionsOf('Move all')).toContain('Move | Server · handler.ts | 3 functions')
  })

  it('shows the jobs that the entry of a cloud function leaves itself, also when a request leads to its helper', () => {
    const file = 'amplify/data/handler.ts'
    const worker = 'amplify/mover/handler.ts'
    const inPanel = { exported: false, parent: 'fn:components/Panel.tsx::Panel:0' }
    const graph = graphWith([
      ...shopCode().slice(0, 1),
      codeNode('components/Panel.tsx', 'Panel'),
      codeNode('components/Panel.tsx', 'move', [uses('requests', 'handler', file), uses('requests', 'respond', file)], inPanel),
      codeNode(file, 'handler', [uses('starts', 'handler', worker), uses('calls', 'respond', file), uses('calls', 'list', file)]),
      codeNode(file, 'respond', [], { exported: false }),
      codeNode(file, 'list', [], { exported: false }),
      codeNode(worker, 'handler')
    ])
    const page = boardOf(graph, SHOP)
    expect(cardsOf(page)).toContain('Mover | Background')
    expect(linesOf(page)).toContain('Move > Mover (leaves a job)')
    expect(Object.values(everything(graph, SHOP)).flatMap(cardsOf).join()).not.toMatch(/\blist\b/i)
  })

  it('leaves out a helper that many files call, also when one request leads to it', () => {
    const shared = 'amplify/shared/http.ts'
    const respond = uses('calls', 'respond', shared)
    const inPanel = { exported: false, parent: 'fn:components/Panel.tsx::Panel:0' }
    const graph = graphWith([
      ...shopCode().slice(0, 1),
      codeNode('components/Panel.tsx', 'Panel'),
      codeNode('components/Panel.tsx', 'move', [uses('requests', 'handler', 'amplify/a/handler.ts'), uses('requests', 'respond', shared)], inPanel),
      codeNode('components/Panel.tsx', 'pay', [uses('requests', 'handler', 'amplify/b/handler.ts')], inPanel),
      codeNode(shared, 'respond'),
      codeNode('lib/charge.ts', 'charge'),
      codeNode('amplify/b/handler.ts', 'handler', [respond, uses('calls', 'charge', 'lib/charge.ts')]),
      ...['a', 'c', 'd', 'e'].map((name) => codeNode(`amplify/${name}/handler.ts`, 'handler', [respond]))
    ])
    const page = boardOf(graph, SHOP)
    const functionsOf = (name: string): string[] => cardsOf(boardOf(graph, idOf(page, name))).slice(1)
    // The handler still shows what it does, without the helper.
    expect(functionsOf('Pay')).toEqual(['Pay | Screen · Panel.tsx', 'B | Server · handler.ts | 2 functions'])
    expect(functionsOf('Move')).toContain('A | Server · handler.ts')
    expect(functionsOf('Move')).toContain('Respond | Server · http.ts')
  })

  it('keeps the work of a cloud function that shares a helper with only one other, also when a request leads to the helper', () => {
    const shared = 'amplify/shared/http.ts'
    const respond = uses('calls', 'respond', shared)
    const inPanel = { exported: false, parent: 'fn:components/Panel.tsx::Panel:0' }
    const graph = graphWith([
      ...shopCode().slice(0, 1),
      codeNode('components/Panel.tsx', 'Panel'),
      codeNode('components/Panel.tsx', 'move', [uses('requests', 'handler', 'amplify/a/handler.ts'), uses('requests', 'respond', shared)], inPanel),
      codeNode('components/Panel.tsx', 'pay', [uses('requests', 'handler', 'amplify/b/handler.ts')], inPanel),
      codeNode(shared, 'respond'),
      codeNode('lib/charge.ts', 'charge'),
      codeNode('amplify/a/handler.ts', 'handler', [respond]),
      codeNode('amplify/b/handler.ts', 'handler', [respond, uses('calls', 'charge', 'lib/charge.ts')])
    ])
    const ofPay = codeIndex(graph).uses.get('fn:amplify/b/handler.ts::handler:0')
    expect(ofPay?.map(({ to }) => to)).toEqual(['fn:amplify/shared/http.ts::respond:0', 'fn:lib/charge.ts::charge:0'])
    expect(cardsOf(boardOf(graph, idOf(boardOf(graph, SHOP), 'Pay'))).join()).toMatch(/B \| Server · handler\.ts \| \d functions/)
  })

  it.each(['requests', 'starts'] as const)('leaves out what a cloud function does for its other actions, also when another one calls the same function (%s)', (kind) => {
    const file = 'amplify/data/handler.ts'
    const worker = 'amplify/mover/handler.ts'
    const moveBike = uses('calls', 'moveBike', 'lib/moveBike.ts')
    const inPanel = { exported: false, parent: 'fn:components/Panel.tsx::Panel:0' }
    const graph = graphWith([
      ...shopCode().slice(0, 1),
      codeNode('components/Panel.tsx', 'Panel'),
      codeNode('components/Panel.tsx', 'move', [{ ...uses(kind, 'moveBike', 'lib/moveBike.ts'), text: 'move' }], inPanel),
      codeNode('components/Panel.tsx', 'remove', [{ ...uses(kind, 'handler', file), text: 'remove' }], inPanel),
      codeNode('components/Panel.tsx', 'plan', [uses('starts', 'handler', worker)], inPanel),
      codeNode(file, 'handler', [moveBike]),
      codeNode(worker, 'handler', [moveBike]),
      codeNode('lib/moveBike.ts', 'moveBike')
    ])
    const page = boardOf(graph, SHOP)
    if (kind === 'requests') {
      expect(cardsOf(boardOf(graph, idOf(page, 'Remove'))).slice(1)).toEqual(['Remove | Screen · Panel.tsx', 'Data | Server · handler.ts'])
    } else {
      expect(cardsOf(page)).toContain('Data | Background')
    }
    expect(codeIndex(graph).uses.get(`fn:${file}::handler:0`)).toBeUndefined()
    expect(codeIndex(graph).uses.get(`fn:${worker}::handler:0`)?.map(({ to }) => to)).toEqual(['fn:lib/moveBike.ts::moveBike:0'])
  })

  it('leaves out what a cloud function does for its other actions, also when its action has another name next to a check of a type', () => {
    const files = {
      'amplify/backend.ts': [
        "import { data, mover } from './resource'",
        'const backend = defineBackend({ data, mover })',
        'backend.addOutput({ custom: { dataName: backend.data.resources.lambda.functionName } })'
      ],
      'amplify/resource.ts': [
        "export const data = defineFunction({ entry: './data.ts' })",
        "export const mover = defineFunction({ entry: './mover.ts' })"
      ],
      'amplify/data.ts': [
        "import { moveBike } from './moveBike'",
        'export const handler = async (event) => {',
        "  if (event.type === 'warmup') return null",
        '  const { action: name, bike } = event',
        '  switch (name) {',
        "    case 'addBike': return client.models.Bike.create(bike)",
        "    case 'moveBike': return moveBike(bike)",
        '  }',
        '}'
      ],
      'amplify/mover.ts': ["import { moveBike } from './moveBike'", 'export const handler = async (event) => moveBike(event.bike)'],
      'amplify/moveBike.ts': ['export async function moveBike(bike) {}'],
      'lib/data.ts': [
        'async function invoke(payload) { return client.send(new InvokeCommand({ FunctionName: outputs.custom.dataName, Payload: payload })) }',
        "export async function add(bike) { return invoke({ action: 'addBike', bike }) }",
        "export async function move(bike) { return invoke({ action: 'moveBike', bike }) }"
      ]
    }
    const sources = Object.entries(files).map(([path, lines]): [string, string] => [path, lines.join('\n')])
    const index = codeIndex(assemble(Object.keys(files), sources, '{}'))
    const ofAdd = index.uses.get('fn:lib/data.ts::add:0')?.map(({ to }) => to)
    expect(ofAdd).toContain('fn:amplify/data.ts::handler:0')
    expect(index.uses.get('fn:amplify/data.ts::handler:0')).toBeUndefined()
    expect(index.uses.get('fn:amplify/mover.ts::handler:0')?.map(({ to }) => to)).toEqual(['fn:amplify/moveBike.ts::moveBike:0'])
  })

  it('shows what an endpoint in pages/api does, and names it by its address', () => {
    const file = 'pages/api/bikes/index.ts'
    const inPanel = { exported: false, parent: 'fn:components/Panel.tsx::Panel:0' }
    const action = codeNode('lib/actions.ts', 'createBike')
    action.code!.serverAction = true
    const graph = graphWith([
      ...shopCode().slice(0, 1),
      codeNode('components/Panel.tsx', 'Panel'),
      codeNode('components/Panel.tsx', 'save', [uses('requests', 'handler', file)], inPanel),
      codeNode('components/Panel.tsx', 'submit', [uses('calls', 'createBike', 'lib/actions.ts')], inPanel),
      fileNode('endpoint:/api/bikes', 'endpoint', file, '/api/bikes'),
      codeNode(file, 'handler', [uses('calls', 'createBike', 'lib/actions.ts'), uses('calls', 'notifyStaff', file)]),
      codeNode(file, 'notifyStaff', [], { exported: false }),
      action
    ])
    const index = codeIndex(graph)
    expect(index.uses.get(`fn:${file}::handler:0`)?.map(({ to }) => to)).toEqual(['fn:lib/actions.ts::createBike:0', `fn:${file}::notifyStaff:0`])
    expect(readableName(index, `fn:${file}::handler:0`)).toBe('/api/bikes')
    expect(readableName(index, `fn:${file}::notifyStaff:0`)).toBe('Notify staff')
    const process = boardOf(graph, idOf(boardOf(graph, SHOP), 'Save'))
    expect(cardsOf(process)).toContain('/api/bikes | Server · index.ts | 2 functions')
  })

  it.each([
    ['an export from there', ["export { default } from '../../components/ShopPage'"]],
    ['an import', ["import ShopPage from '../../components/ShopPage'", 'export default ShopPage']]
  ])('has a map for a page that only passes on a component with %s', (_name, page) => {
    const pageOf = (first: string, show: string): string[] => {
      const files = {
        'app/shop/page.tsx': page,
        'components/ShopPage.tsx': [
          first,
          "import { listBikes, Bikes, Rides } from './bikes'",
          `export default function ShopPage() { const bikes = listBikes(); return ${show} }`
        ],
        'components/bikes.tsx': [
          "export function listBikes() { return fetch('/api/bikes') }",
          'export function Bikes() { return null }',
          'export function Rides() { return null }'
        ],
        'app/api/bikes/route.ts': ['export async function GET() {}']
      }
      const sources = Object.entries(files).map(([path, lines]): [string, string] => [path, lines.join('\n')])
      return cardsOf(boardOf(assemble(Object.keys(files), sources, '{}'), SHOP))
    }
    for (const show of ['<Bikes />', '<><Bikes /><Rides /></>']) {
      expect(pageOf("'use client'", show)).toContain('List bikes | Screen → Server | 2 steps')
      expect(pageOf('', show)).toContain('List bikes | Server | 2 steps')
    }
  })

  it('shows everything that the handler of a wrapped endpoint does, also when it looks at a type', () => {
    const files = {
      'amplify/data/resource.ts': ['const schema = a.schema({ Bike: a.model({ name: a.string() }) })'],
      'app/api/bikes/route.ts': [
        "import { withAuth } from '@/lib/auth'",
        'async function handler(request) {',
        '  const body = await request.json()',
        '  switch (body.type) {',
        "    case 'bike': return client.models.Bike.create(body)",
        '  }',
        '}',
        'export const POST = withAuth(handler)'
      ],
      'app/shop/page.tsx': [
        "'use client'",
        'export default function ShopPage() {',
        "  const save = () => fetch('/api/bikes', { method: 'POST' })",
        '  return <button onClick={save}>Save</button>',
        '}'
      ]
    }
    const sources = Object.entries(files).map(([path, lines]): [string, string] => [path, lines.join('\n')])
    const graph = assemble(Object.keys(files), sources, '{}')
    const save = boardOf(graph, idOf(boardOf(graph, SHOP), 'Save'))
    expect(linesOf(save)).toContain('/api/bikes > Bike (changes)')
  })

  it('shows every call of the open function, also to one that another function calls too', () => {
    const file = 'lib/store.ts'
    const graph = graphWith([
      ...shopCode().filter(({ file: own }) => own !== file),
      codeNode(file, 'store', [uses('calls', 'check', file), uses('calls', 'send', file)]),
      codeNode(file, 'check'),
      codeNode(file, 'send', [uses('calls', 'check', file)])
    ])
    const process = boardOf(graph, idOf(boardOf(graph, SHOP), 'Save order'))
    const post = boardOf(graph, idOf(process, 'POST /api/shop'))
    expect(linesOf(post)).toEqual(['POST > store', 'send > check', 'store > check', 'store > send'])
    const [page, key, lead] = JSON.parse(idOf(post, 'store').slice(5)) as string[]
    const store = boardOf(graph, `step:${JSON.stringify([page, key, lead, `fn:${file}::store:0`])}`)
    expect(linesOf(store)).toEqual(['send > check', 'store > check', 'store > send'])
  })

  it('shows a job that the page or its screen leaves itself in the background', () => {
    const job = uses('starts', 'handler', 'workers/mail/handler.ts')
    const worker = codeNode('workers/mail/handler.ts', 'handler', [uses('starts', 'handler', 'workers/log/handler.ts')])
    const others = [worker, codeNode('workers/log/handler.ts', 'handler')]
    const panel = uses('shows', 'Panel', 'components/Panel.tsx')
    for (const nodes of [
      [codeNode('app/shop/page.tsx', 'ShopPage', [job, panel]), codeNode('components/Panel.tsx', 'Panel')],
      [codeNode('app/shop/page.tsx', 'ShopPage', [panel]), codeNode('components/Panel.tsx', 'Panel', [job])],
      [codeNode('app/shop/page.tsx', 'ShopPage', [job])]
    ]) {
      const graph = graphWith([...nodes, ...others])
      const own = { ...graph, nodes: graph.nodes.map((node) => (node.id === SHOP ? { ...node, badges: ['server'] } : node)) }
      const page = boardOf(own, SHOP)
      expect(cardsOf(page)).toEqual(['/shop | Open page.tsx', 'Mail | Background', 'Log | Background'])
      expect(linesOf(page)).toEqual(['/shop > Mail (leaves a job)', 'Mail > Log (leaves a job)'])
    }
  })

  it('makes a card as tall as its brief, and moves the cards below it down', () => {
    const graph = graphWith(shopCode())
    const long = 'Checks the order, saves it and tells the customer about it by mail. '.repeat(4).trim()
    const before = boardOf(graph, SHOP)
    const after = buildInside(codeIndex(graph), SHOP, { briefs: new Map([[SAVE, long]]), codes: new Map() })!
    expect(after.cards[1]!.lines.text.join(' ')).toBe(long)
    expect(after.cards[1]!.size.height).toBe(after.cards[1]!.lines.height)
    const grown = after.cards[1]!.size.height - before.cards[1]!.size.height
    expect(grown).toBeGreaterThan(0)
    expect(after.cards.at(-1)!.position.y - before.cards.at(-1)!.position.y).toBe(grown)
  })

  it('shows the models that a step reads and changes', () => {
    const graph = { ...graphWith(shopCode()), data: SHOP_DATA }
    const process = boardOf(graph, idOf(boardOf(graph, SHOP), 'Save order'))
    expect(linesOf(process)).toContain('POST /api/shop > Order (reads, changes)')
    const order = process.cards.find(({ part }) => part.type === 'model')!
    // A field that is always there comes first.
    expect(order.lines.rows[0]).toEqual({ name: 'customer', type: 'string' })
    expect(order.lines.rows[1]).toEqual({ name: 'note', type: 'string?' })
    expect(order.lines.foot).toEqual(['6 fields'])
    const step = boardOf(graph, idOf(process, 'POST /api/shop'))
    expect(linesOf(step)).toEqual(['POST > store', 'store > Order (reads, changes)'])
  })

  describe('with a handler that uses a model for each action', () => {
    const file = 'amplify/data/handler.ts'
    const from = `fn:${file}::handler:0`
    const panel = 'components/Panel.tsx'
    const inPanel = { exported: false, parent: `fn:${panel}::Panel:0` }
    const ask = (kind: 'requests' | 'starts', text: string): GraphNode['code'] => codeNode('', '', [{ ...uses(kind, 'handler', file), text }]).code
    const graphOf = (...nodes: GraphNode[]): Graph => ({
      ...graphWith([...shopCode().slice(0, 1), ...nodes, codeNode(file, 'handler')]),
      data: {
        ...SHOP_DATA,
        uses: [
          { from, model: 'Order', kind: 'reads', line: 5, actions: ['order'] },
          { from, model: 'OrderLine', kind: 'changes', line: 6, actions: ['removeLine'] }
        ]
      }
    })
    const asking = (kind: 'requests' | 'starts', actions: Record<string, string>): GraphNode[] => [
      codeNode(panel, 'Panel'),
      ...Object.entries(actions).map(([name, text]) => codeNode(panel, name, ask(kind, text)!.uses, inPanel))
    ]
    const modelBoardOf = (graph: Graph, name: string): PartBoard => boardOf(graph, `model:${JSON.stringify([SHOP, name])}`)

    it('shows only the models of the action that a process asks for', () => {
      const graph = graphOf(...asking('requests', { loadOrder: 'order', removeLine: 'removeLine' }))
      const page = boardOf(graph, SHOP)
      const load = boardOf(graph, idOf(page, 'Load order'))
      expect(linesOf(load)).toContain('Data > Order (reads)')
      expect(linesOf(load).join()).not.toContain('OrderLine')
      expect(linesOf(boardOf(graph, idOf(page, 'Remove line')))).toContain('Data > OrderLine (changes)')
      expect(cardsOf(modelBoardOf(graph, 'OrderLine')).join()).not.toContain('Load order')
      expect(cardsOf(modelBoardOf(graph, 'OrderLine')).join()).toContain('Remove line')
    })

    it('shows all of them when a process asks for no action', () => {
      const graph = graphOf(...asking('requests', { loadOrder: 'handler' }))
      const lines = linesOf(boardOf(graph, idOf(boardOf(graph, SHOP), 'Load order')))
      expect(lines).toEqual(expect.arrayContaining(['Data > Order (reads)', 'Data > OrderLine (changes)']))
    })

    it('shows those of every action that leads to a job', () => {
      const linesFor = (actions: Record<string, string>): string[] => {
        const graph = graphOf(...asking('starts', actions))
        return linesOf(boardOf(graph, idOf(boardOf(graph, SHOP), 'Data')))
      }
      expect(linesFor({ loadOrder: 'order' })).toEqual(['handler > Order (reads)'])
      expect(linesFor({ loadOrder: 'order', removeLine: 'removeLine' })).toEqual(['handler > Order (reads)', 'handler > OrderLine (changes)'])
    })

    it('counts what code that is used everywhere does only for the actions that the handler calls it for', () => {
      const log = uses('calls', 'writeLog', 'lib/log.ts')
      const graph = graphOf(
        ...asking('requests', { loadOrder: 'order', removeLine: 'removeLine' }),
        codeNode('lib/log.ts', 'writeLog'),
        ...['a', 'b', 'c', 'd', 'e'].map((name) => codeNode(`lib/${name}.ts`, name, [log]))
      )
      graph.nodes.find(({ id }) => id === from)!.code!.uses.push(log)
      const linesFor = (name: string): string[] => linesOf(boardOf(graph, idOf(boardOf(graph, SHOP), name)))
      graph.data = { ...SHOP_DATA, uses: [{ from: log.to!, model: 'OrderLine', kind: 'changes', line: 4 }] }
      expect(linesFor('Load order')).toContain('Data > OrderLine (changes)')
      graph.data = { ...graph.data, calls: [{ from, to: log.to!, actions: ['removeLine'] }] }
      expect(linesFor('Load order').join()).not.toContain('OrderLine')
      expect(linesFor('Remove line')).toContain('Data > OrderLine (changes)')
    })

    it('counts what the screen itself asks for', () => {
      const graph = graphOf(codeNode(panel, 'Panel', ask('requests', 'order')!.uses))
      expect(linesOf(boardOf(graph, idOf(boardOf(graph, SHOP), 'Data')))).toEqual(['handler > Order (reads)'])
    })

    it('counts what the screen itself asks for, also when one of its functions asks the same handler', () => {
      const [, removeLine] = asking('requests', { removeLine: 'removeLine' })
      const graph = graphOf(codeNode(panel, 'Panel', ask('requests', 'order')!.uses), removeLine!)
      const lines = linesOf(boardOf(graph, idOf(boardOf(graph, SHOP), 'Remove line')))
      expect(lines).toEqual(expect.arrayContaining(['Data > Order (reads)', 'Data > OrderLine (changes)']))
    })
  })

  it('tells a page that changes a model from one that only reads it, when both leave the same handler a job', () => {
    const file = 'amplify/data/handler.ts'
    const from = `fn:${file}::handler:0`
    const pageOf = (name: string, action: string): GraphNode[] => [
      codeNode(`app/${name}/page.tsx`, 'Page', [uses('shows', 'Panel', `components/${name}.tsx`)]),
      codeNode(`components/${name}.tsx`, 'Panel'),
      codeNode(`components/${name}.tsx`, 'run', [{ ...uses('starts', 'handler', file), text: action }], {
        exported: false,
        parent: `fn:components/${name}.tsx::Panel:0`
      })
    ]
    const plain = flowGraph(['/shop', '/stock'])
    const graph: Graph = {
      ...plain,
      nodes: [...plain.nodes, ...pageOf('shop', 'order'), ...pageOf('stock', 'saveOrder'), codeNode(file, 'handler')],
      data: {
        ...SHOP_DATA,
        uses: [
          { from, model: 'Order', kind: 'reads', line: 5, actions: ['order'] },
          { from, model: 'Order', kind: 'changes', line: 6, actions: ['saveOrder'] }
        ]
      }
    }
    const board = boardOf(graph, `model:${JSON.stringify([SHOP, 'Order'])}`)
    expect(board.areas.map(({ label }) => label)).toEqual(['Changed by · 1', 'Only read by · 1', 'Related models · 1'])
    expect(cardsOf(board).slice(1, 3)).toEqual(['Data | /stock · Background | 1 function', 'Data | /shop · Background | 1 function'])
  })

  it('shows on the map of a model who changes it, who only reads it, and what belongs to it', () => {
    const graph = { ...graphWith(shopCode()), data: SHOP_DATA }
    const board = boardOf(graph, `model:${JSON.stringify([SHOP, 'Order'])}`)
    expect(board.areas.map(({ label }) => label)).toEqual(['Changed by · 1', 'Only read by · 1', 'Related models · 1'])
    expect(board.cards.map(({ part }) => part.name)).toEqual(['Order', 'Save order', 'Mail', 'OrderLine'])
    expect(board.cards[0]!.lines.rows).toHaveLength(6)
    expect(board.cards[3]!.part.text).toBe('Leads here through its orderId')
    // The card of a process is the same one as on the page, so it leads back there.
    expect(board.cards[1]!.id).toBe(idOf(boardOf(graph, SHOP), 'Save order'))
  })

  it('counts what code that is used everywhere does with a model for the function that calls it', () => {
    const graph = graphWith([
      ...shopCode(),
      codeNode('lib/log.ts', 'log'),
      ...['a', 'b', 'c', 'd', 'e'].map((name) => codeNode(`lib/${name}.ts`, name, [uses('calls', 'log', 'lib/log.ts')]))
    ])
    graph.nodes.find(({ label }) => label === 'store')!.code!.uses.push(uses('calls', 'log', 'lib/log.ts'))
    graph.data = { ...SHOP_DATA, uses: [{ from: 'fn:lib/log.ts::log:0', model: 'OrderLine', kind: 'changes', line: 4 }] }
    expect(linesOf(boardOf(graph, idOf(boardOf(graph, SHOP), 'Save order')))).toContain('POST /api/shop > OrderLine (changes)')
  })

  describe('with a server action that is used everywhere', () => {
    const audit = uses('calls', 'audit', 'lib/audit.ts')
    const actions = [codeNode('lib/audit.ts', 'audit'), ...['a', 'b', 'c', 'd', 'e'].map((name) => codeNode(`lib/${name}.ts`, name, [audit]))]
    for (const { code } of actions) {
      code!.serverAction = true
    }

    it('counts what it does with a model only for the action itself', () => {
      const graph = graphWith([
        codeNode('app/shop/page.tsx', 'ShopPage', [uses('shows', 'Form', 'components/Form.tsx')]),
        codeNode('components/Form.tsx', 'Form', [uses('passes', 'submit', 'components/Form.tsx')]),
        codeNode('components/Form.tsx', 'submit', [audit], { exported: false, parent: 'fn:components/Form.tsx::Form:0' }),
        ...actions
      ])
      graph.data = { ...SHOP_DATA, uses: [{ from: 'fn:lib/audit.ts::audit:0', model: 'Order', kind: 'changes', line: 4 }] }
      const lines = linesOf(boardOf(graph, idOf(boardOf(graph, SHOP), 'Submit')))
      expect(lines).toContain('Audit > Order (changes)')
      expect(lines).not.toContain('Submit > Order (changes)')
    })

    it('shows it when a component between the page and its screen asks for it', () => {
      const graph = graphWith([
        codeNode('app/shop/page.tsx', 'ShopPage', [uses('shows', 'Frame', 'components/Frame.tsx')]),
        codeNode('components/Frame.tsx', 'Frame', [uses('passes', 'audit', 'lib/audit.ts'), uses('shows', 'Form', 'components/Form.tsx')]),
        codeNode('components/Form.tsx', 'Form'),
        ...actions
      ])
      expect(cardsOf(boardOf(graph, SHOP))).toContain('Audit | Server')
    })
  })

  it('makes room for the code of a card', () => {
    const graph = graphWith(shopCode())
    const id = idOf(boardOf(graph, SHOP), 'Save order')
    const index = codeIndex(graph)
    const before = buildInside(index, id)!
    const card = before.cards.find(({ part }) => part.type === 'code')!
    const parts = Array.from({ length: 12 }, () => [{ text: 'x'.repeat(80), tone: 'plain' as const }])
    const after = buildInside(index, id, { briefs: new Map(), codes: new Map([[card.id, { firstLine: 3, parts }]]) })!
    const open = after.cards.find((own) => own.id === card.id)!
    expect(open.size.width).toBeGreaterThan(80 * 6.6)
    expect(open.size.height).toBeGreaterThan(card.size.height + 12 * 16)
    for (const other of after.cards.filter((own) => own.id !== card.id && own.position.x > open.position.x)) {
      expect(other.position.x).toBeGreaterThan(open.position.x + open.size.width)
    }
  })

  it('has no map for a page without code or for code that went away', () => {
    const index = codeIndex(flowGraph(['/shop']))
    expect(buildInside(index, SHOP)).toBeNull()
    expect(buildInside(index, `process:${JSON.stringify([SHOP, SAVE])}`)).toBeNull()
    expect(buildInside(index, 'route:/gone')).toBeNull()
  })
})
