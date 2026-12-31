import * as ts from 'typescript'
import { fixedText, optionsOf, requestFor, UNKNOWN, type FunctionValue, type Reader, type Value } from '../../graph/values'
import { placeOf, type Place } from './config'
import { pathPattern } from './paths'

export type PathMatcher =
  | { isKnown: true; covers: (address: string) => boolean }
  | { isKnown: false; place: Place }

const ALL: PathMatcher = { isKnown: true, covers: () => true }

/**
 * What the function of `middleware`, `proxy` or a route handler gets when a visitor opens a path. Next.js gives the request
 * first to the function that a file exports. `auth((request) => …)` and others can give it to their callback at another
 * place, so there its name says which one it is.
 */
export function requestArguments(fn: FunctionValue, exported: Value, path: string | null): Value[] {
  const { parameters } = fn.node
  const named = optionsOf(exported).includes(fn)
    ? 0
    : parameters.findIndex(({ name }) => /^_?(req|request)$/i.test(name.getText()))
  return parameters.map((_, index) => (index === Math.max(named, 0) ? requestFor(path) : UNKNOWN))
}

/** The addresses that `middleware` or `proxy` runs for. Without a `matcher`, it runs for all. */
export function readMatcher(file: string, reader: Reader): PathMatcher {
  const node = reader.fileEnv(file)?.node
  const at = node && findMatcher(node)
  if (!at) {
    return ALL
  }
  const unknown: PathMatcher = { isKnown: false, place: placeOf(at) }
  const config = reader.exported(file, 'config')
  const matcher = config.is === 'object' ? config.props.get('matcher') : undefined
  if (!matcher) {
    return unknown
  }
  const entries = (matcher.is === 'list' ? matcher.items : [matcher]).map(readEntry)
  return entries.includes(null)
    ? unknown
    : { isKnown: true, covers: (address) => entries.some((entry) => entry?.isSure && entry.pattern.test(address)) }
}

function readEntry(entry: Value) {
  const source = fixedText(entry.is === 'object' ? entry.props.get('source') : entry)
  const pattern = source === null ? null : pathPattern(source)
  // With a condition, it does not clearly run. Leaving out what the browser loads ahead is no such condition.
  const isSure =
    entry.is !== 'object' || (!entry.isOpen && !entry.props.has('has') && isOnlyPrefetch(entry.props.get('missing')))
  return pattern && { pattern, isSure }
}

function isOnlyPrefetch(missing: Value | undefined): boolean {
  if (!missing) {
    return true
  }
  return (
    missing.is === 'list' &&
    missing.items.every((item) => {
      if (item.is !== 'object' || item.isOpen || fixedText(item.props.get('type')) !== 'header') {
        return false
      }
      const key = fixedText(item.props.get('key'))
      const isPrefetch = !item.props.has('value') || fixedText(item.props.get('value')) === 'prefetch'
      return key === 'next-router-prefetch' || (key === 'purpose' && isPrefetch)
    })
  )
}

/** The `matcher` in `export const config = { … }`. */
function findMatcher(source: ts.Node): ts.Node | null {
  let found: ts.Node | null = null
  const visit = (node: ts.Node): void => {
    const isProperty = ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)
    if (isProperty && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === 'matcher') {
      found ??= node
    }
    ts.forEachChild(node, visit)
  }
  for (const statement of ts.isSourceFile(source) ? source.statements : []) {
    if (
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(({ name }) => name.getText() === 'config')
    ) {
      visit(statement)
    }
  }
  return found
}
