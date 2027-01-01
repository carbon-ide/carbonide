import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VendorProvider } from '../shared/adapters'
import { isAgentAdded } from './adapters/added'
import { loadClaudeSdk,resolveClaudeBinary, resolveSdkBinary } from './adapters/claude-binary'
import { createCursorAdapter } from './adapters/cursor'
import { loadCursorSdk } from './adapters/cursor-sdk'
import {
  AGENTS_DIR,
  AGENT_PACKAGES,
  agentProgram,
  installedAgent,
  packageDir,
  packageId,
  platformPackage,
  readyAgent,
  recordPath,
  type AgentPackage
} from './agent-folder'

let dir: string

/** Puts files in place as the main process does, with small stand-ins for what the vendors ship. */
function put(provider: VendorProvider, folder: string, files: Record<string, string> = {}, program: string | null = null): string {
  const root = join(dir, folder)
  const own = platformPackage(AGENT_PACKAGES[provider])
  const packages: AgentPackage[] = [...AGENT_PACKAGES[provider].common, ...(own && !program ? [own] : [])]
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text, { mode: 0o755 })
  }
  for (const entry of packages) {
    write(join(packageDir(root, entry), 'package.json'), JSON.stringify({ name: entry.folder ?? entry.name, type: 'module' }))
    for (const file of [...(entry.main ? [entry.main] : []), ...(entry.programs ?? [])]) {
      write(join(packageDir(root, entry), file), '')
    }
  }
  for (const [path, text] of Object.entries(files)) {
    write(join(root, 'node_modules', path), text)
  }
  writeFileSync(
    recordPath(dir, provider),
    JSON.stringify({ version: AGENT_PACKAGES[provider].version, folder, packages: packages.map(packageId), program })
  )
  return root
}

const CLAUDE = '@anthropic-ai/claude-agent-sdk/sdk.mjs'
const CURSOR = '@cursor/sdk/dist/esm/index.js'
const cursorSdk = (id: string): string => `
  export const Agent = {}
  export const Cursor = {
    models: { list: async () => [{ id: '${id}' }] },
    auth: { status: async () => ({ status: 'logged-in' }), login: async () => undefined }
  }`

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'carbonide-agent-folder-'))
  vi.stubEnv(AGENTS_DIR, dir)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('the added agents', () => {
  it('load before the ones in node_modules, without a restart', async () => {
    const fromCode = await loadClaudeSdk()
    expect(typeof fromCode.query).toBe('function')
    expect(resolveSdkBinary()).not.toContain(dir)

    const root = put('claude', 'claude-one', { [CLAUDE]: "export const query = 'added'" })
    expect((await loadClaudeSdk()).query).toBe('added')
    expect(resolveSdkBinary()).toContain(root)
    expect(resolveClaudeBinary({})).toMatchObject({ source: 'sdk' })

    rmSync(recordPath(dir, 'claude'))
    expect((await loadClaudeSdk()).query).toBe(fromCode.query)
  })

  it('run with the program that the user chose', () => {
    const program = join(dir, 'my-claude')
    writeFileSync(program, '')
    put('claude', 'claude-one', { [CLAUDE]: '' }, program)
    expect(resolveClaudeBinary({})).toEqual({ path: program, source: 'path' })
    expect(agentProgram('claude')).toBe(program)
  })

  it.skipIf(!platformPackage(AGENT_PACKAGES.cursor))('change for Cursor when it is updated or repaired', async () => {
    vi.stubEnv('CURSOR_RIPGREP_PATH', undefined)
    vi.stubEnv('CURSOR_API_KEY', undefined)
    const adapter = createCursorAdapter()
    const models = async (): Promise<string[]> => {
      await adapter.refreshModels?.()
      return adapter.capabilities().models.map(({ id }) => id)
    }
    const first = put('cursor', 'cursor-one', { [CURSOR]: cursorSdk('one') })
    await loadCursorSdk()
    expect(process.env.CURSOR_RIPGREP_PATH).toContain(first)
    expect(await models()).toEqual(['one'])
    expect(await adapter.login?.()).toMatchObject({ state: 'ready' })
    const second = put('cursor', 'cursor-two', { [CURSOR]: cursorSdk('two') })
    expect(await models()).toEqual(['two'])
    expect(process.env.CURSOR_RIPGREP_PATH).toContain(second)
  })

  it.skipIf(!platformPackage(AGENT_PACKAGES.codex))('have the program of Codex', () => {
    expect(agentProgram('codex')).toBeNull()
    expect(agentProgram('codex')).toBeNull()
    const root = put('codex', 'codex-one')
    expect(agentProgram('codex')).toContain(join(root, 'node_modules', '@openai'))
  })

  it.each(['claude', 'cursor'] as const)('count as added in a download, which has no package of %s', (provider) => {
    const isAdded = (): boolean => isAgentAdded(provider, () => false)
    expect(isAdded()).toBe(false)
    put(provider, `${provider}-one`)
    expect(isAdded()).toBe(true)
    rmSync(recordPath(dir, provider))
    expect(isAdded()).toBe(false)
  })

  it('are not used with other versions or missing files', () => {
    const root = put('claude', 'claude-one', { [CLAUDE]: '' })
    const record = { version: '0.0.1', folder: 'claude-one', packages: ['@anthropic-ai/claude-agent-sdk@0.0.1'], program: null }
    writeFileSync(recordPath(dir, 'claude'), JSON.stringify(record))
    expect(installedAgent('claude')).toMatchObject({ state: 'outdated', version: '0.0.1' })
    expect(readyAgent('claude')).toBeNull()

    put('claude', 'claude-one')
    rmSync(join(root, 'node_modules', 'zod'), { recursive: true })
    expect(installedAgent('claude')?.state).toBe('broken')
    expect(readyAgent('claude')).toBeNull()
  })

  it.each([
    ['claude', CLAUDE],
    ['cursor', CURSOR]
  ] as const)('are broken when the SDK file of %s is missing', (provider, file) => {
    const root = put(provider, `${provider}-one`)
    expect(installedAgent(provider)?.state).toBe('ready')
    rmSync(join(root, 'node_modules', file))
    expect(installedAgent(provider)?.state).toBe('broken')
    expect(readyAgent(provider)).toBeNull()
  })

  it('never come from a folder outside', () => {
    const record = { version: '1', folder: '../elsewhere', packages: [], program: null }
    writeFileSync(recordPath(dir, 'claude'), JSON.stringify(record))
    expect(installedAgent('claude')).toBeNull()
    writeFileSync(recordPath(dir, 'claude'), 'not json')
    expect(installedAgent('claude')).toBeNull()
    expect(installedAgent('claude', '')).toBeNull()
  })
})
