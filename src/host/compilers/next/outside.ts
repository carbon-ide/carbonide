import * as ts from 'typescript'
import { hasServerDirective, isFunctionLiteral, unwrap } from '../../graph/uses'
import {
  contains,
  declaresName,
  fixedText,
  functionsIn,
  KEEPS_FUNCTIONS,
  MAX_SELF,
  namesIn,
  optionsOf,
  truthOf,
  UNKNOWN,
  type Env,
  type FunctionValue,
  type Reader,
  type TextPart,
  type Value
} from '../../graph/values'
import { isHandler, nameInObject } from './elements'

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
  /** Set when it is given back and a method of what a callback gets, as `tx` in `db.transaction((tx) => tx.insert(…))`. */
  isOfCallback?: boolean
}

/** What one function does itself, and which functions of the project it calls. */
type Own = {
  reach: Reach
  returned: Array<{ reach: Reach; wait: Wait }>
  /**
   * With `isKept`, the function only goes into a list that is given back, so it only runs for who runs that list. `names` are
   * the ones that it has in the objects of the list. `runsKept` tells what the code around a call runs of the list.
   */
  calls: Array<{ fn: FunctionValue; args: Value[] | null; wait: Wait; isKept?: boolean; names?: readonly string[]; runsKept?: RunsKept }>
}

/**
 * Which functions code runs in the list that a call gives back: all, none, or in a list of objects the ones with these names,
 * as `run` in `menuOf(ids).map((action) => action.run())`.
 */
export type RunsKept = boolean | readonly string[]

/** How code waits for the result of a function. With `all`, it also waits for each entry of a list, as `Promise.all` does. */
export type Waiting = 'all' | 'waited' | 'no'

/**
 * What code does with a result. `returned entry` is one in a list that is given back, as in `return ids.map(getBike)`.
 * `returned list` is a list whose entries go into another list that is given back, as in `return rides.slice(0, 3)`.
 * `returned tasks` is a list whose functions a call runs that is given back, as in `return pAll(tasksFor(ids))`.
 */
type Wait = Waiting | 'returned' | 'returned entry' | 'returned list' | 'returned tasks'

/**
 * Why a callback counts as waited for although the code may not wait: `effect` is for `forEach`, a timer and a call that
 * nothing waits for or uses, and `then` is for `then`, `catch` and `finally`. With `unused then`, nothing uses the result of
 * the whole chain. With `returned then`, the function gives the chain back, so whoever waits for the function decides.
 */
type Runs = 'effect' | 'then' | 'returned then' | 'unused then' | null

/** The parameters of a function that some arguments of a call are for. */
type Input = { env: Env; names: ReadonlySet<string> }

/**
 * A search for code that runs the entries of a list. `seen` has the names that are already followed in the function that is
 * searched, and `known` what was found in each function that gets entries, so one that calls itself ends. Without `isTask`, the
 * entries are objects, which a package can also only copy. With `method`, only calls of the method with this name count.
 * With `isStart`, a call also counts when the code only works with what it gives back, because it still starts what the entry
 * does.
 */
type Search = {
  seen: Set<ts.Node>
  known: Map<string, boolean>
  isTask: boolean
  method?: string
  isStart?: boolean
  skipsReturned?: Skips
}

/**
 * What a function collects and gives back: functions, or objects that have functions with these names. With `isEntry`, it only
 * gives back one of them.
 */
type Given = { isTask: boolean; isEntry: boolean; names: readonly string[] }

/**
 * When entries do not count because the caller decides. With `lists`, that is when the function only gives back a list of what
 * they give, as in `return tasks.map((task) => task())`. With `all`, a package can also get that list first, as in
 * `return pSettle(tasks.map((task) => task()))`, or the function gives back what one entry gives, as in `return tasks[0]()`.
 */
type Skips = 'lists' | 'all'

/** The `method` of a search that only finds a package that gets the list, because it can call each method. */
const ANY_METHOD = ''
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
/**
 * Methods of lists. They do not wait for their callback, so a promise only counts when code waits for the whole list.
 * `forEach` is none of them, because nobody can wait for it: it only runs its callback for what that does.
 */
const LIST_METHODS = /^(map|flatMap|filter|find|findIndex|findLast|some|every|sort|toSorted|reduce|reduceRight)$/
/** The ones that only ask their callback about the entries, so what it gives back is no promise. */
const ONLY_ASKS = /^(filter|find|findIndex|findLast|some|every|sort|toSorted)$/
/** The ones that give a list of what their callback gives back, with `Array.from`. */
const MAKES_LIST = /^(map|flatMap|from)$/
/** Methods of lists that give a new list with the same promises in it. */
const SAME_ENTRIES = /^(filter|slice|concat|reverse|toReversed|flat)$/
/** Functions of packages such as `lodash` that give back the same entries. */
const KEEPS_ENTRIES = /^(sortBy|orderBy|uniq|uniqBy|compact|shuffle)$/
/** Methods that always give a new list. */
const GIVES_LIST = /^(map|flatMap|filter|slice|concat|toSorted|toReversed|toSpliced|flat)$/
/** Calls that run their callback for what it does, also when something uses what they give back, such as a timer. */
const RUNS_FOR_EFFECT =
  /^(forEach|then|catch|finally|setTimeout|setInterval|setImmediate|queueMicrotask|requestIdleCallback|requestAnimationFrame)$/
/** Calls that wait for promises and run no function that they get. */
export const WAITS_FOR_ALL = /^Promise\.(all|allSettled|race|any)$/
/** Methods of databases that run a list of queries, as in `prisma.$transaction(ids.map((id) => prisma.ride.delete(…)))`. */
const RUNS_QUERIES = /\.(\$transaction|batch)$/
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
 */
export function createOutside(
  reader: Reader,
  routeOf: (parts: readonly TextPart[]) => string | null,
  isServerAction: (fn: FunctionValue) => boolean
) {
  const known = new Map<Env, Own>()
  const tasksGiven = new Map<ts.Node, Given | null>()

  /**
   * What a call that runs no function of the project does. Null when it stays inside of the app. `runs` is set when a callback
   * gives the call back.
   */
  function directOf(call: CallNode, env: Env, wait = waitOfResult(call, env), runs: Runs = null): Direct | null {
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
    const from = outsideOf(callee, env)
    const query = queryOf(call, env)
    // What a callback gets, as `tx` in a transaction.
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
      // Nobody waits for `form.setError(…)` in `errors.forEach((error) => form.setError(…))`.
      // `client` in `connect().then((client) => client.insertOne(…))` comes from the promise, but `form` in
      // `saved.then(() => form.setValue(…))` is a parameter of the function around it, and `note` in
      // `notes.forEach((note) => hidden.then(() => note.remove()))` is an entry of a list.
      const giver = rootKind(callee, env) === 'other' ? giverOf(rootOf(callee)) : null
      const isLocal = runs === 'effect' || (runs !== null && giver === null)
      const isMethod = isGiven && ts.isPropertyAccessExpression(callee) && !isLocal
      if (!isMethod || !isChange || wait === 'no') {
        return null
      }
      if (isWaiting(wait)) {
        return { reach: SENDS, route: null, isReturned: false }
      }
      // Whoever waits for `(bike) => db.transaction((tx) => tx.insert(…))` waits for the change. `node` in
      // `(api) => api.forEachNode((node) => node.setSelected(true))` stays inside of the app, like `api` itself.
      return giver && !staysInside(giver.expression, env) ? { reach: SENDS, route: null, isReturned: true, isOfCallback: true } : null
    }
    if (LOCAL.test(from) || (from === 'project#' && /^(map|flatMap)$/.test(last))) {
      // `menuOf(ids).map((action) => action.label(t))` is a list of the project, and no client as in `getDb().query(…)`.
      return null
    }
    if (from.startsWith('next/headers#')) {
      return { reach: isChange ? SENDS : LOADS, route: null, isReturned: false }
    }
    const isFile = /^(node:)?fs(\/promises)?#/.test(from)
    const reach = isChange ? SENDS : LOADS
    if (SENDS_AT_ONCE.test(last) || (isFile && !isChange)) {
      return { reach, route: null, isReturned: false }
    }
    if ((runs === 'effect' || runs === 'unused then') && !isChange) {
      // `errors.forEach((error) => toast.error(error))` and `copy(url).then(() => toast.success('Copied'))`. A package still
      // counts when it changes something.
      return null
    }
    // Whoever waits for `(url) => copy(url).then(() => toast.success('Copied'))` decides about the message.
    if (isWaiting(wait) && (isChange || runs !== 'returned then')) {
      return { reach, route: null, isReturned: false }
    }
    return wait === 'no' ? null : { reach, route: null, isReturned: true }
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
    const canBeText = ts.isCallExpression(call) && waitOfResult(call, env) === 'no' && !namesOf(call).includes('prepare')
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

  /**
   * Whether an expression starts with something that stays inside of the app: a parameter, a global, a store, or what a call
   * on one of these hands to its callback, as `group` in `map.eachGroup((group) => group.eachLayer(…))`.
   */
  function staysInside(expression: ts.Expression, env: Env, steps = 0): boolean {
    const root = rootOf(expression)
    if (!ts.isIdentifier(root) || steps > MAX_STEPS) {
      return false
    }
    const source = reader.sourceOf(root, env)
    switch (source.is) {
      case 'constant':
        // `const { api } = grid.current`
        return !isCached(source.node, source.env) && staysInside(source.node, source.env, steps + 1)
      case 'package':
        return LOCAL.test(source.name)
      case 'other': {
        const giver = giverOf(root)
        return giver !== null && staysInside(giver.expression, env, steps + 1)
      }
      case 'global':
        // Projects keep the client of their database in `globalThis`.
        return !/^(globalThis|global)$/.test(root.text)
      default:
        return source.is === 'parameter'
    }
  }

  /** Whether React keeps what a function of the project gives, as in `const getDb = cache(() => drizzle(…))`. */
  function isCached(expression: ts.Expression, env: Env): boolean {
    const node = unwrap(expression)
    return (
      ts.isCallExpression(node) &&
      optionsOf(reader.evaluate(node.expression, env)).some((option) => option.is === 'package' && option.name === 'react#cache')
    )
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
      default:
        return null
    }
  }

  function ownOf(fn: FunctionValue, args: Value[] | null): { env: Env; own: Own } {
    const env = reader.callOf(fn, args)
    let own = known.get(env)
    if (!own) {
      own = { reach: NOTHING, returned: [], calls: [] }
      known.set(env, own)
      readOwn(fn, env, own)
    }
    return { env, own }
  }

  function readOwn(fn: FunctionValue, env: Env, own: Own): void {
    const { body } = fn.node
    /** `outer` tells how the result of the function is waited for that the code stands in, and `runs` why. */
    const open: Array<{ node: ts.Node; outer: Wait; runs: Runs }> = body ? [{ node: body, outer: 'returned', runs: null }] : []
    /** Functions that only go into a list, so they are no code of this function. */
    const kept = new Set<ts.Node>()
    for (let next = open.pop(); next; next = open.pop()) {
      const { node, outer, runs } = next
      if (ts.isTypeNode(node) || hasServerDirective(node) || kept.has(node)) {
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
        const read = [condition, ...(truth === false ? [] : [yes]), ...(truth === true || !no ? [] : [no])]
        open.push(...read.map((inner) => ({ node: inner, outer, runs })))
        continue
      }
      if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
        readCall(node, env, own, outer, runs)
      }
      const written = ts.isCallExpression(node) ? node.arguments.filter((argument) => isFunctionLiteral(unwrap(argument))) : []
      let inner = { outer, runs }
      if (ts.isCallExpression(node) && written.length > 0) {
        // The call that gets an arrow function decides what happens with its result, as in `ids.forEach((id) => remove(id))`.
        inner = ofCallback(node, env, outer, runs)
      }
      const holding = ts.isCallExpression(node)
        ? node.arguments.filter((argument) => written.includes(argument) || ts.isObjectLiteralExpression(unwrap(argument)))
        : []
      if (ts.isCallExpression(node) && holding.length > 0 && isOnlyKept(node, unwrap(node.expression), env)) {
        // `tasks.push(async () => { await removeRide(id) })` only runs for who runs the list that is given back, and so does
        // `run` in `actions.push({ run: async () => { await removeRide(id) } })`.
        const wait = ofCallback(node, env, outer, runs).outer
        for (const argument of holding) {
          const value = reader.evaluate(argument, env)
          for (const given of functionsIn(value)) {
            if (ts.findAncestor(given.node, (around) => around === argument)) {
              if (runsAtOnce(given.node, argument)) {
                continue
              }
              kept.add(given.node)
            }
            if (wait !== 'no') {
              own.calls.push({ fn: given, args: null, wait, isKept: true, names: keysIn(value, given) })
            }
          }
        }
      }
      ts.forEachChild(node, (child) => {
        open.push({ node: child, ...(written.some((argument) => argument === child) ? inner : { outer, runs }) })
      })

      /**
       * Whether a call in what `push` gets runs a function right here, as in `{ ride: await pRetry(() => getRide(id)) }`. The
       * call in `{ run: debounce(() => removeRide(id), 300) }` only makes another function.
       */
      function runsAtOnce(fn: ts.Node, argument: ts.Node): boolean {
        for (let around = fn; around !== argument; around = around.parent) {
          const call = around.parent
          if (around !== fn && ts.isFunctionLike(around)) {
            return false
          }
          if (!ts.isCallExpression(call) || around === call.expression) {
            continue
          }
          // `map` runs its callback at once, but what that gives back can have functions for later, also behind a condition.
          const isForNow = isListCall(call.expression) && !holdsLater(reader.evaluate(call, env), around)
          if (isForNow || isWaiting(ofCallback(call, env, outer, runs).outer)) {
            return true
          }
        }
        return false
      }

      /**
       * Whether a list has functions for later. In `{ run: debounce(() => removeRide(id), 300) }` and `{ run, ...options }`, the
       * value is not known, but the callback that makes the object has the function in it.
       */
      function holdsLater(list: Value, callback: ts.Node): boolean {
        const objects = entriesIn(list).flatMap(optionsOf).filter(({ is }) => is === 'object')
        const isInside = (fn: ts.Node): boolean => fn !== callback && ts.findAncestor(fn, (around) => around === callback) !== undefined
        return holdsTasks(list) || objects.flatMap(functionsIn).some(({ node: fn }) => isInside(fn) && !runsAtOnce(fn, callback))
      }
    }
  }

  function readCall(call: CallNode, env: Env, own: Own, outer: Wait, runs: Runs): void {
    const filled = filledBy(passedOn(call).parent)
    const callee = unwrap(ts.isCallExpression(call) ? call.expression : call.tag)
    const called = calledBy(callee, env, false)
    const { wait: later, runsKept } = waitOfCalled(call, called, env)
    // That is about the function that has the list, and not about a callback around `push`.
    const isCollected = filled !== null && functionAround(filled) === env.node
    const wait = waitFrom(later, isCollected ? 'returned' : outer)
    if (called.length > 0) {
      const args = ts.isCallExpression(call) ? reader.argumentsOf(call, env) : null
      called.forEach((fn) => own.calls.push({ fn, args, wait, runsKept }))
      return
    }
    const direct = directOf(call, env, wait, isWaiting(later) || isCollected ? null : runs)
    if (direct?.isReturned) {
      own.returned.push({ reach: direct.reach, wait })
    } else if (direct) {
      own.reach = joinReach(own.reach, direct.reach)
    }
    const isKept = optionsOf(reader.evaluate(callee, env)).some(
      (option) => option.is === 'package' && KEEPS_FUNCTIONS.has(option.name)
    )
    if (isKept || !ts.isCallExpression(call)) {
      return
    }
    // A package runs what it gets, as `withRetry(load)` does. What is written there is already part of this code.
    // `Promise.all(sorted)` waits for the entries of a list, also when the list is already made.
    const isForEntries = WAITS_FOR_ALL.test(callee.getText())
    for (const argument of call.arguments) {
      const inner = unwrap(ts.isSpreadElement(argument) ? argument.expression : argument)
      const isName = ts.isIdentifier(inner) || ts.isPropertyAccessExpression(inner)
      // `run(uniq(ids.map((id) => () => removeRide(id))))` runs functions that no code here runs.
      const isHanded = isName
        ? isForEntries || !isMade(inner, env)
        : ts.isCallExpression(inner) && !isForEntries && holdsTasks(reader.evaluate(inner, env))
      const handed = isHanded ? ofCallback(call, env, outer, runs).outer : 'no'
      const isKept = isOnlyKept(call, callee, env)
      if (isHanded && (handed !== 'no' || !isKept)) {
        const value = reader.evaluate(inner, env)
        functionsIn(value).forEach((fn) => own.calls.push({ fn, args: null, wait: handed, isKept, names: isKept ? keysIn(value, fn) : [] }))
      }
    }
  }

  /** How code waits for what the functions give back that a call in a function gets, and why. */
  function ofCallback(call: ts.CallExpression, env: Env, outer: Wait, runs: Runs): { outer: Wait; runs: Runs } {
    const callee = unwrap(call.expression)
    if (onlyKeeps(callee, env)) {
      // `columns.push(dateColumn(field))` only keeps the functions. What gets the list, or a loop over it, can run them.
      const wait = waitOfTasks(call, env)
      const filled = listFilledBy(call, env)
      // In `ids.forEach((id) => tasks.push(…))`, the function that has the list gives it back, and not the callback.
      const isOfList = wait === 'returned entry' && filled !== null && functionAround(filled) === env.node
      return { outer: waitFrom(wait, isOfList || functionAround(call) === env.node ? 'returned' : outer), runs: null }
    }
    const handed = waitOfHanded(call, callee, env)
    const isOpen = !isWaiting(handed) && MAKES_LIST.test(namesOf(callee).at(-1) ?? '')
    const found = isOpen ? ofHandedOn(call, env, outer, runs) : null
    if (found?.outer === 'returned' && handed !== 'no') {
      // The function gives back the list that `push` fills, so its entries only count for who waits for them.
      return { outer: handed, runs: null }
    }
    return (
      found ?? {
        outer: waitFrom(handed, outer),
        runs: isWaiting(handed) ? runsIn(runsOf(call, callee, env), outer, runs) : runs
      }
    )
  }

  /**
   * Who decides about a chain that a callback gives back is known from the code around the callback. Nobody gets the one in
   * `urls.forEach((url) => copy(url).then(…))`, and `await Promise.all(ids.map((id) => ready.then(…)))` waits for each.
   */
  function runsIn(own: Runs, outer: Wait, runs: Runs): Runs {
    if (own !== 'returned then') {
      return own
    }
    if (isWaiting(outer)) {
      return runs === 'effect' ? 'unused then' : (runs ?? 'then')
    }
    return outer === 'no' ? 'unused then' : own
  }

  /**
   * The same for the callback of a list that other code gets, as in `requests.push(...ids.map(…))` and `pAll(ids.map(…))`. That
   * code can wait for the entries, so the callback counts like the code that hands the list on. Null when nothing gets the list.
   */
  function ofHandedOn(list: ts.CallExpression, env: Env, outer: Wait, runs: Runs): { outer: Wait; runs: Runs } | null {
    let found: { outer: Wait; runs: Runs } | null = null
    for (const [taker, lists] of takersOf(list, (name) => variableOf(name, env))) {
      const callee = taker ? unwrap(taker.expression) : null
      if (callee && (isStateSetter(callee, env) || /^console\./.test(callee.getText()))) {
        continue
      }
      if (taker && callee && !isCollecting(callee)) {
        const wait = givesFunctions(list) ? waitOf(outermostCall(taker)) : waitOfTaker(taker, lists, env)
        if (!givesFunctions(list) && wait === 'no') {
          // `JSON.stringify(dates.map(formatDate))` only works with the values.
          continue
        }
        if (isWaiting(wait)) {
          // `await pAll(tasks)`
          return { outer: 'waited', runs: null }
        }
        if (wait === 'returned' && isWaiting(outer) && runs !== 'effect') {
          // `loaded.then((ids) => pAll(ids.map(…)))`
          return { outer, runs }
        }
        // Nobody gets what `pAll` gives back in `groups.forEach((group) => pAll(…))`, so that is like a call that stands alone.
        const isRun = wait === 'returned' ? runs === 'effect' : runsOf(taker, callee, env) === 'effect'
        if (givesFunctions(list) && isRun) {
          // `pAll(ids.map((id) => () => removeRide(id)))` runs them, also when nobody waits for it.
          return { outer: 'waited', runs: 'effect' }
        }
        if (runs === null) {
          found ??= { outer, runs }
          continue
        }
      }
      // A `forEach` around the list says nothing about who waits for its entries. Only whoever waits for the function can tell.
      found = { outer: 'returned', runs: null }
    }
    return found
  }

  /** `waitOf`, also for a request that `push` puts into a list which other code waits for, as in `await all(requests)`. */
  function waitOfResult(call: CallNode, env: Env): Wait {
    const wait = waitOf(call)
    return wait === 'no' && filledBy(passedOn(call).parent) ? waitOfPushed(call, env) : wait
  }

  /** How code waits for a request that `push` puts into a list, when a function or a package gets that list. */
  function waitOfPushed(request: ts.Node, env: Env): Wait {
    let found: Wait = 'no'
    for (const [taker, lists] of takersOf(request, (name) => variableOf(name, env))) {
      const callee = taker ? unwrap(taker.expression) : null
      if (taker && callee && !isCollecting(callee) && !isStateSetter(callee, env)) {
        found = strongest(found, waitOfTaker(taker, lists, env))
      }
    }
    return found
  }

  /** Whether a call only puts what it gets into a list, a set or a map. `add` of anything but a set is one of a queue, which runs it. */
  function onlyKeeps(callee: ts.Expression, env: Env): boolean {
    if (!ts.isPropertyAccessExpression(callee) || !isCollecting(callee)) {
      return false
    }
    const from = outsideOf(callee, env)
    if (callee.name.text === 'add' && (from === null || from === 'project#')) {
      // `getQueue().add(task)` runs the task.
      const made = variableOf(unwrap(callee.expression), env)?.initializer
      return made !== undefined && /^new (Weak)?Set\b/.test(unwrap(made).getText())
    }
    return from === null || from === 'project#' || LOCAL.test(from)
  }

  /**
   * Whether a call only puts functions into a list that no code here runs. Whoever gets the list can still run them. In
   * `return pAll(tasks)`, they run, and only the result is given back.
   */
  function isOnlyKept(call: ts.CallExpression, callee: ts.Expression, env: Env): boolean {
    if (!onlyKeeps(callee, env)) {
      return false
    }
    const wait = waitOfHanded(call, callee, env)
    return wait === 'returned entry' || (wait === 'no' && !isHandedOn(call, env))
  }

  /**
   * Whether a call only makes a function for an object in such a list, as in
   * `menu.push({ run: debounce(() => removeRide(id), 300) })`.
   */
  function isInKept(call: ts.CallExpression, env: Env): boolean {
    let isInObject = false
    for (let node: ts.Node = call; !ts.isStatement(node.parent) && !ts.isSourceFile(node.parent); node = node.parent) {
      const { parent } = node
      if (!isInObject && ts.isFunctionLike(parent)) {
        // `run: () => pRetry(…)` only calls the package when `run` runs.
        return false
      }
      isInObject ||= ts.isPropertyAssignment(parent)
      if (isInObject && ts.isCallExpression(parent) && parent.expression !== node && isOnlyKept(parent, unwrap(parent.expression), env)) {
        return true
      }
    }
    return false
  }

  /**
   * Whether other code can run the functions in the list that `push` and its like fill: it is no plain list, such as a queue of
   * the project, or it stands in an object, in an array that is given back or in the arguments of a call or of `new`, as in
   * `toast.promise(pAll(tasks))`, `new Listr(tasks)` and `return { tasks }`.
   */
  function isHandedOn(push: ts.CallExpression, env: Env): boolean {
    return waysOf(push, env).some((handed) => handed !== null)
  }

  /** How other code gets the list that `push` and its like fill, for each use of it. */
  function waysOf(push: ts.CallExpression, env: Env): Handed[] {
    const list = listFilledBy(push, env)
    if (!isPlainList(list, env)) {
      return ['taken']
    }
    const names = valuesPushed(push, env).flatMap((value) => keysIn(value))
    const methods = getsTask(push, env) ? [] : names.length > 0 ? names : null
    return usesWithCallbacks(list).map((use) => handedBy(use, env, { known: new Map(), methods }))
  }

  function valuesPushed(push: ts.CallExpression, env: Env): Value[] {
    return push.arguments.map((argument) => reader.evaluate(ts.isSpreadElement(argument) ? argument.expression : argument, env))
  }

  /** Whether a variable starts as a list, a map or a set, and not as a queue that runs what it gets. */
  function isPlainList(list: ts.VariableDeclaration | null, env: Env): list is ts.VariableDeclaration {
    return list?.initializer !== undefined && makesPlainList(list.initializer, env)
  }

  /** Whether a value is a new list, also one that a method of a list or a function of the project gives. */
  function makesPlainList(expression: ts.Expression, env: Env, steps = 0): boolean {
    const node = unwrap(expression)
    const areAll = (items: readonly ts.Expression[], inner: Env): boolean =>
      items.length > 0 && items.every((item) => makesPlainList(item, inner, steps + 1))
    if (steps > MAX_STEPS) {
      return false
    }
    if (ts.isAwaitExpression(node)) {
      return areAll([node.expression], env)
    }
    if (ts.isConditionalExpression(node)) {
      return areAll([node.whenTrue, node.whenFalse], env)
    }
    if (ts.isIdentifier(node)) {
      const made = variableOf(node, env)
      // Other code can also run what is in `const dialogs = []` of a file.
      return made?.initializer !== undefined && !ts.isSourceFile(functionAround(made)) && areAll([made.initializer], env)
    }
    if (/^(\[|(new )?(Weak)?(Map|Set|Array)\b)/.test(node.getText())) {
      return true
    }
    if (!ts.isCallExpression(node)) {
      return false
    }
    const callee = unwrap(node.expression)
    if (ts.isPropertyAccessExpression(callee) && GIVES_LIST.test(callee.name.text)) {
      return true
    }
    const called = calledBy(callee, env, false)
    return called.length > 0 && called.every((fn) => areAll(fn.node.body ? resultsIn(fn.node.body) : [], reader.callOf(fn, null)))
  }

  /** The same for the list that `push` and its like fill, but only when a call or `new` gets it here, and not the caller. */
  function isTaken(push: ts.CallExpression, env: Env): boolean {
    return waysOf(push, env).includes('taken')
  }

  /**
   * How other code gets a list that can run its functions: a call or `new` takes it, or it is given back in an object or array.
   * It can also have another name first, as in `const options = { items }`. `held` are the names of the properties in which the
   * value has the list, or null when they are not known. `seen` has what was found for each name, so two that use each other end.
   */
  function handedBy(use: ts.Node, env: Env, seen: Seen, held: Held = []): Handed {
    const { outer, isInArray, isInObject, names } = heldBy(use, held)
    if (isForState(outer, env)) {
      return null
    }
    const entry = entryOf(outer)
    if (entry && isGivenBack(entry)) {
      // Who calls `const jobOf = (name) => jobs.find((job) => job.name === name)` can run the job, but not when only the state
      // gets `order.map((name) => items.find((item) => item.name === name))`.
      const taker = passedOn(functionAround(entry)).parent
      const isListed = ts.isCallExpression(taker) && isListCall(taker.expression)
      return isListed && isForState(passedOn(taker), env) ? null : 'returned'
    }
    const { parent } = outer
    if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression !== outer) {
      // `console.log(tasks)`, `new Set(tasks)` and `others.push(...tasks)` run none of them, and `useMemo(make, [tasks])` only
      // compares the list. `groups.push({ tasks })` hands them on, unless only the state gets `groups`.
      const taker = unwrap(parent.expression)
      if (rootKind(taker, env) === 'global' || isDependency(outer)) {
        return null
      }
      if (onlyKeeps(taker, env)) {
        const isList = names !== null && names.length === 0
        return isList || isOnlyForState(filledBy(parent), env, seen, null) ? null : 'taken'
      }
      const called = ts.isCallExpression(parent) ? calledBy(taker, env, false) : []
      if (!ts.isCallExpression(parent) || called.length === 0) {
        return 'taken'
      }
      // `const showMenu = (items) => setMenu({ title: 'Rides', items })` only hands the list to the state.
      const inside = called.map((fn) => handedInside(fn, parent, outer, seen, names))
      if (inside.includes('taken') || !inside.includes('returned')) {
        return inside.includes('taken') ? 'taken' : null
      }
      let result: ts.Node = parent
      while (ts.isAwaitExpression(passedOn(result).parent)) {
        result = passedOn(result).parent
      }
      if (isForState(passedOn(result), env)) {
        // `setMenu(visible(items))`
        return null
      }
      // `for (const job of enabled(jobs)) await job.run()` runs them here.
      const isRun = runsItem(result, env, { seen: new Set(), known: new Map(), isTask: false })
      return isRun ? 'taken' : (handedBy(result, env, seen, null) ?? (isGivenBack(result) ? 'returned' : null))
    }
    if (ts.isVariableDeclaration(parent) && handedAs(parent, usesWithCallbacks(parent), env, seen, names) === 'taken') {
      // `const shown = items.filter(isVisible)` with `showContextMenu(shown)(event)`
      return 'taken'
    }
    const isAssigned = ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === outer
    const assigned = isAssigned ? variableOf(parent.left, env) : null
    if (assigned && handedAs(assigned, usesWithCallbacks(assigned), env, seen, names) === 'taken') {
      // `entries = entries.concat(items)` with `showContextMenu(entries)(event)`
      return 'taken'
    }
    if (isInObject) {
      // `const menu = { tasks }` with `setMenu(menu)`
      return ts.isVariableDeclaration(parent) && isOnlyForState(parent, env, seen, names) ? null : 'returned'
    }
    // `return [tasks, ids.length]`
    return isInArray && isGivenBack(outer) ? 'returned' : null
  }

  /** `handedBy` for all uses of a name. */
  function handedAs(name: ts.Node, uses: readonly ts.Node[], env: Env, seen: Seen, held: Held, of: HandedOf = handedBy): Handed {
    const known = seen.known.get(name)
    if (known !== undefined) {
      return known
    }
    seen.known.set(name, null)
    const found = firstOf(uses.map((use) => of(use, env, seen, held)))
    seen.known.set(name, found)
    return found
  }

  /** The same for the parameters of a function of the project that get the list in a call. */
  function handedInside(fn: FunctionValue, call: ts.CallExpression, argument: ts.Node, seen: Seen, held: Held): Handed {
    const { body, parameters } = fn.node
    const at = call.arguments.findIndex((item) => item === argument) + fn.bound.length
    const parameter = parameters[at] ?? parameters.find(({ dotDotDotToken }) => dotDotDotToken)
    if (!body || isServerAction(fn) || ts.isSpreadElement(argument)) {
      return 'taken'
    }
    const env = reader.callOf(fn, null)
    return parameter ? handedByName(parameter, [body], fn, env, seen, held) : null
  }

  /**
   * The same for the names that a parameter or a variable in such a function gives to the list, as in `({ items }) => …` and
   * `const { items } = options`. `code` is where they are used.
   */
  function handedByName(
    named: ts.ParameterDeclaration | ts.VariableDeclaration,
    code: readonly ts.Node[],
    fn: FunctionValue,
    env: Env,
    seen: Seen,
    held: Held
  ): Handed {
    const of: HandedOf = (use, _, known, names) => handedByUse(use, fn, env, known, names)
    const follow = (node: ts.Node, name: ts.Identifier, inner: Held): Handed => {
      const uses = code.flatMap((part) => usesIn(part, name.text)).filter((use) => use !== name)
      return handedAs(node, uses, env, seen, inner, of)
    }
    if (ts.isIdentifier(named.name)) {
      return follow(named, named.name, held)
    }
    if (ts.isArrayBindingPattern(named.name)) {
      return 'taken'
    }
    return firstOf(
      named.name.elements.map((element): Handed => {
        const property = (element.propertyName ?? element.name).getText()
        const isHeld = held === null || element.dotDotDotToken !== undefined || held.includes(property)
        if (!isHeld) {
          return null
        }
        const inner = element.dotDotDotToken ? held : (held?.filter((name) => name !== property) ?? null)
        return ts.isIdentifier(element.name) ? follow(element, element.name, inner) : 'taken'
      })
    )
  }

  /**
   * `handedBy` for one use of a parameter. What the function does with single entries, or in an element, is not followed, so
   * other code can run them then.
   */
  function handedByUse(use: ts.Node, fn: FunctionValue, env: Env, seen: Seen, held: Held): Handed {
    const { outer, names } = heldBy(use, held)
    const { parent } = outer
    if (isForState(outer, env)) {
      return null
    }
    if (ts.isJsxExpression(parent) || ts.isJsxSpreadAttribute(parent)) {
      let element: ts.Node = parent
      while (ts.isJsxAttributes(element.parent) || ts.isJsxOpeningLikeElement(element.parent) || isJsx(element.parent)) {
        element = element.parent
      }
      return isForState(passedOn(element), env) ? null : 'taken'
    }
    if (isGivenBack(outer)) {
      return functionAround(outer) === fn.node ? 'returned' : 'taken'
    }
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === outer) {
      // `menuRef.current = items` only keeps the list.
      return ts.isPropertyAccessExpression(parent.left) && parent.left.name.text === 'current' ? null : 'taken'
    }
    if (ts.isCallExpression(parent) && parent.expression !== outer && onlyKeeps(unwrap(parent.expression), env)) {
      // `chunks.push(list.slice(start, end))` with `return chunks`. Other code can run a list that stands outside of the helper.
      const filled = filledBy(parent)
      const of: HandedOf = (next, _, known, inner) => handedByUse(next, fn, env, known, inner)
      return filled && functionAround(filled) === fn.node ? handedAs(filled, usesWithCallbacks(filled), env, seen, names, of) : 'taken'
    }
    const scope = parent.parent?.parent?.parent
    if (ts.isVariableDeclaration(parent) && ts.isBlock(scope)) {
      // `const shown = items.filter(isVisible)` with `return shown`
      return handedByName(parent, scope.statements, fn, env, seen, names)
    }
    const mapped = mappedFrom(outer, seen.methods)
    // `items.map((item) => ({ ...item, icon }))` has the same functions.
    const made = mapped ? handedByUse(mapped, fn, env, seen, []) : null
    return made ?? (givesEntries(outer, env, seen) ? 'taken' : handedBy(use, env, seen, held))
  }

  /** Whether a loop or a callback hands single entries of a list to other code, as in `items.forEach((item) => menu.add(item))`. */
  function givesEntries(list: ts.Node, env: Env, seen: Seen): boolean {
    const { parent } = list
    const isGiven = (code: ts.Node, entries: readonly ts.BindingName[]): boolean =>
      entries.flatMap((entry) => namesWith(entry, seen.methods)).some((name) =>
        usesIn(code, name).some((use) => {
          // Also `menu.add(item.title, item.onClick)`, but `track(item.title)` hands no function on.
          const { outer } = heldBy(use, seen.methods)
          const call = outer.parent
          const isArgument = (ts.isCallExpression(call) || ts.isNewExpression(call)) && call.expression !== outer
          return isArgument && rootKind(unwrap(call.expression), env) !== 'global' && !isForState(outer, env)
        })
      )
    if (ts.isForOfStatement(parent) && parent.expression === list) {
      const { initializer } = parent
      return !ts.isVariableDeclarationList(initializer) || isGiven(parent.statement, initializer.declarations.map(({ name }) => name))
    }
    const call = parent.parent
    if (!ts.isPropertyAccessExpression(parent) || !ts.isCallExpression(call) || call.expression !== parent) {
      return false
    }
    const callback = call.arguments[0] ? unwrap(call.arguments[0]) : null
    if (!callback || !(isListCall(parent) || parent.name.text === 'forEach')) {
      return false
    }
    if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) {
      return true
    }
    return isGiven(callback.body, callback.parameters.map(({ name }) => name))
  }

  /**
   * Whether only the state or the console gets a value, as `menu` in `setMenu(menu)` and what the callback gives back in
   * `setMenu((menu) => ({ ...menu, items }))`.
   */
  function isForState(value: ts.Node, env: Env): boolean {
    const taker = isGivenBack(value) ? passedOn(functionAround(value)).parent : value.parent
    if (!ts.isCallExpression(taker) || taker.expression === value) {
      return false
    }
    const callee = unwrap(taker.expression)
    return isStateSetter(callee, env) || (taker === value.parent && /^console\./.test(callee.getText()))
  }

  /**
   * The same for all uses of a variable, without the calls of `push` and its like that fill it and without `groups.length`. A
   * function of the project can also hand it to the state.
   */
  function isOnlyForState(variable: ts.VariableDeclaration | null, env: Env, seen: Seen, held: Held): boolean {
    const isCount = ({ parent }: ts.Node): boolean => ts.isPropertyAccessExpression(parent) && /^(length|size)$/.test(parent.name.text)
    const uses = variable
      ? usesWithCallbacks(variable).filter((use) => filledBy(use.parent.parent) !== variable && !isCount(use))
      : []
    return (
      uses.length > 0 &&
      uses.every((use) => {
        const { outer } = aroundList(use)
        const isArgument = ts.isCallExpression(outer.parent) && outer.parent.expression !== outer
        return isForState(outer, env) || (isArgument && handedBy(use, env, seen, held) === null)
      })
    )
  }

  /** `filledBy`, also for a list that the file keeps outside of its functions. */
  function listFilledBy(push: ts.CallExpression, env: Env): ts.VariableDeclaration | null {
    const callee = unwrap(push.expression)
    const filled = filledBy(push) ?? (ts.isPropertyAccessExpression(callee) ? variableOf(unwrap(callee.expression), env) : null)
    return filled?.getSourceFile() === push.getSourceFile() ? filled : null
  }

  /**
   * How code waits for the functions that `push` and its like put into a list. In `returned entry`, the function gives the
   * list back, so whoever gets it can run them.
   */
  function waitOfTasks(push: ts.CallExpression, env: Env): Wait {
    const filled = listFilledBy(push, env)
    const uses = filled ? usesWithCallbacks(filled) : []
    const inCallbacks = uses.filter((use) => filled && functionAround(use) !== functionAround(filled))
    const [first] = push.arguments
    const found = waitOfRuns({ first, uses, inCallbacks, isTask: getsTask(push, env) }, env)
    return found === 'no' && filled && uses.some((use) => isForCaller(use, filled)) ? 'returned entry' : found
  }

  /**
   * Whether the function that has a list gives it back or one entry of it, as in `return jobs.sort(byOrder)` and
   * `return jobs.find((job) => job.name === name)`, also by another name. So whoever calls the function decides.
   */
  function isForCaller(use: ts.Node, filled: ts.VariableDeclaration, seen = new Set<ts.Node>()): boolean {
    const list = lastOf(use)
    const entry = entryOf(list)
    const value = passedOn(entry ?? list)
    if (ts.isVariableDeclaration(value.parent) && !seen.has(value.parent)) {
      seen.add(value.parent)
      return usesWithCallbacks(value.parent).some((next) => isForCaller(next, filled, seen))
    }
    if (!isGivenBack(value)) {
      return false
    }
    const around = functionAround(value)
    const taker = passedOn(around).parent
    // `return order.map((name) => jobs.find((job) => job.name === name))` gives back a list with the entries.
    const isInList = ts.isCallExpression(taker) && namesOf(taker.expression).at(-1) === 'map'
    return around === functionAround(filled) || (isInList && isForCaller(taker, filled, seen))
  }

  /**
   * How code waits for the result of a call to functions of the project. When one of them collects functions and gives the list
   * back, as in `await pAll(tasksFor(ids))`, the code here can run them. `runsKept` tells which ones it does, also when nobody
   * waits for what they give back. A package can also only sort a menu, as in `return sortBy(menuOf(ids), 'label')`, so for
   * objects it has the methods that the code calls.
   */
  function waitOfCalled(call: CallNode, called: readonly FunctionValue[], env: Env): { wait: Wait; runsKept: RunsKept } {
    const given = ts.isCallExpression(call) ? called.map(tasksGivenBy).filter((tasks) => tasks !== null) : []
    if (given.length > 0) {
      let list: ts.Node = call
      while (ts.isAwaitExpression(passedOn(list).parent)) {
        list = passedOn(list).parent
      }
      const { parent } = passedOn(list)
      const isEntry = given.every((tasks) => tasks.isEntry)
      // The search for an entry follows its name itself, without the functions that elements get.
      const named = ts.isVariableDeclaration(parent) && !isEntry ? usesWithCallbacks(parent) : []
      const inCallbacks = named.filter((use) => functionAround(use) !== functionAround(call))
      const runs = { first: list, uses: [list, ...named], inCallbacks, isEntry, isTask: given.some(({ isTask }) => isTask) }
      const found = waitOfRuns(runs, env)
      const starts = (method?: string): boolean => waitOfRuns({ ...runs, method, isStart: true }, env) !== 'no'
      const namesRun = (): string[] => [...new Set(given.flatMap(({ names }) => names))].filter((method) => starts(method))
      const keptRun = (): RunsKept => (runs.isTask ? starts() : namesRun())
      if (found === 'no') {
        // `pSettle(tasksFor(ids).map((task) => task()))` starts them, although nothing waits for what they give back.
        return { wait: waitOfResult(call, env), runsKept: keptRun() }
      }
      if (found === 'returned') {
        return { wait: 'returned tasks', runsKept: keptRun() }
      }
      if (isWaiting(found)) {
        if (waitOfRuns({ ...runs, skipsReturned: 'all' }, env) !== 'no') {
          // In `await runJobs(jobsFor(ids))`, a package can call each method. Else only the ones that the code calls run.
          const names = namesRun()
          const isOfPackage = isWaiting(waitOfRuns({ ...runs, method: ANY_METHOD }, env))
          return { wait: 'all', runsKept: runs.isTask || isOfPackage || names.length === 0 || names }
        }
        // Whoever gets `loadersFor(ids).map((load) => load())` decides whether it waits for the requests in it. For
        // `pSettle(loadersFor(ids).map((load) => load()))`, waiting for the result is enough.
        const isList = waitOfRuns({ ...runs, skipsReturned: 'lists' }, env) === 'no'
        return { wait: isList ? 'returned list' : 'returned tasks', runsKept: keptRun() }
      }
    }
    return { wait: waitOfResult(call, env), runsKept: false }
  }

  /** What a function collects with `push` and gives back. Null when that has no functions. */
  function tasksGivenBy(fn: FunctionValue): Given | null {
    const known = tasksGiven.get(fn.node)
    if (known !== undefined) {
      return known
    }
    // A function that calls itself ends here.
    tasksGiven.set(fn.node, null)
    const env = reader.callOf(fn, null)
    const pushes = (fn.node.body ? resultsIn(fn.node.body) : []).flatMap((result) => {
      // `return jobs.sort(byOrder)` gives back `jobs`.
      const lists = new Map(listsGivenBy(result, env).map(({ list, isEntry }) => [list, isEntry]))
      return [...lists].flatMap(([list, isEntry]) => {
        const calls = usesWithCallbacks(list).map((use) => use.parent.parent)
        return calls
          .filter(ts.isCallExpression)
          .filter((call) => filledBy(call) === list)
          .map((push) => ({ push, isEntry }))
      })
    })
    const holding = pushes.filter(({ push }) => valuesPushed(push, env).some((value) => holdsTasks(value)))
    const found =
      holding.length === 0
        ? null
        : {
            isTask: holding.some(({ push }) => getsTask(push, env)),
            isEntry: holding.every(({ isEntry }) => isEntry),
            names: holding.flatMap(({ push }) => valuesPushed(push, env)).flatMap((value) => keysIn(value))
          }
    tasksGiven.set(fn.node, found)
    return found
  }

  /** The other way round for `isForCaller`: the lists that a result comes from. With `isEntry`, it is one entry of the list. */
  function listsGivenBy(result: ts.Expression, env: Env, steps = 0): Array<{ list: ts.VariableDeclaration; isEntry: boolean }> {
    const node = unwrap(result)
    const allOf = (items: readonly ts.Expression[]): ReturnType<typeof listsGivenBy> =>
      items.flatMap((item) => listsGivenBy(item, env, steps + 1))
    if (steps > MAX_STEPS) {
      return []
    }
    if (ts.isAwaitExpression(node)) {
      return allOf([node.expression])
    }
    if (ts.isConditionalExpression(node)) {
      return allOf([node.whenTrue, node.whenFalse])
    }
    if (ts.isBinaryExpression(node) && isChoice(node)) {
      return allOf([node.left, node.right])
    }
    const callee = ts.isCallExpression(node) ? unwrap(node.expression) : null
    const receiver = ts.isElementAccessExpression(node) ? node.expression : callee && ts.isPropertyAccessExpression(callee) ? callee.expression : null
    if (receiver && entryOf(passedOn(receiver)) === node) {
      return allOf([receiver]).map(({ list }) => ({ list, isEntry: true }))
    }
    if (ts.isCallExpression(node) && callee && namesOf(callee).at(-1) === 'map') {
      const callback = node.arguments[0] ? unwrap(node.arguments[0]) : null
      const isWritten = callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
      const inner = isWritten ? allOf(resultsIn(callback.body)) : []
      return inner.filter(({ isEntry }) => isEntry).map(({ list }) => ({ list, isEntry: false }))
    }
    return startsOf(node).flatMap((start) => {
      const list = variableOf(start, env)
      // `const sorted = jobs.sort(byOrder)` with `return sorted`
      return list ? [{ list, isEntry: false }, ...(list.initializer ? allOf([list.initializer]) : [])] : []
    })
  }

  /**
   * How code waits for the functions in a list. They only run when a loop runs them, or a package or a function of the project
   * that gets the list, also when nobody waits for that. `first` is what goes into the list, or the list itself.
   */
  function waitOfRuns(
    {
      first,
      uses,
      inCallbacks,
      isEntry = false,
      isTask,
      method,
      isStart,
      skipsReturned
    }: {
      first?: ts.Node
      uses: readonly ts.Node[]
      inCallbacks: readonly ts.Node[]
      isEntry?: boolean
    } & Omit<Search, 'seen' | 'known'>,
    env: Env
  ): Wait {
    const runs = (list: ts.Node): boolean =>
      (isEntry ? runsItem : runsEntry)(list, env, { seen: new Set(), known: new Map(), isTask, method, isStart, skipsReturned })
    if (uses.some(runs)) {
      return 'waited'
    }
    let found: Wait = 'no'
    const take = (taker: ts.CallExpression | null, lists: ReadonlySet<ts.Node>, isInside: boolean): void => {
      const canRun = taker !== null && canRunList(taker, lists, isEntry, { isTask, method, isStart }, env)
      if (!taker || !(canRun || isTask || method !== undefined)) {
        return
      }
      // Nothing shows which method a package calls, but `chunk(jobs, 5).map((batch) => batch.map((job) => job.run()))` does.
      const outer = outermostCall(taker)
      const named = passedOn(outer).parent
      const results = [outer, ...(ts.isVariableDeclaration(named) ? usesOf(named) : [])]
      if (results.some(runs)) {
        // `for (const batch of chunk(tasks, 5)) await Promise.all(batch.map((task) => task()))`, also with a `chunk` of the
        // project, which only cuts the list.
        found = strongest(found, 'waited')
      } else if (canRun) {
        // What a callback such as the one of `startTransition` gives back says nothing about the function around it.
        found = strongest(found, isResultUsed(outer) && !isInside ? waitOf(outer) : 'waited')
      }
    }
    for (const list of first ? [first, ...inCallbacks] : []) {
      takersOf(list, (name) => variableOf(name, env)).forEach((lists, taker) => take(taker, lists, list !== first))
    }
    for (const use of uses) {
      inObjects(use).forEach(({ call, argument }) => take(call, new Set([argument]), inCallbacks.includes(use)))
    }
    return found
  }

  /**
   * Whether a call runs the functions in a list that it gets, or with `isEntry` the one entry. Nothing shows which `method` of
   * the entries a package calls.
   */
  function canRunList(
    taker: ts.CallExpression,
    lists: ReadonlySet<ts.Node>,
    isEntry: boolean,
    { isTask, method, isStart }: Pick<Search, 'isTask' | 'method' | 'isStart'>,
    env: Env
  ): boolean {
    const callee = unwrap(taker.expression)
    if (WAITS_FOR_ALL.test(callee.getText()) || isCollecting(callee) || isStateSetter(callee, env) || keepsEntries(taker)) {
      return false
    }
    const isOfProject = calledBy(callee, env, false).length > 0
    // A package can also run a list of jobs, as in `await runJobs(jobs)`. Whether the code waits for it tells more.
    const search: Search = { seen: new Set(), known: new Map(), isTask: isTask || (!isOfProject && !method), method, isStart }
    return (
      runsGiven(taker, (argument) => lists.has(argument), isEntry, env, search) ||
      (isOfProject && method === undefined && canWaitForList(taker, lists, env))
    )
  }

  /** Whether `push` and its like get a function, as `removal(id)` gives, and no object such as a column or a job. */
  function getsTask(push: ts.CallExpression, env: Env): boolean {
    const last = push.arguments.at(-1)
    const isObject = (value: Value): boolean => optionsOf(value).every(({ is }) => is === 'object')
    if (!last || !ts.isSpreadElement(last)) {
      return !last || !isObject(reader.evaluate(last, env))
    }
    // `columns.push(...fields.map((field) => ({ cell: … })))`
    const entries = entriesIn(reader.evaluate(last.expression, env))
    return entries.length === 0 || !entries.every(isObject)
  }

  /** What stands in a list, also in one that a callback makes, as in `fields.map((field) => ({ cell: … }))`. */
  function entriesIn(value: Value): readonly Value[] {
    return value.is === 'list' ? value.items : value.is === 'unknown' ? value.holds.map((fn) => reader.resultOf(fn, null)) : []
  }

  /**
   * The names of the functions in an object or in a list of objects, or only the ones of `fn`. A callback that makes the
   * objects has the names of all.
   */
  function keysIn(value: Value, fn?: FunctionValue): string[] {
    const props = [value, ...entriesIn(value)].flatMap(optionsOf).flatMap((option) => (option.is === 'object' ? [...option.props] : []))
    const all = props.filter(([, item]) => functionsIn(item).length > 0)
    const own = all.filter(([, item]) => functionsIn(item).some(({ node }) => node === fn?.node))
    return (own.length > 0 ? own : all).map(([name]) => name)
  }

  /**
   * Whether code runs an entry of a list, or a method of it: `for (const task of tasks) await task()`, `tasks.shift()()`,
   * `jobs.map((job) => job.run())` and `tasks.map((task) => limit(task))`.
   */
  function runsEntry(list: ts.Node, env: Env, search: Search): boolean {
    const node = lastOf(list)
    const { parent } = node
    if (ts.isForOfStatement(parent) && parent.expression === node && ts.isVariableDeclarationList(parent.initializer)) {
      const names = parent.initializer.declarations.flatMap(({ name }) => namesIn(name))
      return runsNames(parent.statement, names, true, env, search)
    }
    const named = node === list ? null : namedBy(node)
    if (named && !search.seen.has(parent)) {
      // `const batch = tasks.slice(0, 5)`
      search.seen.add(parent)
      return runsNames(named.code, named.names, false, env, search)
    }
    if (ts.isElementAccessExpression(parent) && parent.expression === node) {
      return runsItem(parent, env, search)
    }
    if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node || !ts.isCallExpression(parent.parent)) {
      return false
    }
    const call = parent.parent
    if (call.expression === parent && /^(shift|pop|at|get)$/.test(parent.name.text)) {
      return runsItem(call, env, search)
    }
    if (call.expression === parent && /^(find|findLast)$/.test(parent.name.text) && runsItem(call, env, search)) {
      // `jobs.find((job) => job.name === name)?.run()`. Its callback can run the entries too.
      return true
    }
    const [first] = call.arguments
    if (!first || (!isListCall(parent) && parent.name.text !== 'forEach')) {
      return false
    }
    const callback = unwrap(first)
    if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
      const names = callback.parameters.flatMap(({ name }) => namesIn(name))
      return runsNames(callback.body, names, true, env, search)
    }
    // `jobs.forEach(runJob)`
    const given = calledBy(callback, env, false).map((fn) => {
      const parameter = fn.node.parameters[fn.bound.length]
      return { fn, names: new Set(parameter ? namesIn(parameter.name) : []) }
    })
    const canRun = !['global', null].includes(rootKind(callback, env)) && !isCallback(callback, env)
    return given.length > 0
      ? runsForCall(given, true, search, () => isOnlyListed(call, false, env, search.skipsReturned, new Set()))
      : canRun && search.isTask && /^(map|flatMap|forEach)$/.test(parent.name.text)
  }

  /** Whether code runs one function of a list, or a method of it, also by another name or in a function that gets it. */
  function runsItem(item: ts.Node, env: Env, search: Search): boolean {
    const entry = passedOn(item)
    const { parent } = entry
    const isMethod = ts.isPropertyAccessExpression(parent) && parent.expression === entry
    if ((isMethod && (isListCall(parent) || parent.name.text === 'forEach' || listBehind(entry))) || ts.isForOfStatement(parent)) {
      // `batch.map((task) => task())` of `for (const batch of chunk(tasks, 5))`
      return runsEntry(entry, env, search)
    }
    const called = isMethod ? parent : entry
    if (ts.isCallExpression(called.parent) && called.parent.expression === called) {
      // `run()` of `({ run }) => run()` has the name of the method too.
      const name = isMethod ? parent.name.text : ts.isIdentifier(entry) ? propertyBehind(entry) : entry.getText()
      const isMeant = search.method === undefined || search.method === name
      return isMeant && (search.isStart || !isOnlyValue(called.parent, env, search.skipsReturned))
    }
    const named = namedBy(entry)
    if (named && !search.seen.has(parent)) {
      // `const task = tasks.shift()` and `while ((task = tasks.shift()))`
      search.seen.add(parent)
      return runsNames(named.code, named.names, true, env, search)
    }
    return ts.isCallExpression(parent) && runsGiven(parent, (argument) => argument === entry, true, env, search)
  }

  /**
   * Whether code only works at once with what an entry of a list gives back, as in `filters.every((matches) => matches(ride))`
   * and `columns.map((column) => column.cell(ride))`. So the entry is no request. `skipsReturned` is the one of a search,
   * and `asked` has the functions whose calls are already asked, so one that calls itself ends.
   */
  function isOnlyValue(call: ts.CallExpression, env: Env, skipsReturned?: Skips, asked = new Set<ts.Node>()): boolean {
    const wait = waitOfResult(call, env)
    if (wait !== 'no' && !isWaiting(wait)) {
      return isOnlyGivenBack(call, wait, env, skipsReturned, asked)
    }
    if (wait !== 'no' || !isResultUsed(call)) {
      return false
    }
    const argument = passedOn(call)
    const taker = argument.parent
    if (!ts.isCallExpression(taker) || taker.expression === argument) {
      return true
    }
    // `await withTimeout(task(), 500)` waits for it, and `cells.push(column.cell(ride))` does not.
    const callee = unwrap(taker.expression)
    return onlyKeeps(callee, env) || isStateSetter(callee, env) || rootKind(callee, env) === 'global' || isOnlyValue(taker, env, skipsReturned, asked)
  }

  /** The same for an entry whose result a function gives back, alone or in a list. What gets that from the function tells. */
  function isOnlyGivenBack(
    call: ts.CallExpression,
    wait: Wait,
    env: Env,
    skipsReturned: Skips | undefined,
    asked: Set<ts.Node>
  ): boolean {
    const { parent } = passedOn(call)
    const filled = filledBy(ts.isSpreadElement(parent) ? parent.parent : parent)
    const owner = functionAround(filled ?? call)
    const isInList = wait !== 'returned'
    if (isInList && owner === env.node) {
      // `cells.push(column.cell(ride))` with `return cells`
      return skipsReturned !== undefined
    }
    if (!isInList && filled) {
      // `cells.push(column.cell(ride))` with `return compact(cells)`
      return isOnlyPassedOn(call, env, skipsReturned, asked)
    }
    const results = owner === env.node ? [] : resultsOfInner(owner, env)
    if (results.length > 0) {
      if (asked.has(owner)) {
        return true
      }
      asked.add(owner)
      return results.every((result) => isOnlyValue(result, env, skipsReturned, asked))
    }
    // `Promise.all(tasks.map((task) => task()))` waits for what the callback gives back.
    const list = passedOn(owner).parent
    if (!ts.isCallExpression(list) || !isListCall(list.expression)) {
      // `return column.cell(ride)`: whoever waits for the function waits for the entry.
      return owner === env.node && skipsReturned === 'all'
    }
    return isOnlyListed(list, isInList, env, skipsReturned, asked)
  }

  /** The same for what the callback of a list gives back. With `isInList`, that is a list with the result in it. */
  function isOnlyListed(
    list: ts.CallExpression,
    isInList: boolean,
    env: Env,
    skipsReturned: Skips | undefined,
    asked: Set<ts.Node>
  ): boolean {
    if (!isListCall(list.expression) || !isResultUsed(list)) {
      return false
    }
    const name = namesOf(list.expression).at(-1) ?? ''
    const entries = waitOfEntries(name, list)
    if (entries === 'returned list' || (entries === 'returned entry' && !isInList)) {
      // In `rides.map((ride) => columns.map((column) => column.cell(ride)))`, the list around it tells.
      return functionAround(list) === env.node ? skipsReturned !== undefined : isOnlyValue(list, env, skipsReturned, asked)
    }
    if (isInList && /^(map|from)$/.test(name)) {
      // Nobody waits for what stands in the pairs of `columns.map((column) => [column.id, column.cell(ride)])`. Only `flat`
      // brings it into a list that `Promise.all` waits for.
      return entries !== 'all'
    }
    // `await pSettle(tasks.map((task) => task()))`
    return entries === 'no' && isOnlyPassedOn(list, env, skipsReturned, asked)
  }

  /**
   * The calls that give what a function inside another one gives back: each call of a named function, as `cellsFor(ride)`, and
   * `useMemo` around its callback. Empty when other code can get the function too, so its results are not known.
   */
  function resultsOfInner(fn: ts.Node, env: Env): ts.CallExpression[] {
    let holder = ts.isFunctionDeclaration(fn) ? fn : passedOn(fn).parent
    if (ts.isCallExpression(holder) && isOfReact(unwrap(holder.expression), 'useCallback', env)) {
      // `useCallback` gives back the function that it gets.
      holder = passedOn(holder).parent
    }
    if (ts.isCallExpression(holder)) {
      return isOfReact(unwrap(holder.expression), 'useMemo', env) ? [holder] : []
    }
    if (!ts.isFunctionDeclaration(holder) && !ts.isVariableDeclaration(holder)) {
      return []
    }
    // `cellsFor` in `useMemo(() => rides.map(cellsFor), [cellsFor])` is only compared the second time.
    const uses = usesWithCallbacks(holder, true).filter((use) => !isDependency(passedOn(use).parent))
    const calls = uses.map((use) => {
      const given = passedOn(use)
      const { parent } = given
      if (!ts.isCallExpression(parent)) {
        return null
      }
      // `rides.map(cellsFor)` gives the results in a list. A package runs the function itself, as in `useSWR('rides', load)`.
      const callee = unwrap(parent.expression)
      return parent.expression === given || isListCall(callee) || isOfReact(callee, 'useMemo', env) ? parent : null
    })
    const known = calls.filter((call) => call !== null)
    return known.length === calls.length ? known : []
  }

  /**
   * Whether nothing waits for the entries of a list in the calls that get it. When a function gives back what such a call
   * gives, as in `(ride) => compact(columns.map((column) => column.cell(ride)))`, what gets that tells.
   */
  function isOnlyPassedOn(list: ts.Node, env: Env, skipsReturned: Skips | undefined, asked: Set<ts.Node>): boolean {
    return [...takersOf(list, (name) => variableOf(name, env))].every(([taker, lists]) => {
      const callee = taker ? unwrap(taker.expression) : null
      if (!taker || !callee || isCollecting(callee) || isStateSetter(callee, env)) {
        return true
      }
      const wait = waitOfTaker(taker, lists, env)
      if (wait === 'no' || isWaiting(wait)) {
        return wait === 'no'
      }
      // For `rows.push(compact(cells))` with `return rows`, the list tells.
      return wait === 'returned' && functionAround(taker) === env.node
        ? skipsReturned === 'all'
        : isOnlyValue(outermostCall(taker), env, skipsReturned, asked)
    })
  }

  /** Whether code runs what some names stand for: one function or job with `isItem`, else a list of them. */
  function runsNames(code: ts.Node, names: readonly string[], isItem: boolean, env: Env, search: Search): boolean {
    return contains(
      code,
      (node) => {
        if (!ts.isIdentifier(node) || !names.includes(node.text) || isInHandler(node, code)) {
          return false
        }
        if (isItem) {
          return runsItem(node, env, search)
        }
        // `options.tasks` of a function that gets its list in an object.
        const lists = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node ? [node, node.parent] : [node]
        return lists.some((list) => {
          const argument = ts.isSpreadElement(list.parent) ? list.parent : passedOn(list)
          const taker = argument.parent
          return (
            runsEntry(list, env, search) ||
            (ts.isCallExpression(taker) && runsGiven(taker, (item) => item === argument, false, env, search)) ||
            inObjects(list).some(({ call, argument: object }) => runsGiven(call, (item) => item === object, false, env, search))
          )
        })
      },
      true
    )
  }

  /** Whether a call runs the function, or the functions in the list, that it gets. */
  function runsGiven(
    call: ts.CallExpression,
    isMeant: (argument: ts.Expression) => boolean,
    isItem: boolean,
    env: Env,
    search: Search
  ): boolean {
    const callee = unwrap(call.expression)
    if (!call.arguments.some(isMeant) || onlyKeeps(callee, env) || isStateSetter(callee, env)) {
      return false
    }
    const called = calledBy(callee, env, false)
    if (called.length > 0) {
      const given = called.map((fn) => ({ fn, names: namesGiven(fn, call, isMeant) }))
      return runsForCall(given, isItem, search, () => isOnlyValue(call, env, search.skipsReturned))
    }
    const name = namesOf(callee).at(-1) ?? ''
    if (isItem && ONLY_ASKS.test(name)) {
      // `rides.filter(matches)` only works with what the function gives back.
      return false
    }
    if (rootKind(callee, env) === 'global') {
      // `setTimeout(task)` runs it, and `console.log(task)` does not.
      return isItem && RUNS_FOR_EFFECT.test(name)
    }
    // `limit` in `limit(task)` can be a parameter, but `onSelect(item)` gets data. `merge({}, column)` only copies an object.
    return search.isTask && (isItem ? !/^(on[A-Z]|mutate)/.test(name) : !isCallback(callee, env))
  }

  /**
   * `runsInside` for a call. What a function only gives back belongs to the call, as in `await settle(batch)`: with `isValue`,
   * the code there only works with it, so it only counts when the function runs something else too.
   */
  function runsForCall(
    fns: ReadonlyArray<{ fn: FunctionValue; names: ReadonlySet<string> }>,
    isItem: boolean,
    search: Search,
    isValue: () => boolean
  ): boolean {
    return (
      runsInside(fns, isItem, { ...search, skipsReturned: undefined }) &&
      (search.isStart || !isValue() || runsInside(fns, isItem, { ...search, skipsReturned: 'all' }))
    )
  }

  /** Whether one of the functions of the project runs what its parameters with the given names get. */
  function runsInside(
    fns: ReadonlyArray<{ fn: FunctionValue; names: ReadonlySet<string> }>,
    isItem: boolean,
    search: Search
  ): boolean {
    return fns.some(({ fn, names }) => {
      const { body } = fn.node
      const key = `${reader.idOf(fn.node)} ${[...names].join()} ${isItem} ${search.skipsReturned}`
      const known = search.known.get(key)
      if (known !== undefined) {
        return known
      }
      if (!body || names.size === 0 || search.known.size > MAX_REACHED || isServerAction(fn)) {
        return false
      }
      search.known.set(key, false)
      const isRun = runsNames(body, [...names], isItem, reader.callOf(fn, null), { ...search, seen: new Set() })
      search.known.set(key, isRun)
      return isRun
    })
  }

  /** How code waits for the entries of a list through a call that gets it. `lists` are the arguments that are the list. */
  function waitOfTaker(taker: ts.CallExpression, lists: ReadonlySet<ts.Node>, env: Env): Wait {
    const wait = waitOf(outermostCall(taker))
    // `Promise.all(compact(requests))` waits for the entries that `compact` gives back.
    return wait === 'all' || (wait !== 'no' && canWaitForList(taker, lists, env)) ? wait : 'no'
  }

  /**
   * Whether a call can wait for the entries of a list that it gets. Of the globals, only `Promise.all` and its like do. A
   * function of the project can when its code waits for what it gets, which `(days) => days.toSorted()` does not.
   */
  function canWaitForList(taker: ts.CallExpression, lists: ReadonlySet<ts.Node>, env: Env): boolean {
    const callee = unwrap(taker.expression)
    if (WAITS_FOR_ALL.test(callee.getText())) {
      return true
    }
    const called = calledBy(callee, env, false)
    return called.length > 0
      ? waitsInside(called.map((fn) => ({ fn, names: namesGiven(fn, taker, (argument) => lists.has(argument)) })))
      : canGetRequests(taker, (argument) => lists.has(argument), env)
  }

  /**
   * Whether a package can get requests here, as in `pSettle(requests)` and `client.run(queries)`. `axios.post(url, days)`,
   * `db.insert(days)` and `query.in('day', days)` get data.
   */
  function canGetRequests(call: ts.CallExpression, isMeant: (argument: ts.Expression) => boolean, env: Env): boolean {
    const callee = unwrap(call.expression)
    const [first] = call.arguments
    return (
      first !== undefined &&
      isMeant(first) &&
      rootKind(callee, env) !== 'global' &&
      !isCallback(callee, env) &&
      !methodsIn(callee).some((name) => CHANGES.test(name))
    )
  }

  /**
   * Whether a call runs a callback that the code gets, as `onSave(days)`, `props.onSave(days)` and `mutateAsync(days)` of a hook.
   * Such a callback gets data and no requests, but a client can get queries, as in `client.run(queries)`.
   */
  function isCallback(callee: ts.Expression, env: Env): boolean {
    const isNamed = ts.isIdentifier(callee) || /^(on[A-Z]|mutate)/.test(namesOf(callee).at(-1) ?? '')
    return isNamed && isHandedIn(callee, env)
  }

  /** The names that a function has for some arguments of a call. */
  function namesGiven(fn: FunctionValue, call: ts.CallExpression, isMeant: (argument: ts.Expression) => boolean): ReadonlySet<string> {
    const names = new Set<string>()
    for (const [index, argument] of call.arguments.entries()) {
      if (!isMeant(argument)) {
        continue
      }
      const at = index + fn.bound.length
      // `...requests` can fill every parameter from its place on.
      fn.node.parameters
        .filter((parameter, place) => place === at || (place < at ? parameter.dotDotDotToken : ts.isSpreadElement(argument)))
        .forEach(({ name }) => namesIn(name).forEach((text) => names.add(text)))
    }
    return names
  }

  /**
   * Whether one of the functions waits for the parameters with the given names, also in a function of the project that gets
   * them from it. A server action gets data and no requests.
   */
  function waitsInside(fns: ReadonlyArray<{ fn: FunctionValue; names: ReadonlySet<string> }>): boolean {
    const seen = new Set<string>()
    const open = [...fns]
    for (let next = open.pop(); next && seen.size < MAX_REACHED; next = open.pop()) {
      const { fn, names } = next
      const { body } = fn.node
      const key = `${reader.idOf(fn.node)} ${[...names].join()}`
      if (!body || names.size === 0 || seen.has(key) || isServerAction(fn)) {
        continue
      }
      seen.add(key)
      const env = reader.callOf(fn, null)
      const input: Input = { env, names }
      const isFound = contains(
        body,
        (node) => {
          if (ts.isCallExpression(node)) {
            calledBy(unwrap(node.expression), env, false).forEach((inner) =>
              open.push({ fn: inner, names: namesGiven(inner, node, (argument) => hasInput(argument, env, input)) })
            )
          }
          return waitsForInput(node, env, input)
        },
        true
      )
      if (isFound) {
        return true
      }
    }
    return false
  }

  /** Whether an argument is what the function around it gets, also in an object as in `settle({ requests })`. */
  function hasInput(argument: ts.Expression, env: Env, input: Input): boolean {
    const node = unwrap(argument)
    return ts.isObjectLiteralExpression(node)
      ? node.properties.some((property) =>
          ts.isPropertyAssignment(property)
            ? isOfInput(property.initializer, env, input, true)
            : ts.isShorthandPropertyAssignment(property) && isOfInput(property.name, env, input, true)
        )
      : isOfInput(node, env, input, true)
  }

  /**
   * Whether code waits here for something that the function around it gets, as `await request`, `Promise.all(requests)`,
   * `prisma.$transaction(queries)` and `request.catch(report)` do. `await import('papaparse')` does not.
   */
  function waitsForInput(node: ts.Node, env: Env, input: Input): boolean {
    if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier)) {
      return isOfInput(node.expression, env, input, false)
    }
    if (!ts.isCallExpression(node)) {
      return false
    }
    const callee = unwrap(node.expression)
    // `(requests) => pSettle(requests)`: whoever waits for the function waits for the package. What a callback in the function
    // gives back, as in `days.map((day) => format(day))`, is no result of the function.
    const isOfFunction = functionAround(node) === env.node && (waitOf(node) === 'returned' || isGivenBack(node))
    const isOfPackage = isOfFunction && outsideOf(callee, env) !== null && calledBy(callee, env, false).length === 0
    const text = callee.getText()
    const isMeant = (argument: ts.Expression): boolean => isOfInput(argument, env, input, true)
    if (WAITS_FOR_ALL.test(text) || RUNS_QUERIES.test(text)) {
      return node.arguments.some(isMeant)
    }
    if (isOfPackage && canGetRequests(node, isMeant, env)) {
      return true
    }
    // Also `pSettle(requests).then(…)`, which starts with a package too.
    return (
      ts.isPropertyAccessExpression(callee) &&
      /^(then|catch|finally)$/.test(callee.name.text) &&
      isOfInput(callee.expression, env, input, false)
    )
  }

  /**
   * Whether a value comes from the given parameters, or is an entry that a loop or a callback gets. With `isList`, code waits
   * for the entries of the value, so a function of the project can hand them on, as in `Promise.all(compact(requests))`. Else
   * that function has to wait itself.
   */
  function isOfInput(expression: ts.Expression, env: Env, input: Input, isList: boolean, steps = 0): boolean {
    const node = unwrap(expression)
    const isAny = (items: readonly ts.Expression[], inList: boolean): boolean =>
      items.some((item) => isOfInput(item, env, input, inList, steps + 1))
    if (steps > MAX_STEPS) {
      return false
    }
    if (ts.isIdentifier(node)) {
      const source = reader.sourceOf(node, env)
      if (source.is === 'constant') {
        return isOfInput(source.node, source.env, input, isList, steps + 1)
      }
      return source.is === 'parameter'
        ? source.env === input.env && input.names.has(node.text)
        : source.is === 'other' || source.is === 'changing'
    }
    if (ts.isArrayLiteralExpression(node)) {
      // `const batch = []` gets its entries later on.
      return node.elements.length === 0 || node.elements.some((item) => isAny([item], ts.isSpreadElement(item)))
    }
    if (ts.isConditionalExpression(node)) {
      return isAny([node.whenTrue, node.whenFalse], isList)
    }
    if (ts.isBinaryExpression(node)) {
      return isChoice(node) && isAny([node.left, node.right], isList)
    }
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node) ||
      ts.isAwaitExpression(node) ||
      ts.isSpreadElement(node)
    ) {
      return isAny([node.expression], isList)
    }
    if (!ts.isCallExpression(node)) {
      // The values in a query such as sql`insert …` are no promises.
      return false
    }
    const callee = unwrap(node.expression)
    if (isAny([ts.isPropertyAccessExpression(callee) ? callee.expression : callee], isList)) {
      // `requests.slice(0, 5)`. `task()` and `tasks[index]()` run an entry of the list.
      return true
    }
    if (calledBy(callee, env, false).length > 0) {
      return isList && isAny(node.arguments, isList)
    }
    return /^(Array\.from|Promise\.\w+)$/.test(callee.getText())
      ? isAny(node.arguments, isList)
      : canGetRequests(node, (argument) => isAny([argument], isList), env)
  }

  /** The variable that a name stands for, also when it can get another value. */
  function variableOf(name: ts.Expression, env: Env): ts.VariableDeclaration | null {
    const parent = ts.isIdentifier(name) ? reader.initializerOf(name, env, true)?.node.parent : undefined
    return parent && ts.isVariableDeclaration(parent) ? parent : null
  }

  /**
   * How code waits for what the functions give back that a call gets. In `startTransition(() => removeRide(1))`, they run for
   * what they do. `groupBy(rides, dayOf)` gives a value at once, so they only count when the code waits for that.
   */
  function waitOfHanded(call: ts.CallExpression, callee: ts.Expression, env: Env): Wait {
    if (isListCall(callee)) {
      return waitOfEntries(namesOf(callee).at(-1) ?? '', call)
    }
    if (isStateSetter(callee, env)) {
      return 'no'
    }
    const kept = onlyKeeps(callee, env) ? listFilledBy(call, env) : null
    if (kept && !contains(functionAround(kept), (node) => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node), true)) {
      // An element that gets the list can run its functions too, and `waitOfTasks` does not look at elements.
      return waitOfTasks(call, env)
    }
    return runsOf(call, callee, env) !== null ? 'waited' : waitOfResult(outermostCall(call), env)
  }

  /** Why the functions that a call gets count as waited for, when it is not because the code waits for the call. */
  function runsOf(call: ts.CallExpression, callee: ts.Expression, env: Env): Runs {
    const name = namesOf(callee).at(-1) ?? ''
    if (isListCall(callee) || isStateSetter(callee, env)) {
      return null
    }
    if (/^(then|catch|finally)$/.test(name)) {
      // Nothing gets what the callback of `finally` gives back.
      if (name !== 'finally' && isGivenOn(call, env)) {
        return 'then'
      }
      let end: ts.Node = call
      for (let next = nextInChain(end); next; next = nextInChain(end)) {
        end = next.call
      }
      return !isResultUsed(call) ? 'unused then' : isGivenBack(end) || waitOf(end) === 'returned' ? 'returned then' : 'then'
    }
    const outer = outermostCall(call)
    // In `await db.transaction((tx) => tx.insert(…))`, the code waits for what the callback gives back.
    return RUNS_FOR_EFFECT.test(name) || (!isResultUsed(outer) && waitOf(outer) === 'no') ? 'effect' : null
  }

  /**
   * Whether the next `then` gets the result of a promise, as `setKey` in `ready.then(() => axios.get(url)).then(setKey)`.
   * `catch` and `finally` pass it on.
   */
  function isGivenOn(promise: ts.CallExpression, env: Env): boolean {
    for (let next = nextInChain(promise); next; next = nextInChain(next.call)) {
      const [callback] = next.call.arguments
      if (next.name === 'then' && callback) {
        const options = optionsOf(reader.evaluate(callback, env))
        return !options.every((option) => option.is === 'function' && option.node.parameters.length === 0)
      }
    }
    return false
  }

  /**
   * Whether a value comes from a list that is already made, so nothing runs the callback of the list again. It can be
   * `days`, `days[0]` or `days.join(', ')` of `const days = dates.map(formatDate)`, also when the list comes from `useMemo`, a
   * function of the project or a spread.
   */
  function isMade(expression: ts.Expression, env: Env, steps = 0): boolean {
    const node = unwrap(expression)
    if (steps > MAX_STEPS) {
      return false
    }
    if (ts.isIdentifier(node)) {
      const source = reader.sourceOf(node, env)
      return source.is === 'constant' && source.path.length === 0 && isMade(source.node, source.env, steps + 1)
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      return isMade(node.expression, env, steps + 1)
    }
    if (ts.isArrayLiteralExpression(node)) {
      // Every function in it has to come from a list that is spread.
      return (
        node.elements.some(ts.isSpreadElement) &&
        node.elements.every((item) =>
          ts.isSpreadElement(item)
            ? isMade(item.expression, env, steps + 1) || functionsIn(reader.evaluate(item.expression, env)).length === 0
            : functionsIn(reader.evaluate(item, env)).length === 0
        )
      )
    }
    /** `[]` in `dates?.map(formatDate) ?? []` holds no function, so it does not count. */
    const areMade = (items: readonly ts.Expression[], inner: Env): boolean => {
      const holding = items.filter((item) => functionsIn(reader.evaluate(item, inner)).length > 0)
      return holding.length > 0 && holding.every((item) => isMade(item, inner, steps + 1))
    }
    const areMadeWithoutTasks = (items: readonly ts.Expression[]): boolean =>
      !items.some((item) => holdsTasks(reader.evaluate(item, env))) && areMade(items, env)
    if (ts.isObjectLiteralExpression(node)) {
      // `{ ...filters, days: dates.map(formatDate) }`. A method can bring a function that still runs.
      const values = node.properties.flatMap((property) =>
        ts.isPropertyAssignment(property)
          ? [property.initializer]
          : ts.isShorthandPropertyAssignment(property)
            ? [property.name]
            : ts.isSpreadAssignment(property)
              ? [property.expression]
              : []
      )
      return values.length === node.properties.length && areMadeWithoutTasks(values)
    }
    if (ts.isConditionalExpression(node)) {
      return areMade([node.whenTrue, node.whenFalse], env)
    }
    if (ts.isBinaryExpression(node) && isChoice(node)) {
      return areMade([node.left, node.right], env)
    }
    if (!ts.isCallExpression(node)) {
      return false
    }
    const callee = unwrap(node.expression)
    if (isListCall(callee) || (ts.isPropertyAccessExpression(callee) && isMade(callee.expression, env, steps + 1))) {
      return true
    }
    const [first] = node.arguments
    const isOfMemo = isOfReact(callee, 'useMemo', env)
    const makers = !isOfMemo
      ? calledBy(callee, env, false)
      : first
        ? optionsOf(reader.evaluate(first, env)).flatMap((option) => (option.is === 'function' ? [option] : []))
        : []
    if (makers.length === 0) {
      // `JSON.stringify(dates.map(formatDate))` and `uniq(dates.map(formatDate))`
      return areMadeWithoutTasks(node.arguments.map((argument) => (ts.isSpreadElement(argument) ? argument.expression : argument)))
    }
    const args = isOfMemo ? [] : reader.argumentsOf(node, env)
    return (
      makers.length > 0 &&
      makers.every((fn) => areMade(fn.node.body ? resultsIn(fn.node.body) : [], reader.callOf(fn, args)))
    )
  }

  function isOfReact(callee: ts.Expression, hook: 'useMemo' | 'useCallback', env: Env): boolean {
    return optionsOf(reader.evaluate(callee, env)).some((option) => option.is === 'package' && option.name === `react#${hook}`)
  }

  /**
   * Whether a value has functions that are still to run, as `ids.map((id) => () => removeRide(id))`, `ids.map(removal)` and
   * `ids.map((id) => ({ run: () => removeRide(id) }))` do. `formatDate` in `dates.map(formatDate)` gives back none.
   */
  function holdsTasks(value: Value, seen = new Set<Value>(), times = new Map<ts.Node, number>()): boolean {
    if (seen.has(value)) {
      return false
    }
    seen.add(value)
    const inAny = (values: Iterable<Value>): boolean => [...values].some((item) => holdsTasks(item, seen, times))
    switch (value.is) {
      case 'function':
        return true
      case 'unknown':
        return value.holds.some((fn) => {
          // A function that calls itself with a longer text or list gives a new value each time.
          const before = times.get(fn.node) ?? 0
          times.set(fn.node, before + 1)
          return before < MAX_SELF && holdsTasks(reader.resultOf(fn, null), seen, times)
        })
      case 'object':
        return inAny(value.props.values())
      case 'list':
        return inAny(value.items)
      case 'either':
        return inAny(value.options)
      default:
        return false
    }
  }

  /**
   * `setRides` of `const [rides, setRides] = useState([])`, also when it comes from a prop or a context, and `dispatch` of
   * `useReducer`.
   */
  function isStateSetter(callee: ts.Expression, env: Env): boolean {
    // Where the state is made is not known then, so the name has to tell. A function of the project tells it itself, but one
    // that only went into the value, as in `useState(() => readRides())`, does not.
    const isOwn = optionsOf(reader.evaluate(callee, env)).some((option) => option.is === 'function')
    const isNamed = /^set[A-Z]/.test(namesOf(callee).at(-1) ?? '')
    if (isNamed && !isOwn && isHandedIn(callee, env)) {
      return true
    }
    const source = ts.isIdentifier(callee) ? reader.sourceOf(callee, env) : null
    if (source?.is !== 'constant' || source.path.join() !== '1') {
      return false
    }
    const hook = unwrap(source.node)
    return (
      ts.isCallExpression(hook) &&
      optionsOf(reader.evaluate(hook.expression, source.env)).some(
        (option) => option.is === 'package' && /^react#use(State|Reducer)$/.test(option.name)
      )
    )
  }

  /** Whether a value is a parameter or a part of one, or a part of what a hook gives, as in `const { setRides } = useContext(…)`. */
  function isHandedIn(expression: ts.Expression, env: Env, steps = 0): boolean {
    const node = unwrap(expression)
    if (steps > MAX_STEPS) {
      return false
    }
    if (ts.isPropertyAccessExpression(node)) {
      return isHandedIn(node.expression, env, steps + 1)
    }
    if (ts.isCallExpression(node)) {
      return /^use([A-Z]|$)/.test(namesOf(node.expression).at(-1) ?? '')
    }
    if (!ts.isIdentifier(node)) {
      return false
    }
    const source = reader.sourceOf(node, env)
    return source.is === 'parameter' || (source.is === 'constant' && isHandedIn(source.node, source.env, steps + 1))
  }

  /**
   * The functions of the project that a call runs. A package can wrap them, as in `const load = unstable_cache(async () => …)`.
   * After an event, it also runs what it got when its name says so, as `mutate` of `useMutation({ mutationFn: save })` does.
   */
  function calledBy(callee: ts.Expression, env: Env, isEvent: boolean): FunctionValue[] {
    const value = reader.evaluate(callee, env)
    const found = optionsOf(value).flatMap((option) => (option.is === 'function' ? [option] : []))
    if (found.length > 0 || functionsIn(value).length === 0) {
      return found
    }
    const name = namesOf(callee).at(-1) ?? ''
    if (isEvent && /^(mutate|mutateAsync|trigger|execute|executeAsync|run|submit|handleSubmit)$/.test(name)) {
      return [...functionsIn(value)]
    }
    const source = ts.isIdentifier(callee) ? reader.sourceOf(callee, env) : null
    if (source?.is !== 'constant' || source.path.length > 0) {
      return []
    }
    const wrapper = unwrap(source.node)
    const isHook = ts.isCallExpression(wrapper) && /^use[A-Z]/.test(namesOf(unwrap(wrapper.expression)).at(-1) ?? '')
    return ts.isCallExpression(wrapper) && !isHook ? [...functionsIn(value)] : []
  }

  /**
   * What a function does itself and through all that it calls. When code waits for the result, as for
   * `const getBikes = () => prisma.bike.findMany()`, what it gives back counts too. Each call is read once for both.
   * With `runsKept`, the code also runs the functions in the list that it gives back.
   */
  function reachOf(fn: FunctionValue, args: Value[] | null, wait: Waiting, runsKept: RunsKept = false): Reach {
    const seen = new Set<Env>()
    const ranKept = new Map<Env, Set<RunsKept>>()
    /** How the results were waited for so far, for each `runsKept`. `all` finds everything that `waited` does. */
    const waited = new Map<Env, Map<string, Waiting>>()
    const depths = new Map<ts.Node, number>()
    const open: Own['calls'] = [{ fn, args, wait, runsKept }]
    let reach = NOTHING
    for (let next = open.pop(); next && seen.size < MAX_REACHED; next = open.pop()) {
      // A server action that it runs is a part of its own.
      if (isServerAction(next.fn)) {
        continue
      }
      const times = depths.get(next.fn.node) ?? 0
      const { env, own } = ownOf(next.fn, times < MAX_STEPS ? next.args : null)
      if (!seen.has(env)) {
        seen.add(env)
        depths.set(next.fn.node, times + 1)
        reach = joinReach(reach, own.reach)
        open.push(...own.calls.filter(({ isKept }) => !isKept))
      }
      const ran = ranKept.get(env) ?? new Set()
      const { runsKept: keptRun = false } = next
      if (keptRun !== false && !ran.has(keptRun)) {
        // `async () => { await removeRide(id) }` waits itself, so it counts although nobody waits for it.
        ranKept.set(env, ran.add(keptRun))
        open.push(...own.calls.filter(({ isKept, names }) => isKept && runsNamed(keptRun, names ?? [])))
      }
      const waits = waited.get(env) ?? new Map<string, Waiting>()
      const before = waits.get(String(keptRun))
      if (isWaiting(next.wait) && before !== 'all' && before !== next.wait) {
        const { wait: outer } = next
        waited.set(env, waits.set(String(keptRun), outer))
        // `await Promise.all(labelsOf(ids))` waits for `label` of each action and runs no other method.
        const isRun = ({ isKept, names }: Own['calls'][number]): boolean =>
          !isKept || typeof keptRun === 'boolean' || keptRun.length === 0 || runsNamed(keptRun, names ?? [])
        own.returned.filter((item) => waitFrom(item.wait, outer) !== 'no').forEach((item) => (reach = joinReach(reach, item.reach)))
        // Whoever waits for a function also waits for the calls that it gives back.
        own.calls
          .filter((call) => !isWaiting(call.wait) && waitFrom(call.wait, outer) !== 'no' && isRun(call))
          .forEach((call) => open.push({ ...call, wait: waitFrom(call.wait, outer) }))
      }
    }
    return reach
  }

  return { directOf, calledBy, reachOf, waitOfHanded, waitOfCalled, onlyKeeps, isOnlyKept, isInKept, isTaken, isMade, keysIn }
}

/** Whether code runs a function that has the given names in the objects of a list. */
export function runsNamed(runsKept: RunsKept, names: readonly string[]): boolean {
  return typeof runsKept === 'boolean' ? runsKept : names.some((name) => runsKept.includes(name))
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

/** The call that runs what a call gets. `unstable_cache(load)()` and `handleSubmit(save)(event)` do that with the outer call. */
function outermostCall(call: ts.CallExpression): ts.CallExpression {
  let outer = call
  while (ts.isCallExpression(outer.parent) && outer.parent.expression === outer) {
    outer = outer.parent
  }
  return outer
}

function isWaiting(wait: Wait): wait is 'all' | 'waited' {
  return wait === 'all' || wait === 'waited'
}

/** How code waits for a result in a function, when `outer` tells how the result of that function is waited for. */
export function waitFrom(wait: Wait, outer: Waiting): Waiting
export function waitFrom(wait: Wait, outer: Wait): Wait
export function waitFrom(wait: Wait, outer: Wait): Wait {
  if (wait === 'returned') {
    return outer
  }
  if (wait === 'returned tasks') {
    return isWaiting(outer) ? 'all' : outer === 'returned' ? wait : 'no'
  }
  return wait === 'returned entry' ? entryWait(outer) : wait === 'returned list' ? listWait(outer) : wait
}

/** How code waits for the entries of a list. Only `Promise.all` and its like do that, an `await` of the list does not. */
function entryWait(list: Waiting): Waiting
function entryWait(list: Wait): Wait
function entryWait(list: Wait): Wait {
  return list === 'all' ? 'waited' : list === 'returned' || list === 'returned list' ? 'returned entry' : 'no'
}

/**
 * How code waits for a list whose entries go into a new list, when `list` tells how it waits for the new one. An `await` of
 * the new list does not wait for the promises in it.
 */
function listWait(list: Waiting): Waiting
function listWait(list: Wait): Wait
function listWait(list: Wait): Wait {
  return list === 'all' ? 'all' : list === 'returned' || list === 'returned list' ? 'returned list' : 'no'
}

/**
 * The call that gives a name to its callback, as `tx` in `db.transaction((tx) => …)` and `client` in
 * `connect().then((client) => …)`. Null for a loop variable and for an entry of a list.
 */
function giverOf(root: ts.Expression): ts.CallExpression | null {
  if (!ts.isIdentifier(root)) {
    return null
  }
  for (let node: ts.Node = root.parent; !ts.isSourceFile(node); node = node.parent) {
    if (declaresName(node, root.text)) {
      return null
    }
    if (ts.isFunctionLike(node) && node.parameters.some(({ name }) => namesIn(name).includes(root.text))) {
      const callback = passedOn(node)
      const call = callback.parent
      return ts.isCallExpression(call) &&
        call.expression !== callback &&
        !isListCall(call.expression) &&
        namesOf(call.expression).at(-1) !== 'forEach'
        ? call
        : null
    }
  }
  return null
}

/** Whether a call only makes a list with the functions that it gets, such as `ids.map(…)` and `Array.from(ids, …)`. */
function isListCall(callee: ts.Expression): boolean {
  return LIST_METHODS.test(namesOf(callee).at(-1) ?? '') || callee.getText() === 'Array.from'
}

/** How code waits for what the callback of such a call gives back. */
function waitOfEntries(name: string, call: ts.CallExpression): Wait {
  switch (name) {
    case 'map':
    case 'from':
      return waitOfEntry(call)
    case 'flatMap':
      // The callback gives back a promise or a list of them.
      return listWait(waitOf(call))
    case 'reduce':
    case 'reduceRight':
      return waitOf(call)
    default:
      return 'no'
  }
}

/** How code waits for an entry of a list, also behind methods as in `ids.map(getRide).filter(Boolean)`. */
function waitOfEntry(list: ts.Node): Wait {
  let node = passedOn(list)
  for (let next = sameEntriesOf(node); next; next = sameEntriesOf(node)) {
    if (next.name === 'flat') {
      return listWait(waitOf(next.call))
    }
    node = passedOn(next.call)
  }
  // `lists.flat()` can also stand behind the name of the list.
  return ts.isVariableDeclaration(node.parent) ? laterWait(node.parent, 'entry') : entryWait(waitOf(node))
}

/** The call of a method on a list that gives a new list with the same promises. */
function sameEntriesOf({ parent }: ts.Node): { name: string; call: ts.CallExpression } | null {
  if (!ts.isPropertyAccessExpression(parent) || !SAME_ENTRIES.test(parent.name.text)) {
    return null
  }
  const call = parent.parent
  return ts.isCallExpression(call) && call.expression === parent ? { name: parent.name.text, call } : null
}

/**
 * The calls that get a list, with the arguments that are the list, also behind `...`, methods and the name of the list, as in
 * `requests.push(...ids.map(getRide).slice(0, 3))`. Null stands for a variable that gets the list later on, as in
 * `requests = requests.concat(ids.map(getRide))`. What gets that variable, or the one before `push`, gets the list too, as in
 * `await Promise.all(requests)`.
 */
function takersOf(
  list: ts.Node,
  variableOf: (name: ts.Expression) => ts.VariableDeclaration | null
): ReadonlyMap<ts.CallExpression | null, ReadonlySet<ts.Node>> {
  const takers = new Map<ts.CallExpression | null, Set<ts.Node>>()
  const seen = new Set<ts.Node>()
  const open = [list]
  const follow = (variable: ts.VariableDeclaration | null): void => {
    if (variable && !seen.has(variable)) {
      seen.add(variable)
      open.push(...usesOf(variable))
    }
  }
  for (let next = open.pop(); next; next = open.pop()) {
    const node = passedOn(next)
    const same = sameEntriesOf(node)
    const isSpread = ts.isSpreadElement(node.parent)
    const argument = isSpread ? node.parent : node
    const { parent } = argument
    if (same) {
      open.push(same.call)
    } else if (isSpread && ts.isArrayLiteralExpression(parent)) {
      open.push(parent)
    } else if (ts.isCallExpression(parent) && parent.expression !== argument) {
      if (isConcat(parent)) {
        open.push(parent)
      } else {
        takers.set(parent, (takers.get(parent) ?? new Set()).add(argument))
        const callee = unwrap(parent.expression)
        if (ts.isPropertyAccessExpression(callee) && isCollecting(callee)) {
          follow(variableOf(unwrap(callee.expression)))
        }
      }
    } else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === node) {
      if (ts.isIdentifier(parent.left)) {
        takers.set(null, new Set())
        follow(variableOf(parent.left))
      }
    } else if (ts.isVariableDeclaration(parent)) {
      follow(parent)
    }
  }
  return takers
}

/** Whether a call only puts what it gets into a list, a set or a map. */
function isCollecting(callee: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(callee) && /^(push|unshift|splice|add|set)$/.test(callee.name.text)
}

/** The variable that `push` and its like fill, as `requests` in `requests.push(removeRide(id))`. Null when it is no variable. */
function filledBy(taker: ts.Node): ts.VariableDeclaration | null {
  const callee = ts.isCallExpression(taker) ? unwrap(taker.expression) : null
  const list = callee && ts.isPropertyAccessExpression(callee) && isCollecting(callee) ? unwrap(callee.expression) : null
  if (!list || !ts.isIdentifier(list)) {
    return null
  }
  let scope: ts.Node = taker
  while (!ts.isSourceFile(scope) && !declaresName(scope, list.text)) {
    if (ts.isFunctionLike(scope) && scope.parameters.some(({ name }) => namesIn(name).includes(list.text))) {
      return null
    }
    scope = scope.parent
  }
  const statements = ts.isBlock(scope) ? scope.statements.filter(ts.isVariableStatement) : []
  return (
    statements
      .flatMap(({ declarationList }) => [...declarationList.declarations])
      .find(({ name }) => ts.isIdentifier(name) && name.text === list.text) ?? null
  )
}

/** What gives the same entries of a list, as `tasks.slice(0, 3)`, `tasks.splice(0, 3)`, `jobs.sort(byOrder)` and `[...tasks]`. */
function listBehind(list: ts.Node): ts.Expression | null {
  const { parent } = list
  if (ts.isSpreadElement(parent) && ts.isArrayLiteralExpression(parent.parent)) {
    return parent.parent
  }
  if (ts.isCallExpression(parent) && parent.expression.getText() === 'Array.from') {
    // With a callback, it gives other entries.
    return parent.arguments.length === 1 && parent.arguments[0] === list ? parent : null
  }
  if (ts.isCallExpression(parent) && parent.expression !== list && isConcat(parent)) {
    // `others.concat(jobs)` has the same entries as `[...others, ...jobs]`.
    return parent
  }
  if (ts.isCallExpression(parent) && parent.arguments[0] === list && keepsEntries(parent)) {
    return parent
  }
  const isSame =
    ts.isPropertyAccessExpression(parent) && parent.expression === list && /^(values|entries|splice|sort|toSorted)$/.test(parent.name.text)
  return isSame && ts.isCallExpression(parent.parent) ? parent.parent : (sameEntriesOf(list)?.call ?? null)
}

/** The outermost expression with the entries of a list, as `jobs.sort(byOrder)` for `jobs`. */
function lastOf(list: ts.Node): ts.Node {
  let node = passedOn(list)
  for (let same = listBehind(node); same; same = listBehind(node)) {
    node = passedOn(same)
  }
  return node
}

/** The other way round: the lists whose entries an expression has, as `jobs` for `jobs.sort(byOrder)` and `[...jobs]`. */
function startsOf(expression: ts.Expression): ts.Expression[] {
  const node = unwrap(expression)
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.flatMap((item) => (ts.isSpreadElement(item) ? startsOf(item.expression) : []))
  }
  if (!ts.isCallExpression(node)) {
    return [node]
  }
  const callee = unwrap(node.expression)
  const isCopy = callee.getText() === 'Array.from' || keepsEntries(node)
  const list = isCopy ? node.arguments[0] : ts.isPropertyAccessExpression(callee) ? callee.expression : undefined
  const joined = isConcat(node) ? node.arguments.flatMap((item) => startsOf(item)) : []
  return [...(list && listBehind(list) === node ? startsOf(list) : []), ...joined]
}

/** What gives one entry of a list, as `jobs.find((job) => job.name === name)`, `jobs[0]` and `jobs.get(name)` of a map. */
function entryOf(list: ts.Node): ts.Expression | null {
  const { parent } = list
  if (ts.isElementAccessExpression(parent) && parent.expression === list) {
    return parent
  }
  const isEntry = ts.isPropertyAccessExpression(parent) && /^(find|findLast|shift|pop|at|get)$/.test(parent.name.text)
  return isEntry && ts.isCallExpression(parent.parent) && parent.parent.expression === parent ? parent.parent : null
}

/** How other code gets a list. Null when none does that can run its functions. */
type Handed = 'taken' | 'returned' | null
/** What was found for each name that a list has, and in which properties its entries have functions. */
type Seen = { known: Map<ts.Node, Handed>; methods: Held }
/** The names of the properties in which an object has a list. Null when they are not known, and empty for the list itself. */
type Held = readonly string[] | null
type HandedOf = (use: ts.Node, env: Env, seen: Seen, held: Held) => Handed

/**
 * `aroundList` for a value that has the list in some properties, as `options` of `const options = { items }`. For
 * `options.items`, that is the list itself. `isInObject` is set when an object is written around it here.
 */
function heldBy(use: ts.Node, held: Held): { outer: ts.Node; names: Held; isInObject: boolean; isInArray: boolean } {
  let value = passedOn(use)
  let names = held
  for (;;) {
    const { parent } = value
    const isProperty = ts.isPropertyAccessExpression(parent) && parent.expression === value && !isCalled(parent)
    const name = isProperty ? parent.name.text : ''
    if (!isProperty || !(names === null ? !/^(length|size)$/.test(name) : names.includes(name))) {
      break
    }
    names = names?.filter((item) => item !== name) ?? null
    value = passedOn(parent)
  }
  const around = aroundList(value)
  return { ...around, isInObject: around.names.length > 0, names: names === null ? null : [...names, ...around.names] }
}

/** What counts of several uses: that other code takes the list, before that it is given back. */
function firstOf(all: readonly Handed[]): Handed {
  return all.includes('taken') ? 'taken' : all.includes('returned') ? 'returned' : null
}

/** The names in an entry of a list that can have its functions, as `onClick` in `({ title, onClick }) => …`. */
function namesWith(entry: ts.BindingName, methods: Held): string[] {
  if (!ts.isObjectBindingPattern(entry) || methods === null) {
    return namesIn(entry)
  }
  return entry.elements
    .filter(({ dotDotDotToken, propertyName, name }) => dotDotDotToken || methods.includes((propertyName ?? name).getText()))
    .flatMap(({ name }) => namesIn(name))
}

/** The call of `map` on a list whose result still has the functions, which `items.map((item) => item.title)` has not. */
function mappedFrom({ parent }: ts.Node, methods: Held): ts.CallExpression | null {
  const call = parent.parent
  if (!ts.isPropertyAccessExpression(parent) || !/^(map|flatMap)$/.test(parent.name.text) || !ts.isCallExpression(call) || !isCalled(parent)) {
    return null
  }
  const callback = call.arguments[0] ? unwrap(call.arguments[0]) : null
  if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
    return call
  }
  const [entry] = callback.parameters
  const uses = entry ? namesWith(entry.name, methods).flatMap((name) => usesIn(callback.body, name)) : []
  const hasFunctions = uses.some(({ parent: access }) => {
    const isOther = ts.isPropertyAccessExpression(access) && methods !== null && !methods.includes(access.name.text)
    return !isOther && !isCalled(access)
  })
  return hasFunctions ? call : null
}

function isCalled(callee: ts.Node): boolean {
  return ts.isCallExpression(callee.parent) && callee.parent.expression === callee
}

function isJsx(node: ts.Node): boolean {
  return ts.isJsxElement(node) || ts.isJsxFragment(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxExpression(node) || ts.isJsxAttribute(node)
}

/** Where code uses a parameter, also in the functions in it. */
function usesIn(code: ts.Node, name: string): ts.Identifier[] {
  const found: ts.Identifier[] = []
  const open = [code]
  for (let node = open.pop(); node; node = open.pop()) {
    if (ts.isIdentifier(node)) {
      if (node.text === name && !isPropertyName(node)) {
        found.push(node)
      }
      continue
    }
    const isHidden =
      declaresName(node, name) || (ts.isFunctionLike(node) && node.parameters.some((parameter) => namesIn(parameter.name).includes(name)))
    if (!isHidden) {
      ts.forEachChild(node, (child) => {
        open.push(child)
      })
    }
  }
  return found
}

/**
 * The outermost object, array or `...` that has the entries of a list, or the list itself, as `{ items }` for `items`. `names`
 * are the properties in which the objects have it.
 */
function aroundList(list: ts.Node): { outer: ts.Node; names: readonly string[]; isInArray: boolean } {
  let outer = passedOn(list)
  const names: string[] = []
  let isInArray = false
  for (;;) {
    const { parent } = outer
    const same = listBehind(outer)
    if (same) {
      outer = passedOn(same)
    } else if (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) {
      names.push(parent.name.getText())
      outer = passedOn(parent.parent)
    } else if (ts.isSpreadAssignment(parent)) {
      // `{ ...item, icon }` has the same properties.
      outer = passedOn(parent.parent)
    } else if (ts.isArrayLiteralExpression(parent)) {
      isInArray = true
      outer = passedOn(parent)
    } else {
      return { outer: ts.isSpreadElement(parent) ? parent : outer, names, isInArray }
    }
  }
}

/** Whether a value is the list of what a hook compares, as `[rides]` in `useMemo(() => rides.map(cellsFor), [rides])`. */
function isDependency(value: ts.Node): boolean {
  const { parent } = value
  const isOfHook = ts.isCallExpression(parent) && /^use[A-Z]/.test(namesOf(parent.expression).at(-1) ?? '')
  return isOfHook && ts.isArrayLiteralExpression(value) && parent.arguments.length > 1 && parent.arguments.at(-1) === value
}

/** The names that get a value, as in `const task = tasks.shift()` and `task = tasks.shift()`, and the code that can use them. */
function namedBy(value: ts.Node): { names: string[]; code: ts.Node } | null {
  const { parent } = value
  if (ts.isVariableDeclaration(parent) && parent.initializer === value) {
    return { names: namesIn(parent.name), code: parent.parent.parent.parent }
  }
  const isAssigned =
    ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === value
  return isAssigned && ts.isIdentifier(parent.left) ? { names: [parent.left.text], code: functionAround(parent) } : null
}

/** The property that a name stands for, as `run` for `start` in `({ run: start }) => start()`. Without a pattern, it is the name. */
function propertyBehind(name: ts.Identifier): string {
  const elementsIn = (pattern: ts.BindingName): ts.BindingElement[] =>
    ts.isIdentifier(pattern)
      ? []
      : pattern.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : [element, ...elementsIn(element.name)]))
  for (let node: ts.Node = name.parent; ; node = node.parent) {
    const lists = ts.isForOfStatement(node)
      ? [node.initializer].filter(ts.isVariableDeclarationList)
      : ts.isBlock(node)
        ? node.statements.filter(ts.isVariableStatement).map(({ declarationList }) => declarationList)
        : []
    const patterns = ts.isFunctionLike(node) ? node.parameters : lists.flatMap(({ declarations }) => [...declarations])
    const names = patterns.map((item) => item.name)
    if (names.some((item) => namesIn(item).includes(name.text))) {
      const element = names.flatMap(elementsIn).find((item) => ts.isIdentifier(item.name) && item.name.text === name.text)
      return element?.propertyName?.getText() ?? name.text
    }
    if (ts.isSourceFile(node)) {
      return name.text
    }
  }
}

/** The calls that get a list in an object, as in `run({ tasks })`, also by the name of the object. A hook only keeps it. */
function inObjects(list: ts.Node): Array<{ call: ts.CallExpression; argument: ts.Node }> {
  let node = passedOn(list)
  while (
    (ts.isPropertyAssignment(node.parent) && node.parent.initializer === node) ||
    (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node)
  ) {
    node = passedOn(node.parent.parent)
  }
  if (!ts.isObjectLiteralExpression(node)) {
    return []
  }
  const objects = ts.isVariableDeclaration(node.parent) ? usesOf(node.parent).map(passedOn) : [node]
  return objects.flatMap((argument) => {
    const call = argument.parent
    const isTaken = ts.isCallExpression(call) && call.expression !== argument && !/^use[A-Z]/.test(namesOf(call.expression).at(-1) ?? '')
    return isTaken ? [{ call, argument }] : []
  })
}

/** The function that some code stands in, or its file. */
function functionAround(node: ts.Node): ts.Node {
  let around = node
  while (!ts.isFunctionLike(around) && !ts.isSourceFile(around)) {
    around = around.parent
  }
  return around
}

/**
 * Whether a name stands in a function that an element gets, as in `<button onClick={() => action()} />`. Nothing runs it there
 * yet, but `<List rides={await load()} />` does. The function can also have a name that only elements get, as in
 * `<button onClick={run} />`. `seen` ends functions that use each other.
 */
function isInHandler(name: ts.Node, code: ts.Node, seen = new Set<ts.Node>()): boolean {
  const isForElement = (use: ts.Node): boolean => {
    const { parent } = passedOn(use)
    return (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) || isInHandler(use, code, seen)
  }
  let isInFunction = false
  for (let node = name; node !== code && !ts.isSourceFile(node); node = node.parent) {
    // `onClick={debounce(action, 300)}` only makes a handler.
    if (ts.isJsxAttribute(node) && (isInFunction || isHandler(node.name.getText()))) {
      return true
    }
    if (!ts.isFunctionLike(node)) {
      continue
    }
    isInFunction = true
    const named = ts.isFunctionDeclaration(node) ? node : passedOn(node).parent
    if ((ts.isFunctionDeclaration(named) || ts.isVariableDeclaration(named)) && !seen.has(named)) {
      seen.add(named)
      // `onClick={() => run()}` uses `run` too.
      const uses = usesWithCallbacks(named, true)
      if (uses.length > 0 && uses.every(isForElement)) {
        return true
      }
    }
  }
  return false
}

/** Whether the callback of a list gives back functions, as in `ids.map((id) => () => removeRide(id))`. */
function givesFunctions(list: ts.CallExpression): boolean {
  return list.arguments.some((argument) => {
    const callback = unwrap(argument)
    const body = ts.isArrowFunction(callback) || ts.isFunctionExpression(callback) ? callback.body : null
    return body !== null && resultsIn(body).some((result) => isFunctionLiteral(unwrap(result)))
  })
}

/** Whether a function only gives back the entries of the list that it gets first, as `sortBy(items, 'label')` does. */
function keepsEntries({ expression }: ts.CallExpression): boolean {
  return KEEPS_ENTRIES.test(namesOf(expression).at(-1) ?? '')
}

function isConcat({ expression }: ts.CallExpression): boolean {
  return ts.isPropertyAccessExpression(expression) && expression.name.text === 'concat'
}

/** What the code does later on with the value of a variable, and with an entry of it. */
const waitedLater = { value: new WeakMap<ts.VariableDeclaration, Wait>(), entry: new WeakMap<ts.VariableDeclaration, Wait>() }
/** From the weakest to the strongest. */
const WAITS: readonly Wait[] = ['no', 'returned entry', 'returned list', 'returned', 'waited', 'all']

function strongest(left: Wait, right: Wait): Wait {
  return WAITS.indexOf(right) > WAITS.indexOf(left) ? right : left
}

/**
 * What a function does with a variable that it made before, as in `const bikes = getBikes()` and then `await bikes`. Of
 * several uses, the strongest counts. With `let`, a later `await query` waits for the first value or for one that was made
 * from it, as in `query = query.eq('brand', brand)`.
 */
function laterWait(declaration: ts.VariableDeclaration, of: keyof typeof waitedLater): Wait {
  let found = waitedLater[of].get(declaration)
  if (found === undefined) {
    found = 'no'
    // Two variables that use each other end here.
    waitedLater[of].set(declaration, found)
    for (const use of usesOf(declaration)) {
      const wait = of === 'entry' ? waitOfEntry(use) : waitOf(use)
      found = strongest(found, wait)
    }
    waitedLater[of].set(declaration, found)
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

const knownUses = new WeakMap<ts.VariableDeclaration, readonly ts.Identifier[]>()

/** Where a function uses a variable that it made, without the functions in it. */
function usesOf(declaration: ts.VariableDeclaration): readonly ts.Identifier[] {
  const { name, parent: list } = declaration
  if (!ts.isIdentifier(name) || !ts.isVariableStatement(list.parent) || ts.isSourceFile(list.parent.parent)) {
    return []
  }
  let uses = knownUses.get(declaration)
  if (!uses) {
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
    uses = found
    knownUses.set(declaration, uses)
  }
  return uses
}

const knownDeepUses = new WeakMap<ts.Node, readonly ts.Identifier[]>()
const knownUsesWithHandlers = new WeakMap<ts.Node, readonly ts.Identifier[]>()

/**
 * Where code uses a variable or a named function, also in callbacks and named functions. A function that is only given back may
 * never run. With `withHandlers`, it also finds the uses in functions that elements get, as in `onClick={() => run()}`.
 */
function usesWithCallbacks(declaration: ts.VariableDeclaration | ts.FunctionDeclaration, withHandlers = false): readonly ts.Identifier[] {
  const { name } = declaration
  const statement = ts.isFunctionDeclaration(declaration) ? declaration : declaration.parent.parent
  if (!name || !ts.isIdentifier(name) || !(ts.isVariableStatement(statement) || ts.isFunctionDeclaration(statement))) {
    return []
  }
  const known = withHandlers ? knownUsesWithHandlers : knownDeepUses
  let uses = known.get(declaration)
  if (!uses) {
    const found: ts.Identifier[] = []
    const scope = statement.parent
    const open: ts.Node[] = [scope]
    for (let node = open.pop(); node; node = open.pop()) {
      if (ts.isIdentifier(node)) {
        if (node.text === name.text && node !== name && !isPropertyName(node)) {
          found.push(node)
        }
        continue
      }
      const canRun = (fn: ts.Node): boolean => canRunHere(fn) || (withHandlers && ts.isJsxExpression(passedOn(fn).parent))
      const isHidden = ts.isFunctionLike(node)
        ? !canRun(node) || node.parameters.some((parameter) => namesIn(parameter.name).includes(name.text))
        : node !== scope && declaresName(node, name.text)
      if (!isHidden) {
        ts.forEachChild(node, (child) => {
          open.push(child)
        })
      }
    }
    uses = found
    known.set(declaration, uses)
  }
  return uses
}

/** Whether a function has a name, also in an object of the file, or stands in a call, so the code around it can run it. */
function canRunHere(fn: ts.Node): boolean {
  const { parent } = passedOn(fn)
  return ts.isFunctionDeclaration(fn) || ts.isCallExpression(parent) || ts.isVariableDeclaration(parent) || nameInObject(fn) !== ''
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

/** What code does with the result of a call: it waits for it, also for its entries, it gives it back, or nothing of these. */
export function waitOf(call: ts.Node): Wait {
  const node = passedOn(call)
  const { parent } = node
  if (ts.isAwaitExpression(parent)) {
    return 'waited'
  }
  if (ts.isForOfStatement(parent) && parent.awaitModifier && parent.expression === node) {
    // `for await (const ride of ids.map(getRide))` waits for each entry.
    return 'all'
  }
  if (ts.isVariableDeclaration(parent)) {
    return laterWait(parent, 'value')
  }
  if (ts.isPropertyAccessExpression(parent)) {
    const same = sameEntriesOf(node)
    if (same) {
      return listWait(waitOf(same.call))
    }
    const isThen = /^(then|catch|finally)$/.test(parent.name.text)
    return isThen && ts.isCallExpression(parent.parent) ? 'waited' : 'no'
  }
  const filled = filledBy(ts.isSpreadElement(parent) ? parent.parent : parent)
  if (filled) {
    // `requests.push(...ids.map(getRide))` and `requests.push(getRide(id))`
    return ts.isSpreadElement(parent) ? listWait(laterWait(filled, 'value')) : laterWait(filled, 'entry')
  }
  if (ts.isSpreadElement(parent) && ts.isArrayLiteralExpression(parent.parent)) {
    // The entries of `...ids.map(getRide)` are entries of the new list.
    return listWait(waitOf(parent.parent))
  }
  if (ts.isArrayLiteralExpression(parent)) {
    return waitOfEntry(parent)
  }
  if (ts.isCallExpression(parent) && parent.expression !== node) {
    if (isConcat(parent)) {
      // The entries of `rides` in `bikes.concat(rides)` are entries of the new list.
      return listWait(waitOf(parent))
    }
    const callee = parent.expression.getText()
    return WAITS_FOR_ALL.test(callee) || RUNS_QUERIES.test(callee) ? 'all' : /^(Promise\.resolve|use|React\.use)$/.test(callee) ? 'waited' : 'no'
  }
  const isBody = ts.isArrowFunction(parent) && parent.body === node
  if (!isBody && !ts.isReturnStatement(parent)) {
    return 'no'
  }
  const around = functionAround(parent)
  const isAsync = ts.canHaveModifiers(around) && ts.getModifiers(around)?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword)
  return isAsync ? 'waited' : 'returned'
}

/** Whether a function gives a value back, also an `async` one, for which `waitOf` says `waited`. */
function isGivenBack(value: ts.Node): boolean {
  let node = passedOn(value)
  while (ts.isAwaitExpression(node.parent)) {
    node = passedOn(node.parent)
  }
  return ts.isReturnStatement(node.parent) || (ts.isArrowFunction(node.parent) && node.parent.body === node)
}

/** The `then`, `catch` or `finally` that follows on a promise. */
function nextInChain({ parent }: ts.Node): { name: string; call: ts.CallExpression } | null {
  const isNext = ts.isPropertyAccessExpression(parent) && /^(then|catch|finally)$/.test(parent.name.text)
  return isNext && ts.isCallExpression(parent.parent) ? { name: parent.name.text, call: parent.parent } : null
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
      ts.isPropertyAccessExpression(parent) && /^(then|catch|finally)$/.test(parent.name.text) && ts.isCallExpression(parent.parent)
    // `await Promise.all([trackView(id), warmCache()])`
    const isOfAll =
      ts.isCallExpression(parent) &&
      parent.expression !== node &&
      WAITS_FOR_ALL.test(parent.expression.getText())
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

/**
 * Whether nothing uses the result of a call, also when a function gives it back and nothing uses that. `isUnused` tells it for
 * the function with a name that the call stands in. For a callback, as in `ids.forEach((id) => openMenu(id))`, its list tells.
 */
export function isUnusedIn(call: ts.Node, isUnused: boolean): boolean {
  if (!isResultUsed(call)) {
    return true
  }
  if (!isGivenBack(call)) {
    return false
  }
  const list = passedOn(functionAround(call)).parent
  if (!ts.isCallExpression(list)) {
    return isUnused
  }
  return namesOf(list.expression).at(-1) === 'forEach' || (isListCall(list.expression) ? isUnusedIn(list, isUnused) : isUnused)
}

/** `a ?? b`, `a || b` and `a && b` */
export function isChoice({ operatorToken }: ts.BinaryExpression): boolean {
  return (
    operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
    operatorToken.kind === ts.SyntaxKind.BarBarToken ||
    operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  )
}

/** Whether another call follows on the result, as in `db.select().from(bikes)`. */
function isPartOfChain(call: ts.Node): boolean {
  let node = call.parent
  while (ts.isPropertyAccessExpression(node) && ts.isPropertyAccessExpression(node.parent)) {
    node = node.parent
  }
  return (
    ts.isPropertyAccessExpression(node) &&
    !/^(then|catch|finally)$/.test(node.name.text) &&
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
