import * as ts from 'typescript'
import type { SignInState } from '../../../shared/graph'
import { unwrap } from '../../graph/uses'
import {
  contains,
  declaresName,
  either,
  isRequestAddress,
  MAX_SELF,
  truthOf,
  UNKNOWN,
  type Env,
  type Reader,
  type Value
} from '../../graph/values'
import { createSignInRule, isLogical, isNot, operandsOf, type Reading } from './signIn'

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

/** An address that code redirects to. With `isElsewhere`, it can be on another website, also with another path. */
type Target = { value: Value; isElsewhere: boolean }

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
      let unread: ts.Node | null | undefined
      const unreadPath = (): ts.Node | null => {
        if (unread === undefined) {
          unread = reading === null ? unreadCheckIn(part.node, part.env) : null
        }
        return unread
      }
      return { reading, isSentAway, unreadPath }
    }))
  }

  /** The part of a condition that checks the open address and cannot be read. Parts that are known are left out. */
  function unreadCheckIn(condition: ts.Expression, env: Env, depth = 0): ts.Node | null {
    const node = unwrap(condition)
    if (truthOf(reader.evaluate(node, env)) !== null) {
      return null
    }
    if (isNot(node)) {
      return unreadCheckIn(node.operand, env, depth)
    }
    if (isLogical(node)) {
      for (const part of operandsOf(node)) {
        const unread = unreadCheckIn(part, env, depth)
        if (unread) {
          return unread
        }
      }
      return null
    }
    const from = ts.isIdentifier(node) && depth < MAX_SELF ? reader.initializerOf(node, env) : null
    const isUnread = from?.key === null ? unreadCheckIn(from.node, from.env, depth + 1) !== null : checksPath(node, env)
    return isUnread ? node : null
  }

  /** Whether a condition is about the address that is open, in `middleware` or `proxy`. */
  function checksPath(node: ts.Node, env: Env, depth = 0): boolean {
    const isPath = (inner: ts.Node): boolean => {
      if (ts.isPropertyAccessExpression(inner)) {
        return isPathOf(inner.name.text, inner, inner.expression, env)
      }
      if (ts.isCallExpression(inner) && isRouteMatcher(inner.expression, env)) {
        return true
      }
      const from = ts.isIdentifier(inner) && depth < MAX_SELF ? reader.initializerOf(inner, env, true) : null
      return (
        ts.isIdentifier(inner) &&
        from !== null &&
        ((from.key !== null && isPathOf(from.key, inner, from.node, from.env)) || checksPath(from.node, from.env, depth + 1))
      )
    }
    // Also in callbacks, as in `paths.some((path) => pathname.startsWith(path))`.
    return contains(node, isPath, true)
  }

  /** Whether `read` gives the text of the open address, as a property of `object` with this name. */
  function isPathOf(name: string, read: ts.Expression, object: ts.Expression, env: Env): boolean {
    if (name === 'pathname' || name === 'href') {
      return isRequestAddress(reader.originalOf(object, env))
    }
    // `new URL('/api/user', request.url)` only makes another address from it.
    const isInUrl = ts.isNewExpression(read.parent)
    const request = name === 'url' && !isInUrl ? reader.originalOf(object, env) : UNKNOWN
    return request.is === 'object' && isRequestAddress(request.props.get('url') ?? UNKNOWN)
  }

  /** `createRouteMatcher(['/admin(.*)'])` of Clerk gives a function that checks the path of a request. */
  function isRouteMatcher(callee: ts.Expression, env: Env): boolean {
    const from = ts.isIdentifier(callee) ? reader.initializerOf(callee, env) : null
    const made = from?.key === null ? unwrap(from.node) : null
    if (!from || !made || !ts.isCallExpression(made)) {
      return false
    }
    const maker = reader.evaluate(made.expression, from.env)
    return maker.is === 'package' && maker.name.endsWith('#createRouteMatcher')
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
    if (ts.isTryStatement(statement)) {
      const { tryBlock, catchClause, finallyBlock } = statement
      const isTried = collectEnds(tryBlock, env, depth, found)
      const isCaught = !catchClause || collectEnds(catchClause.block, env, depth, found)
      return collectEnds(finallyBlock, env, depth, found) || (isTried && isCaught)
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
    const isAnswered = ts.isIdentifier(value) ? answerIn(value, env) !== null : ts.isCallExpression(value) && isAnswer(value, env)
    return isAnswered ? 'answered' : (endOfCall(value, env, depth) ?? 'back')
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

  /** The answer in a constant, as in `const response = NextResponse.redirect(url)`. */
  function answerIn(name: ts.Identifier, env: Env): { call: ts.CallExpression; env: Env } | null {
    const from = reader.initializerOf(name, env)
    const call = from?.key === null ? unwrap(from.node) : null
    return from && call && ts.isCallExpression(call) && isAnswer(call, from.env) ? { call, env: from.env } : null
  }

  /** What is known after a statement that ends the code in some cases. */
  function guardsAfter(statement: ts.Statement | undefined, env: Env): Guard[] {
    if (!statement || ts.isVariableStatement(statement) || ts.isExpressionStatement(statement)) {
      return []
    }
    if (ts.isBlock(statement)) {
      return statement.statements.flatMap((inner) => guardsAfter(inner, env))
    }
    if (ts.isIfStatement(statement)) {
      const { expression, thenStatement, elseStatement } = statement
      const truth = truthOf(reader.evaluate(expression, env))
      if (truth !== null) {
        return guardsAfter(truth ? thenStatement : elseStatement, env)
      }
      const then = endOf(thenStatement, env)
      const other = endOf(elseStatement, env)
      if (then && other) {
        return []
      }
      if (then) {
        return [...guardsOf(expression, false, env, then !== 'back'), ...guardsAfter(elseStatement, env)]
      }
      if (other) {
        return [...guardsOf(expression, true, env, other !== 'back'), ...guardsAfter(thenStatement, env)]
      }
    }
    // The code does not show clearly which visitors went back, as in a loop.
    const isClear = endOf(statement, env) !== null || !canGoBack(statement, env)
    return isClear ? [] : [{ ...UNCLEAR, unreadPath: () => unreadPathIn(statement, env) }]
  }

  function canGoBack(statement: ts.Statement, env: Env): boolean {
    const found = new Set<End>()
    collectEnds(statement, env, 0, found)
    return found.has('back')
  }

  /** The check of the open address that decides whether a statement goes back, when it cannot be read. */
  function unreadPathIn(statement: ts.Statement | undefined, env: Env): ts.Node | null {
    if (!statement || ts.isReturnStatement(statement) || !canGoBack(statement, env)) {
      return null
    }
    if (ts.isBlock(statement)) {
      for (const inner of statement.statements) {
        const node = unreadPathIn(inner, env)
        if (node) {
          return node
        }
      }
      return null
    }
    if (ts.isIfStatement(statement)) {
      const { expression, thenStatement, elseStatement } = statement
      const truth = truthOf(reader.evaluate(expression, env))
      if (truth !== null) {
        return unreadPathIn(truth ? thenStatement : elseStatement, env)
      }
      return unreadCheckIn(expression, env) ?? unreadPathIn(thenStatement, env) ?? unreadPathIn(elseStatement, env)
    }
    if (ts.isTryStatement(statement)) {
      const { tryBlock, catchClause, finallyBlock } = statement
      return unreadPathIn(tryBlock, env) ?? unreadPathIn(catchClause?.block, env) ?? unreadPathIn(finallyBlock, env)
    }
    return checksPath(statement, env) ? statement : null
  }

  /** What an answer sends visitors to. The code often changes the path of the open address first. */
  function targetOfAnswer(call: ts.CallExpression, env: Env): Value {
    const [first] = call.arguments
    if (!first) {
      return UNKNOWN
    }
    const from = ts.isIdentifier(first) ? reader.initializerOf(first, env) : null
    const before: ts.Statement[] = []
    for (let node: ts.Node = call; node !== env.node && !ts.isSourceFile(node); node = node.parent) {
      const { parent } = node
      if (ts.isBlock(parent)) {
        before.unshift(...parent.statements.slice(0, parent.statements.indexOf(node as ts.Statement)))
      }
    }
    const start = from?.key === null ? targetOf(from.node, from.env) : { value: reader.evaluate(first, env), isElsewhere: false }
    return before.reduce((target, statement) => afterStatement(statement, first.getText(), target, env), start).value
  }

  function targetOf(expression: ts.Expression, env: Env): Target {
    const value = reader.evaluate(expression, env)
    return { value, isElsewhere: ts.isNewExpression(unwrap(expression)) && !isRequestAddress(value) }
  }

  /** What the address with a name is after a statement that can change it. */
  function afterStatement(statement: ts.Statement, name: string, target: Target, env: Env): Target {
    const after = (inner: ts.Statement, start = target): Target => afterStatement(inner, name, start, env)
    /** What it is after one of several ways. The ones that end the code do not get here. */
    const afterOneOf = (ways: ReadonlyArray<ts.Statement | undefined>): Target => {
      const targets = [...new Set(ways.filter((way) => endOf(way, env) === null).map((way) => (way ? after(way) : target)))]
      const [only = target] = targets
      return targets.length < 2
        ? only
        : { value: either(targets.map(({ value }) => value)), isElsewhere: targets.some(({ isElsewhere }) => isElsewhere) }
    }
    /** Whether the name means another variable at a node, as after `const url = …` in a block around it. */
    const isShadowed = (node: ts.Node): boolean => {
      const [variable = name] = name.split('.')
      for (let around = node; around !== statement.parent; around = around.parent) {
        if (declaresName(around, variable)) {
          return true
        }
      }
      return false
    }
    if (ts.isBlock(statement)) {
      return isShadowed(statement) ? target : statement.statements.reduce((start, inner) => after(inner, start), target)
    }
    if (ts.isIfStatement(statement)) {
      const truth = truthOf(reader.evaluate(statement.expression, env))
      const { thenStatement, elseStatement } = statement
      return afterOneOf(truth === null ? [thenStatement, elseStatement] : [truth ? thenStatement : elseStatement])
    }
    if (ts.isTryStatement(statement)) {
      const { tryBlock, catchClause, finallyBlock } = statement
      const tried = afterOneOf(catchClause ? [tryBlock, catchClause.block] : [tryBlock])
      return finallyBlock ? after(finallyBlock, tried) : tried
    }
    if (ts.isVariableStatement(statement)) {
      const made = statement.declarationList.declarations.find((declaration) => declaration.name.getText() === name)
      return made?.initializer ? targetOf(made.initializer, env) : target
    }
    if (ts.isExpressionStatement(statement)) {
      return afterChange(statement.expression, name, target, env)
    }
    if (ts.isFunctionDeclaration(statement)) {
      return target
    }
    // In a loop or a `switch`, the code does not show which change comes last.
    const isChanged = contains(
      statement,
      (node) => ts.isBinaryExpression(node) && afterChange(node, name, target, env) !== target && !isShadowed(node)
    )
    return isChanged ? { value: UNKNOWN, isElsewhere: true } : target
  }

  function afterChange(change: ts.Expression, name: string, target: Target, env: Env): Target {
    if (!ts.isBinaryExpression(change)) {
      return target
    }
    const { left, operatorToken, right } = change
    if (operatorToken.kind < ts.SyntaxKind.FirstAssignment || operatorToken.kind > ts.SyntaxKind.LastAssignment) {
      return target
    }
    const isNew = operatorToken.kind === ts.SyntaxKind.EqualsToken
    const changed = left.getText()
    if (changed === name) {
      return isNew ? targetOf(right, env) : { value: UNKNOWN, isElsewhere: true }
    }
    if (changed === `${name}.pathname`) {
      // A new path on another website opens no page.
      return { ...target, value: isNew && !target.isElsewhere ? reader.evaluate(right, env) : UNKNOWN }
    }
    // A changed query, as in `url.search = ''`, leaves the path as it is.
    return ['host', 'hostname', 'href'].some((part) => changed === `${name}.${part}`)
      ? { value: UNKNOWN, isElsewhere: true }
      : target
  }

  return { guardsOf, guardsAfter, checksPath, endOf, isAnswer, answerIn, targetOfAnswer }
}
