import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, isAbsolute, join } from 'node:path'
import { resolveVendorCommand } from './login'

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk'

export type ClaudeBinary = {
  path: string
  /** `sdk` is the binary the Agent SDK ships and finds by itself. `path` is the user's own install. */
  source: 'sdk' | 'path'
}

/** Finds the binary the Agent SDK would run, or null when its platform package is not installed. */
export function resolveSdkBinary(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  try {
    const fromSdk = createRequire(createRequire(import.meta.url).resolve(SDK_PACKAGE))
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

/** The SDK's own binary is the main path. The user's install is used only when that one is missing. */
export function resolveClaudeBinary(env: NodeJS.ProcessEnv): ClaudeBinary | null {
  const bundled = resolveSdkBinary()
  if (bundled) {
    return { path: bundled, source: 'sdk' }
  }
  const installed = findClaudeOnPath(env)
  return installed ? { path: installed, source: 'path' } : null
}
