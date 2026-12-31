import type { GraphEdge, LayoutMenu, PageDistance, PageFlow, SignInArea } from '../../../shared/graph'
import type { Structural } from './routes'

/** A redirect of a layout, `middleware` or `proxy`, and the pages that it sends visitors away from. */
export type Check = {
  to: string
  file: string
  line: number
  /** Whether it sends away exactly the visitors who are not signed in. */
  isSignIn: boolean
  pages: readonly string[]
  /** The folder of the layout. `middleware` and `proxy` have none, because their folder says nothing. */
  dir?: string
}

/** A way from one page to another, with the clicks that it takes. */
export type Step = { from: string; to: string; clicks: 0 | 1 }

/** The links of a layout, in the order of the code. */
export type MenuLink = { layout: string; to: string; inSidebar: boolean }

type Input = {
  structural: readonly Structural[]
  edges: readonly GraphEdge[]
  checks: readonly Check[]
  steps: readonly Step[]
  menuLinks: readonly MenuLink[]
}

export function readFlow(input: Input): PageFlow {
  const menus = menusOf(input.menuLinks)
  return {
    areas: areasOf(input.checks, input.structural),
    menus,
    distances: distancesFrom(startsOf(input, menus), input.steps)
  }
}

/** The ids of the pages below a layout. */
export function pagesBelow(layout: Structural, structural: readonly Structural[]): string[] {
  const below = structural.filter(({ kind, dir }) => kind === 'route' && isInside(dir, layout.dir))
  return [...new Set(below.map(({ id }) => id))]
}

function isInside(dir: string, outer: string): boolean {
  return dir === outer || dir.startsWith(`${outer}/`)
}

/** Checks that send to the same page and share a page are one area. */
function areasOf(checks: readonly Check[], structural: readonly Structural[]): SignInArea[] {
  const areas: SignInArea[] = []
  const order = new Map(structural.map(({ id }, index) => [id, index]))
  const add = (signInNeeded: boolean): void => {
    for (const { to, file, line, isSignIn, pages } of checks) {
      if (isSignIn !== signInNeeded) {
        continue
      }
      // The page where visitors are sent cannot send them there. Where sign-in is needed, an unclear check adds nothing.
      const needed = signInNeeded ? [] : areas.filter((area) => area.signInNeeded && area.to === to)
      const left = pages.filter((page) => page !== to && !needed.some((area) => area.pages.includes(page)))
      if (left.length === 0) {
        continue
      }
      const same = areas.filter(
        (area) => area.signInNeeded === signInNeeded && area.to === to && area.pages.some((page) => left.includes(page))
      )
      const places = [...same.flatMap((area) => area.checks), { file, line }]
      const merged: SignInArea = {
        name: null,
        signInNeeded,
        to,
        pages: [...new Set([...same.flatMap((area) => area.pages), ...left])],
        checks: places.filter(
          (place, index) => places.findIndex((other) => other.file === place.file && other.line === place.line) === index
        )
      }
      const [first] = same
      areas.splice(first ? areas.indexOf(first) : areas.length, first ? 1 : 0, merged)
      same.slice(1).forEach((area) => areas.splice(areas.indexOf(area), 1))
    }
  }
  add(true)
  add(false)
  for (const area of areas) {
    area.pages.sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0))
    // A layout that sends visitors away from all of these pages names them better than the folder of its only page.
    const dirs = checks.flatMap(({ to, dir, isSignIn, pages }) =>
      dir !== undefined &&
      isSignIn === area.signInNeeded &&
      to === area.to &&
      area.pages.every((page) => pages.includes(page))
        ? [dir]
        : []
    )
    const ofPages = area.pages.flatMap((page) => structural.find(({ id }) => id === page)?.dir ?? [])
    area.name = sharedFolder(dirs.length > 0 ? dirs : ofPages)
  }
  return areas
}

/** The last folder that all of them are in, without the folder of all pages. */
function sharedFolder(dirs: readonly string[]): string | null {
  const byPage = dirs.map((dir) => dir.split('/'))
  const [first = []] = byPage
  const end = first.findIndex((name, index) => byPage.some((parts) => parts[index] !== name))
  const shared = end < 0 ? first : first.slice(0, end)
  // `app` or `src/app`
  const root = first[0] === 'src' ? 2 : 1
  return shared.length > root ? (shared.at(-1) ?? null) : null
}

function menusOf(links: readonly MenuLink[]): LayoutMenu[] {
  const layouts = [...new Set(links.map(({ layout }) => layout))]
  return layouts.map((layout) => {
    const own = links.filter((link) => link.layout === layout)
    // A single link next to a sidebar, such as the logo, does not change what the group is.
    const inSidebar = own.filter((link) => link.inSidebar).length
    return {
      layout,
      name: inSidebar * 2 > own.length ? 'sidebar' : 'menu in the layout',
      pages: [...new Set(own.map(({ to }) => to))]
    }
  })
}

/** `/` and the pages where signed-out visitors are sent. Without `/`, what the outermost layout with links leads to. */
function startsOf({ structural, edges, checks }: Input, menus: readonly LayoutMenu[]): string[] {
  const signIn = [
    ...checks.flatMap(({ isSignIn, to }) => (isSignIn ? [to] : [])),
    ...edges.flatMap(({ to, link }) => (link?.automatic && link.condition === 'signed-out' ? [to] : []))
  ]
  if (structural.some(({ id }) => id === 'route:/')) {
    return ['route:/', ...signIn]
  }
  const dirs = new Map(structural.map(({ id, dir }) => [id, dir]))
  const outermost = menus.filter(({ layout }) => {
    const dir = dirs.get(layout) ?? ''
    return !menus.some((other) => {
      const outer = dirs.get(other.layout) ?? ''
      return outer !== dir && isInside(dir, outer)
    })
  })
  return [...outermost.flatMap(({ pages }) => pages), ...signIn]
}

/**
 * The fewest clicks to each page. Of the paths with the fewest clicks, it takes the one with the fewest pages, and of
 * those the first one by the ids of its pages.
 */
function distancesFrom(starts: readonly string[], steps: readonly Step[]): PageDistance[] {
  const byPage = new Map<string, Step[]>()
  for (const step of steps) {
    const known = byPage.get(step.from)
    if (known) {
      known.push(step)
    } else {
      byPage.set(step.from, [step])
    }
  }
  const open = new Map(starts.map((page) => [page, { page, clicks: 0, path: [page] }]))
  const done = new Map<string, PageDistance>()
  while (open.size > 0) {
    const [next] = [...open.values()].sort(compare)
    if (!next) {
      break
    }
    open.delete(next.page)
    done.set(next.page, next)
    for (const { to, clicks } of byPage.get(next.page) ?? []) {
      const found = { page: to, clicks: next.clicks + clicks, path: [...next.path, to] }
      const known = open.get(to)
      if (!done.has(to) && (!known || compare(found, known) < 0)) {
        open.set(to, found)
      }
    }
  }
  return [...done.values()].sort((left, right) => left.clicks - right.clicks || (left.page < right.page ? -1 : 1))
}

function compare(left: PageDistance, right: PageDistance): number {
  if (left.clicks !== right.clicks || left.path.length !== right.path.length) {
    return left.clicks - right.clicks || left.path.length - right.path.length
  }
  const index = left.path.findIndex((page, at) => page !== right.path[at])
  return index < 0 ? 0 : (left.path[index] ?? '') < (right.path[index] ?? '') ? -1 : 1
}
