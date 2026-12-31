import type { Graph, GraphEdge, GraphNode, NodeKind } from '../../../shared/graph'

export function fileNode(id: string, kind: NodeKind, file: string, label: string, change: Partial<GraphNode> = {}): GraphNode {
  return {
    id,
    kind,
    role: '',
    label,
    file,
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

export function moduleNode(path: string, change: Partial<GraphNode> = {}): GraphNode {
  return fileNode(`file:${path}`, 'module', path, path.split('/').at(-1)!, change)
}

function symbolNode(path: string, label: string, snippet: string): GraphNode {
  return fileNode(`fn:${path}::${label}:0`, 'function', path, label, {
    snippet,
    parent: `file:${path}`,
    showOnApp: false,
    symbol: label
  })
}

export function link(from: string, to: string, kind: GraphEdge['kind'] = 'imports'): GraphEdge {
  return { kind, from, to, label: '' }
}

/** The project of the pictures: a few pages, one route handler, and two files that they share. */
export function smallGraph(): Graph {
  return {
    nodes: [
      moduleNode('app/layout.tsx'),
      moduleNode('app/page.tsx'),
      moduleNode('app/about/page.tsx'),
      moduleNode('app/api/hello/route.ts'),
      moduleNode('components/Button.tsx', { doc: 'The one button we use' }),
      moduleNode('lib/greet.ts'),
      moduleNode('middleware.ts'),
      fileNode('layout:app/layout.tsx', 'layout', 'app/layout.tsx', 'layout /'),
      fileNode('route:/', 'route', 'app/page.tsx', '/'),
      fileNode('route:/about', 'route', 'app/about/page.tsx', '/about'),
      fileNode('endpoint:/api/hello', 'endpoint', 'app/api/hello/route.ts', '/api/hello', { badges: ['server', 'GET'] }),
      fileNode('middleware:middleware.ts', 'middleware', 'middleware.ts', 'middleware'),
      symbolNode('lib/greet.ts', 'greet', 'export function greet(name: string) { return name; }'),
      symbolNode('components/Button.tsx', 'Button', 'export function Button({ label }: { label: string }) { return <button classNa...')
    ],
    edges: [
      link('route:/', 'file:lib/greet.ts'),
      link('route:/', 'file:components/Button.tsx'),
      link('endpoint:/api/hello', 'file:lib/greet.ts'),
      link('layout:app/layout.tsx', 'route:/', 'wraps'),
      link('layout:app/layout.tsx', 'route:/about', 'wraps'),
      link('file:lib/greet.ts', 'fn:lib/greet.ts::greet:0', 'contains')
    ],
    groups: []
  }
}

/** A project with too many files to show each one. Every file of a folder uses the first one of the next folder. */
export function largeGraph(folders: string[], filesEach: number): Graph {
  const pathAt = (folder: string, index: number): string => `${folder}/file${index}.ts`
  const paths = folders.flatMap((folder) => Array.from({ length: filesEach }, (_, index) => pathAt(folder, index)))
  return {
    nodes: paths.map((path) => moduleNode(path)),
    edges: folders.slice(0, -1).flatMap((folder, at) =>
      Array.from({ length: filesEach }, (_, index) =>
        link(`file:${pathAt(folder, index)}`, `file:${pathAt(folders[at + 1]!, 0)}`)
      )
    ),
    groups: []
  }
}
