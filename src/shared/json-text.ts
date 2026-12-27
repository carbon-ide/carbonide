/**
 * Reads JSON together with the place of each value in the text, so one value can be changed without touching the rest.
 * Comments and commas before a closing bracket are allowed, as in the files of VS Code.
 */
export type JsonNode = { start: number; end: number } & (
  | { type: 'object'; entries: Array<{ key: string; value: JsonNode }> }
  | { type: 'array'; items: JsonNode[] }
  | { type: 'value'; value: string | number | boolean | null }
)

/** Deeper files are refused, because reading them could overflow the stack. */
const MAX_DEPTH = 100

const TOKEN = /"(?:[^"\\\u0000-\u001f]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y
const SPACE = /(?:[\s\uFEFF]+|\/\/[^\n\r]*|\/\*[\s\S]*?\*\/)*/y

export class JsonTextError extends Error {
  constructor(text: string, at: number) {
    super(`this is not valid JSON, see line ${text.slice(0, at).split(/\r\n|\r|\n/).length}`)
  }
}

export function parseJsonText(text: string): JsonNode {
  let at = 0

  const skip = (): void => {
    SPACE.lastIndex = at
    SPACE.test(text)
    at = Math.max(at, SPACE.lastIndex)
  }
  const fail = (): never => {
    throw new JsonTextError(text, at)
  }
  const scalar = (): string | number | boolean | null => {
    TOKEN.lastIndex = at
    const [token] = TOKEN.exec(text) ?? fail()
    try {
      const value = JSON.parse(token) as string | number | boolean | null
      at += token.length
      return value
    } catch {
      return fail()
    }
  }

  /** Reads what is between two brackets, with `read` for each part. */
  const list = (close: string, read: () => void): void => {
    at += 1
    skip()
    while (text[at] !== close) {
      read()
      skip()
      if (text[at] === ',') {
        at += 1
        skip()
      } else if (text[at] !== close) {
        fail()
      }
    }
    at += 1
  }

  const node = (depth: number): JsonNode => {
    if (depth > MAX_DEPTH) {
      fail()
    }
    skip()
    const start = at
    if (text[at] === '{') {
      const entries: Array<{ key: string; value: JsonNode }> = []
      list('}', () => {
        const key = text[at] === '"' ? String(scalar()) : fail()
        skip()
        if (text[at] !== ':') {
          fail()
        }
        at += 1
        entries.push({ key, value: node(depth + 1) })
      })
      return { type: 'object', entries, start, end: at }
    }
    if (text[at] === '[') {
      const items: JsonNode[] = []
      list(']', () => items.push(node(depth + 1)))
      return { type: 'array', items, start, end: at }
    }
    const value = scalar()
    return { type: 'value', value, start, end: at }
  }

  const root = node(0)
  skip()
  if (at < text.length) {
    fail()
  }
  return root
}

/** The plain value of a node. A key that is there twice has its last value, as with `JSON.parse`. */
export function jsonValue(node: JsonNode): unknown {
  if (node.type === 'object') {
    return Object.fromEntries(node.entries.map(({ key, value }) => [key, jsonValue(value)]))
  }
  return node.type === 'array' ? node.items.map(jsonValue) : node.value
}

/**
 * The text with the value at `path` replaced or added. Everything else stays as it is: the order, the spaces and the
 * entries that Carbonide does not know. Throws when the text is not JSON, or when something on the way is no object.
 */
export function setJsonText(text: string, path: readonly string[], value: unknown): string {
  let object = parseJsonText(text)
  for (const [index, key] of path.entries()) {
    if (object.type !== 'object') {
      throw new Error(`"${path[index - 1] ?? 'The file'}" is not an object in { }.`)
    }
    const found = object.entries.filter((entry) => entry.key === key).at(-1)?.value
    if (!found) {
      const rest = path.slice(index + 1).reduceRight<unknown>((inner, name) => ({ [name]: inner }), value)
      return addEntry(text, object, key, rest)
    }
    if (index === path.length - 1) {
      return text.slice(0, found.start) + JSON.stringify(value) + text.slice(found.end)
    }
    object = found
  }
  return text
}

function lineIndent(text: string, at: number): string {
  const line = Math.max(text.lastIndexOf('\n', at - 1), text.lastIndexOf('\r', at - 1)) + 1
  return /^[ \t]*/.exec(text.slice(line, at))?.[0] ?? ''
}

function addEntry(text: string, object: JsonNode & { type: 'object' }, key: string, value: unknown): string {
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const last = object.entries.at(-1)?.value
  const several = /[\r\n]/.test(text.slice(object.start, object.end))
  const outer = lineIndent(text, object.start)
  // An object without entries takes the usual step of two spaces.
  const indent = last && several ? lineIndent(text, last.start) : `${outer}  `
  const step = indent.startsWith(outer) && indent.length > outer.length ? indent.slice(outer.length) : '  '
  const written =
    several || !last
      ? JSON.stringify(value, null, step).replaceAll('\n', `${newline}${indent}`)
      : JSON.stringify(value)
  const entry = `${JSON.stringify(key)}: ${written}`
  if (!last) {
    // Comments stay behind the entry, so one that goes to the end of its line cannot hide it.
    const inside = text.slice(object.start + 1, object.end - 1)
    const rest = inside.trim() ? inside : `${newline}${outer}`
    return `${text.slice(0, object.start)}{${newline}${indent}${entry}${rest}}${text.slice(object.end)}`
  }
  return `${text.slice(0, last.end)},${several ? `${newline}${indent}` : ' '}${entry}${text.slice(last.end)}`
}
