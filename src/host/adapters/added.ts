import { createRequire } from 'node:module'
import { NOT_ADDED_HINT } from '../../shared/adapters'
import type { AgentAdapter } from './types'

/** The packages that a download leaves out. Codex is a program of the person, so it has none. */
export const AGENT_PACKAGES = {
  claude: '@anthropic-ai/claude-agent-sdk',
  cursor: '@cursor/sdk'
} as const

type PackagedAgent = keyof typeof AGENT_PACKAGES

const NAMES: Record<PackagedAgent, string> = { claude: 'Claude', cursor: 'Cursor' }

export function isAgentAdded(provider: PackagedAgent): boolean {
  try {
    createRequire(import.meta.url).resolve(AGENT_PACKAGES[provider])
    return true
  } catch {
    return false
  }
}

/** Makes the adapter say in plain words that its package is not there, instead of failing with an error of Node. */
export function whenAdded(adapter: AgentAdapter, provider: PackagedAgent, isAdded = isAgentAdded): AgentAdapter {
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
