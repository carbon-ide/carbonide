import type { ParsedClass, ParsedFile, ParsedFn } from './parse'

export type BriefSymbol = {
  symbol: string
  name: string
  className: string | null
  kind: 'function' | 'class' | 'method'
  doc: string | null
}

export function briefSymbol(base: string, occurrence: number): string {
  return occurrence === 0 ? base : `${base}#${occurrence + 1}`
}

export function methodSymbol(className: string, name: string): string {
  return `${className}.${name}`
}

/**
 * Symbols in the same order the graph creates class nodes, then function and method nodes. Wrapped functions and
 * functions inside others are left out: the agents' script refuses their names, and their code is already part of the
 * brief of the file or of the function around them.
 */
export function listBriefSymbols(parsed: ParsedFile): BriefSymbol[] {
  const counts = new Map<string, number>()
  const symbols: BriefSymbol[] = []
  for (const cls of parsed.classes) {
    symbols.push(classSymbol(cls, counts))
  }
  for (const fun of parsed.functions) {
    if (fun.hasBrief) {
      symbols.push(functionSymbol(fun, counts))
    }
  }
  return symbols
}

function classSymbol(cls: ParsedClass, counts: Map<string, number>): BriefSymbol {
  return {
    symbol: nextSymbol(cls.name, counts),
    name: cls.name,
    className: null,
    kind: 'class',
    doc: cls.doc
  }
}

function functionSymbol(fun: ParsedFn, counts: Map<string, number>): BriefSymbol {
  const base = fun.className ? methodSymbol(fun.className, fun.name) : fun.name
  return {
    symbol: nextSymbol(base, counts),
    name: fun.name,
    className: fun.className,
    kind: fun.isMethod ? 'method' : 'function',
    doc: fun.doc
  }
}

function nextSymbol(base: string, counts: Map<string, number>): string {
  const occurrence = counts.get(base) ?? 0
  counts.set(base, occurrence + 1)
  return briefSymbol(base, occurrence)
}
