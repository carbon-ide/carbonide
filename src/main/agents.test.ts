import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_PACKAGES, installedAgent, packageDir, type AgentPackage, type AgentPackageList } from '../host/agent-folder'
import { VENDOR_PROVIDERS, type VendorProvider } from '../shared/adapters'
import type { AgentState } from '../shared/agents'
import { createAgents, findOwnProgram, type AgentsOptions } from './agents'
import { packageOf, startRegistry, tarball } from './agents.fixtures'

/** Runs while the record of an agent is written. */
const { onWrite } = vi.hoisted(() => ({ onWrite: vi.fn() }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  const writeFile = async (...args: Parameters<typeof real.writeFile>): Promise<void> => {
    onWrite()
    await real.writeFile(...args)
  }
  return { ...real, default: { ...real, writeFile }, writeFile }
})

const PLATFORM = `${process.platform}-${process.arch}`
let registry: Awaited<ReturnType<typeof startRegistry>>
let dir: string

/** Puts both packages of one version on the test server. */
function release(version: string): { list: AgentPackageList; paths: string[]; packages: AgentPackage[]; total: number } {
  const manifest = (name: string) => ({ name: 'package/package.json', text: JSON.stringify({ name, version }) })
  const sdk = tarball([manifest('@test/sdk'), { name: 'package/dist/index.js', text: `// ${version}` }])
  const program = tarball([manifest('@test/program'), { name: 'package/bin/tool', text: 'x'.repeat(5000) }])
  const packages = [packageOf('@test/sdk', version, sdk), packageOf('@test/program', version, program, { programs: ['bin/tool'] })]
  const paths = [registry.put(packages[0]!, sdk), registry.put(packages[1]!, program)]
  const entry = { version, common: [packages[0]!], platforms: { [PLATFORM]: packages[1]! } }
  return { list: { claude: entry, codex: entry, cursor: entry }, paths, packages, total: sdk.length + program.length }
}

function start(packages: AgentPackageList, options: Partial<AgentsOptions> = {}) {
  const updates: AgentState[][] = []
  const agents = createAgents({
    dir,
    packages,
    registry: registry.url,
    onUpdate: (states) => updates.push(states),
    isInCode: () => false,
    findProgram: () => null,
    startsProgram: async () => true,
    ...options
  })
  const state = (provider: VendorProvider = 'claude'): AgentState => agents.list().find((entry) => entry.provider === provider)!
  return { agents, updates, state }
}

const folders = (): string[] => readdirSync(dir).filter((name) => !name.endsWith('.json'))

beforeEach(async () => {
  onWrite.mockReset()
  registry = await startRegistry()
  dir = mkdtempSync(join(tmpdir(), 'carbonide-agents-'))
})
afterEach(async () => {
  await registry.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('adding an agent', () => {
  it('says what it would download before it downloads anything', async () => {
    const { list, packages, total } = release('1.0.0')
    const { agents, state } = start(list)
    expect(state()).toMatchObject({ state: 'missing', offered: '1.0.0' })
    const result = await agents.offer('claude')
    expect(result).toMatchObject({
      ok: true,
      offer: { from: new URL(registry.url).host, packages: ['@test/sdk@1.0.0', '@test/program@1.0.0'], own: null }
    })
    expect(result.ok && result.offer.bytes).toBe(total)
    expect(result.ok && result.offer.terms).toMatch(/^https:/)
    expect(registry.asked).toHaveLength(packages.length)
    expect(registry.asked.every((line) => line.startsWith('SIZE '))).toBe(true)
    expect(readdirSync(dir)).toEqual([])
  })

  it('puts the checked files in place, shows the progress, and needs no restart', async () => {
    const { list, packages } = release('1.0.0')
    const { agents, updates, state } = start(list)
    expect(await agents.add('claude', false)).toEqual({ ok: true })
    expect(state()).toMatchObject({ state: 'ready', source: 'added', version: '1.0.0', work: null, error: null })
    const installed = installedAgent('claude', dir, list)!
    expect(readFileSync(join(packageDir(installed.root, packages[0]!), 'dist/index.js'), 'utf8')).toBe('// 1.0.0')
    const tool = join(packageDir(installed.root, packages[1]!), 'bin/tool')
    expect(statSync(tool).size).toBe(5000)
    if (process.platform !== 'win32') {
      // The umask of the user decides about everybody else.
      expect(statSync(tool).mode & 0o100).toBe(0o100)
    }
    // The archives are gone.
    expect(readdirSync(installed.root)).toEqual(['node_modules'])
    const work = updates.flatMap((states) => states.find(({ provider }) => provider === 'claude')?.work ?? [])
    expect(work.some(({ percent }) => percent === 100)).toBe(true)
    expect(work.at(-1)).toEqual({ step: 'unpack', percent: null })
    // The others are not touched.
    expect(state('cursor').state).toBe('missing')
    // A new start, such as after an update of Carbonide, finds it again.
    expect(start(list).state()).toMatchObject({ state: 'ready' })
  })

  it('leaves nothing behind when the user cancels, and can start again', async () => {
    const { list, paths } = release('1.0.0')
    const { agents, state } = start(list)
    let begun = (): void => undefined
    const halfway = new Promise<void>((resolve) => (begun = resolve))
    registry.answers.set(paths[1]!, (_request, response) => {
      response.writeHead(200, { 'content-length': 5000 })
      response.write('some of it')
      begun()
    })
    const adding = agents.add('claude', false)
    await halfway
    expect(state().work).toMatchObject({ step: 'download' })
    expect(await agents.add('claude', false)).toMatchObject({ ok: false })
    expect(await agents.remove('claude')).toMatchObject({ ok: false })
    await agents.cancel('claude')
    expect(await adding).toMatchObject({ ok: false, canceled: true })
    expect(state()).toMatchObject({ state: 'missing', work: null, error: null })
    expect(readdirSync(dir)).toEqual([])

    registry.answers.clear()
    expect(await agents.add('claude', false)).toEqual({ ok: true })
  })

  it('adds nothing when the user cancels in the last step', async () => {
    const { list } = release('1.0.0')
    const { agents, state } = start(list)
    let canceled: Promise<void> | undefined
    onWrite.mockImplementationOnce(() => {
      canceled = agents.cancel('claude')
    })
    expect(await agents.add('claude', false)).toMatchObject({ ok: false, canceled: true })
    await canceled
    expect(onWrite).toHaveBeenCalledOnce()
    expect(state()).toMatchObject({ state: 'missing', work: null, error: null })
    expect(readdirSync(dir)).toEqual([])
  })

  it('ends the request when the file cannot be made', async () => {
    const { list, paths } = release('1.0.0')
    let ended = false
    registry.answers.set(paths[0]!, (_request, response) => {
      response.on('close', () => (ended = true))
      response.writeHead(200, { 'content-length': 5000 })
      response.write('some of it')
    })
    const { agents } = start(list, {
      fetch: async (...request) => {
        const response = await fetch(...request)
        folders().forEach((name) => rmSync(join(dir, name), { recursive: true }))
        return response
      }
    })
    expect(await agents.add('claude', false)).toMatchObject({ ok: false, error: expect.stringContaining('ENOENT') })
    await vi.waitFor(() => expect(ended).toBe(true))
  })

  it('cancels every download when the app closes', async () => {
    const { list, paths } = release('1.0.0')
    const { agents } = start(list)
    registry.answers.set(paths[0]!, () => undefined)
    const adding = [agents.add('claude', false), agents.add('cursor', false)]
    await vi.waitFor(() => expect(registry.asked).toHaveLength(2))
    await agents.stop()
    expect(await Promise.all(adding)).toMatchObject([{ canceled: true }, { canceled: true }])
    expect(readdirSync(dir)).toEqual([])
  })

  it('never uses a file that was changed', async () => {
    const { list, packages } = release('1.0.0')
    const { agents, state } = start(list)
    const other = tarball([{ name: 'package/package.json', text: '{"name":"@test/program","evil":true}' }])
    registry.put(packages[1]!, other)
    const result = await agents.add('claude', false)
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('is not the file that Carbonide was tested with') })
    expect(state()).toMatchObject({ state: 'missing', error: !result.ok && result.error })
    expect(readdirSync(dir)).toEqual([])
    release('1.0.0')
    expect(await agents.add('claude', false)).toEqual({ ok: true })
    expect(state().error).toBeNull()
  })

  it('says what went wrong', async () => {
    const { list, paths } = release('1.0.0')
    const problem = async (options: Partial<AgentsOptions> = {}): Promise<string> => {
      const result = await start(list, options).agents.add('claude', false)
      expect(readdirSync(dir)).toEqual([])
      return result.ok ? 'added' : result.error
    }
    registry.answers.set(paths[0]!, (_request, response) => response.writeHead(403).end())
    expect(await problem()).toContain('refused the download with the status 403')
    registry.answers.set(paths[0]!, (_request, response) => response.writeHead(404).end())
    expect(await problem()).toContain('no longer has @test/sdk@1.0.0')
    // A site cannot send the app to another address.
    registry.answers.set(paths[0]!, (_request, response) => response.writeHead(302, { location: paths[1] }).end())
    expect(await problem()).toContain('could not be reached')
    registry.answers.set(paths[0]!, (_request, response) => {
      response.writeHead(200)
      response.write('x')
    })
    expect(await problem({ stallMs: 100 })).toContain('stopped sending')
    registry.answers.set(paths[0]!, (_request, response) => {
      response.writeHead(200, { 'content-length': 100 })
      response.write('x', () => response.destroy())
    })
    expect(await problem()).toContain('could not be reached')
    const full = Object.assign(new Error('write'), { code: 'ENOSPC' })
    expect(await problem({ fetch: async () => Promise.reject(full) })).toContain('The disk is full')
    expect(await problem({ registry: 'http://127.0.0.1:1' })).toContain('Check the internet connection')
    expect(await start(list, { registry: 'http://127.0.0.1:1' }).agents.offer('claude')).toMatchObject({ ok: false })
  })

  it('refuses a system without a package', async () => {
    const { list } = release('1.0.0')
    const none = { ...list, cursor: { ...list.cursor, platforms: {} } }
    const { agents, state } = start(none)
    expect(state('cursor').offered).toBeNull()
    expect(await agents.offer('cursor')).toMatchObject({ ok: false, error: expect.stringContaining('on this system') })
    expect(await agents.add('cursor', true)).toMatchObject({ ok: false })
    expect(registry.asked).toEqual([])
  })
})

describe('an agent that is there', () => {
  it('can be removed', async () => {
    const { list } = release('1.0.0')
    const { agents, state } = start(list)
    await agents.add('claude', false)
    await agents.add('cursor', false)
    expect(await agents.remove('claude')).toEqual({ ok: true })
    expect(state().state).toBe('missing')
    expect(state('cursor').state).toBe('ready')
    expect(folders()).toHaveLength(1)
  })

  it('has to be updated when this Carbonide needs another version', async () => {
    const old = release('1.0.0').list
    await start(old).agents.add('claude', false)
    const { list } = release('2.0.0')
    const { agents, state } = start(list)
    expect(state()).toMatchObject({ state: 'outdated', version: '1.0.0', offered: '2.0.0' })
    // A failed update keeps the old files, so nothing is lost.
    expect(await start(list, { registry: 'http://127.0.0.1:1' }).agents.add('claude', false)).toMatchObject({ ok: false })
    expect(state()).toMatchObject({ state: 'outdated', version: '1.0.0' })
    expect(await agents.add('claude', false)).toEqual({ ok: true })
    expect(state()).toMatchObject({ state: 'ready', version: '2.0.0' })
    // A chat can still work with the old files, so they go at the next start.
    expect(folders()).toHaveLength(2)
    start(list)
    expect(folders()).toHaveLength(1)
  })

  it('can be repaired when files are missing', async () => {
    const { list, packages } = release('1.0.0')
    const { agents, state } = start(list)
    await agents.add('claude', false)
    rmSync(join(packageDir(installedAgent('claude', dir, list)!.root, packages[1]!), 'bin/tool'))
    expect(state().state).toBe('broken')
    expect(await agents.add('claude', false)).toEqual({ ok: true })
    expect(state().state).toBe('ready')
  })

  it('loses only the files that belong to nothing at the next start', async () => {
    const { list } = release('1.0.0')
    await start(list).agents.add('claude', false)
    mkdirSync(join(dir, 'claude-half-finished'))
    mkdirSync(join(dir, 'something else'))
    writeFileSync(join(dir, 'cursor.json'), '{ damaged')
    expect(start(list).state()).toMatchObject({ state: 'ready' })
    expect(folders()).toHaveLength(2)
    expect(existsSync(join(dir, 'something else'))).toBe(true)
  })

  it('comes from the code when Carbonide runs from it, unless one was added', async () => {
    const { list } = release('1.0.0')
    const { agents, state } = start(list, { isInCode: () => true })
    expect(state()).toMatchObject({ state: 'ready', source: 'code' })
    await agents.add('claude', false)
    expect(state()).toMatchObject({ state: 'ready', source: 'added' })
  })
})

describe('a program that is already installed', () => {
  it('is used, so only the rest is downloaded', async () => {
    const { list, paths } = release('1.0.0')
    const path = join(dir, 'own-claude')
    writeFileSync(path, '')
    const { agents, state } = start(list, { findProgram: () => ({ path, onPath: true }) })
    const offered = await agents.offer('claude')
    const own = offered.ok ? offered.offer.own : null
    expect(own?.path).toBe(path)
    expect(own!.bytes!).toBeLessThan(offered.ok ? offered.offer.bytes! : 0)
    registry.asked.length = 0
    expect(await agents.add('claude', true)).toEqual({ ok: true })
    expect(registry.asked).toEqual([`GET ${paths[0]}`])
    expect(state()).toMatchObject({ state: 'ready', source: 'added', program: path })
    rmSync(path)
    expect(state().state).toBe('broken')
  })

  it('is not used when it does not start', async () => {
    const { list } = release('1.0.0')
    const findProgram = (): { path: string; onPath: boolean } => ({ path: '/broken/claude', onPath: true })
    const { agents } = start(list, { findProgram, startsProgram: async () => false })
    expect(await agents.add('claude', true)).toMatchObject({ ok: false, error: expect.stringContaining('does not start') })
    expect(registry.asked).toEqual([])
  })

  it('is enough for Codex', () => {
    const { list } = release('1.0.0')
    const program = (onPath: boolean) => ({ findProgram: () => ({ path: '/usr/bin/codex', onPath }) })
    expect(start(list, program(true)).state('codex')).toMatchObject({ state: 'ready', source: 'own', program: '/usr/bin/codex' })
    // The host would not find it by its name.
    expect(start(list, program(false)).state('codex').state).toBe('missing')
  })

  it.skipIf(process.platform === 'win32')('is found on the PATH and in the usual folders', () => {
    const bin = join(dir, '.local', 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'codex'), '', { mode: 0o755 })
    writeFileSync(join(bin, 'claude'), '', { mode: 0o755 })
    const PATH = ['relative', '/nowhere', bin].join(delimiter)
    for (const provider of ['claude', 'codex'] as const) {
      expect(findOwnProgram(provider, { PATH }, '/nowhere')).toEqual({ path: join(bin, provider), onPath: true })
      expect(findOwnProgram(provider, { PATH: '/nowhere' }, dir)).toEqual({ path: join(bin, provider), onPath: false })
    }
    expect(findOwnProgram('cursor', { PATH }, dir)).toBeNull()
  })
})

describe('the list of packages', () => {
  it('has the versions and hashes that the tests of this Carbonide run with', () => {
    const lock = JSON.parse(readFileSync(join(__dirname, '../../package-lock.json'), 'utf8')) as {
      packages: Record<string, { version: string; integrity: string }>
    }
    for (const provider of ['claude', 'cursor'] as const) {
      const { version, common, platforms } = AGENT_PACKAGES[provider]
      expect(common[0]!.version).toBe(version)
      for (const { name, version: at, integrity } of [...common, ...Object.values(platforms)] as AgentPackage[]) {
        // `npm run agents:list` brings the list up to date.
        expect({ name, at, integrity }).toEqual({
          name,
          at: lock.packages[`node_modules/${name}`]?.version,
          integrity: lock.packages[`node_modules/${name}`]?.integrity
        })
      }
    }
  })

  it('has a full hash and the programs for every system', () => {
    for (const provider of VENDOR_PROVIDERS) {
      for (const entry of Object.values(AGENT_PACKAGES[provider].platforms) as AgentPackage[]) {
        expect(entry.integrity).toMatch(/^sha512-[\w+/]{86}==$/)
        expect(entry.programs?.length).toBeGreaterThan(0)
      }
    }
  })
})
