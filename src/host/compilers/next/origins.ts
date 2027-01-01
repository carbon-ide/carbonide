import * as ts from 'typescript'
import { unwrap } from '../../graph/uses'
import { optionsOf, type Env, type FunctionValue, type Reader, type Value } from '../../graph/values'
import { isChoice, isWaitedIn, resultsIn, waitOf, waitOfEntries } from './outside'

/** The functions that a value comes from. `props` tells it for each entry, when they come from different ones. */
export type Origin = { from: ReadonlySet<string>; props: ReadonlyMap<string, Origin> | null }

export const NOWHERE: Origin = { from: new Set(), props: null }

/** Methods that answer a question about a value. The answer is not taken from it. */
const ANSWERS = /^(includes|some|every|indexOf|lastIndexOf|findIndex|startsWith|endsWith|test|has|reduce|forEach|push)$/
/** Hooks and calls that give back what they get. The state of `useState(bikes)` starts with the bikes. */
const GIVES_FIRST = new Set(['react#use', 'react#useDeferredValue'])
const STATE = new Set(['react#useState', 'react#useOptimistic'])
/** After so many steps for one value, its way counts as lost. */
const MAX_STEPS = 500
const MAX_DEPTH = 40

export function allFrom({ from, props }: Origin): Set<string> {
  return new Set([...from, ...[...(props?.values() ?? [])].flatMap((inner) => [...allFrom(inner)])])
}

/** The same for all that is in a value, without telling its entries apart. */
function whole(origin: Origin): Origin {
  return origin.props ? { from: allFrom(origin), props: null } : origin
}

function member(origin: Origin, name: string): Origin {
  const inner = origin.props?.get(name)
  return inner ? { from: new Set([...origin.from, ...inner.from]), props: inner.props } : { from: origin.from, props: null }
}

function union(origins: readonly Origin[]): Origin {
  const filled = origins.filter(({ from, props }) => from.size > 0 || props !== null)
  const [first] = filled
  if (filled.length <= 1) {
    return first ?? NOWHERE
  }
  const names = new Set(filled.flatMap(({ props }) => [...(props?.keys() ?? [])]))
  const props = new Map([...names].map((name) => [name, union(filled.map((origin) => origin.props?.get(name) ?? NOWHERE))]))
  return { from: new Set(filled.flatMap(({ from }) => [...from])), props: names.size > 0 ? props : null }
}

function ofProps(props: Map<string, Origin>, from: Iterable<string> = []): Origin {
  return { from: new Set(from), props }
}

/**
 * Follows a value back to the functions that gave it, through constants, properties, parameters and lists. Code that works
 * out something new, such as `bikes.length > 0`, and variables that change end the way.
 *
 * `sourceOfCall` gives the id of the function whose result counts, or null when the way goes on through the function. It gets
 * the arguments when they are known, and whether the code waits for that result.
 */
export function createOrigins(
  reader: Reader,
  calledBy: (callee: ts.Expression, env: Env) => FunctionValue[],
  sourceOfCall: (fn: FunctionValue, args: Value[] | null, isWaited: boolean) => string | null
) {
  /** Where the parameters of each call that is being read come from. */
  const frames = new Map<Env, Map<string, Origin>>()
  /** The calls whose result is being followed, with whether the code waits for it. */
  const running = new Map<Env, boolean>()
  let steps = 0

  /** Runs code that is inside a call, with what its parameters come from. */
  function inCall<T>(env: Env, args: readonly Origin[], run: () => T): T {
    const names = new Map<string, Origin>()
    if (!ts.isSourceFile(env.node)) {
      env.node.parameters.forEach(({ name }, index) => bind(name, args[index] ?? NOWHERE, names))
    }
    const before = frames.get(env)
    frames.set(env, names)
    const result = run()
    if (before) {
      frames.set(env, before)
    } else {
      frames.delete(env)
    }
    return result
  }

  function bind(name: ts.BindingName, origin: Origin, names: Map<string, Origin>): void {
    if (ts.isIdentifier(name)) {
      names.set(name.text, origin)
      return
    }
    for (const [index, element] of name.elements.entries()) {
      if (ts.isOmittedExpression(element)) {
        continue
      }
      const key = element.propertyName ?? element.name
      const step = ts.isArrayBindingPattern(name) ? String(index) : ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : ''
      bind(element.name, element.dotDotDotToken ? origin : member(origin, step), names)
    }
  }

  function originOf(expression: ts.Expression, env: Env): Origin {
    steps = 0
    return trace(expression, env, 0)
  }

  function trace(expression: ts.Expression, env: Env, depth: number): Origin {
    steps += 1
    if (steps > MAX_STEPS || depth > MAX_DEPTH) {
      return NOWHERE
    }
    const go = (next: ts.Expression): Origin => trace(next, env, depth + 1)
    const node = unwrap(expression)
    if (ts.isAwaitExpression(node)) {
      return go(node.expression)
    }
    if (ts.isIdentifier(node)) {
      return traceName(node, env, depth)
    }
    if (ts.isPropertyAccessExpression(node)) {
      return node.name.text === 'length' ? NOWHERE : member(go(node.expression), node.name.text)
    }
    if (ts.isElementAccessExpression(node)) {
      const key = unwrap(node.argumentExpression)
      const list = go(node.expression)
      return ts.isStringLiteralLike(key) || ts.isNumericLiteral(key) ? member(list, key.text) : whole(list)
    }
    if (ts.isConditionalExpression(node)) {
      return union([go(node.whenTrue), go(node.whenFalse)])
    }
    if (ts.isBinaryExpression(node)) {
      if (isChoice(node)) {
        const isAnd = node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        return union([...(isAnd ? [] : [go(node.left)]), go(node.right)])
      }
      // Only a text that is put together still has what it was made from.
      const isText = node.operatorToken.kind === ts.SyntaxKind.PlusToken && reader.evaluate(node, env).is === 'text'
      return isText ? whole(union([go(node.left), go(node.right)])) : NOWHERE
    }
    if (ts.isTemplateExpression(node)) {
      return whole(union(node.templateSpans.map((span) => go(span.expression))))
    }
    if (ts.isObjectLiteralExpression(node)) {
      return traceObject(node, env, depth)
    }
    if (ts.isArrayLiteralExpression(node)) {
      const hasSpread = node.elements.some(ts.isSpreadElement)
      const items = node.elements.map((item) => go(ts.isSpreadElement(item) ? item.expression : item))
      return hasSpread ? whole(union(items)) : ofProps(new Map(items.map((item, index) => [String(index), item])))
    }
    return ts.isCallExpression(node) ? traceCall(node, env, depth) : NOWHERE
  }

  function traceName(name: ts.Identifier, env: Env, depth: number): Origin {
    const source = reader.sourceOf(name, env)
    if (source.is === 'parameter') {
      return frames.get(source.env)?.get(name.text) ?? NOWHERE
    }
    return source.is === 'constant'
      ? source.path.reduce(member, trace(source.node, source.env, depth + 1))
      : NOWHERE
  }

  function traceObject(node: ts.ObjectLiteralExpression, env: Env, depth: number): Origin {
    const props = new Map<string, Origin>()
    const from = new Set<string>()
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        const spread = trace(property.expression, env, depth + 1)
        spread.from.forEach((id) => from.add(id))
        spread.props?.forEach((origin, name) => props.set(name, origin))
      } else if (ts.isShorthandPropertyAssignment(property)) {
        props.set(property.name.text, traceName(property.name, env, depth))
      } else if (ts.isPropertyAssignment(property)) {
        const { name } = property
        const key = ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : ''
        props.set(key, trace(property.initializer, env, depth + 1))
      }
    }
    return ofProps(props, from)
  }

  function traceCall(call: ts.CallExpression, env: Env, depth: number): Origin {
    const callee = unwrap(call.expression)
    const [first] = call.arguments
    const called = calledBy(callee, env)
    const isWaited = isWaitedIn(waitOf(call), running.get(env) ?? false)
    if (called.length > 0) {
      const args = call.arguments.map((argument) =>
        ts.isSpreadElement(argument) ? NOWHERE : trace(argument, env, depth + 1)
      )
      return union(called.map((fn) => givenBy(fn, reader.argumentsOf(call, env), args, isWaited, depth)))
    }
    const packages = optionsOf(reader.evaluate(callee, env)).flatMap((option) => (option.is === 'package' ? [option.name] : []))
    if (first && packages.some((name) => GIVES_FIRST.has(name))) {
      return trace(first, env, depth + 1)
    }
    if (first && packages.some((name) => STATE.has(name))) {
      return ofProps(new Map([['0', trace(first, env, depth + 1)]]))
    }
    const callback = first && ts.isExpression(first) ? reader.evaluate(first, env) : null
    if (packages.includes('react#useMemo') && callback?.is === 'function') {
      return resultOf(callback, [], [], isWaited, depth)
    }
    if (!ts.isPropertyAccessExpression(callee)) {
      return NOWHERE
    }
    const name = callee.name.text
    if (/^Promise\.(all|resolve)$/.test(callee.getText()) && first) {
      return trace(first, env, depth + 1)
    }
    if (ANSWERS.test(name)) {
      return NOWHERE
    }
    const target = trace(callee.expression, env, depth + 1)
    if (name === 'then' && callback?.is === 'function') {
      return resultOf(callback, null, [target], true, depth)
    }
    if (name === 'catch' || name === 'finally') {
      return target
    }
    if (first && /^(map|flatMap)$/.test(name)) {
      // `ids.map(getPrice)` has the prices, and `bikes.map((bike) => <Row bike={bike} />)` still has the bikes.
      const isEntryWaited = isWaitedIn(waitOfEntries(call), running.get(env) ?? false)
      const entries = calledBy(first, env).map((fn) => givenBy(fn, null, [whole(target)], isEntryWaited, depth))
      const made = whole(union(entries))
      return made.from.size > 0 ? made : whole(target)
    }
    return whole(target)
  }

  /** Where the result of a function comes from: the function itself when it is a source, else what it gives back. */
  function givenBy(
    fn: FunctionValue,
    args: Value[] | null,
    origins: readonly Origin[],
    isWaited: boolean,
    depth: number
  ): Origin {
    const id = sourceOfCall(fn, args, isWaited)
    return id === null ? resultOf(fn, args, origins, isWaited, depth) : { from: new Set([id]), props: null }
  }

  /** What a function gives back, when it is no source itself. */
  function resultOf(
    fn: FunctionValue,
    args: Value[] | null,
    origins: readonly Origin[],
    isWaited: boolean,
    depth: number
  ): Origin {
    const env = reader.callOf(fn, args)
    const { body } = fn.node
    // A function that is inside itself would give the same again.
    if (!body || running.has(env)) {
      return NOWHERE
    }
    running.set(env, isWaited)
    const result = inCall(env, origins, () =>
      union(resultsIn(body).map((expression) => trace(expression, env, depth + 1)))
    )
    running.delete(env)
    return result
  }

  return { originOf, inCall }
}
