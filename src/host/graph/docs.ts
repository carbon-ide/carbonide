import * as ts from 'typescript'

const DOC_LIMIT = 240
/** How much of one comment is read, so a very long comment cannot hold up the graph. */
const COMMENT_LIMIT = 4096

export function fileHeaderDoc(
  path: string,
  source: string,
  sourceFile?: ts.SourceFile
): string | null {
  if (scriptKind(path) !== undefined) {
    return headerFromSource(path, source, sourceFile)
  }
  return headerFromText(path, source)
}

export function declarationDoc(sourceFile: ts.SourceFile, node: ts.Node): string | null {
  const tight = isFirstStatement(sourceFile, node)
  const ranges = ts.getLeadingCommentRanges(sourceFile.text, node.getFullStart()) ?? []
  for (let idx = ranges.length - 1; idx >= 0; idx -= 1) {
    const range = ranges[idx]
    if (!range || range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) {
      continue
    }
    if (tight && !ownsDeclaration(sourceFile.text, range.end, node.getStart(sourceFile))) {
      continue
    }
    const raw = sourceFile.text.slice(range.pos, range.end)
    if (!raw.startsWith('/**') || raw.startsWith('/***')) {
      continue
    }
    const body = stripComment(raw)
    if (isFileTagComment(body) || isTypeComment(body) || shouldSkipComment(body)) {
      continue
    }
    const sentence = usableSentence(sourceFile.fileName, body)
    if (sentence) {
      return sentence
    }
  }
  return null
}

export function firstSentence(text: string): string | null {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) {
    return null
  }
  // A sentence that ends past the limit is cut anyway, so the search stops there too.
  const searched = collapsed.slice(0, DOC_LIMIT + 1)
  const sentence = firstSentenceMatch(searched) ?? searched
  if (sentence.length <= DOC_LIMIT) {
    return sentence
  }
  return `${sentence.slice(0, DOC_LIMIT - 3)}...`
}

function firstSentenceMatch(text: string): string | null {
  const pattern = /[.!?](?=\s|$)/g
  let match = pattern.exec(text)
  while (match) {
    const end = match.index + 1
    if (!/(?:(?:^|[\s(])(?:e\.g|i\.e)|(?:^|:\s)\d+)\.$/i.test(text.slice(0, end))) {
      return text.slice(0, end)
    }
    match = pattern.exec(text)
  }
  return null
}

function headerFromSource(path: string, source: string, existing?: ts.SourceFile): string | null {
  let pos = skipBom(source)
  pos = skipShebang(source, pos)
  const comments: Array<{ body: string; end: number; jsdoc: boolean }> = []
  while (pos < source.length) {
    pos = skipSpace(source, pos)
    if (pos >= source.length) {
      break
    }
    const comment = readComment(source, pos, false, path)
    if (comment) {
      if (isEslintDirectiveComment(source, pos, comment.body)) {
        pos = comment.end
        continue
      }
      comments.push({
        body: comment.body,
        end: comment.end,
        jsdoc: source.startsWith('/**', pos) && !source.startsWith('/***', pos)
      })
      pos = comment.end
      continue
    }
    const directive = readDirective(source, pos)
    if (directive !== null) {
      pos = directive
      continue
    }
    break
  }
  const owned = ownedHeaderIndex(path, source, comments, existing)
  const header = owned < 0 ? comments : comments.slice(0, owned)
  return firstUsableComment(
    header.map((comment) => comment.body),
    path
  )
}

function headerFromText(path: string, source: string): string | null {
  let pos = skipBom(source)
  pos = skipShebang(source, pos)
  if (path.endsWith('.mdx')) {
    pos = skipFrontMatter(source, pos)
  }
  const comments: string[] = []
  const mdx = path.endsWith('.mdx')
  while (pos < source.length) {
    pos = skipSpace(source, pos)
    const comment = readComment(source, pos, mdx, path)
    if (!comment) {
      break
    }
    comments.push(comment.body)
    pos = comment.end
  }
  return firstUsableComment(comments, path)
}

function ownedHeaderIndex(
  path: string,
  source: string,
  comments: Array<{ body: string; end: number; jsdoc: boolean }>,
  existing?: ts.SourceFile
): number {
  let owned = -1
  for (let idx = comments.length - 1; idx >= 0; idx -= 1) {
    const comment = comments[idx]
    if (
      !comment ||
      !comment.jsdoc ||
      isFileTagComment(comment.body) ||
      isTypeComment(comment.body) ||
      shouldSkipComment(comment.body) ||
      !usableSentence(path, comment.body)
    ) {
      continue
    }
    owned = idx
    break
  }
  const comment = owned >= 0 ? comments[owned] : undefined
  if (!comment) {
    return -1
  }
  const kind = scriptKind(path)
  if (kind === undefined) {
    return -1
  }
  if (!existing && separatedByBlankLine(source, comment.end)) {
    return -1
  }
  const sourceFile = existing ?? ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
  const statement = firstCodeStatement(sourceFile)
  if (
    !statement ||
    isImportLike(statement) ||
    ts.isExportAssignment(statement) ||
    ts.isExpressionStatement(statement) ||
    keepsConfigComment(path, statement)
  ) {
    return -1
  }
  const start = statement.getStart(sourceFile)
  if (!ownsDeclaration(source, comment.end, start) || directiveBetween(source, comment.end, start)) {
    return -1
  }
  return owned
}

function isFileTagComment(body: string): boolean {
  return /^\s*@(?:fileoverview|file|overview)\b/im.test(body)
}

function isTypeComment(body: string): boolean {
  return /^\s*@(?:typedef|callback)\b/im.test(body)
}

function isEslintDirectiveComment(source: string, pos: number, body: string): boolean {
  if (!source.startsWith('/*', pos) || source.startsWith('/**', pos)) {
    return false
  }
  return /^(?:globals?|exported)\s+[\w$]+\s*(?:[:,]|$)/.test(body.replace(/\s+/g, ' ').trim())
}

function directiveBetween(source: string, from: number, to: number): boolean {
  let pos = from
  while (pos < to) {
    pos = skipSpace(source, pos)
    if (pos >= to) {
      return false
    }
    const directive = readDirective(source, pos)
    if (directive !== null) {
      return true
    }
    const comment = readComment(source, pos)
    if (!comment) {
      return false
    }
    pos = comment.end
  }
  return false
}

function firstUsableComment(comments: string[], path: string): string | null {
  let licenseTitle: string | null = null
  for (const body of comments) {
    if (
      shouldSkipComment(body) ||
      isBareLegalNotice(body) ||
      isTypeComment(body) ||
      isPathComment(path, body) ||
      isCommentedOutStatement(body)
    ) {
      continue
    }
    const sentence = usableSentence(path, body)
    if (!sentence) {
      continue
    }
    // A project name over a license says little, so a later comment describes the file better.
    if (isProjectTitle(sentence) && (isLicenseComment(body) || licenseLineIn(body) !== null)) {
      licenseTitle ??= sentence
      continue
    }
    return sentence
  }
  return licenseTitle
}

function usableSentence(path: string, body: string): string | null {
  const sentence = docSentence(body)
  if (!sentence || isPathComment(path, sentence)) {
    return null
  }
  return sentence
}

function docSentence(body: string): string | null {
  return firstSentence(descriptionOf(body))
}

function descriptionOf(body: string): string {
  const normalized = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const tagged = descriptionTag(normalized)
  if (tagged) {
    return tagged
  }
  const lines: string[] = []
  const text = normalized.replace(/^\s*@(?:fileoverview|file|overview)\b[ \t]*/i, '')
  for (const line of text.split('\n')) {
    if (/^\s*@/.test(line)) {
      break
    }
    if (!/[\p{L}\p{N}]/u.test(line)) {
      if (lines.length > 0) {
        break
      }
      continue
    }
    lines.push(stripBanner(line))
  }
  return lines.join('\n').trim()
}

const BANNER_RULE = String.raw`[-=*#~_/\u2500-\u257f]`
// Built once, because `stripBanner` runs several times for every line of a comment.
const BANNER_START = new RegExp(String.raw`^\s*${BANNER_RULE}{2,}\s+`, 'u')
const BANNER_END = new RegExp(String.raw`\s+${BANNER_RULE}{2,}\s*$`, 'u')
const LONG_BANNER_END = new RegExp(String.raw`\s+${BANNER_RULE}{4,}\s*$`, 'u')

function stripBanner(raw: string): string {
  const line = raw.replace(/\s+/g, ' ')
  const title = line.replace(BANNER_START, '')
  // The start pattern always matches some text, so a shorter title means the line opened with a rule.
  return title.replace(title === line ? LONG_BANNER_END : BANNER_END, '')
}

function descriptionTag(body: string): string | null {
  const lines = body.split('\n')
  for (let idx = 0; idx < lines.length; idx += 1) {
    const match = /^\s*@(?:description|desc)\b[ \t]*(.*)$/i.exec(lines[idx] ?? '')
    if (!match) {
      continue
    }
    const collected = [match[1] ?? '']
    for (let next = idx + 1; next < lines.length; next += 1) {
      const line = lines[next] ?? ''
      const started = collected.some((item) => item.trim().length > 0)
      if (/^\s*@/.test(line) || (started && !/[\p{L}\p{N}]/u.test(line))) {
        break
      }
      collected.push(line)
    }
    const text = collected.map((line) => stripBanner(line)).join('\n').trim()
    return text.length > 0 ? text : null
  }
  return null
}

export function shouldSkipComment(body: string): boolean {
  const text = body.replace(/\s+/g, ' ').trim()
  if (text.length === 0 || text.startsWith('!')) {
    return true
  }
  if (/^@ts-/i.test(text) || /\b@ts-(?:ignore|expect-error|nocheck|check)\b/i.test(text)) {
    return true
  }
  if (/^\/\s*<(?:reference|amd-module|amd-dependency)\b/i.test(text)) {
    return true
  }
  if (
    /^(?:eslint-disable|eslint-enable|eslint-env|oxlint-disable|oxlint-enable|tslint:|prettier-ignore|biome-ignore|stylelint-disable|stylelint-enable|noinspection|deno-lint-ignore)\b/i.test(
      text
    ) ||
    /\beslint-disable(?:-next-line|-line)?\b/i.test(text) ||
    /^eslint\s+["']?[@\w/-]+["']?\s*:/.test(text) ||
    /^(?:istanbul|c8|v8)\s+ignore\b/.test(text)
  ) {
    return true
  }
  return (
    (isLicenseComment(text) && !describesMoreThanLicense(body)) ||
    (LICENSE_WORD.test(body) && opensLegalBlock(body) && licenseLineIn(body) !== null)
  )
}

/** True for text that reads as a project name, such as `Acme Date` or `lodash v4.17.21`. */
function isProjectTitle(sentence: string | null): boolean {
  if (!sentence || /[.!?]$/.test(sentence)) {
    return false
  }
  const words = sentence.split(/\s+/).filter((word) => !/^v?\d/i.test(word))
  return words.length <= 1 || !hasLowercaseWord(sentence)
}

/** True when a comment opens with a real description and only mentions its license later. */
function describesMoreThanLicense(body: string): boolean {
  const description = descriptionOf(body)
  const sentence = firstSentence(description)
  const firstLine = description.split('\n')[0] ?? ''
  return (
    !!sentence &&
    !isLicenseComment(firstLine) &&
    !isLicenseComment(sentence) &&
    !opensLegalBlock(body)
  )
}

/** True when the first line or sentence of a comment is legal text, such as `ACME CONFIDENTIAL`. */
function opensLegalBlock(body: string): boolean {
  const description = descriptionOf(body)
  return (
    isLicenseBoilerplate(description.split('\n')[0] ?? '') ||
    isLicenseBoilerplate(firstSentence(description) ?? '')
  )
}

/** The first copyright or license line in `text`, which may still have its `//` markers. */
function licenseLineIn(text: string): string | null {
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const line = stripComment(raw.trim())
    if (isLicenseComment(line)) {
      return line
    }
  }
  return null
}

/** A comment that is only a legal notice, with no copyright or license line to confirm it. */
function isBareLegalNotice(body: string): boolean {
  const text = body.replace(/\s+/g, ' ').trim()
  return (
    /^\([cC]\)\s*[\p{Lu}\d]/u.test(text) ||
    (/\bCONFIDENTIAL\b/.test(text) && isConfidentialNotice(text))
  )
}

/** True when all of `text` is a notice such as `Acme Confidential`, not prose or a list that ends in the word. */
function isConfidentialNotice(text: string): boolean {
  const line = text.replace(/\s+/g, ' ').trim()
  const ending = /\bconfidential(?: (?:and|&) proprietary)? ?[.!]?$/i.exec(line)
  if (!ending) {
    return false
  }
  const owner = line.slice(0, ending.index).trim()
  return (
    /^this (?:file|document|software|program|(?:source )?code) is(?: strictly)?$/i.test(owner) ||
    /^(?:strictly|(?:proprietary|private) (?:and|&))$/i.test(owner) ||
    (!/:|[,/|]$/.test(owner) && owner.split(' ').length <= 6 && !hasLowercaseWord(owner))
  )
}

/** Names capitalize each word, apart from short joining words and versions. Prose does not. */
function hasLowercaseWord(text: string): boolean {
  return text
    .split(/\s+/)
    .some((word) => /^\p{Ll}/u.test(word) && !/^(?:an?|and|by|for|of|the|v\d.*)$/.test(word))
}

/** License titles and opening lines that carry no copyright or license marker of their own. */
function isLicenseBoilerplate(sentence: string): boolean {
  return (
    /^(?:the\s+)?(?:mit|isc|bsd|apache|mozilla|gnu|boost)\b[^.]*\blicen[sc]ed?\b/i.test(sentence) ||
    /^(?:this file is part of|this program is free software|permission is hereby granted|redistribution and use|unauthorized copying)\b/i.test(
      sentence
    ) ||
    /^\([cC]\)\s*[\p{Lu}\d]/u.test(sentence) ||
    /^this\s[^.]*\b(?:released|distributed) under\b[^.]*\blicen[sc]e\b/i.test(sentence) ||
    isConfidentialNotice(sentence)
  )
}

function isPathComment(path: string, body: string): boolean {
  const text = body.replace(/\s+/g, ' ').trim().replace(/^\.\//, '')
  const normalized = path.replace(/\\/g, '/')
  return (
    text.length > 0 &&
    (text === normalized ||
      normalized.endsWith(`/${text}`) ||
      (!/\s/.test(text) && text.endsWith(`/${normalized}`)))
  )
}

function isCommentedOutStatement(body: string): boolean {
  const text = body.replace(/\s+/g, ' ').trim()
  if (/^import\s+(?:type\s+)?(?:['"{*]|[\w$]+\s*(?:=|,\s*[{*]|from\s+['"]))/.test(text)) {
    return true
  }
  if (/^export\s+(?:default\b|const\b|let\b|var\b|function\b|class\b|async\b|type\b|interface\b|enum\b|\*|\{)/.test(text)) {
    return true
  }
  if (/^(?:const|let|var)\s+(?:[{[]|[\w$]+\s*(?:[=:;,]|$))/.test(text)) {
    return true
  }
  // Each pattern needs code punctuation, so prose such as "class names for buttons" stays a doc.
  if (
    isCommentedOutFunction(text) ||
    /^(?:(?:abstract\s+)?class|interface)\s+[\w$]+(?:<|\s*\{|\s+(?:extends|implements)\s[^{]*\{)/.test(text) ||
    /^type\s+[\w$]+(?:<.*>)?\s*=/.test(text) ||
    /^(?:const\s+)?enum\s+[\w$]+\s*\{/.test(text)
  ) {
    return true
  }
  const directive = /^(['"])(.*)\1;?$/.exec(text)
  return !!directive && isFileDirective(directive[2] ?? '')
}

/** Needs a body, a final `;`, or a line that ends in an open bracket. `function getUser(id) for one` is prose. */
function isCommentedOutFunction(text: string): boolean {
  const name = /^(?:async\s+)?function\s*\*?\s*[\w$]+\s*(?=[(<])/.exec(text)
  if (!name) {
    return false
  }
  const rest = text.slice(name[0].length)
  return /[({[<]$/.test(rest) || /\)\s*(?::[^{;]*)?(?:\{|;$)/.test(rest)
}

/** Every `isLicenseComment` pattern needs one of these, so text without them needs no line-by-line check. */
const LICENSE_WORD = /copyright|licen[sc]e|©|\(c\)|spdx-|\brights\b|\bsource\b/i

function isLicenseComment(body: string): boolean {
  const text = body.replace(/\s+/g, ' ').trim()
  return (
    /^copyright\b/i.test(text) ||
    /^(?:©\s*[\p{L}\d]|\(c\)\s*copyright\b)/iu.test(text) ||
    /^(?:released|distributed) under\b[^.]*\blicen[sc]e\b/i.test(text) ||
    /(?:©|\(c\))\s*\d{4}/i.test(text) ||
    /\bcopyright\s+(?:©|\(c\)|\d{4})/i.test(text) ||
    /\bspdx-(?:license-identifier|filecopyrighttext)\b/i.test(text) ||
    /^this source code form is subject to the terms\b/i.test(text) ||
    /\ball rights reserved\b/i.test(text) ||
    /\blicensed under\b/i.test(text) ||
    // Apache and Elastic headers. Line comments wrap before "contributor license agreements".
    /^licensed to\b.*\bunder one\b/i.test(text) ||
    /\B@license\b/i.test(text) ||
    /^license\s*:/i.test(text)
  )
}

function stripComment(comment: string): string {
  const raw = comment.slice(0, COMMENT_LIMIT)
  if (raw.startsWith('//')) {
    return raw.slice(2).replace(/^\/+(?!\s*<)/, '').trim()
  }
  let body = raw
  if (body.startsWith('/*')) {
    body = body.slice(2).replace(/^\*{2,}/, '')
  }
  if (body.endsWith('*/')) {
    body = body.slice(0, -2).replace(/\*+$/, '')
  }
  return body
    .split('\n')
    .map((line) => line.replace(/^\s*\* ?/, '').trimEnd())
    .join('\n')
    .trim()
}

function readComment(
  source: string,
  pos: number,
  mdx = false,
  path = ''
): { body: string; end: number } | null {
  if (mdx && source.startsWith('{/*', pos)) {
    const close = source.indexOf('*/}', pos + 3)
    const end = close < 0 ? source.length : close + 3
    return {
      body: stripComment(source.slice(pos + 1, close < 0 ? source.length : close + 2)),
      end
    }
  }
  if (source.startsWith('//', pos)) {
    let end = pos + 2
    while (end < source.length && source[end] !== '\n' && source[end] !== '\r') {
      end += 1
    }
    const first = stripComment(source.slice(pos, end))
    if (shouldSkipComment(first) || isPathComment(path, first) || isCommentedOutStatement(first)) {
      const continues =
        isLicenseComment(first) || (isCommentedOutStatement(first) && /[{([=<]$/.test(first))
      return { body: first, end: continues ? consumeLineCommentBlock(source, end) : end }
    }
    const lines = [first]
    let length = first.length
    let cursor = end
    while (cursor < source.length) {
      const next = nextLineComment(source, cursor)
      if (next === null) {
        break
      }
      let lineEnd = next + 2
      while (lineEnd < source.length && source[lineEnd] !== '\n' && source[lineEnd] !== '\r') {
        lineEnd += 1
      }
      const line = stripComment(source.slice(next, lineEnd))
      if (shouldSkipComment(line) || isPathComment(path, line) || isCommentedOutStatement(line)) {
        break
      }
      if (length < COMMENT_LIMIT) {
        lines.push(line)
        length += line.length + 1
      }
      cursor = lineEnd
    }
    const body = lines.join('\n').trim()
    if (opensLegalBlock(body) || isProjectTitle(docSentence(body))) {
      // This can run for every paragraph, so only a license line makes it read past the limit.
      const ahead = source.slice(cursor, cursor + COMMENT_LIMIT)
      const license = LICENSE_WORD.test(ahead)
        ? licenseLineIn(ahead.slice(0, consumeLineCommentBlock(ahead, 0)))
        : null
      if (license !== null) {
        // Keep the license line with its opener or title, as in a block comment.
        return { body: `${body}\n\n${license}`, end: consumeLineCommentBlock(source, cursor) }
      }
    }
    return { body, end: cursor }
  }
  if (source.startsWith('/*', pos)) {
    const close = source.indexOf('*/', pos + 2)
    const end = close < 0 ? source.length : close + 2
    return { body: stripComment(source.slice(pos, end)), end }
  }
  return null
}

function readDirective(source: string, pos: number): number | null {
  const quote = source[pos]
  if (quote !== '"' && quote !== "'") {
    return null
  }
  let end = pos + 1
  while (end < source.length && source[end] !== quote && source[end] !== '\n') {
    if (source[end] === '\\') {
      end += 2
      continue
    }
    end += 1
  }
  if (source[end] !== quote) {
    return null
  }
  const value = source.slice(pos + 1, end)
  if (!isFileDirective(value)) {
    return null
  }
  end += 1
  if (expressionContinues(source, end)) {
    return null
  }
  while (source[end] === ' ' || source[end] === '\t') {
    end += 1
  }
  if (source[end] === ';') {
    end += 1
  }
  while (source[end] === ' ' || source[end] === '\t') {
    end += 1
  }
  if (source.startsWith('//', end)) {
    while (end < source.length && source[end] !== '\n' && source[end] !== '\r') {
      end += 1
    }
  }
  return end
}

function expressionContinues(source: string, pos: number): boolean {
  let cursor = pos
  while (cursor < source.length) {
    const char = source[cursor]
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      cursor += 1
      continue
    }
    const comment = readComment(source, cursor)
    if (comment) {
      cursor = comment.end
      continue
    }
    break
  }
  if (cursor >= source.length) {
    return false
  }
  if (source.startsWith('?.', cursor)) {
    return true
  }
  const newLine = /[\n\r]/.test(source.slice(pos, cursor))
  // `as` and `satisfies` continue an expression only from the same line.
  if (!newLine && /^(?:as|satisfies)(?![\p{ID_Continue}$])/u.test(source.slice(cursor, cursor + 10))) {
    return true
  }
  if (newLine && /^(?:!(?!=)|~|\+\+|--)/.test(source.slice(cursor, cursor + 2))) {
    return false
  }
  return '.([{`+-*/%|&^!~?<>=,'.includes(source[cursor] ?? '')
}

function isFileDirective(value: string): boolean {
  return /^use [a-z]/.test(value)
}

function skipBom(source: string): number {
  return source.charCodeAt(0) === 0xfeff ? 1 : 0
}

function skipShebang(source: string, pos: number): number {
  if (!source.startsWith('#!', pos)) {
    return pos
  }
  let end = pos + 2
  while (end < source.length && source[end] !== '\n' && source[end] !== '\r') {
    end += 1
  }
  return end
}

function consumeLineCommentBlock(source: string, pos: number): number {
  let cursor = pos
  while (cursor < source.length) {
    const next = nextLineComment(source, cursor)
    if (next === null) {
      break
    }
    let lineEnd = next + 2
    while (lineEnd < source.length && source[lineEnd] !== '\n' && source[lineEnd] !== '\r') {
      lineEnd += 1
    }
    cursor = lineEnd
  }
  return cursor
}

function nextLineComment(source: string, pos: number): number | null {
  let cursor = pos
  if (source[cursor] === '\r') {
    cursor += 1
  }
  if (source[cursor] === '\n') {
    cursor += 1
  } else if (cursor === pos) {
    return null
  }
  while (source[cursor] === ' ' || source[cursor] === '\t') {
    cursor += 1
  }
  return source.startsWith('//', cursor) ? cursor : null
}

function skipSpace(source: string, pos: number): number {
  let cursor = pos
  while (cursor < source.length && /\s/.test(source[cursor] ?? '')) {
    cursor += 1
  }
  return cursor
}

function separatedByBlankLine(source: string, commentEnd: number): boolean {
  let cursor = commentEnd
  while (cursor < source.length) {
    const next = skipSpace(source, cursor)
    if (next >= source.length) {
      return false
    }
    if (!ownsDeclaration(source, commentEnd, next) && next > commentEnd) {
      return true
    }
    const comment = readComment(source, next)
    if (comment) {
      cursor = comment.end
      continue
    }
    const directive = readDirective(source, next)
    if (directive !== null) {
      cursor = directive
      continue
    }
    return false
  }
  return false
}

function ownsDeclaration(source: string, commentEnd: number, declarationStart: number): boolean {
  if (declarationStart < commentEnd) {
    return false
  }
  return !/(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r)/.test(source.slice(commentEnd, declarationStart))
}

function firstCodeStatement(sourceFile: ts.SourceFile): ts.Statement | null {
  for (const statement of sourceFile.statements) {
    if (ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression)) {
      continue
    }
    return statement
  }
  return null
}

function isImportLike(statement: ts.Statement): boolean {
  if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
    return true
  }
  if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined) {
    return true
  }
  return isRequireStatement(statement)
}

function isRequireStatement(statement: ts.Statement): boolean {
  if (!ts.isVariableStatement(statement)) {
    return false
  }
  return statement.declarationList.declarations.some((decl) => {
    const init = decl.initializer
    return (
      !!init &&
      ts.isCallExpression(init) &&
      ts.isIdentifier(init.expression) &&
      init.expression.text === 'require'
    )
  })
}

function keepsConfigComment(path: string, statement: ts.Statement): boolean {
  if (!/\.config\.[cm]?[jt]sx?$/.test(path) || !ts.isVariableStatement(statement)) {
    return false
  }
  return statement.declarationList.declarations.every((decl) => {
    const init = decl.initializer
    return !init || (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init))
  })
}

function isFirstStatement(sourceFile: ts.SourceFile, node: ts.Node): boolean {
  const statement = firstCodeStatement(sourceFile)
  if (!statement) {
    return false
  }
  if (node === statement) {
    return true
  }
  if (!ts.isVariableStatement(statement)) {
    return false
  }
  return statement.declarationList.declarations.some(
    (decl) => decl === node || decl.initializer === node
  )
}

function skipFrontMatter(source: string, pos: number): number {
  if (!source.startsWith('---', pos)) {
    return pos
  }
  const afterOpen = pos + 3
  if (afterOpen < source.length && source[afterOpen] !== '\n' && source[afterOpen] !== '\r') {
    return pos
  }
  let cursor = afterOpen
  while (cursor < source.length) {
    if (source[cursor] === '\r') {
      cursor += 1
    }
    if (source[cursor] === '\n') {
      cursor += 1
    }
    if (source.startsWith('---', cursor)) {
      const end = cursor + 3
      if (end >= source.length || source[end] === '\n' || source[end] === '\r') {
        return end
      }
    }
    while (cursor < source.length && source[cursor] !== '\n' && source[cursor] !== '\r') {
      cursor += 1
    }
  }
  return pos
}

function scriptKind(path: string): ts.ScriptKind | undefined {
  if (path.endsWith('.tsx')) {
    return ts.ScriptKind.TSX
  }
  if (path.endsWith('.jsx')) {
    return ts.ScriptKind.JSX
  }
  if (path.endsWith('.ts') || path.endsWith('.mts') || path.endsWith('.cts')) {
    return ts.ScriptKind.TS
  }
  if (path.endsWith('.js') || path.endsWith('.mjs') || path.endsWith('.cjs')) {
    return ts.ScriptKind.JS
  }
  return undefined
}
