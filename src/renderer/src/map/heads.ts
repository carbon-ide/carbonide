import type { GraphNode } from '../../../shared/graph'

/** What a part of a code line is, which decides its color. */
export type CodeTone = 'keyword' | 'string' | 'function' | 'comment' | 'weak' | 'plain'
export type CodePart = { text: string; tone: CodeTone }

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

export function textOf(parts: CodePart[]): string {
  return parts.map(({ text }) => text).join('')
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** The name of a file without its extension. An index file has the name of its folder. */
export function stemOf(path: string): string {
  const name = baseName(path).replace(/(?<=.)\.[^.]+$/, '')
  const folder = path.split('/').at(-2)
  return name === 'index' && folder ? folder : name
}

/** The code with a space for each character of a string, so that what is left are brackets and separators of the code. */
function withoutStrings(code: string): string {
  // The end of a string can be cut off.
  return code.replace(/(["'`])(?:\\.|(?!\1)[^\\])*(?:\1|\\?$)/g, (string) => ' '.repeat(string.length))
}

/** Splits at a separator that is not inside brackets or a string. */
function splitTop(text: string, separator: string): string[] {
  const parts: string[] = []
  const code = withoutStrings(text)
  let depth = 0
  let start = 0
  for (let index = 0; index < code.length; index += 1) {
    const char = code[index]!
    if ('([{<'.includes(char)) {
      depth += 1
    } else if (')]}'.includes(char) || (char === '>' && code[index - 1] !== '=')) {
      depth -= 1
    } else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  return [...parts, text.slice(start)]
}

/** One parameter without its type and its default. */
function parameterName(text: string): string {
  const [name = ''] = splitTop(text, ':')
  const [bare = ''] = splitTop(name, '=')
  const trimmed = bare.trim()
  const open = trimmed[0]
  if (open !== '{' && open !== '[') {
    return trimmed
  }
  const close = open === '{' ? '}' : ']'
  const isCut = !trimmed.endsWith(close)
  const names = splitTop(trimmed.slice(1, isCut ? undefined : -1), ',')
    .map((entry) => parameterName(entry))
    .filter(Boolean)
  const list = [...names, ...(isCut ? ['…'] : [])].join(', ')
  return open === '{' ? `{ ${list} }` : `[${list}]`
}

const ENDS_IN_NAME = /[\p{L}\p{N}_$]$/u
const STARTS_IN_NAME = /^[\p{L}\p{N}_$]/u

/**
 * Where the whole name stands first, because `port` is also a part of `export`. One pattern for each name would take
 * most of the time of a large map.
 */
function indexOfName(code: string, name: string): number {
  for (let at = code.indexOf(name); at >= 0 && at < code.length; at = code.indexOf(name, at + 1)) {
    const end = at + name.length
    // One character can take two places in the text.
    if (!ENDS_IN_NAME.test(code.slice(Math.max(0, at - 2), at)) && !STARTS_IN_NAME.test(code.slice(end, end + 2))) {
      return at
    }
  }
  return -1
}

/**
 * The names in the parameter list of a function, such as `(name)` or `({ label })`. The start of the code can be cut
 * before the list ends. Empty when there is no list.
 */
export function parametersOf(snippet: string, name: string): string {
  const cut = snippet.endsWith('...')
  const code = cut ? snippet.slice(0, -3) : snippet
  const after = code.slice(Math.max(0, indexOfName(code, name)) + name.length)
  // Only what can stand between a name and its parameters: a type, or the start of an arrow function.
  const start = /^\s*(?:<[^(]*>)?\s*(?::[^=]*)?(?:=\s*(?:async\s*)?(?:function\s*\w*\s*)?(?:<[^(]*>)?\s*)?\(/.exec(after)
  if (!start) {
    return ''
  }
  const rest = after.slice(start[0].length)
  const brackets = withoutStrings(rest)
  let depth = 1
  let end = 0
  for (; end < rest.length && depth > 0; end += 1) {
    depth += '([{'.includes(brackets[end]!) ? 1 : ')]}'.includes(brackets[end]!) ? -1 : 0
  }
  const isWhole = depth === 0
  const names = splitTop(isWhole ? rest.slice(0, end - 1) : rest, ',')
    .map(parameterName)
    .filter(Boolean)
  const list = names.join(', ')
  return `(${list}${isWhole || list.includes('…') ? '' : names.length > 0 ? ', …' : '…'})`
}

/** The function or class that a file is about: the one with its name, else the first that it exports, else the first. */
export function mainSymbol(path: string, symbols: GraphNode[]): GraphNode | null {
  const plain = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '')
  const wanted = plain(stemOf(path))
  return (
    symbols.find(({ label }) => plain(label) === wanted) ??
    symbols.find(({ snippet }) => snippet.startsWith('export default ')) ??
    symbols.find(({ snippet }) => snippet.startsWith('export ')) ??
    symbols[0] ??
    null
  )
}

/** The head of a file's card, which names the route, method or code that the file stands for. */
export function headOf(node: GraphNode, symbols: GraphNode[]): CodePart[] {
  const path = node.file ?? node.label
  switch (node.kind) {
    case 'route':
      return [{ text: node.label, tone: 'plain' }]
    case 'endpoint': {
      const methods = node.badges.filter((badge) => METHODS.has(badge)).join(' ')
      const url: CodePart = { text: node.label, tone: 'plain' }
      return methods ? [{ text: methods, tone: 'keyword' }, { text: ' ', tone: 'plain' }, url] : [url]
    }
    case 'layout':
      return [{ text: 'Layout', tone: 'function' }]
    case 'slot':
      return [{ text: node.label, tone: 'keyword' }]
    case 'middleware':
      return [{ text: stemOf(path), tone: 'function' }]
    case 'convention':
      return [{ text: stemOf(path), tone: 'keyword' }]
    default: {
      const symbol = node.kind === 'module' ? mainSymbol(path, symbols) : null
      if (!symbol) {
        return [{ text: node.kind === 'module' ? stemOf(path) : baseName(path), tone: 'plain' }]
      }
      const parameters = symbol.kind === 'class' ? '' : parametersOf(symbol.snippet, symbol.label)
      return [
        { text: symbol.label, tone: 'function' },
        ...(parameters ? [{ text: parameters, tone: 'weak' as const }] : [])
      ]
    }
  }
}

/** Cuts the parts to a number of characters. */
export function shortenParts(parts: CodePart[], max: number): CodePart[] {
  if (textOf(parts).length <= max) {
    return parts
  }
  const kept: CodePart[] = []
  let left = max
  for (const part of parts) {
    if (part.text.length < left) {
      kept.push(part)
      left -= part.text.length
      continue
    }
    kept.push({ ...part, text: `${part.text.slice(0, Math.max(0, left - 1))}…` })
    break
  }
  return kept
}

/** Cuts the middle of a file name, so its start and its extension stay readable. */
export function shortenName(name: string, max: number): string {
  if (name.length <= max) {
    return name
  }
  const extension = /\.[^.]{1,5}$/.exec(name)?.[0] ?? ''
  return `${name.slice(0, Math.max(1, max - extension.length - 1))}…${extension}`
}

const HEAD_CHAR = 7.5
const NAME_CHAR = 6.3
const HEAD_GAP = 14
/** The file name keeps at least this much room next to a long head. */
const MIN_NAME = 12

/** The head and the file name of a card, cut so that they fit next to each other. The font gives every letter one width. */
export function fitHead(parts: CodePart[], file: string, width: number): { head: CodePart[]; file: string } {
  const room = width - HEAD_GAP
  const nameRoom = Math.min(file.length, MIN_NAME) * NAME_CHAR
  const head = shortenParts(parts, Math.floor((room - nameRoom) / HEAD_CHAR))
  return { head, file: shortenName(file, Math.floor((room - textOf(head).length * HEAD_CHAR) / NAME_CHAR)) }
}
