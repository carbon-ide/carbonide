import * as ts from 'typescript'
import { detachFromSource } from './detach'
import { declarationDoc, fileHeaderDoc } from './docs'

export type ParsedFn = {
  name: string
  className: string | null
  isMethod: boolean
  signature: string
  calls: string[]
  doc: string | null
}

export type ParsedClass = {
  name: string
  signature: string
  doc: string | null
}

export type ParsedFile = {
  path: string
  client: boolean
  imports: string[]
  functions: ParsedFn[]
  classes: ParsedClass[]
  httpMethods: string[]
  doc: string | null
}

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const

/** The result shares no text with `source`, so keeping it does not keep the source in memory. */
export function parseFile(path: string, source: string): ParsedFile {
  return detachFromSource(parseSource(path, source))
}

function parseSource(path: string, source: string): ParsedFile {
  const kind = scriptKind(path)
  const sourceFile =
    kind === undefined ? undefined : ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
  const parsed: ParsedFile = {
    path,
    client: false,
    imports: [],
    functions: [],
    classes: [],
    httpMethods: [],
    doc: fileHeaderDoc(path, source, sourceFile)
  }

  if (!sourceFile) {
    return parsed
  }
  parsed.client = isClientDirective(sourceFile)
  const exported = new Set<string>()
  for (const statement of sourceFile.statements) {
    collectStatement(sourceFile, statement, parsed)
    collectExportedNames(statement, exported)
  }
  parsed.httpMethods = HTTP_METHODS.filter((method) => exported.has(method))
  return parsed
}

function scriptKind(path: string): ts.ScriptKind | undefined {
  if (path.endsWith('.tsx')) {
    return ts.ScriptKind.TSX
  }
  if (path.endsWith('.jsx')) {
    return ts.ScriptKind.JSX
  }
  if (path.endsWith('.ts') || path.endsWith('.mts') || path.endsWith('.cts')) {
    return ts.ScriptKind.TS
  }
  if (path.endsWith('.js') || path.endsWith('.mjs') || path.endsWith('.cjs')) {
    return ts.ScriptKind.JS
  }
  return undefined
}

function isClientDirective(sourceFile: ts.SourceFile): boolean {
  for (const statement of sourceFile.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) {
      return false
    }
    if (statement.expression.text === 'use client') {
      return true
    }
  }
  return false
}

function collectExportedNames(statement: ts.Statement, names: Set<string>): void {
  if (ts.isExportDeclaration(statement)) {
    const clause = statement.exportClause
    if (!statement.isTypeOnly && clause && ts.isNamedExports(clause)) {
      for (const element of clause.elements) {
        if (!element.isTypeOnly) {
          names.add(element.name.text)
        }
      }
    }
    return
  }
  const isExported =
    ts.canHaveModifiers(statement) &&
    ts.getModifiers(statement)?.some((item) => item.kind === ts.SyntaxKind.ExportKeyword)
  if (!isExported) {
    return
  }
  if (ts.isFunctionDeclaration(statement) && statement.name) {
    names.add(statement.name.text)
    return
  }
  if (ts.isVariableStatement(statement)) {
    for (const { name } of statement.declarationList.declarations) {
      if (ts.isIdentifier(name)) {
        names.add(name.text)
      } else if (ts.isObjectBindingPattern(name)) {
        for (const element of name.elements) {
          if (ts.isIdentifier(element.name)) {
            names.add(element.name.text)
          }
        }
      }
    }
  }
}

function collectStatement(sourceFile: ts.SourceFile, statement: ts.Statement, parsed: ParsedFile): void {
  if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
    parsed.imports.push(statement.moduleSpecifier.text)
    return
  }

  if (ts.isExportDeclaration(statement)) {
    if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      parsed.imports.push(statement.moduleSpecifier.text)
    }
    return
  }

  if (ts.isFunctionDeclaration(statement)) {
    if (statement.body) {
      pushFunction(sourceFile, statement, null, false, parsed)
    }
    return
  }

  if (ts.isVariableStatement(statement)) {
    for (const decl of statement.declarationList.declarations) {
      collectDeclarator(sourceFile, decl, parsed)
    }
    return
  }

  if (ts.isClassDeclaration(statement) && statement.name) {
    collectClass(sourceFile, statement, parsed)
  }
}

function collectDeclarator(
  sourceFile: ts.SourceFile,
  decl: ts.VariableDeclaration,
  parsed: ParsedFile
): void {
  if (!ts.isIdentifier(decl.name) || !decl.initializer) {
    return
  }
  if (!ts.isArrowFunction(decl.initializer) && !ts.isFunctionExpression(decl.initializer)) {
    return
  }
  parsed.functions.push({
    name: decl.name.text,
    className: null,
    isMethod: false,
    signature: snippet(sourceFile, decl),
    calls: collectCalls(decl.initializer),
    doc: declarationDoc(sourceFile, statementFor(decl) ?? decl)
  })
}

function collectClass(sourceFile: ts.SourceFile, node: ts.ClassDeclaration, parsed: ParsedFile): void {
  const name = node.name?.text
  if (!name) {
    return
  }
  parsed.classes.push({
    name,
    signature: snippet(sourceFile, node),
    doc: declarationDoc(sourceFile, node)
  })
  for (const member of node.members) {
    if (
      ts.isMethodDeclaration(member) &&
      (member.body || ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Abstract)
    ) {
      pushFunction(sourceFile, member, name, true, parsed)
    }
  }
}

function pushFunction(
  sourceFile: ts.SourceFile,
  node: ts.FunctionDeclaration | ts.MethodDeclaration,
  className: string | null,
  isMethod: boolean,
  parsed: ParsedFile
): void {
  const name =
    node.name && ts.isIdentifier(node.name)
      ? node.name.text
      : node.name
        ? node.name.getText(sourceFile)
        : 'default'
  parsed.functions.push({
    name: name.length > 0 ? name : 'default',
    className,
    isMethod,
    signature: snippet(sourceFile, node),
    calls: collectCalls(node),
    doc: declarationDoc(sourceFile, node) ?? overloadDoc(sourceFile, node)
  })
}

function overloadDoc(
  sourceFile: ts.SourceFile,
  node: ts.FunctionDeclaration | ts.MethodDeclaration
): string | null {
  const name = node.name ? overloadNameKey(node.name) : null
  if (!name) {
    return null
  }
  const siblings: readonly ts.Node[] = ts.isMethodDeclaration(node)
    ? ts.isClassLike(node.parent)
      ? node.parent.members
      : []
    : sourceFile.statements
  const index = siblings.indexOf(node)
  const signatures: Array<ts.FunctionDeclaration | ts.MethodDeclaration> = []
  for (let idx = index - 1; idx >= 0; idx -= 1) {
    const sibling = siblings[idx]
    const signature = sibling ? overloadSignature(sibling, name) : null
    if (!signature) {
      break
    }
    signatures.push(signature)
  }
  for (const signature of signatures.reverse()) {
    const doc = declarationDoc(sourceFile, signature)
    if (doc) {
      return doc
    }
  }
  return null
}

function overloadSignature(
  node: ts.Node,
  name: string
): ts.FunctionDeclaration | ts.MethodDeclaration | null {
  if (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
    !node.body &&
    node.name &&
    overloadNameKey(node.name) === name
  ) {
    return node
  }
  return null
}

/** Equal for names that declare the same member, so `'load'` matches `load` but not `#load` or `[load]`. */
export function overloadNameKey(name: ts.PropertyName): string {
  const value = ts.isComputedPropertyName(name) ? name.expression : name
  if (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value)) {
    return `name:${value.text}`
  }
  if (ts.isComputedPropertyName(name)) {
    return `computed:${tokenTexts(value).join(' ')}`
  }
  return ts.isPrivateIdentifier(name) ? `private:${name.text}` : `name:${name.text}`
}

/** Token texts without the whitespace and comments between them. Literals keep their exact text. */
function tokenTexts(node: ts.Node): string[] {
  if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) {
    return []
  }
  const children = node.getChildren()
  if (children.length > 0) {
    return children.flatMap(tokenTexts)
  }
  return node.kind === ts.SyntaxKind.SyntaxList ? [] : [node.getText()]
}

function statementFor(node: ts.Node): ts.Node | undefined {
  let current: ts.Node | undefined = node.parent
  while (current) {
    if (ts.isVariableStatement(current)) {
      return current
    }
    current = current.parent
  }
  return undefined
}

function collectCalls(node: ts.Node): string[] {
  const calls: string[] = []
  const visit = (child: ts.Node): void => {
    if (ts.isCallExpression(child)) {
      const name = callName(child.expression)
      if (name) {
        calls.push(name)
      }
    }
    ts.forEachChild(child, visit)
  }
  const body =
    ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ? node.body : undefined
  if (body) {
    visit(body)
  } else {
    ts.forEachChild(node, visit)
  }
  return calls
}

function callName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) {
    return expression.text
  }
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name)) {
    return expression.name.text
  }
  return undefined
}

function snippet(sourceFile: ts.SourceFile, node: ts.Node): string {
  const collapsed = node.getText(sourceFile).split(/\s+/).join(' ')
  if (collapsed.length <= 80) {
    return collapsed
  }
  return `${collapsed.slice(0, 77)}...`
}
