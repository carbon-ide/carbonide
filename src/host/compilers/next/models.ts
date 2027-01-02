import * as ts from 'typescript'
import type { ActionCall, DataModel, GraphNode, ModelField, ModelUse, ModelUseKind, ProjectData } from '../../../shared/graph'
import { ACTION_NAMES, calledName, lineOf, nameOf, PAGES_API, plain, visit, type CodeNode, type SourceCode } from './sourceCode'

/**
 * The models of AWS Amplify, and the functions that read or change them. A function can use the client of Amplify, or a
 * command of DynamoDB with a table whose name is in a setting. The backend file says which model a setting stands for.
 * Only what the code says is a use. A table that is not clear gets none.
 */

type Input = {
  sources: ReadonlyMap<string, string>
  nodes: readonly GraphNode[]
  code: SourceCode
}

/** A table is a model, or what the caller of a function hands over as its parameter. */
type Table = { model: string } | { owner: string; parameter: number }

const COMMAND = /^(Get|Query|Scan|BatchGet|TransactGet|Put|Update|Delete|BatchWrite|TransactWrite)(Item|Items)?Command$/
const READS = /^(Get|Query|Scan|BatchGet|TransactGet|ConditionCheck)/
const CLIENT_READS = /^(get|list|observeQuery|onCreate|onUpdate|onDelete)/
const CLIENT_CHANGES = new Set(['create', 'update', 'delete'])
const RELATIONS = new Set(['belongsTo', 'hasMany', 'hasOne'])
/** A value can be a name for another name. Longer chains than this are not followed. */
const MAX_DEPTH = 6

/** The calls of a chain such as `a.string().required()`, the first one first. */
function chainOf(node: ts.Expression): ts.CallExpression[] {
  const calls: ts.CallExpression[] = []
  let at = plain(node)
  while (ts.isCallExpression(at) || ts.isPropertyAccessExpression(at)) {
    if (ts.isCallExpression(at)) {
      calls.unshift(at)
    }
    at = at.expression
  }
  return calls
}

/** The comment in `/** *\/` right above a model. */
function docOf(node: ts.Node): string | null {
  const text = node.getSourceFile().text
  const comment = ts.getLeadingCommentRanges(text, node.getFullStart())?.at(-1)
  const own = comment && text.slice(comment.pos, comment.end)
  return own?.startsWith('/**') ? own.replace(/^\/\*\*|\*\/$/g, '').replace(/^\s*\*/gm, '').replace(/\s+/g, ' ').trim() || null : null
}

function fieldOf(property: ts.ObjectLiteralElementLike): ModelField[] {
  const name = property.name && nameOf(property.name)
  if (!name || !ts.isPropertyAssignment(property)) {
    return []
  }
  const calls = chainOf(property.initializer)
  const first = calls[0]
  const type = first && calledName(first.expression)
  if (!type) {
    return []
  }
  const given = first.arguments[0] && nameOf(first.arguments[0])
  const names = calls.map((call) => calledName(call.expression))
  const isList = names.includes('array') || type === 'hasMany'
  const isRelation = RELATIONS.has(type)
  return [
    {
      name,
      type: `${(isRelation || type === 'ref') && given ? given : type}${isList ? '[]' : ''}`,
      required: names.includes('required'),
      to: isRelation ? (given ?? null) : null
    }
  ]
}

function readModels({ sources, code }: Input): DataModel[] {
  const models = new Map<string, DataModel>()
  /** What a name stands for, also in another file. Everything else is itself. */
  const valueOf = (node: ts.Expression, depth = 0): ts.Expression => {
    const own = plain(node)
    const found = ts.isIdentifier(own) && depth < MAX_DEPTH ? code.lookUp(own.text, own) : null
    return found && 'value' in found ? valueOf(found.value, depth + 1) : own
  }
  /** The `a.model(…)` of a value, which can have a name and more calls behind it. */
  const modelIn = (node: ts.Expression, depth = 0): ts.CallExpression | null => {
    const own = valueOf(node)
    const model = chainOf(own).find((call) => calledName(call.expression) === 'model')
    let root = own
    while (ts.isCallExpression(root) || ts.isPropertyAccessExpression(root)) {
      root = plain(root.expression)
    }
    return model ?? (root !== own && ts.isIdentifier(root) && depth < MAX_DEPTH ? modelIn(valueOf(root), depth + 1) : null)
  }
  const addModels = (node: ts.Expression, depth = 0): void => {
    const schema = valueOf(node)
    for (const property of ts.isObjectLiteralExpression(schema) ? schema.properties : []) {
      if (ts.isSpreadAssignment(property)) {
        if (depth < MAX_DEPTH) {
          addModels(property.expression, depth + 1)
        }
        continue
      }
      const name = property.name && nameOf(property.name)
      const value = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : null
      const model = value && modelIn(value)
      const fields = model?.arguments[0]
      if (!name || !fields || !ts.isObjectLiteralExpression(fields) || models.has(name)) {
        continue
      }
      // A model with a constant of its own stands there.
      let at: ts.Node = model
      while (!ts.isStatement(at) && !ts.isObjectLiteralElementLike(at)) {
        at = at.parent
      }
      const doc = docOf(property) ?? docOf(at)
      models.set(name, { name, file: at.getSourceFile().fileName, line: lineOf(at), doc, fields: fields.properties.flatMap(fieldOf) })
    }
  }
  for (const file of [...sources.keys()].sort()) {
    if (!/\ba\s*\.schema\s*\(/.test(sources.get(file)!)) {
      continue
    }
    visit(code.sourceOf(file), (node) => {
      if (ts.isCallExpression(node) && node.expression.getText() === 'a.schema' && node.arguments[0]) {
        addModels(node.arguments[0])
      }
    })
  }
  // `projectId` leads to `Project`. Only a name that is exactly the same counts.
  const byKey = new Map([...models.keys()].map((name) => [`${name.charAt(0).toLowerCase()}${name.slice(1)}Id`, name]))
  for (const model of models.values()) {
    for (const field of model.fields) {
      const named = byKey.get(field.name)
      // An id that is called like its own model names the thing itself.
      const to = field.to ?? (named === model.name ? null : (named ?? null))
      field.to = to !== null && models.has(to) ? to : null
    }
  }
  return [...models.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
}

/** An endpoint can have the same name, but the text of a request to it is its address, so it names no action. */
const isCloudHandler = ({ label, file }: CodeNode): boolean => label === 'handler' && !PAGES_API.test(file)

/** What a `switch`, or an `if` with one text, looks at. Null for every other one. */
function subjectOf(node: ts.Node): ts.Expression | null {
  const subject = ts.isSwitchStatement(node)
    ? node.expression
    : ts.isIfStatement(node) &&
        ts.isBinaryExpression(node.expression) &&
        node.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        ts.isStringLiteralLike(node.expression.right)
      ? node.expression.left
      : null
  return subject && plain(subject)
}

/** The same, but only when its name says that it is the action. */
function actionSubject(node: ts.Node): string | null {
  const subject = subjectOf(node)
  return subject && ACTION_NAMES.has(calledName(subject) ?? '') ? subject.getText() : null
}

/** The text that an `if` from `subjectOf` compares with. */
const textOf = (node: ts.IfStatement): string => ((node.expression as ts.BinaryExpression).right as ts.StringLiteralLike).text

/**
 * Whether a handler checks something that is called like an action, but never for this one. A case for it then looks at
 * another name, and what `actionsAt` finds is about something else.
 */
export function isOtherSubject(handler: ts.Node, action: string): boolean {
  let hasSubject = false
  let isNamed = false
  visit(handler, (node) => {
    if (actionSubject(node) === null) {
      return
    }
    hasSubject = true
    isNamed ||= ts.isSwitchStatement(node)
      ? node.caseBlock.clauses.some((clause) => ts.isCaseClause(clause) && nameOf(clause.expression) === action)
      : textOf(node as ts.IfStatement) === action
  })
  return hasSubject && !isNamed
}

/** Whether the code never goes on after this statement. */
function leaves(last: ts.Statement | undefined): boolean {
  if (!last) {
    return false
  }
  if (ts.isBlock(last)) {
    return leaves(last.statements.at(-1))
  }
  if (ts.isIfStatement(last)) {
    return leaves(last.thenStatement) && leaves(last.elseStatement)
  }
  if (ts.isTryStatement(last)) {
    const { tryBlock, catchClause, finallyBlock } = last
    return leaves(finallyBlock) || (leaves(tryBlock) && (!catchClause || leaves(catchClause.block)))
  }
  return ts.isReturnStatement(last) || ts.isThrowStatement(last) || ts.isBreakOrContinueStatement(last)
}

/** The actions that run a case, also those of the cases above that go on into it. Null when one of them is not clear. */
function actionsOfCase(clause: ts.CaseClause): string[] | null {
  const { clauses } = clause.parent
  const found: string[] = []
  for (let at = clauses.indexOf(clause); at >= 0; at -= 1) {
    const own = clauses[at]!
    if (own !== clause && leaves(own.statements.at(-1))) {
      break
    }
    if (!ts.isCaseClause(own) || !ts.isStringLiteralLike(own.expression)) {
      return null
    }
    found.push(own.expression.text)
  }
  return found.sort()
}

/** Whether an action goes on after a statement. An `if` for an action has one way for it, and any other `if` has two. */
function goesOn(own: ts.Statement | undefined, action: string): boolean {
  if (own && ts.isBlock(own)) {
    return own.statements.every((inner) => goesOn(inner, action))
  }
  if (own && ts.isTryStatement(own)) {
    const { tryBlock, catchClause, finallyBlock } = own
    return goesOn(finallyBlock, action) && (goesOn(tryBlock, action) || (catchClause !== undefined && goesOn(catchClause.block, action)))
  }
  if (!own || !ts.isIfStatement(own)) {
    return !leaves(own)
  }
  const isFor = actionSubject(own) === null ? null : textOf(own) === action
  return (isFor !== false && goesOn(own.thenStatement, action)) || (isFor !== true && goesOn(own.elseStatement, action))
}

/** The only actions that some code of a handler runs for. Null when it can run for any. */
export function actionsAt(node: ts.Node): string[] | null {
  let found: string[] | null = null
  /** Actions that the code does not run for. Only a case around it says which others there are. */
  const without = new Set<string>()
  /** What runs before the code in each block or case around it. */
  const before: ts.Statement[] = []
  let child = node
  for (let parent = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
    let outer: string[] | null = null
    /** The `switch` or the `if` that decides whether the code runs. */
    let chooser: ts.Node | null = null
    if (ts.isCaseClause(parent) && child !== parent.expression) {
      chooser = parent.parent.parent
      outer = actionSubject(chooser) === null ? null : actionsOfCase(parent)
    } else if (ts.isIfStatement(parent) && child === parent.thenStatement) {
      chooser = parent
      outer = actionSubject(parent) === null ? null : [textOf(parent)]
    } else if (ts.isIfStatement(parent) && child === parent.elseStatement && actionSubject(parent) !== null) {
      without.add(textOf(parent))
    }
    if (ts.isBlock(parent) || ts.isCaseOrDefaultClause(parent)) {
      before.push(...parent.statements.slice(0, Math.max(parent.statements.indexOf(child as ts.Statement), 0)))
    }
    if (chooser && subjectOf(chooser) && actionSubject(chooser) === null) {
      // The action can have another name here, so the code also counts for the texts of this check. A number or an enum adds none.
      const texts: string[] = ts.isCaseClause(parent) ? (actionsOfCase(parent) ?? []) : [textOf(parent as ts.IfStatement)]
      found = found && [...new Set([...found, ...texts])].sort()
    }
    if (outer) {
      const left = outer.filter((action) => !without.has(action) && before.every((own) => goesOn(own, action)))
      const own = left.length > 0 ? left : outer
      // Code inside two of them only runs for the actions that both have.
      const both: string[] = found?.filter((action) => own.includes(action)) ?? []
      found = both.length > 0 ? both : own
    }
    child = parent
  }
  if (found === null) {
    return null
  }
  return hasOneSubject(child) ? found : null
}

/** A handler can have many calls, and each of them asks this about the same code. */
const oneSubject = new WeakMap<ts.Node, boolean>()

/** When the handler looks at two things, such as `event.action` and `item.type`, it is not clear which one is the action. */
function hasOneSubject(handler: ts.Node): boolean {
  const known = oneSubject.get(handler)
  if (known !== undefined) {
    return known
  }
  const subjects = new Set<string>()
  visit(handler, (own) => {
    const subject = actionSubject(own)
    if (subject !== null) {
      subjects.add(subject)
    }
  })
  oneSubject.set(handler, subjects.size === 1)
  return subjects.size === 1
}

export function readData(input: Input): ProjectData {
  const models = readModels(input)
  if (models.length === 0) {
    return { models, uses: [] }
  }
  const calls = readCalls(input)
  return { models, uses: readUses(input, new Set(models.map(({ name }) => name))), ...(calls.length > 0 ? { calls } : {}) }
}

/** What handlers call only for some actions. A function that a handler also calls for any other reason is not in it. */
function readCalls({ sources, nodes, code }: Input): ActionCall[] {
  const found: ActionCall[] = []
  for (const handler of nodes) {
    const { id, file, code: own } = handler
    if (file === null || !own || !sources.has(file) || !isCloudHandler(handler as CodeNode)) {
      continue
    }
    /** By the line and the name of a call. Null when one of them can run for any action. */
    const actionsOfCall = new Map<string, string[] | null>()
    visit(code.sourceOf(file), (node) => {
      if (!ts.isCallExpression(node)) {
        return
      }
      const callee = plain(node.expression)
      const name = calledName(callee)
      if (name === null || code.around(node)?.id !== id) {
        return
      }
      const key = `${lineOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee)}:${name}`
      const before = actionsOfCall.get(key)
      const actions = before === null ? null : actionsAt(node)
      actionsOfCall.set(key, actions && [...(before ?? []), ...actions])
    })
    const byFunction = new Map<string, Set<string> | null>()
    for (const { kind, text, line, to } of own.uses) {
      if (kind !== 'calls' || to === null) {
        continue
      }
      const before = byFunction.get(to)
      const actions = actionsOfCall.get(`${line}:${text.split('.').at(-1)}`)
      byFunction.set(to, before === null || !actions ? null : new Set([...(before ?? []), ...actions]))
    }
    for (const [to, actions] of byFunction) {
      if (actions) {
        found.push({ from: id, to, actions: [...actions].sort() })
      }
    }
  }
  return found.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : 1))
}

function readUses({ sources, nodes, code }: Input, models: ReadonlySet<string>): ModelUse[] {
  const { sourceOf, around, lookUp } = code
  const byId = new Map(nodes.map((node) => [node.id, node]))

  const settings = readSettings()
  const settingsIn = (node: ts.Node): Table[] => {
    const found = new Set<string>()
    visit(node, (child) => {
      const model = settings.get(nameOf(child) ?? '')
      if (model) {
        found.add(model)
      }
    })
    return found.size === 1 ? [{ model: [...found][0]! }] : []
  }

  const tablesOf = (node: ts.Expression, depth = 0): Table[] => {
    const own = plain(node)
    if (depth > MAX_DEPTH) {
      return []
    }
    if (ts.isConditionalExpression(own)) {
      return [...tablesOf(own.whenTrue, depth + 1), ...tablesOf(own.whenFalse, depth + 1)]
    }
    if (ts.isObjectLiteralExpression(own)) {
      // The last one wins, as it does when the code runs.
      for (const property of [...own.properties].reverse()) {
        if (ts.isSpreadAssignment(property)) {
          const spread = tablesOf(property.expression, depth + 1)
          if (spread.length > 0 && !own.properties.some((other) => other.name && nameOf(other.name) === 'TableName')) {
            return spread
          }
        } else if (property.name && nameOf(property.name) === 'TableName') {
          return ts.isPropertyAssignment(property)
            ? tablesOf(property.initializer, depth + 1)
            : ts.isShorthandPropertyAssignment(property)
              ? tablesOf(property.name, depth + 1)
              : []
        }
      }
      return []
    }
    if (ts.isIdentifier(own)) {
      const found = lookUp(own.text, own)
      if (found && 'owner' in found) {
        const owner = around(found.owner)
        // A function without a place in the graph has no callers that are known.
        return owner && Math.abs(lineOf(found.owner) - owner.code.line) < 3 ? [{ owner: owner.id, parameter: found.parameter }] : []
      }
      return found && 'value' in found ? tablesOf(found.value, depth + 1) : []
    }
    if (ts.isPropertyAccessExpression(own) && ts.isIdentifier(own.expression)) {
      const found = lookUp(own.expression.text, own)
      const value = found && 'value' in found ? plain(found.value) : null
      if (value && ts.isObjectLiteralExpression(value)) {
        const property = value.properties.find((other) => other.name && nameOf(other.name) === own.name.text)
        return !property
          ? []
          : ts.isPropertyAssignment(property)
            ? tablesOf(property.initializer, depth + 1)
            : ts.isGetAccessor(property)
              ? settingsIn(property)
              : []
      }
    }
    const here = settingsIn(own)
    if (here.length > 0 || !ts.isCallExpression(own) || !ts.isIdentifier(own.expression) || own.arguments.length > 0) {
      return here
    }
    const called = lookUp(own.expression.text, own)
    return called && 'body' in called ? settingsIn(called.body) : called && 'value' in called ? settingsIn(called.value) : []
  }

  const uses = new Map<string, ModelUse>()
  /** What functions do with a table that they are handed, by the function and the place of the parameter. */
  const helpers = new Map<string, Map<number, Set<ModelUseKind>>>()
  let hasNew = true
  const add = (at: ts.Node, kind: ModelUseKind, tables: readonly Table[]): void => {
    const owner = around(at)
    for (const table of owner ? tables : []) {
      if ('model' in table) {
        const use: ModelUse = { from: owner!.id, model: table.model, kind, line: lineOf(at) }
        const key = JSON.stringify(use)
        const known = uses.get(key)
        const actions = isCloudHandler(owner!) ? actionsAt(at) : null
        // Two uses on one line count as one, which runs for the actions of both.
        if (actions && (!known || known.actions)) {
          use.actions = [...new Set([...(known?.actions ?? []), ...actions])].sort()
        }
        uses.set(key, use)
        continue
      }
      const own = helpers.get(table.owner) ?? new Map<number, Set<ModelUseKind>>()
      const kinds = own.get(table.parameter) ?? new Set<ModelUseKind>()
      hasNew ||= !kinds.has(kind)
      helpers.set(table.owner, own.set(table.parameter, kinds.add(kind)))
    }
  }

  for (const [file, text] of sources) {
    if (!/\b\w+Command\s*\(|\.models\./.test(text)) {
      continue
    }
    visit(sourceOf(file), (node) => {
      if (ts.isNewExpression(node)) {
        const command = calledName(node.expression) ?? ''
        const given = node.arguments?.[0]
        if (given && COMMAND.test(command)) {
          readCommand(node, command, given)
        }
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const { expression: model, name } = node.expression
        if (
          ts.isPropertyAccessExpression(model) &&
          ts.isPropertyAccessExpression(model.expression) &&
          model.expression.name.text === 'models' &&
          models.has(model.name.text)
        ) {
          const kind = CLIENT_CHANGES.has(name.text) ? 'changes' : CLIENT_READS.test(name.text) ? 'reads' : null
          if (kind) {
            add(node, kind, [{ model: model.name.text }])
          }
        }
      }
    })
  }

  while (hasNew) {
    hasNew = false
    for (const [file, text] of sources) {
      const isCaller = nodes.some((node) => node.file === file && node.code?.uses.some(({ to }) => to !== null && helpers.has(to)))
      if (!isCaller || !text) {
        continue
      }
      visit(sourceOf(file), (node) => {
        const name = ts.isCallExpression(node) ? calledName(node.expression) : null
        if (!ts.isCallExpression(node) || name === null) {
          return
        }
        const line = lineOf(node)
        const caller = byId.get(around(node)?.id ?? '')
        const use = caller?.code?.uses.find(
          (own) => own.kind === 'calls' && own.line === line && own.text.split('.').at(-1) === name && own.to !== null && helpers.has(own.to)
        )
        for (const [parameter, kinds] of use ? [...helpers.get(use.to!)!] : []) {
          const given = node.arguments[parameter]
          const tables = given ? tablesOf(given) : []
          kinds.forEach((kind) => add(node, kind, tables))
        }
      })
    }
  }
  return [...uses.values()].sort(
    (a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0) || a.line - b.line || (a.model + a.kind < b.model + b.kind ? -1 : 1)
  )

  function readCommand(node: ts.NewExpression, command: string, given: ts.Expression): void {
    const kind = READS.test(command) ? 'reads' : 'changes'
    if (!/^(Batch|Transact)/.test(command)) {
      add(node, kind, tablesOf(given))
      return
    }
    visit(given, (child) => {
      if (ts.isPropertyAssignment(child) && ts.isComputedPropertyName(child.name) && command.startsWith('Batch')) {
        add(node, kind, tablesOf(child.name.expression))
      } else if (ts.isObjectLiteralExpression(child) && ts.isPropertyAssignment(child.parent) && command.startsWith('Transact')) {
        const part = nameOf(child.parent.name) ?? ''
        if (/^(Get|Put|Update|Delete|ConditionCheck)$/.test(part)) {
          add(node, READS.test(part) ? 'reads' : 'changes', tablesOf(child))
        }
      }
    })
  }

  /** The model that each setting stands for. Null when the backend gives it several. */
  function readSettings(): Map<string, string | null> {
    const found = new Map<string, string | null>()
    for (const [file, text] of sources) {
      if (!/\bdefineBackend\s*\(/.test(text)) {
        continue
      }
      const modelsIn = (node: ts.Node, depth = 0): Set<string> => {
        const own = new Set<string>()
        visit(node, (child) => {
          const table = ts.isPropertyAccessExpression(child)
            ? child.name.text
            : ts.isElementAccessExpression(child) && ts.isStringLiteralLike(child.argumentExpression)
              ? child.argumentExpression.text
              : null
          if ((ts.isPropertyAccessExpression(child) || ts.isElementAccessExpression(child)) && table !== null && models.has(table)) {
            const from = ts.isIdentifier(child.expression) ? lookUp(child.expression.text, child) : { value: child.expression }
            if (from && 'value' in from && /\.resources\.tables$/.test(from.value.getText())) {
              own.add(table)
            }
          } else if (ts.isIdentifier(child) && depth < 3 && !(ts.isPropertyAccessExpression(child.parent) && child.parent.name === child)) {
            const value = lookUp(child.text, child)
            if (value && 'value' in value && !ts.isObjectLiteralExpression(value.value) && !/\bdefineBackend\b/.test(value.value.getText())) {
              modelsIn(value.value, depth + 1).forEach((model) => own.add(model))
            }
          }
        })
        return own
      }
      const give = (name: string | null, value: ts.Node | undefined): void => {
        const meant = name !== null && value ? [...modelsIn(value)] : []
        if (name !== null && meant.length === 1) {
          found.set(name, found.has(name) && found.get(name) !== meant[0] ? null : meant[0]!)
        }
      }
      visit(sourceOf(file), (node) => {
        if (ts.isPropertyAssignment(node) && !ts.isObjectLiteralExpression(node.initializer)) {
          give(nameOf(node.name), node.initializer)
        } else if (ts.isCallExpression(node) && calledName(node.expression) === 'addEnvironment' && node.arguments[0]) {
          give(nameOf(node.arguments[0]), node.arguments[1])
        }
      })
    }
    return found
  }
}
