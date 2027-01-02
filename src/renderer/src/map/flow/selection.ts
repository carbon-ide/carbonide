import type { Graph, GraphEdge, LabelSource, LinkCode, MenuName, SignInState } from '../../../../shared/graph'
import { countText } from '../files'
import {
  barId,
  folderOf,
  labelOf,
  lineId,
  menuLineId,
  NEEDS_NO_LINK,
  placesOf,
  type FlowLink,
  type FlowPage,
  type PageMap,
  type Place
} from './pages'

/** One link, as the panel tells it. */
export type PageLink = {
  /** The page that it is on. Null for a link of a menu, or of another file such as `proxy`. */
  from: FlowPage | null
  /** Only for a link of a menu. */
  menu: MenuName | null
  /** The file that has the link when no page does. */
  source: string | null
  to: FlowPage
  label: string
  labelFrom: LabelSource
  automatic: boolean
  condition: SignInState | null
  /** Null when no link in the code is known for it, such as when several redirects in the settings of Next.js lead to the page. */
  place: Place | null
}

/** A selected page with everything that lights up for it. */
export type Selection = {
  page: FlowPage
  /** From the start to the page. Empty when it is a start, or when it has no path. */
  steps: PageLink[]
  otherWaysIn: PageLink[]
  leadsTo: PageLink[]
  /** Where the links on this page stand that could not be read. */
  unreadable: Place[]
  /** The cards and bars on the way, with the page. */
  way: ReadonlySet<string>
  wayLines: ReadonlySet<string>
  /** The cards and bars that link to the page or that it links to. */
  near: ReadonlySet<string>
  /** The lines to draw for this page. Some of them can be on the map already. */
  lines: FlowLink[]
}

type Opens = GraphEdge & { link: LinkCode }

const isOpens = (edge: GraphEdge): edge is Opens => edge.link !== undefined && edge.from !== edge.to

export function selectPage(graph: Graph, map: PageMap, id: string): Selection | null {
  const { pages, menus } = map
  const page = pages.get(id)
  if (!page) {
    return null
  }
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const links = graph.edges.filter(isOpens)
  const menuOf = ({ from, link }: Opens) => (link.automatic ? undefined : menus.find((menu) => menu.id === from))

  const pageLink = (edge: Opens, from: FlowPage | null): PageLink => ({
    from,
    menu: menuOf(edge)?.name ?? null,
    source: from ? null : (nodes.get(edge.from)?.file ?? edge.link.file),
    to: pages.get(edge.to)!,
    label: edge.label,
    labelFrom: edge.link.labelFrom,
    automatic: edge.link.automatic,
    condition: edge.link.condition ?? null,
    place: { file: edge.link.file, line: edge.link.line }
  })
  /** A step that the code of no link explains. */
  const plainStep = (from: FlowPage | null, to: FlowPage, menu: MenuName | null, automatic: boolean): PageLink => ({
    from,
    menu,
    source: null,
    to,
    label: '',
    labelFrom: 'none',
    automatic,
    condition: null,
    place: null
  })

  /** Whether a visitor of the page meets this link there: on the page itself, or in a file around it. */
  const isMetOn = (edge: Opens, from: FlowPage): boolean => {
    if (edge.from === from.id) {
      return true
    }
    const node = nodes.get(edge.from)
    if (node?.kind === 'layout' && node.file !== null) {
      return from.file.startsWith(`${folderOf(node.file)}/`)
    }
    return (graph.pageFlow?.areas ?? []).some(
      ({ to, pages: own, checks }) =>
        to === edge.to &&
        own.includes(from.id) &&
        checks.some(({ file, line }) => file === edge.link.file && line === edge.link.line)
    )
  }

  /**
   * Which link a step takes. A menu comes first, because the page then stands in the column of the menu. Only on a start,
   * such as the sign-in page, a link with a name says more than a menu that is on every page.
   */
  const rankOf = (edge: Opens, isSent: boolean, isFirst: boolean): number => {
    const { automatic, labelFrom } = edge.link
    if (isSent) {
      return automatic ? (labelFrom === 'none' ? 0 : 1) : Infinity
    }
    return automatic ? 5 : menuOf(edge) ? (isFirst ? 3 : 0) : { code: 1, row: 2, saving: 4, none: 4 }[labelFrom]
  }

  const path = page.path ?? []
  const steps: PageLink[] = []
  const way = new Set([id, ...path])
  const wayLines = new Set<string>()
  const lines = new Map(map.links.filter(({ from, to }) => from === id || to === id).map((line) => [line.id, line]))
  /** A page of a menu can stand right of another page. Then the map has no line from the menu to it yet. */
  const addMenuLine = (menu: string, to: string): void => {
    const line = menuLineId(menu, to)
    lines.set(line, { id: line, from: barId(menu), to, label: '', automatic: false })
  }
  menus.filter((menu) => menu.pages.includes(id)).forEach((menu) => addMenuLine(menu.id, id))
  /** The link of the last step. The others to the page are the other ways in. */
  let last: Opens | undefined
  path.slice(1).forEach((toId, index) => {
    const [from, to] = [pages.get(path[index]!), pages.get(toId)]
    if (!from || !to) {
      return
    }
    // A step without a click is one that sends you on.
    const isSent = to.clicks === from.clicks
    const rank = (entry: Opens): number => rankOf(entry, isSent, index === 0)
    const [met] = links
      .filter((entry) => entry.to === toId && rank(entry) < Infinity && isMetOn(entry, from))
      .sort((a, b) => rank(a) - rank(b))
    // A redirect in the settings of Next.js does not say which page it is for, so only a single one explains the step.
    const settings = links.filter(
      (entry) => entry.to === toId && entry.link.automatic && nodes.get(entry.from)?.kind === 'config'
    )
    const edge = met ?? (isSent && settings.length === 1 ? settings[0] : undefined)
    last = edge
    const menu = edge ? menuOf(edge) : isSent ? undefined : menus.find((entry) => entry.pages.includes(toId))
    if (menu) {
      way.add(barId(menu.id))
      wayLines.add(menuLineId(menu.id, toId))
      addMenuLine(menu.id, toId)
      steps.push(edge ? pageLink(edge, null) : plainStep(null, to, menu.name, false))
      return
    }
    const step = edge ? pageLink(edge, from) : plainStep(from, to, null, isSent)
    const label = edge ? labelOf(edge.label, edge.link) : ''
    const line = lineId(from.id, toId, step.automatic, label)
    steps.push(step)
    wayLines.add(line)
    // A redirect of a layout has no line yet, because it is not on a page.
    lines.set(
      line,
      map.links.find((entry) => entry.id === line) ?? { id: line, from: from.id, to: toId, label, automatic: step.automatic }
    )
  })

  const into = links.filter((edge) => edge.to === id)
  const own = links.filter((edge) => edge.from === id && pages.has(edge.to))
  return {
    page,
    steps,
    otherWaysIn: once(into.filter((edge) => edge !== last).map((edge) => pageLink(edge, pages.get(edge.from) ?? null))),
    leadsTo: once(own.map((edge) => pageLink(edge, page))),
    unreadable: placesOf(
      (graph.linkGaps?.unreadable ?? []).filter(({ from }) => from === id),
      ({ file, line }) => `${file}:${line}`
    ).map(({ file, line }) => ({ file, line })),
    way,
    wayLines,
    near: new Set([
      ...into.map((edge) => (menuOf(edge) ? barId(edge.from) : edge.from)),
      ...own.map(({ to }) => to)
    ]),
    lines: [...lines.values()]
  }
}

export function linkKey({ from, source, to, label, automatic, condition, place }: PageLink): string {
  return JSON.stringify([from?.id ?? source, to.id, label, automatic, condition, place])
}

const once = (links: PageLink[]): PageLink[] => [...new Map(links.map((link) => [linkKey(link), link])).values()]

/** A sentence about a link. Its end names a page, a menu or a file, and stands out. */
export type Words = { text: string; name: string }

const CONDITIONS: Record<SignInState, string> = { 'signed-in': 'signed in', 'signed-out': 'signed out' }
const menuName = (menu: MenuName): string => (menu === 'sidebar' ? 'sidebar' : 'menu')

/** What you do in a step, such as: Click “Sign in” on /login. */
export function stepWords({ from, menu, to, label, labelFrom, automatic, condition }: PageLink): Words {
  const click = labelFrom === 'row' ? 'Click a row' : label ? `Click “${label}”` : null
  if (menu) {
    return { text: `${click ?? `Go to ${to.address}`} in the`, name: menuName(menu) }
  }
  const start = from?.address ?? ''
  if (!automatic) {
    return click ? { text: `${click} on`, name: start } : { text: `Go from ${start} to`, name: to.address }
  }
  const sent = `you are sent on from ${start} to`
  const text =
    labelFrom === 'saving'
      ? `After saving, ${sent}`
      : click
        ? `${click} on ${start}. You are sent on to`
        : condition
          ? `If ${CONDITIONS[condition]}, ${sent}`
          : `Y${sent.slice(1)}`
  return { text, name: to.address }
}

/** Another link to the page, such as: “Open device” on /alerts/[alertId]. */
export function wayInWords({ from, menu, source, label, labelFrom, automatic, condition }: PageLink): Words {
  const what = labelFrom === 'row' ? 'A row' : label ? `“${label}”` : 'A link'
  if (menu) {
    return { text: `${what} in the`, name: menuName(menu) }
  }
  const name = from?.address ?? source ?? ''
  if (!automatic) {
    return { text: `${what} ${from ? 'on' : 'in'}`, name }
  }
  const when =
    labelFrom === 'saving'
      ? ' after saving'
      : labelFrom === 'row'
        ? ' after a click on a row'
        : label
          ? ` after ${what}`
          : condition
            ? `, if ${CONDITIONS[condition]},`
            : ''
  return { text: `Sent on${when} from`, name }
}

/** A link on the page, such as: “Logs” opens /devices/[deviceId]/logs. */
export function leadsToWords({ to, label, labelFrom, automatic, condition }: PageLink): Words {
  const name = to.address
  const what = labelFrom === 'row' ? 'A row' : label ? `“${label}”` : null
  if (!automatic) {
    return { text: `${what ?? 'A link'} opens`, name }
  }
  const text =
    labelFrom === 'saving'
      ? 'After saving, you are sent on to'
      : what
        ? `${what} sends you on to`
        : condition
          ? `If ${CONDITIONS[condition]}, you are sent on to`
          : 'You are sent on to'
  return { text, name }
}

/** What the panel says instead of steps. Null when there are some. */
export function noStepsText({ page, steps }: Selection): string | null {
  if (page.path !== null) {
    return steps.length === 0 ? 'You can start here.' : null
  }
  return page.gap === NEEDS_NO_LINK
    ? 'It is an error page, or it opens over another page.'
    : 'Links that could not be read may still lead here.'
}

/** What a screen reader says once the page is selected. */
export function selectedText({ page, steps }: Selection): string {
  const way =
    page.path === null
      ? page.gap
      : steps.length === 0
        ? 'You can start here'
        : `${countText(steps.length, 'step')} ${steps.length === 1 ? 'leads' : 'lead'} there`
  return `${page.address} selected. ${way}.`
}
