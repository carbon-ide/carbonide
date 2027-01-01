import type { Graph, GraphEdge, LayoutMenu, LinkCode, PageDistance, SignInArea } from '../../../../shared/graph'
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
