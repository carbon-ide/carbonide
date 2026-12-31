import * as ts from 'typescript'
import type { Pattern } from '../../graph/patterns'
import { lineOf, unwrap } from '../../graph/uses'
import {
  fixedText,
  optionsOf,
  sureEntriesOf,
  type Env,
  type ObjectValue,
  type Reader,
  type TextPart,
  type Value
} from '../../graph/values'
import { destinationParts, pathPattern } from './paths'
import { isConfigFile } from './routes'

export type Place = { file: string; line: number }

/** An entry of `redirects`. Without a pattern, only the place of what cannot be read is known. */
export type ConfigRedirect = Place &
  (
    | {
        pattern: Pattern
        destination: TextPart[]
        /** False when it is only for some visitors, such as the ones with a cookie, or when it can be missing. */
        isSure: boolean
        /** Whether its addresses are written with the `basePath`, because of `basePath: false`. */
        isWithBase: boolean
      }
    | { pattern: null }
  )

export type NextConfig = {
  /** The path of the config file. */
  file: string | null
  /** Empty when it is not a fixed text. */
  basePath: string
  redirects: ConfigRedirect[]
}

export function readNextConfig(files: readonly string[], reader: Reader): NextConfig {
  const file = files.find((path) => isConfigFile(path) && path.startsWith('next.config.'))
  const env = file === undefined ? null : reader.fileEnv(file)
  if (file === undefined || !env) {
    return { file: null, basePath: '', redirects: [] }
  }
  const exported = env.node.getSourceFile().statements.flatMap((statement) => exportedBy(statement)).at(-1)
  const configs = exported
    ? configsOf(exported, env, reader, new Set())
    : configsIn(reader.exported(file, 'default'), reader)
  const found = new Set(
    configs.flatMap(({ props }) => {
      const text = fixedText(props.get('basePath'))
      return text === null ? [] : [text]
    })
  )
  return {
    file,
    basePath: found.size === 1 ? ([...found][0] ?? '') : '',
    redirects: configs.flatMap(({ props }) => {
      const redirects = props.get('redirects')
      return redirects ? redirectsOf(redirects, reader, { file, line: 1 }, configs.length === 1) : []
    })
  }
}

/** `isOnly` is false when the config is one of several, so its redirects may not be there. */
function redirectsOf(value: Value, reader: Reader, start: Place, isOnly: boolean): ConfigRedirect[] {
  const options = optionsOf(value)
  return options.flatMap((option): ConfigRedirect[] => {
    if (option.is !== 'function') {
      return [{ ...start, pattern: null }]
    }
    const place = placeOf(option.node)
    const lists = optionsOf(reader.resultOf(option, []))
    return lists.flatMap((list): ConfigRedirect[] => {
      if (list.is !== 'list') {
        return [{ ...place, pattern: null }]
      }
      const isOnlyList = isOnly && options.length === 1 && lists.length === 1
      const sure = sureEntriesOf(list)
      return list.items.flatMap((item) => {
        const entries = optionsOf(item)
        return entries.map((entry) => redirectOf(entry, place, isOnlyList && sure.has(item) && entries.length === 1))
      })
    })
  })
}

/** `isThere` is false when only the running app knows whether it has the entry. */
function redirectOf(entry: Value, start: Place, isThere: boolean): ConfigRedirect {
  if (entry.is !== 'object') {
    return { ...start, pattern: null }
  }
  const [source, destination] = [entry.props.get('source'), entry.props.get('destination')]
  const node = [destination, source].flatMap((value) => (value?.is === 'text' && value.at ? [value.at] : []))[0]
  const place = node ? placeOf(node) : start
  const [from, to] = [fixedText(source), fixedText(destination)]
  const pattern = from === null ? null : pathPattern(from)
  if (!pattern || to === null) {
    return { ...place, pattern: null }
  }
  const isSure = isThere && !entry.isOpen && !entry.props.has('has') && !entry.props.has('missing')
  const basePath = entry.props.get('basePath')
  const isWithBase = basePath?.is === 'plain' && basePath.value === false
  return { ...place, pattern, destination: destinationParts(to), isSure, isWithBase }
}

export function placeOf(node: ts.Node): Place {
  const source = node.getSourceFile()
  return { file: source.fileName, line: lineOf(source, node.getStart(source)) }
}

/** The value of `export default …` or `module.exports = …`. */
function exportedBy(statement: ts.Statement): ts.Expression[] {
  if (ts.isExportAssignment(statement)) {
    return [statement.expression]
  }
  const expression = ts.isExpressionStatement(statement) ? statement.expression : null
  const isCommon =
    expression !== null &&
    ts.isBinaryExpression(expression) &&
    expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    expression.left.getText() === 'module.exports'
  return isCommon ? [expression.right] : []
}

/** The configs that an expression can be. A call of a package, such as `withPlugin(options)(config)`, passes one on. */
function configsOf(expression: ts.Expression, env: Env, reader: Reader, seen: Set<ts.Node>): ObjectValue[] {
  const node = unwrap(expression)
  if (seen.has(node)) {
    return []
  }
  seen.add(node)
  const found = configsIn(reader.evaluate(node, env), reader)
  if (found.length > 0) {
    return found
  }
  if (ts.isCallExpression(node)) {
    for (const argument of node.arguments) {
      const inner = configsOf(argument, env, reader, seen)
      if (inner.length > 0) {
        return inner
      }
    }
  } else if (ts.isIdentifier(node)) {
    const variable = node
      .getSourceFile()
      .statements.flatMap((statement) => (ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : []))
      .find(({ name }) => ts.isIdentifier(name) && name.text === node.text)
    return variable?.initializer ? configsOf(variable.initializer, env, reader, seen) : []
  }
  return []
}

/** A config is an object, or a function that gives one. */
function configsIn(value: Value, reader: Reader): ObjectValue[] {
  return optionsOf(value)
    .flatMap((option) => (option.is === 'function' ? optionsOf(reader.resultOf(option, null)) : [option]))
    .flatMap((option) => (option.is === 'object' ? [option] : []))
}
