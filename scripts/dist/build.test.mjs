import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import sample from '../../src/shared/sample.json'
import { builderConfig, SIGNING, willSign } from './config.mjs'
import { drawIcons, ICON_SIZE } from './icons.mjs'
import { isAllowed, noticesFor } from './notices.mjs'

const all = (platform) => Object.fromEntries(SIGNING[platform].map((name) => [name, 'x']))

describe('willSign', () => {
  it('signs only with everything that signing needs', () => {
    expect(willSign({}, 'darwin')).toBe(false)
    expect(willSign(all('darwin'), 'darwin')).toBe(true)
    expect(willSign(all('win32'), 'win32')).toBe(true)
    expect(willSign(all('darwin'), 'linux')).toBe(false)
  })

  it('stops when a part is missing, without showing a value', () => {
    expect(() => willSign({ CSC_LINK: 'private-value' }, 'darwin')).toThrow(/^(?!.*private-value).*APPLE_TEAM_ID/)
  })
})

describe('builderConfig', () => {
  it('names the version, system and processor in each download', () => {
    const { mac, win, linux } = builderConfig({ platform: 'linux', arch: 'x64', signed: false })
    expect([mac, win, linux].map(({ artifactName }) => artifactName)).toEqual([
      'Carbonide-${version}-macos-x64.${ext}',
      'Carbonide-${version}-windows-x64-setup.${ext}',
      'Carbonide-${version}-linux-x64.${ext}'
    ])
  })

  it('notarizes only a signed app', () => {
    expect(builderConfig({ platform: 'darwin', arch: 'arm64', signed: false }).mac).toMatchObject({ identity: '-', notarize: false })
    expect(builderConfig({ platform: 'darwin', arch: 'arm64', signed: true })).toMatchObject({
      forceCodeSigning: true,
      mac: { identity: undefined, notarize: true, hardenedRuntime: true }
    })
  })

  it('packs the sample project that the start screen opens, and no other', () => {
    const { files } = builderConfig({ platform: 'linux', arch: 'x64', signed: false })
    expect(files.filter((path) => path.startsWith('fixtures/'))).toEqual([`${sample.folder}/**`])
    expect(existsSync(`${sample.folder}/package.json`)).toBe(true)
    // A test cannot run the start of the app, so this reads which folder it takes.
    const main = readFileSync('src/main/index.ts', 'utf8')
    expect(/^import sample from (.*)$/m.exec(main)?.[1]).toBe("'../shared/sample.json'")
    expect(/^\s*samplePath: (.*?),?$/m.exec(main)?.[1]).toBe('join(app.getAppPath(), sample.folder)')
  })

  it('gets every signing secret from the workflow, which pull requests cannot start', () => {
    const workflow = readFileSync('.github/workflows/release.yml', 'utf8')
    for (const name of Object.values(SIGNING).flat()) {
      expect(workflow).toContain(`${name}: \${{ secrets.${name} }}`)
    }
    expect(workflow).not.toMatch(/^\s+pull_request/m)
  })
})

describe('drawIcons', () => {
  it('draws the size that macOS needs', () => {
    for (const image of Object.values(drawIcons('resources/icon.svg'))) {
      expect(image.toString('latin1', 1, 4)).toBe('PNG')
      expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([ICON_SIZE, ICON_SIZE])
    }
  })
})

describe('notices', () => {
  const pack = (name, license, files = {}) => {
    const own = { 'package.json': JSON.stringify({ name, version: '1.0.0', license }), ...files }
    return { names: Object.keys(own), read: (file) => own[file] }
  }

  it('knows which licenses allow handing out a package', () => {
    expect(['MIT', '(MIT OR GPL-3.0)', 'MIT AND ISC'].map(isAllowed)).toEqual([true, true, true])
    const refused = ['GPL-3.0', 'MIT AND GPL-3.0', '(MIT OR Apache-2.0) AND GPL-3.0', 'SEE LICENSE IN README.md', undefined]
    expect(refused.filter(isAllowed)).toEqual([])
  })

  it('has the text of each license once', () => {
    const text = noticesFor([pack('b', 'MIT', { LICENSE: 'Text of b' }), pack('a', 'ISC', { 'license.md': 'Text of a' }), pack('b', 'MIT', { LICENSE: 'Text of b' })], ['A font'])
    expect(text.indexOf('Text of a')).toBeLessThan(text.indexOf('Text of b'))
    expect(text.split('Text of b')).toHaveLength(2)
    expect(text).toContain('A font')
  })

  it('stops at a package that must not be handed out, or that comes without its text', () => {
    expect(() => noticesFor([pack('a', 'GPL-3.0', { LICENSE: 'x' })])).toThrow('does not clearly allow')
    expect(() => noticesFor([pack('a', 'MIT')])).toThrow('without the text')
  })

  it('takes a missing text from the package of the same repository', () => {
    const text = noticesFor([pack('react-compiler-runtime', 'MIT'), pack('react', 'MIT', { LICENSE: 'Text of React' })])
    expect(text.split('Text of React')).toHaveLength(3)
  })
})
