import * as ts from 'typescript'
import { calledName, nameOf, plain, type SourceCode } from './sourceCode'

/**
 * The method of a request. One argument decides it: the second one of `fetch`, or the one that a helper of the project hands
 * on. Only that argument is read, and a request whose method is not clear gets none.
 */

/** A part of an address that is only known when the app runs is null. */
export type TextPart = string | null
export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
/** More ways to write one address than this are not followed. */
const MAX_ADDRESSES = 8

type LookUp = SourceCode['lookUp']

/** The value of a name where it is used. Null when it can have several, or when it is not in the code. */
function valueOf(node: ts.Expression, lookUp: LookUp, depth: number): ts.Expression | null {
  const found = ts.isIdentifier(node) && depth < 3 ? lookUp(node.text, node) : null
  return found && 'value' in found ? found.value : null
}

export function textsOf(node: ts.Expression, lookUp: LookUp, depth = 0): TextPart[][] {
  const own = plain(node)
  if (ts.isStringLiteralLike(own)) {
    return [[own.text]]
  }
  if (ts.isConditionalExpression(own)) {
    return [...textsOf(own.whenTrue, lookUp, depth), ...textsOf(own.whenFalse, lookUp, depth)]
  }
  const join = (left: TextPart[][], right: TextPart[][]): TextPart[][] =>
    left.length * right.length > MAX_ADDRESSES ? [[null]] : left.flatMap((a) => right.map((b) => [...a, ...b]))
  if (ts.isTemplateExpression(own)) {
    return own.templateSpans.reduce(
      (texts, { expression, literal }) => join(join(texts, textsOf(expression, lookUp, depth)), [[literal.text]]),
      [[own.head.text]] as TextPart[][]
    )
  }
  if (ts.isBinaryExpression(own) && own.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return join(textsOf(own.left, lookUp, depth), textsOf(own.right, lookUp, depth))
  }
  const value = valueOf(own, lookUp, depth)
  return value ? textsOf(value, lookUp, depth + 1) : [[null]]
}

function objectOf(node: ts.Expression, lookUp: LookUp, depth = 0): ts.ObjectLiteralExpression | null {
  const own = plain(node)
  const value = valueOf(own, lookUp, depth)
  return ts.isObjectLiteralExpression(own) ? own : value && objectOf(value, lookUp, depth + 1)
}

/** `POST` for `axios.post(…)`. */
export function axiosMethod({ expression }: ts.CallExpression): string | null {
  const isAxios = ts.isPropertyAccessExpression(expression) && nameOf(expression.expression) === 'axios'
  const method = isAxios ? expression.name.text.toUpperCase() : ''
  return METHODS.includes(method) ? method : null
}

/** The argument that decides the method: the method itself, or the options that can have one. */
type Given = { /** The function that gets it. */ owner: ts.Node | null; at: number; isOptions: boolean }

/** The methods that a request can have. With `given`, they only count when that argument names no other one. */
export type Sent = { methods: string[]; given: Given | null }

/** How `fetch` takes its method. */
const FETCH: Sent = { methods: ['GET'], given: { owner: null, at: 1, isOptions: true } }
/** A function that is not clear. Only a method that stands in its options counts. */
export const UNKNOWN: Sent = { ...FETCH, methods: [] }

const isNothing = (node: ts.Expression): boolean => node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === 'undefined')

/** The code can still set the method of an object that has a name. */
const isChanged = (node: ts.Expression): boolean =>
  ts.isIdentifier(node) &&
  new RegExp(`(?<![\\w$])${node.text.replaceAll('$', '\\$')}\\.method\\s*=(?!=)`).test(node.getSourceFile().text)

/** The value in front of `??` or `||`, and the one behind it. */
function withDefault(node: ts.Expression): [ts.Expression, ts.Expression | null] {
  const isDefault =
    ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)
  return isDefault ? [plain(node.left), node.right] : [node, null]
}

/** A parameter that a value comes from, with the value that it has when nobody gives one. */
type Parameter = Omit<Given, 'isOptions'> & { /** Whether it is only the `method` of it. */ isMethod: boolean; otherwise: ts.Expression | null }

function parameterOf(node: ts.Expression, lookUp: LookUp): Parameter | null {
  if (ts.isPropertyAccessExpression(node)) {
    const object = node.name.text === 'method' ? parameterOf(plain(node.expression), lookUp) : null
    return object && !object.isMethod ? { ...object, isMethod: true, otherwise: null } : null
  }
  const found = ts.isIdentifier(node) ? lookUp(node.text, node) : null
  if (found && 'owner' in found) {
    const { initializer, dotDotDotToken } = found.owner.parameters[found.parameter]!
    return dotDotDotToken ? null : { owner: found.owner, at: found.parameter, isMethod: false, otherwise: initializer ?? null }
  }
  if (!found || !('element' in found)) {
    return null
  }
  // `{ method = 'GET', ...others }`, as a parameter or as a constant that is made from one.
  const { dotDotDotToken, propertyName, name, initializer, parent: pattern } = found.element
  const isMethod = !dotDotDotToken && nameOf(propertyName ?? name) === 'method'
  if (!ts.isObjectBindingPattern(pattern) || !(dotDotDotToken || isMethod)) {
    return null
  }
  const from = pattern.parent
  const own = { isMethod, otherwise: initializer ?? null }
  if (ts.isParameter(from)) {
    return { owner: from.parent, at: from.parent.parameters.indexOf(from), ...own }
  }
  const object = ts.isVariableDeclaration(from) && from.initializer ? parameterOf(withDefault(plain(from.initializer))[0], lookUp) : null
  return object && !object.isMethod ? { ...object, ...own } : null
}

/** What a request sends when this is its method. `unset` counts when nobody gives one. */
function sentAs(node: ts.Expression, unset: string[], lookUp: LookUp, depth = 0): Sent | null {
  const own = plain(node)
  const value = valueOf(own, lookUp, depth)
  if (value) {
    return sentAs(value, unset, lookUp, depth + 1)
  }
  const [first, behind] = withDefault(own)
  const parameter = parameterOf(first, lookUp)
  const given = parameter && { owner: parameter.owner, at: parameter.at, isOptions: parameter.isMethod }
  const otherwise = parameter ? (parameter.otherwise ?? behind) : own
  if (!otherwise) {
    return { methods: unset, given }
  }
  const texts = textsOf(otherwise, lookUp)
  return texts.some((parts) => parts.includes(null)) ? null : { methods: texts.map((parts) => parts.join('').toUpperCase()), given }
}

/** What a request sends with these options. That is `before` itself when they name no method. */
function sentWith(node: ts.Expression, before: Sent, lookUp: LookUp, depth = 0): Sent | null {
  const own = plain(node)
  if (isNothing(own)) {
    return before
  }
  if (isChanged(own)) {
    return null
  }
  const value = valueOf(own, lookUp, depth)
  if (value) {
    return sentWith(value, before, lookUp, depth + 1)
  }
  const namesNone = (part: ts.Expression): boolean => sentWith(part, before, lookUp, depth) === before
  if (ts.isConditionalExpression(own)) {
    return namesNone(own.whenTrue) && namesNone(own.whenFalse) ? before : null
  }
  if (ts.isBinaryExpression(own) && own.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return namesNone(own.right) ? before : null
  }
  if (ts.isObjectLiteralExpression(own)) {
    let sent: Sent | null = before
    for (const property of own.properties) {
      if (ts.isSpreadAssignment(property)) {
        sent = sent && sentWith(property.expression, sent, lookUp, depth)
      } else if (property.name && nameOf(property.name) === 'method') {
        const method = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : null
        sent = method && sentAs(method, ['GET'], lookUp)
      }
    }
    return sent
  }
  const [first, behind] = withDefault(own)
  const parameter = parameterOf(first, lookUp)
  // Options from two arguments are not clear, and neither are default options with a method.
  const isClear = parameter && !parameter.isMethod && !before.given && [parameter.otherwise, behind].every((part) => !part || namesNone(part))
  return isClear ? { methods: before.methods, given: { owner: parameter.owner, at: parameter.at, isOptions: true } } : null
}

/** What a call sends, by how the called function takes its method. Null when that is not clear. */
export function sentBy(call: ts.CallExpression, { methods, given }: Sent, lookUp: LookUp): Sent | null {
  const before: Sent = { methods, given: null }
  if (!given) {
    return before
  }
  if (call.arguments.slice(0, given.at + 1).some(ts.isSpreadElement)) {
    return null
  }
  const argument = call.arguments[given.at]
  if (!argument || isNothing(argument)) {
    return before
  }
  return given.isOptions ? sentWith(argument, before, lookUp) : sentAs(argument, methods, lookUp)
}

/** How a function that is not one of the project takes its method. */
export function knownSender(call: ts.CallExpression, lookUp: LookUp): Sent {
  const name = calledName(call.expression) ?? ''
  const verb = axiosMethod(call)
  if (verb) {
    return { methods: [verb], given: null }
  }
  if (name.startsWith('useSWR')) {
    // It gets a function that asks for the address. The one of a mutation can use any method.
    return { methods: /^useSWR(Immutable)?$/.test(name) ? ['GET'] : [], given: null }
  }
  if (!/^(fetch|axios|request)$/.test(name)) {
    return UNKNOWN
  }
  // `axios({ url, method })` has its address in the options.
  const [first] = call.arguments
  return first && objectOf(first, lookUp) ? { ...FETCH, given: { owner: null, at: 0, isOptions: true } } : FETCH
}
