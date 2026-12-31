import * as ts from 'typescript'
import type { SignInState } from '../../../shared/graph'
import { unwrap } from '../../graph/uses'
import { contains, fixedText, truthOf, type Env, type Reader } from '../../graph/values'

/** `ready` is a condition that only waits for the answer, such as `!isLoading`. Null is any other condition. */
export type Reading = SignInState | 'ready' | null

/** One condition that has to hold, or not to hold, for the code behind it to run. */
export type Part = { node: ts.Expression; holds: boolean; env: Env }

/** Words before the user or session that do not change who is meant. `find` is missing, because it looks someone up. */
const LEADING = /^(get|fetch|load|read|use|require|validate|verify|current|server|auth|authenticated|my|the)$/
const VISITOR = /^(signedin|loggedin)?(user|session|viewer)(user|session|id|token|cookie|data)?$/
const SIGNED_IN = /^(is|has|user|are)*(signedin|loggedin|authenticated|authed)$|^isauth$|^has(valid|active)?(user|session)$/
const SIGNED_OUT = /^(is|user)*(signedout|loggedout|unauthenticated)$/
/** What an object such as `session` or the answer of `getUser()` is asked for without asking for something else. */
const SAME_VISITOR = /^(value|data|id|claims)$/
/** Objects whose `user` or `session` is the visitor. The user of a comment is not. */
const HOLDERS = /^(auth|data|req|request|ctx|context|state|locals|result|res|response|store)$/i
/** What tells one user from another in a call such as `getUser(params.id)`. */
const LOOKS_UP = /^(params|searchParams|props|slug|email|username|handle|name)$|^id$|Id$/
/** Cookies with `session` in their name that say nothing about signing in. */
const OTHER_COOKIE = /checkout|cart|guest|anonymous|payment|order|chat|game/i
const MAX_STEPS = 12

/**
 * The one place that decides whether a condition is about a visitor who is signed in or not.
 *
 * It is clear only when all of the condition is about a missing or present user or session, and the code says so by name:
 * - a name such as `user`, `session`, `currentUser`, `userId` or `isSignedIn`, or a constant that gets such a value;
 * - a call such as `getUser()` or `getServerSession(options)`, but not one that looks up some user, as `getUser(params.id)`;
 * - the `user` or `session` of the answer of such a call, or its `value`, `data` or `id`;
 * - a cookie whose name ends with `session`, `session-token` or `session-id`;
 * - a status that is compared with `authenticated` or `unauthenticated`.
 *
 * Waiting for the answer, as in `!isLoading && !user`, changes nothing. Everything else in a condition, such as
 * `!user || !user.isAdmin`, makes it unclear. An unclear condition is never called sign-in.
 *
 * A check in another function, such as `requireUser()`, needs no rule of its own: that function is read like all others,
 * so the condition is the one in front of its own redirect.
 */
export function createSignInRule(reader: Reader) {
  /** What a condition says about the visitor when it holds, or when it does not hold. */
  function read(expression: ts.Expression, holds: boolean, env: Env, steps = 0): Reading {
    const node = withoutAwait(expression)
    if (steps > MAX_STEPS) {
      return null
    }
    if (isNot(node)) {
      return read(node.operand, !holds, env, steps + 1)
    }
    if (isLogical(node)) {
      const isAll = needsAll(node, holds)
      const readings = operandsOf(node)
        .filter((part) => truthOf(reader.evaluate(part, env)) === null)
        .map((part) => read(part, holds, env, steps + 1))
      const said = isAll ? readings.filter((reading) => reading !== 'ready') : readings
      return said.length > 0 ? agreed(said) : (readings[0] ?? null)
    }
    if (ts.isBinaryExpression(node)) {
      return readComparison(node, holds, env, steps)
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Boolean') {
      const [first] = node.arguments
      return first ? read(first, holds, env, steps + 1) : null
    }
    const name = nameOf(node)
    if (name !== null && /(loading|pending)$/i.test(name)) {
      return holds ? null : 'ready'
    }
    if (name !== null && /^(is)?(loaded|ready|mounted|hydrated)$/i.test(name)) {
      return holds ? 'ready' : null
    }
    const state = stateOf(node, env, steps)
    if (state !== null) {
      return holds ? state : opposite(state)
    }
    const found = ts.isIdentifier(node) ? reader.initializerOf(node, env) : null
    return found?.key === null ? read(found.node, holds, found.env, steps + 1) : null
  }

  function readComparison(node: ts.BinaryExpression, holds: boolean, env: Env, steps: number): Reading {
    const { kind } = node.operatorToken
    const isEqual = kind === ts.SyntaxKind.EqualsEqualsEqualsToken || kind === ts.SyntaxKind.EqualsEqualsToken
    const isDifferent =
      kind === ts.SyntaxKind.ExclamationEqualsEqualsToken || kind === ts.SyntaxKind.ExclamationEqualsToken
    if (!isEqual && !isDifferent) {
      return null
    }
    const isSame = isEqual === holds
    for (const [subject, other] of [
      [node.left, node.right],
      [node.right, node.left]
    ] as const) {
      const value = reader.evaluate(other, env)
      const text = fixedText(value)
      if (text !== null) {
        return /(status|state)$/i.test(nameOf(withoutAwait(subject)) ?? '') ? readStatus(text, isSame) : null
      }
      if (value.is === 'plain' && typeof value.value !== 'number') {
        // `user === null` is `!user`, and `isSignedIn === false` is `!isSignedIn`.
        return read(subject, (value.value === true) === isSame, env, steps + 1)
      }
    }
    return null
  }

  /** What it says about the visitor when a value is there. */
  function stateOf(expression: ts.Expression, env: Env, steps: number): SignInState | null {
    const node = withoutAwait(expression)
    if (steps > MAX_STEPS) {
      return null
    }
    if (ts.isIdentifier(node)) {
      const found = reader.initializerOf(node, env)
      const named = stateOfName(node.text)
      if (named) {
        // `const [user] = await load()` is an entry of a list, like `rows[0]`.
        const isEntry = found?.key === '' && !givesVisitor(found.node, found.env, steps + 1)
        // Without the steps, `const user = session; const session = user` would never end.
        return isEntry || (found && isOther(found.node, found.env, steps + 1)) ? null : named
      }
      const answer = found?.key ? stateOf(found.node, found.env, steps + 1) : null
      // `const { data, error } = await getUser()`
      return found?.key === 'error' ? answer && opposite(answer) : SAME_VISITOR.test(found?.key ?? '') ? answer : null
    }
    if (ts.isPropertyAccessExpression(node)) {
      const { expression: object, name } = node
      if (SAME_VISITOR.test(name.text)) {
        return stateOf(object, env, steps + 1)
      }
      const named = stateOfName(name.text)
      const isVisitor = HOLDERS.test(nameOf(withoutAwait(object)) ?? '') || stateOf(object, env, steps + 1) !== null
      return isVisitor ? named : null
    }
    if (ts.isCallExpression(node)) {
      const name = nameOf(node)
      if (name === 'get' || name === 'has') {
        return isSessionCookie(node, env) ? 'signed-in' : null
      }
      return name === null || isOther(node, env, steps + 1) ? null : stateOfName(name)
    }
    return null
  }

  /** Whether the entries of a list can be the visitor: only those of `Promise.all` and of hooks such as `useAuthState`. */
  function givesVisitor(list: ts.Expression, env: Env, steps: number): boolean {
    const node = unwrap(list)
    if (ts.isIdentifier(node)) {
      const found = steps < MAX_STEPS ? reader.initializerOf(node, env) : null
      return found?.key === null && givesVisitor(found.node, found.env, steps + 1)
    }
    const call = withoutAwait(node)
    if (!ts.isCallExpression(call)) {
      return false
    }
    return ts.isAwaitExpression(node)
      ? unwrap(call.expression).getText() === 'Promise.all'
      : /^use[A-Z]/.test(nameOf(call) ?? '')
  }

  /** `cookies().get('depot-session')` */
  function isSessionCookie(call: ts.CallExpression, env: Env): boolean {
    const callee = unwrap(call.expression)
    const [first] = call.arguments
    if (!ts.isPropertyAccessExpression(callee) || !first || !/cookie/i.test(callee.expression.getText())) {
      return false
    }
    const name = fixedText(reader.evaluate(first, env))
    return name !== null && /session([-_.]?(token|id))?$/i.test(name) && !OTHER_COOKIE.test(name)
  }

  /** Whether a value is some user that the code looks up, or belongs to something else, as in `const { user } = post`. */
  function isOther(expression: ts.Expression, env: Env, steps: number): boolean {
    const node = withoutAwait(expression)
    if (ts.isElementAccessExpression(node)) {
      // `session['user']` is like `session.user`, but `rows[0]` is an entry of a list.
      return !ts.isStringLiteralLike(node.argumentExpression) || isOther(node.expression, env, steps + 1)
    }
    if (ts.isTaggedTemplateExpression(node)) {
      // A query, such as sql`select …`.
      return true
    }
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      return !HOLDERS.test(nameOf(node) ?? '') && stateOf(node, env, steps + 1) === null
    }
    if (!ts.isCallExpression(node)) {
      return false
    }
    // Also in a chain such as `db.select().from(users).limit(1)`.
    const isFound = contains(
      node,
      (inner) => ts.isCallExpression(inner) && /^(find|query|select)/i.test(nameOf(inner) ?? '')
    )
    return isFound || node.arguments.some((item) => looksUp(item, env, steps))
  }

  /** Each piece of code is read once. Reading it for every name that leads to it can take minutes. */
  function looksUp(argument: ts.Node, env: Env, steps: number, seen = new Set<ts.Node>()): boolean {
    if (seen.has(argument)) {
      return false
    }
    // In options that a name leads to, the names of properties in a call such as `GitHub({ clientId: … })` say nothing
    // about which user is meant. The `params` in `eq(users.slug, params.slug)` still do.
    const isOptions = seen.size > 0 && ts.isObjectLiteralExpression(unwrap(argument as ts.Expression))
    seen.add(argument)
    return contains(argument, (inner) => {
      if (!ts.isIdentifier(inner)) {
        return false
      }
      if (isOptions && isInCall(inner, argument)) {
        return !isPropertyName(inner) && !ts.isShorthandPropertyAssignment(inner.parent) && LOOKS_UP.test(inner.text)
      }
      const found = steps < MAX_STEPS && !isPropertyName(inner) ? reader.initializerOf(inner, env) : null
      return LOOKS_UP.test(inner.text) || (found !== null && looksUp(found.node, found.env, steps + 1, seen))
    })
  }

  /** The conditions that all have to be met, so each one can be read on its own. The ones that are known are left out. */
  function partsOf(expression: ts.Expression, holds: boolean, env: Env, steps = 0): Part[] {
    const node = withoutAwait(expression)
    if (truthOf(reader.evaluate(node, env)) !== null) {
      return []
    }
    if (steps <= MAX_STEPS) {
      if (isNot(node)) {
        return partsOf(node.operand, !holds, env, steps + 1)
      }
      if (isLogical(node) && needsAll(node, holds)) {
        return operandsOf(node).flatMap((part) => partsOf(part, holds, env, steps + 1))
      }
      const found = ts.isIdentifier(node) && read(node, holds, env) === null ? reader.initializerOf(node, env) : null
      if (found?.key === null) {
        return partsOf(found.node, holds, found.env, steps + 1)
      }
    }
    return [{ node, holds, env }]
  }

  return { read, partsOf }
}

function stateOfName(name: string): SignInState | null {
  const words = name.split(/(?<=[a-z\d])(?=[A-Z])|[^A-Za-z\d]+/).map((word) => word.toLowerCase())
  const whole = words.join('')
  if (SIGNED_OUT.test(whole)) {
    return 'signed-out'
  }
  const start = words.findIndex((word) => !LEADING.test(word))
  const isVisitor = start >= 0 && VISITOR.test(words.slice(start).join(''))
  return isVisitor || SIGNED_IN.test(whole) ? 'signed-in' : null
}

function readStatus(text: string, isSame: boolean): Reading {
  if (text === 'authenticated') {
    return isSame ? 'signed-in' : 'signed-out'
  }
  if (text === 'loading') {
    return isSame ? null : 'ready'
  }
  // Any other status than `unauthenticated` can also be `loading`.
  return text === 'unauthenticated' && isSame ? 'signed-out' : null
}

function opposite(state: SignInState): SignInState {
  return state === 'signed-in' ? 'signed-out' : 'signed-in'
}

function agreed(readings: readonly Reading[]): Reading {
  const [first = null] = readings
  return readings.every((reading) => reading === first) ? first : null
}

/** The last name of an expression: `user` for `session.user` and `getUser` for `client.getUser()`. */
function nameOf(expression: ts.Expression): string | null {
  const node = ts.isCallExpression(expression) ? unwrap(expression.expression) : expression
  return ts.isIdentifier(node) ? node.text : ts.isPropertyAccessExpression(node) ? node.name.text : null
}

/** Whether a name is only the one of a property, as in `data.user` or `{ user: … }`, so no variable is meant. */
function isPropertyName(name: ts.Identifier): boolean {
  const { parent } = name
  return (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === name
}

/** Whether a node stands in a call inside of `around`. */
function isInCall(node: ts.Node, around: ts.Node): boolean {
  for (let current = node; current !== around && !ts.isSourceFile(current); current = current.parent) {
    if (ts.isCallExpression(current)) {
      return true
    }
  }
  return false
}

function withoutAwait(expression: ts.Expression): ts.Expression {
  let node = unwrap(expression)
  while (ts.isAwaitExpression(node)) {
    node = unwrap(node.expression)
  }
  return node
}

export function isNot(node: ts.Expression): node is ts.PrefixUnaryExpression {
  return ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken
}

export function isLogical(node: ts.Expression): node is ts.BinaryExpression {
  return (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  )
}

/** `a && b` needs both when it holds, and `a || b` needs both to fail when it does not. */
function needsAll(node: ts.BinaryExpression, holds: boolean): boolean {
  return (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) === holds
}

/** The parts of `a && b && c`, without going deeper for each one. */
export function operandsOf(node: ts.BinaryExpression): ts.Expression[] {
  const { kind } = node.operatorToken
  const parts: ts.Expression[] = []
  let current: ts.Expression = node
  while (ts.isBinaryExpression(current) && current.operatorToken.kind === kind) {
    parts.push(current.right)
    current = unwrap(current.left)
  }
  return [current, ...parts.reverse()]
}
