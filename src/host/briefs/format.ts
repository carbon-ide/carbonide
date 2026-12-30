/**
 * The brief format, its hashes and its rules. The agents' script is built from this module too,
 * so it must not import Electron, TypeScript, or anything that touches the disk.
 */
import { createHash } from 'node:crypto'
import type { BriefTarget } from '../../shared/brief-paths'
import { briefLineProblem, type BriefStatus } from '../../shared/briefs'

export { BRIEFS_DIR, CARBON_DIR, briefFileOf, briefPath, briefTarget, type BriefTarget } from '../../shared/brief-paths'

export const BRIEF_FORMAT_VERSION = 1

export type Brief = {
  line: string
  /** The code the line was written for: a git blob id for a file, or a member hash for a group. */
  inputHash: string
  /** Hash of the line an agent wrote. A different line means a person edited it. */
  aiTextHash: string
}

/** One JSON file. A group has only `brief`. A source file also has one entry for each symbol. */
export type BriefDoc = {
  brief: Brief | null
  symbols: Map<string, Brief>
}

/** A new line, or a confirmation that the saved line still fits the code. */
export type BriefDraft = { line: string } | { confirm: true }

export type BriefDrafts = {
  brief?: BriefDraft
  symbols?: Record<string, BriefDraft>
}

export type ParsedBriefDoc =
  | { ok: true; doc: BriefDoc }
  | { ok: false; reason: 'conflict' | 'invalid'; detail: string }

export type AppliedDrafts =
  | { ok: true; doc: BriefDoc; kept: string[] }
  /** One sentence for each entry that is wrong. */
  | { ok: false; errors: string[] }

// Hashes

export function briefTextHash(line: string): string {
  return createHash('sha256').update(line).digest('hex')
}

/**
 * The SHA-1 id `git hash-object` gives the file with plain line endings, whatever line endings the
 * checkout or the commit uses. So everyone gets the same hash without asking git how it is stored.
 */
export function fileInputHash(bytes: Uint8Array): string {
  const content = plainLineEndings(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')
}

/** Changes when files join or leave a group, not when one of them is edited. */
export function groupInputHash(memberPaths: readonly string[]): string {
  const members = [...new Set(memberPaths.filter((path) => path.length > 0))].sort()
  return createHash('sha256').update(members.join('\n')).digest('hex')
}

function plainLineEndings(content: Buffer): Buffer {
  // Like git, treat a file with a NUL byte near its start as binary and leave it alone.
  if (content.subarray(0, 8000).includes(0) || !content.includes('\r\n')) {
    return content
  }
  return Buffer.from(content.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
}

// Rules

export function isHumanBrief(brief: Brief): boolean {
  return briefTextHash(brief.line) !== brief.aiTextHash
}

/** `codeUnchanged` says whether the code has the same meaning as the version behind `inputHash`. */
export function briefStatus(
  brief: Brief | null | undefined,
  inputHash: string | null,
  codeUnchanged: () => boolean = () => false
): BriefStatus {
  if (!brief) {
    return 'missing'
  }
  return brief.inputHash === inputHash || codeUnchanged() ? 'current' : 'stale'
}

/**
 * Adds an agent's drafts to a file's briefs. A line a person wrote is kept and named in `kept`.
 * Confirming a brief only updates its `inputHash`, so a person's line stays theirs.
 */
export function applyDrafts(
  current: BriefDoc | null,
  target: BriefTarget,
  inputHash: string,
  drafts: BriefDrafts,
  hasSymbol: (symbol: string) => boolean = () => true
): AppliedDrafts {
  if (!isInputHash(inputHash)) {
    return { ok: false, errors: ['The brief needs the hash of the code it was written for.'] }
  }
  if (!isRecord(drafts) || !onlyKeys(drafts, ['brief', 'symbols'])) {
    return { ok: false, errors: ['The drafts must hold only a brief and symbols.'] }
  }
  if (drafts.symbols !== undefined && target.kind === 'group') {
    return { ok: false, errors: ['Only a source file can have symbol briefs.'] }
  }
  const errors: string[] = []
  const entries: Array<[string | null, unknown]> = []
  if (drafts.brief !== undefined) {
    entries.push([null, drafts.brief])
  }
  if (isRecord(drafts.symbols)) {
    entries.push(...Object.entries(drafts.symbols))
  } else if (drafts.symbols !== undefined) {
    errors.push('The symbols must be an object with one entry for each name.')
  }
  const doc = copyDoc(current)
  const kept: string[] = []
  for (const [symbol, draft] of entries) {
    const name = symbol ?? targetName(target)
    if (symbol === '') {
      errors.push('A symbol brief needs a symbol name.')
      continue
    }
    if (symbol !== null && !hasSymbol(symbol)) {
      errors.push(`The draft for ${name} does not name a top-level function, a class or a method in the file.`)
      continue
    }
    const existing = getBrief(doc, symbol)
    const checked = checkDraft(draft, existing)
    if (typeof checked === 'string') {
      errors.push(`The draft for ${name} ${checked}.`)
    } else if (checked.line === null) {
      setBrief(doc, symbol, { ...checked.existing, inputHash })
    } else if (existing && isHumanBrief(existing)) {
      kept.push(name)
    } else {
      setBrief(doc, symbol, { line: checked.line, inputHash, aiTextHash: briefTextHash(checked.line) })
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, doc, kept }
}

/** The new line, the brief to confirm, or what is wrong with the draft. */
function checkDraft(
  draft: unknown,
  existing: Brief | null
): { line: string } | { line: null; existing: Brief } | string {
  if (!isRecord(draft)) {
    return 'must hold a line or "confirm": true'
  }
  const unknown = Object.keys(draft).filter((key) => key !== 'line' && key !== 'confirm')
  if (unknown.length > 0) {
    return `has fields that briefs do not use: ${unknown.join(', ')}`
  }
  if (!('confirm' in draft)) {
    const line = typeof draft.line === 'string' ? draft.line.trim() : ''
    return briefLineProblem(line) ?? { line }
  }
  if (draft.confirm !== true || 'line' in draft) {
    return 'must hold either a line or "confirm": true'
  }
  return existing ? { line: null, existing } : 'confirms a brief that does not exist, so it needs a line'
}

// Documents

export function getBrief(doc: BriefDoc | null | undefined, symbol: string | null): Brief | null {
  return (symbol === null ? doc?.brief : doc?.symbols.get(symbol)) ?? null
}

export function setBrief(doc: BriefDoc, symbol: string | null, brief: Brief | null): void {
  if (symbol === null) {
    doc.brief = brief
  } else if (brief) {
    doc.symbols.set(symbol, brief)
  } else {
    doc.symbols.delete(symbol)
  }
}

export function copyDoc(doc: BriefDoc | null): BriefDoc {
  return { brief: doc?.brief ?? null, symbols: new Map(doc?.symbols) }
}

export function isEmptyDoc(doc: BriefDoc): boolean {
  return !doc.brief && doc.symbols.size === 0
}

/** Sorted keys and two-space indent, so the same briefs always give the same bytes. */
export function serializeBriefDoc(doc: BriefDoc): string {
  const fields: Array<[string, string]> = []
  if (doc.brief) {
    fields.push(['brief', briefText(doc.brief, '  ')])
  }
  if (doc.symbols.size > 0) {
    const symbols = [...doc.symbols].map(([name, brief]): [string, string] => [
      name,
      briefText(brief, '    ')
    ])
    fields.push(['symbols', objectText(symbols, '  ')])
  }
  fields.push(['version', String(BRIEF_FORMAT_VERSION)])
  return `${objectText(fields, '')}\n`
}

export function parseBriefDoc(text: string, target: BriefTarget): ParsedBriefDoc {
  let value: unknown
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return /^(?:<{7}|={7}|>{7})(?:\s|$)/m.test(text)
      ? { ok: false, reason: 'conflict', detail: 'has conflict markers' }
      : invalid('is not valid JSON')
  }
  if (!isRecord(value)) {
    return invalid('does not hold briefs')
  }
  if (value.version !== BRIEF_FORMAT_VERSION) {
    return invalid('uses a brief format this version does not know')
  }
  if (!onlyKeys(value, target.kind === 'file' ? ['brief', 'symbols', 'version'] : ['brief', 'version'])) {
    return invalid('has fields that briefs do not use')
  }
  const doc = copyDoc(null)
  if (value.brief !== undefined) {
    const brief = parseBrief(value.brief)
    if (typeof brief === 'string') {
      return invalid(`has a brief that ${brief}`)
    }
    doc.brief = brief
  }
  if (value.symbols !== undefined) {
    if (!isRecord(value.symbols)) {
      return invalid('has symbols that are not a list of briefs')
    }
    for (const [symbol, entry] of Object.entries(value.symbols)) {
      const brief = parseBrief(entry)
      if (symbol === '' || typeof brief === 'string') {
        return invalid(`has a brief for "${symbol}" that ${typeof brief === 'string' ? brief : 'has no name'}`)
      }
      doc.symbols.set(symbol, brief)
    }
  }
  return { ok: true, doc }
}

function invalid(detail: string): ParsedBriefDoc {
  return { ok: false, reason: 'invalid', detail }
}

/** The brief, or what is wrong with it. */
function parseBrief(value: unknown): Brief | string {
  if (!isRecord(value) || !onlyKeys(value, ['aiTextHash', 'inputHash', 'line'])) {
    return 'must hold only line, inputHash and aiTextHash'
  }
  const { line, inputHash, aiTextHash } = value
  const problem = briefLineProblem(line)
  if (problem) {
    return problem
  }
  if (!isInputHash(inputHash) || typeof aiTextHash !== 'string' || !/^[0-9a-f]{64}$/.test(aiTextHash)) {
    return 'has a hash that is not valid'
  }
  return { line: line as string, inputHash, aiTextHash }
}

function isInputHash(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
}

function briefText(brief: Brief, indent: string): string {
  return objectText(
    [
      ['aiTextHash', JSON.stringify(brief.aiTextHash)],
      ['inputHash', JSON.stringify(brief.inputHash)],
      ['line', JSON.stringify(brief.line)]
    ],
    indent
  )
}

/** Written by hand because an object moves number-like keys first and drops `__proto__`. */
function objectText(entries: Array<[string, string]>, indent: string): string {
  const lines = [...entries]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, text]) => `${indent}  ${JSON.stringify(key)}: ${text}`)
  return `{\n${lines.join(',\n')}\n${indent}}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function onlyKeys(value: object, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

export function targetName(target: BriefTarget): string {
  return target.kind === 'file' ? target.path : target.id
}
