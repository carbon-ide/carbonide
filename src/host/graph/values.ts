import * as ts from 'typescript'
import type { Linker } from './links'
import { scriptKind } from './parse'
import { createPattern, type Pattern } from './patterns'
import { isFunctionLiteral, unwrap } from './uses'

/** A piece of a text. Null stands for a part that is only known when the app runs. */
export type TextPart = string | null

export type FunctionNode = ts.FunctionLikeDeclaration

export type TextValue = {
  is: 'text'
  parts: TextPart[]
  /** Where the text stands in a list, an object or an argument. */
  at?: ts.Node
  /** Set when an entry of a list or a caller brought the text here, so `at` tells it apart from its neighbors. */
  isGiven?: boolean
}
export type FunctionValue = { is: 'function'; node: FunctionNode; env: Env; bound: Value[] }
export type ObjectValue = {
  is: 'object'
  props: Map<string, Value>
  /** Whether it can have more than `props`. */
  isOpen: boolean
}
export type ListValue = {
  is: 'list'
  items: Value[]
  /** Set when the code shows the entries, but not at which place each one is. */
  isUnordered?: boolean
  /** Set when only the running app knows whether all of the entries are there. */
  canMiss?: boolean
  /** With `canMiss`, the entries that are clearly there all the same. */
  sure?: ReadonlySet<Value>
}
/** `isInside` stands for the children of the element instead of the element. */
export type JsxValue = { is: 'jsx'; node: ts.Node; env: Env; isInside: boolean }
/** `holds` has the functions that went into it, such as the callback of an unknown hook. */
export type UnknownValue = { is: 'unknown'; holds: readonly FunctionValue[] }

/** What an expression is, as far as the code shows. */
export type Value =
  | TextValue
  | { is: 'plain'; value: undefined | null | boolean | number }
  | ObjectValue
  | ListValue
  | FunctionValue
  | JsxValue
  | { is: 'either'; options: Value[] }
  /** A name of a package, such as `next/link#default`. `router` is what `useRouter` gives. */
  | { is: 'package'; name: string }
  | { is: 'file'; path: string }
  | UnknownValue

/** A file, or one call of a function with what its parameters are. */
export type Env = {
  id: number
  path: string
  node: ts.SourceFile | FunctionNode
  parent: Env | null
  params: Map<string, Value>
  /** Whether the function runs once for each entry of a list. */
  isRepeated: boolean
  known: Map<ts.Node, Value>
  /** The answers of `evaluate`. */
  values: Map<ts.Node, Value>
  /** The functions that the code in it makes. */
  functions: Map<FunctionNode, FunctionValue>
}

/** The names of a file that something is written to. */
type Writes = {
  /** Names that get a new value. */
  assigned: Set<string>
  /** Lists and objects that are changed in place. */
  changed: Set<string>
  /**
   * Names with a list that gets another order in place, by how deep the list is in them: 0 for `links.sort()` and 1 for
   * `nav.main.sort()`.
   */
  moved: Map<number, Set<string>>
}

export type Reader = ReturnType<typeof createReader>

/** `changing` is a variable that can get another value, as with `let`. */
type Declaration =
  | { variable: ts.VariableDeclaration }
  | { changing: ts.VariableDeclaration }
  | { node: ts.Node }
  | { import: string }
  | 'other'

/**
 * Where a name gets its value. `path` is what is taken out of the constant, as `['0', 'id']` in `const [{ id }] = …`.
 * `global` is declared nowhere, `changing` can get another value, and `other` is anything else, such as a loop variable.
 */
export type NameSource =
  | { is: 'parameter'; env: Env }
  | { is: 'constant'; node: ts.Expression; env: Env; path: string[] }
  | { is: 'class'; node: ts.ClassDeclaration; env: Env }
  | { is: 'package'; name: string }
  | { is: 'function' | 'changing' | 'global' | 'other' }

export const UNKNOWN: UnknownValue = { is: 'unknown', holds: [] }
/** Stands for an answer that is still being worked out. */
const PENDING: UnknownValue = { is: 'unknown', holds: [] }
export const UNDEFINED: Value = { is: 'plain', value: undefined }

const MAX_OPTIONS = 32
const MAX_DEPTH = 150
/** How far `originalOf` goes back. */
const MAX_STEPS = 12
/** How often a function can be inside itself. */
export const MAX_SELF = 5
/** Calls that give back the function that they get. */
const SAME_FUNCTION = new Set([
  'react#memo',
  'react#forwardRef',
  'react#cache',
  'react#useCallback',
  'react#useEffectEvent'
])
const ACTION_STATE = new Set(['react#useActionState', 'react-dom#useFormState'])
const LOADERS = new Set(['react#lazy', 'next/dynamic#default'])
/** Known calls that run none of the functions they get. The result runs them. */
export const KEEPS_FUNCTIONS = new Set([...SAME_FUNCTION, ...ACTION_STATE, ...LOADERS])
const CHANGES_LIST = new Set(['push', 'unshift', 'splice', 'pop', 'shift', 'fill', 'copyWithin'])
/** Methods that move the entries of the list itself. */
const MOVES_ENTRIES = new Set(['sort', 'reverse'])

export function either(options: readonly Value[]): Value {
  const flat = options.flatMap((value) => (value.is === 'either' ? value.options : [value]))
  if (flat.length === 0) {
    return UNDEFINED
  }
  if (flat.length > MAX_OPTIONS) {
    return unknownWith(flat)
  }
  return flat.length === 1 && flat[0] ? flat[0] : { is: 'either', options: flat }
}

export function optionsOf(value: Value): Value[] {
  return value.is === 'either' ? value.options : [value]
}

const NO_FUNCTIONS: readonly FunctionValue[] = []
/** The functions in each list and object, because the same ones are asked for on every page. */
const knownFunctions = new WeakMap<Value, readonly FunctionValue[]>()

/** The functions in a value, also in its lists and objects. */
export function functionsIn(value: Value): readonly FunctionValue[] {
  switch (value.is) {
    case 'function':
      return [value]
    case 'unknown':
      return value.holds
    case 'object':
    case 'list':
    case 'either': {
      let found = knownFunctions.get(value)
      if (!found) {
        found = [...new Set(collectFunctions(value, 0))]
        knownFunctions.set(value, found)
      }
      return found
    }
    default:
      return NO_FUNCTIONS
  }
}

/** Something unknown that the functions in some values went into, each of them once. */
function unknownWith(values: readonly Value[]): UnknownValue {
  const holds = new Set<FunctionValue>()
  values.forEach((value) => functionsIn(value).forEach((fn) => holds.add(fn)))
  return { is: 'unknown', holds: [...holds] }
}

function collectFunctions(value: Value, depth: number): FunctionValue[] {
  if (depth > 5) {
    return []
  }
  const inAll = (values: Iterable<Value>): FunctionValue[] =>
    [...values].flatMap((item) => collectFunctions(item, depth + 1))
  switch (value.is) {
    case 'function':
      return [value]
    case 'object':
      return inAll(value.props.values())
    case 'list':
      return inAll(value.items)
    case 'either':
      return inAll(value.options)
    case 'unknown':
      return [...value.holds]
    default:
      return []
  }
}

/** The text of a value when the code shows all of it. */
export function fixedText(value: Value | undefined): string | null {
  if (value?.is === 'either') {
    const texts = new Set(value.options.map(fixedText))
    return texts.size === 1 ? ([...texts][0] ?? null) : null
  }
  return value?.is === 'text' && value.parts.every((part) => part !== null) ? value.parts.join('') : null
}

/** Whether a condition holds. Null when only the running app knows. */
export function truthOf(value: Value): boolean | null {
  switch (value.is) {
    case 'plain':
      return Boolean(value.value)
    case 'text':
      return value.parts.some((part) => part) ? true : value.parts.includes(null) ? null : false
    case 'either': {
      const all = new Set(value.options.map(truthOf))
      return all.size === 1 ? ([...all][0] ?? null) : null
    }
    case 'unknown':
      return null
    default:
      return true
  }
}

/** Marks the texts in a value as given. A text without a place of its own gets `node`. */
export function given(value: Value, node?: ts.Node): Value {
  switch (value.is) {
    case 'text': {
      const at = node ?? value.at
      return value.isGiven || !at ? value : { ...value, at, isGiven: true }
    }
    case 'either':
      return { is: 'either', options: value.options.map((item) => given(item, node)) }
    case 'list':
      return { ...value, items: value.items.map((item) => given(item)) }
    case 'object':
      return { ...value, props: new Map([...value.props].map(([name, item]) => [name, given(item)])) }
    default:
      return value
  }
}

/**
 * The same value when its lists at one depth can have another order. Depth 0 is the value itself, and 1 is what stands in
 * its entries or properties. The lists at other depths keep their order.
 */
function withoutOrder(value: Value, depth: number): Value {
  switch (value.is) {
    case 'list':
      return depth === 0
        ? { ...value, isUnordered: value.isUnordered || value.items.length > 1 }
        : { ...value, items: value.items.map((item) => withoutOrder(item, depth - 1)) }
    case 'object':
      return depth === 0
        ? value
        : { ...value, props: new Map([...value.props].map(([name, item]) => [name, withoutOrder(item, depth - 1)])) }
    case 'either':
      return { is: 'either', options: value.options.map((item) => withoutOrder(item, depth)) }
    default:
      return value
  }
}

/** Whether `entriesOf` gives the entries of a value at their places. */
function isOrdered(value: Value): boolean {
  return value.is === 'list' ? !value.isUnordered : value.is === 'plain'
}

/** Whether `entriesOf` can give entries of a value that are not there when the app runs. */
function canMissEntries(value: Value): boolean {
  return value.is === 'list' ? value.canMiss === true : value.is !== 'plain'
}

/** The entries of a list that are there whenever the app runs. */
export function sureEntriesOf(value: Value): ReadonlySet<Value> {
  return value.is !== 'list' ? new Set() : value.canMiss ? (value.sure ?? new Set()) : new Set(value.items)
}

/** Notes where a text stands, unless it was given and so has a better place. */
export function placed(value: Value, at: ts.Node): Value {
  if (value.is === 'either') {
    return { is: 'either', options: value.options.map((item) => placed(item, at)) }
  }
  return value.is === 'text' && !value.isGiven ? { ...value, at } : value
}

/** JSX keeps a gap inside a line, but no line break with the spaces around it. */
export function jsxText(text: string): string {
  const lines = text.split(/\r?\n/)
  const kept = lines.map((line, index) => {
    const start = index === 0 ? line : line.trimStart()
    return index === lines.length - 1 ? start : start.trimEnd()
  })
  return decodeEntities(kept.filter(Boolean).join(' '))
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  larr: '←',
  rarr: '→',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  middot: '·',
  times: '×',
  copy: '©'
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (whole, name: string) => {
    if (!name.startsWith('#')) {
      return ENTITIES[name] ?? whole
    }
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

/**
 * The syntax trees of files, with what each one declares and writes to. All of it comes from the text of one file alone, so
 * several readers of the same texts can share it.
 */
export type Trees = {
  files: Map<string, ts.SourceFile>
  declarations: Map<ts.Node, Map<string, Declaration>>
  writes: Map<ts.SourceFile, Writes>
}

export function createTrees(): Trees {
  return { files: new Map(), declarations: new Map(), writes: new Map() }
}

/**
 * Works out what expressions are without running them: texts, lists, objects, functions and JSX, also across files and
 * through the arguments of a call. Everything that the code does not show is unknown.
 *
 * Code that leads back to itself is cut short, and where that happens depends on what the reader was asked before.
 */
export function createReader(
  sources: Pick<ReadonlyMap<string, string>, 'get'>,
  linker: Pick<Linker, 'declarationOf' | 'exportOf'>,
  resolveFile: (from: string, spec: string) => string | null,
  { files: trees, declarations, writes }: Trees = createTrees()
) {
  const files = new Map<string, Env | null>()
  const calls = new Map<string, Env>()
  const results = new Map<Env, Value>()
  const nodeIds = new Map<ts.Node, number>()
  const valueIds = new Map<Value, number>()
  const valueKeys = new Map<string, number>()
  /** The functions whose result is being worked out. */
  const running: ts.Node[] = []
  let depth = 0
  /** How often an answer was cut short, by the depth or by code that leads back to itself. */
  let cuts = 0
  let nextId = 0

  function idOf(node: ts.Node): number {
    let id = nodeIds.get(node)
    if (id === undefined) {
      nextId += 1
      id = nextId
      nodeIds.set(node, id)
    }
    return id
  }

  /** The same number for values that are alike, so one call with the same arguments is read once. */
  function keyOf(value: Value): number {
    let id = valueIds.get(value)
    if (id === undefined) {
      const text = describe(value)
      id = valueKeys.get(text) ?? valueKeys.size
      valueKeys.set(text, id)
      valueIds.set(value, id)
    }
    return id
  }

  function describe(value: Value): string {
    switch (value.is) {
      case 'text':
        return JSON.stringify([value.is, value.parts, value.at ? idOf(value.at) : 0, value.isGiven ?? false])
      case 'plain':
        return `plain ${String(value.value)}`
      case 'object':
        return JSON.stringify([value.is, value.isOpen, [...value.props].map(([name, item]) => [name, keyOf(item)])])
      case 'list':
        return JSON.stringify([
          value.is,
          value.items.map(keyOf),
          value.isUnordered ?? false,
          value.canMiss ?? false,
          value.items.flatMap((item, index) => (value.sure?.has(item) ? [index] : []))
        ])
      case 'either':
        return JSON.stringify([value.is, value.options.map(keyOf)])
      case 'function':
        return JSON.stringify([value.is, idOf(value.node), value.env.id, value.bound.map(keyOf)])
      case 'jsx':
        return JSON.stringify([value.is, idOf(value.node), value.env.id, value.isInside])
      case 'package':
        return `package ${value.name}`
      case 'file':
        return `file ${value.path}`
      case 'unknown':
        return JSON.stringify([value.is, value.holds.map(keyOf)])
    }
  }

  function newEnv(partial: Pick<Env, 'path' | 'node' | 'parent' | 'isRepeated'>): Env {
    nextId += 1
    return { ...partial, id: nextId, params: new Map(), known: new Map(), values: new Map(), functions: new Map() }
  }

  /** The same object each time, so lists of functions can leave out the ones that they have. */
  function functionOf(node: FunctionNode, env: Env): FunctionValue {
    let fn = env.functions.get(node)
    if (!fn) {
      fn = { is: 'function', node, env, bound: [] }
      env.functions.set(node, fn)
    }
    return fn
  }

  function fileEnv(path: string): Env | null {
    let env = files.get(path)
    if (env === undefined) {
      const source = sources.get(path)
      const kind = scriptKind(path)
      env =
        source === undefined || kind === undefined
          ? null
          : newEnv({
              path,
              node: treeOf(path, source, kind),
              parent: null,
              isRepeated: false
            })
      files.set(path, env)
    }
    return env
  }

  function treeOf(path: string, source: string, kind: ts.ScriptKind): ts.SourceFile {
    let tree = trees.get(path)
    if (!tree) {
      tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
      trees.set(path, tree)
    }
    return tree
  }

  function writesOf(source: ts.SourceFile): Writes {
    let found = writes.get(source)
    if (!found) {
      found = findWrites(source)
      writes.set(source, found)
    }
    return found
  }

  function declarationsOf(node: ts.Node): Map<string, Declaration> {
    let found = declarations.get(node)
    if (!found) {
      found = findDeclarations(node)
      declarations.set(node, found)
    }
    return found
  }

  /** What a name stands for at a place in the code. */
  function lookUp(name: string, from: ts.Node, env: Env): Value {
    const written = writesOf(from.getSourceFile())
    if (written.assigned.has(name)) {
      return UNKNOWN
    }
    return afterWrites(name, find(name, from, env), written)
  }

  /** What is left to know about a value when the code changes it somewhere. */
  function afterWrites(name: string, value: Value, { changed, moved }: Writes): Value {
    if ((value.is === 'list' || value.is === 'object') && changed.has(name)) {
      return UNKNOWN
    }
    if (moved.size === 0) {
      return value
    }
    return [...moved].reduce((left, [depth, names]) => (names.has(name) ? withoutOrder(left, depth) : left), value)
  }

  function find(name: string, from: ts.Node, env: Env): Value {
    const found = locate(name, from, env)
    return 'is' in found ? found : declared(name, found.declaration, found.env)
  }

  /** Where a name gets its value, also in another file. Unlike `evaluate`, it says so when the value is not known. */
  function sourceOf(name: ts.Identifier, env: Env): NameSource {
    let source: NameSource = { is: 'global' }
    const found = locate(name.text, name, env, (owner) => {
      source = owner ? { is: 'parameter', env: owner } : { is: 'other' }
    })
    return 'is' in found ? source : sourceOfDeclaration(name.text, found.declaration, found.env)
  }

  function sourceOfDeclaration(name: string, declaration: Declaration, env: Env): NameSource {
    if (declaration === 'other') {
      return { is: 'other' }
    }
    if ('changing' in declaration) {
      return { is: 'changing' }
    }
    if ('variable' in declaration) {
      const { name: pattern, initializer } = declaration.variable
      const path = ts.isIdentifier(pattern) ? [] : pathIn(pattern, name)
      return initializer ? { is: 'constant', node: initializer, env, path } : { is: 'other' }
    }
    if ('node' in declaration) {
      const { node } = declaration
      if (ts.isExportAssignment(node)) {
        return { is: 'constant', node: node.expression, env, path: [] }
      }
      return ts.isClassDeclaration(node)
        ? { is: 'class', node, env }
        : { is: ts.isFunctionDeclaration(node) ? 'function' : 'other' }
    }
    const found = linker.declarationOf(env.path, declaration.import)
    if (found && 'from' in found) {
      return { is: 'package', name: `${found.from}#${found.source}` }
    }
    const other = found && 'local' in found ? fileEnv(found.path) : null
    const local = found && 'local' in found ? found.local : ''
    const declared = other ? declarationsOf(other.node).get(local) : undefined
    // The linker already followed the name to the file that declares it.
    return other && declared && !(typeof declared === 'object' && 'import' in declared)
      ? sourceOfDeclaration(local, declared, other)
      : { is: 'other' }
  }

  /**
   * The declaration of a name, or its value when a call gives it or the code does not show it. `onParameter` gets the call
   * that a parameter belongs to, or null when the function around the name was not called.
   */
  function locate(
    name: string,
    from: ts.Node,
    env: Env,
    onParameter?: (owner: Env | null) => void
  ): Value | { declaration: Declaration; env: Env } {
    let current: Env | null = env
    for (let node = from.parent; node && current; node = node.parent) {
      if (ts.isFunctionLike(node)) {
        if (node !== current.node) {
          if (node.parameters.some((parameter) => namesIn(parameter.name).includes(name))) {
            onParameter?.(null)
            return UNKNOWN
          }
          continue
        }
        const param = current.params.get(name)
        if (param) {
          onParameter?.(current)
          return param
        }
        const { parent }: Env = current
        if (ts.isFunctionExpression(node) && node.name?.text === name && parent) {
          return functionOf(node, parent)
        }
        current = parent
        continue
      }
      const declaration = declares(node) ? declarationsOf(node).get(name) : undefined
      if (declaration) {
        return { declaration, env: current }
      }
    }
    return name === 'undefined' ? UNDEFINED : UNKNOWN
  }

  /**
   * The code that gives a constant its value. `key` is what is taken out of it, as in `const { data } = …`, and null for
   * the whole value. With `isFirst`, it also gives the first value of a variable that can get another one.
   */
  function initializerOf(
    name: ts.Identifier,
    env: Env,
    isFirst = false
  ): { node: ts.Expression; env: Env; key: string | null } | null {
    const found = locate(name.text, name, env)
    if ('is' in found || typeof found.declaration === 'string') {
      return null
    }
    const { declaration } = found
    const variable =
      'variable' in declaration ? declaration.variable : isFirst && 'changing' in declaration ? declaration.changing : null
    if (!variable?.initializer) {
      return null
    }
    const key = ts.isIdentifier(variable.name) ? null : keyIn(variable.name, name.text)
    return { node: variable.initializer, env: found.env, key }
  }

  /**
   * What an expression was before the code changed it. `evaluate` knows nothing about `url` or `request` in a file with
   * `url.pathname = '/login'` or `request.nextUrl.pathname = '/login'`.
   */
  function originalOf(expression: ts.Expression, env: Env, steps = 0): Value {
    const node = unwrap(expression)
    const value = evaluate(node, env)
    if (value.is !== 'unknown' || steps >= MAX_STEPS) {
      return value
    }
    if (ts.isIdentifier(node)) {
      const found = locate(node.text, node, env)
      if ('is' in found) {
        return found
      }
      const first = initializerOf(node, env, true)
      const start = first ? originalOf(first.node, first.env, steps + 1) : UNKNOWN
      return first?.key ? member(start, first.key) : first?.key === null ? start : UNKNOWN
    }
    if (ts.isPropertyAccessExpression(node)) {
      return member(originalOf(node.expression, env, steps + 1), node.name.text)
    }
    const callee = ts.isCallExpression(node) ? unwrap(node.expression) : null
    const isCopy = callee && ts.isPropertyAccessExpression(callee) && callee.name.text === 'clone'
    // `request.nextUrl.clone()` and `new URL(request.url)`
    const source = isCopy ? callee.expression : ts.isNewExpression(node) ? node.arguments?.[0] : undefined
    const start = source ? originalOf(source, env, steps + 1) : UNKNOWN
    return isRequestAddress(start) ? start : value
  }

  function declared(name: string, declaration: Declaration, env: Env): Value {
    if (declaration === 'other' || 'changing' in declaration) {
      return UNKNOWN
    }
    if ('import' in declaration) {
      return fromElsewhere(linker.declarationOf(env.path, declaration.import))
    }
    if ('node' in declaration) {
      const { node } = declaration
      if (ts.isFunctionDeclaration(node)) {
        return functionOf(node, env)
      }
      if (ts.isExportAssignment(node)) {
        return evaluate(node.expression, env)
      }
      return ts.isEnumDeclaration(node) ? enumValue(node, env) : UNKNOWN
    }
    const { variable } = declaration
    let value = env.known.get(variable)
    if (!value) {
      // A name that leads back to itself stays unknown.
      env.known.set(variable, PENDING)
      value = variable.initializer ? evaluate(variable.initializer, env) : UNKNOWN
      env.known.set(variable, value)
    } else if (value === PENDING) {
      cuts += 1
    }
    if (ts.isIdentifier(variable.name)) {
      return value
    }
    const names = new Map<string, Value>()
    bind(variable.name, value, env, names)
    return names.get(name) ?? UNKNOWN
  }

  function enumValue(node: ts.EnumDeclaration, env: Env): Value {
    const props = new Map<string, Value>()
    for (const { name, initializer } of node.members) {
      if (initializer && (ts.isIdentifier(name) || ts.isStringLiteral(name))) {
        props.set(name.text, evaluate(initializer, env))
      }
    }
    return { is: 'object', props, isOpen: true }
  }

  function fromElsewhere(found: ReturnType<Linker['declarationOf']>): Value {
    if (!found) {
      return UNKNOWN
    }
    if ('from' in found) {
      return { is: 'package', name: `${found.from}#${found.source}` }
    }
    if ('file' in found) {
      return { is: 'file', path: found.file }
    }
    const env = fileEnv(found.path)
    if (!env) {
      return UNKNOWN
    }
    const { node } = env
    const written = writesOf(node.getSourceFile())
    const declaration = declarationsOf(node).get(found.local)
    if (!declaration || written.assigned.has(found.local)) {
      return UNKNOWN
    }
    return afterWrites(found.local, declared(found.local, declaration, env), written)
  }

  /** What a file exports by a name. */
  function exported(path: string, name: string): Value {
    return fromElsewhere(linker.exportOf(path, name))
  }

  /** Gives the names of a parameter or a variable their values. */
  function bind(name: ts.BindingName, value: Value, env: Env, names: Map<string, Value>): void {
    if (ts.isIdentifier(name)) {
      names.set(name.text, value)
      return
    }
    const taken = new Set<string>()
    for (const [index, element] of name.elements.entries()) {
      if (ts.isOmittedExpression(element)) {
        continue
      }
      let part: Value
      if (element.dotDotDotToken) {
        part =
          value.is === 'object'
            ? { ...value, props: new Map([...value.props].filter(([key]) => !taken.has(key))) }
            : unknownWith([value])
      } else if (ts.isArrayBindingPattern(name)) {
        part = member(value, String(index))
      } else {
        const key = element.propertyName ?? element.name
        const text = ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : null
        part = text === null ? UNKNOWN : member(value, text)
        taken.add(text ?? '')
      }
      if (element.initializer && part.is === 'plain' && part.value === undefined) {
        part = evaluate(element.initializer, env)
      }
      bind(element.name, part, env, names)
    }
  }

  /** One call of a function. Without `args`, nothing is known about what it gets. */
  function callOf(fn: FunctionValue, args: readonly Value[] | null, isRepeated = false): Env {
    const all = args && [...fn.bound, ...args]
    const given = all ? all.map(keyOf).join() : 'any'
    const key = `${idOf(fn.node)} ${fn.env.id} ${isRepeated} ${given} ${fn.bound.map(keyOf).join()}`
    let env = calls.get(key)
    if (env) {
      return env
    }
    env = newEnv({ path: fn.env.path, node: fn.node, parent: fn.env, isRepeated })
    calls.set(key, env)
    for (const [index, parameter] of fn.node.parameters.entries()) {
      let value: Value = all ? (all[index] ?? UNDEFINED) : (fn.bound[index] ?? UNKNOWN)
      if (parameter.dotDotDotToken) {
        value = all ? { is: 'list', items: all.slice(index) } : UNKNOWN
      } else if (parameter.initializer && value.is === 'plain' && value.value === undefined) {
        value = evaluate(parameter.initializer, env)
      }
      bind(parameter.name, value, env, env.params)
    }
    return env
  }

  function resultOf(fn: FunctionValue, args: readonly Value[] | null, isRepeated = false): Value {
    if (running.filter((node) => node === fn.node).length >= MAX_SELF) {
      cuts += 1
      return UNKNOWN
    }
    const env = callOf(fn, args, isRepeated)
    const known = results.get(env)
    if (known) {
      cuts += known === PENDING ? 1 : 0
      return known
    }
    results.set(env, PENDING)
    running.push(fn.node)
    const { body } = fn.node
    let result: Value = UNKNOWN
    if (body && ts.isBlock(body)) {
      const found: Value[] = []
      if (!readReturns(body, env, found)) {
        found.push(UNDEFINED)
      }
      result = either(found)
    } else if (body) {
      result = evaluate(body as ts.Expression, env)
    }
    running.pop()
    results.set(env, result)
    return result
  }

  /** Collects what a function can give back. True when the code after the statement is never reached. */
  function readReturns(statement: ts.Statement, env: Env, found: Value[]): boolean {
    if (ts.isReturnStatement(statement)) {
      found.push(statement.expression ? evaluate(statement.expression, env) : UNDEFINED)
      return true
    }
    if (ts.isThrowStatement(statement)) {
      return true
    }
    if (ts.isBlock(statement)) {
      return statement.statements.some((inner) => readReturns(inner, env, found))
    }
    if (ts.isIfStatement(statement)) {
      const truth = truthOf(evaluate(statement.expression, env))
      const ends = truth !== false && readReturns(statement.thenStatement, env, found)
      const otherEnds =
        truth !== true && statement.elseStatement ? readReturns(statement.elseStatement, env, found) : truth === true
      return (ends || truth === false) && otherEnds
    }
    if (ts.isSwitchStatement(statement)) {
      const value = evaluate(statement.expression, env)
      const clauses = statement.caseBlock.clauses
      const matches = clauses.map((clause) =>
        ts.isCaseClause(clause) ? isSame(value, evaluate(clause.expression, env)) : null
      )
      const sure = matches.indexOf(true)
      // An empty clause runs into the next one.
      const start = (index: number): boolean => (sure >= 0 ? index >= sure : matches[index] !== false)
      let isOpen = false
      for (const [index, clause] of clauses.entries()) {
        isOpen ||= start(index) && (sure < 0 || index === sure)
        if (isOpen && clause.statements.some((inner) => readReturns(inner, env, found) || ts.isBreakStatement(inner))) {
          isOpen = false
        }
      }
      return (clauses.some(ts.isDefaultClause) || sure >= 0) && !isOpen && !contains(statement, ts.isBreakStatement)
    }
    if (ts.isTryStatement(statement)) {
      const before: Value[] = []
      const ends = readReturns(statement.tryBlock, env, before)
      const caught = statement.catchClause ? readReturns(statement.catchClause.block, env, before) : true
      const after: Value[] = []
      const last = statement.finallyBlock ? readReturns(statement.finallyBlock, env, after) : false
      // A `finally` that always ends the function replaces what the other blocks give back.
      found.push(...(last ? [] : before), ...after)
      return (ends && caught) || last
    }
    if (
      ts.isForStatement(statement) ||
      ts.isForOfStatement(statement) ||
      ts.isForInStatement(statement) ||
      ts.isWhileStatement(statement) ||
      ts.isDoStatement(statement) ||
      ts.isLabeledStatement(statement)
    ) {
      readReturns(statement.statement, env, found)
    }
    return false
  }

  function member(value: Value, name: string): Value {
    switch (value.is) {
      case 'object':
        return value.props.get(name) ?? (value.isOpen ? unknownWith([value]) : UNDEFINED)
      case 'list':
        if (name === 'length') {
          return { is: 'plain', value: value.items.length }
        }
        return /^\d+$/.test(name) && !value.isUnordered
          ? (value.items[Number(name)] ?? UNDEFINED)
          : unknownWith([value])
      case 'either':
        return either(value.options.map((item) => member(item, name)))
      case 'plain':
        return value.value === undefined || value.value === null ? UNDEFINED : UNKNOWN
      case 'file':
        return exported(value.path, name)
      case 'package': {
        const [from, source] = value.name.split('#')
        if (value.name === 'router' || value.name === 'next/router#default') {
          return { is: 'package', name: `router#${name}` }
        }
        const isWhole = source === '*' || value.name === 'react#default'
        return isWhole ? { is: 'package', name: `${from}#${name}` } : UNKNOWN
      }
      case 'unknown':
        return value
      default:
        return UNKNOWN
    }
  }

  /** The entries of a list. Null when the code does not show all of them. */
  function entriesOf(value: Value): Value[] | null {
    if (value.is === 'list') {
      return value.items
    }
    if (value.is === 'plain' && !value.value) {
      return []
    }
    if (value.is !== 'either') {
      return null
    }
    const all = value.options.map(entriesOf)
    return all.some((items) => items === null) ? null : all.flatMap((items) => items ?? [])
  }

  /**
   * What the callback of a list method gets for each entry: the entry, its place and the list. Null when the code does not
   * show all entries.
   */
  function entryArguments(list: Value): Value[][] | null {
    const whole = given(list)
    const hasPlaces = isOrdered(list)
    return (
      entriesOf(list)?.map((entry, index) => [
        given(entry),
        hasPlaces ? { is: 'plain', value: index } : UNKNOWN,
        whole
      ]) ?? null
    )
  }

  /**
   * What an expression is. The same code is asked for on every page that shows it, so answers are kept, but not the ones
   * that were cut short.
   */
  function evaluate(expression: ts.Node, env: Env): Value {
    const kept = env.values.get(expression)
    if (kept) {
      return kept
    }
    if (depth >= MAX_DEPTH) {
      cuts += 1
      return UNKNOWN
    }
    const before = cuts
    depth += 1
    const value = read(unwrap(expression as ts.Expression), env)
    depth -= 1
    if (cuts === before || depth === 0) {
      env.values.set(expression, value)
    }
    return value
  }

  function read(node: ts.Expression, env: Env): Value {
    if (ts.isStringLiteralLike(node)) {
      return { is: 'text', parts: [node.text] }
    }
    if (ts.isNumericLiteral(node)) {
      return { is: 'plain', value: Number(node.text) }
    }
    if (ts.isIdentifier(node)) {
      return lookUp(node.text, node, env)
    }
    if (isFunctionLiteral(node)) {
      return functionOf(node, env)
    }
    if (ts.isPropertyAccessExpression(node)) {
      return member(evaluate(node.expression, env), node.name.text)
    }
    if (ts.isElementAccessExpression(node)) {
      const value = evaluate(node.expression, env)
      const key = evaluate(node.argumentExpression, env)
      const name = key.is === 'plain' && typeof key.value === 'number' ? String(key.value) : fixedText(key)
      return name === null ? unknownWith([value]) : member(value, name)
    }
    if (ts.isTemplateExpression(node)) {
      const pieces: Value[] = [{ is: 'text', parts: [node.head.text] }]
      for (const span of node.templateSpans) {
        pieces.push(evaluate(span.expression, env), { is: 'text', parts: [span.literal.text] })
      }
      return join(pieces)
    }
    if (ts.isConditionalExpression(node)) {
      const truth = truthOf(evaluate(node.condition, env))
      if (truth !== null) {
        return evaluate(truth ? node.whenTrue : node.whenFalse, env)
      }
      return either([evaluate(node.whenTrue, env), evaluate(node.whenFalse, env)])
    }
    if (ts.isBinaryExpression(node)) {
      return readBinary(node, env)
    }
    if (ts.isObjectLiteralExpression(node)) {
      return readObject(node, env)
    }
    if (ts.isArrayLiteralExpression(node)) {
      return readArray(node, env)
    }
    if (ts.isCallExpression(node)) {
      return readCall(node, env)
    }
    if (ts.isAwaitExpression(node)) {
      return evaluate(node.expression, env)
    }
    if (ts.isNewExpression(node)) {
      return readUrl(node, env)
    }
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      return { is: 'jsx', node, env, isInside: false }
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const truth = truthOf(evaluate(node.operand, env))
      return truth === null ? UNKNOWN : { is: 'plain', value: !truth }
    }
    switch (node.kind) {
      case ts.SyntaxKind.TrueKeyword:
        return { is: 'plain', value: true }
      case ts.SyntaxKind.FalseKeyword:
        return { is: 'plain', value: false }
      case ts.SyntaxKind.NullKeyword:
        return { is: 'plain', value: null }
      default:
        return UNKNOWN
    }
  }

  function readBinary(node: ts.BinaryExpression, env: Env): Value {
    const { left, operatorToken, right } = node
    switch (operatorToken.kind) {
      case ts.SyntaxKind.PlusToken: {
        // A long sum is nested on its left side, too deep to read one inside the other.
        const terms: ts.Expression[] = []
        let current: ts.Expression = node
        while (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          terms.push(current.right)
          current = unwrap(current.left)
        }
        const values = [current, ...terms.reverse()].map((term) => evaluate(term, env))
        const isText = values.some((value) => optionsOf(value).every(({ is }) => is === 'text'))
        return isText ? join(values) : UNKNOWN
      }
      case ts.SyntaxKind.BarBarToken:
      case ts.SyntaxKind.AmpersandAmpersandToken: {
        const value = evaluate(left, env)
        const truth = truthOf(value)
        const isOr = operatorToken.kind === ts.SyntaxKind.BarBarToken
        if (truth !== null) {
          return truth === isOr ? value : evaluate(right, env)
        }
        // `a && b` is either `b` or something that shows nothing and opens nothing.
        return either([isOr ? value : UNDEFINED, evaluate(right, env)])
      }
      case ts.SyntaxKind.QuestionQuestionToken: {
        const values = optionsOf(evaluate(left, env))
        const isMissing = (value: Value): boolean => value.is === 'plain' && (value.value ?? null) === null
        const present = values.filter((value) => !isMissing(value))
        const isSure = present.length === values.length && !values.some(({ is }) => is === 'unknown')
        return isSure ? either(present) : either([...present, evaluate(right, env)])
      }
      case ts.SyntaxKind.EqualsEqualsEqualsToken:
      case ts.SyntaxKind.EqualsEqualsToken:
      case ts.SyntaxKind.ExclamationEqualsEqualsToken:
      case ts.SyntaxKind.ExclamationEqualsToken: {
        const { kind } = operatorToken
        const isLoose = kind === ts.SyntaxKind.EqualsEqualsToken || kind === ts.SyntaxKind.ExclamationEqualsToken
        const same = isSame(evaluate(left, env), evaluate(right, env), isLoose)
        const isEqual = kind === ts.SyntaxKind.EqualsEqualsEqualsToken || kind === ts.SyntaxKind.EqualsEqualsToken
        return same === null ? UNKNOWN : { is: 'plain', value: same === isEqual }
      }
      default:
        return UNKNOWN
    }
  }

  function readObject(node: ts.ObjectLiteralExpression, env: Env): Value {
    const props = new Map<string, Value>()
    let isOpen = false
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        isOpen = spread(props, evaluate(property.expression, env)) || isOpen
        continue
      }
      const name = nameOf(property.name, env)
      if (name === null) {
        isOpen = true
      } else if (ts.isPropertyAssignment(property)) {
        props.set(name, placed(evaluate(property.initializer, env), property.initializer))
      } else if (ts.isShorthandPropertyAssignment(property)) {
        props.set(name, placed(lookUp(name, property, env), property))
      } else {
        props.set(name, ts.isMethodDeclaration(property) ? functionOf(property, env) : UNKNOWN)
      }
    }
    return { is: 'object', props, isOpen }
  }

  function nameOf(name: ts.PropertyName, env: Env): string | null {
    if (ts.isComputedPropertyName(name)) {
      return fixedText(evaluate(name.expression, env))
    }
    return ts.isPrivateIdentifier(name) || ts.isBigIntLiteral(name) ? null : name.text
  }

  /** Adds what a spread brings. True when that can be more than the code shows, which can also replace what was there. */
  function spread(props: Map<string, Value>, value: Value): boolean {
    if (value.is === 'plain') {
      return false
    }
    if (value.is === 'object' && !value.isOpen) {
      value.props.forEach((item, name) => props.set(name, item))
      return false
    }
    for (const [name, item] of props) {
      props.set(name, unknownWith([item]))
    }
    if (value.is === 'object') {
      value.props.forEach((item, name) => props.set(name, item))
    }
    const holds = value.is === 'object' ? [] : functionsIn(value)
    if (holds.length > 0) {
      props.set('...', { is: 'unknown', holds })
    }
    return true
  }

  function readArray(node: ts.ArrayLiteralExpression, env: Env): Value {
    const items: Value[] = []
    const sure = new Set<Value>()
    let isUnordered = false
    let canMiss = false
    for (const element of node.elements) {
      if (!ts.isSpreadElement(element)) {
        const item = placed(evaluate(element, env), element)
        items.push(item)
        sure.add(item)
        continue
      }
      const value = evaluate(element.expression, env)
      const added = entriesOf(value)
      if (!added) {
        return unknownWith([...items, value])
      }
      items.push(...added)
      sureEntriesOf(value).forEach((item) => sure.add(item))
      isUnordered ||= !isOrdered(value)
      canMiss ||= canMissEntries(value)
    }
    return { is: 'list', items, isUnordered, canMiss, ...(canMiss ? { sure } : {}) }
  }

  /** The values of the arguments of a call, marked with their place. */
  function argumentsOf(call: ts.CallExpression, env: Env): Value[] | null {
    const values: Value[] = []
    for (const argument of call.arguments) {
      if (ts.isSpreadElement(argument)) {
        return null
      }
      values.push(given(evaluate(argument, env), argument))
    }
    return values
  }

  function readCall(call: ts.CallExpression, env: Env): Value {
    const callee = unwrap(call.expression)
    if (callee.kind === ts.SyntaxKind.ImportKeyword) {
      const [spec] = call.arguments
      const path = spec && ts.isStringLiteralLike(spec) ? resolveFile(env.path, spec.text) : null
      return path === null ? UNKNOWN : { is: 'file', path }
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const value = readMethod(call, callee, env)
      if (value) {
        return value
      }
    }
    const args = argumentsOf(call, env)
    return either(optionsOf(evaluate(callee, env)).map((option) => resultOfCall(option, args)))
  }

  function resultOfCall(callee: Value, args: Value[] | null): Value {
    const [first = UNKNOWN] = args ?? []
    if (callee.is === 'function') {
      return resultOf(callee, args)
    }
    if (callee.is === 'package') {
      if (SAME_FUNCTION.has(callee.name)) {
        return first
      }
      if (callee.name === 'react#useMemo') {
        return first.is === 'function' ? resultOf(first, []) : UNKNOWN
      }
      if (ACTION_STATE.has(callee.name)) {
        return { is: 'list', items: [UNKNOWN, first, UNKNOWN] }
      }
      if (LOADERS.has(callee.name)) {
        const loaded = first.is === 'function' ? resultOf(first, []) : first
        return loaded.is === 'file' ? exported(loaded.path, 'default') : loaded
      }
      if (callee.name === 'next/navigation#useRouter' || callee.name === 'next/router#useRouter') {
        return { is: 'package', name: 'router' }
      }
    }
    return unknownWith([callee, ...(args ?? [])])
  }

  /**
   * `new URL('/login', request.url)` in `middleware`, `proxy` or a route handler. Every other address with a website stays
   * unknown.
   */
  function readUrl(node: ts.NewExpression, env: Env): Value {
    const [first, second] = node.arguments ?? []
    if (!first || !ts.isIdentifier(node.expression) || node.expression.text !== 'URL') {
      return UNKNOWN
    }
    const address = evaluate(first, env)
    if (isRequestAddress(address)) {
      return address
    }
    const base = second ? evaluate(second, env) : UNKNOWN
    return isRequestAddress(base) || isRequestOrigin(base) ? requestAddress(address, staysOnWebsite(address)) : UNKNOWN
  }

  /** The methods of texts and patterns that a check of an address uses. Null when the result is not known. */
  function readTextMethod(
    call: ts.CallExpression,
    callee: ts.PropertyAccessExpression,
    target: Value,
    env: Env
  ): Value | null {
    const name = callee.name.text
    const [first] = call.arguments
    if (!first) {
      return null
    }
    if (name === 'test') {
      const text = fixedText(evaluate(first, env))
      const pattern = text === null ? null : patternOf(callee.expression, env)
      return pattern && text !== null ? { is: 'plain', value: pattern.test(text) } : null
    }
    const text = target.is === 'text' ? fixedText(target) : null
    if (text === null) {
      return null
    }
    if (name === 'match') {
      const pattern = patternOf(first, env)
      return pattern && (pattern.test(text) ? { is: 'object', props: new Map(), isOpen: true } : { is: 'plain', value: null })
    }
    const other = call.arguments.length === 1 ? fixedText(evaluate(first, env)) : null
    if (other === null) {
      return null
    }
    switch (name) {
      case 'startsWith':
        return { is: 'plain', value: text.startsWith(other) }
      case 'endsWith':
        return { is: 'plain', value: text.endsWith(other) }
      case 'includes':
        return { is: 'plain', value: text.includes(other) }
      default:
        return null
    }
  }

  function patternOf(expression: ts.Expression, env: Env): Pattern | null {
    let node = unwrap(expression)
    if (ts.isIdentifier(node)) {
      const found = initializerOf(node, env)
      node = found?.key === null ? unwrap(found.node) : node
    }
    if (!ts.isRegularExpressionLiteral(node)) {
      return null
    }
    const end = node.text.lastIndexOf('/')
    return createPattern(node.text.slice(1, end), node.text.slice(end + 1))
  }

  /** The methods of lists and functions that say more than an unknown call. */
  function readMethod(call: ts.CallExpression, callee: ts.PropertyAccessExpression, env: Env): Value | null {
    const name = callee.name.text
    const [first] = call.arguments
    if (ts.isIdentifier(callee.expression) && callee.expression.text === 'Object' && first) {
      const value = evaluate(first, env)
      if (value.is !== 'object' || value.isOpen) {
        return null
      }
      const pairs = [...value.props]
      const text = (key: string): Value => ({ is: 'text', parts: [key] })
      if (name === 'values') {
        return { is: 'list', items: pairs.map(([, item]) => item) }
      }
      if (name === 'entries') {
        return { is: 'list', items: pairs.map(([key, item]) => ({ is: 'list', items: [text(key), item] })) }
      }
      return name === 'keys' ? { is: 'list', items: pairs.map(([key]) => text(key)) } : null
    }
    const target = evaluate(callee.expression, env)
    if (target.is === 'function' && name === 'bind') {
      const args = argumentsOf(call, env)
      return args ? { ...target, bound: [...target.bound, ...args.slice(1)] } : { ...target, bound: [] }
    }
    if (name === 'clone' && isRequestAddress(target)) {
      return target
    }
    const checked = readTextMethod(call, callee, target, env)
    if (checked) {
      return checked
    }
    const callback = first && evaluate(first, env)
    if (target.is === 'file' && name === 'then' && callback?.is === 'function') {
      return resultOf(callback, [target])
    }
    const entries = target.is === 'list' || target.is === 'either' ? entriesOf(target) : null
    if (!entries) {
      return null
    }
    const isUnordered = !isOrdered(target)
    const canMiss = canMissEntries(target)
    const calls = entryArguments(target) ?? []
    if (name === 'sort' || name === 'toSorted') {
      return { is: 'list', items: entries, isUnordered: isUnordered || entries.length > 1, canMiss }
    }
    if (name === 'reverse' || name === 'toReversed') {
      return { is: 'list', items: [...entries].reverse(), isUnordered, canMiss }
    }
    if (name === 'concat') {
      const values = argumentsOf(call, env)
      const added = values?.map(entriesOf)
      return values && added && added.every((items) => items !== null)
        ? {
            is: 'list',
            items: [...entries, ...added.flatMap((items) => items ?? [])],
            isUnordered: isUnordered || !values.every(isOrdered),
            canMiss: canMiss || values.some(canMissEntries)
          }
        : null
    }
    // Of several lists, only the running app knows which one it is.
    if (name === 'includes' && callback && call.arguments.length === 1 && target.is === 'list') {
      return anyOf(entries.map((entry) => isSame(entry, callback)), canMiss)
    }
    if (name === 'some' && callback?.is === 'function' && target.is === 'list') {
      return anyOf(calls.map((args) => truthOf(resultOf(callback, args))), canMiss)
    }
    if (name === 'filter' && callback) {
      const truths =
        callback.is === 'function' ? calls.map((args) => truthOf(resultOf(callback, args))) : entries.map(truthOf)
      return {
        is: 'list',
        // An entry that only the running app can leave out can be shown, like everything behind a condition.
        items: entries.filter((_, index) => truths[index] !== false),
        // Without it, the ones after it stand at other places.
        isUnordered: isUnordered || truths.includes(null),
        canMiss: canMiss || truths.includes(null)
      }
    }
    if (callback?.is !== 'function') {
      return null
    }
    if (name === 'map' || name === 'flatMap') {
      const items = calls.map((args) => resultOf(callback, args, true))
      if (name === 'map') {
        return { is: 'list', items, isUnordered, canMiss }
      }
      const inner = items.map((item) => (item.is === 'list' ? item.items : item.is === 'unknown' ? null : [item]))
      return inner.some((list) => list === null)
        ? null
        : {
            is: 'list',
            items: inner.flatMap((list) => list ?? []),
            isUnordered: isUnordered || items.some((item) => item.is === 'list' && !isOrdered(item)),
            canMiss: canMiss || items.some((item) => item.is === 'list' && canMissEntries(item))
          }
    }
    return null
  }

  return {
    idOf,
    keyOf,
    fileEnv,
    exported,
    evaluate,
    sourceOf,
    initializerOf,
    originalOf,
    callOf,
    resultOf,
    entryArguments,
    argumentsOf,
    spread
  }
}

const REQUEST_ORIGIN: Value = { is: 'package', name: 'request#origin' }

/**
 * An address on the website of the project, such as the one that a visitor opens. `isOwn` is false when it can also be on
 * another website, so nothing is known about addresses that start from it.
 */
function requestAddress(pathname: Value, isOwn = true): ObjectValue {
  const props = new Map([['pathname', pathname]])
  if (isOwn) {
    props.set('origin', REQUEST_ORIGIN)
  }
  return { is: 'object', props, isOpen: true }
}

/** Whether an address clearly names no website of its own, as `https://example.com` and `//example.com` do. */
function staysOnWebsite(address: Value): boolean {
  return optionsOf(address).every((option) => {
    const start = option.is === 'text' ? option.parts[0] : null
    return typeof start === 'string' && !/^([a-z][a-z\d+.-]*:|[/\\]{2})/i.test(start)
  })
}

/** The request that `middleware`, `proxy` or a route handler gets. Null stands for a path that is not known. */
export function requestFor(path: string | null): ObjectValue {
  const address = requestAddress(path === null ? UNKNOWN : { is: 'text', parts: [path] })
  const props = new Map<string, Value>([
    ['nextUrl', address],
    ['url', address]
  ])
  return { is: 'object', props, isOpen: true }
}

function isRequestOrigin(value: Value | undefined): boolean {
  return value?.is === 'package' && value.name === 'request#origin'
}

export function isRequestAddress(value: Value): boolean {
  return value.is === 'object' && isRequestOrigin(value.props.get('origin'))
}

/** Whether one of several conditions holds. With `canMiss`, the entry that it holds for can be missing. */
function anyOf(truths: ReadonlyArray<boolean | null>, canMiss: boolean): Value {
  const holds = truths.includes(true)
  return (holds && !canMiss) || truths.every((truth) => truth === false) ? { is: 'plain', value: holds } : UNKNOWN
}

/** The property that a name gets its value from, such as `data` for `session` in `{ data: session }`. */
function keyIn(pattern: ts.BindingPattern, name: string): string {
  for (const element of pattern.elements) {
    if (ts.isOmittedExpression(element) || !namesIn(element.name).includes(name)) {
      continue
    }
    if (!ts.isIdentifier(element.name)) {
      return keyIn(element.name, name)
    }
    const key = element.propertyName ?? element.name
    return ts.isObjectBindingPattern(pattern) && ts.isIdentifier(key) ? key.text : ''
  }
  return ''
}

/** The steps from a value to a name in a pattern: `['1', 'id']` for `id` in `[first, { id }]`. A rest ends them early. */
function pathIn(pattern: ts.BindingPattern, name: string): string[] {
  for (const [index, element] of pattern.elements.entries()) {
    if (ts.isOmittedExpression(element) || !namesIn(element.name).includes(name)) {
      continue
    }
    if (element.dotDotDotToken) {
      return []
    }
    const key = element.propertyName ?? element.name
    const isText = ts.isIdentifier(key) || ts.isStringLiteral(key)
    const step = ts.isArrayBindingPattern(pattern) ? String(index) : isText ? key.text : ''
    return ts.isIdentifier(element.name) ? [step] : [step, ...pathIn(element.name, name)]
  }
  return []
}

/** Puts texts together. A piece with several options gives one text for each. */
function join(pieces: readonly Value[]): Value {
  let texts: TextPart[][] = [[]]
  for (const piece of pieces) {
    const options = optionsOf(piece).map((value): TextPart[] => {
      if (value.is === 'text') {
        return value.parts
      }
      if (isRequestOrigin(value)) {
        return ['']
      }
      return [value.is === 'plain' && typeof value.value === 'number' ? String(value.value) : null]
    })
    texts = texts.flatMap((text) => options.map((parts) => [...text, ...parts]))
    if (texts.length > MAX_OPTIONS) {
      return UNKNOWN
    }
  }
  return either(texts.map((parts) => ({ is: 'text', parts: tidy(parts) })))
}

/** Joins the known pieces that stand next to each other, and leaves out the empty ones. */
function tidy(parts: readonly TextPart[]): TextPart[] {
  const out: TextPart[] = []
  let known: string[] = []
  const flush = (): void => {
    const text = known.join('')
    if (text) {
      out.push(text)
    }
    known = []
  }
  for (const part of parts) {
    if (part === null) {
      flush()
      out.push(null)
    } else {
      known.push(part)
    }
  }
  flush()
  return out.length > 0 ? out : ['']
}

/** Whether two values are equal with `===`, or with `==` when `isLoose`. Null when only the running app knows. */
function isSame(left: Value, right: Value, isLoose = false): boolean | null {
  const known = (value: Value): { value: unknown } | null => {
    const text = fixedText(value)
    return text !== null ? { value: text } : value.is === 'plain' ? { value: value.value } : null
  }
  const [a, b] = [known(left), known(right)]
  if (!a || !b) {
    return null
  }
  return isLoose ? a.value == b.value : a.value === b.value
}

/** The names that a parameter or a variable declares, as `id` and `name` for `{ id, name }`. */
export function namesIn(name: ts.BindingName): string[] {
  return ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : namesIn(element.name)))
}

/** Whether `findDeclarations` can find a name in a node. */
function declares({ kind }: ts.Node): boolean {
  switch (kind) {
    case ts.SyntaxKind.SourceFile:
    case ts.SyntaxKind.Block:
    case ts.SyntaxKind.ModuleBlock:
    case ts.SyntaxKind.CaseBlock:
    case ts.SyntaxKind.CatchClause:
    case ts.SyntaxKind.ForStatement:
    case ts.SyntaxKind.ForOfStatement:
    case ts.SyntaxKind.ForInStatement:
      return true
    default:
      return false
  }
}

/** Whether a file, a block or a loop declares a name itself, so the name means something else in it. */
export function declaresName(node: ts.Node, name: string): boolean {
  return declares(node) && findDeclarations(node).has(name)
}

/** The names that a file, a block or a loop declares itself. */
function findDeclarations(node: ts.Node): Map<string, Declaration> {
  const found = new Map<string, Declaration>()
  const addAll = (name: ts.BindingName, declaration: Declaration): void =>
    namesIn(name).forEach((text) => found.set(text, declaration))
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    addAll(node.variableDeclaration.name, 'other')
  } else if (
    (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    node.initializer.declarations.forEach(({ name }) => addAll(name, 'other'))
  }
  const statements =
    ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)
      ? node.statements
      : ts.isCaseBlock(node)
        ? node.clauses.flatMap((clause) => [...clause.statements])
        : []
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) {
      const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
      for (const declaration of statement.declarationList.declarations) {
        addAll(declaration.name, isConst ? { variable: declaration } : { changing: declaration })
      }
    } else if (ts.isFunctionDeclaration(statement)) {
      if (statement.body) {
        const name = statement.name?.text || 'default'
        found.set(name, found.has(name) ? 'other' : { node: statement })
      }
    } else if (ts.isExportAssignment(statement)) {
      found.set('default', { node: statement })
    } else if ((ts.isEnumDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
      found.set(statement.name.text, { node: statement })
    } else if (ts.isImportDeclaration(statement) && statement.importClause) {
      const { name, namedBindings } = statement.importClause
      const names = [
        name,
        ...(namedBindings
          ? ts.isNamespaceImport(namedBindings)
            ? [namedBindings.name]
            : namedBindings.elements.map((element) => element.name)
          : [])
      ]
      names.forEach((item) => item && found.set(item.text, { import: item.text }))
    }
  }
  return found
}

function findWrites(source: ts.SourceFile): Writes {
  const assigned = new Set<string>()
  const changed = new Set<string>()
  const moved: Writes['moved'] = new Map()
  const write = (target: ts.Node): void => {
    const inner = unwrap(target as ts.Expression)
    if (ts.isIdentifier(inner)) {
      assigned.add(inner.text)
    } else if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
      change(inner.expression)
    } else if (ts.isArrayLiteralExpression(inner)) {
      inner.elements.forEach((element) => write(ts.isSpreadElement(element) ? element.expression : element))
    } else if (ts.isObjectLiteralExpression(inner)) {
      for (const property of inner.properties) {
        if (ts.isShorthandPropertyAssignment(property)) {
          assigned.add(property.name.text)
        } else if (ts.isPropertyAssignment(property)) {
          write(property.initializer)
        } else if (ts.isSpreadAssignment(property)) {
          write(property.expression)
        }
      }
    } else if (ts.isBinaryExpression(inner)) {
      write(inner.left)
    }
  }
  /**
   * The name that an expression such as `nav.main` starts with, and how many steps follow it. `sort` and `reverse` give
   * back the list itself, so they are no step.
   */
  const rootOf = (target: ts.Expression): { name: string | null; depth: number } => {
    let root = unwrap(target)
    let depth = 0
    for (;;) {
      if (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) {
        root = unwrap(root.expression)
        depth += 1
      } else if (
        ts.isCallExpression(root) &&
        ts.isPropertyAccessExpression(root.expression) &&
        MOVES_ENTRIES.has(root.expression.name.text)
      ) {
        root = unwrap(root.expression.expression)
      } else {
        break
      }
    }
    return { name: ts.isIdentifier(root) ? root.text : null, depth }
  }
  const change = (target: ts.Expression): void => {
    const { name } = rootOf(target)
    if (name !== null) {
      changed.add(name)
    }
  }
  const move = (target: ts.Expression): void => {
    const { name, depth } = rootOf(target)
    if (name !== null) {
      moved.set(depth, (moved.get(depth) ?? new Set()).add(name))
    }
  }
  /** Names that stand for the same list or object as another name, as in `const alias = target`. */
  const aliases: Array<{ alias: string; target: string }> = []
  // Without recursion, because a long sum is nested too deep for it.
  const open: ts.Node[] = [source]
  for (let node = open.pop(); node; node = open.pop()) {
    if (ts.isBinaryExpression(node)) {
      const { kind } = node.operatorToken
      if (kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment) {
        write(node.left)
      }
    } else if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) {
        write(node.operand)
      }
    } else if (ts.isVariableDeclaration(node)) {
      const target = node.initializer && unwrap(node.initializer)
      if (target && ts.isIdentifier(target) && ts.isIdentifier(node.name)) {
        aliases.push({ alias: node.name.text, target: target.text })
      }
    } else if (ts.isDeleteExpression(node)) {
      write(node.expression)
    } else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
      write(node.initializer)
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression, name } = node.expression
      const [first] = node.arguments
      if (CHANGES_LIST.has(name.text)) {
        change(expression)
      } else if (MOVES_ENTRIES.has(name.text)) {
        move(expression)
      } else if (name.text === 'assign' && ts.isIdentifier(expression) && expression.text === 'Object' && first) {
        change(first)
      }
    }
    ts.forEachChild(node, (child) => {
      open.push(child)
    })
  }
  // What is written through an alias also changes its target, which can be an alias itself.
  for (const names of [changed, ...moved.values()]) {
    let size: number
    do {
      size = names.size
      aliases.forEach(({ alias, target }) => names.has(alias) && names.add(target))
    } while (names.size > size)
  }
  return { assigned, changed, moved }
}

/** Whether the code of a node has such a node, without the functions inside it unless `isDeep` is set. */
export function contains(node: ts.Node, test: (inner: ts.Node) => boolean, isDeep = false): boolean {
  const open: ts.Node[] = [node]
  for (let current = open.pop(); current; current = open.pop()) {
    if (test(current)) {
      return true
    }
    if (isDeep || current === node || !ts.isFunctionLike(current)) {
      ts.forEachChild(current, (child) => {
        open.push(child)
      })
    }
  }
  return false
}
