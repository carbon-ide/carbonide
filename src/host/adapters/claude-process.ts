import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Options, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { CLAUDE_KILL_AFTER_MS } from '../stop-times'
import { startAgentProcess, type AgentProcess } from './agent-process'

const MAX_STDERR = 2000

export type ClaudeProcess = {
  /** Makes the SDK start Claude through this object, because the SDK does not report when the process is gone. */
  options: Pick<Options, 'spawnClaudeCodeProcess' | 'settingsDelivery'>
  /**
   * Calls `close`, which must close the query, once it is known what Claude has started. Then waits until all of that
   * and Claude are gone, and kills them if they do not end in time. It never gives up, because the session would then
   * count as ended while Claude can still write.
   */
  closeAndWait: (close: () => void) => Promise<void>
  /** The end of what Claude wrote to its error output. */
  errorOutput: () => string
}

export function claudeProcess(killAfterMs = CLAUDE_KILL_AFTER_MS): ClaudeProcess {
  let agent: AgentProcess | null = null
  let stderr = ''

  function start({ command, args, cwd, env, signal }: SpawnOptions): SpawnedProcess {
    agent = startAgentProcess(command, args, {
      cwd,
      env,
      signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const child = agent.child as ChildProcessWithoutNullStreams
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR)
    })
    child.stderr.on('error', () => undefined)
    return child
  }

  return {
    // The SDK warns when a custom start comes without a chosen delivery. This is its default.
    options: { spawnClaudeCodeProcess: start, settingsDelivery: 'argv' },
    closeAndWait: async (close) => {
      if (!agent) {
        close()
        return
      }
      const timer = setTimeout(agent.end, killAfterMs)
      await agent.remember()
      close()
      await agent.gone
      clearTimeout(timer)
    },
    errorOutput: () => stderr.trim()
  }
}
