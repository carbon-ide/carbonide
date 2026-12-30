import { describe, expect, it } from 'vitest'
import { ROOT_FEATURE, type Graph, type GraphNode } from '../../../shared/graph'
import { applyNextGroups } from './groups'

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

function graphOf(nodes: GraphNode[]): Graph {
  return applyNextGroups({ nodes, edges: [], groups: [] })
}

describe('applyNextGroups', () => {
  it('keeps Pages, API, and Shared membership on the current URL and folder rules', () => {
    const graph = graphOf([
      node({ id: 'route:/', kind: 'route', label: '/', file: 'app/page.tsx' }),
      node({
        id: 'route:/about',
        kind: 'route',
        label: '/about',
        file: 'app/(marketing)/about/page.tsx'
      }),
      node({
        id: 'route:/blog/[slug]',
        kind: 'route',
        label: '/blog/[slug]',
        file: 'app/blog/[slug]/page.tsx'
      }),
      node({
        id: 'layout:app/layout.tsx',
        kind: 'layout',
        label: 'layout /',
        file: 'app/layout.tsx'
      }),
      node({
        id: 'layout:app/blog/layout.tsx',
        kind: 'layout',
        label: 'layout /blog',
        file: 'app/blog/layout.tsx'
      }),
      node({
        id: 'layout:app/(marketing)/layout.tsx',
        kind: 'layout',
        label: 'layout /',
        file: 'app/(marketing)/layout.tsx'
      }),
      node({
        id: 'conv:app/(marketing)/about/loading.tsx',
        kind: 'convention',
        label: 'loading',
        file: 'app/(marketing)/about/loading.tsx'
      }),
      node({ id: 'slot:app/@modal', kind: 'slot', label: '@modal', file: 'app/@modal/page.tsx' }),
      node({
        id: 'endpoint:/api/hello',
        kind: 'endpoint',
        label: '/api/hello',
        file: 'app/api/hello/route.ts'
      }),
      node({
        id: 'endpoint:/health',
        kind: 'endpoint',
        label: '/health',
        file: 'pages/health.ts'
      }),
      node({
        id: 'middleware:middleware.ts',
        kind: 'middleware',
        label: 'middleware',
        file: 'middleware.ts'
      }),
      node({
        id: 'file:components/Button.tsx',
        kind: 'module',
        label: 'Button.tsx',
        file: 'components/Button.tsx'
      }),
      node({
        id: 'file:lib/greet.ts',
        kind: 'module',
        label: 'greet.ts',
        file: 'lib/greet.ts'
      }),
      node({
        id: 'config:next.config.ts',
        kind: 'config',
        label: 'next.config.ts',
        file: 'next.config.ts'
      }),
      node({
        id: 'file:app/page.tsx',
        kind: 'module',
        label: 'page.tsx',
        file: 'app/page.tsx',
        showOnApp: false
      }),
      node({
        id: 'fn:app/page.tsx::Page:0',
        kind: 'function',
        label: 'Page',
        file: 'app/page.tsx',
        parent: 'file:app/page.tsx',
        showOnApp: false
      })
    ])

    const byId = new Map(graph.nodes.map((item) => [item.id, item.group]))
    expect(byId.get('route:/')).toBe(`feat:pages:${ROOT_FEATURE}`)
    expect(byId.get('route:/about')).toBe('feat:pages:about')
    expect(byId.get('route:/blog/[slug]')).toBe('feat:pages:blog')
    expect(byId.get('layout:app/layout.tsx')).toBe(`feat:pages:${ROOT_FEATURE}`)
    expect(byId.get('layout:app/blog/layout.tsx')).toBe('feat:pages:blog')
    expect(byId.get('layout:app/(marketing)/layout.tsx')).toBe(`feat:pages:${ROOT_FEATURE}`)
    expect(byId.get('conv:app/(marketing)/about/loading.tsx')).toBe('feat:pages:about')
    expect(byId.get('slot:app/@modal')).toBe('feat:pages:@modal')
    expect(byId.get('endpoint:/api/hello')).toBe('feat:api:hello')
    expect(byId.get('endpoint:/health')).toBe('feat:api:health')
    expect(byId.get('middleware:middleware.ts')).toBe(`feat:api:${ROOT_FEATURE}`)
    expect(byId.get('file:components/Button.tsx')).toBe('feat:shared:components')
    expect(byId.get('file:lib/greet.ts')).toBe('feat:shared:lib')
    expect(byId.get('config:next.config.ts')).toBe('feat:shared:next.config.ts')
    expect(byId.get('file:app/page.tsx')).toBeNull()
    expect(byId.get('fn:app/page.tsx::Page:0')).toBeNull()

    expect(graph.groups.map((group) => group.id)).toEqual([
      'cap:pages',
      'feat:pages:(root)',
      'feat:pages:@modal',
      'feat:pages:about',
      'feat:pages:blog',
      'cap:api',
      'feat:api:(root)',
      'feat:api:health',
      'feat:api:hello',
      'cap:shared',
      'feat:shared:components',
      'feat:shared:lib',
      'feat:shared:next.config.ts'
    ])
  })

  it('reads Pages Router folders and src/app layouts the same way as today', () => {
    const graph = graphOf([
      node({
        id: 'route:/docs/intro',
        kind: 'route',
        label: '/docs/intro',
        file: 'pages/docs/intro.tsx'
      }),
      node({
        id: 'layout:src/app/shop/layout.tsx',
        kind: 'layout',
        label: 'layout /shop',
        file: 'src/app/shop/layout.tsx'
      }),
      node({
        id: 'layout:src/pages/account/layout.tsx',
        kind: 'layout',
        label: 'layout /account',
        file: 'src/pages/account/layout.tsx'
      })
    ])
    const byId = new Map(graph.nodes.map((item) => [item.id, item.group]))
    expect(byId.get('route:/docs/intro')).toBe('feat:pages:docs')
    expect(byId.get('layout:src/app/shop/layout.tsx')).toBe('feat:pages:shop')
    expect(byId.get('layout:src/pages/account/layout.tsx')).toBe('feat:pages:account')
  })

  it('does not regroup Shared files by imports', () => {
    const graph = graphOf([
      node({
        id: 'file:lib/greet.ts',
        kind: 'module',
        label: 'greet.ts',
        file: 'lib/greet.ts'
      }),
      node({
        id: 'file:components/Button.tsx',
        kind: 'module',
        label: 'Button.tsx',
        file: 'components/Button.tsx'
      })
    ])
    graph.edges.push({
      kind: 'imports',
      from: 'file:components/Button.tsx',
      to: 'file:lib/greet.ts',
      label: ''
    })
    applyNextGroups(graph)
    expect(graph.nodes.find((item) => item.id === 'file:lib/greet.ts')?.group).toBe('feat:shared:lib')
    expect(graph.nodes.find((item) => item.id === 'file:components/Button.tsx')?.group).toBe(
      'feat:shared:components'
    )
  })

  it('omits a capability that has no members', () => {
    const graph = graphOf([
      node({ id: 'route:/', kind: 'route', label: '/', file: 'app/page.tsx' })
    ])
    expect(graph.groups.map((group) => group.id)).toEqual(['cap:pages', `feat:pages:${ROOT_FEATURE}`])
    expect(graph.groups.some((group) => group.id === 'cap:api')).toBe(false)
    expect(graph.groups.some((group) => group.id === 'cap:shared')).toBe(false)
  })
})
