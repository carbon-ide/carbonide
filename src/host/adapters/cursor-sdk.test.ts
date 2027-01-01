import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Agent, Cursor, InMemoryCredentialStore } from '@cursor/sdk'
import config from '../../../electron.vite.config'
import { SUPERVISED_EXCLUDED_TOOLS, SUPERVISED_TOOLS } from './cursor'
import { resolveCursorPlatform } from './cursor-sdk'

const root = resolve(__dirname, '../../..')

describe('resolveCursorPlatform', () => {
  it('finds this computer’s binaries in node_modules, outside the JS bundle', () => {
    const found = resolveCursorPlatform()
    expect(found.packageDir).toBe(
      join(root, 'node_modules', '@cursor', `sdk-${process.platform}-${process.arch}`)
    )
    expect(existsSync(found.ripgrep)).toBe(true)
    expect(found.ripgrep.startsWith(join(root, 'out'))).toBe(false)
  })

  it('keeps the SDK out of the host bundle and out of the downloads, which hold only the dependencies', () => {
    const { dependencies, devDependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(devDependencies['@cursor/sdk']).toBeDefined()
    expect(dependencies['@cursor/sdk']).toBeUndefined()
    expect(config).toMatchObject({
      main: { build: { externalizeDeps: { include: expect.arrayContaining(['@cursor/sdk']) } } }
    })
  })

  it('points into the unpacked folder of an asar archive', () => {
    const packaged = join('/opt', 'carbonide', 'resources', 'app.asar', 'node_modules')
    const found = resolveCursorPlatform({
      platform: 'linux',
      arch: 'x64',
      resolve: (request) => join(packaged, request),
      exists: () => true
    })
    expect(found.ripgrep).toBe(
      join('/opt', 'carbonide', 'resources', 'app.asar.unpacked', 'node_modules', '@cursor', 'sdk-linux-x64', 'bin', 'rg')
    )
  })

  it('names the missing platform package', () => {
    expect(() =>
      resolveCursorPlatform({
        platform: 'win32',
        arch: 'arm64',
        resolve: () => {
          throw new Error('not found')
        }
      })
    ).toThrow('@cursor/sdk-win32-arm64')
    expect(() =>
      resolveCursorPlatform({ resolve: (request) => join('/nowhere', request), exists: () => false })
    ).toThrow('are not installed next to Carbonide')
  })
})

describe('@cursor/sdk', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('has the calls the adapter uses', async () => {
    expect(typeof Agent.create).toBe('function')
    expect(typeof Agent.resume).toBe('function')
    expect(typeof Cursor.models.list).toBe('function')
    await expect(Cursor.auth.status({ store: new InMemoryCredentialStore() })).resolves.toEqual({
      status: 'logged-out'
    })
  })

  it.each([
    { option: 'tools', names: SUPERVISED_TOOLS },
    { option: 'disallowedTools', names: SUPERVISED_EXCLUDED_TOOLS }
  ])('knows every tool name that Supervised passes in $option', async ({ option, names }) => {
    // With any key, the SDK looks up the model online before it checks the tool names. The empty
    // `apiKey` skips that lookup, and the bad key here fails the test if the SDK reads it anyway.
    vi.stubEnv('CURSOR_API_KEY', 'not-a-key')
    // The SDK names only the unknown tools.
    await expect(
      Agent.create({
        apiKey: '',
        model: { id: 'default' },
        local: { cwd: root, settingSources: [] },
        [option]: [...names, 'not-a-tool']
      })
    ).rejects.toThrow(`Unknown tool name(s) in \`${option}\`: not-a-tool.`)
  })
})
