import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import asar from '@electron/asar'
import { describe, expect, it } from 'vitest'
import { SAMPLE_FOLDER } from './config.mjs'
import { AGENT_MARKS, agentProblems, fileProblems, machineOf, machineProblems, packageFolders, PROTOCOL_PACKAGE, readApp } from './contents.mjs'

function file(path, content = '', more = {}) {
  const data = Buffer.from(content)
  return { path: `app.asar/${path}`, inApp: path, size: data.length, read: () => data, ...more }
}

const manifest = (folder, content = {}) => file(`${folder}/package.json`, JSON.stringify({ name: folder, ...content }))

function elf(machine) {
  const data = Buffer.alloc(64)
  data.writeUInt32BE(0x7f454c46, 0)
  data.writeUInt16LE(machine, 18)
  return data
}

function pe(machine) {
  const data = Buffer.alloc(128)
  data.write('MZ', 0)
  data.writeUInt32LE(64, 0x3c)
  data.write('PE\0\0', 64)
  data.writeUInt16LE(machine, 68)
  return data
}

function mach(processor) {
  const data = Buffer.alloc(64)
  data.writeUInt32LE(0xfeedfacf, 0)
  data.writeUInt32LE(processor, 4)
  return data
}

describe('agentProblems', () => {
  it('finds packages, programs and bundled code of the agents', () => {
    const problems = agentProblems(
      [
        manifest('node_modules/@anthropic-ai/claude-agent-sdk'),
        file('node_modules/x/node_modules/@cursor/sdk/index.js'),
        file('node_modules/@openai/codex/index.js'),
        { path: 'resources/bin/codex.exe', inApp: null, size: 1, read: () => Buffer.alloc(1) },
        file('out/main/index.js', 'fetch("https://api.anthropic.com")')
      ],
      ['node_modules/@cursor/sdk', 'node_modules/react']
    )
    expect(problems).toHaveLength(6)
  })

  it('finds a package under another name by its author', () => {
    expect(agentProblems([manifest('node_modules/helper', { author: { name: 'Anthropic, PBC' } })])).toHaveLength(1)
    expect(agentProblems([manifest('node_modules/helper', { repository: 'https://github.com/openai/helper' })])).toHaveLength(1)
  })

  it('accepts the protocol package and everything else', () => {
    const files = [manifest(`node_modules/${PROTOCOL_PACKAGE}`, { author: 'Anthropic, PBC' }), manifest('node_modules/chokidar'), file('out/main/index.js', 'x')]
    expect(agentProblems(files, ['node_modules/react'])).toEqual([])
  })

  it('knows the code of the real packages', () => {
    const marked = (folder) =>
      readdirSync(folder)
        .filter((name) => /\.m?js$/.test(name))
        .some((name) => {
          const text = readFileSync(join(folder, name), 'utf8')
          return AGENT_MARKS.some((mark) => text.includes(mark))
        })
    expect(marked('node_modules/@anthropic-ai/claude-agent-sdk')).toBe(true)
    expect(marked('node_modules/@cursor/sdk/dist/cjs')).toBe(true)
    expect(marked('node_modules/@cursor/sdk/dist/esm')).toBe(true)
  })
})

describe('machineOf', () => {
  it('reads the system and the processor', () => {
    expect(machineOf(elf(62))).toEqual({ platform: 'linux', arch: 'x64' })
    expect(machineOf(elf(183))).toEqual({ platform: 'linux', arch: 'arm64' })
    expect(machineOf(pe(0x8664))).toEqual({ platform: 'win32', arch: 'x64' })
    expect(machineOf(mach(0x0100000c))).toEqual({ platform: 'darwin', arch: 'arm64' })
    expect(machineOf(Buffer.alloc(100))).toBeNull()
  })
})

describe('machineProblems', () => {
  const folder = (platform, arch) => `node_modules/@lydell/node-pty-${platform}-${arch}`
  const terminal = (platform, arch, data, more) => [
    manifest(folder(platform, arch)),
    file(`${folder(platform, arch)}/pty.node`, data, { isUnpacked: true, mode: 0o755, ...more })
  ]

  it('accepts the native package of the computer', () => {
    expect(machineProblems(terminal('linux', 'x64', elf(62)), { platform: 'linux', arch: 'x64' })).toEqual([])
  })

  it('finds packages and programs for another computer', () => {
    const files = [...terminal('linux', 'x64', elf(62)), ...terminal('linux', 'arm64', elf(183))]
    expect(machineProblems(files, { platform: 'linux', arch: 'x64' })).toHaveLength(2)
  })

  it('finds a terminal that could not start', () => {
    const mac = { platform: 'darwin', arch: 'arm64' }
    const own = terminal('darwin', 'arm64', mach(0x0100000c))
    const helper = (mode) => file(`${folder('darwin', 'arm64')}/spawn-helper`, mach(0x0100000c), { isUnpacked: true, mode })
    expect(machineProblems([], mac)).toEqual([expect.stringContaining('missing its native part')])
    expect(machineProblems(terminal('darwin', 'arm64', mach(0x0100000c), { isUnpacked: false }), mac)).toEqual([expect.stringContaining('is packed')])
    expect(machineProblems([...own, helper(0o644)], mac)).toEqual([expect.stringContaining('may not be executed')])
    expect(machineProblems([...own, helper(0o755)], mac)).toEqual([])
  })
})

describe('fileProblems', () => {
  it('finds missing files, test files and files that do not belong into a download', () => {
    const files = [
      'out/main/index.js',
      `${SAMPLE_FOLDER}/package.json`,
      'node_modules/a/a.test.js',
      'src/main/index.ts',
      'fixtures/mini-next/package.json'
    ].map((path) => file(path))
    expect(fileProblems(files, ['out/main/index.js', 'resources/icon.png'])).toEqual([
      'resources/icon.png is missing.',
      'node_modules/a/a.test.js does not belong into a download.',
      'src/main/index.ts does not belong into a download.',
      'fixtures/mini-next/package.json does not belong into a download.'
    ])
  })
})

describe('readApp', () => {
  it('reads the archive, the files next to it and the files of Electron', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'carbonide-contents-'))
    const [source, resources] = [join(folder, 'source'), join(folder, 'app/resources')]
    mkdirSync(join(source, 'node_modules/a/node_modules/@b/c'), { recursive: true })
    mkdirSync(resources, { recursive: true })
    writeFileSync(join(source, 'node_modules/a/package.json'), '{}')
    writeFileSync(join(source, 'node_modules/a/node_modules/@b/c/package.json'), '{"name":"c"}')
    writeFileSync(join(source, 'node_modules/a/native.node'), 'native')
    writeFileSync(join(folder, 'app/carbonide'), 'program')
    await asar.createPackageWithOptions(source, join(resources, 'app.asar'), { unpack: '*.node' })

    const files = readApp(join(folder, 'app'), resources)
    expect(files.map(({ inApp }) => inApp).sort()).toEqual([
      'node_modules/a/native.node',
      'node_modules/a/node_modules/@b/c/package.json',
      'node_modules/a/package.json',
      null
    ])
    expect(files.find(({ inApp }) => inApp?.endsWith('native.node'))).toMatchObject({ isUnpacked: true, size: 6 })
    expect(files.find(({ inApp }) => inApp?.includes('@b')).read().toString()).toBe('{"name":"c"}')
    expect(packageFolders(files)).toEqual(['node_modules/a', 'node_modules/a/node_modules/@b/c'])
    rmSync(folder, { recursive: true, force: true })
  })
})
