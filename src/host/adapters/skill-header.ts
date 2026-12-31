export type SkillHeader = { name: string; description: string }

const HEADER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/
const BLOCK = /^([|>])(?:([1-9])[+-]?|[+-]([1-9])?)?(?:[ \t]+#.*)?$/
/** Only a comment may follow the closing quote. Anything else makes the whole line a plain value. */
const DOUBLE_QUOTED = /^"([^"\\]*(?:\\[\s\S][^"\\]*)*)"(?=[ \t]*(?:[ \t]#|\n|$))/
const SINGLE_QUOTED = /^'([^']*(?:''[^']*)*)'(?=[ \t]*(?:[ \t]#|\n|$))/
const ESCAPES: Record<string, string> = {
  '0': '\0',
  a: '\u0007',
  b: '\b',
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  e: '\u001b',
  N: '\u0085',
  _: '\u00a0',
  L: '\u2028',
  P: '\u2029'
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

function isBlank(line: string): boolean {
  return line.trim() === ''
}

function isBlankOrComment(line: string): boolean {
  return isBlank(line) || line.trimStart().startsWith('#')
}

/** One line break is a space, and each blank line is a line break. */
function fold(text: string): string {
  const [first = '', ...rest] = text.split('\n').map((line) => line.trim())
  let folded = first
  let blanks = 0
  for (const line of rest) {
    if (line === '') {
      blanks += 1
    } else {
      folded += (blanks > 0 ? '\n'.repeat(blanks) : ' ') + line
      blanks = 0
    }
  }
  return folded
}

function unescaped(text: string): string {
  // A backslash at the end of a line joins it to the next one without a space.
  const joined = text.replace(/\\\n[ \t]*|\\[^\n]/g, (found) => (found[1] === '\n' ? '' : found))
  return fold(joined).replace(
    /\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8})|([\s\S]))/g,
    (_, short?: string, medium?: string, long?: string, sign = '') => {
      const code = short ?? medium ?? long
      if (code === undefined) {
        return ESCAPES[sign] ?? sign
      }
      const point = parseInt(code, 16)
      return point > 0x10ffff ? '\uFFFD' : String.fromCodePoint(point)
    }
  )
}

/** A literal block keeps its lines. A folded one joins them, except around lines that are indented further. */
function blockText(lines: string[], indent: number, folded: boolean): string {
  const content = lines.map((line) => line.slice(Math.min(indent, indentOf(line))))
  if (!folded) {
    return content.join('\n')
  }
  let text = ''
  let blanks = 0
  let before: 'none' | 'text' | 'indented' = 'none'
  for (const line of content) {
    if (isBlank(line)) {
      blanks += 1
      continue
    }
    const now = indentOf(line) > 0 ? 'indented' : 'text'
    if (before !== 'none') {
      const breaks = before === 'indented' || now === 'indented' ? blanks + 1 : blanks
      text += breaks > 0 ? '\n'.repeat(breaks) : ' '
    }
    text += line
    blanks = 0
    before = now
  }
  return text
}

/** `rest` is what follows the key on its line, and `body` the lines below that are indented further than the key. */
function readValue(rest: string, body: string[], keyIndent: number): string {
  let lines = [rest.trim(), ...body]
  // The value can start on a later line.
  const start = lines.findIndex((line) => !isBlankOrComment(line))
  if (start < 0) {
    return ''
  }
  lines = lines.slice(start)
  const first = lines[0]?.trim() ?? ''
  const below = lines.slice(1)
  const block = BLOCK.exec(first)
  if (block) {
    const explicit = block[2] ?? block[3]
    const shown = below.find((line) => !isBlank(line)) ?? ''
    const indent = explicit ? keyIndent + Number(explicit) : indentOf(shown)
    // With the indentation of the text, the sign would be a part of that text.
    const end = below.findIndex((line) => line.trimStart().startsWith('#') && indentOf(line) < indent)
    return blockText(end < 0 ? below : below.slice(0, end), indent, block[1] === '>')
  }
  const source = [first, ...below].join('\n')
  const double = DOUBLE_QUOTED.exec(source)?.[1]
  if (double !== undefined) {
    return unescaped(double)
  }
  const single = SINGLE_QUOTED.exec(source)?.[1]
  if (single !== undefined) {
    return fold(single).replace(/''/g, "'")
  }
  const plain: string[] = []
  for (const line of [first, ...below]) {
    const comment = /(?:^|[ \t])#/.exec(line)
    plain.push(comment ? line.slice(0, comment.index) : line)
    if (comment) {
      break
    }
  }
  const text = fold(plain.join('\n'))
  return text === '~' || text === 'null' ? '' : text
}

/**
 * The name and description at the top of a skill file. This reads the YAML that such a header uses: plain, quoted,
 * folded and literal values, also over several lines. The folder names a skill without a name of its own, so no skill is
 * lost because of its header.
 */
export function skillHeader(text: string, folder: string): SkillHeader {
  const lines = (HEADER.exec(text)?.[1] ?? '').split(/\r?\n/)
  const keyIndent = indentOf(lines.find((line) => !isBlankOrComment(line)) ?? '')
  const values = new Map<string, string>()
  lines.forEach((line, at) => {
    // The rest takes any character. If it could fail, the search would start again from each space before it.
    const [, key = '', rest = ''] = /^[ \t]*(?:["'](?=\w+["']))?(name|description)["']?[ \t]*:(?:[ \t](.*))?$/s.exec(line) ?? []
    if (!key || values.has(key) || indentOf(line) !== keyIndent) {
      return
    }
    const below = lines.slice(at + 1)
    // A comment before the value can have any indentation. From its start on, a line without enough of it is the end.
    const start = isBlankOrComment(rest) ? below.findIndex((other) => !isBlankOrComment(other)) : 0
    const end = below.findIndex((other, index) => index >= start && !isBlank(other) && indentOf(other) <= keyIndent)
    values.set(key, readValue(rest, end < 0 ? below : below.slice(0, end), keyIndent).trim())
  })
  // The user types the name after a `$`, so it is one line.
  const oneLine = (value: string): string => value.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  return { name: oneLine(values.get('name') ?? '') || oneLine(folder), description: values.get('description') ?? '' }
}
