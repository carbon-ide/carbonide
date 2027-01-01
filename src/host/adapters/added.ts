import { createRequire } from 'node:module'
import { NOT_ADDED_HINT } from '../../shared/adapters'
import { readyAgent } from '../agent-folder'
import type { AgentAdapter } from './types'

/** The packages that a download leaves out. Codex is only a program, and its adapter sees by itself when it is missing. */
export const AGENT_PACKAGES = {
  claude: '@anthropic-ai/claude-agent-sdk',
  cursor: '@cursor/sdk'
} as const

type PackagedAgent = keyof typeof AGENT_PACKAGES

const NAMES: Record<PackagedAgent, string> = { claude: 'Claude', cursor: 'Cursor' }

/** Whether the user added the agent in the app, or its package is next to the code. */
export function isAgentAdded(provider: PackagedAgent, isInCode = isPackageInCode): boolean {
  return readyAgent(provider) !== null || isInCode(provider)
}

function isPackageInCode(provider: PackagedAgent): boolean {
  try {
    createRequire(import.meta.url).resolve(AGENT_PACKAGES[provider])
    return true
  } catch {
    return false
  }
}

/** Makes the adapter say in plain words that its package is not there, instead of failing with an error of Node. */
export function whenAdded(adapter: AgentAdapter, provider: PackagedAgent, isAdded: (provider: PackagedAgent) => boolean = isAgentAdded): AgentAdapter {
  return {
    ...adapter,
    login: async () => {
      if (!isAdded(provider)) {
        return { provider, state: 'not-added', hint: NOT_ADDED_HINT }
      }
      return adapter.login!()
    },
    prepare: async (options) => {
      if (!isAdded(provider)) {
        throw new Error(`${NAMES[provider]} is not added to Carbonide yet.`)
      }
      await adapter.prepare?.(options)
    }
  }
}
