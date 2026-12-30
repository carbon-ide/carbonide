import { mkdirSync, mkdtempSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DETECT_CODE } from '../types'
import { loadProject } from './load'
import { inspectNextProject, isNextProject } from './project'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../fixtures')

describe('isNextProject', () => {
  it('accepts the checked-in Next fixture', () => {
    expect(isNextProject(join(fixturesDir, 'mini-next'))).toBe(true)
  })

  it('reads next from dependencies, devDependencies, or peerDependencies', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-next-'))
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { next: '15.0.0' } })
    )
    expect(isNextProject(root)).toBe(true)

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ peerDependencies: { next: '15.0.0' } })
    )
    expect(isNextProject(root)).toBe(true)
  })

  it('rejects a package.json that is not a regular file', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-manifest-dir-'))
    mkdirSync(join(root, 'package.json'))
    expect(inspectNextProject(root)).toEqual({
      ok: false,
      code: DETECT_CODE.missingPackageJson,
      error: 'This folder has no package.json. Open a Next.js app.'
    })
  })

  it('rejects a package.json that is a link to a file outside the folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-manifest-link-'))
    symlinkSync(join(fixturesDir, 'mini-next/package.json'), join(root, 'package.json'))
    expect(inspectNextProject(root)).toMatchObject({ ok: false, code: DETECT_CODE.missingPackageJson })
  })

  it('accepts a new git repository without code, and nothing else without a package.json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-new-'))
    mkdirSync(join(root, '.git'))
    expect(isNextProject(root)).toBe(true)
    expect(await loadProject(root)).toMatchObject({ ok: true, graph: { nodes: [], edges: [] }, unreadable: [] })
    // The brief skills can be added before the agent has written any code.
    mkdirSync(join(root, '.carbon'))
    writeFileSync(join(root, 'AGENTS.md'), '')
    expect(isNextProject(root)).toBe(true)

    writeFileSync(join(root, 'main.py'), '')
    expect(inspectNextProject(root)).toMatchObject({ ok: false, code: DETECT_CODE.missingPackageJson })
  })

  it('accepts a new git repository with only documents and dotfiles, and rejects one with code', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-new-docs-'))
    mkdirSync(join(root, '.git'))
    mkdirSync(join(root, '.vscode'))
    for (const name of ['SPEC.md', '.env.local', 'README.md', 'LICENSE', 'notice', 'Notes.TXT', '.gitignore']) {
      writeFileSync(join(root, name), '')
    }
    expect(isNextProject(root)).toBe(true)

    for (const folder of ['src', 'docs.md']) {
      mkdirSync(join(root, folder))
      expect(inspectNextProject(root)).toMatchObject({ ok: false, code: DETECT_CODE.missingPackageJson })
      rmdirSync(join(root, folder))
    }
    expect(isNextProject(root)).toBe(true)
    writeFileSync(join(root, 'main.py'), '')
    expect(inspectNextProject(root)).toMatchObject({ ok: false, code: DETECT_CODE.missingPackageJson })
  })

  it('rejects a missing package.json, invalid JSON, and a folder without next', () => {
    const missing = mkdtempSync(join(tmpdir(), 'carbonide-missing-'))
    expect(inspectNextProject(missing)).toEqual({
      ok: false,
      code: DETECT_CODE.missingPackageJson,
      error: 'This folder has no package.json. Open a Next.js app.'
    })

    const invalid = mkdtempSync(join(tmpdir(), 'carbonide-invalid-'))
    writeFileSync(join(invalid, 'package.json'), '{')
    expect(inspectNextProject(invalid).ok).toBe(false)
    expect(inspectNextProject(invalid)).toMatchObject({
      code: DETECT_CODE.invalidPackageJson,
      error: 'package.json is not valid JSON. Open a Next.js app.'
    })

    expect(inspectNextProject(join(fixturesDir, 'not-next'))).toEqual({
      ok: false,
      code: DETECT_CODE.notNext,
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    })
  })
})

describe('inspectNextProject fixture layout', () => {
  it('does not require next.config to treat a folder as Next', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-noconfig-'))
    mkdirSync(join(root, 'app'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    expect(isNextProject(root)).toBe(true)
  })
})
