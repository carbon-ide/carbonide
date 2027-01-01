import * as ts from 'typescript'
import { detachFromSource } from './detach'
import { declarationDoc, fileHeaderDoc } from './docs'
import {
  declare,
  declareNames,
  finishUses,
  hasDirective,
  hasServerDirective,
  isComponentName,
  isFunctionLiteral,
  lineOf,
  newScope,
  readUses,
  snippet,
  targetOf,
  unwrap,
  wrappedBy,
  type Entry,
  type NameTarget,
  type ParsedUse,
  type Scope
} from './uses'

export type ParsedFn = {
  name: string
  className: string | null
  isMethod: boolean
  signature: string
  /** What it uses, without what the functions inside it use. */
  uses: ParsedUse[]
  doc: string | null
  line: number
  endLine: number
  /** Whether other files can import it. A method goes with its class. */
  exported: boolean
  serverAction: boolean
  /** Where the function that runs starts in the text, also when a call such as `memo` wraps it. */
  start: number
  /** Position of the function that this one is written in. */
  parent: number | null
  /** False for wrapped functions and for functions inside others. */
  hasBrief: boolean
}

export type ParsedClass = {
  name: string
  signature: string
  doc: string | null
  line: number
  endLine: number
  exported: boolean
}

/** One imported name. `source` is its name in the other file, `default`, or `*` for the whole file. */
export type ParsedImport = { name: string; from: string; source: string }

/**
 * One exported name, or `*` for every name of another file. `local` is the name that it has in its own file, or
 * `default` for a default export without one.
 */
export type ParsedExport = { name: string } & (
  | { target: NameTarget | null; local: string }
  | { from: string; source: string }
)

export type ParsedFile = {
  path: string
  client: boolean
  imports: string[]
  importedNames: ParsedImport[]
  exports: ParsedExport[]
  /** The functions with a brief come first, so that the others do not change how those are numbered. */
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
    importedNames: [],
    exports: [],
    functions: [],
    classes: [],
    httpMethods: [],
    doc: fileHeaderDoc(path, source, sourceFile)
  }

  if (!sourceFile) {
    return parsed
  }
  parsed.client = hasDirective(sourceFile.statements, 'use client')
  for (const statement of sourceFile.statements) {
    collectImports(statement, parsed)
  }
  collectCode(sourceFile, parsed)
  const exported = new Set(parsed.exports.map(({ name }) => name))
  parsed.httpMethods = HTTP_METHODS.filter((method) => exported.has(method))
  return parsed
}

export function scriptKind(path: string): ts.ScriptKind | undefined {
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

function collectImports(statement: ts.Statement, parsed: ParsedFile): void {
  if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) {
    return
  }
  const { moduleSpecifier } = statement
  if (!moduleSpecifier || !ts.isStringLiteral(moduleSpecifier)) {
    return
  }
  const from = moduleSpecifier.text
  parsed.imports.push(from)
  const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined
  if (!clause || clause.isTypeOnly) {
    return
  }
  if (clause.name) {
    parsed.importedNames.push({ name: clause.name.text, from, source: 'default' })
  }
  const bindings = clause.namedBindings
  if (bindings && ts.isNamespaceImport(bindings)) {
    parsed.importedNames.push({ name: bindings.name.text, from, source: '*' })
  } else if (bindings) {
    for (const { isTypeOnly, name, propertyName } of bindings.elements) {
      if (!isTypeOnly) {
        parsed.importedNames.push({ name: name.text, from, source: (propertyName ?? name).text })
      }
    }
  }
}

/** Reads the functions and classes of the file, what they use, and what other files can import. */
function collectCode(sourceFile: ts.SourceFile, parsed: ParsedFile): void {
  const fileScope = newScope(null, true)
  for (const { name, source } of parsed.importedNames) {
    declare(fileScope, name, { import: name, isFile: source === '*' })
  }
  const classes: Array<{ name: string; node: ts.ClassDeclaration }> = []
  const entries: Entry[] = []
  /** The code outside of the entries. */
  const rest: ts.Node[] = []
  /** Something without a name of its own is declared as `default`, which no other name can be. */
  const addEntry = (entry: Entry, name = entry.name): void => {
    entries.push(entry)
    declare(fileScope, name, entry)
  }
  // A function can be used above its line, so all of them are declared before the calls that wrap something are read.
  const hoisted = new Map<ts.Statement, Entry>()
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.body) {
      const entry = newEntry(statement.name?.text || 'default', statement, statement, statement)
      hoisted.set(statement, entry)
      declare(fileScope, entry.name, entry)
    }
  }
  for (const statement of sourceFile.statements) {
    const declared = hoisted.get(statement)
    if (declared) {
      entries.push(declared)
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const entry = variableEntry(declaration, fileScope)
        if (entry) {
          addEntry(entry)
        } else {
          declareNames(fileScope, declaration.name)
          rest.push(declaration)
        }
      }
    } else if (ts.isClassDeclaration(statement) && statement.name?.text) {
      const name = statement.name.text
      classes.push({ name, node: statement })
      declare(fileScope, name, { class: name })
      entries.push(...methodEntries(sourceFile, statement, name))
      ts.forEachChild(statement, (child) => {
        if (!ts.isMethodDeclaration(child)) {
          rest.push(child)
        }
      })
    } else if (ts.isEnumDeclaration(statement)) {
      declare(fileScope, statement.name.text, 'other')
    } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const entry = defaultEntry(statement, fileScope)
      if (entry) {
        addEntry(entry, 'default')
      } else {
        rest.push(statement)
      }
    } else {
      rest.push(statement)
    }
  }

  const all = readUses(entries, rest, fileScope)
  const ordered = [...all.filter(({ isAdded }) => !isAdded), ...all.filter(({ isAdded }) => isAdded)]
  const indexOf = new Map(ordered.map((entry, index) => [entry, index]))
  parsed.exports = collectExports(sourceFile, fileScope, (name) => targetOf(fileScope, name, null, indexOf))

  const exportedFns = new Set<number>()
  const exportedClasses = new Set<string>()
  for (const item of parsed.exports) {
    const target = 'target' in item ? item.target : null
    if (target && 'fn' in target) {
      exportedFns.add(target.fn)
    } else if (target && 'class' in target) {
      exportedClasses.add(target.class)
    }
  }
  const isServerFile = hasDirective(sourceFile.statements, 'use server')
  parsed.functions = ordered.map((entry, index) => {
    const { name, className, isMethod, node, literal, parent, isAdded } = entry
    const exported = className === null ? exportedFns.has(index) : exportedClasses.has(className)
    return {
      name,
      className,
      isMethod,
      signature: snippet(sourceFile, node),
      uses: finishUses(sourceFile, entry, indexOf),
      doc: entryDoc(sourceFile, node),
      ...linesOf(sourceFile, node),
      exported,
      serverAction: (isServerFile && exported && !isMethod) || hasServerDirective(literal),
      start: (literal ?? node).getStart(sourceFile),
      parent: parent ? (indexOf.get(parent) ?? null) : null,
      hasBrief: !isAdded
    }
  })
  parsed.classes = classes.map(({ name, node }) => ({
    name,
    signature: snippet(sourceFile, node),
    doc: declarationDoc(sourceFile, node),
    ...linesOf(sourceFile, node),
    exported: exportedClasses.has(name)
  }))
}

function linesOf(sourceFile: ts.SourceFile, node: ts.Node): { line: number; endLine: number } {
  return { line: lineOf(sourceFile, node.getStart(sourceFile)), endLine: lineOf(sourceFile, node.end) }
}

function newEntry(name: string, node: ts.Node, body: ts.Node, literal: ts.Node, isAdded = false): Entry {
  return { name, className: null, isMethod: false, node, body, literal, parent: null, isAdded, uses: [] }
}

/** A variable that holds a function, also one inside a call such as `memo(…)`. */
function variableEntry(declaration: ts.VariableDeclaration, scope: Scope): Entry | null {
  const { name, initializer } = declaration
  if (!ts.isIdentifier(name) || !initializer) {
    return null
  }
  if (isFunctionLiteral(initializer)) {
    return newEntry(name.text, declaration, initializer, initializer)
  }
  const value = unwrap(initializer)
  const literal = isFunctionLiteral(value) ? value : wrappedBy(value, scope, isComponentName(name.text))
  return literal && newEntry(name.text, declaration, initializer, literal, true)
}

function methodEntries(sourceFile: ts.SourceFile, node: ts.ClassDeclaration, className: string): Entry[] {
  return node.members.flatMap((member) => {
    if (
      !ts.isMethodDeclaration(member) ||
      !(member.body || ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Abstract)
    ) {
      return []
    }
    const name = ts.isIdentifier(member.name) ? member.name.text : member.name.getText(sourceFile)
    return [{ ...newEntry(name || 'default', member, member, member), className, isMethod: true }]
  })
}

/** The function of `export default memo(function Card() {…})` or `export default () => …`. */
function defaultEntry(statement: ts.ExportAssignment, scope: Scope): Entry | null {
  const value = unwrap(statement.expression)
  const literal = isFunctionLiteral(value) ? value : wrappedBy(value, scope, true)
  return literal && isFunctionLiteral(literal)
    ? newEntry(literal.name?.text || 'default', statement, statement.expression, literal, true)
    : null
}

/** What other files can import, without the types. */
function collectExports(
  sourceFile: ts.SourceFile,
  fileScope: Scope,
  targetFor: (name: string) => NameTarget | null
): ParsedExport[] {
  const found: ParsedExport[] = []
  const addNames = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) {
      found.push({ name: name.text, target: targetFor(name.text), local: name.text })
      return
    }
    for (const element of name.elements) {
      if (!ts.isOmittedExpression(element)) {
        addNames(element.name)
      }
    }
  }
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (!statement.isTypeOnly) {
        found.push(...exportClauseNames(statement, targetFor))
      }
      continue
    }
    if (ts.isExportAssignment(statement)) {
      if (!statement.isExportEquals) {
        // `export default memo(Card)` gives out `Card`.
        const value = unwrap(statement.expression)
        const inner = ts.isIdentifier(value) ? value : wrappedBy(value, fileScope, true)
        const name = inner && ts.isIdentifier(inner) ? inner.text : 'default'
        const local = ts.isIdentifier(value) ? value.text : 'default'
        found.push({ name: 'default', target: targetFor(name), local })
      }
      continue
    }
    const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : []
    if (!modifiers.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) {
      continue
    }
    if (ts.isVariableStatement(statement)) {
      for (const { name } of statement.declarationList.declarations) {
        addNames(name)
      }
    } else if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isEnumDeclaration(statement)
    ) {
      const name = statement.name?.text || 'default'
      const isDefault = modifiers.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)
      found.push({ name: isDefault ? 'default' : name, target: targetFor(name), local: name })
    }
  }
  return found
}

/** The names of `export { a as b }` and `export * from`, some of which come from another file. */
function exportClauseNames(
  { exportClause, moduleSpecifier }: ts.ExportDeclaration,
  targetFor: (name: string) => NameTarget | null
): ParsedExport[] {
  const from = moduleSpecifier && ts.isStringLiteral(moduleSpecifier) ? moduleSpecifier.text : null
  if (!exportClause || ts.isNamespaceExport(exportClause)) {
    return from === null ? [] : [{ name: exportClause?.name.text ?? '*', from, source: '*' }]
  }
  return exportClause.elements
    .filter(({ isTypeOnly }) => !isTypeOnly)
    .map(({ name, propertyName }) => {
      const source = (propertyName ?? name).text
      return from === null
        ? { name: name.text, target: targetFor(source), local: source }
        : { name: name.text, from, source }
    })
}

function entryDoc(sourceFile: ts.SourceFile, node: ts.Node): string | null {
  if (ts.isVariableDeclaration(node)) {
    return declarationDoc(sourceFile, statementFor(node) ?? node)
  }
  const doc = declarationDoc(sourceFile, node)
  if (doc || !(ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node))) {
    return doc
  }
  return overloadDoc(sourceFile, node)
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
