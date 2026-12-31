import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AgentOptions, Run, SDKAgent, SDKModel } from '@cursor/sdk'
import { readyAgent } from '../agent-folder'

export type CursorRun = Pick<Run, 'stream' | 'wait' | 'cancel' | 'steer'>

export type CursorAgent = Pick<SDKAgent, 'agentId' | typeof Symbol.asyncDispose> & {
  send: (...args: Parameters<SDKAgent['send']>) => Promise<CursorRun>
}

/** What the SDK can do for a local agent. The adapter reports these as its capabilities. */
export type CursorSdkFeatures = {
  autoReview: boolean
  steer: boolean
  rewind: boolean
  attachments: boolean
  resume: boolean
  subagents: boolean
  mcpServers: boolean
}

/** The part of `@cursor/sdk` the adapter uses, so tests can replace it. */
export type CursorSdk = {
  createAgent: (options: AgentOptions) => Promise<CursorAgent>
  resumeAgent: (agentId: string, options: AgentOptions) => Promise<CursorAgent>
  listModels: (apiKey: string | undefined) => Promise<SDKModel[]>
  isLoggedIn: () => Promise<boolean>
  /** Opens the sign-in in the browser. The SDK keeps the login itself. */
  signIn?: (signal: AbortSignal) => Promise<void>
}

/** The SDK has no call that returns a local agent to an earlier message, so rewind stays off. */
export const CURSOR_SDK_FEATURES: CursorSdkFeatures = {
  autoReview: true,
  steer: true,
  rewind: false,
  attachments: true,
  resume: true,
  subagents: true,
  mcpServers: true
}

export type CursorPlatform = {
  packageDir: string
  ripgrep: string
}

/**
 * Finds the Cursor binaries for this computer in the installed platform package. They are real
 * files next to the app, never part of the JS bundle, so an asar archive must unpack them.
 */
export function resolveCursorPlatform(
  options: {
    platform?: NodeJS.Platform
    arch?: string
    resolve?: (request: string) => string
    exists?: (path: string) => boolean
  } = {}
): CursorPlatform {
  const platform = options.platform ?? process.platform
  const name = `@cursor/sdk-${platform}-${options.arch ?? process.arch}`
  const missing = `The Cursor binaries (${name}) are not installed next to Carbonide.`
  let manifest: string
  try {
    manifest = (options.resolve ?? resolveBesideSdk)(`${name}/package.json`)
  } catch {
    throw new Error(missing)
  }
  const packageDir = dirname(manifest).replace(`app.asar${sep}`, `app.asar.unpacked${sep}`)
  const ripgrep = join(packageDir, 'bin', platform === 'win32' ? 'rg.exe' : 'rg')
  if (!(options.exists ?? existsSync)(ripgrep)) {
    throw new Error(missing)
  }
  return { packageDir, ripgrep }
}

/** The SDK that the user added in the app. Null when it comes from `node_modules`. */
export function addedCursorSdk(): string | null {
  const agent = readyAgent('cursor')
  return agent && join(agent.root, 'node_modules', '@cursor', 'sdk', 'dist', 'esm', 'index.js')
}

function resolveBesideSdk(request: string): string {
  const sdk = addedCursorSdk() ?? createRequire(import.meta.url).resolve('@cursor/sdk')
  return createRequire(sdk).resolve(request)
}

/** The search program that this module chose. One that the user set in the environment stays. */
let chosenRipgrep: string | undefined

export async function loadCursorSdk(): Promise<CursorSdk> {
  // The SDK reads this variable before it searches for ripgrep itself.
  const set = process.env.CURSOR_RIPGREP_PATH
  if (set === undefined || set === chosenRipgrep) {
    chosenRipgrep = resolveCursorPlatform().ripgrep
    process.env.CURSOR_RIPGREP_PATH = chosenRipgrep
  }
  const added = addedCursorSdk()
  const { Agent, Cursor } = (
    added ? await import(/* @vite-ignore */ pathToFileURL(added).href) : await import('@cursor/sdk')
  ) as typeof import('@cursor/sdk')
  return {
    signIn: async (signal) => {
      await Cursor.auth.login({ signal })
    },
    createAgent: (options) => Agent.create(options),
    resumeAgent: (agentId, options) => Agent.resume(agentId, options),
    listModels: (apiKey) => Cursor.models.list(apiKey ? { apiKey } : {}),
    isLoggedIn: async () => (await Cursor.auth.status()).status === 'logged-in'
  }
}
