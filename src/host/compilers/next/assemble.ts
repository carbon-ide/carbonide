import type { EdgeKind, Graph, GraphEdge, GraphNode, NodeKind } from '../../../shared/graph'
import { isAsset, isCode, isStyle } from '../../graph/discover'
import { detachFromSource } from '../../graph/detach'
import { fileHeaderDoc } from '../../graph/docs'
import { parseFile, type ParsedFile, type ParsedFn } from '../../graph/parse'
import { listBriefSymbols } from '../../graph/symbols'
import { applyNextGroups } from './groups'
import { isConfigFile, isMdx, nearestLayout, parentLayout, structuralNodes } from './routes'

type PlacedFn = {
  id: string
  parent: string
  file: string
  fun: ParsedFn
  symbol: string
  doc: string | null
}

export function assemble(
  files: string[],
  sources: Array<[string, string]>,
  tsconfig: string,
  texts: Array<[string, string]> = sources
): Graph {
  const known = new Set(files)
  const aliases = loadAliases(tsconfig)
  const textByPath = new Map(texts)
  const parsed = sources.map(([path, source]) => parseFile(path, source))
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
  for (const file of parsed) {
    const resolved = file.imports
      .map((spec) => resolveImport(file.path, spec, aliases, known))
      .filter((path): path is string => path !== null)
    resolvedImports.set(file.path, resolved)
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

  const functions: PlacedFn[] = []
  for (const file of parsed) {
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
        symbol: listed?.symbol ?? cls.name
      })
      pushEdge({ kind: 'contains', from: `file:${file.path}`, to: id, label: '' })
    }
    for (const fun of file.functions) {
      const parentName = fun.className ?? ''
      const key = `${parentName}:${fun.name}`
      const idx = seen.get(key) ?? 0
      seen.set(key, idx + 1)
      const id = `fn:${file.path}:${parentName}:${fun.name}:${idx}`
      const parent = fun.className
        ? (nodes.get(`class:${file.path}:${fun.className}:0`)?.id ?? `file:${file.path}`)
        : `file:${file.path}`
      const listed = symbols[functionSymbol]
      functionSymbol += 1
      functions.push({
        id,
        parent,
        file: file.path,
        fun,
        symbol: listed?.symbol ?? fun.name,
        doc: fun.doc
      })
    }
  }

  for (const placed of functions) {
    const kind: NodeKind = placed.fun.isMethod ? 'method' : 'function'
    const badges: string[] = []
    if (/^[A-Z]/.test(placed.fun.name)) {
      badges.push('component')
    }
    pushNode({
      id: placed.id,
      kind,
      role: '',
      label: placed.fun.name,
      file: placed.file,
      snippet: placed.fun.signature,
      badges,
      parent: placed.parent,
      showOnApp: false,
      group: null,
      doc: placed.doc,
      symbol: placed.symbol
    })
    pushEdge({ kind: 'contains', from: placed.parent, to: placed.id, label: '' })
  }

  const byName = new Map<string, Array<{ file: string; id: string }>>()
  for (const placed of functions) {
    const list = byName.get(placed.fun.name) ?? []
    list.push({ file: placed.file, id: placed.id })
    byName.set(placed.fun.name, list)
  }
  for (const placed of functions) {
    for (const call of placed.fun.calls) {
      const candidates = byName.get(call)
      if (!candidates) {
        continue
      }
      const sameFile = candidates.filter((item) => item.file === placed.file)
      let target: string | undefined
      if (sameFile.length === 1) {
        target = sameFile[0]?.id
      } else if (sameFile.length === 0) {
        const imported = new Set(resolvedImports.get(placed.file) ?? [])
        const matches = candidates.filter((item) => imported.has(item.file))
        if (matches.length === 1) {
          target = matches[0]?.id
        }
      }
      if (target && target !== placed.id) {
        pushEdge({ kind: 'calls', from: placed.id, to: target, label: '' })
      }
    }
  }

  return applyNextGroups(graph)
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
