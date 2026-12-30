/**
 * Checks symbol names for the agents' script, which has no parser. It finds declarations by their
 * text, so it catches typos and most variables, but not every nested or passed function. Carbonide's
 * own names come from `graph/symbols.ts`.
 *
 * The check is lenient on purpose and accepts a name when in doubt. A name accepted by mistake is
 * harmless, because Carbonide removes a brief without code. A name refused by mistake blocks the
 * whole draft.
 */

const COMMENT = String.raw`/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*\n`
/** Space and comments. Every part starts differently, so this cannot backtrack for long. */
const GAP = String.raw`(?:\s|${COMMENT})*`
const NAME = String.raw`[\p{ID_Start}$_][\p{ID_Continue}$]*`
const FUNCTION_VALUE = String.raw`=(?![=>])${GAP}(?:async\b|function\b|\(|<|${NAME}${GAP}=>)`
/** How deep the brackets of a type annotation may be nested. */
const TYPE_DEPTH = 8
/** The type of a variable, up to the `=` of its value. */
const TYPE = String.raw`:(?:=>|[^=;/'"\x60(){}[\]<>]|${typeParts(TYPE_DEPTH)})*`

/** Whether the source declares `greet`, `Button.render`, or for `greet#2` at least two of them. */
export function declaresSymbol(source: string, symbol: string): boolean {
  const numbered = /^(.+)#([2-9]|[1-9]\d+)$/s.exec(symbol)
  const base = numbered?.[1] ?? symbol
  const needed = Number(numbered?.[2] ?? 1)
  const dot = base.indexOf('.')
  if (dot === -1) {
    return isName(base) && count(source, topLevelPatterns(base)) >= needed
  }
  const [className, member] = [base.slice(0, dot), base.slice(dot + 1)]
  return (
    isName(className) &&
    member !== '' &&
    // Carbonide shows no card for a constructor.
    member !== 'constructor' &&
    // A name has no keyword in front, as in `get total`. Quoted and computed names may hold spaces.
    !/^[\p{ID_Continue}$#]+\s/u.test(member) &&
    count(source, [classPattern(className)]) > 0 &&
    // It shows none for a getter or setter either. `get` must be on the same line, because a comment can end with it.
    count(source, [
      String.raw`(?<![\p{ID_Continue}$.#])(?<!\b[gs]et[^\S\n]+)${escape(member)}${GAP}\??${GAP}[<(]`
    ]) >= needed
  )
}

/**
 * Comments, strings, templates and brackets of any kind. `\x60` is a backtick. Brackets may hold an
 * `=`, because a type parameter can have a default. Like in `GAP`, every part starts differently.
 */
function typeParts(depth: number): string {
  const flat = String.raw`${COMMENT}|"[^"\n]*"|'[^'\n]*'|\x60(?:[^\x60\\]|\\[^])*\x60`
  return depth === 0
    ? flat
    : String.raw`${flat}|[({[<](?:=>|=(?!>)|[^=/'"\x60(){}[\]<>]|${typeParts(depth - 1)})*[)}\]>]`
}

function topLevelPatterns(name: string): string[] {
  const text = exactly(name)
  const patterns = [
    String.raw`\bfunction\b${GAP}\*?${GAP}${text}`,
    classPattern(name),
    String.raw`(?:\b(?:const|let|var)\b|,)${GAP}${text}${GAP}(?:${TYPE})?${FUNCTION_VALUE}`
  ]
  if (name === 'default') {
    patterns.push(String.raw`\bexport\b${GAP}default\b${GAP}(?:async\b${GAP})?function\b${GAP}\*?${GAP}[<(]`)
  }
  return patterns
}

function classPattern(name: string): string {
  return String.raw`\bclass\b${GAP}${exactly(name)}`
}

function exactly(name: string): string {
  return String.raw`(?<![\p{ID_Continue}$])${escape(name)}(?![\p{ID_Continue}$])`
}

function isName(name: string): boolean {
  return new RegExp(`^${NAME}$`, 'u').test(name)
}

function count(source: string, patterns: readonly string[]): number {
  return patterns.reduce((total, pattern) => total + [...source.matchAll(new RegExp(pattern, 'gu'))].length, 0)
}

function escape(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
}
