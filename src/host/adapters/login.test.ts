import { EventEmitter } from 'node:events'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  detectAllVendorLogins,
  detectVendorLogin,
  resolveVendorCommand,
  runVendorCommand,
  runVendorSignIn,
  windowsShimCommand
} from './login'
import type { CommandResult, CommandRunner } from './types'

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }))

vi.mock('node:child_process', async (original) => ({ ...(await original<object>()), spawn }))

function result(partial: Partial<CommandResult>): CommandResult {
  return {
    code: 1,
    stdout: '',
    stderr: '',
    timedOut: false,
    missing: false,
    ...partial
  }
}

describe('runVendorSignIn', () => {
  const signal = (): AbortSignal => new AbortController().signal

  it("runs the vendor's own sign-in with no key of another vendor", async () => {
    const run = vi.fn<CommandRunner>(async () => result({ code: 0 }))
    const env = { PATH: '/bin', OPENAI_API_KEY: 'codex-key' }
    await runVendorSignIn('claude', '/added/claude', { env, signal: signal(), run })
    expect(run).toHaveBeenLastCalledWith('/added/claude', ['auth', 'login'], expect.objectContaining({ env: { PATH: '/bin' } }))
    await runVendorSignIn('codex', '/added/codex', { env, signal: signal(), run })
    expect(run).toHaveBeenLastCalledWith('/added/codex', ['login'], expect.anything())
  })

  it('says what went wrong, without what the program printed', async () => {
    const signIn = (answer: Partial<CommandResult>): Promise<void> =>
      runVendorSignIn('codex', 'codex', { env: {}, signal: signal(), run: async () => result({ stderr: 'code 1234', ...answer }) })
    await expect(signIn({ code: 1 })).rejects.toThrow(/^The sign-in did not work\. Try again\.$/)
    await expect(signIn({ timedOut: true })).rejects.toThrow('not finished in time')
    await expect(signIn({ missing: true })).rejects.toThrow('Install Codex')
  })

  it('ends the program when the user stops waiting', async () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() })
    spawn.mockImplementationOnce(() => child)
    const controller = new AbortController()
    const signingIn = runVendorSignIn('codex', 'codex', { env: {}, signal: controller.signal })
    controller.abort()
    await expect(signingIn).rejects.toThrow()
    expect(child.kill).toHaveBeenCalledOnce()
  })
})

describe('detectVendorLogin', () => {
  it('treats a vendor environment key as a ready login without running a command', async () => {
    const run = vi.fn<CommandRunner>()
    await expect(
      detectVendorLogin('claude', { env: { ANTHROPIC_API_KEY: 'present' }, run })
    ).resolves.toEqual({ provider: 'claude', state: 'ready', hint: null })
    expect(run).not.toHaveBeenCalled()
  })

  it('treats a Claude setup token as a ready login', async () => {
    const run = vi.fn<CommandRunner>()
    await expect(
      detectVendorLogin('claude', { env: { CLAUDE_CODE_OAUTH_TOKEN: 'present' }, run })
    ).resolves.toEqual({ provider: 'claude', state: 'ready', hint: null })
    expect(run).not.toHaveBeenCalled()
  })

  it('asks the vendor status command and never reads a credential file', async () => {
    const run = vi.fn<CommandRunner>(async (command, args) => {
      expect(command).toBe('claude')
      expect(args).toEqual(['auth', 'status'])
      return result({ code: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai"}' })
    })

    await expect(detectVendorLogin('claude', { env: {}, run })).resolves.toEqual({
      provider: 'claude',
      state: 'ready',
      hint: null
    })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('reports a missing Codex login from `codex login status`', async () => {
    const run = vi.fn<CommandRunner>(async (command, args) => {
      expect(command).toBe('codex')
      expect(args).toEqual(['login', 'status'])
      return result({ code: 1, stdout: 'Not logged in' })
    })

    await expect(detectVendorLogin('codex', { env: {}, run })).resolves.toMatchObject({
      provider: 'codex',
      state: 'missing'
    })
  })

  it('reports a failed Codex credential lookup as unavailable', async () => {
    const run = vi.fn<CommandRunner>(async () =>
      result({ code: 1, stderr: 'Error checking login status: permission denied' })
    )

    await expect(detectVendorLogin('codex', { env: {}, run })).resolves.toEqual({
      provider: 'codex',
      state: 'unavailable',
      hint: 'The vendor status check failed. Try again.'
    })
  })

  it('reads Cursor authentication from `agent status --format json`', async () => {
    const run = vi.fn<CommandRunner>(async (command, args) => {
      expect(command).toBe('agent')
      expect(args).toEqual(['status', '--format', 'json'])
      return result({ code: 0, stdout: '{"isAuthenticated":false,"status":"logged_out"}' })
    })

    await expect(detectVendorLogin('cursor', { env: {}, run })).resolves.toMatchObject({
      provider: 'cursor',
      state: 'missing',
      hint: 'Sign in with the Cursor vendor tool, then try again.'
    })
  })

  it('waits for a program that starts slowly', async () => {
    const run = vi.fn<CommandRunner>(async (_command, _args, { timeoutMs }) =>
      timeoutMs < 10_000 ? result({ timedOut: true, code: null }) : result({ stdout: '{"loggedIn":false}' })
    )
    await expect(detectVendorLogin('claude', { env: {}, run })).resolves.toMatchObject({ state: 'missing' })
  })

  it('reports a failed status probe as unavailable instead of a missing login', async () => {
    const run = vi.fn<CommandRunner>(async () => result({ timedOut: true, code: null }))
    await expect(detectVendorLogin('claude', { env: {}, run })).resolves.toEqual({
      provider: 'claude',
      state: 'unavailable',
      hint: 'The vendor status check failed. Try again.'
    })
  })

  it('tells the user to install the vendor tool when the status command is missing', async () => {
    const run = vi.fn<CommandRunner>(async () => result({ missing: true, code: null }))
    await expect(detectVendorLogin('codex', { env: {}, run })).resolves.toMatchObject({
      provider: 'codex',
      state: 'unavailable'
    })
  })

  it.each([
    ['ENOENT', /^Install Codex/],
    ['EACCES', /^Codex is not installed, or Carbonide is not allowed to run it\..*Install Codex/]
  ])('gives the hint for a status command that fails with %s', async (code, hint) => {
    spawn.mockImplementationOnce(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('error', Object.assign(new Error(code), { code })))
      return child
    })
    await expect(detectVendorLogin('codex', { env: {}, run: runVendorCommand })).resolves.toEqual({
      provider: 'codex',
      state: 'unavailable',
      hint: expect.stringMatching(hint)
    })
  })

  it('checks every vendor without scraping a credential store', async () => {
    const commands: string[] = []
    const run: CommandRunner = async (command) => {
      commands.push(command)
      return result({ missing: true, code: null })
    }
    const statuses = await detectAllVendorLogins({ env: {}, run })
    expect(statuses.map((status) => status.provider)).toEqual(['claude', 'codex', 'cursor'])
    expect(commands).toEqual(['claude', 'codex', 'agent'])
  })

  it('does not share one vendor key with another vendor command', async () => {
    const seen: Array<{ command: string; env: NodeJS.ProcessEnv }> = []
    const run: CommandRunner = async (command, _args, options) => {
      seen.push({ command, env: options.env })
      return result({ missing: true, code: null })
    }
    await detectAllVendorLogins({
      env: {
        PATH: '/bin',
        ANTHROPIC_API_KEY: 'claude-key',
        CLAUDE_CODE_OAUTH_TOKEN: 'claude-token',
        CURSOR_API_KEY: ' '
      },
      run
    })
    expect(seen).toEqual([
      { command: 'codex', env: { PATH: '/bin' } },
      { command: 'agent', env: { PATH: '/bin', CURSOR_API_KEY: ' ' } }
    ])
  })

  it('finds a Windows npm shim for a vendor command', () => {
    const directory = mkdtempSync(join(tmpdir(), 'carbonide-login-shim-'))
    const shim = join(directory, 'claude.cmd')
    writeFileSync(shim, '@echo off\n')
    expect(
      resolveVendorCommand('claude', { PATH: directory, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, 'win32')
    ).toBe(shim)
    expect(resolveVendorCommand('claude', { PATH: `"${directory}"`, PATHEXT: '.CMD' }, 'win32')).toBe(shim)
    expect(resolveVendorCommand('claude', { PATH: directory }, 'linux')).toBe('claude')
    expect(windowsShimCommand('C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\claude.cmd', ['auth', 'status'])).toBe(
      '""C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\claude.cmd" "auth" "status""'
    )
  })
})
