import type { CodePart, CodeTone } from './map/heads'

/** `typescript` has no elements, so a `<` there can start type parameters or a type assertion. */
export type Language = 'script' | 'typescript' | 'json' | 'css' | 'plain'

const LANGUAGES: Record<string, Language> = {
  ts: 'typescript',
  tsx: 'script',
  mts: 'typescript',
  cts: 'typescript',
  js: 'script',
  jsx: 'script',
  mjs: 'script',
  cjs: 'script',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'css',
  sass: 'css',
  less: 'css'
}

export function languageOf(path: string): Language {
  return LANGUAGES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? 'plain'
}

const KEYWORDS = new Set(
  (
    'abstract any as asserts async await bigint boolean break case catch class const continue debugger declare default ' +
    'delete do else enum export extends false finally for from function get if implements import in infer instanceof ' +
    'interface is keyof let namespace never new null number object of override private protected public readonly return ' +
    'satisfies set static string super switch symbol this throw true try type typeof undefined unique unknown var void ' +
    'while with yield'
  ).split(' ')
)
/** These are also common names, so they only count as keywords where a name comes next. */
const SOFT_KEYWORDS = new Set(['type', 'get', 'set', 'of', 'is', 'from', 'as', 'object', 'symbol', 'async', 'any'])
/** After these a slash starts a regular expression, and a `<` starts an element. */
const BEFORE_VALUE = new Set(['return', 'case', 'typeof', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'await', 'yield', 'default'])

const NAME = /[\p{L}_$][\p{L}\p{N}_$]*/uy
const NUMBER = /\d[\w.]*/y
const SPACE = /\s+/y
const REGEX = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/y
const TAG = /<\/?[\p{L}_$][\p{L}\p{N}_$.:-]*/uy
const ATTRIBUTE = /[\p{L}_$][\p{L}\p{N}_$:-]*/uy

function matchAt(pattern: RegExp, text: string, at: number): string | null {
  pattern.lastIndex = at
  return pattern.exec(text)?.[0] ?? null
}

/** The end of a string that starts at `at`. Null when the line ends before the string does. */
function stringEnd(text: string, at: number): number | null {
  const quote = text[at]
  for (let index = at + 1; index < text.length && text[index] !== '\n'; index += 1) {
    if (text[index] === '\\') {
      index += 1
    } else if (text[index] === quote) {
      return index + 1
    }
  }
  return null
}

type Add = (text: string, tone: CodeTone) => void

/** What the brackets around a position mean. */
type Place = 'code' | 'template' | 'tag' | 'closing-tag' | 'element'

function readScript(text: string, hasElements: boolean, add: Add): void {
  const places: Place[] = ['code']
  let at = 0
  /** The last text that is neither space nor a comment. */
  let last = ''
  const take = (part: string, tone: CodeTone): void => {
    add(part, tone)
    at += part.length
    if (tone !== 'comment' && part.trim()) {
      last = part
    }
  }
  const startsValue = (): boolean => last === '' || /[=(,:?[{};&|!+\-*%>]$/.test(last) || BEFORE_VALUE.has(last)
  while (at < text.length) {
    const place = places.at(-1)!
    const char = text[at]!
    const next = text[at + 1]
    if (place === 'template') {
      if (char === '`') {
        places.pop()
        take(char, 'string')
      } else if (char === '$' && next === '{') {
        places.push('code')
        take('${', 'string')
      } else {
        let end = at
        while (end < text.length && text[end] !== '`' && !(text[end] === '$' && text[end + 1] === '{')) {
          end += text[end] === '\\' ? 2 : 1
        }
        take(text.slice(at, Math.max(at + 1, end)), 'string')
      }
      continue
    }
    if (place === 'element' && char !== '{' && char !== '<') {
      const end = text.slice(at).search(/[{<]/)
      take(end < 0 ? text.slice(at) : text.slice(at, at + end), 'plain')
      continue
    }
    const space = matchAt(SPACE, text, at)
    if (space) {
      take(space, 'plain')
      continue
    }
    if (char === '/' && (next === '/' || next === '*') && place !== 'element') {
      const end = next === '/' ? text.indexOf('\n', at) : text.indexOf('*/', at + 2) + 2
      take(text.slice(at, end < at + 2 ? undefined : end), 'comment')
      continue
    }
    if (place === 'tag' || place === 'closing-tag') {
      const name = matchAt(ATTRIBUTE, text, at)
      const end = char === '"' || char === "'" ? stringEnd(text, at) : null
      if (char === '>') {
        places.pop()
        if (place === 'tag') {
          places.push('element')
        } else if (places.at(-1) === 'element') {
          places.pop()
        }
        take(char, 'weak')
        // What comes after an element can be an operator, but not a value.
        last = ')'
      } else if (char === '/' && next === '>') {
        places.pop()
        take('/>', 'weak')
        last = ')'
      } else if (char === '{') {
        places.push('code')
        take(char, 'plain')
      } else if (end !== null) {
        take(text.slice(at, end), 'string')
      } else {
        take(name ?? char, name ? 'keyword' : 'weak')
      }
      continue
    }
    const canBeElement = hasElements && char === '<' && (place === 'element' || startsValue())
    const tag = canBeElement ? matchAt(TAG, text, at) : null
    // `<T,>` and `<T extends …>` are type parameters, also in a file with elements.
    if (tag && !/^\s*(?:,|extends\b)/.test(text.slice(at + tag.length, at + tag.length + 20))) {
      const closes = tag[1] === '/'
      const bracket = closes ? '</' : '<'
      places.push(closes ? 'closing-tag' : 'tag')
      take(bracket, 'weak')
      take(tag.slice(bracket.length), 'function')
      continue
    }
    if (canBeElement && (next === '>' || (next === '/' && text[at + 2] === '>'))) {
      const closes = next === '/'
      if (closes) {
        places.pop()
      } else {
        places.push('element')
      }
      take(closes ? '</>' : '<>', 'weak')
      last = ')'
      continue
    }
    if (char === '`') {
      places.push('template')
      take(char, 'string')
      continue
    }
    const end = char === '"' || char === "'" ? stringEnd(text, at) : null
    if (end !== null) {
      take(text.slice(at, end), 'string')
      continue
    }
    const regex = char === '/' && startsValue() ? matchAt(REGEX, text, at) : null
    if (regex) {
      take(regex, 'string')
      continue
    }
    const name = matchAt(NAME, text, at)
    if (name) {
      const rest = text.slice(at + name.length, at + name.length + 40)
      const isKeyword =
        KEYWORDS.has(name) && !last.endsWith('.') && (!SOFT_KEYWORDS.has(name) || /^\s+[\p{L}_$({['"*]/u.test(rest) || last === ':')
      const isCall = /^\s*\(/.test(rest) || (/^</.test(rest) && /^\p{Lu}/u.test(name))
      const isDeclared = last === 'function' || last === 'class'
      take(name, isKeyword ? 'keyword' : isCall || isDeclared ? 'function' : 'plain')
      continue
    }
    const number = matchAt(NUMBER, text, at)
    if (number) {
      take(number, 'plain')
      continue
    }
    if (char === '{') {
      places.push('code')
    } else if (char === '}' && places.length > 1) {
      places.pop()
      take(char, places.at(-1) === 'template' ? 'string' : 'plain')
      continue
    }
    take(char, 'plain')
  }
}

function readPattern(text: string, pattern: RegExp, toneOf: (groups: Record<string, string | undefined>) => CodeTone, add: Add): void {
  let end = 0
  for (const match of text.matchAll(pattern)) {
    add(text.slice(end, match.index), 'plain')
    add(match[0], toneOf(match.groups ?? {}))
    end = match.index + match[0].length
  }
  add(text.slice(end), 'plain')
}

const JSON_PARTS =
  /(?<comment>\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<name>"(?:\\.|[^"\\\n])*"(?=\s*:))|(?<string>"(?:\\.|[^"\\\n])*")|(?<word>\b(?:true|false|null)\b)/g
const CSS_PARTS =
  /(?<comment>\/\*[\s\S]*?\*\/)|(?<string>"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(?<word>@[\w-]+|![\w-]+)|(?<name>[.#&]?[\w-]+)/g
const CSS_COLON = /\s*:/y

/**
 * A name before a `{` is a selector, and one between a `{` or `;` and a colon is a property. The next bracket or `;` is
 * looked up once for all names before it, because a lookup for each name would block the window on a very long value.
 */
function readCss(text: string, add: Add): void {
  let end = 0
  let stop = -1
  for (const match of text.matchAll(CSS_PARTS)) {
    const [part] = match
    const { comment, string, word } = match.groups ?? {}
    const between = text.slice(end, match.index)
    add(between, 'plain')
    end = match.index + part.length
    while (stop < end && stop < text.length) {
      stop += 1
      while (stop < text.length && !'{};'.includes(text[stop]!)) {
        stop += 1
      }
    }
    if (comment || string || word) {
      add(part, comment ? 'comment' : string ? 'string' : 'keyword')
    } else if (text[stop] === '{') {
      add(part, 'function')
    } else {
      const isFirst = /[{;]/.test(between.trimEnd().at(-1) ?? '') && /^[\w-]/.test(part)
      const isProperty = stop < text.length && isFirst && matchAt(CSS_COLON, text, end) !== null
      add(part, isProperty ? 'keyword' : 'plain')
    }
  }
  add(text.slice(end), 'plain')
}

/**
 * Splits code into lines of parts with a tone each. This only reads what a color needs, so code that it does not know
 * stays plain.
 */
export function highlightLines(text: string, language: Language): CodePart[][] {
  const lines: CodePart[][] = [[]]
  const add: Add = (part, tone) => {
    part.split('\n').forEach((piece, index) => {
      if (index > 0) {
        lines.push([])
      }
      const line = lines.at(-1)!
      const before = line.at(-1)
      if (before?.tone === tone) {
        before.text += piece
      } else if (piece) {
        line.push({ text: piece, tone })
      }
    })
  }
  if (language === 'script' || language === 'typescript') {
    readScript(text, language === 'script', add)
  } else if (language === 'json') {
    readPattern(text, JSON_PARTS, ({ comment, name, string }) => (comment ? 'comment' : name ? 'function' : string ? 'string' : 'keyword'), add)
  } else if (language === 'css') {
    readCss(text, add)
  } else {
    add(text, 'plain')
  }
  return lines
}
