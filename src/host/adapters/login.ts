import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  VENDOR_LOGIN_HINTS,
  type AdapterLoginStatus,
  type VendorProvider
} from '../../shared/adapters'
import { taskkill } from '../process-tree'
import type { CommandResult, CommandRunner } from './types'

/** A program that was just added can need several seconds for its first start. It stays below the limit of the host. */
const STATUS_TIMEOUT_MS = 15_000

const VENDOR_STATUS: Record<VendorProvider, { command: string; args: string[] }> = {
  claude: { command: 'claude', args: ['auth', 'status'] },
  codex: { command: 'codex', args: ['login', 'status'] },
  cursor: { command: 'agent', args: ['status', '--format', 'json'] }
}

/** The variables that hold the keys of the agents. */
export const VENDOR_ENV_KEYS: Record<VendorProvider, readonly string[]> = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  cursor: ['CURSOR_API_KEY']
}

export function resolveVendorCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== 'win32' || /[\\/]/.test(command)) {
    return command
  }
  const pathValue = env.PATH ?? env.Path ?? ''
  const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((extension) => extension.trim())
    .filter(Boolean)
  for (const entry of pathValue.split(';')) {
    const directory = entry.trim().replace(/^"(.*)"$/, '$1')
    if (!directory) {
      continue
    }
    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension.toLowerCase()}`)
      const upper = join(directory, `${command}${extension.toUpperCase()}`)
      if (existsSync(candidate)) {
        return candidate
      }
      if (upper !== candidate && existsSync(upper)) {
        return upper
      }
    }
  }
  return command
}

export function windowsShimCommand(resolved: string, args: string[]): string {
  const quoted = [`"${resolved.replace(/"/g, '')}"`, ...args.map((arg) => `"${arg.replace(/"/g, '')}"`)]
  return `"${quoted.join(' ')}"`
}

export function isMissingCommand(error: NodeJS.ErrnoException): boolean {
  return error.code === 'ENOENT' || isBlockedCommand(error)
}

/**
 * Linux reports EACCES for a command that may not run, and also for one that is nowhere when it may not look into one
 * of the PATH folders. Nothing tells the two apart.
 */
export function isBlockedCommand(error: NodeJS.ErrnoException): boolean {
  return error.code === 'EACCES'
}

export function runVendorCommand(
  command: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv; signal?: AbortSignal }
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const { signal } = options
    const resolved = resolveVendorCommand(command, options.env)
    const windowsShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)
    const child = spawn(
      windowsShim ? (options.env.ComSpec ?? 'cmd.exe') : resolved,
      windowsShim
        ? ['/d', '/s', '/c', windowsShimCommand(resolved, args)]
        : args,
      {
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsVerbatimArguments: windowsShim
      }
    )
    let stdout = ''
    let stderr = ''
    let settled = false
    const stop = (): void => {
      if (windowsShim && child.pid !== undefined) {
        // A signal ends only the shim, and leaves the program below it running.
        taskkill(child.pid)
      } else {
        child.kill('SIGTERM')
      }
      finish({ code: null, stdout, stderr, timedOut: true, missing: false })
    }
    const timer = setTimeout(stop, options.timeoutMs)
    signal?.addEventListener('abort', stop, { once: true })

    function finish(result: CommandResult): void {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      resolve(result)
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        code: null,
        stdout,
        stderr,
        timedOut: false,
        missing: isMissingCommand(error),
        blocked: isBlockedCommand(error)
      })
    })
    child.on('close', (code) => {
      finish({ code, stdout, stderr, timedOut: false, missing: false })
    })
  })
}

function envHasLogin(provider: VendorProvider, env: NodeJS.ProcessEnv): boolean {
  return VENDOR_ENV_KEYS[provider].some((key) => {
    const value = env[key]
    return typeof value === 'string' && value.trim().length > 0
  })
}

export function envForVendor(provider: VendorProvider, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const otherKeys = new Set(
    Object.entries(VENDOR_ENV_KEYS)
      .filter(([vendor]) => vendor !== provider)
      .flatMap(([, keys]) => keys)
  )
  return Object.fromEntries(Object.entries(env).filter(([key]) => !otherKeys.has(key.toUpperCase())))
}

function parseClaudeStatus(stdout: string): boolean | null {
  try {
    const parsed = JSON.parse(stdout) as { loggedIn?: unknown }
    return typeof parsed.loggedIn === 'boolean' ? parsed.loggedIn : null
  } catch {
    return null
  }
}

function parseCodexStatus(stdout: string, stderr: string, code: number | null): boolean | null {
  const text = `${stdout}\n${stderr}`.toLowerCase()
  if (text.includes('not logged in')) {
    return false
  }
  if (text.includes('logged in') || text.includes('api key configured')) {
    return true
  }
  return code === 0 ? true : null
}

function parseCursorStatus(stdout: string): boolean | null {
  try {
    const parsed = JSON.parse(stdout) as { isAuthenticated?: unknown }
    return typeof parsed.isAuthenticated === 'boolean' ? parsed.isAuthenticated : null
  } catch {
    return null
  }
}

function interpretStatus(provider: VendorProvider, result: CommandResult): boolean | null {
  if (result.missing || result.timedOut) {
    return null
  }
  if (provider === 'claude') {
    return parseClaudeStatus(result.stdout)
  }
  if (provider === 'codex') {
    return parseCodexStatus(result.stdout, result.stderr, result.code)
  }
  return parseCursorStatus(result.stdout)
}

const VENDOR_INSTALL: Record<VendorProvider, { name: string; install: string }> = {
  claude: { name: 'Claude', install: 'Install Claude and sign in with the vendor tool, then try again.' },
  codex: { name: 'Codex', install: 'Install Codex and run `codex login`, then try again.' },
  cursor: {
    name: 'The Cursor agent CLI',
    install: 'Install the Cursor agent CLI and sign in with the vendor tool, then try again.'
  }
}

/** What to do about a vendor command that did not start. `blocked` means that the system refused to start it. */
export function missingHint(provider: VendorProvider, blocked: boolean): string {
  const { name, install } = VENDOR_INSTALL[provider]
  return blocked
    ? `${name} is not installed, or Carbonide is not allowed to run it. If it is installed, check its permissions. If not: ${install}`
    : install
}

export async function detectVendorLogin(
  provider: VendorProvider,
  options: {
    env?: NodeJS.ProcessEnv
    run?: CommandRunner
    /** Path of the vendor binary to ask, when it is not the one on PATH. */
    command?: string
  } = {}
): Promise<AdapterLoginStatus> {
  const env = options.env ?? process.env
  if (envHasLogin(provider, env)) {
    return { provider, state: 'ready', hint: null }
  }

  const run = options.run ?? runVendorCommand
  const spec = VENDOR_STATUS[provider]
  const result = await run(options.command ?? spec.command, spec.args, {
    timeoutMs: STATUS_TIMEOUT_MS,
    env: envForVendor(provider, env)
  })
  const loggedIn = interpretStatus(provider, result)
  if (loggedIn === true) {
    return { provider, state: 'ready', hint: null }
  }
  if (loggedIn === false) {
    return { provider, state: 'missing', hint: VENDOR_LOGIN_HINTS[provider] }
  }
  if (result.missing) {
    return {
      provider,
      state: 'unavailable',
      hint: missingHint(provider, result.blocked === true)
    }
  }
  return {
    provider,
    state: 'unavailable',
    hint: 'The vendor status check failed. Try again.'
  }
}

/** Long enough to make an account, or to look for a password. */
const SIGN_IN_TIMEOUT_MS = 10 * 60_000

/** Runs the program's own sign-in. It opens the browser and keeps the login itself, so Carbonide never sees it. */
export async function runVendorSignIn(
  provider: 'claude' | 'codex',
  command: string,
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal; run?: CommandRunner }
): Promise<void> {
  const { signal } = options
  signal.throwIfAborted()
  const result = await (options.run ?? runVendorCommand)(command, provider === 'claude' ? ['auth', 'login'] : ['login'], {
    timeoutMs: SIGN_IN_TIMEOUT_MS,
    env: envForVendor(provider, options.env),
    signal
  })
  signal.throwIfAborted()
  if (result.missing) {
    throw new Error(missingHint(provider, result.blocked === true))
  }
  if (result.timedOut) {
    throw new Error('The sign-in was not finished in time. Try again.')
  }
  if (result.code !== 0) {
    // What the program printed can have a one-time code in it, so it is not shown.
    throw new Error('The sign-in did not work. Try again.')
  }
}

export async function detectAllVendorLogins(
  options: {
    env?: NodeJS.ProcessEnv
    run?: CommandRunner
  } = {}
): Promise<AdapterLoginStatus[]> {
  return Promise.all([
    detectVendorLogin('claude', options),
    detectVendorLogin('codex', options),
    detectVendorLogin('cursor', options)
  ])
}
