import * as ts from 'typescript'
import {
  PART_GROUPS,
  type GraphNode,
  type PageParts,
  type PagePart,
  type PartConnection
} from '../../../shared/graph'
import { detachFromSource } from '../../graph/detach'
import type { Linker } from '../../graph/links'
import { isCode } from '../../graph/discover'
import { isComponentName, unwrap } from '../../graph/uses'
import {
  contains,
  createReader,
  functionsIn,
  given,
  KEEPS_FUNCTIONS,
  MAX_SELF,
  optionsOf,
  truthOf,
  type Env,
  type FunctionValue,
  type NameSource,
  type Value
} from '../../graph/values'
import type { PagePartsSource } from '../types'
import { createRouteMatcher } from './addresses'
import { placeOf, type Place } from './config'
import { createElements, isHandler, nameInObject, nameOfFunction, NO_LABEL, type JsxTag, type Label } from './elements'
import { allFrom, createOrigins, NOWHERE, type Origin } from './origins'
import {
  createOutside,
  isResultUsed,
  isUnusedIn,
  joinReach,
  namesOf,
  reachesOut,
  rootOf,
  runsNamed,
  waitFrom,
  WAITS_FOR_ALL,
  type CallNode,
  type Reach,
  type RunsKept,
  type Waiting
} from './outside'
import { placeKey, type HeldLink } from './pageLinks'
import { groupOf, isBuildingBlock, isListed, isShownInstead, type FunctionFacts, type RunTime } from './partRules'
import type { Structural } from './routes'

export type PagePartsInput = {
  structural: readonly Structural[]
  nodes: readonly GraphNode[]
  sources: ReadonlyMap<string, string>
  linker: Linker
  resolveFile: (from: string, spec: string) => string | null
  /** The id of each function by the place where it starts, see `placeKey`. */
  idByPlace: ReadonlyMap<string, string>
  /** The links of each page. */
  held: ReadonlyMap<string, readonly HeldLink[]>
  basePath: string
}

/** How the code that is being read comes to run. */
type Run = {
  when: RunTime
  label: Label
  /** The attribute that the function was given to, for one without a name. */
  attribute: string
  /** Set when a component of the project got the function and never showed when it runs it. */
  isLost: boolean
  /** How the result of the function is waited for. It counts for the calls that the function only gives back. */
  wait: Waiting
  /** What the code around runs of the list that the function gives back. */
  runsKept?: RunsKept
  /** Set when nothing uses what the function gives back, as for `openMenu(event)` alone. */
  isUnused?: boolean
}

type Shown = {
  id: string
  node: GraphNode | null
  name: string
  file: string
  line: number
  code: ts.Node
  isDirect: boolean
  isBlock: boolean
  actsItself: boolean
  /** The components that show it. */
  shownBy: Set<string>
}

/** A function that can be a part. */
type Candidate = Omit<FunctionFacts, 'runs'> & {
  id: string
  node: GraphNode | null
  name: string
  file: string
  line: number
  runs: Array<{ when: RunTime; isUsed: boolean }>
}

/** A component that is being read, with the place where it is shown. */
type Level = { shown: Shown; at: Place }

/** What a page has before the other pages are known. */
type ReadPage = Extract<PageParts, { isRead: true }>

const MADE: Run = { when: 'made', label: NO_LABEL, attribute: '', isLost: false, wait: 'no' }
/** Hooks that run what they get at once. */
const RUNS_NOW = new Set(['react#useMemo', 'react#useState', 'react#useReducer'])
const RUNS_LATER = new Set(['react#useEffect', 'react#useLayoutEffect', 'react#useInsertionEffect', 'next/server#after'])
/** After so many calls for one page, functions are read without what they get. */
const MAX_CALLS = 2000

/**
 * Reads what the pages are made of. `partRules.ts` decides what is a part and in which group it is. This only follows the
 * code: from the component of a page through the components that it shows and the functions that they run.
 *
 * All pages are read before the first answer, because a part names the other pages that have it. Afterwards only the
 * results are kept, not the source text.
 */
export function createPageParts(input: PagePartsInput): PagePartsSource {
  const pages = new Map<string, Structural>()
  for (const item of input.structural) {
    if (item.kind === 'route' && !pages.has(item.id)) {
      pages.set(item.id, item)
    }
  }
  const results = new Map<string, PageParts>()
  const waiting = [...pages.values()].reverse()
  let read: ((page: Structural) => PageParts) | null = null
  let source: PagePartsInput | null = input

  function readNext(): boolean {
    const page = waiting.pop()
    if (page && source) {
      read ??= createPageReader(source)
      results.set(page.id, detachFromSource(read(page)))
    }
    if (waiting.length > 0) {
      return true
    }
    if (source) {
      source = null
      read = null
      nameOtherPages(results)
    }
    return false
  }

  return { readNext, of: (page) => (source ? null : (results.get(page) ?? null)) }
}

function nameOtherPages(results: ReadonlyMap<string, PageParts>): void {
  const pagesByPart = new Map<string, string[]>()
  for (const result of results.values()) {
    for (const { id } of result.isRead ? result.parts : []) {
      pagesByPart.set(id, [...(pagesByPart.get(id) ?? []), result.page])
    }
  }
  for (const result of results.values()) {
    for (const part of result.isRead ? result.parts : []) {
      part.alsoOn = (pagesByPart.get(part.id) ?? []).filter((page) => page !== result.page)
    }
  }
}

function createPageReader(input: PagePartsInput): (page: Structural) => PageParts {
  const { structural, idByPlace, held } = input
  const reader = createReader(input.sources, input.linker, input.resolveFile)
  const nodes = new Map(input.nodes.map((node) => [node.id, node]))
  const nodeOf = (fn: FunctionValue): GraphNode | null => nodes.get(idByPlace.get(placeKey(fn.node)) ?? '') ?? null
  const isServerAction = (fn: FunctionValue): boolean => nodeOf(fn)?.code?.serverAction === true
  const routeOf = createRouteMatcher(structural, input.basePath)
  const outside = createOutside(reader, routeOf, isServerAction)
  const labels = new Map(structural.map(({ id, label }) => [id, label]))
  const routeFiles = new Map(structural.flatMap(({ kind, id, file }) => (kind === 'endpoint' ? [[id, file]] : [])))
  const elements = createElements(reader)

  return (page) => {
    if (/^(src\/)?pages\//.test(page.file)) {
      return { page: page.id, isRead: false, reason: 'pages folder' }
    }
    if (!isCode(page.file)) {
      return { page: page.id, isRead: false, reason: 'no code' }
    }
    const { shown, candidates, connections, owned, helpers } = readPage(page.file)
    const listed = new Set([...shown.values()].filter(isListed).map(({ id }) => id))
    const groups = new Map([...candidates.values()].map((item) => [item.id, groupOf(item)]))
    const parts: PagePart[] = []
    for (const { id, node, name, file, line } of candidates.values()) {
      const verdict = groups.get(id)
      if (verdict) {
        parts.push({ id, node: node?.id ?? null, name, file, line, alsoOn: [], ...verdict })
      }
    }
    for (const { id, node, name, file, line } of shown.values()) {
      if (listed.has(id)) {
        parts.push({ id, node: node?.id ?? null, name, file, line, alsoOn: [], group: 'shows' })
      }
    }
    for (const { kind, id, file } of structural) {
      if (kind === 'convention' && isShownInstead(file, page.file)) {
        const name = file.slice(file.lastIndexOf('/') + 1)
        const [fn] = functionsIn(reader.exported(file, 'default'))
        const line = fn && fn.env.path === file ? (nodeOf(fn)?.code?.line ?? placeOf(fn.node).line) : 1
        parts.push({ id, node: id, name, file, line, alsoOn: [], group: 'shown instead' })
      }
    }
    const order = (group: string): number => [...PART_GROUPS, 'unclear'].indexOf(group)
    parts.sort((left, right) => order(left.group) - order(right.group))

    const ids = new Set(parts.map(({ id }) => id))
    return {
      page: page.id,
      isRead: true,
      parts,
      connections: [
        ...connections.filter(({ from, to }) => ids.has(from) && ids.has(to)),
        ...linksOf(held.get(page.id) ?? [], { shown, ids, owned })
      ],
      smaller: {
        components: [...shown.values()].filter(({ id }) => !listed.has(id)).length,
        functions: [...helpers].filter((id) => !ids.has(id)).length
      }
    } satisfies ReadPage
  }

  /** Which part has each link. A link in the code of the page itself has none. */
  function linksOf(
    links: readonly HeldLink[],
    { shown, ids, owned }: { shown: ReadonlyMap<string, Shown>; ids: ReadonlySet<string>; owned: ReadonlyMap<string, Set<string>> }
  ): PartConnection[] {
    const found = new Map<string, PartConnection>()
    for (const { to, label, link, holder } of links) {
      const { file, line, labelFrom } = link
      // `<BackLink href="/bikes">` stands in the component that gives the address, also when `BackLink` is only counted.
      const around = [...ids]
        .flatMap((id) => nodes.get(id) ?? [])
        .filter(({ file: path, code }) => path === file && code && code.line <= line && line <= code.endLine)
        .sort((left, right) => (right.code?.line ?? 0) - (left.code?.line ?? 0))[0]
      const holders = around ? [around.id] : partsAround(holder)
      for (const from of holders) {
        const connection: PartConnection = { kind: 'opens', from, to, label, labelFrom, file, line }
        found.set(JSON.stringify(connection), connection)
      }
    }
    return [...found.values()]

    /** The parts that lead to a function, through components that are only counted. */
    function partsAround(holder: string): string[] {
      const open = [...owned].flatMap(([owner, functions]) => (functions.has(holder) ? [owner] : []))
      const around = new Set<string>()
      const seen = new Set(open)
      for (const owner of seen) {
        if (ids.has(owner)) {
          around.add(owner)
        } else {
          shown.get(owner)?.shownBy.forEach((next) => seen.add(next))
        }
      }
      return [...around]
    }
  }

  function readPage(pageFile: string) {
    /** The components by their id. */
    const shown = new Map<string, Shown>()
    const candidates = new Map<string, Candidate>()
    const connections: PartConnection[] = []
    /** The functions that run for each part, and for each component that is only counted. */
    const owned = new Map<string, Set<string>>()
    /** Functions of the project that are no part. */
    const helpers = new Set<string>()
    const visited = new Set<string>()
    const connected = new Set<string>()
    /** The components around the code that is being read, without the page. */
    let levels: readonly Level[] = []
    /** The part whose own code is being read. What it calls belongs to it. */
    let within: Candidate | null = null
    const inside: ts.Node[] = []
    const ran = new Set<ts.Node>()
    /** Functions that components got. Most of them are run by the component. */
    const handed: Array<{ fn: FunctionValue; levels: readonly Level[]; attribute: string; at: Place; isOption: boolean }> = []

    const { originOf, inCall } = createOrigins(
      reader,
      (callee, env) => outside.calledBy(callee, env, false),
      (fn, call, env, wait) => {
        const own = ownPartOf(fn)
        const isPart = own && (isServerAction(fn) || reachesOut(outside.reachOf(fn, reader.argumentsOf(call, env), wait)))
        return isPart ? own.id : null
      }
    )
    const roots = functionsIn(reader.exported(pageFile, 'default'))
    const pageNodes = new Set<ts.Node>(roots.map(({ node }) => node))
    roots.forEach((fn) => enter(fn, null, [], MADE))
    for (const { fn, levels: around, attribute, at, isOption } of handed) {
      if (!ran.has(fn.node)) {
        levels = around
        const how = { at, isUsed: true, wait: waitOfProp(attribute), isOption }
        runFunction(fn, null, [], { ...MADE, when: 'unknown', attribute, isLost: true }, how)
      }
    }
    return { shown, candidates, connections, owned, helpers }

    function connect(connection: PartConnection): void {
      const { kind, from, to, label } = connection
      // The same value can go to a component through several props.
      const key = JSON.stringify([kind, from, to, kind === 'gives' ? '' : label])
      if (from !== to && !connected.has(key)) {
        connected.add(key)
        connections.push(connection)
      }
    }

    /** Reads what a function does, once for each way that it comes to run. */
    function enter(
      fn: FunctionValue,
      values: readonly Value[] | null,
      origins: readonly Origin[],
      run: Run,
      isRepeated = false
    ): void {
      ran.add(fn.node)
      const owner = within?.id ?? levels.at(-1)?.shown.id ?? ''
      owned.set(owner, (owned.get(owner) ?? new Set()).add(placeKey(fn.node)))
      const { body } = fn.node
      if (!body || inside.filter((node) => node === fn.node).length >= MAX_SELF) {
        return
      }
      const isLate = visited.size >= MAX_CALLS
      const env = reader.callOf(fn, isLate ? null : values, isRepeated)
      const around = levels.map(({ shown: { id } }) => id).join(' ')
      const from = isLate ? '' : JSON.stringify(origins.map(describe))
      const id = isLate ? `late ${reader.idOf(fn.node)}` : env.id
      const key = [id, run.when, run.label.text, run.isLost, run.wait, String(run.runsKept ?? false), run.isUnused === true, isLate ? owner : around, within?.id, from].join('\0')
      if (visited.has(key)) {
        return
      }
      visited.add(key)
      inside.push(fn.node)
      inCall(env, isLate ? [] : origins, () => visit(body, env, run))
      inside.pop()
    }

    /** Whether a function only belongs to what is around it, such as a hook or a function in a component. */
    function isHelper(fn: FunctionValue, node: GraphNode | null): boolean {
      const isInner = node === null || (node.parent ?? '').startsWith('fn:')
      return !isServerAction(fn) && (isInner || pageNodes.has(fn.node) || /^use[A-Z\d]/.test(node.label) || isComponentName(node.label))
    }

    /**
     * What a function is called when it can be a part. Null when it only belongs to what is around it. One in an object,
     * such as `bikeApi.getAll`, has no node, but it stands on its own too.
     */
    function ownPartOf(fn: FunctionValue): Pick<Candidate, 'id' | 'node' | 'name' | 'file' | 'line'> | null {
      const node = nodeOf(fn)
      const place = placeOf(fn.node)
      if (node) {
        const { file, line } = node.code ? { file: node.file ?? place.file, line: node.code.line } : place
        return isHelper(fn, node) ? null : { id: node.id, node, name: nameOf(node), file, line }
      }
      const name = nameInObject(fn.node)
      // `queryFn` and `onClick` in an object are for the code that gets the object.
      const isOwn = name !== '' && !isWaitedName(name) && !isComponentName(name) && !/^use[A-Z\d]/.test(name)
      return isOwn ? { id: idWithoutNode(fn.node), node, name, ...place } : null
    }

    function runFunction(
      fn: FunctionValue,
      values: readonly Value[] | null,
      origins: readonly Origin[],
      run: Run,
      {
        at,
        node: atNode,
        isGiven = false,
        isUsed,
        wait,
        runsKept = false,
        isUnused = false,
        isOption = false
      }: {
        at: Place
        node?: ts.Node
        isGiven?: boolean
        isUsed: boolean
        wait: Waiting
        runsKept?: RunsKept
        isUnused?: boolean
        isOption?: boolean
      }
    ): void {
      // A function that is only an option for other code belongs to what is around it.
      const own = isOption && !nodeOf(fn) ? null : ownPartOf(fn)
      const isAction = isServerAction(fn)
      const before = within
      if (own) {
        const reach = isAction ? null : outside.reachOf(fn, values && [...values], wait, runsKept)
        // What a part calls is not listed again, but a server action always is a part of its own.
        const isPart = isAction ? !before?.isServerAction : !before && reach !== null && reachesOut(reach)
        if (isPart) {
          const part = addCandidate({ ...own, isServerAction: isAction }, reach)
          note(part, run, { at, node: atNode, isGiven, isUsed })
          within = part
        } else if (!before) {
          helpers.add(own.id)
        }
      }
      enter(fn, values, origins, { ...run, wait, runsKept, isUnused })
      within = before
    }

    function addCandidate(
      item: Pick<Candidate, 'id' | 'node' | 'name' | 'file' | 'line' | 'isServerAction'>,
      reach: Reach | null
    ): Candidate {
      const known = candidates.get(item.id) ?? { ...item, runs: [], loads: false, sends: false, maySend: false }
      Object.assign(known, joinReach(known, reach ?? { loads: false, sends: false, maySend: false }))
      candidates.set(item.id, known)
      return known
    }

    /** Notes when a function runs, and which component runs it or gets its result. */
    function note(
      part: Candidate,
      run: Run,
      { at, node, isGiven, isUsed }: { at: Place; node?: ts.Node; isGiven: boolean; isUsed: boolean }
    ): void {
      part.runs.push({ when: run.when, isUsed })
      // A building block that only gets a function runs it for the component that gave it.
      let index = levels.length - 1
      while (index >= 0) {
        const shownThere = levels[index]?.shown
        if (shownThere && (!shownThere.isBlock || (!isGiven && node && isInCode(node, shownThere.code)))) {
          break
        }
        index -= 1
      }
      const owner = levels[index]?.shown
      if (!owner) {
        return
      }
      owner.actsItself = true
      if (run.isLost) {
        return
      }
      const block = levels[index + 1]
      const place = block && node && isInCode(node, block.shown.code) ? block.at : at
      const isCause = run.when === 'event' || part.isServerAction
      connect(
        isCause
          ? { kind: 'runs', from: owner.id, to: part.id, label: run.label.text, labelFrom: run.label.from, ...place }
          : { kind: 'gives', from: part.id, to: owner.id, label: '', labelFrom: 'none', ...place }
      )
    }

    function visit(node: ts.Node, env: Env, run: Run): void {
      if (node.kind < ts.SyntaxKind.FirstNode && node.kind !== ts.SyntaxKind.Identifier) {
        return
      }
      if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
        // A function is read where something runs it.
        return
      }
      const go = (inner: ts.Node | undefined): void => {
        if (inner) {
          visit(inner, env, run)
        }
      }
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
        const [condition, yes, no] = ts.isIfStatement(node)
          ? [node.expression, node.thenStatement, node.elseStatement]
          : [node.condition, node.whenTrue, node.whenFalse]
        const truth = truthOf(reader.evaluate(condition, env))
        go(condition)
        go(truth === false ? undefined : yes)
        go(truth === true ? undefined : no)
        return
      }
      if (ts.isBinaryExpression(node)) {
        visitBinary(node, env, run)
        return
      }
      if (ts.isCallExpression(node)) {
        visitCall(node, env, run)
        return
      }
      if (ts.isTaggedTemplateExpression(node)) {
        visitDirect(node, env, run)
        go(node.template)
        return
      }
      if (ts.isJsxElement(node)) {
        visitElement(node.openingElement, node, env, run)
        return
      }
      if (ts.isJsxSelfClosingElement(node)) {
        visitElement(node, null, env, run)
        return
      }
      if (ts.isPropertyAccessExpression(node)) {
        go(node.expression)
        return
      }
      if (ts.isPropertyAssignment(node)) {
        go(node.initializer)
        return
      }
      if (ts.isIdentifier(node)) {
        visitFileJsx(node, env, run)
        return
      }
      ts.forEachChild(node, go)
    }

    function visitBinary(node: ts.BinaryExpression, env: Env, run: Run): void {
      const { kind } = node.operatorToken
      if (kind === ts.SyntaxKind.AmpersandAmpersandToken || kind === ts.SyntaxKind.BarBarToken) {
        const truth = truthOf(reader.evaluate(node.left, env))
        visit(node.left, env, run)
        if (truth !== (kind === ts.SyntaxKind.BarBarToken)) {
          visit(node.right, env, run)
        }
        return
      }
      // A long sum is nested on its left side, too deep to read one inside the other.
      const rights: ts.Expression[] = []
      let current: ts.Expression = node
      while (ts.isBinaryExpression(current) && current.operatorToken.kind === kind) {
        rights.push(current.right)
        current = current.left
      }
      visit(current, env, run)
      rights.reverse().forEach((right) => visit(right, env, run))
    }

    /** JSX that stands in a constant of a file is shown where the constant is used. */
    function visitFileJsx(name: ts.Identifier, env: Env, run: Run): void {
      for (const option of optionsOf(reader.evaluate(name, env))) {
        const key = option.is === 'jsx' ? `jsx ${reader.keyOf(option)} ${levels.map(({ shown: { id } }) => id).join(' ')}` : ''
        if (option.is === 'jsx' && ts.isSourceFile(option.env.node) && !option.isInside && !visited.has(key)) {
          visited.add(key)
          visit(option.node, option.env, run)
        }
      }
    }

    function visitCall(call: ts.CallExpression, env: Env, run: Run): void {
      const callee = unwrap(call.expression)
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        return
      }
      if (ts.isPropertyAccessExpression(callee)) {
        visit(callee.expression, env, run)
      } else if (!ts.isIdentifier(callee)) {
        visit(callee, env, run)
      }
      call.arguments.forEach((argument) => visit(argument, env, run))
      if (ts.isPropertyAccessExpression(callee) && visitMethod(call, callee, env, run)) {
        return
      }
      const called = outside.calledBy(callee, env, run.when === 'event')
      if (called.length > 0) {
        const args = reader.argumentsOf(call, env)
        const origins = call.arguments.map((argument) => (ts.isSpreadElement(argument) ? NOWHERE : originOf(argument, env)))
        const place = placeOf(call)
        const { wait, runsKept } = outside.waitOfCalled(call, called, env)
        for (const fn of called) {
          runFunction(fn, args, origins, run, {
            at: place,
            node: call,
            isGiven: isGiven(callee, env),
            isUsed: isResultUsed(call),
            wait: waitFrom(wait, run.wait),
            runsKept,
            isUnused: isUnusedIn(call, run.isUnused === true)
          })
        }
        return
      }
      visitDirect(call, env, run)
      runArguments(call, callee, env, run)
    }

    /** What a package or an unknown function does with the functions that it gets. */
    function runArguments(call: ts.CallExpression, callee: ts.Expression, env: Env, run: Run): void {
      const names = optionsOf(reader.evaluate(callee, env)).flatMap((option) => (option.is === 'package' ? [option.name] : []))
      if (names.some((name) => KEEPS_FUNCTIONS.has(name)) || WAITS_FOR_ALL.test(callee.getText())) {
        return
      }
      const last = namesOf(callee).at(-1) ?? ''
      const isNow = names.some((name) => RUNS_NOW.has(name))
      const isLater = names.some((name) => RUNS_LATER.has(name))
      const isHook = /^use[A-Z]/.test(last) && !isNow && !isLater
      const next: Run = isLater ? { ...MADE, when: 'later' } : isHook ? { ...MADE, when: 'unknown', attribute: last } : run
      // A hook runs them when it needs them, so its own result says nothing about theirs.
      const ofHanded = isHook || isLater ? 'waited' : outside.waitOfHanded(call, callee, env)
      const ofCall = waitFrom(ofHanded, run.wait)
      // While the page is made, no event has run yet. With `return sortBy(items, 'label')`, the caller decides, but
      // `openMenu(event)` alone uses nothing of `return showMenu(items, event)`.
      const canBeTaken = (ofHanded === 'no' || run.isUnused === true) && run.when !== 'made'
      if (ofCall === 'no' && outside.isInKept(call, env)) {
        return
      }
      const isKept = ofCall === 'no' && outside.isOnlyKept(call, callee, env)
      for (const argument of call.arguments) {
        const inner = ts.isSpreadElement(argument) ? argument.expression : argument
        const value = reader.evaluate(inner, env)
        const options = optionsIn(value)
        // `uniq(dates.map(formatDate))` gets a list that is already made.
        const waited = new Set(outside.isMade(inner, env) ? [] : waitedIn(value).map(({ node }) => node))
        // The names in `mutate(bike, { onSuccess: close })` tell which functions count.
        const isObject = optionsOf(value).some(({ is }) => is === 'object')
        const wait = isObject ? 'waited' : ofCall
        // Only an event runs `onSelect` of a menu that `push` collects, unless other code gets the list, as in `showMenu(items)`.
        const isCollected = isObject && ofCall === 'no' && outside.onlyKeeps(callee, env) && !(canBeTaken && outside.isTaken(call, env))
        const handlers = new Set(isCollected ? waitedIn(value, isHandler, false).map(({ node }) => node) : [])
        for (const fn of runBy(inner, env, run.when === 'event')) {
          // `tasksFor()[0]()` runs what `tasksFor` puts into the list that it gives back.
          const isRun = ofHanded === 'returned entry' && runsNamed(run.runsKept ?? false, outside.keysIn(value, fn))
          // With `for (const job of jobsFor()) job.onSelect()`, the code runs no other method.
          const isPartly = ofHanded === 'returned entry' && typeof run.runsKept === 'object' && run.runsKept.length > 0
          if ((handlers.has(fn.node) || isPartly) && !isRun) {
            continue
          }
          if (isKept && !isRun && !(isObject && waited.has(fn.node))) {
            // Nothing runs `tasks.push(removeFirst)` when nothing runs the list, but a hook that gets it runs `{ queryFn: load }`.
            continue
          }
          // `handleSubmit(save)` and `mutate(bike, { onSuccess: close })` run them for the event.
          runFunction(fn, null, [], next, {
            at: placeOf(inner),
            node: inner,
            isGiven: isGiven(inner, env),
            isUsed: true,
            wait: waited.has(fn.node) ? wait : 'no',
            isOption: options.has(fn)
          })
        }
      }
    }

    /** Runs the callback of a list or a promise with what it gets. */
    function visitMethod(call: ts.CallExpression, callee: ts.PropertyAccessExpression, env: Env, run: Run): boolean {
      const name = callee.name.text
      const [first] = call.arguments
      if (name === 'bind' && reader.evaluate(callee.expression, env).is === 'function') {
        return true
      }
      if (!first || !/^(map|flatMap|forEach|filter|find|some|every|then|catch|finally)$/.test(name)) {
        return false
      }
      const callbacks = runBy(first, env, run.when === 'event')
      if (callbacks.length === 0) {
        return false
      }
      const isList = !/^(then|catch|finally)$/.test(name)
      const from = name === 'catch' || name === 'finally' ? NOWHERE : originOf(callee.expression, env)
      const entry: Origin = isList ? { from: allFrom(from), props: null } : from
      const known = isList ? reader.entryArguments(reader.evaluate(callee.expression, env)) : null
      // `ids.forEach((id) => tasks.push(…))` can fill a list that the function around it gives back, so its caller decides.
      const isForCaller = name === 'forEach' && run.wait === 'all'
      const wait = isForCaller ? 'all' : waitFrom(outside.waitOfHanded(call, callee, env), run.wait)
      for (const fn of callbacks) {
        const how = { at: placeOf(first), node: first, isGiven: isGiven(first, env), isUsed: true, wait, isUnused: run.isUnused }
        if (ownPartOf(fn)) {
          runFunction(fn, null, [entry], run, how)
        } else {
          for (const args of known ?? [null]) {
            enter(fn, args, [entry], { ...run, wait }, isList)
          }
        }
      }
      return true
    }

    /** What the code of a component or of a function in it gets or changes itself, without a function of the project. */
    function visitDirect(call: CallNode, env: Env, run: Run): void {
      const direct = within ? null : outside.directOf(call, env)
      // `setIds((ids) => ids.delete(id))` looks like a change in a transaction. Only `reachOf` knows who waits for it.
      if (!direct || direct.isOfCallback) {
        return
      }
      const how = { at: placeOf(call), node: call, isGiven: false, isUsed: ts.isCallExpression(call) ? isResultUsed(call) : true }
      if (direct.route) {
        const { route, method } = direct.route
        const file = routeFiles.get(route) ?? ''
        const [fn] = [...functionsIn(reader.exported(file, method)), ...functionsIn(reader.exported(file, 'default'))]
        const node = fn ? nodeOf(fn) : null
        const part = addCandidate(
          {
            id: `${route} ${method}`,
            node,
            name: `${method} ${labels.get(route) ?? ''}`,
            file: node?.file ?? file,
            line: node?.code?.line ?? 1,
            isServerAction: false
          },
          direct.reach
        )
        note(part, run, how)
        return
      }
      const { sends, maySend } = direct.reach
      // `() => all.track(id)` only gives something back. The code does not show that it waits for it.
      const loads = direct.reach.loads && !direct.isReturned
      const fn = run.when === 'made' ? null : functionAround(call)
      if ((sends || maySend) && fn) {
        const node = nodes.get(idByPlace.get(placeKey(fn)) ?? '') ?? null
        const place = placeOf(fn)
        const part = addCandidate(
          {
            id: node?.id ?? idWithoutNode(fn),
            node,
            name: node ? nameOf(node) : nameOfFunction(fn) || nameInObject(fn) || run.attribute || 'function',
            file: node?.file ?? place.file,
            line: node?.code?.line ?? place.line,
            isServerAction: false
          },
          direct.reach
        )
        note(part, run, { ...how, ...(run.label.text === '' ? {} : { at: how.at }) })
        return
      }
      const reading = levels.at(-1)?.shown
      if (reading && (loads || sends)) {
        reading.actsItself = true
      }
    }

    /** The function in a component that a call stands in: the outermost one with a name, else the outermost one. */
    function functionAround(call: ts.Node): ts.Node | null {
      const found: ts.Node[] = []
      for (let node = call.parent; node && !ts.isSourceFile(node); node = node.parent) {
        if (!ts.isFunctionLike(node)) {
          continue
        }
        const known = nodes.get(idByPlace.get(placeKey(node)) ?? '')
        const isAround = pageNodes.has(node) || (known && !(known.parent ?? '').startsWith('fn:'))
        if (isAround) {
          break
        }
        found.push(node)
      }
      return found.filter((node) => idByPlace.has(placeKey(node))).at(-1) ?? found.at(-1) ?? null
    }

    function visitElement(tag: JsxTag, element: ts.JsxElement | null, env: Env, run: Run): void {
      const attributes = elements.attributesOf(tag, env)
      let isOfProject = false
      let isHtml = false
      for (const option of elements.tagOptions(tag, env)) {
        isHtml ||= option.is === 'text'
        if (option.is === 'function') {
          isOfProject = true
          const args = given(element ? elements.withChildren(attributes, element, env) : attributes)
          show(option, [args], tag, element, env)
        }
      }
      const cls = isOfProject || isHtml ? null : classOf(tag, env)
      if (cls) {
        isOfProject = true
        show(cls, null, tag, element, env)
      }

      for (const [name, value] of attributes.props) {
        if (name === 'children' || functionsIn(value).length === 0) {
          continue
        }
        const attribute = tag.attributes.properties.find((item) => ts.isJsxAttribute(item) && item.name.getText() === name)
        const inner = attribute && ts.isJsxAttribute(attribute) ? expressionIn(attribute.initializer) : null
        const at = placeOf(attribute ?? tag)
        const isGivenHere = inner ? isGiven(inner, env) : true
        const options = optionsIn(value)
        for (const fn of inner ? runBy(inner, env, isHandler(name)) : functionsIn(value)) {
          const isOption = options.has(fn)
          if (isOfProject) {
            handed.push({ fn, levels, attribute: name, at, isOption })
            continue
          }
          runFunction(fn, null, [], runOf(name, fn, tag, element, env), {
            at,
            node: attribute ?? tag,
            isGiven: isGivenHere,
            isUsed: true,
            wait: waitOfProp(name),
            isOption
          })
        }
      }
      for (const attribute of tag.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attribute)) {
          visit(attribute.expression, env, run)
          continue
        }
        const inner = expressionIn(attribute.initializer)
        // A call that makes a handler, such as `handleSubmit(save)`, does not run it.
        if (inner && !(isHandler(attribute.name.getText()) && ts.isCallExpression(unwrap(inner)))) {
          visit(inner, env, run)
        }
      }
      for (const child of element?.children ?? []) {
        visit(child, env, run)
        const inner = ts.isJsxExpression(child) && child.expression ? unwrap(child.expression) : null
        const isValue = inner && !ts.isCallExpression(inner) && !ts.isJsxElement(inner) && !ts.isJsxSelfClosingElement(inner)
        for (const fn of isValue ? runBy(inner, env, false) : []) {
          if (isOfProject) {
            handed.push({ fn, levels, attribute: 'children', at: placeOf(child), isOption: false })
          } else {
            enter(fn, null, [], { ...run, wait: 'no' })
          }
        }
      }
    }

    /**
     * The functions that run when a value is handed over. `data` of `useQuery({ queryFn: load })` is not `load`, and
     * `form.reset` is not the function that `useForm` got.
     */
    function runBy(expression: ts.Expression, env: Env, isEvent: boolean): readonly FunctionValue[] {
      const inner = unwrap(expression)
      const isName = ts.isIdentifier(inner) || ts.isPropertyAccessExpression(inner)
      return isName && reader.evaluate(inner, env).is === 'unknown'
        ? outside.calledBy(inner, env, isEvent)
        : functionsIn(reader.evaluate(inner, env))
    }

    /** When an element runs a function that it gets. */
    function runOf(name: string, fn: FunctionValue, tag: JsxTag, element: ts.JsxElement | null, env: Env): Run {
      if (isHandler(name)) {
        const { label } = elements.contextOf(name, tag, element, env)
        return { ...MADE, when: 'event', label, attribute: name }
      }
      if (name === 'ref') {
        return { ...MADE, when: 'later', attribute: name }
      }
      // A function that gives JSX is one that shows something, such as `renderRow`.
      const isShowing = contains(fn.node, (node) => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node), true)
      return { ...MADE, when: isShowing ? 'made' : 'unknown', attribute: name }
    }

    function show(
      fn: FunctionValue,
      args: readonly Value[] | null,
      tag: JsxTag,
      element: ts.JsxElement | null,
      env: Env
    ): void {
      if (pageNodes.has(fn.node)) {
        return
      }
      const props = new Map<string, Origin>()
      const all = new Set<string>()
      const flows: Array<{ origin: Origin; at: ts.Node }> = []
      for (const attribute of tag.attributes.properties) {
        const inner = ts.isJsxSpreadAttribute(attribute) ? attribute.expression : expressionIn(attribute.initializer)
        const origin = inner ? originOf(inner, env) : NOWHERE
        flows.push({ origin, at: attribute })
        if (ts.isJsxAttribute(attribute)) {
          props.set(attribute.name.getText(), origin)
        } else {
          origin.from.forEach((id) => all.add(id))
          origin.props?.forEach((value, name) => props.set(name, value))
        }
      }
      for (const child of element?.children ?? []) {
        if (ts.isJsxExpression(child) && child.expression) {
          const origin = originOf(child.expression, env)
          flows.push({ origin, at: child })
          props.set('children', { from: new Set([...(props.get('children')?.from ?? []), ...allFrom(origin)]), props: null })
        }
      }

      const component = shownOf(fn, tag)
      const above = levels.at(-1)?.shown
      component.isDirect ||= levels.length === 0
      if (above) {
        component.shownBy.add(above.id)
      }
      for (const { origin, at } of flows) {
        allFrom(origin).forEach((from) => connect({ kind: 'gives', from, to: component.id, label: '', labelFrom: 'none', ...placeOf(at) }))
      }
      const before = { levels, within }
      levels = [...levels, { shown: component, at: placeOf(tag) }]
      within = null
      enter(fn, args, [{ from: all, props }], MADE)
      levels = before.levels
      within = before.within
    }

    function shownOf(fn: FunctionValue, tag: JsxTag): Shown {
      const cls = ts.isClassDeclaration(fn.node.parent) ? fn.node.parent : null
      const id = cls ? `class:${fn.env.path}:${cls.name?.text ?? ''}:0` : (idByPlace.get(placeKey(fn.node)) ?? `shown:${placeKey(fn.node)}`)
      const known = shown.get(id)
      if (known) {
        return known
      }
      const node = nodes.get(id) ?? null
      const code = cls ?? fn.node
      const place = placeOf(code)
      const name = node ? nameOf(node) : (namesOf(tag.tagName as ts.Expression).at(-1) ?? '')
      const file = node?.file ?? place.file
      const component: Shown = {
        id,
        node,
        name,
        file,
        line: node?.code?.line ?? place.line,
        code,
        isDirect: false,
        isBlock: isBuildingBlock(name, file),
        actsItself: false,
        shownBy: new Set()
      }
      shown.set(id, component)
      return component
    }

    /** The `render` of a component that is a class. */
    function classOf(tag: JsxTag, env: Env): FunctionValue | null {
      const source = ts.isIdentifier(tag.tagName) ? reader.sourceOf(tag.tagName, env) : null
      const render =
        source?.is === 'class'
          ? source.node.members.find((member) => ts.isMethodDeclaration(member) && member.name.getText() === 'render')
          : undefined
      return source?.is === 'class' && render && ts.isMethodDeclaration(render)
        ? { is: 'function', node: render, env: source.env, bound: [] }
        : null
    }
  }

  /** Whether the code around gave a value, so it is not named here. */
  function isGiven(expression: ts.Expression, env: Env): boolean {
    let current: { node: ts.Expression; env: Env } | null = { node: expression, env }
    for (let steps = 0; current && steps < MAX_SELF; steps += 1) {
      const root: ts.Expression = rootOf(current.node)
      const source: NameSource | null = ts.isIdentifier(root) ? reader.sourceOf(root, current.env) : null
      if (source?.is === 'parameter') {
        return true
      }
      current = source?.is === 'constant' ? source : null
    }
    return false
  }
}

/** The id of a part that the graph has no node for. */
function idWithoutNode(fn: ts.Node): string {
  return `event:${placeKey(fn)}`
}

/** Whether the result of a function with this name counts: an event, or one that loads or sends for a package. */
function isWaitedName(name: string): boolean {
  return isHandler(name) || /^(queryFn|mutationFn|fetcher)$/.test(name)
}

/**
 * Whether the result of a function counts that is given to a prop or an option with this name, such as `loadOptions`. This
 * is not for the names of functions themselves, because `bikeApi.loadAll` is a part of its own. `loader` of an image only
 * gives an address.
 */
function isWaitedProp(name: string): boolean {
  return isWaitedName(name) || /^(load|fetch|search)(?![a-z])/.test(name)
}

function waitOfProp(name: string): Waiting {
  return isWaitedProp(name) ? 'waited' : 'no'
}

/**
 * The functions in an argument whose result counts. `cell` in the options of a table only shows something. `isMeant` tells
 * which names of an object count.
 */
function waitedIn(value: Value, isMeant = isWaitedProp, isWaited = true, depth = 0): FunctionValue[] {
  if (depth > MAX_SELF) {
    return []
  }
  switch (value.is) {
    case 'function':
      return isWaited ? [value] : []
    case 'unknown':
      return isWaited ? [...value.holds] : []
    case 'object':
      return [...value.props].flatMap(([name, item]) => waitedIn(item, isMeant, isMeant(name), depth + 1))
    case 'list':
      return value.items.flatMap((item) => waitedIn(item, isMeant, false, depth + 1))
    case 'either':
      return value.options.flatMap((item) => waitedIn(item, isMeant, isWaited, depth + 1))
    default:
      return []
  }
}

/**
 * The functions that are handed over with the whole object they are written in, such as the callbacks in `authOptions`.
 * `{ queryFn: bikeApi.getAll }` hands `getAll` over by its name, so it is none of them.
 */
function optionsIn(value: Value, depth = 0): Set<FunctionValue> {
  if (depth > MAX_SELF) {
    return new Set()
  }
  switch (value.is) {
    case 'object': {
      const { props } = value
      const own = [...props].flatMap(([name, item]) => functionsIn(item).filter(({ node }) => nameInObject(node) === name && isWhole(node)))
      return new Set([...own, ...[...props.values()].flatMap((item) => [...optionsIn(item, depth + 1)])])

      /** Whether the object has all that stands next to a function. */
      function isWhole(node: ts.Node): boolean {
        let literal = node.parent
        while (!ts.isObjectLiteralExpression(literal) && !ts.isSourceFile(literal)) {
          literal = literal.parent
        }
        const names = ts.isObjectLiteralExpression(literal) ? literal.properties.map(({ name }) => name) : []
        return names.every((name) => !name || !(ts.isIdentifier(name) || ts.isStringLiteral(name)) || props.has(name.text))
      }
    }
    case 'list':
      return new Set(value.items.flatMap((item) => [...optionsIn(item, depth + 1)]))
    case 'either':
      return new Set(value.options.flatMap((item) => [...optionsIn(item, depth + 1)]))
    default:
      return new Set()
  }
}

function isInCode(node: ts.Node, code: ts.Node): boolean {
  return node.getSourceFile() === code.getSourceFile() && node.pos >= code.pos && node.end <= code.end
}

/** A default export without a name is called like its file. */
function nameOf({ label, file }: GraphNode): string {
  return label === 'default' && file ? (file.split('/').at(-1)?.replace(/\.[a-z]+$/, '') ?? label) : label
}

function expressionIn(initializer: ts.JsxAttributeValue | undefined): ts.Expression | null {
  if (!initializer) {
    return null
  }
  return ts.isJsxExpression(initializer) ? (initializer.expression ?? null) : initializer
}

function describe({ from, props }: Origin): unknown {
  return [[...from], props ? [...props].map(([name, origin]) => [name, describe(origin)]) : null]
}
