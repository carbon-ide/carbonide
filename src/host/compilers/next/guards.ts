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
  /** Set when it checks the address that is open in a way that cannot be read. */
  unreadPath: ts.Node | null
}

/** When a redirect runs: for everyone, for some visitors, or when the code does not show clearly for whom. */
export type When = 'always' | 'unclear' | SignInState

/** A condition that the code does not show. */
export const UNCLEAR: Guard = { reading: null, isSentAway: false, unreadPath: null }

/** Calls that end the code around them, so what follows is only for the others. */
const ENDS = /^next\/navigation#(redirect|permanentRedirect|notFound|unauthorized|forbidden)$/

export function whenOf(guards: readonly Guard[]): { when: When; unreadPath: ts.Node | null } {
  // After some visitors are sent away, the code is for everyone who is left, unless that says who is signed in.
  const left = guards.filter(({ reading, isSentAway }) => reading !== 'ready' && !(isSentAway && reading === null))
  const reading = left[0]?.reading ?? null
  const isClear = reading !== null && reading !== 'ready' && left.every((guard) => guard.reading === reading)
  return {
    when: left.length === 0 ? 'always' : isClear ? reading : 'unclear',
    unreadPath: left.find(({ unreadPath }) => unreadPath)?.unreadPath ?? null
  }
}

/** When code runs that is reached in two ways. A clear way counts more than one that the code does not show. */
export function eitherWhen(left: When, right: When): When {
  if (left === right || right === 'unclear') {
    return left
  }
  return left === 'unclear' ? right : 'always'
}

/**
 * Reads the conditions around code. `dataFunctions` are the ones such as `getServerSideProps`, which send visitors on with
 * what they give back.
 */
export function createGuards(reader: Reader, dataFunctions: ReadonlySet<ts.Node>) {
  const rule = createSignInRule(reader)

  /** What is known where a condition holds, or where it does not. */
  function guardsOf(condition: ts.Expression, holds: boolean, env: Env, isSentAway = false): Guard[] {
    return rule.partsOf(condition, holds, env).map((part) => {
      const reading = rule.read(part.node, part.holds, part.env)
      return { reading, isSentAway, unreadPath: reading === null && checksPath(part.node, part.env) ? part.node : null }
    })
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

  /** How a statement always ends the code around it: by sending the visitor away, by going back, or not at all. */
  function endOf(statement: ts.Statement | undefined, env: Env, depth = 0): 'away' | 'back' | null {
    if (!statement) {
      return null
    }
    if (ts.isBlock(statement)) {
      for (const inner of statement.statements) {
        const end = endOf(inner, env, depth)
        if (end) {
          return end
        }
      }
      return null
    }
    if (ts.isThrowStatement(statement)) {
      return 'away'
    }
    if (ts.isReturnStatement(statement)) {
      return statement.expression && isSending(statement.expression, env, depth) ? 'away' : 'back'
    }
    if (ts.isExpressionStatement(statement)) {
      return isEnding(statement.expression, env, depth) ? 'away' : null
    }
    if (ts.isIfStatement(statement)) {
      const then = endOf(statement.thenStatement, env, depth)
      const other = endOf(statement.elseStatement, env, depth)
      return then && other ? (then === other ? then : 'back') : null
    }
    return null
  }

  /** A call of `redirect`, or of a function that always ends with one. */
  function isEnding(expression: ts.Expression, env: Env, depth: number): boolean {
    const outer = unwrap(expression)
    const call = ts.isAwaitExpression(outer) ? unwrap(outer.expression) : outer
    if (!ts.isCallExpression(call) || depth >= MAX_SELF) {
      return false
    }
    const callee = reader.evaluate(call.expression, env)
    if (callee.is === 'package') {
      return ENDS.test(callee.name)
    }
    const body = callee.is === 'function' ? callee.node.body : undefined
    return callee.is === 'function' && !!body && ts.isBlock(body) && endOf(body, reader.callOf(callee, null), depth + 1) === 'away'
  }

  function isSending(expression: ts.Expression, env: Env, depth: number): boolean {
    const value = unwrap(expression)
    if (ts.isObjectLiteralExpression(value)) {
      return dataFunctions.has(env.node) && value.properties.some((item) => item.name?.getText() === 'redirect')
    }
    return (ts.isCallExpression(value) && isAnswer(value, env)) || isEnding(value, env, depth)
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
      return other ? [] : [...guardsOf(expression, false, env, then === 'away'), ...guardsAfter(elseStatement, env)]
    }
    return other ? guardsOf(expression, true, env, other === 'away') : []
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
