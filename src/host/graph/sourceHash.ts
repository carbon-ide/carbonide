import { createHash } from 'node:crypto'
import * as ts from 'typescript'
import { groupInputHash } from '../briefs/format'
import { isCode } from './discover'
import { overloadNameKey, parseFile } from './parse'
import { listBriefSymbols } from './symbols'
import { groupMembers, type Graph } from '../../shared/graph'

/** Longest text that is hashed in the background. A file is hashed in one go, and a few MB would block for seconds. */
export const HASH_TEXT_LIMIT = 1024 * 1024
/** How long background hashing runs before other host work gets a turn. A single large file can take longer. */
export const HASH_TURN_MS = 10

/** A file whose text is longer than `HASH_TEXT_LIMIT` is left out, together with its symbols. */
export type SourceHashes = {
  files: Record<string, string>
  symbols: Record<string, string>
  groups: Record<string, string>
}

export function sourceHash(path: string, source: string): string
export function sourceHash(path: string, source: string, symbol: string): string | null
export function sourceHash(path: string, source: string, symbol?: string): string | null {
  const indexes = new Map<string, FileIndex>()
  if (symbol === undefined) {
    return digest(fileTokens(path, source, indexes))
  }
  const tokens = symbolTokens(path, source, symbol, indexes)
  return tokens ? digest(tokens) : null
}

export { groupInputHash as groupSourceHash }

export type SourceFileHashes = {
  file: string | null
  symbols: ReadonlyMap<string, string>
  /** The text has syntax errors, so a symbol that is not listed may still be there. */
  broken: boolean
}

/** Hashes of one version of a file and of every symbol in it. */
export function hashSourceFile(path: string, source: string): SourceFileHashes {
  const indexes = new Map<string, FileIndex>()
  const symbols = new Map<string, string>()
  const file = hashOrSkip(() => digest(fileTokens(path, source, indexes)))
  if (!isCode(path)) {
    return { file, symbols, broken: false }
  }
  let index: FileIndex
  try {
    index = indexFile(path, source, indexes)
  } catch {
    return { file, symbols, broken: true }
  }
  for (const symbol of index.symbolIndexes.keys()) {
    const hash = hashOrSkip(() => {
      const tokens = symbolTokens(path, source, symbol, indexes)
      return tokens ? digest(tokens) : null
    })
    if (hash) {
      symbols.set(symbol, hash)
    }
  }
  // TypeScript keeps the syntax errors of a parsed file here, but leaves them out of its types.
  const parsed = index.sourceFile as { parseDiagnostics?: readonly unknown[] } | null
  return { file, symbols, broken: (parsed?.parseDiagnostics?.length ?? 0) > 0 }
}

export type SourceHasher = {
  /** Hashes one more file. Returns false when no file is left. */
  hashNext: () => boolean
  /** Hashes the files that are left and returns every hash. */
  hashes: () => SourceHashes
}

/** Hashes the text that one load read, and lets go of each file's text once it is hashed. */
export function createSourceHasher(
  graph: Graph,
  texts: ReadonlyArray<readonly [string, string]>
): SourceHasher {
  const files: Record<string, string> = {}
  const symbols: Record<string, string> = {}
  // Files are taken from the end, so the first path comes last.
  const pending = texts
    .filter(([, source]) => source.length <= HASH_TEXT_LIMIT)
    .sort(([left], [right]) => (left < right ? 1 : left > right ? -1 : 0))
  let nodesByFile: Map<string, Graph['nodes']> | null = null
  let result: SourceHashes | null = null

  function hashNext(): boolean {
    const next = pending.pop()
    if (!next) {
      return false
    }
    const [path, source] = next
    nodesByFile ??= symbolNodesByFile(graph)
    const indexes = new Map<string, FileIndex>()
    const hash = hashOrSkip(() => digest(fileTokens(path, source, indexes)))
    if (hash) {
      files[path] = hash
    }
    for (const node of nodesByFile.get(path) ?? []) {
      const symbol = node.symbol
      if (!symbol) {
        continue
      }
      const symbolHash = hashOrSkip(() => {
        const tokens = symbolTokens(path, source, symbol, indexes)
        return tokens ? digest(tokens) : null
      })
      if (symbolHash) {
        symbols[node.id] = symbolHash
      }
    }
    return true
  }

  function hashes(): SourceHashes {
    if (result) {
      return result
    }
    let more = true
    while (more) {
      more = hashNext()
    }
    const groups: Record<string, string> = {}
    for (const [id, members] of groupMembers(graph)) {
      groups[id] = groupInputHash(members)
    }
    result = { files, symbols, groups }
    return result
  }

  return { hashNext, hashes }
}

function symbolNodesByFile(graph: Graph): Map<string, Graph['nodes']> {
  const nodesByFile = new Map<string, Graph['nodes']>()
  for (const node of graph.nodes) {
    if (!node.file || !node.symbol) {
      continue
    }
    const listed = nodesByFile.get(node.file) ?? []
    listed.push(node)
    nodesByFile.set(node.file, listed)
  }
  return nodesByFile
}

function fileTokens(path: string, source: string, indexes: Map<string, FileIndex>): string[] {
  if (!isCode(path)) {
    return [normalizeNewlines(source)]
  }
  const index = indexFile(path, source, indexes)
  if (!index.fileTokens) {
    index.fileTokens = index.sourceFile
      ? tokenKeys(leafTokens(index.sourceFile, index.sourceFile), index.sourceFile)
      : [normalizeNewlines(source)]
  }
  return index.fileTokens
}

function tokenKeys(
  tokens: readonly HashPiece[],
  sourceFile: ts.SourceFile,
  selfRefs: ReadonlySet<number> = new Set()
): string[] {
  return tokens.map((token) => {
    if (typeof token === 'string') {
      return token
    }
    return 'jsxText' in token
      ? `${ts.SyntaxKind.JsxText}:${token.jsxText}`
      : tokenKey(token, sourceFile, selfRefs)
  })
}

function symbolTokens(
  path: string,
  source: string,
  symbol: string,
  indexes: Map<string, FileIndex>
): string[] | null {
  if (!isCode(path)) {
    return null
  }
  const index = indexFile(path, source, indexes)
  const sourceFile = index.sourceFile
  if (!sourceFile) {
    return null
  }
  const symbolIndex = index.symbolIndexes.get(symbol)
  if (symbolIndex === undefined) {
    return null
  }
  const declaration = index.declarations[symbolIndex]
  if (!declaration) {
    return null
  }
  const parts = [...overloadSignatures(sourceFile, declaration.node), declaration.node]
  const tokens: HashPiece[] = []
  const selfRefs = new Set<number>()
  const omitted = new Set<string>()
  for (const part of parts) {
    const omit = declaredNameRange(part)
    if (omit) {
      omitted.add(`${omit.pos}:${omit.end}`)
    }
    for (const start of selfReferenceStarts(part, sourceFile)) {
      selfRefs.add(start)
    }
    leafTokens(part, sourceFile, tokens)
  }
  // A method also refers to its class by name, and that name changes when the class is renamed.
  const owner = declaration.node.parent
  if (ts.isMethodDeclaration(declaration.node) && ts.isClassDeclaration(owner)) {
    let classRefs = index.classRefs.get(owner)
    if (!classRefs) {
      classRefs = selfReferenceStarts(owner, sourceFile)
      index.classRefs.set(owner, classRefs)
    }
    for (const start of classRefs) {
      selfRefs.add(start)
    }
  }
  return tokenKeys(
    tokens.filter(
      (token) =>
        typeof token === 'string' ||
        'jsxText' in token ||
        !omitted.has(`${token.getStart(sourceFile)}:${token.end}`)
    ),
    sourceFile,
    selfRefs
  )
}

const MEMBER_SEP = 'member'
/** Ends every statement that takes a terminator, whether the source writes `;` or relies on a line break. */
const STATEMENT_END = 'end'

/** Rendered JSX text, joined across the nodes that produce it. */
type JsxTextPiece = { jsxText: string }

type HashPiece = ts.Node | JsxTextPiece | typeof MEMBER_SEP | typeof STATEMENT_END

type FileIndex = {
  sourceFile: ts.SourceFile | null
  /** Position of each symbol in `declarations`. */
  symbolIndexes: ReadonlyMap<string, number>
  declarations: Declaration[]
  fileTokens: string[] | null
  /** Where each class refers to itself, shared by the hashes of its methods. */
  classRefs: Map<ts.Node, ReadonlySet<number>>
}

function indexFile(path: string, source: string, indexes: Map<string, FileIndex>): FileIndex {
  const cached = indexes.get(path)
  if (cached) {
    return cached
  }
  const sourceFile = createSource(path, source)
  const symbolIndexes = new Map<string, number>()
  for (const [position, { symbol }] of listBriefSymbols(parseFile(path, source)).entries()) {
    if (!symbolIndexes.has(symbol)) {
      symbolIndexes.set(symbol, position)
    }
  }
  const index: FileIndex = {
    sourceFile,
    symbolIndexes,
    declarations: sourceFile ? listDeclarations(sourceFile) : [],
    fileTokens: null,
    classRefs: new Map()
  }
  indexes.set(path, index)
  return index
}

type Declaration = {
  node: ts.Node
}

function listDeclarations(sourceFile: ts.SourceFile): Declaration[] {
  const classes: Declaration[] = []
  const functions: Declaration[] = []
  for (const statement of sourceFile.statements) {
    collectDeclarations(statement, classes, functions)
  }
  return [...classes, ...functions]
}

function overloadSignatures(sourceFile: ts.SourceFile, node: ts.Node): ts.Node[] {
  if (ts.isFunctionDeclaration(node) && node.name) {
    const name = node.name.text
    const index = sourceFile.statements.indexOf(node)
    const signatures: ts.Node[] = []
    for (let idx = index - 1; idx >= 0; idx -= 1) {
      const statement = sourceFile.statements[idx]
      if (
        !statement ||
        !ts.isFunctionDeclaration(statement) ||
        statement.body ||
        statement.name?.text !== name
      ) {
        break
      }
      signatures.push(statement)
    }
    return signatures.reverse()
  }
  if (ts.isMethodDeclaration(node) && ts.isClassLike(node.parent)) {
    const name = overloadNameKey(node.name)
    const members = node.parent.members
    const index = members.indexOf(node)
    const signatures: ts.Node[] = []
    for (let idx = index - 1; idx >= 0; idx -= 1) {
      const member = members[idx]
      if (
        !member ||
        !ts.isMethodDeclaration(member) ||
        member.body ||
        overloadNameKey(member.name) !== name
      ) {
        break
      }
      signatures.push(member)
    }
    return signatures.reverse()
  }
  return []
}

function collectDeclarations(
  statement: ts.Statement,
  classes: Declaration[],
  functions: Declaration[]
): void {
  if (ts.isFunctionDeclaration(statement)) {
    if (statement.body) {
      functions.push({ node: statement })
    }
    return
  }
  if (ts.isVariableStatement(statement)) {
    for (const decl of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.initializer &&
        (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
      ) {
        functions.push({ node: decl })
      }
    }
    return
  }
  if (ts.isClassDeclaration(statement) && statement.name) {
    classes.push({ node: statement })
    for (const member of statement.members) {
      if (
        ts.isMethodDeclaration(member) &&
        (member.body || ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Abstract)
      ) {
        functions.push({ node: member })
      }
    }
  }
}

function declaredNameRange(node: ts.Node): { pos: number; end: number } | null {
  if (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node)) &&
    node.name &&
    (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name))
  ) {
    return { pos: node.name.getStart(), end: node.name.end }
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return { pos: node.name.getStart(), end: node.name.end }
  }
  return null
}

function leafTokens(node: ts.Node, sourceFile: ts.SourceFile, tokens: HashPiece[] = []): HashPiece[] {
  if (isCommentNode(node) || isRedundantSemicolon(node)) {
    return tokens
  }
  if (ts.isJsxExpression(node) && node.expression === undefined) {
    return tokens
  }
  if (ts.isParenthesizedExpression(node) && isRedundantParenthesis(node)) {
    return leafTokens(node.expression, sourceFile, tokens)
  }
  const children = node.getChildren(sourceFile)
  if (children.length === 0) {
    if (node.kind === ts.SyntaxKind.EndOfFileToken || node.kind === ts.SyntaxKind.SyntaxList) {
      return tokens
    }
    tokens.push(node)
    return tokens
  }
  if (
    node.kind === ts.SyntaxKind.SyntaxList &&
    (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))
  ) {
    return jsxChildTokens(children, sourceFile, tokens)
  }
  if (node.kind === ts.SyntaxKind.SyntaxList && isTypeMemberSyntaxList(node)) {
    const members = children.filter(
      (child) => !isCommentNode(child) && child.kind !== ts.SyntaxKind.CommaToken
    )
    for (let idx = 0; idx < members.length; idx += 1) {
      const member = members[idx]
      if (member) {
        leafTokens(member, sourceFile, tokens)
      }
      if (idx < members.length - 1) {
        tokens.push(MEMBER_SEP)
      }
    }
    return tokens
  }
  const skip = node.kind === ts.SyntaxKind.SyntaxList ? trailingCommaIndex(children) : -1
  const leading = node.kind === ts.SyntaxKind.SyntaxList ? leadingUnionBarIndex(node, children) : -1
  const terminated = takesTerminator(node)
  const memberEnd = terminated || isTypeMember(node) ? terminatorIndex(children) : -1
  const plainArrow = hasPlainArrowParameter(node)
  for (let idx = 0; idx < children.length; idx += 1) {
    if (idx === skip || idx === leading || idx === memberEnd) {
      continue
    }
    const child = children[idx]
    if (child && ts.isMappedTypeNode(node) && child.kind === ts.SyntaxKind.SemicolonToken) {
      continue
    }
    if (
      plainArrow &&
      (child?.kind === ts.SyntaxKind.OpenParenToken || child?.kind === ts.SyntaxKind.CloseParenToken)
    ) {
      continue
    }
    if (child) {
      leafTokens(child, sourceFile, tokens)
    }
  }
  if (terminated) {
    tokens.push(STATEMENT_END)
  }
  return tokens
}

/** Joins text with the `{" "}` that Prettier writes for a space at a line break. */
function jsxChildTokens(
  children: readonly ts.Node[],
  sourceFile: ts.SourceFile,
  tokens: HashPiece[]
): HashPiece[] {
  let text = ''
  const flush = (): void => {
    if (text.length > 0) {
      tokens.push({ jsxText: text })
      text = ''
    }
  }
  for (const child of children) {
    if (ts.isJsxText(child)) {
      text += jsxTextValue(child, sourceFile) ?? ''
      continue
    }
    const expression = ts.isJsxExpression(child) ? child.expression : child
    if (!expression) {
      continue
    }
    if (ts.isStringLiteral(expression) && /^ +$/.test(expression.text)) {
      text += expression.text
      continue
    }
    flush()
    leafTokens(child, sourceFile, tokens)
  }
  flush()
  return tokens
}

/** An arrow function such as `(x) => x`, which can also be written `x => x`. */
function hasPlainArrowParameter(node: ts.Node): boolean {
  if (!ts.isArrowFunction(node) || node.typeParameters || node.type || node.parameters.length !== 1) {
    return false
  }
  const parameter = node.parameters[0]
  return (
    !!parameter &&
    ts.isIdentifier(parameter.name) &&
    !parameter.type &&
    !parameter.initializer &&
    !parameter.dotDotDotToken &&
    !parameter.questionToken
  )
}

/**
 * Parentheses that Prettier adds or drops around JSX, a returned or thrown value, an arrow body,
 * or `&&` inside `||`.
 */
function isRedundantParenthesis(node: ts.ParenthesizedExpression): boolean {
  let inner = node.expression
  while (ts.isParenthesizedExpression(inner)) {
    inner = inner.expression
  }
  if (ts.isJsxElement(inner) || ts.isJsxSelfClosingElement(inner) || ts.isJsxFragment(inner)) {
    return true
  }
  let parent = node.parent
  while (ts.isParenthesizedExpression(parent)) {
    parent = parent.parent
  }
  if (ts.isReturnStatement(parent) || ts.isThrowStatement(parent)) {
    return true
  }
  if (
    ts.isBinaryExpression(inner) &&
    inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.BarBarToken
  ) {
    return true
  }
  // `() => ({})` and `() => (a, b)` parse differently without their parentheses.
  return (
    ts.isArrowFunction(parent) &&
    !ts.isObjectLiteralExpression(inner) &&
    !(ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.CommaToken)
  )
}

function takesTerminator(node: ts.Node): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.VariableStatement:
    case ts.SyntaxKind.ExpressionStatement:
    case ts.SyntaxKind.DoStatement:
    case ts.SyntaxKind.ContinueStatement:
    case ts.SyntaxKind.BreakStatement:
    case ts.SyntaxKind.ReturnStatement:
    case ts.SyntaxKind.ThrowStatement:
    case ts.SyntaxKind.DebuggerStatement:
    case ts.SyntaxKind.ImportDeclaration:
    case ts.SyntaxKind.ImportEqualsDeclaration:
    case ts.SyntaxKind.ExportDeclaration:
    case ts.SyntaxKind.ExportAssignment:
    case ts.SyntaxKind.NamespaceExportDeclaration:
    case ts.SyntaxKind.TypeAliasDeclaration:
    case ts.SyntaxKind.PropertyDeclaration:
      return true
    case ts.SyntaxKind.IndexSignature:
      return ts.isClassLike(node.parent)
    case ts.SyntaxKind.GetAccessor:
    case ts.SyntaxKind.SetAccessor:
      return ts.isClassLike(node.parent) && !(node as ts.AccessorDeclaration).body
    case ts.SyntaxKind.FunctionDeclaration:
    case ts.SyntaxKind.MethodDeclaration:
    case ts.SyntaxKind.Constructor:
    case ts.SyntaxKind.ModuleDeclaration:
      return !(node as ts.FunctionLikeDeclaration | ts.ModuleDeclaration).body
    default:
      return false
  }
}

/** A stray `;` between statements or class members. The empty body of a loop or `if` is not redundant. */
function isRedundantSemicolon(node: ts.Node): boolean {
  if (ts.isSemicolonClassElement(node)) {
    return true
  }
  if (!ts.isEmptyStatement(node)) {
    return false
  }
  const parent = node.parent
  if (
    !ts.isSourceFile(parent) &&
    !ts.isBlock(parent) &&
    !ts.isModuleBlock(parent) &&
    !ts.isCaseOrDefaultClause(parent)
  ) {
    return false
  }
  // Without the `;`, a string after it could become a directive.
  const index = parent.statements.indexOf(node)
  const next = parent.statements.slice(index).find((item) => !ts.isEmptyStatement(item))
  const inPrologue = parent.statements
    .slice(0, index)
    .every((item) => ts.isEmptyStatement(item) || isStringStatement(item))
  return !next || !inPrologue || !isStringStatement(next)
}

function isStringStatement(node: ts.Statement): boolean {
  return ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression)
}

function isTypeMemberSyntaxList(list: ts.Node): boolean {
  const parent = list.parent
  if (!parent) {
    return false
  }
  if (ts.isTypeLiteralNode(parent) || ts.isMappedTypeNode(parent)) {
    return true
  }
  if (!ts.isInterfaceDeclaration(parent)) {
    return false
  }
  const members = parent.members
  if (members.length === 0) {
    return list.getChildCount() === 0
  }
  const first = members[0]
  return !!first && list.pos <= first.pos && first.end <= list.end
}

function leadingUnionBarIndex(list: ts.Node, children: readonly ts.Node[]): number {
  const parent = list.parent
  if (!parent || (!ts.isUnionTypeNode(parent) && !ts.isIntersectionTypeNode(parent))) {
    return -1
  }
  const leading = ts.isUnionTypeNode(parent) ? ts.SyntaxKind.BarToken : ts.SyntaxKind.AmpersandToken
  for (let idx = 0; idx < children.length; idx += 1) {
    const child = children[idx]
    if (!child || isCommentNode(child)) {
      continue
    }
    return child.kind === leading ? idx : -1
  }
  return -1
}

function isTypeMember(node: ts.Node): boolean {
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    return ts.isTypeLiteralNode(node.parent) || ts.isInterfaceDeclaration(node.parent)
  }
  return (
    ts.isPropertySignature(node) ||
    ts.isMethodSignature(node) ||
    ts.isCallSignatureDeclaration(node) ||
    ts.isConstructSignatureDeclaration(node) ||
    ts.isIndexSignatureDeclaration(node)
  )
}

function terminatorIndex(children: readonly ts.Node[]): number {
  for (let idx = children.length - 1; idx >= 0; idx -= 1) {
    const child = children[idx]
    if (!child || isCommentNode(child)) {
      continue
    }
    return child.kind === ts.SyntaxKind.SemicolonToken || child.kind === ts.SyntaxKind.CommaToken
      ? idx
      : -1
  }
  return -1
}

function trailingCommaIndex(children: readonly ts.Node[]): number {
  for (let idx = children.length - 1; idx >= 0; idx -= 1) {
    const child = children[idx]
    if (!child || isCommentNode(child)) {
      continue
    }
    return child.kind === ts.SyntaxKind.CommaToken ? idx : -1
  }
  return -1
}

function isCommentNode(node: ts.Node): boolean {
  return (
    node.kind === ts.SyntaxKind.SingleLineCommentTrivia ||
    node.kind === ts.SyntaxKind.MultiLineCommentTrivia ||
    (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
  )
}

function tokenKey(token: ts.Node, sourceFile: ts.SourceFile, selfRefs: ReadonlySet<number>): string {
  if (ts.isStringLiteral(token)) {
    // The value, so that the quote style does not count.
    // A JSX attribute keeps its raw line breaks, while `\r\n` in another string is an escape.
    const value = ts.isJsxAttribute(token.parent) ? normalizeNewlines(token.text) : token.text
    return `${token.kind}:${JSON.stringify(value)}`
  }
  if (
    (token.kind === ts.SyntaxKind.Identifier || token.kind === ts.SyntaxKind.PrivateIdentifier) &&
    selfRefs.has(token.getStart(sourceFile))
  ) {
    return `${token.kind}:self reference`
  }
  if (token.kind === ts.SyntaxKind.PlusPlusToken || token.kind === ts.SyntaxKind.MinusMinusToken) {
    const fix = token.parent && ts.isPrefixUnaryExpression(token.parent) ? 'prefix' : 'postfix'
    return `${token.kind}:${fix}`
  }
  return `${token.kind}:${normalizeNewlines(token.getText(sourceFile))}`
}

function selfReferenceStarts(declaration: ts.Node, sourceFile: ts.SourceFile): Set<number> {
  const name = declaredName(declaration)
  const hits = new Set<number>()
  if (!name) {
    return hits
  }
  const method = ts.isMethodDeclaration(declaration)
  const className = enclosingClassName(declaration)
  const staticMethod = method && isStaticMember(declaration)
  const privateMethod = method && !!declaration.name && ts.isPrivateIdentifier(declaration.name)
  const visit = (
    node: ts.Node,
    scope: Scope,
    thisBound: boolean,
    nestedClass: boolean
  ): void => {
    if (
      (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) &&
      node.text === name &&
      refersToDeclaredName(node, declaration, {
        locals: scope.values,
        thisBound,
        nestedClass,
        className,
        staticMethod,
        privateMethod
      }) &&
      (method || !(isTypeReferenceName(node) ? scope.types : scope.values).has(name))
    ) {
      hits.add(node.getStart(sourceFile))
    }
    const inner = innerScope(node, declaration, scope)
    const childScope = (child: ts.Node): Scope => {
      // A computed member name is evaluated before its member's scope exists.
      if (ts.isComputedPropertyName(child)) {
        return scope
      }
      // A class expression name is not in scope in its heritage clause, but type parameters are.
      if (ts.isHeritageClause(child)) {
        return { values: scope.values, types: inner.types }
      }
      if (ts.isFunctionLike(node) && 'body' in node && child === node.body) {
        return bodyScope(child, inner)
      }
      if (ts.isConditionalTypeNode(node) && child === node.trueType) {
        return inferScope(node, inner)
      }
      return inner
    }
    const childThis = node !== declaration && bindsNewThis(node) ? false : thisBound
    const childClass =
      nestedClass ||
      (node !== declaration && (ts.isClassDeclaration(node) || ts.isClassExpression(node)))
    ts.forEachChild(node, (child) =>
      // A computed member name is evaluated before its member exists, so it keeps the outer `this`.
      visit(
        child,
        childScope(child),
        ts.isComputedPropertyName(child) ? thisBound : childThis,
        ts.isHeritageClause(child) ? nestedClass : childClass
      )
    )
  }
  visit(declaration, { values: new Set(), types: new Set() }, true, false)
  return hits
}

function enclosingClassName(declaration: ts.Node): string | null {
  if (!ts.isMethodDeclaration(declaration) || !ts.isClassLike(declaration.parent)) {
    return null
  }
  const name = declaration.parent.name
  return name && ts.isIdentifier(name) ? name.text : null
}

function isStaticMember(node: ts.Node): boolean {
  return (ts.getCombinedModifierFlags(node as ts.Declaration) & ts.ModifierFlags.Static) !== 0
}

function declaredName(node: ts.Node): string | null {
  if (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node)) &&
    node.name &&
    (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name))
  ) {
    return node.name.text
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return node.name.text
  }
  return null
}

/** Values and types are separate namespaces: a type parameter does not shadow a class used as a value. */
type Scope = {
  values: ReadonlySet<string>
  types: ReadonlySet<string>
}

type MethodSelfRef = {
  locals: ReadonlySet<string>
  thisBound: boolean
  nestedClass: boolean
  className: string | null
  staticMethod: boolean
  privateMethod: boolean
}

function refersToDeclaredName(
  node: ts.Identifier | ts.PrivateIdentifier,
  declaration: ts.Node,
  methodRef?: MethodSelfRef
): boolean {
  const method = ts.isMethodDeclaration(declaration)
  const parent = node.parent
  if (!parent) {
    return false
  }
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    if (!method || !methodRef) {
      return false
    }
    if (methodRef.thisBound && parent.expression.kind === ts.SyntaxKind.ThisKeyword) {
      return true
    }
    // Private names belong to this class, unless a nested class is in scope.
    if (methodRef.privateMethod && !methodRef.nestedClass && ts.isPrivateIdentifier(node)) {
      return true
    }
    // Static methods usually recurse through the class name, which nested scopes can shadow.
    return (
      methodRef.staticMethod &&
      !!methodRef.className &&
      !methodRef.locals.has(methodRef.className) &&
      ts.isIdentifier(parent.expression) &&
      parent.expression.text === methodRef.className
    )
  }
  if (method || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) {
    return false
  }
  const named = parent as ts.Node & { name?: ts.Node }
  if (parent !== declaration && named.name === node && !ts.isShorthandPropertyAssignment(parent)) {
    return false
  }
  if (ts.isBindingElement(parent) && parent.propertyName === node) {
    return false
  }
  if (ts.isQualifiedName(parent) && parent.right === node) {
    return false
  }
  if (ts.isImportTypeNode(parent) && parent.qualifier === node) {
    return false
  }
  if (!ts.isClassDeclaration(declaration) && ts.isIdentifier(node)) {
    if (isTypeReferenceName(node)) {
      return false
    }
    if (isJsxTagName(parent, node) && /^[a-z]/.test(node.text)) {
      return false
    }
  }
  return true
}

function isTypeReferenceName(node: ts.Node): boolean {
  const parent = node.parent
  if (ts.isTypeReferenceNode(parent)) {
    return parent.typeName === node
  }
  if (!ts.isExpressionWithTypeArguments(parent) || !ts.isHeritageClause(parent.parent)) {
    return false
  }
  const clause = parent.parent
  return clause.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(clause.parent)
}

function isJsxTagName(parent: ts.Node, node: ts.Identifier): boolean {
  return (
    (ts.isJsxOpeningElement(parent) ||
      ts.isJsxSelfClosingElement(parent) ||
      ts.isJsxClosingElement(parent)) &&
    parent.tagName === node
  )
}

function hashOrSkip(run: () => string | null): string | null {
  try {
    return run()
  } catch {
    return null
  }
}

/** Scope for the children of a node. Function body variables are added by `bodyScope`. */
function innerScope(node: ts.Node, declaration: ts.Node, outer: Scope): Scope {
  const values = new Set<string>()
  const types = new Set<string>()
  addTypeParameterNames(node, types)
  if (ts.isFunctionLike(node)) {
    if (
      node !== declaration &&
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
      node.name
    ) {
      values.add(node.name.text)
    }
    addParameterNames(node, values)
  } else if (ts.isClassExpression(node) && node.name) {
    values.add(node.name.text)
    types.add(node.name.text)
  } else if (ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseBlock(node)) {
    addLexicalNames(node, values, types)
  } else if (ts.isCatchClause(node) && node.variableDeclaration) {
    addBindingNames(node.variableDeclaration.name, values)
  } else if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
    const initializer = node.initializer
    if (initializer && ts.isVariableDeclarationList(initializer)) {
      for (const decl of initializer.declarations) {
        addBindingNames(decl.name, values)
      }
    }
  }
  return extendScope(outer, values, types)
}

function bodyScope(body: ts.Node, signature: Scope): Scope {
  const values = new Set<string>()
  if (ts.isBlock(body)) {
    addVarNames(body, values)
  }
  return extendScope(signature, values, new Set())
}

/** `infer` names are visible only in the true branch of the conditional type that declares them. */
function inferScope(node: ts.ConditionalTypeNode, outer: Scope): Scope {
  const types = new Set<string>()
  const visit = (child: ts.Node): void => {
    if (ts.isInferTypeNode(child)) {
      types.add(child.typeParameter.name.text)
    }
    ts.forEachChild(child, (next) => {
      if (!ts.isConditionalTypeNode(child) || next !== child.extendsType) {
        visit(next)
      }
    })
  }
  visit(node.extendsType)
  return extendScope(outer, new Set(), types)
}

function extendScope(outer: Scope, values: ReadonlySet<string>, types: ReadonlySet<string>): Scope {
  if (values.size === 0 && types.size === 0) {
    return outer
  }
  return { values: unionNames(outer.values, values), types: unionNames(outer.types, types) }
}

function bindsNewThis(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isClassStaticBlockDeclaration(node)
  )
}

function addTypeParameterNames(node: ts.Node, types: Set<string>): void {
  if (ts.isMappedTypeNode(node)) {
    types.add(node.typeParameter.name.text)
    return
  }
  if (
    ts.isFunctionLike(node) ||
    ts.isClassLike(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node)
  ) {
    for (const parameter of node.typeParameters ?? []) {
      if (ts.isTypeParameterDeclaration(parameter)) {
        types.add(parameter.name.text)
      }
    }
  }
}

function addParameterNames(node: ts.SignatureDeclaration, locals: Set<string>): void {
  for (const parameter of node.parameters) {
    addBindingNames(parameter.name, locals)
  }
}

function addLexicalNames(
  block: ts.Block | ts.ModuleBlock | ts.CaseBlock,
  locals: Set<string>,
  types: Set<string>
): void {
  const statements = ts.isCaseBlock(block) ? block.clauses.flatMap((clause) => [...clause.statements]) : block.statements
  for (const statement of statements) {
    if (ts.isVariableStatement(statement) && !(statement.declarationList.flags & ts.NodeFlags.BlockScoped)) {
      continue
    }
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        addBindingNames(decl.name, locals)
      }
    }
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
      locals.add(statement.name.text)
    }
    if (
      (ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name
    ) {
      types.add(statement.name.text)
    }
  }
}

function addVarNames(node: ts.Node, locals: Set<string>): void {
  const visit = (child: ts.Node): void => {
    if (
      child !== node &&
      (ts.isFunctionDeclaration(child) ||
        ts.isFunctionExpression(child) ||
        ts.isArrowFunction(child) ||
        ts.isMethodDeclaration(child) ||
        ts.isConstructorDeclaration(child) ||
        ts.isGetAccessorDeclaration(child) ||
        ts.isSetAccessorDeclaration(child) ||
        ts.isClassDeclaration(child) ||
        ts.isClassExpression(child))
    ) {
      return
    }
    if (
      ts.isVariableDeclaration(child) &&
      ts.isVariableDeclarationList(child.parent) &&
      (child.parent.flags & ts.NodeFlags.BlockScoped) === 0
    ) {
      addBindingNames(child.name, locals)
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
}

function addBindingNames(name: ts.BindingName, locals: Set<string>): void {
  if (ts.isIdentifier(name)) {
    locals.add(name.text)
    return
  }
  for (const element of name.elements) {
    if (!ts.isOmittedExpression(element)) {
      addBindingNames(element.name, locals)
    }
  }
}

function unionNames(left: ReadonlySet<string>, right: ReadonlySet<string>): Set<string> {
  return new Set([...left, ...right])
}

function jsxTextValue(token: ts.Node, sourceFile: ts.SourceFile): string | null {
  const raw = normalizeNewlines(sourceFile.text.slice(token.pos, token.end))
  const lines = raw.split('\n')
  if (lines.length === 1) {
    return lines[0] ?? ''
  }
  const kept: string[] = []
  for (let idx = 0; idx < lines.length; idx += 1) {
    let line = lines[idx] ?? ''
    if (idx > 0) {
      line = line.replace(/^[ \t]+/, '')
    }
    if (idx < lines.length - 1) {
      line = line.replace(/[ \t]+$/, '')
    }
    if (line.length > 0) {
      kept.push(line)
    }
  }
  return kept.length > 0 ? kept.join(' ') : null
}

function digest(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\n')).digest('hex')
}

function createSource(path: string, source: string): ts.SourceFile | null {
  const kind = scriptKind(path)
  if (kind === undefined) {
    return null
  }
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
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

function normalizeNewlines(source: string): string {
  return source.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}
