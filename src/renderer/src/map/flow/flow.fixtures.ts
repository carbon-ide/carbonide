import type { ProjectData, Graph, GraphEdge, GraphNode, LayoutMenu, LinkCode, NodeUse, PageDistance, SignInArea, UseKind } from '../../../../shared/graph'
import { fileNode, link } from '../map.fixtures'

const CODE: LinkCode = { kind: 'link', automatic: false, labelFrom: 'code', file: 'components/Links.tsx', line: 3 }
const id = (address: string): string => `route:${address}`

export function opens(from: string, to: string, label = '', code: Partial<LinkCode> = {}): GraphEdge {
  return { ...link(id(from), id(to), 'opens'), label, link: { ...CODE, ...code } }
}

/** A project made of addresses. A path names the pages from the start to a page, and each step in it is one click. */
export function flowGraph(
  pages: string[],
  {
    links = [],
    paths = [],
    menus = [],
    areas = [],
    clicks = {}
  }: {
    links?: GraphEdge[]
    paths?: string[][]
    menus?: Array<Omit<LayoutMenu, 'layout'>>
    areas?: Array<Omit<SignInArea, 'checks'>>
    /** Where the clicks are not the length of the path, because a step is automatic. */
    clicks?: Record<string, number>
  } = {}
): Graph {
  const folder = (address: string): string => `app${address === '/' ? '' : address}`
  const distances = paths.map((path): PageDistance => {
    const page = path.at(-1)!
    return { page: id(page), clicks: clicks[page] ?? path.length - 1, path: path.map(id) }
  })
  const reached = new Set([...distances.map(({ page }) => page), ...links.flatMap(({ from, to }) => (from === to ? [] : [to]))])
  return {
    nodes: pages.map((address) => fileNode(id(address), 'route', `${folder(address)}/page.tsx`, address)),
    edges: links,
    groups: [],
    linkGaps: { unreadable: [], noPage: [], withoutLink: pages.map(id).filter((page) => !reached.has(page)) },
    pageFlow: {
      areas: areas.map((area) => ({ ...area, to: id(area.to), pages: area.pages.map(id), checks: [] })),
      menus: menus.map((menu, index) => ({ ...menu, layout: `layout:${index}`, pages: menu.pages.map(id) })),
      distances
    }
  }
}

const codeId = (file: string, name: string): string => `fn:${file}::${name}:0`

export function uses(kind: UseKind, name: string, file: string | null): NodeUse {
  return { kind, text: name, line: 4, to: file === null ? null : codeId(file, name) }
}

/** A function that starts on line 3. One inside another function names that one as its parent. */
export function codeNode(
  file: string,
  name: string,
  own: NodeUse[] = [],
  { exported = true, parent = `file:${file}` }: { exported?: boolean; parent?: string } = {}
): GraphNode {
  return fileNode(codeId(file, name), 'function', file, name, {
    parent,
    symbol: name,
    code: { line: 3, endLine: 9, exported, serverAction: false, uses: own }
  })
}

const PANEL_FILE = 'components/Panel.tsx'
const API_FILE = 'app/api/shop/route.ts'
const MAIL_FILE = 'workers/mail/handler.ts'
const LOG_FILE = 'workers/log/handler.ts'

/**
 * The code of `/shop`: a panel that saves through an endpoint, which leaves a job for a worker. That worker and another one
 * leave each other jobs. The panel also has a small function without a request.
 */
export function shopCode(): GraphNode[] {
  const inPanel = { exported: false, parent: codeId(PANEL_FILE, 'Panel') }
  return [
    codeNode('app/shop/page.tsx', 'ShopPage', [uses('shows', 'Panel', PANEL_FILE)]),
    codeNode(PANEL_FILE, 'Panel', [uses('passes', 'saveOrder', PANEL_FILE), uses('passes', 'toggle', PANEL_FILE)]),
    codeNode(PANEL_FILE, 'saveOrder', [uses('requests', 'POST', API_FILE)], inPanel),
    codeNode(PANEL_FILE, 'toggle', [], inPanel),
    fileNode('endpoint:/api/shop', 'endpoint', API_FILE, '/api/shop'),
    codeNode(API_FILE, 'POST', [uses('calls', 'store', 'lib/store.ts')]),
    codeNode('lib/store.ts', 'store', [uses('starts', 'handler', MAIL_FILE)]),
    codeNode(MAIL_FILE, 'handler', [uses('starts', 'handler', LOG_FILE)]),
    codeNode(LOG_FILE, 'handler', [uses('starts', 'handler', MAIL_FILE)])
  ]
}

/** What `/shop` saves: an order, which the endpoint changes and the worker reads, with its lines. */
export const SHOP_DATA: ProjectData = {
  models: [
    {
      name: 'Order',
      file: 'amplify/data/resource.ts',
      line: 5,
      doc: 'Something that a customer wants',
      fields: [
        ...['note', 'state', 'total', 'sentAt', 'paidAt'].map((name) => ({ name, type: 'string', required: false, to: null })),
        { name: 'customer', type: 'string', required: true, to: null }
      ]
    },
    {
      name: 'OrderLine',
      file: 'amplify/data/resource.ts',
      line: 20,
      doc: null,
      fields: [{ name: 'orderId', type: 'id', required: true, to: 'Order' }]
    }
  ],
  uses: [
    { from: codeId('lib/store.ts', 'store'), model: 'Order', kind: 'reads', line: 4 },
    { from: codeId('lib/store.ts', 'store'), model: 'Order', kind: 'changes', line: 6 },
    { from: codeId(MAIL_FILE, 'handler'), model: 'Order', kind: 'reads', line: 5 }
  ]
}
