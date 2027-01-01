import type { PageParts } from '../../../shared/graph'
import type { PagePartsSource } from '../types'
import { assembleProject } from './assemble'

const TSCONFIG = JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } })

/** Reads every page, as the host does before its first answer. */
export function readAll(parts: PagePartsSource): PagePartsSource {
  while (parts.readNext()) {
    // One page was read.
  }
  return parts
}

/** The parts of one page of a project that is given as lines of code. */
export function partsOf(files: Record<string, string[]>, page = '/'): PageParts {
  const sources = Object.entries(files).map(([path, lines]): [string, string] => [path, lines.join('\n')])
  const { parts } = assembleProject(Object.keys(files), sources, TSCONFIG)
  const found = readAll(parts).of(`route:${page}`)
  if (!found) {
    throw new Error(`There is no page ${page}`)
  }
  return found
}

/** What a page has, as short texts: `reads getBike` and `getBike gives BikeHeader`. */
export function told(result: PageParts): { parts: string[]; connections: string[]; smaller: string } {
  if (!result.isRead) {
    throw new Error(`The page is not read: ${result.reason}`)
  }
  const names = new Map(result.parts.map(({ id, name }) => [id, name]))
  return {
    parts: result.parts.map((part) =>
      part.group === 'unclear' ? `unclear ${part.name}: ${part.reason}` : `${part.group} ${part.name}`
    ),
    connections: result.connections.map(({ kind, from, to, label }) =>
      [names.get(from), kind, names.get(to) ?? to.replace(/^route:/, ''), ...(label ? [`"${label}"`] : [])].join(' ')
    ),
    smaller: `${result.smaller.components} components, ${result.smaller.functions} functions`
  }
}
