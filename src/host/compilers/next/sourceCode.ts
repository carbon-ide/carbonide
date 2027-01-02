import * as ts from 'typescript'
import type { GraphNode } from '../../../shared/graph'

export type CodeNode = GraphNode & { file: string; code: NonNullable<GraphNode['code']> }

/** What a message calls the thing that the other side should do. */
export const ACTION_NAMES = new Set(['action', 'operation', 'type'])

/** Endpoints of the Pages Router. */
export const PAGES_API = /^(src\/)?pages\/api[/.]/

/** In the order of the code. A long sum is nested as deep as it is long, too deep to visit one part inside the other. */
export function visit(root: ts.Node, see: (node: ts.Node) => void): void {
  const waiting = [root]
  for (let node = waiting.pop(); node; node = waiting.pop()) {
    see(node)
    const children: ts.Node[] = []
    node.forEachChild((child) => void children.push(child))
    for (const child of children.reverse()) {
      waiting.push(child)
    }
  }
}

export function nameOf(node: ts.Node): string | null {
  return ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : null
}

/** The last name of what is called, such as `get` for `client.get`. */
export function calledName(node: ts.Expression): string | null {
  return ts.isPropertyAccessExpression(node) ? node.name.text : nameOf(node)
}

export function lineOf(node: ts.Node): number {
  const source = node.getSourceFile()
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
}

export function plain(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)
    ? plain(node.expression)
    : node
}

/** What a name stands for. An `element` is a name in a pattern such as `{ method }`. */
export type Found =
  | { value: ts.Expression }
  | { body: ts.Node }
  | { owner: ts.SignatureDeclaration; parameter: number }
  | { element: ts.BindingElement }

export type SourceCode = {
  sourceOf: (file: string) => ts.SourceFile
  /** The innermost function of the graph around some code. */
  around: (node: ts.Node) => CodeNode | null
  topLevel: (file: string, name: string) => CodeNode | null
  /** What a name stands for at a place in the code. The closest one counts, and a `let` can be anything. */
  lookUp: (name: string, from: ts.Node) => Found | null
}

/** A name can come from a file that only passes it on. Longer chains than this are not followed. */
const MAX_FILES = 6

/** Reads files again where the graph does not say enough. Each file is parsed once, and only when something asks for it. */
export function createSourceCode(
  sources: ReadonlyMap<string, string>,
  nodes: readonly GraphNode[],
  resolveFile: (from: string, spec: string) => string | null
): SourceCode {
  const code = new Map<string, CodeNode[]>()
  for (const node of nodes) {
    if (node.code && node.file !== null && node.kind !== 'class') {
      const own = code.get(node.file)
      if (own) {
        own.push(node as CodeNode)
      } else {
        code.set(node.file, [node as CodeNode])
      }
    }
  }
  const parsed = new Map<string, ts.SourceFile>()
  const sourceOf = (file: string): ts.SourceFile => {
    const source = parsed.get(file) ?? ts.createSourceFile(file, sources.get(file) ?? '', ts.ScriptTarget.Latest, true)
    parsed.set(file, source)
    return source
  }
  const around = (node: ts.Node): CodeNode | null => {
    const line = lineOf(node)
    let best: CodeNode | null = null
    for (const own of code.get(node.getSourceFile().fileName) ?? []) {
      if (own.code.line <= line && own.code.endLine >= line) {
        const isSmaller: boolean = !best || own.code.endLine - own.code.line < best.code.endLine - best.code.line
        best = isSmaller ? own : best
      }
    }
    return best
  }
  const topLevel = (file: string, name: string): CodeNode | null =>
    code.get(file)?.find(({ label, parent }) => label === name && parent === `file:${file}`) ?? null
  const lookUp = (name: string, from: ts.Node, depth = 0): Found | null => {
    for (let at: ts.Node | undefined = from.parent; at; at = at.parent) {
      if (ts.isFunctionLike(at)) {
        const parameter = at.parameters.findIndex((own) => nameOf(own.name) === name)
        if (parameter >= 0) {
          return { owner: at, parameter }
        }
        const element = at.parameters.map((own) => elementOf(own.name, name)).find((own) => own !== null)
        if (element) {
          return { element }
        }
      }
      // The name of a loop or of a `catch` has another value each time.
      const list = ts.isForStatement(at) || ts.isForInStatement(at) || ts.isForOfStatement(at) ? at.initializer : undefined
      const changing = list && ts.isVariableDeclarationList(list) ? [...list.declarations] : ts.isCatchClause(at) ? [at.variableDeclaration] : []
      if (changing.some((own) => own && hasName(own.name, name))) {
        return null
      }
      // The cases of a `switch` share their names.
      const statements =
        ts.isBlock(at) || ts.isSourceFile(at) ? at.statements : ts.isCaseBlock(at) ? at.clauses.flatMap((clause) => [...clause.statements]) : []
      for (const statement of statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
          return statement.body ? { body: statement.body } : null
        }
        for (const own of ts.isVariableStatement(statement) ? statement.declarationList.declarations : []) {
          if (hasName(own.name, name)) {
            const isConst = (ts.getCombinedNodeFlags(own) & ts.NodeFlags.Const) !== 0
            const element = elementOf(own.name, name)
            return !isConst ? null : element ? { element } : own.initializer ? { value: own.initializer } : null
          }
        }
        const names = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined
        const imported = names && ts.isNamedImports(names) ? names.elements.find((own) => own.name.text === name) : undefined
        if (imported && depth < MAX_FILES) {
          const spec = (statement as ts.ImportDeclaration).moduleSpecifier as ts.StringLiteral
          const file = resolveFile(at.getSourceFile().fileName, spec.text)
          const end = file !== null && sources.has(file) ? sourceOf(file).endOfFileToken : null
          return end && lookUp((imported.propertyName ?? imported.name).text, end, depth + 1)
        }
      }
    }
    return null
  }
  return { sourceOf, around, topLevel, lookUp }
}

/** The part of a pattern that gives a name its value. */
function elementOf(binding: ts.BindingName, name: string): ts.BindingElement | null {
  for (const element of ts.isIdentifier(binding) ? [] : binding.elements) {
    if (ts.isBindingElement(element)) {
      const found = nameOf(element.name) === name ? element : elementOf(element.name, name)
      if (found) {
        return found
      }
    }
  }
  return null
}

const hasName = (binding: ts.BindingName, name: string): boolean => nameOf(binding) === name || elementOf(binding, name) !== null
