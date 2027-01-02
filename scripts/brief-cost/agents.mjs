// Makes the adapters of the app with a meter next to each.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClaudeMeter, createCodexMeter, createCursorMeter } from './usage.mjs'

export const AGENTS = ['claude', 'codex', 'cursor']

/**
 * The environment without the keys that are billed by the token, so Claude and Codex use the plan that is signed in. What
 * a surrounding Claude Code session sets is for that session only. Cursor keeps its key, because that belongs to a plan.
 */
export function planEnvironment(app, env) {
  const keys = new Set([...app.VENDOR_ENV_KEYS.claude, ...app.VENDOR_ENV_KEYS.codex])
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !keys.has(name.toUpperCase()) && !/^(?:CLAUDECODE$|CLAUDE_CODE_|CLAUDE_AGENT_)/i.test(name))
  )
}

export function createAgent(provider, app, { folder, env = process.env, claude = {} }) {
  const planEnv = planEnvironment(app, env)
  if (provider === 'claude') {
    const meter = createClaudeMeter()
    const { loadSdk = app.loadClaudeSdk, ...rest } = claude
    return { meter, adapter: app.createClaudeAdapter({ env: planEnv, ...rest, loadSdk: async () => meter.wrap(await loadSdk()) }) }
  }
  if (provider === 'codex') {
    const log = join(folder, 'codex-usage.jsonl')
    const tee = fileURLToPath(new URL('codex-tee.mjs', import.meta.url))
    return {
      meter: createCodexMeter(log),
      adapter: app.createCodexAdapter({ env: planEnv, command: process.execPath, args: [tee, log, 'codex', 'app-server'] })
    }
  }
  const meter = createCursorMeter()
  return { meter, adapter: app.createCursorAdapter({ env: planEnv, load: async () => meter.wrap(await app.loadCursorSdk()) }) }
}

/** Why the agent cannot be measured, or null. It never signs in. */
export async function refusalOf(adapter) {
  const login = adapter.login ? await adapter.login() : (await adapter.probe()).login
  if (login.state !== 'ready') {
    return `${login.state}: ${login.hint ?? 'not signed in'}`
  }
  // Codex keeps a key that it was signed in with, also when the environment has none.
  return login.plan === false ? 'no plan: Codex is not signed in with ChatGPT, so each token could be billed' : null
}
