import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  applyDrafts,
  briefPath,
  briefStatus,
  briefTarget,
  briefTextHash,
  fileInputHash,
  groupInputHash,
  parseBriefDoc,
  serializeBriefDoc,
  type BriefDoc,
  type BriefDrafts,
  type BriefTarget
} from './format'

const FILE: BriefTarget = { kind: 'file', path: 'lib/greet.ts' }
const GROUP: BriefTarget = { kind: 'group', id: 'feat:pages:blog' }
const HASH = 'a'.repeat(40)
const OTHER_HASH = 'b'.repeat(40)

function docOf(drafts: BriefDrafts, target = FILE, current: BriefDoc | null = null): BriefDoc {
  const applied = applyDrafts(current, target, HASH, drafts)
  if (!applied.ok) {
    throw new Error(applied.errors.join(' '))
  }
  return applied.doc
}

describe('brief documents', () => {
  it('writes the same bytes for the same briefs, whatever order they came in', () => {
    const text = serializeBriefDoc(
      docOf({ brief: { line: 'Greets people' }, symbols: { greet: { line: 'Says hi' }, Card: { line: 'Shows it' } } })
    )
    expect(text).toBe(`{
  "brief": {
    "aiTextHash": "${briefTextHash('Greets people')}",
    "inputHash": "${HASH}",
    "line": "Greets people"
  },
  "symbols": {
    "Card": {
      "aiTextHash": "${briefTextHash('Shows it')}",
      "inputHash": "${HASH}",
      "line": "Shows it"
    },
    "greet": {
      "aiTextHash": "${briefTextHash('Says hi')}",
      "inputHash": "${HASH}",
      "line": "Says hi"
    }
  },
  "version": 1
}
`)
    const reordered = docOf({ symbols: { Card: { line: 'Shows it' }, greet: { line: 'Says hi' } }, brief: { line: 'Greets people' } })
    expect(serializeBriefDoc(reordered)).toBe(text)
    const parsed = parseBriefDoc(text, FILE)
    expect(parsed.ok && serializeBriefDoc(parsed.doc)).toBe(text)
  })

  it('keeps a symbol called __proto__', () => {
    const drafts = JSON.parse('{"symbols":{"__proto__":{"line":"Odd but legal"}}}') as BriefDrafts
    const parsed = parseBriefDoc(serializeBriefDoc(docOf(drafts)), FILE)
    expect(parsed.ok && parsed.doc.symbols.get('__proto__')?.line).toBe('Odd but legal')
  })

  it('accepts 60 characters and refuses 61, several lines, and an empty line', () => {
    expect(applyDrafts(null, FILE, HASH, { brief: { line: '🙂'.repeat(60) } }).ok).toBe(true)
    for (const line of ['x'.repeat(61), 'one\ntwo', '   ']) {
      expect(applyDrafts(null, FILE, HASH, { brief: { line } }).ok).toBe(false)
    }
  })

  it('never takes a draft or a stored brief with a text field', () => {
    const drafts = { brief: { line: 'Greets', text: 'A longer story' } } as BriefDrafts
    expect(applyDrafts(null, FILE, HASH, drafts).ok).toBe(false)
    const stored = JSON.parse(serializeBriefDoc(docOf({ brief: { line: 'Greets' } }))) as { brief: object }
    stored.brief = { ...stored.brief, text: 'A longer story' }
    expect(parseBriefDoc(JSON.stringify(stored), FILE)).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('tells conflict markers from other invalid files', () => {
    const text = serializeBriefDoc(docOf({ brief: { line: 'Greets' } }))
    const conflict = `<<<<<<< HEAD\n${text}=======\n${text}>>>>>>> other\n`
    expect(parseBriefDoc(conflict, FILE)).toMatchObject({ ok: false, reason: 'conflict' })
    expect(parseBriefDoc('{', FILE)).toMatchObject({ ok: false, reason: 'invalid' })
    expect(parseBriefDoc(text.replace('"version": 1', '"version": 2'), FILE).ok).toBe(false)
  })

  it('keeps a line a person wrote and still takes the other drafts', () => {
    const doc = docOf({ brief: { line: 'Greets' }, symbols: { greet: { line: 'Says hi' } } })
    doc.brief = { ...doc.brief!, line: 'Written by hand' }
    const applied = applyDrafts(doc, FILE, OTHER_HASH, {
      brief: { line: 'Greets again' },
      symbols: { greet: { line: 'Says hello' } }
    })
    expect(applied).toMatchObject({ ok: true, kept: ['lib/greet.ts'] })
    expect(applied.ok && applied.doc.brief).toEqual(doc.brief)
    expect(applied.ok && applied.doc.symbols.get('greet')).toMatchObject({ line: 'Says hello', inputHash: OTHER_HASH })
  })

  it('confirms a brief by its hash only, also one a person wrote', () => {
    const doc = docOf({ brief: { line: 'Greets' }, symbols: { greet: { line: 'Says hi' } } })
    doc.brief = { ...doc.brief!, line: 'Written by hand' }
    const drafts: BriefDrafts = { brief: { confirm: true }, symbols: { greet: { confirm: true } } }
    const applied = applyDrafts(doc, FILE, OTHER_HASH, drafts)
    expect(applied).toMatchObject({ ok: true, kept: [] })
    expect(applied.ok && applied.doc.brief).toEqual({ ...doc.brief, inputHash: OTHER_HASH })
    expect(applied.ok && applied.doc.symbols.get('greet')).toEqual({
      ...doc.symbols.get('greet'),
      inputHash: OTHER_HASH
    })
  })

  it('names every entry that is wrong, once each', () => {
    const drafts = {
      brief: { line: 'x'.repeat(61) },
      symbols: { greet: { confirm: true }, bye: { line: 'Bye', confirm: true }, wave: { confirm: false }, nod: {} }
    } as unknown as BriefDrafts
    const applied = applyDrafts(null, FILE, HASH, drafts)
    const names = applied.ok ? [] : applied.errors.map((error) => /^The draft for (\S+)/.exec(error)?.[1])
    expect(names).toEqual(['lib/greet.ts', 'greet', 'bye', 'wave', 'nod'])
  })

  it("still checks the file's own brief when the symbols are not an object", () => {
    const drafts = { brief: { line: 'x'.repeat(61) }, symbols: ['greet'] } as unknown as BriefDrafts
    expect(applyDrafts(null, FILE, HASH, drafts)).toEqual({
      ok: false,
      errors: [
        'The symbols must be an object with one entry for each name.',
        expect.stringContaining('The draft for lib/greet.ts ')
      ]
    })
  })

  it('refuses symbols on a group', () => {
    expect(applyDrafts(null, GROUP, HASH, { symbols: { greet: { line: 'Says hi' } } }).ok).toBe(false)
  })
})

describe('brief hashes', () => {
  it('matches git hash-object, also for a checkout with Windows line endings', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-brief-hash-'))
    const path = join(root, 'greet.ts')
    writeFileSync(path, 'export const hi = "é"\nexport const bye = 1\n')
    const id = execFileSync('git', ['hash-object', '--no-filters', path], { encoding: 'utf8' }).trim()
    expect(fileInputHash(readFileSync(path))).toBe(id)
    expect(fileInputHash(Buffer.from(readFileSync(path, 'utf8').replaceAll('\n', '\r\n')))).toBe(id)

    const image = join(root, 'logo.png')
    writeFileSync(image, Buffer.from([0x89, 0x50, 0x0d, 0x0a, 0x00, 0x0d, 0x0a]))
    const imageId = execFileSync('git', ['hash-object', '--no-filters', image], { encoding: 'utf8' }).trim()
    expect(fileInputHash(readFileSync(image))).toBe(imageId)
  })

  it('hashes the members of a group in any order', () => {
    expect(groupInputHash(['b.ts', 'a.ts', 'a.ts'])).toBe(groupInputHash(['a.ts', 'b.ts']))
    expect(groupInputHash(['a.ts'])).not.toBe(groupInputHash(['a.ts', 'b.ts']))
  })

  it('compares the code only when the hash differs', () => {
    const brief = { line: 'Greets', inputHash: HASH, aiTextHash: briefTextHash('Greets') }
    expect(briefStatus(null, HASH)).toBe('missing')
    expect(briefStatus(brief, HASH)).toBe('current')
    expect(briefStatus(brief, OTHER_HASH)).toBe('stale')
    expect(briefStatus(brief, OTHER_HASH, () => true)).toBe('current')
  })
})

describe('brief paths', () => {
  it('gives each source file and group its own path and reads it back', () => {
    const targets: BriefTarget[] = [
      { kind: 'file', path: 'app/blog/[slug]/page.tsx' },
      { kind: 'file', path: 'app/(marketing)/@modal/page.tsx' },
      { kind: 'file', path: 'lib/greet.ts' },
      { kind: 'file', path: 'lib/greet.ts.json' },
      { kind: 'group', id: 'cap:pages' },
      { kind: 'group', id: 'feat:pages:(root)' },
      { kind: 'group', id: 'feat:pages:[slug]' },
      { kind: 'group', id: 'feat:pages:a::b' },
      { kind: 'group', id: 'feat:pages:..' },
      { kind: 'group', id: 'feat:shared:what?*%3a. ' }
    ]
    const paths = targets.map((target) => briefPath(target))
    expect(new Set(paths).size).toBe(targets.length)
    expect(paths.map((path) => briefTarget(path ?? ''))).toEqual(targets)
    expect(paths[0]).toBe('files/app/blog/[slug]/page.tsx.json')
    expect(paths.slice(4).join('')).not.toMatch(/[:*?]|\.\./)
  })

  it('refuses a path that could leave the briefs folder', () => {
    for (const path of ['../secret', 'a/../../b', '/etc/passwd', 'C:/x', 'a\\..\\b', 'a//b', './a', '']) {
      expect(briefPath({ kind: 'file', path })).toBeNull()
    }
    expect(briefTarget('files/../../x.json')).toBeNull()
    expect(briefTarget('notes.json')).toBeNull()
  })
})
