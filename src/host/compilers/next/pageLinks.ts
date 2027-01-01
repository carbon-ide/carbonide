import * as ts from 'typescript'
import type { GraphEdge, LinkCode, LinkGaps, LinkKind, OpenLink, PageFlow } from '../../../shared/graph'
import { isCode } from '../../graph/discover'
import type { Linker } from '../../graph/links'
import { unwrap } from '../../graph/uses'
import {
  contains,
  createReader,
  fixedText,
  functionsIn,
  given,
  jsxText,
  KEEPS_FUNCTIONS,
  MAX_SELF,
  optionsOf,
  placed,
  truthOf,
  UNDEFINED,
  UNKNOWN,
  type Env,
  type FunctionValue,
  type ObjectValue,
  type Reader,
  type TextPart,
  type Value
} from '../../graph/values'
import { createMatcher, type Destination } from './addresses'
import { placeOf, readNextConfig, type Place } from './config'
import { pagesBelow, readFlow, type Check, type MenuLink, type Step } from './flow'
import { createGuards, eitherWhen, UNCLEAR, unreadPathOf, whenOf, type Guard, type When } from './guards'
import { readMatcher, requestArguments } from './middleware'
import { addressesOfPage, samplesOf } from './paths'
import type { Structural } from './routes'

type Input = {
  structural: readonly Structural[]
  files: readonly string[]
  sources: ReadonlyMap<string, string>
  linker: Linker
  /** The project file behind the text of an import, or null for a package. */
  resolveFile: (from: string, spec: string) => string | null
  /** The project files that each file imports. */
  imports: ReadonlyMap<string, readonly string[]>
}

type Label = { text: string; from: LinkCode['labelFrom'] }

/** How the code that is being read comes to run. */
type Context = {
  /** Whether a click or another action of the user started it, so not only the page that opens. */
  isStarted: boolean
  /** What the user clicked. */
  label: Label
  /** The submit action of a form. */
  action: ts.Node | null
}

/** The part of a layout that code stands in. An overlay is a dialog, a command palette or breadcrumbs, and no menu. */
type Region = 'sidebar' | 'overlay' | 'other'

/** What stands around a link in the code. */
type Around = {
  when: When
  /** Gives a check of the open address that cannot be read. Only right while the link is being found. */
  unreadPath: () => ts.Node | null
  /** Whether a click or another action of the user started it. */
  isStarted: boolean
  region: Region
}

type Found = (link: LinkCode & { label: string }, address: TextPart[] | null, around: Around) => void

/** A function that Next.js runs. `isData` is set for the ones such as `getServerSideProps`. */
type Root = { fn: FunctionValue; args: Value[] | null; isData: boolean }

type JsxTag = ts.JsxOpeningLikeElement

type Address = { parts: TextPart[]; at: ts.Node | null }

const NO_LABEL: Label = { text: '', from: 'none' }
/** Code that runs because a page is shown. */
const SHOWN: Context = { isStarted: false, label: NO_LABEL, action: null }
/** The events of what the user clicks. The text of the element says what that is. */
const CLICKS = /^on(Click|DoubleClick|Press|Select|MouseDown|MouseUp|PointerDown|PointerUp)$/
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
/** They load data for a page of the `pages` folder, and can send visitors to another page instead. */
const DATA_FUNCTIONS = ['getServerSideProps', 'getStaticProps']
/** What a file has that opens a page, or that can lead to such a file without an import at its top. */
const OPENS = /next\/(link|navigation|router)|\bhref\b|<a\b|\.(push|replace)\s*\(|\bimport\s*\(|\bdestination\b/
/** `middleware`, `proxy` and route handlers send visitors on with an answer. */
const ANSWERS = /\.redirect\s*\(/
const SIDEBAR = /side[\s_-]?bar/i
/** Parts of a sidebar kit that stand around the page or open the sidebar, but are not the sidebar. */
const AROUND_SIDEBAR = /(Provider|Inset|Layout|Wrapper|Trigger|Toggle|Shell|Page)$/
/** They lead to pages too, but are not the menu. */
const OVERLAY = /dialog|modal|palette|bread[\s_-]?crumb|command[\s_-]?(menu|bar|list|item|group)|^command$/i
/** Elements that stand inside a line of text, so no gap belongs around them. */
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'code', 'em', 'i', 'kbd', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'u'])
/**
 * After so many calls for one page, functions are read without what they get. A function that is handed down through many
 * components would otherwise be read once for every way that leads to it.
 */
const MAX_CALLS = 1000

/**
 * Reads which page leads to which. Each page, layout and other file that Next.js shows is followed through the components
 * that it shows and the functions that they run, so a link belongs to all of the pages that have it.
 */
export function readPageLinks(input: Input): { edges: GraphEdge[]; gaps: LinkGaps; flow: PageFlow } {
  const { structural, files, sources, imports } = input
  const reader = createReader(sources, input.linker, input.resolveFile)
  const config = readNextConfig(files, reader)
  const match = createMatcher(structural, files, config.basePath)

  const edges: GraphEdge[] = []
  const gaps: LinkGaps = { unreadable: [], noPage: [], withoutLink: [] }
  const checks: Check[] = []
  const steps: Step[] = []
  const menuLinks: MenuLink[] = []
  const seen = new Set<string>()
  const isNew = (...parts: unknown[]): boolean => {
    const key = JSON.stringify(parts)
    return !seen.has(key) && Boolean(seen.add(key))
  }

  /** The links in `edges`, with who is sent there. */
  const known = new Map<string, { link: LinkCode; when: When }>()
  const addEdge = (to: string, { from, label, ...link }: OpenLink, when: When): void => {
    const key = JSON.stringify([from, to, label, link])
    const before = known.get(key)
    const entry = { link: before?.link ?? link, when: before ? eitherWhen(before.when, when) : when }
    if (!before) {
      edges.push({ kind: 'opens', from, to, label, link })
    }
    known.set(key, entry)
    delete entry.link.condition
    if (entry.link.automatic && (entry.when === 'signed-in' || entry.when === 'signed-out')) {
      entry.link.condition = entry.when
    }
  }
  /** Notes a link. Gives the page that it opens, if the code shows one. */
  const addLink = (open: OpenLink, found: Destination, when: When): string | null => {
    if (found.to === 'page') {
      // Without a query, a link to the page that has it changes nothing.
      if (found.id === open.from && !found.hasQuery) {
        return null
      }
      addEdge(found.id, open, when)
      return found.id
    }
    if (found.to === 'unreadable' && isNew(found, open)) {
      gaps.unreadable.push(open)
    } else if (found.to === 'no-page' && isNew(found, open)) {
      gaps.noPage.push({ ...open, address: found.address })
    }
    return null
  }

  const moved = config.redirects.flatMap(({ file, line, ...redirect }) => {
    const open = { from: `config:${config.file}`, label: '', ...sentOn({ file, line }) }
    const found: Destination = redirect.pattern
      ? match(redirect.destination, redirect.isWithBase)
      : { to: 'unreadable' }
    addLink(open, found, 'always')
    // With `basePath: false`, it is for addresses outside of the app, so it moves none of its pages.
    const isOutside = redirect.pattern && redirect.isWithBase && config.basePath !== ''
    return redirect.pattern && !isOutside ? [{ pattern: redirect.pattern, isSure: redirect.isSure, found }] : []
  })
  /**
   * Where the config sends visitors of an address, given as all that it can be. Null when it does not send all of them on.
   * The first redirect that matches counts, so one that opens no page still stands before the others. One that is only for
   * some visitors leaves the others to the next one.
   */
  const movedTo = (addresses: readonly string[]): Destination | null => {
    // Sending some visitors to another website does not change which page the others get.
    const matching = moved.filter(
      ({ pattern, isSure, found }) =>
        (isSure || found.to !== 'elsewhere') && addresses.some((address) => pattern.test(address))
    )
    const taken = matching.slice(0, matching.findIndex(({ isSure }) => isSure) + 1)
    const [first] = taken
    if (!first) {
      return null
    }
    const isSame = taken.every(
      ({ pattern, found }) =>
        addresses.every((address) => pattern.test(address)) &&
        (found.to === 'page' ? first.found.to === 'page' && found.id === first.found.id : found.to === first.found.to)
    )
    // With no page behind any of them, it does not matter which one counts.
    return isSame || taken.every(({ found }) => found.to === 'no-page') ? first.found : { to: 'unreadable' }
  }
  const pages = structural.filter(({ kind }) => kind === 'route')
  const addressesByPage = new Map(
    pages.flatMap(({ id, label, file }) =>
      label === '/' || isLinkable(label, file) ? [[id, addressesOfPage(label)] as const] : []
    )
  )
  for (const [from, addresses] of addressesByPage) {
    const found = movedTo(addresses)
    if (found?.to === 'page') {
      steps.push({ from, to: found.id, clicks: 0 })
    }
  }

  /** Where a link leads. An address without a page can be one that the config sends on to a page. */
  const destinationOf = (kind: LinkKind, address: TextPart[] | null): Destination => {
    const found: Destination = address ? match(address, kind === 'a') : { to: 'unreadable' }
    if (found.to !== 'no-page' || (kind === 'a' && config.basePath !== '')) {
      return found
    }
    const next = movedTo(samplesOf(found.address))
    if (!next || next.to === 'no-page') {
      return found
    }
    return next.to === 'page' ? { ...next, hasQuery: false } : next
  }

  const canOpen = filesThatOpen(sources, imports, OPENS)
  const canAnswer = filesThatOpen(sources, imports, ANSWERS)
  const canOpenOrAnswer = new Set([...canOpen, ...canAnswer])
  const read = new Set<string>()
  for (const item of structural) {
    const { id, kind, file } = item
    const isInPages = /^(src\/)?pages\//.test(file)
    const isRouteHandler = kind === 'endpoint' && !isInPages
    const followed = isRouteHandler ? canOpenOrAnswer : canOpen
    if (kind === 'middleware' || !isCode(file) || read.has(id) || !followed.has(file)) {
      continue
    }
    read.add(id)
    const from = kind === 'route' ? [id] : kind === 'layout' ? pagesBelow(item, structural) : []
    const names = kind === 'endpoint' ? HTTP_METHODS : ['default', ...(isInPages ? DATA_FUNCTIONS : [])]
    const roots = names.flatMap((name) => {
      const exported = reader.exported(file, name)
      return functionsIn(exported).map((fn) => ({
        fn,
        args: isRouteHandler ? requestArguments(fn, exported, null) : null,
        isData: DATA_FUNCTIONS.includes(name)
      }))
    })
    readOrigin(reader, followed, roots, (link, address, { when, isStarted, region }) => {
      const matched = destinationOf(link.kind, address)
      // A layout does not know which page is open, so a link that only changes the query stays without a page there.
      const found: Destination =
        matched.to === 'same-page' && kind === 'route' ? { to: 'page', id, hasQuery: true } : matched
      // After a click, a condition says when the click works, not who is sent on.
      const to = addLink({ from: id, ...link }, found, isStarted ? 'always' : when)
      if (to === null) {
        return
      }
      const isSent = link.automatic && !isStarted
      from.forEach((page) => steps.push({ from: page, to, clicks: isSent ? 0 : 1 }))
      if (kind === 'layout' && isSent) {
        checks.push({ to, file: link.file, line: link.line, isSignIn: when === 'signed-out', pages: from, dir: item.dir })
      } else if (kind === 'layout' && !link.automatic && isMenuLink(link.kind, region)) {
        menuLinks.push({ layout: id, to, inSidebar: region === 'sidebar' })
      }
    })
  }

  for (const { id, file } of structural.filter(({ kind }) => kind === 'middleware')) {
    if (!isCode(file) || !canAnswer.has(file)) {
      continue
    }
    const functions = ['default', 'middleware', 'proxy'].flatMap((name) => {
      const exported = reader.exported(file, name)
      return functionsIn(exported).map((fn) => ({ fn, exported }))
    })
    /** Reads what it does for one address. Null stands for an address that is not known. */
    const trail = createTrail()
    let leads: ReadonlySet<ts.Node> | null = null
    const run = (path: string | null, found: Found): void => {
      const roots = functions.map(({ fn, exported }) => ({ fn, args: requestArguments(fn, exported, path), isData: false }))
      readOrigin(reader, canAnswer, roots, found, trail, leads)
    }
    // Finds every redirect, also the ones for addresses that no page has.
    run(null, (link, address) => addLink({ from: id, ...link }, destinationOf(link.kind, address), 'unclear'))
    // An unknown address goes through all of the code, so code without a redirect has none for a known one either.
    leads = trail.leads()

    const matcher = readMatcher(file, reader)
    const addUnread = (place: Place): string | null =>
      addLink({ from: id, label: '', ...sentOn(place) }, { to: 'unreadable' }, 'unclear')
    if (!matcher.isKnown) {
      addUnread(matcher.place)
      continue
    }
    const found = new Map<string, Check & { pages: string[] }>()
    for (const [page, addresses] of addressesByPage) {
      if (!addresses.every(matcher.covers)) {
        continue
      }
      const sentByAddress = addresses.map((path) => {
        const sent = new Map<string, { open: OpenLink; to: string; when: When }>()
        run(path, (link, address, { when, unreadPath }) => {
          const target = destinationOf(link.kind, address)
          const unread = unreadPath()
          if (unread) {
            addUnread(placeOf(unread))
          } else if (target.to === 'page' && target.id !== page) {
            const key = JSON.stringify([target.id, link.file, link.line])
            const before = sent.get(key)
            const open = { from: id, ...link }
            sent.set(key, { open, to: target.id, when: before ? eitherWhen(before.when, when) : when })
          }
        })
        return sent
      })
      // The page is clearly covered when a redirect is there for all of its addresses.
      for (const [key, { open, to }] of sentByAddress[0] ?? []) {
        const all = sentByAddress.map((sent) => sent.get(key)?.when)
        if (all.includes(undefined)) {
          continue
        }
        const when = all.every((other) => other === all[0]) ? (all[0] ?? 'unclear') : 'unclear'
        addEdge(to, open, when)
        steps.push({ from: page, to, clicks: 0 })
        const isSignIn = when === 'signed-out'
        const group = `${key} ${isSignIn}`
        const check = found.get(group) ?? { to, file: open.file, line: open.line, isSignIn, pages: [] }
        check.pages.push(page)
        found.set(group, check)
      }
    }
    checks.push(...found.values())
  }

  const opened = new Set(edges.flatMap(({ from, to }) => (from === to ? [] : [to])))
  const linkable = pages.filter(({ label, file }) => isLinkable(label, file))
  gaps.withoutLink = [...new Set(linkable.map(({ id }) => id))].filter((id) => !opened.has(id))
  return { edges, gaps, flow: readFlow({ structural, edges, checks, steps, menuLinks }) }
}

/** Whether a link of a layout is part of its menu. Outside of a sidebar, a button that opens a page is an action. */
function isMenuLink(kind: LinkKind, region: Region): boolean {
  return region === 'sidebar' || (region === 'other' && (kind === 'link' || kind === 'a'))
}

/** A redirect that nobody clicks. */
function sentOn({ file, line }: Place): LinkCode {
  return { kind: 'redirect', automatic: true, labelFrom: 'none', file, line }
}

/** The start page needs no link, and nothing links to error pages or to pages that open over another one. */
function isLinkable(url: string, file: string): boolean {
  const isError = /^(src\/)?pages\/(404|500)\./.test(file)
  return url !== '/' && !isError && !url.split('/').some((name) => name.startsWith('(.'))
}

/** The files with code that opens a page in the way of `opens`, and the ones that import them. */
function filesThatOpen(
  sources: ReadonlyMap<string, string>,
  imports: ReadonlyMap<string, readonly string[]>,
  opens: RegExp
): Set<string> {
  const importers = new Map<string, string[]>()
  for (const [file, targets] of imports) {
    for (const target of targets) {
      importers.set(target, [...(importers.get(target) ?? []), file])
    }
  }
  const found = new Set([...sources].flatMap(([path, source]) => (opens.test(source) ? [path] : [])))
  // A set also visits what is added on the way.
  for (const path of found) {
    importers.get(path)?.forEach((importer) => found.add(importer))
  }
  return found
}

type Trail = ReturnType<typeof createTrail>

/** Remembers from where code was reached, to tell which code leads to a link. */
function createTrail() {
  /** The places that each function, or JSX in a constant, was reached from. */
  const reachedFrom = new Map<ts.Node, Set<ts.Node>>()
  const links = new Set<ts.Node>()

  /** All code that leads to a link, with everything around it. */
  function leads(): Set<ts.Node> {
    const found = new Set(links)
    // A set also visits what is added on the way.
    for (const node of found) {
      reachedFrom.get(node)?.forEach((from) => found.add(from))
      if (!ts.isFunctionLike(node) && !ts.isSourceFile(node)) {
        found.add(node.parent)
      }
    }
    return found
  }

  return {
    addLink: (at: ts.Node): unknown => links.add(at),
    reach(target: ts.Node, from: ts.Node | null): void {
      if (from) {
        reachedFrom.set(target, (reachedFrom.get(target) ?? new Set()).add(from))
      }
    },
    leads
  }
}

/**
 * Follows one file of the app through everything that it shows and runs. `address` is null when it is not known. With
 * `leads`, only that code is read.
 */
function readOrigin(
  reader: Reader,
  canOpen: ReadonlySet<string>,
  roots: readonly Root[],
  found: Found,
  trail: Trail | null = null,
  leads: ReadonlySet<ts.Node> | null = null
): void {
  const dataFunctions = new Set<ts.Node>(roots.flatMap(({ fn, isData }) => (isData ? [fn.node] : [])))
  const { guardsOf, guardsAfter, checksPath, endOf, isAnswer, answerIn, targetOfAnswer } = createGuards(reader, dataFunctions)
  /** The conditions around the code that is being read. */
  let guards: readonly Guard[] = []
  let region: Region = 'other'
  const visited = new Set<string>()
  /** Like `visited`, but told apart by what stands around the call. */
  const visitedAround = new Set<string>()
  const ran = new Set<number>()
  /** Functions that something else gets. They run here only if the code does not show where it runs them. */
  const later: Array<{ fn: FunctionValue; context: Context; region: Region; at: ts.Node | null }> = []
  /** The code that is being read. */
  let at: ts.Node | null = null
  /** The functions around the code that is being read. */
  const inside: ts.Node[] = []
  /** Calls that got functions or a `Link`, so they can open a page although nothing in their file does. */
  const handed = new Set<Env>()

  /** Reads code that only runs when more conditions are met. */
  function behind(more: readonly Guard[], run: () => void): void {
    const before = guards
    guards = [...guards, ...more]
    run()
    guards = before
  }

  /** Whether code was not read yet with what stands around it now, because that also tells about its links. */
  function isNewAround(key: string): boolean {
    // Only `middleware` and `proxy`, which have a trail, know the open address.
    const unread = trail && unreadPathOf(guards)
    const keyAround = [key, whenOf(guards), region, unread ? reader.idOf(unread) : ''].join('\0')
    if (visitedAround.has(keyAround)) {
      return false
    }
    visited.add(key)
    visitedAround.add(keyAround)
    return true
  }

  function enter(fn: FunctionValue, values: readonly Value[] | null, context: Context, isRepeated = false): void {
    ran.add(reader.keyOf(fn))
    trail?.reach(fn.node, at)
    const args = visited.size < MAX_CALLS ? values : null
    const { body } = fn.node
    const isHanded =
      handed.has(fn.env) || [...fn.bound, ...(args ?? [])].some((value) => functionsIn(value).length > 0 || hasLink(value))
    if (!body || (!canOpen.has(fn.env.path) && !isHanded)) {
      return
    }
    if (inside.filter((node) => node === fn.node).length >= MAX_SELF) {
      return
    }
    const env = reader.callOf(fn, args, isRepeated)
    if (isHanded) {
      handed.add(env)
    }
    const { isStarted, label, action } = context
    const id = args || visited.size < MAX_CALLS ? env.id : `late ${reader.idOf(fn.node)}`
    const key = [id, isStarted, label.from, label.text, action === fn.node].join('\0')
    const regionBefore = region
    region = regionOf(nameOfFunction(fn.node), fn.env.path) ?? region
    if (isNewAround(key)) {
      inside.push(fn.node)
      if (ts.isBlock(body)) {
        walk(body, env, context)
      } else {
        walkResult(body as ts.Expression, env, context)
        if (dataFunctions.has(fn.node)) {
          walkData(body as ts.Expression, env, context)
        }
      }
      inside.pop()
    }
    region = regionBefore
  }

  /** Notes which code is read, and leaves out code that leads to no link. */
  function readAt(node: ts.Node, run: () => void): void {
    if (leads && !leads.has(node)) {
      return
    }
    const before = at
    at = node
    run()
    at = before
  }

  function walk(node: ts.Node, env: Env, context: Context): void {
    if (trail) {
      readAt(node, () => walkNode(node, env, context))
    } else {
      walkNode(node, env, context)
    }
  }

  /** Reads the statements of a block or a `case` up to the one that always ends the code. */
  function walkStatements(statements: readonly ts.Statement[], env: Env, context: Context): void {
    const before = guards
    for (const statement of statements) {
      walk(statement, env, context)
      const canEnd = ts.isIfStatement(statement) || ts.isTryStatement(statement)
      if (ts.isReturnStatement(statement) || (canEnd && endOf(statement, env) !== null)) {
        break
      }
      guards = [...guards, ...guardsAfter(statement, env)]
    }
    guards = before
  }

  function walkNode(node: ts.Node, env: Env, context: Context): void {
    if (node.kind < ts.SyntaxKind.FirstNode && node.kind !== ts.SyntaxKind.Identifier) {
      // A keyword, a sign or a plain value.
      return
    }
    if (
      ts.isFunctionLike(node) ||
      ts.isClassLike(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isTypeNode(node)
    ) {
      // A function is read where something runs it.
      return
    }
    if (ts.isBlock(node)) {
      walkStatements(node.statements, env, context)
      return
    }
    if (ts.isCaseOrDefaultClause(node)) {
      // Which clause runs also depends on the other ones, as with `default`.
      const cases = node.parent.clauses.flatMap((clause) => (ts.isCaseClause(clause) ? [clause.expression] : []))
      const checked = [node.parent.parent.expression, ...cases]
      const unreadPath = (): ts.Node | null => checked.find((part) => checksPath(part, env)) ?? null
      behind([{ ...UNCLEAR, unreadPath }], () => {
        if (ts.isCaseClause(node)) {
          walk(node.expression, env, context)
        }
        walkStatements(node.statements, env, context)
      })
      return
    }
    if (ts.isCatchClause(node) || ts.isIterationStatement(node, false)) {
      behind([UNCLEAR], () => ts.forEachChild(node, (child) => walk(child, env, context)))
      return
    }
    if (ts.isIfStatement(node)) {
      const { expression, thenStatement, elseStatement } = node
      walk(expression, env, context)
      const truth = truthOf(reader.evaluate(expression, env))
      if (truth !== false) {
        behind(guardsOf(expression, true, env), () => walk(thenStatement, env, context))
      }
      if (truth !== true && elseStatement) {
        behind(guardsOf(expression, false, env), () => walk(elseStatement, env, context))
      }
      return
    }
    if (ts.isConditionalExpression(node)) {
      const { condition, whenTrue, whenFalse } = node
      walk(condition, env, context)
      const truth = truthOf(reader.evaluate(condition, env))
      if (truth !== false) {
        behind(guardsOf(condition, true, env), () => walk(whenTrue, env, context))
      }
      if (truth !== true) {
        behind(guardsOf(condition, false, env), () => walk(whenFalse, env, context))
      }
      return
    }
    if (ts.isBinaryExpression(node)) {
      walkBinary(node, env, context)
      return
    }
    if (ts.isVariableDeclaration(node)) {
      const answer = ts.isIdentifier(node.name) ? answerIn(node.name, env) : null
      if (answer && isOnlyGivenBack(node)) {
        // An answer sends nobody away before it is given back, and never when nothing uses it. Its arguments run here.
        answer.call.arguments.forEach((argument) => walk(argument, answer.env, context))
      } else if (node.initializer) {
        walkStored(node.initializer, env, context)
      }
      return
    }
    if (ts.isReturnStatement(node)) {
      if (node.expression) {
        walkResult(node.expression, env, context)
        if (dataFunctions.has(env.node)) {
          walkData(node.expression, env, context)
        }
      }
      return
    }
    if (ts.isCallExpression(node)) {
      walkCall(node, env, context, false)
      return
    }
    if (ts.isJsxElement(node)) {
      walkElement(node.openingElement, node, env)
      return
    }
    if (ts.isJsxSelfClosingElement(node)) {
      walkElement(node, null, env)
      return
    }
    if (ts.isJsxFragment(node)) {
      walkChildren(node.children, env, context)
      return
    }
    if (ts.isPropertyAssignment(node)) {
      walk(node.initializer, env, context)
      return
    }
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      if (ts.isPropertyAccessExpression(node)) {
        walk(node.expression, env, context)
      } else if (isGivenBack(node)) {
        const answer = answerIn(node, env)
        if (answer) {
          addLink('redirect', NO_LABEL, targetOfAnswer(answer.call, answer.env), answer.call, answer.env, context)
          return
        }
      }
      walkFileJsx(reader.evaluate(node, env), context)
      return
    }
    ts.forEachChild(node, (child) => walk(child, env, context))
  }

  /** `return { redirect: { destination: '/login' } }` */
  function walkData(expression: ts.Expression, env: Env, context: Context): void {
    for (const option of optionsOf(reader.evaluate(expression, env))) {
      const redirect = option.is === 'object' ? option.props.get('redirect') : undefined
      if (redirect) {
        const target = redirect.is === 'object' ? redirect.props.get('destination') : undefined
        addLink('redirect', NO_LABEL, target ?? UNKNOWN, expression, env, context)
      }
    }
  }

  /** JSX that stands in a constant of a file is shown where the constant is used. */
  function walkFileJsx(value: Value, context: Context): void {
    for (const option of optionsOf(value)) {
      if (option.is === 'jsx' && ts.isSourceFile(option.env.node) && !option.isInside) {
        trail?.reach(option.node, at)
        if (isNewAround(`jsx ${reader.keyOf(option)}`)) {
          walk(option.node, option.env, context)
        }
      }
    }
  }

  function walkBinary(node: ts.BinaryExpression, env: Env, context: Context): void {
    const { kind } = node.operatorToken
    if (kind === ts.SyntaxKind.AmpersandAmpersandToken || kind === ts.SyntaxKind.BarBarToken) {
      walk(node.left, env, context)
      const truth = truthOf(reader.evaluate(node.left, env))
      const isAnd = kind === ts.SyntaxKind.AmpersandAmpersandToken
      if (truth !== !isAnd) {
        behind(guardsOf(node.left, isAnd, env), () => walk(node.right, env, context))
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
    walk(current, env, context)
    rights.reverse().forEach((right) => walk(right, env, context))
  }

  /** What a hook gives back is used by the component around it, so its functions wait for that. */
  function walkResult(expression: ts.Expression, env: Env, context: Context): void {
    if (context.isStarted) {
      walk(expression, env, context)
    } else {
      walkStored(expression, env, context)
    }
  }

  function walkStored(expression: ts.Expression, env: Env, context: Context): void {
    let value = unwrap(expression)
    while (ts.isAwaitExpression(value)) {
      value = unwrap(value.expression)
    }
    if (ts.isCallExpression(value)) {
      readAt(value, () => walkCall(value, env, context, true))
    } else {
      walk(value, env, context)
    }
  }

  function wait(values: readonly Value[], context: Context): void {
    for (const fn of values.flatMap((value) => functionsIn(value))) {
      later.push({ fn, context, region, at })
    }
  }

  function walkCall(call: ts.CallExpression, env: Env, context: Context, isStored: boolean): void {
    const callee = unwrap(call.expression)
    if (callee.kind === ts.SyntaxKind.ImportKeyword) {
      return
    }
    if (ts.isPropertyAccessExpression(callee)) {
      walk(callee.expression, env, context)
    } else if (!ts.isIdentifier(callee)) {
      walk(callee, env, context)
    }
    call.arguments.forEach((argument) => walk(argument, env, context))
    if (ts.isPropertyAccessExpression(callee) && walkMethod(call, callee, env, context)) {
      return
    }

    if (isAnswer(call, env)) {
      addLink('redirect', NO_LABEL, targetOfAnswer(call, env), call, env, context)
      return
    }
    const args = reader.argumentsOf(call, env)
    const values = call.arguments.map((argument) =>
      reader.evaluate(ts.isSpreadElement(argument) ? argument.expression : argument, env)
    )
    for (const option of optionsOf(reader.evaluate(callee, env))) {
      if (option.is === 'function') {
        enter(option, args, context)
        wait(values, context)
        continue
      }
      const name = option.is === 'package' ? option.name : ''
      if (name === 'next/navigation#redirect' || name === 'next/navigation#permanentRedirect') {
        const isSaving = context.action === env.node && !isEarlyExit(call, env.node)
        const label: Label = isSaving ? { text: 'after saving', from: 'saving' } : NO_LABEL
        addLink('redirect', label, args?.[0] ?? UNKNOWN, call, env, context)
      } else if (name === 'router#push' || name === 'router#replace') {
        const at = ts.isPropertyAccessExpression(callee) ? callee.name : call
        const label = context.isStarted ? context.label : NO_LABEL
        addLink(name === 'router#push' ? 'push' : 'replace', label, args?.[0] ?? UNKNOWN, at, env, context)
      } else if (KEEPS_FUNCTIONS.has(name)) {
        continue
      } else if (name === 'react#useMemo') {
        functionsIn(values[0] ?? UNKNOWN).forEach((fn) => enter(fn, [], context))
      } else if (isStored) {
        wait(values, context)
      } else {
        for (const fn of [option, ...values].flatMap((value) => functionsIn(value))) {
          enter(fn, null, context)
        }
      }
    }
  }

  /** Runs the callback of a list once for each entry that the code shows, or once when it does not show them. */
  function walkMethod(
    call: ts.CallExpression,
    { expression, name }: ts.PropertyAccessExpression,
    env: Env,
    context: Context
  ): boolean {
    const target = reader.evaluate(expression, env)
    if (name.text === 'bind' && target.is === 'function') {
      return true
    }
    const isEach = name.text === 'map' || name.text === 'flatMap'
    if (!isEach && name.text !== 'forEach') {
      return false
    }
    const [first] = call.arguments
    const callbacks = first ? functionsIn(reader.evaluate(first, env)) : []
    const calls = reader.entryArguments(target)
    for (const callback of callbacks) {
      if (calls) {
        calls.forEach((args) => enter(callback, args, context, isEach))
      } else {
        enter(callback, null, context, isEach)
      }
    }
    return true
  }

  function addLink(kind: LinkKind, label: Label, target: Value, tag: ts.Node, env: Env, { isStarted }: Context): void {
    if (at) {
      trail?.addLink(at)
    }
    const isClicked = kind === 'link' || kind === 'a' || (kind !== 'redirect' && isStarted)
    const link = { label: label.text, kind, automatic: !isClicked, labelFrom: label.from }
    const around: Around = { when: whenOf(guards), unreadPath: () => unreadPathOf(guards), isStarted, region }
    const addresses = addressesOf(target)
    if (!addresses) {
      found({ ...link, file: env.path, line: placeOf(tag).line }, null, around)
      return
    }
    for (const address of addresses) {
      found({ ...link, ...placeOf(address.at ?? tag) }, address.parts, around)
    }
  }

  function walkElement(tag: JsxTag, element: ts.JsxElement | null, env: Env): void {
    const before = region
    const name = tag.tagName.getText()
    const accessibleName = fixedText(attributesOf(tag, env).props.get('aria-label')) ?? ''
    if (name === 'aside' || SIDEBAR.test(accessibleName)) {
      region = 'sidebar'
    } else {
      region = regionOf(name) ?? (OVERLAY.test(accessibleName) ? 'overlay' : region)
    }
    walkInside(tag, element, env)
    region = before
  }

  function walkInside(tag: JsxTag, element: ts.JsxElement | null, env: Env): void {
    const attributes = attributesOf(tag, env)
    const { props } = attributes
    let isProjectComponent = false
    for (const option of tagOptions(tag, env)) {
      const name = option.is === 'package' ? option.name : fixedText(option)
      const isLink = name === 'next/link#default' || (option.is !== 'function' && name !== 'a' && passesLink(props))
      if (option.is === 'function') {
        isProjectComponent = true
        const args = given(element ? withChildren(attributes, element, env) : attributes)
        enter(option, [args], SHOWN, isRepeated(tag, env))
      } else if (isLink ? props.has('href') || attributes.isOpen : name === 'a' && props.has('href')) {
        if (!props.has('download')) {
          addLink(isLink ? 'link' : 'a', labelOf(tag, env), props.get('href') ?? UNKNOWN, tag, env, SHOWN)
        }
      } else if (option.is === 'unknown') {
        option.holds.forEach((fn) => enter(fn, null, SHOWN, isRepeated(tag, env)))
      }
    }

    for (const [name, value] of props) {
      const functions = functionsIn(value)
      if (functions.length === 0 || name === 'children') {
        continue
      }
      const started = contextOf(name, tag, element, env)
      for (const fn of functions) {
        const own = { ...started, action: started.action ? fn.node : null }
        if (isProjectComponent) {
          later.push({ fn, context: own, region, at })
        } else {
          enter(fn, null, own)
        }
      }
    }
    for (const attribute of tag.attributes.properties) {
      if (ts.isJsxSpreadAttribute(attribute)) {
        walk(attribute.expression, env, SHOWN)
        continue
      }
      const { initializer } = attribute
      const inner = initializer && ts.isJsxExpression(initializer) ? initializer.expression : initializer
      // A call that makes a handler, such as `handleSubmit(save)`, does not run it.
      if (inner && !(isHandler(attribute.name.getText()) && ts.isCallExpression(unwrap(inner)))) {
        walk(inner, env, SHOWN)
      }
    }
    if (element) {
      walkChildren(element.children, env, SHOWN, isProjectComponent)
    }
  }

  function walkChildren(
    children: readonly ts.JsxChild[],
    env: Env,
    context: Context,
    isProjectComponent = false
  ): void {
    for (const child of children) {
      if (!ts.isJsxExpression(child)) {
        walk(child, env, context)
        continue
      }
      const expression = child.expression && unwrap(child.expression)
      if (!expression) {
        continue
      }
      walk(expression, env, context)
      if (ts.isCallExpression(expression) || ts.isJsxElement(expression) || ts.isJsxSelfClosingElement(expression)) {
        continue
      }
      for (const fn of functionsIn(reader.evaluate(expression, env))) {
        if (isProjectComponent) {
          later.push({ fn, context, region, at })
        } else {
          enter(fn, null, context)
        }
      }
    }
  }

  /** How the function in an attribute comes to run. */
  function contextOf(name: string, tag: JsxTag, element: ts.JsxElement | null, env: Env): Context {
    const isForm = tagOptions(tag, env).some(
      (option) => fixedText(option) === 'form' || (option.is === 'package' && option.name === 'next/form#default')
    )
    if (isForm && (name === 'action' || name === 'onSubmit')) {
      return { isStarted: true, label: element ? submitLabel(element, env) : NO_LABEL, action: tag }
    }
    if (name === 'formAction') {
      return { isStarted: true, label: labelOf(tag, env), action: tag }
    }
    if (!isHandler(name)) {
      return SHOWN
    }
    return { isStarted: true, label: CLICKS.test(name) ? labelOf(tag, env) : NO_LABEL, action: null }
  }

  function tagOptions(tag: JsxTag, env: Env): Value[] {
    const name = tag.tagName
    if (ts.isJsxNamespacedName(name)) {
      return [UNKNOWN]
    }
    return ts.isIdentifier(name) && /^[a-z]/.test(name.text)
      ? [{ is: 'text', parts: [name.text] }]
      : optionsOf(reader.evaluate(name, env))
  }

  function attributesOf(tag: JsxTag, env: Env): ObjectValue {
    const props = new Map<string, Value>()
    let isOpen = false
    for (const attribute of tag.attributes.properties) {
      if (ts.isJsxSpreadAttribute(attribute)) {
        isOpen = reader.spread(props, reader.evaluate(attribute.expression, env)) || isOpen
        continue
      }
      const { initializer } = attribute
      const name = attribute.name.getText()
      if (!initializer) {
        props.set(name, { is: 'plain', value: true })
      } else if (ts.isStringLiteral(initializer)) {
        props.set(name, { is: 'text', parts: [jsxText(initializer.text)], at: attribute })
      } else {
        const inner = ts.isJsxExpression(initializer) ? initializer.expression : initializer
        const value = inner ? reader.evaluate(inner, env) : UNDEFINED
        props.set(name, placed(value, attribute))
      }
    }
    return { is: 'object', props, isOpen }
  }

  function withChildren(attributes: ObjectValue, element: ts.JsxElement, env: Env): ObjectValue {
    const children = element.children.filter((child) => !ts.isJsxText(child) || jsxText(child.text) !== '')
    if (children.length === 0) {
      return attributes
    }
    const [only] = children
    const single =
      children.length === 1 && only && ts.isJsxExpression(only) && only.expression
        ? reader.evaluate(only.expression, env)
        : null
    const value: Value =
      single?.is === 'function' ? single : { is: 'jsx', node: element, env, isInside: true }
    return { ...attributes, props: new Map([...attributes.props, ['children', value]]) }
  }

  /** What the user clicks: the text, else the accessible name, else "a row". */
  function labelOf(tag: JsxTag, env: Env): Label {
    const text = nameOf(tag, env)
    if (text !== null) {
      return { text, from: 'code' }
    }
    return isRow(tag, env) ? { text: 'a row', from: 'row' } : NO_LABEL
  }

  function nameOf(tag: JsxTag, env: Env): string | null {
    const { props } = attributesOf(tag, env)
    const element = ts.isJsxOpeningElement(tag) ? tag.parent : null
    const inside = element ? textOfChildren(element.children, env) : textOf(props.get('children') ?? UNDEFINED)
    const tagName = tag.tagName.getText()
    const value = tagName === 'input' ? props.get('value') : undefined
    const image = (): string | null => {
      const images = element ? imagesIn(element) : []
      const [only] = images
      return images.length === 1 && only ? fixedText(attributesOf(only, env).props.get('alt')) : null
    }
    for (const text of [inside, fixedText(value), fixedText(props.get('aria-label')), fixedText(props.get('title')), image()]) {
      const clean = text?.replace(/\s+/g, ' ').trim()
      if (clean) {
        return clean
      }
    }
    return null
  }

  /** The text that a value shows. Null when a part of it is only known when the app runs. */
  function textOf(value: Value): string | null {
    switch (value.is) {
      case 'text':
        return fixedText(value)
      case 'plain':
        return typeof value.value === 'number' ? String(value.value) : ''
      case 'list':
        return joined(value.items.map(textOf))
      case 'either': {
        const texts = new Set(value.options.map(textOf))
        return texts.size === 1 ? ([...texts][0] ?? null) : null
      }
      case 'jsx':
        return textOfNode(value.node, value.env)
      default:
        return null
    }
  }

  function textOfNode(node: ts.Node, env: Env): string | null {
    if (ts.isJsxText(node)) {
      return jsxText(node.text)
    }
    if (ts.isJsxExpression(node)) {
      return node.expression ? textOf(reader.evaluate(node.expression, env)) : ''
    }
    if (ts.isJsxFragment(node)) {
      return textOfChildren(node.children, env)
    }
    if (!ts.isJsxElement(node)) {
      return ''
    }
    const name = node.openingElement.tagName.getText()
    return name === 'svg' ? '' : textOfChildren(node.children, env)
  }

  function textOfChildren(children: readonly ts.JsxChild[], env: Env): string | null {
    return joined(
      children.map((child) => {
        const text = textOfNode(child, env)
        const tag = ts.isJsxElement(child) ? child.openingElement.tagName.getText() : null
        return text && tag !== null && !INLINE.has(tag) ? ` ${text} ` : text
      })
    )
  }

  /** The label of the only button that sends a form. */
  function submitLabel(form: ts.JsxElement, env: Env): Label {
    const buttons = tagsIn(form).filter((tag) => {
      const { props } = attributesOf(tag, env)
      const name = tag.tagName.getText()
      const type = props.get('type')
      const isSubmit = fixedText(type) === 'submit' || (name === 'button' && type === undefined)
      return isSubmit && !props.has('formAction')
    })
    const [only] = buttons
    const text = buttons.length === 1 && only ? nameOf(only, env) : null
    return text === null ? NO_LABEL : { text, from: 'code' }
  }

  function isRepeated(tag: JsxTag, env: Env): boolean {
    return env.isRepeated && isResult(ts.isJsxOpeningElement(tag) ? tag.parent : tag, env.node)
  }

  /** Whether the element is a repeated table row or list item, or stands directly in or around one. */
  function isRow(tag: JsxTag, env: Env): boolean {
    const isOne = (item: JsxTag): boolean =>
      /^(li|tr)$/.test(item.tagName.getText()) && isRepeated(item, env)
    const element = ts.isJsxOpeningElement(tag) ? tag.parent : tag
    const around = elementAround(element)
    if (isOne(tag) || (around && isOne(around.openingElement))) {
      return true
    }
    if (!ts.isJsxElement(element) || !isRepeated(tag, env)) {
      return false
    }
    const children = element.children.filter((child) => !ts.isJsxText(child) || jsxText(child.text) !== '')
    const [only] = children
    return children.length === 1 && !!only && ts.isJsxElement(only) && /^(li|tr)$/.test(only.openingElement.tagName.getText())
  }

  roots.forEach(({ fn, args }) => enter(fn, args, SHOWN))
  // Reading one can add others. The code does not show when they run.
  guards = [UNCLEAR]
  for (const { fn, context, region: itsRegion, at: from } of later) {
    trail?.reach(fn.node, from)
    if (!ran.has(reader.keyOf(fn))) {
      region = itsRegion
      at = from
      enter(fn, null, context)
    }
  }
}

/** What a component, or else the file that it is in, is called. Null when what stands around it decides. */
function regionOf(name: string, path = ''): Region | null {
  for (const text of [name, path.split('/').at(-1) ?? '']) {
    if (SIDEBAR.test(text)) {
      return AROUND_SIDEBAR.test(name) ? 'other' : 'sidebar'
    }
    if (OVERLAY.test(text)) {
      // A provider or a layout of one can stand around the whole app.
      return AROUND_SIDEBAR.test(name) ? null : 'overlay'
    }
  }
  return null
}

/** The name of a function, or of the constant that it is given to, also through a call such as `memo`. */
function nameOfFunction(node: ts.Node): string {
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
    return node.name.text
  }
  let { parent } = node
  while (ts.isCallExpression(parent) || ts.isParenthesizedExpression(parent)) {
    parent = parent.parent
  }
  return ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : ''
}

function isHandler(name: string): boolean {
  return /^on[A-Z]/.test(name) || /^(action|\w+Action)$/.test(name)
}

function hasLink(value: Value): boolean {
  return value.is === 'object' && passesLink(value.props)
}

/** Whether an element is told to be a `Link`, as in `<Button component={Link} href="/bikes">`. */
function passesLink(props: ReadonlyMap<string, Value>): boolean {
  return [...props.values()].some((value) => value.is === 'package' && value.name === 'next/link#default')
}

/** The addresses that a value can be. Null when one of them is not known. */
function addressesOf(value: Value): Address[] | null {
  const all: Address[] = []
  for (const option of optionsOf(value)) {
    if (option.is === 'text') {
      all.push({ parts: option.parts, at: option.isGiven && option.at ? option.at : null })
    } else if (option.is === 'object') {
      const inner = addressOfObject(option)
      if (!inner) {
        return null
      }
      all.push(...inner)
    } else if (option.is !== 'plain' || typeof option.value === 'number') {
      return null
    }
    // Without an address, as in `show ? '/bikes' : undefined`, there is no link.
  }
  return all
}

/** `{ pathname: '/bikes', query: { state: 'broken' } }` */
function addressOfObject({ props, isOpen }: ObjectValue): Address[] | null {
  if (['host', 'hostname', 'protocol'].some((name) => props.has(name))) {
    return []
  }
  const pathname = props.get('pathname')
  const hasQuery = props.has('query') || props.has('search')
  if (!pathname) {
    // Only the query or the part after `#` changes, on the same page.
    return isOpen ? null : hasQuery ? [{ parts: ['?'], at: null }] : []
  }
  const addresses = addressesOf(pathname)
  return addresses && addresses.map(({ parts, at }) => ({ parts: hasQuery ? [...parts, '?'] : parts, at }))
}

/** Null when a part is not known. */
function joined(texts: ReadonlyArray<string | null>): string | null {
  return texts.includes(null) ? null : texts.join('')
}

/** All tags inside an element, also behind conditions and in lists. */
function tagsIn(element: ts.JsxElement): JsxTag[] {
  const found: JsxTag[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      found.push(node)
    }
    ts.forEachChild(node, visit)
  }
  element.children.forEach(visit)
  return found
}

function imagesIn(element: ts.JsxElement): JsxTag[] {
  return tagsIn(element).filter((tag) => /^(img|Image)$/.test(tag.tagName.getText()))
}

/** What stands around a node without adding an element: parentheses, conditions and fragments. */
function wrapperOf(node: ts.Node): ts.Node | null {
  const { parent } = node
  const isPlain =
    ts.isParenthesizedExpression(parent) ||
    ts.isJsxExpression(parent) ||
    ts.isJsxFragment(parent) ||
    (ts.isConditionalExpression(parent) && parent.condition !== node) ||
    (ts.isBinaryExpression(parent) && parent.right === node) ||
    (ts.isJsxElement(parent) && /^(React\.)?Fragment$/.test(parent.openingElement.tagName.getText()))
  return isPlain ? parent : null
}

function elementAround(node: ts.Node): ts.JsxElement | null {
  let current = node
  for (let next = wrapperOf(current); next; next = wrapperOf(current)) {
    current = next
  }
  return ts.isJsxElement(current.parent) ? current.parent : null
}

/** Whether a function gives back this element itself. */
function isResult(element: ts.Node, fn: ts.Node): boolean {
  let current = element
  for (let next = wrapperOf(current); next; next = wrapperOf(current)) {
    current = next
  }
  const { parent } = current
  if (ts.isArrowFunction(parent)) {
    return parent === fn
  }
  if (!ts.isReturnStatement(parent)) {
    return false
  }
  let around: ts.Node = parent
  while (!ts.isFunctionLike(around) && !ts.isSourceFile(around)) {
    around = around.parent
  }
  return around === fn
}

/** Whether a name stands in what a `return` gives back, but not only for one of its properties. */
function isGivenBack(name: ts.Identifier): boolean {
  if (ts.isPropertyAccessExpression(name.parent)) {
    return false
  }
  let node: ts.Node = name
  while (!ts.isStatement(node) && !ts.isFunctionLike(node) && !ts.isSourceFile(node)) {
    node = node.parent
  }
  return ts.isReturnStatement(node)
}

/**
 * Whether the code only gives back what a constant has, or changes it, as in `response.cookies.delete('session')`. False
 * when it goes somewhere else, such as into a call, because the code does not show what happens to it there.
 */
function isOnlyGivenBack(declaration: ts.VariableDeclaration): boolean {
  const { name } = declaration
  const scope = declaration.parent.parent.parent
  const isOtherUse = (node: ts.Node): boolean =>
    ts.isIdentifier(node) &&
    node !== name &&
    node.text === name.getText() &&
    !ts.isPropertyAccessExpression(node.parent) &&
    !isGivenBack(node)
  return !contains(scope, isOtherUse, true)
}

/** Whether a redirect only ends an action early, as in `if (!user) redirect('/login')` before anything is saved. */
function isEarlyExit(call: ts.Node, fn: ts.Node): boolean {
  let isBehindCondition = false
  for (let node = call; node !== fn && !ts.isSourceFile(node); node = node.parent) {
    const { parent } = node
    if (isBehindCondition && ts.isBlock(parent)) {
      const after = parent.statements.slice(parent.statements.indexOf(node as ts.Statement) + 1)
      if (after.some((statement) => contains(statement, ts.isAwaitExpression))) {
        return true
      }
    }
    if (ts.isIfStatement(parent) && node !== parent.expression) {
      // `if (!user) redirect('/login') else await save()` saves only in the other branch.
      const other = node === parent.thenStatement ? parent.elseStatement : parent.thenStatement
      const isSaved = contains(node, (inner) => ts.isAwaitExpression(inner) && inner.end <= call.pos)
      if (other && !isSaved && contains(other, ts.isAwaitExpression)) {
        return true
      }
    }
    isBehindCondition ||=
      ts.isIfStatement(parent) || ts.isConditionalExpression(parent) || ts.isBinaryExpression(parent)
  }
  return false
}
