import * as ts from 'typescript'
import type { GraphEdge, LinkCode, LinkGaps, LinkKind, OpenLink } from '../../../shared/graph'
import { isCode } from '../../graph/discover'
import type { Linker } from '../../graph/links'
import { lineOf, unwrap } from '../../graph/uses'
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
import { isConfigFile, type Structural } from './routes'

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

type JsxTag = ts.JsxOpeningLikeElement

type Address = { parts: TextPart[]; at: ts.Node | null }

const NO_LABEL: Label = { text: '', from: 'none' }
/** Code that runs because a page is shown. */
const SHOWN: Context = { isStarted: false, label: NO_LABEL, action: null }
/** The events of what the user clicks. The text of the element says what that is. */
const CLICKS = /^on(Click|DoubleClick|Press|Select|MouseDown|MouseUp|PointerDown|PointerUp)$/
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
/** What a file has that opens a page, or that can lead to such a file without an import at its top. */
const OPENS = /next\/(link|navigation|router)|\bhref\b|<a\b|\.(push|replace)\s*\(|\bimport\s*\(/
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
export function readPageLinks(input: Input): { edges: GraphEdge[]; gaps: LinkGaps } {
  const { structural, files, sources, imports } = input
  const reader = createReader(sources, input.linker, input.resolveFile)
  const match = createMatcher(structural, files, readBasePath(files, reader))
  const canOpen = filesThatOpen(sources, imports)

  const edges: GraphEdge[] = []
  const gaps: LinkGaps = { unreadable: [], noPage: [], withoutLink: [] }
  const seen = new Set<string>()
  const read = new Set<string>()
  const isNew = (...parts: unknown[]): boolean => {
    const key = JSON.stringify(parts)
    return !seen.has(key) && Boolean(seen.add(key))
  }

  for (const { id, kind, file } of structural) {
    if (kind === 'middleware' || !isCode(file) || read.has(id) || !canOpen.has(file)) {
      continue
    }
    read.add(id)
    const names = kind === 'endpoint' ? HTTP_METHODS : ['default']
    readOrigin(
      reader,
      canOpen,
      names.map((name) => reader.exported(file, name)),
      (link, address) => {
        const { label, ...code } = link
        const matched: Destination = address ? match(address, link.kind === 'a') : { to: 'unreadable' }
        // A layout does not know which page is open, so a link that only changes the query stays without a page there.
        const found: Destination =
          matched.to === 'same-page' && kind === 'route' ? { to: 'page', id, hasQuery: true } : matched
        const open: OpenLink = { from: id, label, ...code }
        if (found.to === 'page') {
          // Without a query, a link to the page that has it changes nothing.
          if ((found.id !== id || found.hasQuery) && isNew(found, open)) {
            edges.push({ kind: 'opens', from: id, to: found.id, label, link: code })
          }
        } else if (found.to === 'unreadable') {
          if (isNew(found, open)) {
            gaps.unreadable.push(open)
          }
        } else if (found.to === 'no-page' && isNew(found, open)) {
          gaps.noPage.push({ ...open, address: found.address })
        }
      }
    )
  }

  const opened = new Set(edges.flatMap(({ from, to }) => (from === to ? [] : [to])))
  const pages = structural.filter(({ kind, label, file }) => kind === 'route' && isLinkable(label, file))
  gaps.withoutLink = [...new Set(pages.map(({ id }) => id))].filter((id) => !opened.has(id))
  return { edges, gaps }
}

/** The start page needs no link, and nothing links to error pages or to pages that open over another one. */
function isLinkable(url: string, file: string): boolean {
  const isError = /^(src\/)?pages\/(404|500)\./.test(file)
  return url !== '/' && !isError && !url.split('/').some((name) => name.startsWith('(.'))
}

/** The files with code that opens a page, and the ones that import them. */
function filesThatOpen(
  sources: ReadonlyMap<string, string>,
  imports: ReadonlyMap<string, readonly string[]>
): Set<string> {
  const importers = new Map<string, string[]>()
  for (const [file, targets] of imports) {
    for (const target of targets) {
      importers.set(target, [...(importers.get(target) ?? []), file])
    }
  }
  const found = new Set([...sources].flatMap(([path, source]) => (OPENS.test(source) ? [path] : [])))
  // A set also visits what is added on the way.
  for (const path of found) {
    importers.get(path)?.forEach((importer) => found.add(importer))
  }
  return found
}

/** The `basePath` of the Next.js config, when it is a fixed text. */
function readBasePath(files: readonly string[], reader: Reader): string {
  const path = files.find((file) => isConfigFile(file) && file.startsWith('next.config.'))
  const env = path === undefined ? null : reader.fileEnv(path)
  if (!env) {
    return ''
  }
  const exported = env.node.getSourceFile().statements.flatMap((statement) => exportedBy(statement)).at(-1)
  const configs = exported
    ? configsOf(exported, env, reader, new Set())
    : configsIn(reader.exported(env.path, 'default'), reader)
  const found = new Set(
    configs.flatMap(({ props }) => {
      const text = fixedText(props.get('basePath'))
      return text === null ? [] : [text]
    })
  )
  return found.size === 1 ? ([...found][0] ?? '') : ''
}

/** The value of `export default …` or `module.exports = …`. */
function exportedBy(statement: ts.Statement): ts.Expression[] {
  if (ts.isExportAssignment(statement)) {
    return [statement.expression]
  }
  const expression = ts.isExpressionStatement(statement) ? statement.expression : null
  const isCommon =
    expression !== null &&
    ts.isBinaryExpression(expression) &&
    expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    expression.left.getText() === 'module.exports'
  return isCommon ? [expression.right] : []
}

/** The configs that an expression can be. A call of a package, such as `withPlugin(options)(config)`, passes one on. */
function configsOf(expression: ts.Expression, env: Env, reader: Reader, seen: Set<ts.Node>): ObjectValue[] {
  const node = unwrap(expression)
  if (seen.has(node)) {
    return []
  }
  seen.add(node)
  const found = configsIn(reader.evaluate(node, env), reader)
  if (found.length > 0) {
    return found
  }
  if (ts.isCallExpression(node)) {
    for (const argument of node.arguments) {
      const inner = configsOf(argument, env, reader, seen)
      if (inner.length > 0) {
        return inner
      }
    }
  } else if (ts.isIdentifier(node)) {
    const variable = node
      .getSourceFile()
      .statements.flatMap((statement) => (ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : []))
      .find(({ name }) => ts.isIdentifier(name) && name.text === node.text)
    return variable?.initializer ? configsOf(variable.initializer, env, reader, seen) : []
  }
  return []
}

/** A config is an object, or a function that gives one. */
function configsIn(value: Value, reader: Reader): ObjectValue[] {
  return optionsOf(value)
    .flatMap((option) => (option.is === 'function' ? optionsOf(reader.resultOf(option, null)) : [option]))
    .flatMap((option) => (option.is === 'object' ? [option] : []))
}

/** Follows one file of the app through everything that it shows and runs. `address` is null when it is not known. */
function readOrigin(
  reader: Reader,
  canOpen: ReadonlySet<string>,
  roots: readonly Value[],
  found: (link: LinkCode & { label: string }, address: TextPart[] | null) => void
): void {
  const visited = new Set<string>()
  const ran = new Set<number>()
  /** Functions that something else gets. They run here only if the code does not show where it runs them. */
  const later: Array<{ fn: FunctionValue; context: Context }> = []
  /** The functions around the code that is being read. */
  const inside: ts.Node[] = []
  /** Calls that got functions or a `Link`, so they can open a page although nothing in their file does. */
  const handed = new Set<Env>()

  function enter(fn: FunctionValue, values: readonly Value[] | null, context: Context, isRepeated = false): void {
    ran.add(reader.keyOf(fn))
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
    if (visited.has(key)) {
      return
    }
    visited.add(key)
    inside.push(fn.node)
    if (ts.isBlock(body)) {
      walk(body, env, context)
    } else {
      walkResult(body as ts.Expression, env, context)
    }
    inside.pop()
  }

  function walk(node: ts.Node, env: Env, context: Context): void {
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
      for (const statement of node.statements) {
        walk(statement, env, context)
        if (ts.isReturnStatement(statement) || alwaysReturns(statement, env)) {
          return
        }
      }
      return
    }
    if (ts.isIfStatement(node)) {
      walk(node.expression, env, context)
      const truth = truthOf(reader.evaluate(node.expression, env))
      if (truth !== false) {
        walk(node.thenStatement, env, context)
      }
      if (truth !== true && node.elseStatement) {
        walk(node.elseStatement, env, context)
      }
      return
    }
    if (ts.isConditionalExpression(node)) {
      walk(node.condition, env, context)
      const truth = truthOf(reader.evaluate(node.condition, env))
      if (truth !== false) {
        walk(node.whenTrue, env, context)
      }
      if (truth !== true) {
        walk(node.whenFalse, env, context)
      }
      return
    }
    if (ts.isBinaryExpression(node)) {
      walkBinary(node, env, context)
      return
    }
    if (ts.isVariableDeclaration(node)) {
      if (node.initializer) {
        walkStored(node.initializer, env, context)
      }
      return
    }
    if (ts.isReturnStatement(node)) {
      if (node.expression) {
        walkResult(node.expression, env, context)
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
      }
      walkFileJsx(reader.evaluate(node, env), context)
      return
    }
    ts.forEachChild(node, (child) => walk(child, env, context))
  }

  /** JSX that stands in a constant of a file is shown where the constant is used. */
  function walkFileJsx(value: Value, context: Context): void {
    for (const option of optionsOf(value)) {
      if (option.is === 'jsx' && ts.isSourceFile(option.env.node) && !option.isInside) {
        const key = `jsx ${reader.keyOf(option)}`
        if (!visited.has(key)) {
          visited.add(key)
          walk(option.node, option.env, context)
        }
      }
    }
  }

  function alwaysReturns(statement: ts.Statement, env: Env): boolean {
    if (!ts.isIfStatement(statement) || truthOf(reader.evaluate(statement.expression, env)) !== true) {
      return false
    }
    const { thenStatement } = statement
    const last = ts.isBlock(thenStatement) ? thenStatement.statements.at(-1) : thenStatement
    return last !== undefined && ts.isReturnStatement(last)
  }

  function walkBinary(node: ts.BinaryExpression, env: Env, context: Context): void {
    const { kind } = node.operatorToken
    if (kind === ts.SyntaxKind.AmpersandAmpersandToken || kind === ts.SyntaxKind.BarBarToken) {
      walk(node.left, env, context)
      const truth = truthOf(reader.evaluate(node.left, env))
      if (truth !== (kind === ts.SyntaxKind.BarBarToken)) {
        walk(node.right, env, context)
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
      walkCall(value, env, context, true)
    } else {
      walk(value, env, context)
    }
  }

  function wait(values: readonly Value[], context: Context): void {
    for (const fn of values.flatMap((value) => functionsIn(value))) {
      later.push({ fn, context })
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
        addLink('redirect', true, label, args?.[0] ?? UNKNOWN, call, env)
      } else if (name === 'router#push' || name === 'router#replace') {
        const at = ts.isPropertyAccessExpression(callee) ? callee.name : call
        const label = context.isStarted ? context.label : NO_LABEL
        addLink(name === 'router#push' ? 'push' : 'replace', !context.isStarted, label, args?.[0] ?? UNKNOWN, at, env)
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
    const entries = reader.entriesOf(target)
    for (const callback of callbacks) {
      if (entries) {
        entries.forEach((entry) => enter(callback, [given(entry)], context, isEach))
      } else {
        enter(callback, null, context, isEach)
      }
    }
    return true
  }

  function addLink(kind: LinkKind, automatic: boolean, label: Label, target: Value, at: ts.Node, env: Env): void {
    const place = (node: ts.Node): { file: string; line: number } => {
      const source = node.getSourceFile()
      return { file: source.fileName, line: lineOf(source, node.getStart(source)) }
    }
    const link = { label: label.text, kind, automatic, labelFrom: label.from }
    const addresses = addressesOf(target)
    if (!addresses) {
      found({ ...link, file: env.path, line: place(at).line }, null)
      return
    }
    for (const address of addresses) {
      found({ ...link, ...place(address.at ?? at) }, address.parts)
    }
  }

  function walkElement(tag: JsxTag, element: ts.JsxElement | null, env: Env): void {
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
          addLink(isLink ? 'link' : 'a', false, labelOf(tag, env), props.get('href') ?? UNKNOWN, tag, env)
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
          later.push({ fn, context: own })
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
          later.push({ fn, context })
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

  for (const root of roots) {
    functionsIn(root).forEach((fn) => enter(fn, null, SHOWN))
  }
  // Reading one can add others.
  for (const { fn, context } of later) {
    if (!ran.has(reader.keyOf(fn))) {
      enter(fn, null, context)
    }
  }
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
