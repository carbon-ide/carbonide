import type { Graph, GraphEdge, GraphNode, NodeKind, NodeUse } from '../../../shared/graph'
import { isAsset, isCode, isStyle } from '../../graph/discover'
import { detachFromSource } from '../../graph/detach'
import { fileHeaderDoc } from '../../graph/docs'
import { createLinker, type NameEntry } from '../../graph/links'
import { parseFile, type ParsedFile, type ParsedFn } from '../../graph/parse'
import { listBriefSymbols } from '../../graph/symbols'
import type { ParsedUse } from '../../graph/uses'
import { createReader } from '../../graph/values'
import type { LoadReport } from '../../load-log'
import { atOnce, type Steps } from '../../turns'
import type { LoadMemory, Remembered, RememberedOrigin } from '../memory'
import type { FilePrints, PagePartsSource } from '../types'
import { readNextConfig } from './config'
import { applyNextGroups } from './groups'
import { readData } from './models'
import { readPageLinks } from './pageLinks'
import { createPageParts } from './pageParts'
import { readRemoteUses } from './requests'
import { createSourceCode } from './sourceCode'
import { isConfigFile, isMdx, nearestLayout, parentLayout, structuralNodes } from './routes'

type PlacedFn = {
  id: string
  file: string
  fun: ParsedFn
  symbol: string | null
}

export function assemble(...input: Parameters<typeof assembleProject>): Graph {
  return assembleProject(...input).graph
}

type Assembled = {
  graph: Graph
  parts: PagePartsSource
  /** How many files were parsed. */
  parsed: number
  remembered: Remembered
}

/** The graph, and what reads the parts of its pages afterwards. */
export function assembleProject(
  files: string[],
  sources: Array<[string, string]>,
  tsconfig: string,
  texts: Array<[string, string]> = sources,
  report: LoadReport = () => undefined
): Assembled {
  return atOnce(assembleSteps({ files, sources, texts, tsconfig }, report))
}

type AssembleInput = {
  files: string[]
  sources: Array<[string, string]>
  texts: Array<[string, string]>
  tsconfig: string
  /** Only needed with a memory. */
  prints?: FilePrints
}

type Next = { files: Map<string, { print: string; parsed: ParsedFile }>; origins: Map<string, RememberedOrigin> }

/**
 * Like `assembleProject`, with a pause after each step. With a memory, it uses what earlier reads found out about code that
 * did not change. The result is the same as without.
 */
export function* assembleSteps(
  input: AssembleInput,
  report: LoadReport = () => undefined,
  memory?: LoadMemory
): Steps<Assembled> {
  const before = memory?.get() ?? null
  const next: Next = { files: new Map(), origins: new Map() }
  let isDone = false
  try {
    const assembled = yield* assembleFrom(input, report, before, next)
    isDone = true
    memory?.set(next)
    return { ...assembled, remembered: next }
  } finally {
    if (!isDone && before) {
      // A read that was stopped still found out something. The next one that ends leaves out what is gone.
      memory?.set({
        files: new Map([...before.files, ...next.files]),
        origins: new Map([...before.origins, ...next.origins])
      })
    }
  }
}

function* assembleFrom(
  { files, sources, texts, tsconfig, prints = new Map() }: AssembleInput,
  report: LoadReport,
  before: Remembered | null,
  next: Next
): Steps<Omit<Assembled, 'remembered'>> {
  const known = new Set(files)
  const aliases = loadAliases(tsconfig)
  const textByPath = new Map(texts)
  const parsed: ParsedFile[] = []
  let parsedNow = 0
  for (const [index, [path, source]] of sources.entries()) {
    if (index > 0) {
      report('parse', index, sources.length)
    }
    const print = prints.get(path)
    const kept = before?.files.get(path)
    if (kept && kept.print === print) {
      parsed.push(kept.parsed)
      next.files.set(path, kept)
      continue
    }
    const file = parseFile(path, source)
    parsed.push(file)
    parsedNow += 1
    if (before && print !== undefined) {
      next.files.set(path, { print, parsed: file })
    }
    yield
  }
  report('parse', sources.length, sources.length)
  const parsedByPath = new Map(parsed.map((file) => [file.path, file]))

  const graph: Graph = { nodes: [], edges: [], groups: [] }
  const nodes = new Map<string, GraphNode>()
  const edges = new Set<string>()
  const pushNode = (node: GraphNode): void => {
    if (!nodes.has(node.id)) {
      nodes.set(node.id, node)
      graph.nodes.push(node)
    }
  }
  const pushEdge = (edge: GraphEdge): void => {
    const key = [edge.kind, edge.from, edge.to, edge.label].join('\0')
    if (!edges.has(key)) {
      edges.add(key)
      graph.edges.push(edge)
    }
  }
  for (const file of parsed) {
    pushNode(moduleNode(file))
  }
  for (const file of files) {
    if (isConfigFile(file)) {
      pushNode(
        simpleNode(
          'config',
          `config:${file}`,
          file,
          file,
          true,
          isCode(file) ? (parsedByPath.get(file)?.doc ?? null) : fileDoc(file, textByPath)
        )
      )
    }
  }

  const structural = structuralNodes(files)
  const structuralFiles = new Set(structural.map((item) => item.file))
  for (const file of files) {
    if (isMdx(file) && !structuralFiles.has(file)) {
      pushNode(simpleNode('content', `content:${file}`, file, file, true, fileDoc(file, textByPath)))
    }
  }

  const canvasForFile = new Map<string, string>()
  const layouts: Array<[string, string]> = []
  for (const item of structural) {
    const file = parsedByPath.get(item.file)
    const badges = runtimeBadges(file?.client ?? false)
    if (item.kind === 'endpoint' && file) {
      badges.push(...file.httpMethods)
    }
    const node: GraphNode = {
      id: item.id,
      kind: item.kind,
      role: '',
      label: item.label,
      file: item.file,
      snippet: '',
      badges,
      parent: null,
      showOnApp: true,
      group: null,
      doc: file ? file.doc : fileDoc(item.file, textByPath),
      symbol: null
    }
    canvasForFile.set(item.file, node.id)
    if (item.layout) {
      layouts.push([item.dir, item.id])
    }
    pushNode(node)
  }

  for (const item of structural) {
    if (item.layout) {
      const parent = parentLayout(item.dir, layouts)
      if (parent) {
        pushEdge({ kind: 'wraps', from: parent, to: item.id, label: '' })
      }
    } else {
      const layout = nearestLayout(item.dir, layouts)
      if (layout && layout !== item.id) {
        pushEdge({ kind: 'wraps', from: layout, to: item.id, label: '' })
      }
    }
  }

  const resolvedImports = new Map<string, string[]>()
  /** The file behind the text of each import, by the file that has the import. */
  const fileBySpec = new Map<string, Map<string, string | null>>()
  for (const file of parsed) {
    const bySpec = new Map(
      file.imports.map((spec) => [spec, resolveImport(file.path, spec, aliases, known)])
    )
    fileBySpec.set(file.path, bySpec)
    resolvedImports.set(
      file.path,
      [...bySpec.values()].filter((path) => path !== null)
    )
  }

  for (const file of structuralFiles) {
    for (const target of resolvedImports.get(file) ?? []) {
      if (!isCode(target)) {
        continue
      }
      const module = nodes.get(`file:${target}`)
      if (module) {
        module.showOnApp = true
      }
    }
  }

  const styled = new Set<string>()
  for (const file of parsed) {
    const from = canvasForFile.get(file.path) ?? `file:${file.path}`
    for (const target of resolvedImports.get(file.path) ?? []) {
      if (isStyle(target)) {
        const id = `style:${target}`
        // Read a shared stylesheet's doc once, not once per import.
        if (!styled.has(target)) {
          styled.add(target)
          pushNode(
            simpleNode(
              'style',
              id,
              target.split('/').pop() ?? target,
              target,
              true,
              fileDoc(target, textByPath)
            )
          )
        }
        pushEdge({ kind: 'styles', from, to: id, label: '' })
      } else if (isAsset(target)) {
        const id = `asset:${target}`
        pushNode(simpleNode('asset', id, target.split('/').pop() ?? target, target, true, null))
        pushEdge({ kind: 'imports', from, to: id, label: '' })
      } else if (isCode(target) || isMdx(target)) {
        const to =
          canvasForFile.get(target) ?? (isMdx(target) ? `content:${target}` : `file:${target}`)
        if (to !== from) {
          pushEdge({ kind: 'imports', from, to, label: '' })
        }
      }
    }
  }

  yield
  const functions: PlacedFn[] = []
  /** The ids of the functions of each file, in the order of `ParsedFile.functions`. */
  const idsByFile = new Map<string, string[]>()
  for (const file of parsed) {
    const ids: string[] = []
    idsByFile.set(file.path, ids)
    const seen = new Map<string, number>()
    const classIndex = new Map<string, number>()
    const symbols = listBriefSymbols(file)
    let classSymbol = 0
    let functionSymbol = file.classes.length
    for (const cls of file.classes) {
      const idx = classIndex.get(cls.name) ?? 0
      classIndex.set(cls.name, idx + 1)
      const id = `class:${file.path}:${cls.name}:${idx}`
      const listed = symbols[classSymbol]
      classSymbol += 1
      pushNode({
        id,
        kind: 'class',
        role: '',
        label: cls.name,
        file: file.path,
        snippet: cls.signature,
        badges: ['class'],
        parent: `file:${file.path}`,
        showOnApp: false,
        group: null,
        doc: cls.doc,
        symbol: listed?.symbol ?? cls.name,
        code: {
          line: cls.line,
          endLine: cls.endLine,
          exported: cls.exported,
          serverAction: false,
          uses: []
        }
      })
      pushEdge({ kind: 'contains', from: `file:${file.path}`, to: id, label: '' })
    }
    for (const fun of file.functions) {
      const parentName = fun.className ?? ''
      const key = `${parentName}:${fun.name}`
      const idx = seen.get(key) ?? 0
      seen.set(key, idx + 1)
      const id = `fn:${file.path}:${parentName}:${fun.name}:${idx}`
      ids.push(id)
      let symbol: string | null = null
      if (fun.hasBrief) {
        symbol = symbols[functionSymbol]?.symbol ?? fun.name
        functionSymbol += 1
      }
      functions.push({ id, file: file.path, fun, symbol })
    }
  }

  yield
  const linker = createLinker(parsed, (from, spec) => fileBySpec.get(from)?.get(spec) ?? null)
  const { link } = linker
  const idOf = (entry: NameEntry): string | null =>
    'fn' in entry ? (idsByFile.get(entry.path)?.[entry.fn] ?? null) : `class:${entry.path}:${entry.class}:0`
  const useOf = (file: string, { kind, text, line, target }: ParsedUse): NodeUse => {
    const found = link(file, target)
    // A class can be shown as a component, but it cannot be called.
    return { kind, text, line, to: found && ('fn' in found || kind === 'shows') ? idOf(found) : null }
  }

  const pageFunctions = structural.flatMap(({ id, kind, file }): Array<[string, string]> => {
    // Two files can claim one address, and only the first one has a node.
    const shown = kind === 'route' && nodes.get(id)?.file === file ? linker.exportOf(file, 'default') : null
    const own = shown && 'entry' in shown && shown.entry?.path !== file ? shown.entry : null
    const to = own && idOf(own)
    return to ? [[id, to]] : []
  })
  if (pageFunctions.length > 0) {
    graph.pageFunctions = Object.fromEntries(pageFunctions)
  }

  const useEdges: GraphEdge[] = []
  for (const { id, file, fun, symbol } of functions) {
    const badges: string[] = []
    if (/^[A-Z]/.test(fun.name)) {
      badges.push('component')
    }
    const around =
      fun.parent === null
        ? nodes.get(`class:${file}:${fun.className}:0`)?.id
        : idsByFile.get(file)?.[fun.parent]
    const parent = around ?? `file:${file}`
    const uses = fun.uses
      .map((use) => useOf(file, use))
      // Most names that are only mentioned turn out to be values of other files.
      .filter(({ kind, to }) => kind !== 'passes' || to !== null)
    pushNode({
      id,
      kind: fun.isMethod ? 'method' : 'function',
      role: '',
      label: fun.name,
      file,
      snippet: fun.signature,
      badges,
      parent,
      showOnApp: false,
      group: null,
      doc: fun.doc,
      symbol,
      code: {
        line: fun.line,
        endLine: fun.endLine,
        exported: fun.exported,
        serverAction: fun.serverAction,
        uses
      }
    })
    pushEdge({ kind: 'contains', from: parent, to: id, label: '' })
    for (const { kind, to } of uses) {
      if (to !== null && to !== id) {
        useEdges.push({ kind, from: id, to, label: '' })
      }
    }
    yield
  }
  const sourceTexts = new Map(sources)
  const resolveFile = (from: string, spec: string): string | null => resolveImport(from, spec, aliases, known)
  const sourceCode = createSourceCode(sourceTexts, graph.nodes, resolveFile)
  const data = readData({ sources: sourceTexts, nodes: graph.nodes, code: sourceCode })
  yield
  const config = readNextConfig(files, createReader(sourceTexts, linker, resolveFile))
  const remote = readRemoteUses({
    structural,
    basePath: config.basePath,
    files,
    sources: sourceTexts,
    nodes: graph.nodes,
    code: sourceCode,
    linker,
    idOf,
    resolveFile,
    modelUses: data.uses
  })
  yield
  for (const own of [...data.uses, ...(data.calls ?? [])]) {
    const added = remote.unclear.get(own.from)
    if (own.actions && added) {
      own.actions = [...new Set([...own.actions, ...added])].sort()
    }
  }
  if (data.models.length > 0) {
    graph.data = detachFromSource(data)
  }
  for (const { from, use } of remote.uses) {
    const { uses } = nodes.get(from)!.code!
    const after = uses.findIndex(({ line }) => line > use.line)
    uses.splice(after < 0 ? uses.length : after, 0, { ...use, text: detachFromSource(use.text) })
    useEdges.push({ kind: use.kind, from, to: use.to!, label: '' })
  }
  useEdges.forEach(pushEdge)
  report('connect', functions.length, functions.length)

  const code = {
    sources: sourceTexts,
    linker,
    resolveFile
  }
  const { edges: pageLinks, gaps, flow, held } = yield* readPageLinks({
    ...code,
    config,
    structural,
    files,
    imports: resolvedImports,
    before,
    prints,
    remembered: next.origins,
    report
  })
  yield
  graph.edges.push(...pageLinks)
  graph.linkGaps = gaps
  graph.pageFlow = flow

  const idByPlace = new Map(functions.map(({ id, file, fun }) => [`${file}:${fun.start}`, id]))
  const parts = createPageParts({ ...code, structural, nodes: graph.nodes, idByPlace, held, basePath: config.basePath })
  const grouped = applyNextGroups(graph)
  report('finish', grouped.nodes.length, grouped.nodes.length)
  return { graph: grouped, parts, parsed: parsedNow }
}

function moduleNode(file: ParsedFile): GraphNode {
  return {
    id: `file:${file.path}`,
    kind: 'module',
    role: '',
    label: file.path.split('/').pop() ?? file.path,
    file: file.path,
    snippet: '',
    badges: runtimeBadges(file.client),
    parent: null,
    showOnApp: false,
    group: null,
    doc: file.doc,
    symbol: null
  }
}

function simpleNode(
  kind: NodeKind,
  id: string,
  label: string,
  file: string | null,
  showOnApp: boolean,
  doc: string | null
): GraphNode {
  return {
    id,
    kind,
    role: '',
    label,
    file,
    snippet: '',
    badges: [],
    parent: null,
    showOnApp,
    group: null,
    doc,
    symbol: null
  }
}

function fileDoc(path: string, texts: Map<string, string>): string | null {
  const source = texts.get(path)
  return source === undefined ? null : detachFromSource(fileHeaderDoc(path, source))
}

function runtimeBadges(client: boolean): string[] {
  return [client ? 'client' : 'server']
}

function resolveImport(
  from: string,
  spec: string,
  aliases: Array<[string, string]>,
  known: Set<string>
): string | null {
  let raw: string
  if (spec.startsWith('.')) {
    raw = normalizePath(joinPath(parent(from), spec))
  } else {
    const rest = aliasRest(spec, aliases)
    if (rest === null) {
      return null
    }
    raw = normalizePath(rest)
  }
  return probe(raw, known)
}

function aliasRest(spec: string, aliases: Array<[string, string]>): string | null {
  const ordered = [...aliases].sort((left, right) => right[0].length - left[0].length)
  for (const [prefix, replacement] of ordered) {
    if (spec.startsWith(prefix)) {
      return `${replacement}${spec.slice(prefix.length)}`
    }
  }
  return null
}

function probe(raw: string, known: Set<string>): string | null {
  const candidates = [raw]
  if (!hasKnownExtension(raw)) {
    for (const ext of ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.mdx']) {
      candidates.push(`${raw}${ext}`)
    }
    for (const ext of ['.tsx', '.ts', '.jsx', '.js']) {
      candidates.push(`${raw}/index${ext}`)
    }
  }
  return candidates.find((path) => known.has(path)) ?? null
}

function hasKnownExtension(path: string): boolean {
  return /\.(tsx|ts|jsx|js|mjs|cjs|mdx|css|scss|sass|svg|png|jpe?g|gif|webp|avif)$/.test(path)
}

function loadAliases(tsconfig: string): Array<[string, string]> {
  if (tsconfig.length === 0) {
    return []
  }
  let json: unknown
  try {
    json = JSON.parse(stripJsonc(tsconfig)) as unknown
  } catch {
    return []
  }
  if (!json || typeof json !== 'object') {
    return []
  }
  const options = (json as { compilerOptions?: unknown }).compilerOptions
  if (!options || typeof options !== 'object') {
    return []
  }
  const compiler = options as { baseUrl?: unknown; paths?: unknown }
  const base = typeof compiler.baseUrl === 'string' ? compiler.baseUrl : '.'
  const paths = compiler.paths && typeof compiler.paths === 'object' ? compiler.paths : {}
  const aliases: Array<[string, string]> = []
  for (const [pattern, targets] of Object.entries(paths as Record<string, unknown>)) {
    if (!pattern.endsWith('/*') || !Array.isArray(targets) || typeof targets[0] !== 'string') {
      continue
    }
    const prefix = pattern.slice(0, -2)
    const target = targets[0]
    if (target !== '*' && !target.endsWith('/*')) {
      continue
    }
    const targetPrefix = target === '*' ? '' : target.slice(0, -2)
    const replacement = normalizePath(joinPath(base, targetPrefix))
    const normalized = replacement === '' || replacement === '.' ? '' : `${replacement}/`
    aliases.push([`${prefix}/`, normalized])
  }
  if (typeof compiler.baseUrl === 'string') {
    const root = normalizePath(compiler.baseUrl)
    aliases.push(['', root && root !== '.' ? `${root}/` : ''])
  }
  return aliases
}

function stripJsonc(text: string): string {
  let out = ''
  let inString = false
  for (let idx = 0; idx < text.length; idx += 1) {
    const ch = text[idx]
    if (inString) {
      out += ch
      if (ch === '\\' && idx + 1 < text.length) {
        idx += 1
        out += text[idx]
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && text[idx + 1] === '/') {
      idx += 2
      while (idx < text.length && text[idx] !== '\n') {
        idx += 1
      }
      continue
    }
    if (ch === '/' && text[idx + 1] === '*') {
      idx += 2
      while (idx + 1 < text.length && !(text[idx] === '*' && text[idx + 1] === '/')) {
        idx += 1
      }
      idx += 1
      continue
    }
    out += ch
  }
  let cleaned = ''
  for (let idx = 0; idx < out.length; idx += 1) {
    if (out[idx] === ',') {
      let look = idx + 1
      while (look < out.length && /\s/.test(out[look] ?? '')) {
        look += 1
      }
      if (out[look] === '}' || out[look] === ']') {
        continue
      }
    }
    cleaned += out[idx]
  }
  return cleaned
}

function parent(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx < 0 ? '' : path.slice(0, idx)
}

function joinPath(left: string, right: string): string {
  if (left.length === 0 || left === '.') {
    return right.replace(/^\.\//, '')
  }
  if (right.length === 0) {
    return left
  }
  return `${left.replace(/\/+$/, '')}/${right.replace(/^\.\//, '')}`
}

function normalizePath(path: string): string {
  const stack: string[] = []
  for (const part of path.split('/')) {
    if (part.length === 0 || part === '.') {
      continue
    }
    if (part === '..') {
      stack.pop()
    } else {
      stack.push(part)
    }
  }
  return stack.join('/')
}
