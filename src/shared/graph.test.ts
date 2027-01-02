import { describe, expect, it } from 'vitest'
import {
  EMPTY_GRAPH,
  isGraph,
  isGraphSnapshot,
  type Graph,
  type GraphNode,
  type LinkCode,
  type LinkGaps,
  type NodeCode
} from './graph'

function node(partial: Partial<GraphNode> & Pick<GraphNode, 'id' | 'kind' | 'label'>): GraphNode {
  return {
    role: '',
    file: null,
    snippet: '',
    badges: [],
    parent: null,
    showOnApp: true,
    group: null,
    doc: null,
    symbol: null,
    ...partial
  }
}

function validGraph(): Graph {
  return {
    nodes: [
      node({
        id: 'route:/',
        kind: 'route',
        label: '/',
        file: 'app/page.tsx',
        group: 'feat:pages:(root)'
      })
    ],
    edges: [],
    groups: [
      { id: 'cap:pages', kind: 'cap', label: 'Pages', parent: null },
      { id: 'feat:pages:(root)', kind: 'feat', label: '(root)', parent: 'cap:pages' }
    ]
  }
}

describe('isGraph', () => {
  it('accepts an empty graph and a graph with groups', () => {
    expect(isGraph(EMPTY_GRAPH)).toBe(true)
    expect(isGraph(validGraph())).toBe(true)
  })

  it('rejects a graph whose node points at a missing group', () => {
    const graph = validGraph()
    const home = graph.nodes[0]
    if (!home) {
      throw new Error('missing home node')
    }
    home.group = 'feat:pages:missing'
    expect(isGraph(graph)).toBe(false)
  })

  it('rejects a feature whose parent capability is missing', () => {
    const graph = validGraph()
    graph.groups = [{ id: 'feat:pages:(root)', kind: 'feat', label: '(root)', parent: 'cap:pages' }]
    expect(isGraph(graph)).toBe(false)
  })

  it('rejects a graph that omits groups', () => {
    expect(isGraph({ nodes: [], edges: [] })).toBe(false)
  })

  it('rejects two groups with the same id', () => {
    const graph = validGraph()
    graph.groups.push({ id: 'cap:pages', kind: 'cap', label: 'Pages again', parent: null })
    expect(isGraph(graph)).toBe(false)
  })

  it('rejects a capability that has a parent', () => {
    const graph = validGraph()
    const cap = graph.groups[0]
    if (!cap) {
      throw new Error('missing capability')
    }
    cap.parent = 'cap:pages'
    expect(isGraph(graph)).toBe(false)
  })

  it('rejects a feature whose parent is another feature', () => {
    const graph = validGraph()
    graph.groups.push({
      id: 'feat:pages:about',
      kind: 'feat',
      label: 'about',
      parent: 'feat:pages:(root)'
    })
    const home = graph.nodes[0]
    if (!home) {
      throw new Error('missing home node')
    }
    home.group = 'feat:pages:about'
    expect(isGraph(graph)).toBe(false)
  })

  it('rejects a node assigned to a capability instead of a feature', () => {
    const graph = validGraph()
    const home = graph.nodes[0]
    if (!home) {
      throw new Error('missing home node')
    }
    home.group = 'cap:pages'
    expect(isGraph(graph)).toBe(false)
  })

  it('rejects a function, class, or method node that has a group', () => {
    const graph = validGraph()
    graph.nodes.push(
      node({
        id: 'fn:app/page.tsx::Page:0',
        kind: 'function',
        label: 'Page',
        file: 'app/page.tsx',
        parent: 'file:app/page.tsx',
        showOnApp: false,
        group: 'feat:pages:(root)'
      })
    )
    expect(isGraph(graph)).toBe(false)
  })

  it.each(['doc', 'symbol'])('rejects a node that omits %s', (field) => {
    const graph = validGraph()
    const home = graph.nodes[0]
    if (!home) {
      throw new Error('missing home node')
    }
    const incomplete = { ...home } as Record<string, unknown>
    delete incomplete[field]
    graph.nodes[0] = incomplete as unknown as GraphNode
    expect(isGraph(graph)).toBe(false)
  })

  describe('the code of a node', () => {
    const CODE: NodeCode = {
      line: 1,
      endLine: 3,
      exported: true,
      serverAction: false,
      uses: [
        { kind: 'shows', text: 'Header', line: 2, to: 'fn:Header.tsx::Header:0' },
        { kind: 'calls', text: 'client.restart', line: 2, to: null }
      ]
    }
    const withCode = (code: unknown, kind: GraphNode['kind'] = 'function'): unknown => ({
      ...EMPTY_GRAPH,
      nodes: [{ ...node({ id: 'fn:a.ts::a:0', kind, label: 'a' }), code }]
    })

    it('is accepted on functions, with known and unknown uses', () => {
      expect(isGraph(withCode(CODE))).toBe(true)
      expect(isGraph(withCode(undefined))).toBe(true)
    })

    it.each([
      ['no lines', { ...CODE, line: undefined }],
      ['a line of zero', { ...CODE, line: 0 }],
      ['an end before its start', { ...CODE, line: 4 }],
      ['no uses', { ...CODE, uses: undefined }],
      ['a use of another kind', { ...CODE, uses: [{ ...CODE.uses[0], kind: 'wraps' }] }],
      ['a use without a line', { ...CODE, uses: [{ kind: 'calls', text: 'a', to: null }] }],
      ['a use without a target', { ...CODE, uses: [{ kind: 'calls', text: 'a', line: 1 }] }],
      ['null', null]
    ])('is rejected with %s', (_name, code) => {
      expect(isGraph(withCode(code))).toBe(false)
    })

    it('is rejected on a file', () => {
      expect(isGraph(withCode(CODE, 'module'))).toBe(false)
    })
  })

  describe('the links between pages', () => {
    const LINK: LinkCode = { kind: 'link', automatic: false, labelFrom: 'code', file: 'app/page.tsx', line: 3 }
    const withEdge = (edge: object): unknown => ({
      ...EMPTY_GRAPH,
      edges: [{ kind: 'opens', from: 'route:/', to: 'route:/bikes', label: 'Bikes', ...edge }]
    })

    it('are accepted with their place in the code', () => {
      expect(isGraph(withEdge({ link: LINK }))).toBe(true)
    })

    it.each([
      ['no place', {}],
      ['another kind', { link: { ...LINK, kind: 'click' } }],
      ['another source of the label', { link: { ...LINK, labelFrom: 'guess' } }],
      ['a line of zero', { link: { ...LINK, line: 0 } }],
      ['no file', { link: { ...LINK, file: '' } }],
      ['a place on an edge between files', { kind: 'imports', link: LINK }]
    ])('are rejected with %s', (_name, edge) => {
      expect(isGraph(withEdge(edge))).toBe(false)
    })

    const OPEN = { ...LINK, from: 'route:/', label: '' }
    const GAPS: LinkGaps = {
      unreadable: [OPEN],
      noPage: [{ ...OPEN, address: '/riders/*' }],
      withoutLink: ['route:/bikes']
    }
    const snapshot = (graph: unknown): unknown => ({
      root: '/work',
      generation: 1,
      hostId: 'host',
      graph,
      unreadable: []
    })

    it('come with what they leave open, which older data does not have', () => {
      expect(isGraphSnapshot(snapshot({ ...EMPTY_GRAPH, linkGaps: GAPS }))).toBe(true)
      expect(isGraphSnapshot(snapshot(validGraph()))).toBe(true)
    })

    it.each([
      ['a missing list', { ...GAPS, withoutLink: undefined }],
      ['a link without its page', { ...GAPS, unreadable: [LINK] }],
      ['a link to no page without its address', { ...GAPS, noPage: [OPEN] }],
      ['null', null]
    ])('are rejected when what they leave open has %s', (_name, linkGaps) => {
      expect(isGraphSnapshot(snapshot({ ...EMPTY_GRAPH, linkGaps }))).toBe(false)
    })
  })

  describe('the way through the pages', () => {
    const FLOW = {
      areas: [{ name: null, signInNeeded: true, to: 'route:/login', pages: ['route:/bikes'], checks: [{ file: 'proxy.ts', line: 6 }] }],
      menus: [{ layout: 'layout:app/layout.tsx', name: 'sidebar', pages: ['route:/bikes'] }],
      distances: [{ page: 'route:/bikes', clicks: 1, path: ['route:/', 'route:/bikes'] }]
    }

    it('is accepted, and older data does not have it', () => {
      expect(isGraph({ ...EMPTY_GRAPH, pageFlow: FLOW })).toBe(true)
      expect(isGraph(EMPTY_GRAPH)).toBe(true)
    })

    it.each([
      ['a missing list', { ...FLOW, menus: undefined }],
      ['a check without a line', { ...FLOW, areas: [{ ...FLOW.areas[0], checks: [{ file: 'proxy.ts' }] }] }],
      ['another name of a menu', { ...FLOW, menus: [{ ...FLOW.menus[0], name: 'header' }] }],
      ['clicks below zero', { ...FLOW, distances: [{ ...FLOW.distances[0], clicks: -1 }] }],
      ['a path to another page', { ...FLOW, distances: [{ ...FLOW.distances[0], path: ['route:/'] }] }],
      ['null', null]
    ])('is rejected with %s', (_name, pageFlow) => {
      expect(isGraph({ ...EMPTY_GRAPH, pageFlow })).toBe(false)
    })

    it('accepts models, and rejects a use of an unknown kind', () => {
      const use = { from: 'fn:lib/a.ts::a:0', model: 'Bike', kind: 'reads', line: 2 }
      const model = { name: 'Bike', file: 'data.ts', line: 1, doc: null, fields: [{ name: 'id', type: 'id', required: true, to: null }] }
      expect(isGraph({ ...EMPTY_GRAPH, data: { models: [model], uses: [use] } })).toBe(true)
      expect(isGraph({ ...EMPTY_GRAPH, data: { models: [model], uses: [{ ...use, kind: 'eats' }] } })).toBe(false)
      expect(isGraph({ ...EMPTY_GRAPH, data: { models: [model], uses: [{ ...use, actions: ['order'] }] } })).toBe(true)
      expect(isGraph({ ...EMPTY_GRAPH, data: { models: [model], uses: [{ ...use, actions: 'order' }] } })).toBe(false)
      const call = { from: 'fn:lib/a.ts::handler:0', to: 'fn:lib/b.ts::b:0', actions: ['order'] }
      expect(isGraph({ ...EMPTY_GRAPH, data: { models: [model], uses: [], calls: [call] } })).toBe(true)
      expect(isGraph({ ...EMPTY_GRAPH, data: { models: [model], uses: [], calls: [{ ...call, actions: 'order' }] } })).toBe(false)
      expect(isGraph({ ...EMPTY_GRAPH, data: { models: [{ ...model, fields: [{ name: 'id' }] }], uses: [] } })).toBe(false)
    })

    it('names the component of a page by its id', () => {
      expect(isGraph({ ...EMPTY_GRAPH, pageFunctions: { 'route:/shop': 'fn:lib/ShopPage.tsx::ShopPage:0' } })).toBe(true)
      expect(isGraph({ ...EMPTY_GRAPH, pageFunctions: { 'route:/shop': null } })).toBe(false)
      expect(isGraph({ ...EMPTY_GRAPH, pageFunctions: ['route:/shop'] })).toBe(false)
    })

    it('has only known conditions', () => {
      const link = { kind: 'redirect', automatic: true, labelFrom: 'none', file: 'proxy.ts', line: 6 }
      const withCondition = (condition: string): unknown => ({
        ...EMPTY_GRAPH,
        edges: [{ kind: 'opens', from: 'route:/', to: 'route:/bikes', label: '', link: { ...link, condition } }]
      })
      expect(isGraph(withCondition('signed-in'))).toBe(true)
      expect(isGraph(withCondition('admin'))).toBe(false)
    })
  })

  it('rejects group ids the canvas cannot draw', () => {
    const graph = validGraph()
    graph.groups = [
      { id: 'cap:web', kind: 'cap', label: 'Web', parent: null },
      { id: 'home', kind: 'feat', label: 'home', parent: 'cap:web' }
    ]
    const home = graph.nodes[0]
    if (!home) {
      throw new Error('missing home node')
    }
    home.group = 'home'
    expect(isGraph(graph)).toBe(false)
  })
})
