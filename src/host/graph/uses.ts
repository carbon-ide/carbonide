import * as ts from 'typescript'
import type { UseKind } from '../../shared/graph'

/** What a name stands for, as far as its own file shows. */
export type NameTarget =
  /** Position in the functions of the file. */
  | { fn: number }
  | { class: string }
  /** The name that an import has in the file, and what is read from it, as in `client.restart`. */
  | { import: string; path: string[] }

export type ParsedUse = {
  kind: UseKind
  text: string
  line: number
  /** Null when the file does not show what the name stands for. */
  target: NameTarget | null
}

export type FunctionLiteral = ts.ArrowFunction | ts.FunctionExpression
type FunctionNode = ts.FunctionLikeDeclaration

/** A function, component or method while its file is read. */
export type Entry = {
  name: string
  className: string | null
  isMethod: boolean
  /** What stands for the entry in the code. Its lines, its text and its doc come from here. */
  node: ts.Node
  /** Where its uses are. */
  body: ts.Node
  /** The function that runs, also when a call such as `memo` wraps it. */
  literal: ts.Node | null
  /** The function around it. */
  parent: Entry | null
  /** Set for wrapped functions and functions inside others. They have no brief, see `listBriefSymbols`. */
  isAdded: boolean
  uses: PendingUse[]
}

/** `node` is what the code names, and `at` is where its line is. */
type PendingUse = { kind: UseKind; node: ts.Node; at: ts.Node; scope: Scope }

/** `other` is a parameter, a variable or anything else that hides what has the same name further out. */
export type Binding = Entry | { class: string } | ImportBinding | 'other'

/** `isFile` is set for `import * as`. */
type ImportBinding = { import: string; isFile: boolean }

export type Scope = { names: Map<string, Binding> | null; parent: Scope | null; isFunction: boolean }

const TEXT_LIMIT = 80
/** Calls that give a component back, also when the file does not import them. */
const REACT_WRAPPERS = new Set(['memo', 'forwardRef', 'React'])

export function newScope(parent: Scope | null, isFunction: boolean): Scope {
  return { names: null, parent, isFunction }
}

/** A function or class that is declared twice is `other`, because the code does not show which one is meant. */
export function declare(scope: Scope, name: string, binding: Binding): void {
  scope.names ??= new Map()
  scope.names.set(name, binding !== 'other' && scope.names.has(name) ? 'other' : binding)
}

export function declareNames(scope: Scope, name: ts.BindingName): void {
  if (ts.isIdentifier(name)) {
    declare(scope, name.text, 'other')
    return
  }
  for (const element of name.elements) {
    if (!ts.isOmittedExpression(element)) {
      declareNames(scope, element.name)
    }
  }
}

function lookUp(scope: Scope, name: string): Binding | undefined {
  for (let current: Scope | null = scope; current; current = current.parent) {
    const binding = current.names?.get(name)
    if (binding) {
      return binding
    }
  }
  return undefined
}

/** Makes the name `other` where it is declared. */
function hide(scope: Scope, name: string): void {
  for (let current: Scope | null = scope; current; current = current.parent) {
    if (current.names?.has(name)) {
      current.names.set(name, 'other')
      return
    }
  }
}

/**
 * What a name stands for, or what `expression` reads from it. `indexOf` has the position of each entry.
 */
export function targetOf(
  scope: Scope,
  root: string,
  expression: ts.Node | null,
  indexOf: ReadonlyMap<Entry, number>
): NameTarget | null {
  const binding = lookUp(scope, root)
  if (!binding || binding === 'other') {
    return null
  }
  if ('import' in binding) {
    return { import: binding.import, path: expression ? pathOf(expression) : [] }
  }
  if (expression && ts.isPropertyAccessExpression(expression)) {
    return null
  }
  if ('class' in binding) {
    return binding
  }
  const fn = indexOf.get(binding)
  return fn === undefined ? null : { fn }
}

export function isComponentName(name: string): boolean {
  return /^[A-Z]/.test(name)
}

export function isFunctionLiteral(node: ts.Node): node is FunctionLiteral {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node)
}

/** The expression without parentheses, type assertions and `!`. */
export function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

/** The first name of a call such as `memo(…)`, `React.memo(…)` or `connect(…)(…)`. */
function wrapperRoot(call: ts.CallExpression): { root: string; isRead: boolean } | null {
  const callee = unwrap(call.expression)
  if (ts.isCallExpression(callee)) {
    return wrapperRoot(callee)
  }
  if (ts.isIdentifier(callee)) {
    return { root: callee.text, isRead: false }
  }
  return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
    ? { root: callee.expression.text, isRead: true }
    : null
}

/**
 * What a call such as `memo(…)` wraps: a function, or a component by its name. Null for other calls, such as
 * `setTimeout(…)` or `list.map(…)`, whose result is not the function that they get.
 */
export function wrappedBy(
  expression: ts.Expression,
  scope: Scope,
  isComponent: boolean
): FunctionLiteral | ts.Identifier | null {
  const call = unwrap(expression)
  if (!ts.isCallExpression(call)) {
    return null
  }
  const callee = wrapperRoot(call)
  if (!callee) {
    return null
  }
  const declared = lookUp(scope, callee.root)
  // What is read from a whole file is an export, like an imported name. Any other object can be a list with a `map`.
  const isFile = typeof declared === 'object' && 'import' in declared && declared.isFile
  if (!REACT_WRAPPERS.has(callee.root) && (callee.isRead ? !isFile : !declared)) {
    return null
  }
  // A component can come after options. Anything else that is wrapped comes first.
  for (const argument of isComponent ? call.arguments : call.arguments.slice(0, 1)) {
    const inner = unwrap(argument)
    if (isFunctionLiteral(inner)) {
      return inner
    }
    // Without JSX in the file, `const User = model(UserSchema)` is not a component.
    const canBeComponent =
      REACT_WRAPPERS.has(callee.root) || call.getSourceFile().languageVariant === ts.LanguageVariant.JSX
    if (isComponent && canBeComponent && ts.isIdentifier(inner) && isComponentName(inner.text)) {
      return inner
    }
    const deeper = wrappedBy(inner, scope, isComponent)
    if (deeper) {
      return deeper
    }
  }
  return null
}

export function hasServerDirective(node: ts.Node | null): boolean {
  const body = node && ts.isFunctionLike(node) && 'body' in node ? (node as FunctionNode).body : undefined
  return body !== undefined && ts.isBlock(body) && hasDirective(body.statements, 'use server')
}

export function hasDirective(statements: readonly ts.Statement[], text: string): boolean {
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) {
      return false
    }
    if (statement.expression.text === text) {
      return true
    }
  }
  return false
}

export function lineOf(sourceFile: ts.SourceFile, position: number): number {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1
}

/** The start of the code of a node on one line. Only as much text is read as the result needs. */
export function snippet(sourceFile: ts.SourceFile, node: ts.Node): string {
  const start = node.getStart(sourceFile)
  const collapse = (end: number): string => sourceFile.text.slice(start, end).split(/\s+/).join(' ')
  const near = Math.min(node.end, start + TEXT_LIMIT * 5)
  let collapsed = collapse(near)
  // The last character can be half of a gap, so it does not count.
  if (near < node.end && collapsed.length <= TEXT_LIMIT + 1) {
    collapsed = collapse(node.end)
  }
  return collapsed.length <= TEXT_LIMIT ? collapsed : `${collapsed.slice(0, TEXT_LIMIT - 3)}...`
}

/**
 * Collects what the entries of a file use, and adds the entries inside them. Names are only looked up afterwards, in
 * `finishUses`, because a function can be used above the line that declares it.
 *
 * `rest` has other code of the file, which is only read for the names that it gives a new value.
 */
export function readUses(
  tops: readonly Entry[],
  rest: readonly ts.Node[],
  fileScope: Scope
): Entry[] {
  const entries: Entry[] = []
  const writes: Array<{ name: string; scope: Scope }> = []
  let owner: Entry
  let scope = fileScope

  function within(inner: Scope, run: () => void): void {
    const outer = scope
    scope = inner
    run()
    scope = outer
  }

  function addUse(kind: UseKind, node: ts.Node, at = node): void {
    owner.uses.push({ kind, node, at, scope })
  }

  function newEntry(name: string, node: ts.Node, body: ts.Node, literal: ts.Node | null): Entry {
    const entry: Entry = {
      name,
      className: null,
      isMethod: false,
      node,
      body,
      literal,
      parent: owner,
      isAdded: true,
      uses: []
    }
    entries.push(entry)
    return entry
  }

  function readEntry(entry: Entry): void {
    const outer = owner
    owner = entry
    visit(entry.body)
    owner = outer
  }

  function readFunction(node: FunctionNode): void {
    // Without a name of its own, only a server action is more than a part of the function around it.
    if (node !== owner.literal && hasServerDirective(node)) {
      readEntry(newEntry(inlineName(node), node, node, node))
      return
    }
    const inner = newScope(scope, true)
    if (ts.isFunctionExpression(node) && node.name) {
      declare(inner, node.name.text, node === owner.literal ? owner : 'other')
    }
    for (const parameter of node.parameters) {
      declareNames(inner, parameter.name)
    }
    within(inner, () =>
      ts.forEachChild(node, (child) => {
        if (child === node.body && ts.isBlock(child)) {
          // The default value of a parameter does not see what the body declares.
          within(newScope(inner, true), () => ts.forEachChild(child, visit))
        } else {
          visit(child)
        }
      })
    )
  }

  function readVariables(list: ts.VariableDeclarationList): void {
    let target = scope
    while (!(list.flags & ts.NodeFlags.BlockScoped) && !target.isFunction && target.parent) {
      target = target.parent
    }
    for (const declaration of list.declarations) {
      const { name, initializer } = declaration
      const literal = ts.isIdentifier(name) && initializer ? innerFunction(name.text, initializer) : null
      if (ts.isIdentifier(name) && initializer && literal) {
        const entry = newEntry(name.text, declaration, initializer, literal)
        declare(target, name.text, entry)
        readEntry(entry)
      } else {
        declareNames(target, name)
        visit(name)
        if (initializer) {
          visit(initializer)
        }
      }
    }
  }

  function innerFunction(name: string, initializer: ts.Expression): ts.Node | null {
    const value = unwrap(initializer)
    if (isFunctionLiteral(value)) {
      return value
    }
    if (isComponentName(name)) {
      return wrappedBy(value, scope, true)
    }
    if (!ts.isCallExpression(value)) {
      return null
    }
    const callee = ts.isPropertyAccessExpression(value.expression) ? value.expression.name : value.expression
    const [first] = value.arguments
    const isCallback = ts.isIdentifier(callee) && callee.text === 'useCallback'
    return isCallback && first && isFunctionLiteral(unwrap(first)) ? unwrap(first) : null
  }

  /** Notes the names that `save = …`, `[save] = …` or `({ save } = …)` give a new value. */
  function readWrite(target: ts.Node): void {
    if (ts.isIdentifier(target)) {
      writes.push({ name: target.text, scope })
    } else if (ts.isShorthandPropertyAssignment(target)) {
      readWrite(target.name)
    } else if (ts.isPropertyAssignment(target)) {
      readWrite(unwrap(target.initializer))
    } else if (ts.isSpreadElement(target) || ts.isSpreadAssignment(target)) {
      readWrite(unwrap(target.expression))
    } else if (ts.isArrayLiteralExpression(target)) {
      target.elements.forEach((element) => readWrite(unwrap(element)))
    } else if (ts.isObjectLiteralExpression(target)) {
      target.properties.forEach(readWrite)
    }
  }

  function readCall(whole: ts.Expression): void {
    const callee = unwrap(whole)
    if (callee.kind === ts.SyntaxKind.SuperKeyword || callee.kind === ts.SyntaxKind.ImportKeyword) {
      return
    }
    if (isFunctionLiteral(callee)) {
      visit(callee)
      return
    }
    const isRead = ts.isPropertyAccessExpression(callee)
    if (isRead) {
      // `save.bind(…)` also hands over `save`, which comes first in the code.
      visit(callee.expression)
    }
    addUse('calls', callee, isRead ? callee.name : callee)
    if (!isRead && !ts.isIdentifier(callee)) {
      visit(callee)
    }
  }

  function readTag(element: ts.JsxOpeningLikeElement): void {
    const tag = element.tagName
    const isHtml = ts.isJsxNamespacedName(tag) || (ts.isIdentifier(tag) && /^[a-z]/.test(tag.text))
    if (!isHtml) {
      addUse('shows', tag, element)
    }
    visit(element.attributes)
  }

  function visit(node: ts.Node): void {
    const { kind } = node
    // Types use no function, and what comes before the first node is a keyword, a sign or a plain value.
    if (
      (kind < ts.SyntaxKind.FirstNode && kind !== ts.SyntaxKind.Identifier) ||
      (kind >= ts.SyntaxKind.FirstTypeNode && kind <= ts.SyntaxKind.LastTypeNode)
    ) {
      return
    }
    switch (kind) {
      case ts.SyntaxKind.InterfaceDeclaration:
      case ts.SyntaxKind.TypeAliasDeclaration:
      case ts.SyntaxKind.JsxClosingElement:
        return
      case ts.SyntaxKind.Identifier: {
        const name = node as ts.Identifier
        if (isRead(name)) {
          // `memo(Card)` shows what it wraps.
          addUse(name === owner.literal ? 'shows' : 'passes', name)
        }
        return
      }
      case ts.SyntaxKind.PropertyAccessExpression: {
        if (rootOf(node)) {
          addUse('passes', node)
        } else {
          visit((node as ts.PropertyAccessExpression).expression)
        }
        return
      }
      case ts.SyntaxKind.CallExpression: {
        const call = node as ts.CallExpression
        readCall(call.expression)
        call.arguments.forEach(visit)
        return
      }
      case ts.SyntaxKind.BinaryExpression: {
        // A long chain such as `a + b + …` is nested on its left side, too deep to visit one inside the other.
        const rights: ts.Expression[] = []
        let current = node
        while (ts.isBinaryExpression(current)) {
          const { left, operatorToken, right } = current
          if (
            operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            operatorToken.kind <= ts.SyntaxKind.LastAssignment
          ) {
            readWrite(unwrap(left))
          }
          rights.push(right)
          current = left
        }
        visit(current)
        rights.reverse().forEach(visit)
        return
      }
      case ts.SyntaxKind.TaggedTemplateExpression: {
        const tagged = node as ts.TaggedTemplateExpression
        readCall(tagged.tag)
        visit(tagged.template)
        return
      }
      case ts.SyntaxKind.JsxOpeningElement:
      case ts.SyntaxKind.JsxSelfClosingElement:
        readTag(node as ts.JsxOpeningLikeElement)
        return
      case ts.SyntaxKind.FunctionDeclaration: {
        const inner = node as ts.FunctionDeclaration
        if (inner === owner.literal) {
          readFunction(inner)
        } else if (inner.body) {
          const entry = newEntry(inner.name?.text ?? 'default', inner, inner, inner)
          declare(scope, entry.name, entry)
          readEntry(entry)
        }
        return
      }
      case ts.SyntaxKind.FunctionExpression:
      case ts.SyntaxKind.ArrowFunction:
      case ts.SyntaxKind.MethodDeclaration:
      case ts.SyntaxKind.Constructor:
      case ts.SyntaxKind.GetAccessor:
      case ts.SyntaxKind.SetAccessor:
        readFunction(node as FunctionNode)
        return
      case ts.SyntaxKind.VariableDeclarationList:
        readVariables(node as ts.VariableDeclarationList)
        return
      case ts.SyntaxKind.ClassDeclaration:
      case ts.SyntaxKind.EnumDeclaration: {
        const { name } = node as ts.ClassDeclaration | ts.EnumDeclaration
        if (name) {
          declare(scope, name.text, 'other')
        }
        ts.forEachChild(node, visit)
        return
      }
      case ts.SyntaxKind.ClassExpression:
      case ts.SyntaxKind.CatchClause:
      case ts.SyntaxKind.Block:
      case ts.SyntaxKind.ModuleBlock:
      case ts.SyntaxKind.CaseBlock:
      case ts.SyntaxKind.ForStatement:
      case ts.SyntaxKind.ForInStatement:
      case ts.SyntaxKind.ForOfStatement: {
        // A `var` stays inside a namespace and inside the static block of a class.
        const isFunction = ts.isModuleBlock(node) || ts.isClassStaticBlockDeclaration(node.parent)
        const inner = newScope(scope, isFunction)
        if (ts.isClassExpression(node) && node.name) {
          declare(inner, node.name.text, 'other')
        } else if (ts.isCatchClause(node) && node.variableDeclaration) {
          declareNames(inner, node.variableDeclaration.name)
        } else if (
          (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
          !ts.isVariableDeclarationList(node.initializer)
        ) {
          readWrite(unwrap(node.initializer))
        }
        within(inner, () => ts.forEachChild(node, visit))
        return
      }
      default:
        ts.forEachChild(node, visit)
    }
  }

  for (const top of tops) {
    entries.push(top)
    owner = top
    visit(top.body)
  }
  const count = entries.length
  for (const node of rest) {
    owner = newEntry('', node, node, null)
    visit(node)
  }
  // Code outside of the functions has no entries.
  entries.length = count
  // The code does not show which value such a name has where it is used.
  for (const write of writes) {
    hide(write.scope, write.name)
  }
  return entries
}

/** The uses of an entry with what their names stand for. `indexOf` has the position of each entry of the file. */
export function finishUses(
  sourceFile: ts.SourceFile,
  entry: Entry,
  indexOf: ReadonlyMap<Entry, number>
): ParsedUse[] {
  const uses: ParsedUse[] = []
  for (const { kind, node, at, scope } of entry.uses) {
    const root = rootOf(node)
    const target = root === null ? null : targetOf(scope, root, node, indexOf)
    // A name that is only mentioned is mostly a value. It counts when it can be a function.
    if (kind !== 'passes' || target !== null) {
      const text = ts.isIdentifier(node) ? node.text : snippet(sourceFile, node)
      uses.push({ kind, text, line: lineOf(sourceFile, at.getStart(sourceFile)), target })
    }
  }
  return uses
}

/** `client` for `client.restart`. Null when the code does not start with a name. */
function rootOf(expression: ts.Node): string | null {
  let current = expression
  while (ts.isPropertyAccessExpression(current)) {
    current = unwrap(current.expression)
  }
  return ts.isIdentifier(current) ? current.text : null
}

/** The names that are read from the first one, such as `['restart']` for `client.restart`. */
function pathOf(expression: ts.Node): string[] {
  const path: string[] = []
  let current = expression
  while (ts.isPropertyAccessExpression(current)) {
    path.unshift(current.name.text)
    current = unwrap(current.expression)
  }
  return path
}

/** Whether the name reads a value. The names of properties, parameters and declarations do not. */
function isRead(name: ts.Identifier): boolean {
  if (ts.isShorthandPropertyAssignment(name.parent)) {
    return true
  }
  const parent = name.parent as ts.Node & { name?: ts.Node; propertyName?: ts.Node; label?: ts.Node }
  return parent.name !== name && parent.propertyName !== name && parent.label !== name
}

/** The name of a server action that is written where it is used, such as `action` for `action={async () => …}`. */
function inlineName(node: FunctionNode): string {
  if (node.name && ts.isIdentifier(node.name)) {
    return node.name.text
  }
  for (let current: ts.Node = node.parent; !ts.isSourceFile(current); current = current.parent) {
    if (
      (ts.isJsxAttribute(current) || ts.isPropertyAssignment(current) || ts.isVariableDeclaration(current)) &&
      ts.isIdentifier(current.name)
    ) {
      return current.name.text
    }
    if (ts.isStatement(current)) {
      break
    }
  }
  return 'action'
}
