import * as ts from 'typescript'
import type { SignInState } from '../../../shared/graph'
import { unwrap } from '../../graph/uses'
import { contains, isRequestAddress, MAX_SELF, truthOf, UNKNOWN, type Env, type Reader, type Value } from '../../graph/values'
import { createSignInRule, type Reading } from './signIn'

/** A condition that is met where the code is read. */
export type Guard = {
  reading: Reading
  /** Whether the visitors for whom it is not met are already sent to another page. */
  isSentAway: boolean
  /** Gives the condition when it checks the address that is open in a way that cannot be read. */
  unreadPath: () => ts.Node | null
}

/** When a redirect runs: for everyone, for some visitors, or when the code does not show clearly for whom. */
export type When = 'always' | 'unclear' | SignInState

/** A condition that the code does not show. */
export const UNCLEAR: Guard = { reading: null, isSentAway: false, unreadPath: () => null }

/** Calls that end the code around them, so what follows is only for the others. */
const ENDS = /^next\/navigation#(redirect|permanentRedirect|notFound|unauthorized|forbidden)$/

/**
 * How code ends the code around it. What is `thrown`, as by `redirect`, also ends the code that called it. What is
 * `answered`, as with `NextResponse.redirect`, sends the visitor away only when the caller gives it back too. After
 * `back`, the visitor stays.
 */
type End = 'thrown' | 'answered' | 'back'

/** Code that can end in several ways does only what all of them do. */
const WEAKEST_FIRST: readonly End[] = ['back', 'answered', 'thrown']

// After some visitors are sent away, the code is for everyone who is left, unless that says who is signed in.
const counts = ({ reading, isSentAway }: Guard): boolean => reading !== 'ready' && !(isSentAway && reading === null)

export function whenOf(guards: readonly Guard[]): When {
  const left = guards.filter(counts)
  const reading = left[0]?.reading ?? null
  const isClear = reading !== null && reading !== 'ready' && left.every((guard) => guard.reading === reading)
  return left.length === 0 ? 'always' : isClear ? reading : 'unclear'
}

export function unreadPathOf(guards: readonly Guard[]): ts.Node | null {
  for (const guard of guards.filter(counts)) {
    const node = guard.unreadPath()
    if (node) {
      return node
    }
  }
  return null
}

/** When code runs that is reached in two ways. A clear way counts more than one that the code does not show. */
export function eitherWhen(left: When, right: When): When {
  if (left === right || right === 'unclear') {
    return left
  }
  return left === 'unclear' ? right : 'always'
}

type Readings = {
  rule: ReturnType<typeof createSignInRule>
  /** The guards of each condition. The same code is read again for every page that shows it. */
  known: WeakMap<Env, Map<ts.Expression, { [key: string]: Guard[] }>>
}

const readings = new WeakMap<Reader, Readings>()

function readingsOf(reader: Reader): Readings {
  let found = readings.get(reader)
  if (!found) {
    found = { rule: createSignInRule(reader), known: new WeakMap() }
    readings.set(reader, found)
  }
  return found
}

/**
 * Reads the conditions around code. `dataFunctions` are the ones such as `getServerSideProps`, which send visitors on with
 * what they give back.
 */
export function createGuards(reader: Reader, dataFunctions: ReadonlySet<ts.Node>) {
  const { rule, known } = readingsOf(reader)

  /** What is known where a condition holds, or where it does not. */
  function guardsOf(condition: ts.Expression, holds: boolean, env: Env, isSentAway = false): Guard[] {
    let byCondition = known.get(env)
    if (!byCondition) {
      byCondition = new Map()
      known.set(env, byCondition)
    }
    const kept = byCondition.get(condition) ?? {}
    byCondition.set(condition, kept)
    const key = `${holds} ${isSentAway}`
    return (kept[key] ??= rule.partsOf(condition, holds, env).map((part) => {
      const reading = rule.read(part.node, part.holds, part.env)
      // Only a redirect asks for this, and most conditions have none behind them.
      const unreadPath = (): ts.Node | null => (reading === null && checksPath(part.node, part.env) ? part.node : null)
      return { reading, isSentAway, unreadPath }
    }))
  }

  /** Whether a condition is about the address that is open, in `middleware` or `proxy`. */
  function checksPath(node: ts.Node, env: Env, depth = 0): boolean {
    return contains(node, (inner) => {
      if (ts.isPropertyAccessExpression(inner) && inner.name.text === 'pathname') {
        return isRequestAddress(reader.evaluate(inner.expression, env))
      }
      const from = ts.isIdentifier(inner) && depth < MAX_SELF ? reader.initializerOf(inner, env) : null
      if (!from) {
        return false
      }
      const isPath = from.key === 'pathname' && isRequestAddress(reader.evaluate(from.node, from.env))
      return isPath || checksPath(from.node, from.env, depth + 1)
    })
  }

  /** How a statement always ends the code around it. Null when the code after it can run. */
  function endOf(statement: ts.Statement | undefined, env: Env, depth = 0): End | null {
    const found = new Set<End>()
    return collectEnds(statement, env, depth, found) ? (WEAKEST_FIRST.find((end) => found.has(end)) ?? null) : null
  }

  /** Collects the ways in which a statement can end the code. True when the code after it is never reached. */
  function collectEnds(statement: ts.Statement | undefined, env: Env, depth: number, found: Set<End>): boolean {
    if (!statement) {
      return false
    }
    if (ts.isBlock(statement)) {
      return statement.statements.some((inner) => collectEnds(inner, env, depth, found))
    }
    if (ts.isThrowStatement(statement)) {
      found.add('thrown')
      return true
    }
    if (ts.isReturnStatement(statement)) {
      found.add(endOfReturn(statement.expression, env, depth))
      return true
    }
    if (ts.isExpressionStatement(statement)) {
      // An answer that a call gives back is lost here, so only what is thrown ends the code.
      const isThrown = endOfCall(statement.expression, env, depth) === 'thrown'
      if (isThrown) {
        found.add('thrown')
      }
      return isThrown
    }
    if (ts.isIfStatement(statement)) {
      const truth = truthOf(reader.evaluate(statement.expression, env))
      const then = truth !== false && collectEnds(statement.thenStatement, env, depth, found)
      const other = truth !== true && collectEnds(statement.elseStatement, env, depth, found)
      return (then || truth === false) && (other || truth === true)
    }
    if (!ts.isFunctionDeclaration(statement)) {
      contains(statement, (node) => {
        if (ts.isReturnStatement(node)) {
          found.add(endOfReturn(node.expression, env, depth))
        }
        return false
      })
    }
    return false
  }

  /** How a call of `redirect`, or of a function of the project, always ends. */
  function endOfCall(expression: ts.Expression, env: Env, depth: number): End | null {
    const outer = unwrap(expression)
    const call = ts.isAwaitExpression(outer) ? unwrap(outer.expression) : outer
    if (!ts.isCallExpression(call) || depth >= MAX_SELF) {
      return null
    }
    const callee = reader.evaluate(call.expression, env)
    if (callee.is === 'package') {
      return ENDS.test(callee.name) ? 'thrown' : null
    }
    if (callee.is !== 'function' || !callee.node.body) {
      return null
    }
    const { body } = callee.node
    const inner = reader.callOf(callee, null)
    return ts.isBlock(body) ? endOf(body, inner, depth + 1) : endOfReturn(body as ts.Expression, inner, depth + 1)
  }

  function endOfReturn(expression: ts.Expression | undefined, env: Env, depth: number): End {
    const value = expression && unwrap(expression)
    if (!value) {
      return 'back'
    }
    if (ts.isObjectLiteralExpression(value)) {
      const isSent = dataFunctions.has(env.node) && value.properties.some((item) => item.name?.getText() === 'redirect')
      return isSent ? 'answered' : 'back'
    }
    return ts.isCallExpression(value) && isAnswer(value, env) ? 'answered' : (endOfCall(value, env, depth) ?? 'back')
  }

  /** `NextResponse.redirect(…)` */
  function isAnswer(call: ts.CallExpression, env: Env): boolean {
    const callee = unwrap(call.expression)
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'redirect') {
      return false
    }
    const from = reader.evaluate(callee.expression, env)
    return from.is === 'package'
      ? from.name === 'next/server#NextResponse'
      : ts.isIdentifier(callee.expression) && callee.expression.text === 'Response'
  }

  /** What is known after an `if` that ends the code in one of its cases. */
  function guardsAfter(statement: ts.Statement | undefined, env: Env): Guard[] {
    if (!statement || !ts.isIfStatement(statement) || truthOf(reader.evaluate(statement.expression, env)) !== null) {
      return []
    }
    const { expression, thenStatement, elseStatement } = statement
    const then = endOf(thenStatement, env)
    const other = endOf(elseStatement, env)
    if (then) {
      return other ? [] : [...guardsOf(expression, false, env, then !== 'back'), ...guardsAfter(elseStatement, env)]
    }
    return other ? guardsOf(expression, true, env, other !== 'back') : []
  }

  /** What an answer sends visitors to. The code often changes the path of the open address first. */
  function targetOfAnswer(call: ts.CallExpression, env: Env): Value {
    const [first] = call.arguments
    if (!first) {
      return UNKNOWN
    }
    const from = ts.isIdentifier(first) ? reader.initializerOf(first, env) : null
    const start = from?.key === null ? unwrap(from.node) : null
    // A new path on another website, as in `const url = new URL(process.env.LOGIN_URL)`, opens no page.
    const isElsewhere = !!from && !!start && ts.isNewExpression(start) && !isRequestAddress(reader.evaluate(start, from.env))
    const path = `${first.getText()}.pathname`
    for (let node: ts.Node = call; node !== env.node && !ts.isSourceFile(node); node = node.parent) {
      const { parent } = node
      if (!ts.isBlock(parent)) {
        continue
      }
      for (const statement of parent.statements.slice(0, parent.statements.indexOf(node as ts.Statement)).reverse()) {
        const change = ts.isExpressionStatement(statement) ? statement.expression : null
        const isChange =
          change !== null &&
          ts.isBinaryExpression(change) &&
          change.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          change.left.getText() === path
        if (isChange) {
          return isElsewhere ? UNKNOWN : reader.evaluate(change.right, env)
        }
      }
    }
    // A changed query, as in `url.search = ''`, leaves the path as it is.
    return from?.key === null ? reader.evaluate(from.node, from.env) : reader.evaluate(first, env)
  }

  return { guardsOf, guardsAfter, isAnswer, targetOfAnswer }
}
