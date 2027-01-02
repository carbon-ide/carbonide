import { isSymbol, type DataModel, type Graph, type GraphNode, type ModelUse, type ModelUseKind, type NodeUse } from '../../../../shared/graph'
import { baseName } from '../heads'

/**
 * What makes a page work, worked out from the code alone. The same code always gives the same groups, whatever order its
 * files were read in, so every list here is sorted. Written names only change what a group is called.
 *
 * A page has processes, a process has steps, and a step has functions.
 */

/** Where code runs. */
export type Place = 'Screen' | 'Server' | 'Background'

export type Step = {
  /** The function that the step begins with. */
  lead: string
  place: Place
  /** All of its functions, the lead first. */
  functions: string[]
}

export type Process = {
  key: string
  /** The function that gives the process its name when nobody wrote one. */
  lead: string
  /** Where it begins. Functions that share a helper are one process, and it can begin in several places. */
  starts: Place[]
  steps: Step[]
  /** Small functions of a screen that do nothing together. They have no steps. */
  isRest: boolean
  asked: Asked
}

/** The actions that a process asks a handler for, by the id of the handler. One that is asked for everything is not in it. */
export type Asked = ReadonlyMap<string, ReadonlySet<string>>

/** `isJob` is a job that is left for later, such as a message in a queue. */
export type Way = { from: string; to: string; isJob: boolean }

export type PageProcesses = {
  processes: Process[]
  /** Between processes, by their keys. */
  ways: Way[]
  /** The functions of the page and of the components that are the screen. They are in no process. */
  screen: string[]
  /** The processes, by their keys, that those functions leave a job. */
  jobs: string[]
}

export type CodeIndex = {
  graph: Graph
  nodes: ReadonlyMap<string, GraphNode>
  /** What each function uses, with the functions inside it. Everyday code is not in it. */
  uses: ReadonlyMap<string, Link[]>
  children: ReadonlyMap<string, string[]>
  topLevel: ReadonlyMap<string, GraphNode[]>
  everyday: ReadonlySet<string>
  pages: Map<string, PageProcesses>
  models: ReadonlyMap<string, DataModel>
  /** What each function does with models itself. */
  modelUses: ReadonlyMap<string, ModelUse[]>
  /** The actions that a handler calls a function for, by both ids. A call that can be for any action is not in it. */
  callActions: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>
  /** The same as `modelUses`, with what everyday code does for it. */
  knownUses: Map<string, ModelKinds>
}

export type ModelKinds = ReadonlyMap<string, ReadonlySet<ModelUseKind>>

type Link = { to: string; kind: NodeUse['kind'] | 'inside' }

/** Code that so many files, or so many functions, use is a tool such as a button. It says nothing about one process. */
const EVERYDAY_FILES = 5
const EVERYDAY_FUNCTIONS = 8
/** Fewer functions than this, without a request or a model, are only a part of the screen. */
const SMALL = 4

/** The folder of the Pages Router. Its pages run in the browser too, and its `api` folder has endpoints. */
const PAGES_FOLDER = /^(src\/)?pages\//
/** What Next.js runs only on the server for a page of that folder. The rest of the page also runs in the browser. */
const DATA_FUNCTIONS = new Set(['getServerSideProps', 'getStaticProps', 'getStaticPaths'])

const isRemote = ({ kind }: Pick<Link, 'kind'>): boolean => kind === 'requests' || kind === 'starts'

/** Whether the text of a request is one for everything that a function does: its name, or the address of an endpoint. */
const isForAll = (text: string, to: GraphNode | undefined): boolean => text === to?.label || /^([A-Z]+ )?\//.test(text)

/** A server action is called like any other function, but it runs on the server. */
function kindOf(nodes: ReadonlyMap<string, GraphNode>, from: GraphNode, { kind, to }: NodeUse): NodeUse['kind'] {
  const isAction = (kind === 'calls' || kind === 'passes') && to !== null && nodes.get(to)?.code?.serverAction
  return isAction && !from.code?.serverAction ? 'requests' : kind
}

function push<K, T>(lists: Map<K, T[]>, key: K, value: T): void {
  const list = lists.get(key)
  if (list) {
    list.push(value)
  } else {
    lists.set(key, [value])
  }
}

export function codeIndex(graph: Graph): CodeIndex {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const topLevel = new Map<string, GraphNode[]>()
  const children = new Map<string, string[]>()
  const users = new Map<string, { files: Set<string>; functions: Set<string> }>()
  const remote = new Set<string>()
  /** Handlers that a request or a job asks for an action. They do several things. */
  const withActions = new Set<string>()
  for (const node of graph.nodes) {
    if (!isSymbol(node.kind) || node.file === null || node.parent === null) {
      continue
    }
    if (node.parent === `file:${node.file}`) {
      push(topLevel, node.file, node)
    } else {
      push(children, node.parent, node.id)
    }
    for (const use of node.code?.uses ?? []) {
      const { to } = use
      if (to === null || to === node.id) {
        continue
      }
      const kind = kindOf(nodes, node, use)
      if (kind === 'requests' || kind === 'starts') {
        remote.add(to)
        if (!isForAll(use.text, nodes.get(to))) {
          withActions.add(to)
        }
        // Only code that runs in the same place shows whether something is a tool.
        continue
      }
      const known = users.get(to) ?? { files: new Set(), functions: new Set() }
      users.set(to, known)
      known.functions.add(node.id)
      if (nodes.get(to)?.file !== node.file) {
        known.files.add(node.file)
      }
    }
  }
  children.forEach((ids) => ids.sort())
  const everyday = new Set(
    [...users].flatMap(([id, { files, functions }]) =>
      files.size >= EVERYDAY_FILES || functions.size >= EVERYDAY_FUNCTIONS ? [id] : []
    )
  )
  const uses = new Map<string, Link[]>()
  const endpointFiles = new Set(graph.nodes.flatMap(({ kind, file }) => (kind === 'endpoint' ? [file] : [])))
  // The function of an endpoint can have the same name, but it does one thing.
  const isHandler = ({ label, file }: GraphNode): boolean => label === 'handler' && !endpointFiles.has(file)
  /** What several cloud functions call says nothing about one of them. */
  const isShared = (to: string): boolean => [...(users.get(to)?.functions ?? [])].filter((from) => isHandler(nodes.get(from)!)).length > 1
  for (const node of graph.nodes) {
    const { id, code } = node
    // The entry of a cloud function that hands out work can do many things. Each belongs to the request that asks for it.
    const isEntry = isHandler(node) && remote.has(id)
    // A tool that a request leads to says nothing about the other handlers that call it, unless they have actions too.
    const isHandedOut = (to: string | null): boolean =>
      to !== null && to !== id && remote.has(to) && !everyday.has(to) && (withActions.has(id) || !isShared(to))
    const handsOut = isEntry && code?.uses.some(({ kind, to }) => kind === 'calls' && isHandedOut(to)) === true
    const links = new Map<string, Link>()
    for (const child of handsOut ? [] : (children.get(id) ?? [])) {
      links.set(child, { to: child, kind: 'inside' })
    }
    for (const use of code?.uses ?? []) {
      const { to } = use
      const kind = kindOf(nodes, node, use)
      // The jobs and requests that it sends itself are in no other function.
      if (handsOut && !isRemote({ kind })) {
        continue
      }
      if (to === null || to === id || !nodes.has(to) || (everyday.has(to) && kind !== 'requests' && kind !== 'starts')) {
        continue
      }
      const known = links.get(to)
      if (!known || known.kind === 'inside') {
        links.set(to, { to, kind })
      }
    }
    if (links.size > 0) {
      uses.set(id, [...links.values()].sort((a, b) => (a.to < b.to ? -1 : 1)))
    }
  }
  const models = new Map((graph.data?.models ?? []).map((model) => [model.name, model]))
  const modelUses = new Map<string, ModelUse[]>()
  for (const use of graph.data?.uses ?? []) {
    if (models.has(use.model)) {
      push(modelUses, use.from, use)
    }
  }
  const callActions = new Map<string, Map<string, readonly string[]>>()
  for (const { from, to, actions } of graph.data?.calls ?? []) {
    callActions.set(from, (callActions.get(from) ?? new Map<string, readonly string[]>()).set(to, actions))
  }
  return { graph, nodes, uses, children, topLevel, everyday, pages: new Map(), models, modelUses, callActions, knownUses: new Map() }
}

const linksOf = (index: CodeIndex, id: string): Link[] => index.uses.get(id) ?? []

/** Everything that runs because of some functions. It does not go into `stops`, or on to jobs for later. */
function reach(index: CodeIndex, from: readonly string[], stops: (id: string) => boolean): Set<string> {
  const seen = new Set(from)
  const waiting = [...from]
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    for (const link of linksOf(index, id)) {
      if (link.kind !== 'starts' && !seen.has(link.to) && !stops(link.to)) {
        seen.add(link.to)
        waiting.push(link.to)
      }
    }
  }
  return seen
}

/** The functions that stand for a file: what it exports, or else everything in it. */
function entriesOf(index: CodeIndex, file: string): string[] {
  const all = index.topLevel.get(file) ?? []
  const exported = all.filter(({ code }) => code?.exported)
  return (exported.length > 0 ? exported : all).map(({ id }) => id).sort()
}

export function pageProcesses(index: CodeIndex, page: string): PageProcesses {
  const known = index.pages.get(page)
  if (known) {
    return known
  }
  const node = index.nodes.get(page)
  const file = node?.file
  const own = file ? entriesOf(index, file) : []
  // The file of a page can only pass on a component of another file, which then says where that one runs.
  const passedOn = index.graph.pageFunctions?.[page]
  const other = passedOn === undefined ? undefined : index.nodes.get(passedOn)
  const isClient = other !== undefined && index.nodes.get(`file:${other.file}`)?.badges.includes('client') === true
  const isServer = (id: string): boolean =>
    PAGES_FOLDER.test(file ?? '')
      ? DATA_FUNCTIONS.has(index.nodes.get(id)!.label)
      : node?.badges.includes('server') === true && (!isClient || own.includes(id))
  const found = file ? findProcesses(index, other ? [...own, other.id] : own, isServer) : { processes: [], ways: [], screen: [], jobs: [] }
  index.pages.set(page, found)
  return found
}

function findProcesses(index: CodeIndex, pageFunctions: string[], isServer: (id: string) => boolean): PageProcesses {
  const { nodes, children, everyday } = index
  // Most pages only check who is there, load something and show one component. That component is the screen.
  const around = new Set(pageFunctions)
  const beforeScreen = new Set<string>()
  /** The part of it that runs on the server. The rest runs in the browser, such as a hook of a client page. */
  const onServer = new Set<string>()
  let hub = pageFunctions
  /** Everything below a client component runs in the browser, also on a page that runs on the server. */
  let inBrowser = false
  for (;;) {
    const links = hub.flatMap((id) => linksOf(index, id)).filter(({ to }) => !around.has(to))
    const shown = [...new Set(links.filter(({ kind }) => kind === 'shows').map(({ to }) => to))]
    const own = hub.flatMap((id) => children.get(id) ?? [])
    const isScreen = own.length > 0 || shown.length !== 1
    const isPage = hub === pageFunctions
    // What a page calls before its one component counts, also when many pages call it, such as a check of who is signed in.
    const withEveryday = isPage && !isScreen
    // A page or a server component can be the screen itself and still run on the server, such as one that shows several components.
    for (const id of !isScreen ? hub : inBrowser ? [] : hub.filter(isServer)) {
      const node = nodes.get(id)!
      for (const use of node.code?.uses ?? []) {
        const { kind, to } = use
        const isAsked = isRemote({ kind: kindOf(nodes, node, use) })
        // A job for later runs in the background, so it has its process further down.
        if (to !== null && kind !== 'shows' && kind !== 'starts' && nodes.has(to) && !around.has(to) && (withEveryday || isAsked || !everyday.has(to))) {
          beforeScreen.add(to)
          // What the browser asks for, such as an endpoint, answers on the server.
          if ((isServer(id) && !inBrowser) || isAsked) {
            onServer.add(to)
          }
        }
      }
    }
    if (isScreen) {
      break
    }
    hub = shown
    around.add(shown[0]!)
    inBrowser ||= nodes.get(`file:${nodes.get(shown[0]!)?.file}`)?.badges.includes('client') === true
  }
  const isHub = (id: string): boolean => around.has(id)
  const worksAlone = new Map<string, boolean>()
  /** Whether it asks the server for something, leaves it a job, or uses a model. */
  const works = (id: string): boolean => linksOf(index, id).some(isRemote) || usesOf(index, id).size > 0
  /** The same, with everything that it leads to. */
  const hasWork = (id: string): boolean => {
    const before = worksAlone.get(id)
    if (before !== undefined) {
      return before
    }
    const found = [...reach(index, [id], isHub)].some(works)
    worksAlone.set(id, found)
    return found
  }

  const ownFunctions = new Set(hub.flatMap((id) => children.get(id) ?? []))
  const usedByHub = hub.flatMap((id) => linksOf(index, id)).filter(({ kind }) => kind !== 'starts')
  const used = new Set(usedByHub.map(({ to }) => to))
  /** What the page or the screen uses itself. A function that is only written inside it does not count. */
  const usedItself = new Set([...beforeScreen, ...usedByHub.flatMap(({ kind, to }) => (kind === 'inside' ? [] : [to]))])
  /** What the screen asks for itself, outside of its functions. */
  const answers = new Set(usedByHub.filter(isRemote).map(({ to }) => to))
  /** Functions that share a helper are one process, and it can begin in both places. */
  const startOf = (entry: string): Place => (onServer.has(entry) || answers.has(entry) ? 'Server' : 'Screen')
  const seeds = [
    ...new Set([
      ...beforeScreen,
      ...answers,
      ...ownFunctions,
      ...[...used].filter((id) => !isHub(id) && (hasWork(id) || (children.get(id) ?? []).length > 0))
    ])
  ].sort()
  const reached = new Map(seeds.map((seed) => [seed, reach(index, [seed], isHub)]))
  const entries = new Set(
    seeds.filter((seed) =>
      seeds.every((other) => {
        // Two that lead to each other count as one, which begins with the first by name.
        const isBelow = other !== seed && reached.get(other)!.has(seed)
        return !isBelow || (reached.get(seed)!.has(other) && seed < other)
      })
    )
  )

  /** The part on this side of the first request. */
  const isLocal = (from: string): Set<string> => {
    const seen = new Set([from])
    const waiting = [from]
    for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
      for (const link of linksOf(index, id)) {
        if (!isRemote(link) && !seen.has(link.to) && !isHub(link.to)) {
          seen.add(link.to)
          waiting.push(link.to)
        }
      }
    }
    return seen
  }
  // What several processes need, and what does some work, is a process that they share.
  for (;;) {
    const owners = new Map<string, string[]>()
    for (const entry of [...entries].sort()) {
      const seen = new Set([entry])
      const waiting = [entry]
      for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
        push(owners, id, entry)
        for (const link of linksOf(index, id)) {
          if (!isRemote(link) && !seen.has(link.to) && !isHub(link.to) && !entries.has(link.to)) {
            seen.add(link.to)
            waiting.push(link.to)
          }
        }
      }
    }
    const shared = [...owners].filter(([id, own]) => own.length > 1 && hasWork(id)).map(([id]) => id)
    const first = shared.filter((id) => !shared.some((other) => other !== id && isLocal(other).has(id) && !isLocal(id).has(other)))
    const added = first.length > 0 ? first : shared.slice(0, 1)
    if (added.length === 0) {
      break
    }
    for (const id of added) {
      entries.add(id)
      // What only the server part needs runs there too, unless the page or the screen also uses it itself.
      if (!usedItself.has(id) &&owners.get(id)!.every((entry) => startOf(entry) === 'Server')) {
        onServer.add(id)
      }
    }
  }

  const isEntry = (id: string): boolean => entries.has(id)
  const closures = new Map([...entries].sort().map((entry) => [entry, reach(index, [entry], (id) => isHub(id) || isEntry(id))]))
  const worksItself = (entry: string): boolean => [...closures.get(entry)!].some(works)
  const entriesUsedBy = (entry: string): string[] => [
    ...new Set([...closures.get(entry)!].flatMap((id) => linksOf(index, id).map(({ to }) => to)).filter((to) => to !== entry && isEntry(to)))
  ]

  const groupOf = new Map([...closures.keys()].map((entry) => [entry, entry]))
  const rootOf = (entry: string): string => {
    const above = groupOf.get(entry)!
    return above === entry ? entry : rootOf(above)
  }
  const join = (a: string, b: string): void => {
    const [first, second] = [rootOf(a), rootOf(b)].sort() as [string, string]
    groupOf.set(second, first)
  }
  const idle = [...closures.keys()].filter((entry) => !worksItself(entry))
  const byHelper = new Map<string, string[]>()
  for (const entry of idle) {
    const needed = entriesUsedBy(entry)
    if (needed.length === 1) {
      // It only leads to another one, so it is a way to begin that one.
      join(entry, needed[0]!)
    } else if (needed.length === 0) {
      closures.get(entry)!.forEach((id) => push(byHelper, id, entry))
    }
  }
  // Without a request or a model, functions belong together when they share one that is not used everywhere.
  byHelper.forEach((own) => own.slice(1).forEach((entry) => join(own[0]!, entry)))

  const members = new Map<string, string[]>()
  for (const entry of closures.keys()) {
    push(members, rootOf(entry), entry)
  }
  const size = (id: string): number => closures.get(id)!.size
  const leadOf = (own: readonly string[]): string =>
    [...own].sort((a, b) => Number(worksItself(b)) - Number(worksItself(a)) || size(b) - size(a) || (a < b ? -1 : 1))[0]!

  const processes: Array<Omit<Process, 'asked'>> = []
  const rest: string[] = []
  const processOf = new Map<string, string>()
  for (const [root, own] of [...members].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const functions = [...new Set(own.flatMap((entry) => [...closures.get(entry)!]))].sort()
    const isNeeded = own.some((entry) => worksItself(entry) || beforeScreen.has(entry) || answers.has(entry))
    if (functions.length < SMALL && !isNeeded) {
      rest.push(...own)
      continue
    }
    const starts = [...new Set(own.map(startOf))].sort()
    processes.push({ key: root, lead: leadOf(own), starts, steps: stepsOf(index, own, functions, startOf), isRest: false })
    own.forEach((entry) => processOf.set(entry, root))
  }

  const ways = new Map<string, Way>()
  const addWay = (from: string, to: string, isJob: boolean): void => {
    if (from !== to) {
      ways.set(JSON.stringify([from, to, isJob]), { from, to, isJob })
    }
  }
  /** A job for later is a process of its own, because other pages and clocks can start it too. */
  const jobOf = (to: string): string => {
    if (!processOf.has(to)) {
      processOf.set(to, to)
      const functions = [...reach(index, [to], (other) => isHub(other) || isEntry(other))].sort()
      processes.push({ key: to, lead: to, starts: ['Background'], steps: stepsOf(index, [to], functions, () => 'Background'), isRest: false })
    }
    return processOf.get(to)!
  }
  const left = [...around].flatMap((id) => linksOf(index, id)).flatMap(({ kind, to }) => (kind === 'starts' && !isHub(to) ? [to] : []))
  const jobs = [...new Set(left.sort().map(jobOf))]
  for (let at = 0; at < processes.length; at += 1) {
    const { key, steps } = processes[at]!
    for (const id of steps.flatMap(({ functions }) => functions)) {
      for (const { kind, to } of linksOf(index, id)) {
        if (kind === 'starts') {
          addWay(key, jobOf(to), true)
        } else if (processOf.has(to) && isEntry(to)) {
          addWay(key, processOf.get(to)!, false)
        }
      }
    }
  }
  // Components and functions of the screen that are in no process are still a part of it.
  const taken = new Set(processes.flatMap(({ steps }) => steps.flatMap(({ functions }) => functions)))
  const others = [...new Set([...rest, ...[...used].filter((id) => !isHub(id) && !taken.has(id))])].sort()
  if (others.length > 0) {
    const steps: Step[] = others.map((lead) => ({ lead, place: 'Screen', functions: [lead] }))
    processes.push({ key: 'rest', lead: others[0]!, starts: ['Screen'], steps, isRest: true })
  }
  const onPage = new Set([...around, ...processes.flatMap(({ steps }) => steps.flatMap(({ functions }) => functions))])
  const askedBy = ({ key, steps }: Omit<Process, 'asked'>): Asked => {
    const own = new Set(steps.flatMap(({ functions }) => functions))
    const asked = new Map<string, Set<string>>()
    for (const id of own) {
      if (!index.callActions.has(id) && !index.modelUses.get(id)?.some(({ actions }) => actions)) {
        continue
      }
      const actions = new Set<string>()
      for (const from of onPage) {
        const node = nodes.get(from)!
        for (const use of from === id ? [] : (node.code?.uses ?? [])) {
          const kind = use.to === id ? kindOf(nodes, node, use) : null
          // All that lead to a process of its own ask that one. Any other handler is in each process that asks it. What the
          // page or the screen asks itself is in no process, so it counts wherever the handler is.
          const isHere = isEntry(id) || isHub(from) || (kind === 'starts' ? key === id : own.has(from))
          if ((kind === 'requests' || kind === 'starts') && isHere) {
            actions.add(use.text)
          }
        }
      }
      // Without an action, the handler can do anything.
      if (actions.size > 0 && ![...actions].some((text) => isForAll(text, nodes.get(id)))) {
        asked.set(id, actions)
      }
    }
    return asked
  }
  return { processes: processes.map((process) => ({ ...process, asked: askedBy(process) })), ways: [...ways.values()], screen: [...around], jobs }
}

/** A step begins where a process does, where it asks another place for something, and where that place answers. */
function stepsOf(index: CodeIndex, entries: readonly string[], functions: readonly string[], startOf: (entry: string) => Place): Step[] {
  const start = startOf(entries[0]!)
  const inside = new Set(functions)
  const leads = new Set(entries)
  for (const id of functions) {
    for (const link of linksOf(index, id)) {
      if (isRemote(link)) {
        // On the server, a function that only passes a request on is no step of its own.
        if (inside.has(link.to)) leads.add(link.to)
        if (index.nodes.get(id)?.parent?.startsWith('fn:')) leads.add(id)
      }
    }
  }
  if (start === 'Background') {
    // The code of a job runs in one place, so its steps are the larger things that it does.
    const isBig = (id: string): boolean => reach(index, [id], (other) => !inside.has(other)).size > 3
    let level = [...entries]
    for (let depth = 0; depth < 2; depth += 1) {
      level = level.flatMap((id) => linksOf(index, id).flatMap(({ kind, to }) => (kind !== 'requests' && inside.has(to) && isBig(to) ? [to] : [])))
      level.forEach((id) => leads.add(id))
    }
  }
  const places = new Map<string, Place>()
  const waiting = entries.map((id) => ({ id, place: startOf(id) }))
  for (let next = waiting.shift(); next; next = waiting.shift()) {
    const { id, place } = next
    if (places.has(id)) {
      continue
    }
    places.set(id, place)
    for (const link of linksOf(index, id)) {
      if (inside.has(link.to) && link.kind !== 'starts') {
        waiting.push({ id: link.to, place: link.kind === 'requests' && place === 'Screen' ? 'Server' : place })
      }
    }
  }
  const order = [...places.keys()]
  return [...leads]
    .sort((a, b) => order.indexOf(a) - order.indexOf(b))
    .map((lead) => {
      const own = reach(index, [lead], (id) => !inside.has(id) || leads.has(id))
      own.delete(lead)
      return { lead, place: places.get(lead) ?? start, functions: [lead, ...[...own].sort()] }
    })
}

/** The ways between functions, or between what they stand for. */
export function waysBetween(index: CodeIndex, steps: readonly Step[]): Way[] {
  const leads = new Set(steps.map(({ lead }) => lead))
  const ways = new Map<string, Way>()
  for (const { lead, functions } of steps) {
    for (const { kind, to } of functions.flatMap((id) => linksOf(index, id))) {
      if (leads.has(to) && to !== lead) {
        ways.set(JSON.stringify([lead, to]), { from: lead, to, isJob: kind === 'starts' })
      }
    }
  }
  return [...ways.values()]
}

/** What one function leads to inside a step, from the closest to the farthest. */
export function functionsBelow(index: CodeIndex, from: string, inside: ReadonlySet<string>): string[] {
  const seen = new Set([from])
  for (const id of seen) {
    for (const { to } of linksOf(index, id)) {
      if (inside.has(to)) {
        seen.add(to)
      }
    }
  }
  return [...seen]
}

/**
 * Everyday code is on no map, so what it does with a model counts for the function that calls it. With `asked`, a handler
 * only counts for these actions.
 */
function usesOf(index: CodeIndex, id: string, asked?: ReadonlySet<string>): ModelKinds {
  const known = asked ? undefined : index.knownUses.get(id)
  if (known) {
    return known
  }
  const found = new Map<string, Set<ModelUseKind>>()
  const seen = new Set([id])
  const isAsked = (actions: readonly string[] | undefined): boolean => !asked || !actions || actions.some((action) => asked.has(action))
  for (const own of seen) {
    for (const { model, kind, actions } of index.modelUses.get(own) ?? []) {
      if (own !== id || isAsked(actions)) {
        found.set(model, (found.get(model) ?? new Set<ModelUseKind>()).add(kind))
      }
    }
    const node = index.nodes.get(own)
    for (const use of node?.code?.uses ?? []) {
      if (use.to !== null && index.everyday.has(use.to) && kindOf(index.nodes, node!, use) === 'calls') {
        if (own === id && !isAsked(index.callActions.get(id)?.get(use.to))) {
          continue
        }
        seen.add(use.to)
      }
    }
    if (own !== id) {
      index.children.get(own)?.forEach((child) => seen.add(child))
    }
  }
  if (!asked) {
    index.knownUses.set(id, found)
  }
  return found
}

/** What some functions do with models, by the name of the model. `asked` is what their process asks of its handlers. */
export function modelsOf(index: CodeIndex, functions: readonly string[], asked?: Asked): Array<[string, ReadonlySet<ModelUseKind>]> {
  const found = new Map<string, Set<ModelUseKind>>()
  for (const id of functions) {
    usesOf(index, id, asked?.get(id)).forEach((kinds, model) => found.set(model, new Set([...(found.get(model) ?? []), ...kinds])))
  }
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1))
}

/** `submitMove` is "Submit move". */
function spaced(name: string): string {
  const words = name
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim()
    .split(/\s+/)
    .map((word) => (/^[A-Z\d]{2,}$/.test(word) ? word : word.toLowerCase()))
    .join(' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** A name for a function that says what it is for, as far as its code does. */
export function readableName({ nodes, graph, topLevel }: CodeIndex, id: string): string {
  const node = nodes.get(id)!
  const isMethod = /^[A-Z]+$/.test(node.label)
  // An endpoint in the `pages` folder is one function with any name. Its file can export others, such as a helper.
  const own = topLevel.get(node.file ?? '') ?? []
  const exported = PAGES_FOLDER.test(node.file ?? '') ? own.filter(({ code }) => code?.exported) : []
  // A call such as `withAuth(handler)` can export it.
  const isHandler = own.includes(node) && (node.label === 'handler' || node.label === 'default')
  const isWhole = isHandler || (exported.length === 1 && exported.includes(node))
  const endpoint = (isMethod || isWhole) && graph.nodes.find(({ kind, file }) => kind === 'endpoint' && file === node.file)
  if (endpoint) {
    return isWhole ? endpoint.label : `${node.label} ${endpoint.label}`
  }
  if (node.label === 'handler' && node.file) {
    const folder = node.file.split('/').at(-2)
    return spaced(baseName(node.file) === 'handler.ts' && folder ? folder : node.label)
  }
  return spaced(node.label)
}
