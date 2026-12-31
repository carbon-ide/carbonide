import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readyAgent } from '../agent-folder'
import { resolveVendorCommand } from './login'

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk'

export type ClaudeBinary = {
  path: string
  /** `sdk` is the binary the Agent SDK ships and finds by itself. `path` is the user's own install. */
  source: 'sdk' | 'path'
}

/** The SDK that the user added in the app. Null when it comes from `node_modules`. */
function addedClaudeSdk(): string | null {
  const agent = readyAgent('claude')
  return agent && join(agent.root, 'node_modules', SDK_PACKAGE, 'sdk.mjs')
}

/** Loads the SDK that was added in the app, or the one next to the code. It is looked up each time, so no restart is needed. */
export function loadClaudeSdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
  const added = addedClaudeSdk()
  return added ? import(/* @vite-ignore */ pathToFileURL(added).href) : import('@anthropic-ai/claude-agent-sdk')
}

/** Finds the binary the Agent SDK would run, or null when its platform package is not installed. */
export function resolveSdkBinary(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  try {
    const added = addedClaudeSdk()
    const fromSdk = createRequire(added ?? createRequire(import.meta.url).resolve(SDK_PACKAGE))
    const target = `${SDK_PACKAGE}-${platform}-${arch}`
    const packages = platform === 'linux' ? [target, `${target}-musl`] : [target]
    const file = platform === 'win32' ? 'claude.exe' : 'claude'
    for (const name of packages) {
      try {
        const candidate = fromSdk.resolve(`${name}/${file}`)
        if (existsSync(candidate)) {
          return candidate
        }
      } catch {
        // This platform package is not installed. Try the next one.
      }
    }
  } catch {
    // The SDK itself is not installed.
  }
  return null
}

/** Finds the `claude` the user installed. The SDK can only spawn a real executable, not a Windows shim. */
export function findClaudeOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform === 'win32') {
    const found = resolveVendorCommand('claude', { ...env, PATHEXT: '.EXE' }, platform)
    return found === 'claude' ? null : found
  }
  for (const directory of (env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) {
      continue
    }
    const candidate = join(directory, 'claude')
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) {
        return candidate
      }
    } catch {
      // Not in this directory.
    }
  }
  return null
}

/**
 * The SDK's own binary is the main path. The user's install is used when that one is missing, or when the user chose it
 * while adding Claude.
 */
export function resolveClaudeBinary(env: NodeJS.ProcessEnv): ClaudeBinary | null {
  const chosen = readyAgent('claude')?.program
  if (chosen) {
    return { path: chosen, source: 'path' }
  }
  const bundled = resolveSdkBinary()
  if (bundled) {
    return { path: bundled, source: 'sdk' }
  }
  const installed = findClaudeOnPath(env)
  return installed ? { path: installed, source: 'path' } : null
}
