import { describe, expect, it } from 'vitest'
import { EMPTY_GRAPH, isGraph, type Graph, type GraphNode } from './graph'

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
