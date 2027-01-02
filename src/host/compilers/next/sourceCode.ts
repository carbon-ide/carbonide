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

export type SourceCode = {
  sourceOf: (file: string) => ts.SourceFile
  /** The innermost function of the graph around some code. */
  around: (node: ts.Node) => CodeNode | null
  topLevel: (file: string, name: string) => CodeNode | null
}

/** Reads files again where the graph does not say enough. Each file is parsed once, and only when something asks for it. */
export function createSourceCode(sources: ReadonlyMap<string, string>, nodes: readonly GraphNode[]): SourceCode {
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
  return { sourceOf, around, topLevel }
}
