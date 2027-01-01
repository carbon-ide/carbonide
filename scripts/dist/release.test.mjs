import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { builderConfig } from './config.mjs'
import { checksums, collect, downloadsOf, releaseNotes, tagProblem } from './release.mjs'

const builds = (signed) => [
  { platform: 'darwin', arch: 'arm64', signed },
  { platform: 'darwin', arch: 'x64', signed },
  { platform: 'win32', arch: 'x64', signed },
  { platform: 'linux', arch: 'x64', signed: false }
]

describe('tagProblem', () => {
  it('accepts only the version of the app', () => {
    expect(tagProblem('v0.2.0', '0.2.0')).toBeNull()
    expect(tagProblem('v0.3.0', '0.2.0')).toContain('does not match version 0.2.0')
    expect(tagProblem('0.2.0', '0.2.0')).not.toBeNull()
  })
})

describe('downloadsOf', () => {
  it('has the names that the build gives', () => {
    const made = [
      ['darwin', 'arm64', 'mac', ['dmg']],
      ['darwin', 'x64', 'mac', ['dmg']],
      ['win32', 'x64', 'win', ['exe']],
      ['linux', 'x64', 'linux', ['AppImage', 'deb']]
    ].flatMap(([platform, arch, part, ends]) => {
      const { artifactName } = builderConfig({ platform, arch, signed: false })[part]
      return ends.map((ext) => artifactName.replace('${version}', '0.2.0').replace('${ext}', ext))
    })
    expect(downloadsOf('0.2.0')).toEqual(made)
  })
})

describe('releaseNotes', () => {
  it('says which downloads are unsigned and links to the steps in the README', () => {
    const notes = releaseNotes('0.2.0', builds(false))
    expect(notes).toMatch(/Windows on x64.*unsigned/)
    expect(notes).toContain('README.md#open-an-unsigned-download')
    expect(readFileSync('README.md', 'utf8')).toMatch(/^#+ Open an unsigned download$/m)
  })

  it('does not warn when macOS and Windows are signed', () => {
    const notes = releaseNotes('0.2.0', builds(true))
    expect(notes).toMatch(/Windows on x64.*\| signed/)
    expect(notes).not.toContain('open-an-unsigned-download')
  })
})

describe('collect', () => {
  let folder
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'carbonide-release-'))
    for (const name of downloadsOf('0.2.0')) {
      writeFileSync(join(folder, name), 'abc')
    }
    for (const build of builds(false)) {
      writeFileSync(join(folder, `build-${build.platform}-${build.arch}.json`), JSON.stringify(build))
    }
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it('writes the checksums and the notes', () => {
    collect(folder, '0.2.0')
    const lines = readFileSync(join(folder, 'Carbonide-0.2.0-SHA256SUMS.txt'), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(5)
    expect(lines[0]).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  Carbonide-0.2.0-macos-arm64.dmg')
    expect(readFileSync(join(folder, 'notes.md'), 'utf8')).toContain('SHA256SUMS')
  })

  it('stops when a download is missing', () => {
    rmSync(join(folder, 'Carbonide-0.2.0-macos-x64.dmg'))
    expect(() => collect(folder, '0.2.0')).toThrow('The release is missing Carbonide-0.2.0-macos-x64.dmg.')
  })
})

it('checksums has one line for each file', () => {
  expect(checksums(['a', 'b'], () => Buffer.from('')).split('\n')).toHaveLength(3)
})
