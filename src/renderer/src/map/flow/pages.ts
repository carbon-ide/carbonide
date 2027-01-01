import type { Graph, GraphNode, LinkCode, MenuName, OpenLink } from '../../../../shared/graph'
import { countText } from '../files'
import { baseName, stemOf } from '../heads'

export const NO_LINK = 'No link found'
export const NO_WAY = 'No way from the start found'
/** Error pages, and pages that open over another one. */
export const NEEDS_NO_LINK = 'Needs no link'
/** Why a page has no path, in the order of the groups on the map. */
export const GAPS = [NO_WAY, NO_LINK, NEEDS_NO_LINK] as const
export type Gap = (typeof GAPS)[number]

export type FlowPage = {
  id: string
  address: string
  file: string
  /** The pages of one feature stay together. */
  feature: string
  /** The other files of Next.js in the folder of the page, such as `loading`. */
  extras: string[]
  /** From the start to this page. Null when no path was found. */
  path: string[] | null
  /** Null for a page with a path. */
  gap: Gap | null
  clicks: number
  linksIn: number
  linksOut: number
}

export type FlowLink = {
  id: string
  from: string
  to: string
  /** What you click, or for whom an automatic one is. Empty when the code does not say it. */
  label: string
  automatic: boolean
}

export type FlowMenu = { id: string; name: MenuName; pages: string[] }
export type FlowArea = { label: string; pages: ReadonlySet<string> }

/** The pages of a project and the ways between them, without places. */
export type PageMap = {
  pages: ReadonlyMap<string, FlowPage>
  links: FlowLink[]
  menus: FlowMenu[]
  areas: FlowArea[]
}

export const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')))

export function pageNodes(graph: Graph): Array<GraphNode & { file: string }> {
  return graph.nodes.filter((node): node is GraphNode & { file: string } => node.kind === 'route' && node.file !== null)
}

/** What stands on the line of a link. */
export function labelOf(label: string, { automatic, condition }: LinkCode): string {
  if (automatic && condition) {
    return condition === 'signed-in' ? 'if signed in' : 'if signed out'
  }
  return label
}

/** Several links between the same two pages are one line, but each thing that sends you on has its own. */
export function lineId(from: string, to: string, automatic: boolean, label: string): string {
  return JSON.stringify([from, to, automatic, automatic ? label : ''])
}

export const barId = (menu: string): string => `bar:${menu}`
/** The line from the bar of a menu to one of its pages. */
export const menuLineId = (menu: string, page: string): string => `${barId(menu)}\n${page}`

export function readPages(graph: Graph): PageMap {
  const nodes = pageNodes(graph)
  const extras = new Map<string, string[]>()
  for (const { kind, file } of graph.nodes) {
    if (kind === 'convention' && file !== null) {
      extras.set(folderOf(file), [...(extras.get(folderOf(file)) ?? []), stemOf(file)])
    }
  }
  const distances = new Map(graph.pageFlow?.distances.map((distance) => [distance.page, distance]))
  const pages = new Map(
    nodes.map((node): [string, FlowPage] => {
      const distance = distances.get(node.id)
      return [
        node.id,
        {
          id: node.id,
          address: node.label,
          file: node.file,
          feature: node.group ?? node.label.split('/')[1] ?? '',
          extras: [...(extras.get(folderOf(node.file)) ?? [])].sort(),
          path: distance?.path ?? null,
          gap: null,
          clicks: distance?.clicks ?? 0,
          linksIn: 0,
          linksOut: 0
        }
      ]
    })
  )

  // Several links between the same two pages are one line with all of their labels.
  const links = new Map<string, { link: FlowLink; labels: Set<string> }>()
  for (const { from, to, label, link } of graph.edges) {
    if (!link || from === to) {
      continue
    }
    const [source, target] = [pages.get(from), pages.get(to)]
    if (source) {
      source.linksOut += 1
    }
    if (target) {
      target.linksIn += 1
    }
    if (!source || !target) {
      continue
    }
    const text = labelOf(label, link)
    const id = lineId(from, to, link.automatic, text)
    const known = links.get(id) ?? { link: { id, from, to, label: '', automatic: link.automatic }, labels: new Set() }
    if (text) {
      known.labels.add(text)
    }
    links.set(id, known)
  }

  const withoutLink = graph.linkGaps && new Set(graph.linkGaps.withoutLink)
  for (const page of pages.values()) {
    if (page.path === null) {
      page.gap = page.linksIn > 0 ? NO_WAY : !withoutLink || withoutLink.has(page.id) ? NO_LINK : NEEDS_NO_LINK
    }
  }

  const addressOf = (id: string): string => pages.get(id)?.address ?? id.replace(/^route:/, '')
  return {
    pages,
    links: [...links.values()].map(({ link, labels }) => ({ ...link, label: [...labels].join(', ') })),
    menus: (graph.pageFlow?.menus ?? []).map(({ layout, name, pages: own }) => ({
      id: layout,
      name,
      pages: own.filter((page) => pages.has(page))
    })),
    areas: (graph.pageFlow?.areas ?? []).map(({ name, signInNeeded, to, pages: own }) => ({
      label: [
        ...(name === null ? [] : [name]),
        signInNeeded ? `sign in needed, else you go to ${addressOf(to)}` : `may send you to ${addressOf(to)}`
      ].join(' · '),
      pages: new Set(own)
    }))
  }
}

/** A long address keeps its end, from a slash on when that fits. */
export function shortAddress(address: string, room: number): string {
  if (address.length <= room) {
    return address
  }
  for (let at = address.indexOf('/', 1); at > 0; at = address.indexOf('/', at + 1)) {
    if (address.length - at + 1 <= room) {
      return `…${address.slice(at)}`
    }
  }
  return `…${address.slice(1 - room)}`
}

export type Place = { file: string; line: number }

export type FlowFacts = {
  pageCount: number
  /** The most clicks to a page with a path. Null when only the start has one. */
  mostClicks: number | null
  withoutLink: FlowPage[]
  /** Something links to these, but no way from the start leads there. */
  withoutWay: FlowPage[]
  unreadable: Place[]
  noPage: Array<Place & { address: string }>
  apiRoutes: number
}

/** The same place once, because a shared component is read for every page that shows it. */
export function placesOf<T extends OpenLink>(links: T[], keyOf: (link: T) => string): T[] {
  return [...new Map(links.map((link) => [keyOf(link), link])).values()].sort(
    (a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1)
  )
}

export function flowFacts(graph: Graph, { pages }: PageMap): FlowFacts {
  const all = [...pages.values()]
  const withGap = (gap: Gap): FlowPage[] =>
    all.filter((page) => page.gap === gap).sort((a, b) => (a.address < b.address ? -1 : 1))
  const reached = all.filter(({ path }) => path !== null && path.length > 1)
  return {
    pageCount: all.length,
    mostClicks: reached.length > 0 ? Math.max(...reached.map(({ clicks }) => clicks)) : null,
    withoutLink: withGap(NO_LINK),
    withoutWay: withGap(NO_WAY),
    unreadable: placesOf(graph.linkGaps?.unreadable ?? [], ({ file, line }) => `${file}:${line}`),
    noPage: placesOf(graph.linkGaps?.noPage ?? [], ({ file, line, address }) => `${file}:${line}:${address}`),
    apiRoutes: graph.nodes.filter(({ kind }) => kind === 'endpoint').length
  }
}

/** What a screen reader says about a card. */
export function pageName(page: FlowPage, brief: string, notes: string[]): string {
  return [
    `${page.address}, ${baseName(page.file)}`,
    brief,
    page.extras.length > 0 ? `Also has ${page.extras.join(', ')}` : '',
    page.gap ?? '',
    ...notes,
    `${countText(page.linksIn, 'link')} in, ${countText(page.linksOut, 'link')} out`
  ]
    .filter(Boolean)
    .join('. ')
}
