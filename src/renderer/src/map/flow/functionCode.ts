import { linesOf } from '../../files/CodeView'
import { highlightLines, languageOf } from '../../highlight'
import type { CardCode } from './cardText'

/** The lines of a function, without the space that all of them begin with. Null when the file does not have them any more. */
export function functionCode(path: string, text: string, line: number, endLine: number): CardCode | null {
  const own = linesOf(text).slice(line - 1, endLine).map((code) => code.replace(/\t/g, '  '))
  if (own.length === 0) {
    return null
  }
  const indents = own.filter((code) => code.trim()).map((code) => code.length - code.trimStart().length)
  const indent = indents.length > 0 ? Math.min(...indents) : 0
  return { firstLine: line, parts: highlightLines(own.map((code) => code.slice(indent)).join('\n'), languageOf(path)) }
}
