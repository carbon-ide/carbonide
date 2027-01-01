import * as ts from 'typescript'
import { hasServerDirective, unwrap } from '../../graph/uses'
import {
  declaresName,
  fixedText,
  functionsIn,
  optionsOf,
  truthOf,
  UNKNOWN,
  type Env,
  type FunctionValue,
  type Reader,
  type TextPart,
  type Value
} from '../../graph/values'
import { isHandler } from './elements'

/** What code gets from outside of the project, or changes there. */
export type Reach = { loads: boolean; sends: boolean; maySend: boolean }

export type CallNode = ts.CallExpression | ts.TaggedTemplateExpression

/** A request to an API route of the project. */
export type RouteCall = { route: string; method: string }

type Direct = {
  reach: Reach
  route: RouteCall | null
  /** Set when the call is only given back, so whoever waits for the function waits for it. */
  isReturned: boolean
}

/** What code does with a result. With `returned`, whoever calls the function decides. */
export type Wait = 'waited' | 'returned' | 'no'

/** A function that code runs. `args` is null when the code does not show what it gets. */
type Called = { fn: FunctionValue; args: Value[] | null; wait: Wait }

/** What one function does itself, and which functions of the project it runs. */
type Own = { reach: Reach; returned: Reach; calls: Called[] }

/**
 * The callbacks that a call clearly runs: for each entry of a list, with the result of a promise, at once, or after the code
 * around the call.
 */
type Handed = { callbacks: readonly ts.Expression[]; wait: Wait; by: 'list' | 'promise' | 'now' | 'later' }

const NOTHING: Reach = { loads: false, sends: false, maySend: false }
const LOADS: Reach = { ...NOTHING, loads: true }
const SENDS: Reach = { ...NOTHING, sends: true }

/** Packages that only work with what the browser shows and holds. */
const LOCAL = /^(react|react-dom|next\/(navigation|router|link|image|dynamic|cache|font.*)|react-hook-form|zustand|jotai|framer-motion|motion.*|sonner)#/
/** Methods of databases and services that change something. */
const CHANGES =
  /^(create|insert|update|upsert|delete|destroy|remove|save|replace|put|post|patch|send|publish|enqueue|upload|set|del|incr|decr|write|append|unlink|rm|mkdir|rename)([A-Z].*|One|Many|File|Dir)?$/
/** Methods that send something right away, also when nothing waits for them. */
const SENDS_AT_ONCE = /^(post|put|patch|sendMail|sendEmail|writeFileSync|appendFileSync|unlinkSync|rmSync)$/
/** Only whole phrases, because a text on the page can start with "Select" or "Update" too. */
const SQL_CHANGES = /^\s*(insert\s+into|update\s+(\S+\s+)?set|delete\s+from|merge\s+into|replace\s+into|truncate\s+)\b/i
/** `with … insert into …` */
const SQL_CHANGES_LATER = /\b(insert\s+into|delete\s+from|update\s+(\S+\s+)?set)\b/i
const SQL_READS = /^\s*(select\b[^]*\bfrom\b|with\s+\S+\s+as\b)/i
/** Methods of lists that run their callback at once. */
const LIST_METHODS =
  /^(map|flatMap|forEach|filter|find|findIndex|findLast|findLastIndex|some|every|sort|toSorted|reduce|reduceRight)$/
const CHAIN_METHODS = /^(then|catch|finally)$/
/** Calls of the browser and of Node.js that run their callback later. */
const TIMERS = /^(setTimeout|setInterval|setImmediate|queueMicrotask|requestIdleCallback|requestAnimationFrame)$/
/** Functions of React that run their callback while the code around them runs. */
const RUNS_NOW = /^react#(useMemo|useState)$/
/** Functions of React and Next.js that run it once the page is shown, or after the answer is sent. */
const RUNS_LATER = /^(react#use(Layout|Insertion)?Effect|next\/server#after)$/
/** Calls that wait for each promise in a list. The last two are methods of databases that get a list of queries. */
const WAITS_FOR_ALL = /^Promise\.(all|allSettled|race|any)$|\.(\$transaction|batch)$/
/** At most so many calls are followed to tell what one function does. */
const MAX_REACHED = 400
const MAX_STEPS = 12

export function joinReach(left: Reach, right: Reach): Reach {
  return {
    loads: left.loads || right.loads,
    sends: left.sends || right.sends,
    maySend: left.maySend || right.maySend
  }
}

export function reachesOut({ loads, sends, maySend }: Reach): boolean {
  return loads || sends || maySend
}

/**
 * Tells what code gets from outside of the project and what it changes there: requests, databases, cookies and files.
 *
 * The code never says that a package asks a database. It counts as outside when the code waits for something that a package
 * gives or made, as in `await prisma.bike.findMany()`. So `clsx(…)` and `format(date)` are not. The name of the method, the
 * verb of a query and the method of a request say whether it changes something.
 *
 * A function only counts when the code clearly runs it: it calls it, or it hands it to a promise, a list, a timer, React or
 * Next.js. What another package does with a function is not known, so that function is left out.
 */
export function createOutside(
  reader: Reader,
  routeOf: (parts: readonly TextPart[]) => string | null,
  isServerAction: (fn: FunctionValue) => boolean
) {
  const known = new Map<Env, Own>()

  /** What a call that runs no function of the project does. Null when it stays inside of the app. */
  function directOf(call: CallNode, env: Env): Direct | null {
    const callee = unwrap(ts.isCallExpression(call) ? call.expression : call.tag)
    if (isPartOfChain(call)) {
      // `db.insert(bikes)` in `db.insert(bikes).values(bike)`. The last call says it all.
      return null
    }
    const names = namesOf(callee)
    const last = names.at(-1) ?? ''
    if (ts.isCallExpression(call) && isGlobal(callee, 'fetch', env)) {
      return requestOf(call, env)
    }
    if (last === 'sendBeacon') {
      return { reach: SENDS, route: null, isReturned: false }
    }
    const wait = waitOf(call)
    const from = outsideOf(callee, env)
    const query = queryOf(call, env)
    // What a function gets, as `tx` in `(tx, bike) => …`.
    const isGiven = from === null && ['parameter', 'other'].includes(rootKind(callee, env) ?? '')
    if (query !== null && (from === null ? isGiven : !LOCAL.test(from))) {
      const isChange = SQL_CHANGES.test(query) || (/^\s*with\b/i.test(query) && SQL_CHANGES_LATER.test(query))
      return { reach: isChange ? SENDS : LOADS, route: null, isReturned: false }
    }
    // The name before the first dot is only what the project calls it. `await createClient()` changes nothing.
    // `mutate` of SWR only loads the same data again.
    const isMutation = (name: string): boolean => /^mutate(Async)?$/.test(name) && !/^swr[#/]/.test(from ?? '')
    const isChange =
      names.length > 1
        ? methodsIn(callee).some((name) => CHANGES.test(name) || isMutation(name))
        : names.some((name) => !name.startsWith('create') && CHANGES.test(name))
    if (from === null) {
      // `form.setValue(…)` that nothing waits for, or that is only given back, can stay inside of the app.
      const isMethod = isGiven && ts.isPropertyAccessExpression(callee)
      return isMethod && isChange && wait === 'waited' ? { reach: SENDS, route: null, isReturned: false } : null
    }
    if (LOCAL.test(from) || (from === 'project#' && /^(map|flatMap)$/.test(last))) {
      // `bikesOf(ids).map((bike) => bike.name)` is a list of the project, and no client as in `getDb().query(…)`.
      return null
    }
    if (from.startsWith('next/headers#')) {
      return { reach: isChange ? SENDS : LOADS, route: null, isReturned: false }
    }
    const isFile = /^(node:)?fs(\/promises)?#/.test(from)
    const reach = isChange ? SENDS : canRunOther(call, env) ? { ...LOADS, maySend: true } : LOADS
    if (SENDS_AT_ONCE.test(last) || (isFile && !isChange)) {
      return { reach, route: null, isReturned: false }
    }
    return wait === 'no' ? null : { reach, route: null, isReturned: wait === 'returned' }
  }

  /**
   * Whether a package gets functions, or a list that the code fills, which can have some. Then nothing shows whether the
   * call changes something, as in `await db.transaction((tx) => …)` and `await pAll(tasks)`.
   */
  function canRunOther(call: CallNode, env: Env): boolean {
    if (!ts.isCallExpression(call) || callbacksOf(call, env)) {
      return false
    }
    return call.arguments.some((argument) => {
      const inner = ts.isSpreadElement(argument) ? argument.expression : argument
      const value = reader.evaluate(inner, env)
      return functionsIn(value).length > 0 || (value.is === 'unknown' && reader.originalOf(inner, env).is === 'list')
    })
  }

  function requestOf(call: ts.CallExpression, env: Env): Direct {
    const [address, options] = call.arguments
    const methods = [...new Set(options ? methodsOf(reader.evaluate(options, env)) : ['GET'])]
    const reads = methods.filter((method) => method === 'GET' || method === 'HEAD').length
    const isKnown = !methods.includes(null) && (reads === 0 || reads === methods.length)
    const reach = !isKnown ? { ...LOADS, maySend: true } : reads > 0 ? LOADS : SENDS
    const value = address ? reader.evaluate(address, env) : UNKNOWN
    const route = value.is === 'text' ? routeOf(value.parts) : null
    const [method = null] = methods.length === 1 ? methods : []
    return { reach, route: route !== null && method !== null ? { route, method } : null, isReturned: false }
  }

  /** The methods that the options of `fetch` can have, as in `{ method: bike ? 'PUT' : 'POST' }`. Null is an unknown one. */
  function methodsOf(options: Value): Array<string | null> {
    return optionsOf(options).flatMap((option): Array<string | null> => {
      if (option.is === 'plain') {
        return ['GET']
      }
      if (option.is !== 'object') {
        return [null]
      }
      const method = option.props.get('method')
      if (!method) {
        return [option.isOpen ? null : 'GET']
      }
      return optionsOf(method).map((value) => (value.is === 'plain' ? 'GET' : (fixedText(value)?.toUpperCase() ?? null)))
    })
  }

  /** The start of the query in a tagged text such as sql`select …`, or in an argument such as `db.query('select …')`. */
  function queryOf(call: CallNode, env: Env): string | null {
    const isQuery = (text: string): boolean => SQL_CHANGES.test(text) || SQL_READS.test(text)
    const canBeText = ts.isCallExpression(call) && waitOf(call) === 'no' && !namesOf(call).includes('prepare')
    // Also in a chain such as `db.prepare('select …').all()`.
    for (let current: ts.Expression = call; ; ) {
      if (ts.isTaggedTemplateExpression(current)) {
        const { template } = current
        const text = ts.isTemplateExpression(template)
          ? [template.head.text, ...template.templateSpans.map(({ literal }) => literal.text)].join(' ')
          : template.text
        return isQuery(text) ? text : null
      }
      if (ts.isCallExpression(current)) {
        const [first] = current.arguments
        const value = first ? reader.evaluate(first, env) : UNKNOWN
        const text = value.is === 'text' ? value.parts.map((part) => part ?? ' ').join('') : ''
        if (isQuery(text) && !canBeText) {
          return text
        }
      } else if (!ts.isPropertyAccessExpression(current)) {
        return null
      }
      current = unwrap(current.expression)
    }
  }

  function isGlobal(callee: ts.Expression, name: string, env: Env): boolean {
    if (ts.isPropertyAccessExpression(callee)) {
      return callee.name.text === name && /^(window|globalThis|self)$/.test(callee.expression.getText())
    }
    return ts.isIdentifier(callee) && callee.text === name && reader.sourceOf(callee, env).is === 'global'
  }

  function rootKind(expression: ts.Expression, env: Env): string | null {
    const root = rootOf(expression)
    return ts.isIdentifier(root) ? reader.sourceOf(root, env).is : null
  }

  /** Whether React keeps what a function of the project gives, as in `const getDb = cache(() => drizzle(…))`. */
  function isCached(expression: ts.Expression, env: Env): boolean {
    const node = unwrap(expression)
    return ts.isCallExpression(node) && packagesOf(node.expression, env).includes('react#cache')
  }

  /** The package, as `postgres#default`, that gave or made what an expression starts with. `project#` is a function of it. */
  function outsideOf(expression: ts.Expression, env: Env, steps = 0): string | null {
    const root = rootOf(expression)
    if (steps > MAX_STEPS) {
      return null
    }
    if (ts.isBinaryExpression(root)) {
      // `globalForPrisma.prisma ?? new PrismaClient()`
      return outsideOf(root.left, env, steps + 1) ?? outsideOf(root.right, env, steps + 1)
    }
    if (ts.isConditionalExpression(root)) {
      return outsideOf(root.whenTrue, env, steps + 1) ?? outsideOf(root.whenFalse, env, steps + 1)
    }
    if (!ts.isIdentifier(root)) {
      return null
    }
    const source = reader.sourceOf(root, env)
    switch (source.is) {
      case 'package':
        return source.name
      case 'constant':
        if (isCached(source.node, source.env)) {
          return expression === root ? null : 'project#'
        }
        return outsideOf(source.node, source.env, steps + 1)
      case 'function':
      case 'changing':
        // `getDb().query(…)`, and a client that is made when it is needed first.
        return expression === root ? null : 'project#'
      case 'parameter': {
        // `client` in `connect().then((client) => client.insertOne(…))` comes from the promise.
        const promise = promiseOf(source.env.node)
        const from = promise && source.env.parent ? outsideOf(promise, source.env.parent, steps + 1) : null
        return from === 'project#' ? null : from
      }
      default:
        return null
    }
  }

  /**
   * The callbacks that a call runs because JavaScript, React or Next.js says so, as in `bikes.map(getPrice)`,
   * `load().then(show)` and `startTransition(save)`. Null for every other call.
   */
  function callbacksOf(call: ts.CallExpression, env: Env): Handed | null {
    const callee = unwrap(call.expression)
    const callbacks = call.arguments.filter((argument) => !ts.isSpreadElement(argument))
    const first = (by: Handed['by'], wait: Wait): Handed => ({ callbacks: callbacks.slice(0, 1), wait, by })
    if (ts.isPropertyAccessExpression(callee)) {
      const name = callee.name.text
      if (CHAIN_METHODS.test(name)) {
        return { callbacks, wait: waitOfChain(call, name === 'finally'), by: 'promise' }
      }
      if (LIST_METHODS.test(name)) {
        // `reduce` gives back what its callback gave last, and no list. `filter` and the others never give back what their
        // callback gave.
        const isMap = /^(map|flatMap)$/.test(name)
        return first('list', isMap ? waitOfEntries(call) : /^reduce(Right)?$/.test(name) ? waitOf(call) : 'no')
      }
    }
    const packages = packagesOf(callee, env)
    if (packages.some((name) => RUNS_LATER.test(name))) {
      return first('later', 'waited')
    }
    if (packages.includes('react#startTransition') || isTransition(callee, env)) {
      // React waits for what the callback gives back, and shows the transition as pending until then.
      return first('now', 'waited')
    }
    if (packages.includes('react#useReducer')) {
      // The third argument makes the first state. The second one is only a value.
      return { callbacks: callbacks.filter((_, index) => index !== 1), wait: 'no', by: 'now' }
    }
    if (packages.some((name) => RUNS_NOW.test(name))) {
      return first('now', packages.includes('react#useMemo') ? waitOf(call) : 'no')
    }
    const last = namesOf(callee).at(-1) ?? ''
    return TIMERS.test(last) && isGlobal(callee, last, env) ? first('now', 'no') : null
  }

  function packagesOf(callee: ts.Expression, env: Env): string[] {
    return optionsOf(reader.evaluate(callee, env)).flatMap((option) => (option.is === 'package' ? [option.name] : []))
  }

  /** `startTransition` of `const [isPending, startTransition] = useTransition()` */
  function isTransition(callee: ts.Expression, env: Env): boolean {
    const source = ts.isIdentifier(callee) ? reader.sourceOf(callee, env) : null
    if (source?.is !== 'constant' || source.path.join() !== '1') {
      return false
    }
    const hook = unwrap(source.node)
    return ts.isCallExpression(hook) && packagesOf(hook.expression, source.env).includes('react#useTransition')
  }

  /** The functions of the project that an expression stands for. */
  function calledBy(callee: ts.Expression, env: Env): FunctionValue[] {
    return optionsOf(reader.evaluate(callee, env)).flatMap((option) => (option.is === 'function' ? [option] : []))
  }

  function ownOf(fn: FunctionValue, args: Value[] | null): { env: Env; own: Own } {
    const env = reader.callOf(fn, args)
    let own = known.get(env)
    if (!own) {
      own = { reach: NOTHING, returned: NOTHING, calls: [] }
      known.set(env, own)
      readOwn(fn, env, own)
    }
    return { env, own }
  }

  /** Reads the code of a function. A function in it only counts where the code runs it. */
  function readOwn(fn: FunctionValue, env: Env, own: Own): void {
    const { body } = fn.node
    const open: ts.Node[] = body ? [body] : []
    for (let node = open.pop(); node; node = open.pop()) {
      if (ts.isTypeNode(node) || ts.isFunctionLike(node) || ts.isClassLike(node) || hasServerDirective(node)) {
        continue
      }
      if (ts.isJsxAttribute(node) && isHandler(node.name.getText())) {
        // Only an event runs `onClick`, and not the function that gives the element back.
        continue
      }
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
        const condition = ts.isIfStatement(node) ? node.expression : node.condition
        const [yes, no] = ts.isIfStatement(node)
          ? [node.thenStatement, node.elseStatement]
          : [node.whenTrue, node.whenFalse]
        const truth = truthOf(reader.evaluate(condition, env))
        open.push(condition, ...(truth === false ? [] : [yes]), ...(truth === true || !no ? [] : [no]))
        continue
      }
      if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
        readCall(node, env, own)
      }
      ts.forEachChild(node, (child) => {
        open.push(child)
      })
    }
  }

  function readCall(call: CallNode, env: Env, own: Own): void {
    const called = ts.isCallExpression(call) ? calledBy(call.expression, env) : []
    if (ts.isCallExpression(call) && called.length > 0) {
      const args = reader.argumentsOf(call, env)
      called.forEach((fn) => own.calls.push({ fn, args, wait: waitOf(call) }))
      return
    }
    const handed = ts.isCallExpression(call) ? callbacksOf(call, env) : null
    const callbacks = handed?.callbacks.flatMap((callback) => calledBy(callback, env)) ?? []
    if (handed && callbacks.length > 0) {
      callbacks.forEach((fn) => own.calls.push({ fn, args: null, wait: handed.wait }))
      return
    }
    const direct = directOf(call, env)
    if (direct?.isReturned) {
      own.returned = joinReach(own.returned, direct.reach)
    } else if (direct) {
      own.reach = joinReach(own.reach, direct.reach)
    }
  }

  /**
   * What a function does itself and through all that it calls. When code waits for the result, as for
   * `const getBikes = () => prisma.bike.findMany()`, what it gives back counts too.
   */
  function reachOf(fn: FunctionValue, args: Value[] | null, isWaited: boolean): Reach {
    /** The calls that were read, and whether the code waits for their result. */
    const seen = new Map<Env, boolean>()
    const depths = new Map<ts.Node, number>()
    const open = [{ fn, args, isWaited }]
    let reach = NOTHING
    for (let next = open.pop(); next && seen.size < MAX_REACHED; next = open.pop()) {
      // A server action that it runs is a part of its own.
      if (isServerAction(next.fn)) {
        continue
      }
      const times = depths.get(next.fn.node) ?? 0
      const { env, own } = ownOf(next.fn, times < MAX_STEPS ? next.args : null)
      const before = seen.get(env)
      if (before === true || before === next.isWaited) {
        continue
      }
      if (before === undefined) {
        depths.set(next.fn.node, times + 1)
      }
      const { isWaited: isResultWaited } = next
      seen.set(env, isResultWaited)
      reach = joinReach(reach, isResultWaited ? joinReach(own.reach, own.returned) : own.reach)
      open.push(...own.calls.map(({ wait, ...call }) => ({ ...call, isWaited: isWaitedIn(wait, isResultWaited) })))
    }
    return reach
  }

  return { directOf, calledBy, callbacksOf, reachOf }
}

/** Whether code waits for a result in a function, when `isWaited` tells it for the result of that function. */
export function isWaitedIn(wait: Wait, isWaited: boolean): boolean {
  return wait === 'waited' || (wait === 'returned' && isWaited)
}

/** What a function can give back. */
export function resultsIn(body: ts.ConciseBody): ts.Expression[] {
  if (!ts.isBlock(body)) {
    return [body]
  }
  const found: ts.Expression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isReturnStatement(node) && node.expression) {
      found.push(node.expression)
    } else if (!ts.isExpression(node) && !ts.isFunctionLike(node) && !ts.isClassLike(node)) {
      // No `return` stands in an expression, and a long sum is nested too deep to go into it.
      ts.forEachChild(node, visit)
    }
  }
  visit(body)
  return found
}

/** The promise whose result a callback of `then` gets. */
function promiseOf(fn: ts.Node): ts.Expression | null {
  const callback = passedOn(fn)
  const call = callback.parent
  const isFirst = ts.isCallExpression(call) && call.arguments[0] === callback
  return isFirst && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'then'
    ? call.expression.expression
    : null
}

/**
 * How code waits for what a callback of `then` or `catch` gives back. The next `then` with a parameter gets it, else the code
 * around the whole chain decides. Nothing gets it when the chain stands alone.
 *
 * What a callback of `finally` gives back goes to nobody, but an `await` of the chain still waits for it.
 */
function waitOfChain(call: ts.CallExpression, isFinally: boolean): Wait {
  let end = call
  for (;;) {
    const { parent } = end
    const next = parent.parent
    if (!ts.isPropertyAccessExpression(parent) || !ts.isCallExpression(next) || next.expression !== parent) {
      return isFinally || isResultUsed(end) ? waitOf(end) : 'no'
    }
    const callback = next.arguments[0] ? unwrap(next.arguments[0]) : null
    const getsNothing =
      callback !== null && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && callback.parameters.length === 0
    if (!isFinally && parent.name.text === 'then' && callback && !getsNothing) {
      return 'waited'
    }
    end = next
  }
}

/** Whether `for await (const bike of …)` goes through a value. */
function isInForAwait(node: ts.Node): boolean {
  const { parent } = node
  return ts.isForOfStatement(parent) && parent.awaitModifier !== undefined && parent.expression === node
}

/** What code does with the result of a call: it waits for it, it gives it back, or none of these. */
export function waitOf(call: ts.Node): Wait {
  const node = passedOn(call)
  const { parent } = node
  if (ts.isAwaitExpression(parent) || isInForAwait(node)) {
    return 'waited'
  }
  if (ts.isVariableDeclaration(parent)) {
    return laterWait(parent, waitedLater, waitOf)
  }
  if (ts.isPropertyAccessExpression(parent)) {
    return CHAIN_METHODS.test(parent.name.text) && ts.isCallExpression(parent.parent) ? 'waited' : 'no'
  }
  if (ts.isArrayLiteralExpression(parent)) {
    return waitOfEntries(parent)
  }
  if (ts.isCallExpression(parent) && parent.expression !== node) {
    const callee = parent.expression.getText()
    return WAITS_FOR_ALL.test(callee) || /^(Promise\.resolve|use|React\.use)$/.test(callee) ? 'waited' : 'no'
  }
  return ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === node) ? 'returned' : 'no'
}

/**
 * The same for the promises in a list. Only `Promise.all` and its like and `for await` wait for them, an `await` of the list
 * does not.
 */
export function waitOfEntries(list: ts.Node): Wait {
  const node = passedOn(list)
  const { parent } = node
  if (isInForAwait(node)) {
    return 'waited'
  }
  if (ts.isVariableDeclaration(parent)) {
    return laterWait(parent, entriesWaitedLater, waitOfEntries)
  }
  if (ts.isSpreadElement(parent) && ts.isArrayLiteralExpression(parent.parent)) {
    return waitOfEntries(parent.parent)
  }
  const isArgument = ts.isCallExpression(parent) && parent.expression !== node
  return isArgument && WAITS_FOR_ALL.test(parent.expression.getText()) ? 'waited' : 'no'
}

const waitedLater = new WeakMap<ts.VariableDeclaration, Wait>()
const entriesWaitedLater = new WeakMap<ts.VariableDeclaration, Wait>()

/**
 * What a function does with a variable that it made before, as in `const bikes = getBikes()` and then `await bikes`. Of
 * several uses, the strongest counts. With `let`, a later `await query` waits for the first value or for one that was made
 * from it, as in `query = query.eq('brand', brand)`.
 */
function laterWait(
  declaration: ts.VariableDeclaration,
  waits: WeakMap<ts.VariableDeclaration, Wait>,
  waitOfUse: (use: ts.Node) => Wait
): Wait {
  let found = waits.get(declaration)
  if (found === undefined) {
    // Two variables that use each other end here.
    waits.set(declaration, 'no')
    const all = usesOf(declaration).map(waitOfUse)
    found = all.includes('waited') ? 'waited' : all.includes('returned') ? 'returned' : 'no'
    waits.set(declaration, found)
  }
  return found
}

/** Whether a name is only the one of a property, as `run` in `action.run()`, `{ run: 1 }` and `<Item run={…} />`. */
function isPropertyName(name: ts.Identifier): boolean {
  const { parent } = name
  return (
    ((ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isJsxAttribute(parent)) &&
      parent.name === name) ||
    (ts.isBindingElement(parent) && parent.propertyName === name)
  )
}

/** Where a function uses a variable that it made, without the functions in it. */
function usesOf({ name, parent: list }: ts.VariableDeclaration): ts.Identifier[] {
  if (!ts.isIdentifier(name) || !ts.isVariableStatement(list.parent) || ts.isSourceFile(list.parent.parent)) {
    return []
  }
  const found: ts.Identifier[] = []
  const scope = list.parent.parent
  const open: ts.Node[] = [scope]
  for (let node = open.pop(); node; node = open.pop()) {
    if (ts.isIdentifier(node)) {
      if (node.text === name.text && node !== name && !isPropertyName(node)) {
        found.push(node)
      }
    } else if (!ts.isFunctionLike(node) && (node === scope || !declaresName(node, name.text))) {
      ts.forEachChild(node, (child) => {
        open.push(child)
      })
    }
  }
  return found
}

/** The outermost expression that has the same value, or can have it, as `(ride as Ride) ?? null` for `ride`. */
function passedOn(expression: ts.Node): ts.Node {
  let node = expression
  for (;;) {
    const { parent } = node
    const isBranch =
      (ts.isConditionalExpression(parent) && parent.condition !== node) || (ts.isBinaryExpression(parent) && isChoice(parent))
    if (!ts.isParenthesizedExpression(parent) && !ts.isAsExpression(parent) && !ts.isNonNullExpression(parent) && !isBranch) {
      return node
    }
    node = parent
  }
}

/** Whether something uses the result of a call. A call that stands alone, also behind a condition, is only run. */
export function isResultUsed(call: ts.Node): boolean {
  let node = call
  for (;;) {
    const { parent } = node
    if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)) {
      return false
    }
    const isThen =
      ts.isPropertyAccessExpression(parent) && CHAIN_METHODS.test(parent.name.text) && ts.isCallExpression(parent.parent)
    // `await Promise.all([trackView(id), warmCache()])`
    const isOfAll =
      ts.isCallExpression(parent) && parent.expression !== node && WAITS_FOR_ALL.test(parent.expression.getText())
    const isPassedOn =
      isOfAll ||
      ts.isArrayLiteralExpression(parent) ||
      ts.isParenthesizedExpression(parent) ||
      ts.isAwaitExpression(parent) ||
      (ts.isConditionalExpression(parent) && parent.condition !== node) ||
      (ts.isBinaryExpression(parent) && isChoice(parent) && parent.right === node) ||
      isThen
    if (!isPassedOn) {
      return true
    }
    node = isThen ? parent.parent : parent
  }
}

/** `a ?? b`, `a || b` and `a && b` */
export function isChoice({ operatorToken }: ts.BinaryExpression): boolean {
  return (
    operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
    operatorToken.kind === ts.SyntaxKind.BarBarToken ||
    operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  )
}

/**
 * Whether another call follows on the result, as in `db.select().from(bikes)`. A list in `readdirSync(folder).map(…)` is
 * there already.
 */
function isPartOfChain(call: ts.Node): boolean {
  let node = call.parent
  while (ts.isPropertyAccessExpression(node) && ts.isPropertyAccessExpression(node.parent)) {
    node = node.parent
  }
  return (
    ts.isPropertyAccessExpression(node) &&
    !CHAIN_METHODS.test(node.name.text) &&
    !LIST_METHODS.test(node.name.text) &&
    ts.isCallExpression(node.parent) &&
    node.parent.expression === node
  )
}

/** The names in a chain of calls: `prisma`, `bike` and `create` for `prisma.bike.create(…)`. */
export function namesOf(expression: ts.Expression): string[] {
  const names: string[] = []
  let node = unwrap(expression)
  for (;;) {
    if (ts.isPropertyAccessExpression(node)) {
      names.unshift(node.name.text)
      node = unwrap(node.expression)
    } else if (ts.isCallExpression(node) || ts.isElementAccessExpression(node)) {
      node = unwrap(node.expression)
    } else {
      return ts.isIdentifier(node) ? [node.text, ...names] : names
    }
  }
}

/**
 * The methods that a chain calls: `insert` and `values` for `db.insert(bikes).values`, whose last name is called too. The
 * model in `client.post.list` is none.
 */
function methodsIn(callee: ts.Expression): string[] {
  const names: string[] = []
  let isCalled = true
  let node = unwrap(callee)
  for (;;) {
    if (ts.isPropertyAccessExpression(node)) {
      if (isCalled) {
        names.unshift(node.name.text)
      }
      isCalled = false
    } else if (ts.isCallExpression(node)) {
      isCalled = true
    } else if (ts.isElementAccessExpression(node)) {
      isCalled = false
    } else {
      return names
    }
    node = unwrap(node.expression)
  }
}

/** What an expression starts with: `db` for `(await db.query(…)).rows[0]`. */
export function rootOf(expression: ts.Expression): ts.Expression {
  let node = unwrap(expression)
  for (;;) {
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node) ||
      ts.isCallExpression(node) ||
      ts.isAwaitExpression(node)
    ) {
      node = unwrap(node.expression)
    } else if (ts.isNewExpression(node)) {
      node = unwrap(node.expression)
    } else if (ts.isTaggedTemplateExpression(node)) {
      node = unwrap(node.tag)
    } else {
      return node
    }
  }
}
