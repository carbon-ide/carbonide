import { posix } from 'node:path'
import * as ts from 'typescript'
import type { GraphNode, ModelUse, NodeUse } from '../../../shared/graph'
import { actionsAt, isOtherSubject } from './models'
import type { Structural } from './routes'
import { ACTION_NAMES, calledName, lineOf, nameOf, PAGES_API, visit, type CodeNode, type SourceCode } from './sourceCode'

/**
 * The ways from one function to another one that runs somewhere else. A `fetch` names the address of a route handler. With
 * AWS Amplify, a call of a cloud function or a message in a queue names a setting, and the backend file says what it is.
 * Only what the code says is linked. An address or a setting that is not clear gets no link.
 */

type Input = {
  structural: readonly Structural[]
  files: readonly string[]
  sources: ReadonlyMap<string, string>
  nodes: readonly GraphNode[]
  code: SourceCode
  resolveFile: (from: string, spec: string) => string | null
  /** What the functions of the project do with models. */
  modelUses: readonly ModelUse[]
}

export type RemoteUse = { from: string; use: NodeUse }

type RemoteUses = {
  uses: RemoteUse[]
  /**
   * Actions that count for everything in a handler, by its id. Its case for them looks at another name, so the actions of
   * what it does are about something else.
   */
  unclear: ReadonlyMap<string, ReadonlySet<string>>
}

/** A part of an address that is only known when the app runs is null. */
type TextPart = string | null
const FETCHES = /fetch|request|axios|swr/i
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
/** More ways to write one address than this are not followed. */
const MAX_ADDRESSES = 8

/** The only value of a name that never changes. With two of the same name it is not clear which one counts. */
function constants(source: ts.SourceFile): Map<string, ts.Expression | null> {
  const found = new Map<string, ts.Expression | null>()
  visit(source, (node) => {
    if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      found.set(node.name.text, null)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const isConst = ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0
      found.set(node.name.text, isConst && node.initializer && !found.has(node.name.text) ? node.initializer : null)
    } else if (
      // A name from a pattern or from another file has a value that is not here.
      (ts.isBindingElement(node) || ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      found.set(node.name.text, null)
    }
  })
  return found
}

function textsOf(node: ts.Expression, names: ReadonlyMap<string, ts.Expression | null>, depth = 0): TextPart[][] {
  if (ts.isStringLiteralLike(node)) {
    return [[node.text]]
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return textsOf(node.expression, names, depth)
  }
  if (ts.isConditionalExpression(node)) {
    return [...textsOf(node.whenTrue, names, depth), ...textsOf(node.whenFalse, names, depth)]
  }
  const join = (left: TextPart[][], right: TextPart[][]): TextPart[][] =>
    left.length * right.length > MAX_ADDRESSES ? [[null]] : left.flatMap((a) => right.map((b) => [...a, ...b]))
  if (ts.isTemplateExpression(node)) {
    return node.templateSpans.reduce(
      (texts, { expression, literal }) => join(join(texts, textsOf(expression, names, depth)), [[literal.text]]),
      [[node.head.text]] as TextPart[][]
    )
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return join(textsOf(node.left, names, depth), textsOf(node.right, names, depth))
  }
  const value = ts.isIdentifier(node) && depth < 3 ? names.get(node.text) : undefined
  return value ? textsOf(value, names, depth + 1) : [[null]]
}

function objectOf(node: ts.Expression, names: ReadonlyMap<string, ts.Expression | null>, depth = 0): ts.ObjectLiteralExpression | null {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return objectOf(node.expression, names, depth)
  }
  const value = ts.isIdentifier(node) && depth < 3 ? names.get(node.text) : undefined
  return ts.isObjectLiteralExpression(node) ? node : value ? objectOf(value, names, depth + 1) : null
}

/** `POST` for `axios.post(…)`. */
function axiosMethod({ expression }: ts.CallExpression): string | null {
  const isAxios = ts.isPropertyAccessExpression(expression) && nameOf(expression.expression) === 'axios'
  const method = isAxios ? expression.name.text.toUpperCase() : ''
  return METHODS.includes(method) ? method : null
}

/** The methods that a request can have. Without one it is a `GET`, but only when all of its options are clear. */
function methodsOf(call: ts.CallExpression, names: ReadonlyMap<string, ts.Expression | null>, text: string): string[] {
  const name = calledName(call.expression) ?? ''
  const others = call.arguments.slice(1)
  const verb = axiosMethod(call)
  if (verb) {
    return [verb]
  }
  if (/^useSWR/.test(name)) {
    // It gets a function that asks for the address. The one of a mutation can use any method.
    return /^useSWR(Immutable)?$/.test(name) ? ['GET'] : []
  }
  if (others.length === 0) {
    return ['GET']
  }
  const at = others.findIndex((own) => objectOf(own, names) !== null)
  const given = others[at]
  const options = given && objectOf(given, names)
  // The code can still set the method of an object that has a name.
  if (!options || (ts.isIdentifier(given) && text.includes(`${given.text}.method`))) {
    return []
  }
  const methodAt = options.properties.findIndex((own) => own.name && nameOf(own.name) === 'method')
  const method = options.properties[methodAt]
  if (options.properties.slice(methodAt + 1).some(ts.isSpreadAssignment)) {
    return []
  }
  if (!method) {
    return at === 0 ? ['GET'] : []
  }
  return ts.isPropertyAssignment(method)
    ? textsOf(method.initializer, names).flatMap((parts) => (parts.length === 1 && parts[0] ? [parts[0].toUpperCase()] : []))
    : []
}

type Endpoint = { file: string; segments: string[] }

/** The route handler that an address leads to. A fixed name wins over `[id]`, as in Next.js. */
function endpointOf(parts: TextPart[], endpoints: readonly Endpoint[]): Endpoint | null {
  const marked = parts.map((part) => part ?? '\0').join('')
  const path = marked.split(/[?#]/)[0]!
  if (!path.startsWith('/')) {
    return null
  }
  const find = (address: string): Endpoint | null => {
    const own = address.split('/').filter(Boolean)
    const fits = endpoints.flatMap((endpoint) => {
      const { segments } = endpoint
      const rest = segments.findIndex((name) => /^\[{1,2}\.\.\./.test(name))
      const isOptional = rest >= 0 && segments[rest]!.startsWith('[[')
      const isLong = rest < 0 ? own.length === segments.length : own.length >= rest + (isOptional ? 0 : 1)
      const fixed = rest < 0 ? segments : segments.slice(0, rest)
      return isLong && fixed.every((name, at) => name === own[at] || name.startsWith('['))
        ? [{ endpoint, key: fixed.map((name) => (name.startsWith('[') ? '1' : '0')).join('') + (rest < 0 ? '' : '2') }]
        : []
    })
    fits.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    return fits[0] && fits[0].key !== fits[1]?.key ? fits[0].endpoint : null
  }
  // What stands right behind a name, as in `/api/devices${query}`, is mostly a query.
  return find(path) ?? (/[^/]\0$/.test(path) ? find(path.slice(0, -1)) : null)
}

/** The text of a property in an object that is written in the code. */
function propertyOf(node: ts.Node, isWanted: (name: string) => boolean): ts.Expression | null {
  let found: ts.Expression | null = null
  visit(node, (child) => {
    if (found === null && ts.isPropertyAssignment(child) && isWanted(nameOf(child.name) ?? '')) {
      found = child.initializer
    }
  })
  return found
}

/** The file with the code of a cloud function, as its resource file names it. Null when that is not clear. */
function entryOf(resource: ts.SourceFile, name: string): string | null {
  const declaration = resource.statements
    .flatMap((statement) => (ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : []))
    .find((own) => nameOf(own.name) === name)
  const call = declaration?.initializer
  if (!call || !ts.isCallExpression(call) || calledName(call.expression) !== 'defineFunction') {
    return null
  }
  const options = call.arguments[0]
  if (!options) {
    return './handler.ts'
  }
  if (!ts.isObjectLiteralExpression(options)) {
    return null
  }
  const entry = options.properties.find((own) => own.name && nameOf(own.name) === 'entry')
  if (!entry) {
    return options.properties.some(ts.isSpreadAssignment) ? null : './handler.ts'
  }
  return ts.isPropertyAssignment(entry) && ts.isStringLiteralLike(entry.initializer) ? entry.initializer.text : null
}

export function readRemoteUses({ structural, files, sources, nodes, code, resolveFile, modelUses }: Input): RemoteUses {
  const known = new Set(files)
  const { sourceOf, around, topLevel } = code

  const uses = new Map<string, RemoteUse>()
  const unclear = new Map<string, Set<string>>()
  const add = (from: CodeNode | null, kind: 'requests' | 'starts', text: string, at: ts.Node, to: CodeNode | null): void => {
    if (from && to && from.id !== to.id) {
      const use = { kind, text, line: lineOf(at), to: to.id }
      uses.set(JSON.stringify([from.id, use]), { from: from.id, use })
    }
  }

  const endpoints = structural.flatMap(({ kind, label, file }): Endpoint[] =>
    kind === 'endpoint' ? [{ file, segments: label.split('/').filter(Boolean) }] : []
  )
  /** The function that a file exports as its default. */
  const defaultOf = (file: string): CodeNode | null => {
    for (const statement of sourceOf(file).statements) {
      if (ts.isFunctionDeclaration(statement) && ts.getCombinedModifierFlags(statement) & ts.ModifierFlags.Default) {
        return topLevel(file, statement.name?.text ?? 'default')
      }
      if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
        return topLevel(file, nameOf(statement.expression) ?? 'default')
      }
    }
    return null
  }
  for (const [file, text] of sources) {
    if (endpoints.length === 0|| !FETCHES.test(text) || !/["'`]\//.test(text)) {
      continue
    }
    const source = sourceOf(file)
    const names = constants(source)
    visit(source, (node) => {
      if (!ts.isCallExpression(node) || !(FETCHES.test(calledName(node.expression) ?? '') || axiosMethod(node))) {
        return
      }
      const address = node.arguments[0]
      if (!address) {
        return
      }
      const methods = methodsOf(node, names, text)
      for (const parts of textsOf(address, names)) {
        const endpoint = endpointOf(parts, endpoints)
        if (endpoint && PAGES_API.test(endpoint.file)) {
          // One function takes every method there, so it is the right one also when the method is not clear.
          const method = methods.length === 1 ? `${methods[0]} ` : ''
          add(around(node), 'requests', `${method}/${endpoint.segments.join('/')}`, node, defaultOf(endpoint.file))
          continue
        }
        for (const own of endpoint ? methods.filter((name) => METHODS.includes(name)) : []) {
          add(around(node), 'requests', `${own} /${endpoint!.segments.join('/')}`, node, topLevel(endpoint!.file, own))
        }
      }
    })
  }

  for (const [file, text] of sources) {
    if (/\bdefineBackend\s*\(/.test(text)) {
      readAmplify(file)
    }
  }
  return { uses: [...uses.values()], unclear }

  function readAmplify(backendFile: string): void {
    const backend = sourceOf(backendFile)
    /** The file with the code of each cloud function, by its name in the backend. */
    const handlers = new Map<string, string>()
    for (const statement of backend.statements) {
      const names = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined
      if (!names || !ts.isNamedImports(names) || !ts.isImportDeclaration(statement)) {
        continue
      }
      const resource = resolveFile(backendFile, (statement.moduleSpecifier as ts.StringLiteral).text)
      if (resource === null || !/\bdefineFunction\s*\(/.test(sources.get(resource) ?? '')) {
        continue
      }
      for (const { name, propertyName } of names.elements) {
        const entry = entryOf(sourceOf(resource), (propertyName ?? name).text)
        const path = entry === null ? null : posix.join(posix.dirname(resource), entry)
        if (path !== null && known.has(path)) {
          handlers.set(name.text, path)
        }
      }
    }
    const LAMBDA = /^backend\.(\w+)\.resources\.lambda\b/
    /** What a setting stands for. Null when the backend gives it several meanings. */
    const functionsBySetting = new Map<string, string | null>()
    const queuesBySetting = new Map<string, string | null>()
    const consumers = new Map<string, string>()
    const give = (settings: Map<string, string | null>, name: string, value: string): void => {
      settings.set(name, settings.has(name) && settings.get(name) !== value ? null : value)
    }
    const readSetting = (name: string | null, value: ts.Node | undefined): void => {
      const text = value?.getText(backend) ?? ''
      const lambda = /\.functionName$/.test(text) ? LAMBDA.exec(text)?.[1] : undefined
      const queue = /^(\w+)\.queueUrl$/.exec(text)?.[1]
      if (name !== null && lambda) {
        give(functionsBySetting, name, lambda)
      } else if (name !== null && queue) {
        give(queuesBySetting, name, queue)
      }
    }
    visit(backend, (node) => {
      if (ts.isPropertyAssignment(node)) {
        readSetting(nameOf(node.name), node.initializer)
      } else if (ts.isCallExpression(node)) {
        const name = calledName(node.expression)
        const [first, second] = node.arguments
        if (name === 'addEnvironment' && first) {
          readSetting(nameOf(first), second)
        } else if (name === 'addEventSource' && first && ts.isNewExpression(first)) {
          const lambda = LAMBDA.exec(node.expression.getText(backend))?.[1]
          const queue = first.arguments?.[0]
          if (lambda && queue && ts.isIdentifier(queue) && calledName(first.expression) === 'SqsEventSource') {
            consumers.set(queue.text, lambda)
          }
        }
      }
    })

    /** The one thing that the settings named in some code stand for. */
    const meant = (node: ts.Node, settings: ReadonlyMap<string, string | null>): string | null => {
      const found = new Set<string>()
      visit(node, (child) => {
        const value = settings.get(nameOf(child) ?? '')
        if (value) {
          found.add(value)
        }
      })
      return found.size === 1 ? [...found][0]! : null
    }
    const functionNodeAt = (own: CodeNode): ts.Node => {
      const source = sourceOf(own.file)
      let found: ts.Node = source
      visit(source, (node) => {
        const isOwn = ts.isFunctionLike(node) && around(node) === own && lineOf(node) - own.code.line < 3
        if (isOwn && found === source) {
          found = node
        }
      })
      return found
    }
    const handlerOf = (lambda: string | null | undefined): CodeNode | null => {
      const file = lambda ? handlers.get(lambda) : undefined
      return file === undefined ? null : topLevel(file, 'handler')
    }
    /** The functions that a cloud function runs for an action. Null when it has no case for it. */
    const forAction = (handler: CodeNode, action: string): CodeNode[] | null => {
      const all = functionNodeAt(handler)
      const own = new Set<ts.Node>()
      /** Calls inside the case that only run for other actions. They say nothing about this one. */
      const skipped = new Set<ts.Node>()
      const isUnclear = isOtherSubject(all, action)
      /** Whether code with these actions also runs for this one. */
      const isForAction = (actions: readonly string[] | null | undefined): boolean => isUnclear || !actions || actions.includes(action)
      let hasCase = false
      /** Whether the case sends a command or uses a model itself, next to what it calls. */
      let worksHere = false
      const addCalls = (node: ts.Node): void => {
        // A helper that gets its table from the case uses the model for the handler.
        const end = node.getSourceFile().getLineAndCharacterOfPosition(node.end).line + 1
        worksHere ||= modelUses.some(
          ({ from, line, actions }) => from === handler.id && line >= lineOf(node) && line <= end && isForAction(actions)
        )
        visit(node, (child) => {
          if (ts.isCallExpression(child)) {
            ;(isForAction(actionsAt(child)) ? own : skipped).add(child)
          }
          const isWork = ts.isNewExpression(child)
            ? /Command$/.test(calledName(child.expression) ?? '')
            : ts.isPropertyAccessExpression(child) && ts.isPropertyAccessExpression(child.expression) && child.expression.name.text === 'models'
          worksHere ||= isWork && isForAction(actionsAt(child))
        })
      }
      visit(all, (node) => {
        if (ts.isCaseClause(node) && nameOf(node.expression) === action) {
          hasCase = true
          // A case without statements goes on with the next one.
          const { clauses } = node.parent
          const next = clauses.slice(clauses.indexOf(node)).find(({ statements }) => statements.length > 0)
          next?.statements.forEach(addCalls)
        } else if (
          ts.isIfStatement(node) &&
          ts.isBinaryExpression(node.expression) &&
          node.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
          nameOf(node.expression.right) === action
        ) {
          hasCase = true
          addCalls(node.thenStatement)
        }
      })
      if (!hasCase) {
        return null
      }
      // What the rest of the function calls too is a helper, such as one that makes the answer.
      const found = new Map<string, CodeNode>()
      const helpers = new Set<string>()
      /** Whether the case also calls something that is no function of the project, such as a client. */
      let hasOthers = false
      visit(all, (node) => {
        if (!ts.isCallExpression(node) || skipped.has(node)) {
          return
        }
        const called = calledBy(handler, node.expression.getText())
        if (!own.has(node)) {
          if (called) helpers.add(called.id)
        } else if (called) {
          found.set(called.id, called)
        } else {
          hasOthers = true
        }
      })
      const left = [...found.values()].filter(({ id }) => !helpers.has(id))
      if (left.length > 0) {
        return worksHere ? [handler, ...left] : left
      }
      // Two actions can share one function. When the case does more than that, its work can also be in the handler itself.
      return found.size === 0 || hasOthers || worksHere ? [handler, ...found.values()] : [...found.values()]
    }
    /** A function of the same file, or an imported one, also as `bikes.create` from `import * as bikes`. */
    const calledBy = (handler: CodeNode, name: string): CodeNode | null => {
      const to = handler.code.uses.find(({ kind, text }) => kind === 'calls' && text === name)?.to
      const imported = to ? nodes.find(({ id, file, code: own }) => id === to && file !== null && own) : undefined
      return topLevel(handler.file, name) ?? (imported as CodeNode | undefined) ?? null
    }
    const actionIn = (node: ts.Node): string | null => {
      const value = propertyOf(node, (name) => ACTION_NAMES.has(name))
      return value && ts.isStringLiteralLike(value) ? value.text : null
    }

    for (const [file, text] of sources) {
      if (!/\b(InvokeCommand|SendMessageCommand)\s*\(/.test(text)) {
        continue
      }
      const source = sourceOf(file)
      visit(source, (node) => {
        if (!ts.isNewExpression(node)) {
          return
        }
        const sender = around(node)
        const command = calledName(node.expression)
        if (!sender || (command !== 'SendMessageCommand' && command !== 'InvokeCommand')) {
          return
        }
        if (command === 'SendMessageCommand') {
          const queue = meant(functionNodeAt(sender), queuesBySetting)
          const worker = handlerOf(queue === null ? null : consumers.get(queue))
          // A queue asks for no action, so the text is the name of the handler.
          add(sender, 'starts', worker?.label ?? '', node, worker)
          return
        }
        const handler = handlerOf(meant(functionNodeAt(sender), functionsBySetting) ?? meant(source, functionsBySetting))
        if (!handler) {
          return
        }
        const type = propertyOf(node, (name) => name === 'InvocationType')
        // `'Event'` and `InvocationType.Event` leave a job. Every other call waits for the answer.
        const kind = type && calledName(type) === 'Event' ? 'starts' : 'requests'
        /** Without a case for the action, the request is one for the whole handler. */
        const addAction = (from: CodeNode, action: string, at: ts.Node): void => {
          const found = forAction(handler, action)
          if (found) {
            for (const to of found) {
              // Another handler has cases of its own. Without one for this action, it is asked for everything.
              const isWhole = to.label === 'handler' && forAction(to, action) === null
              if (to.label === 'handler' && !isWhole && isOtherSubject(functionNodeAt(to), action)) {
                // The request keeps its action, which tells that the handler does several things.
                unclear.set(to.id, (unclear.get(to.id) ?? new Set<string>()).add(action))
              }
              add(from, kind, isWhole ? to.label : action, at, to)
            }
          } else {
            add(from, kind, handler.label, at, handler)
          }
        }
        const own = actionIn(node)
        if (own !== null) {
          addAction(sender, own, node)
          return
        }
        // One function often sends the requests of all others, and each of those says what it wants.
        let isAsked = false
        for (const asking of nodes) {
          if (!asking.file || !asking.code?.uses.some(({ to }) => to === sender.id)) {
            continue
          }
          visit(sourceOf(asking.file), (call) => {
            if (ts.isCallExpression(call) && calledName(call.expression) === sender.label && around(call)?.id === asking.id) {
              const action = call.arguments.map(actionIn).find((found) => found !== null)
              if (action) {
                isAsked = true
                addAction(asking as CodeNode, action, call)
              }
            }
          })
        }
        if (!isAsked) {
          add(sender, kind, handler.label, node, handler)
        }
      })
    }
  }
}
