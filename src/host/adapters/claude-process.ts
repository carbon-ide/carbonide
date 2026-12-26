import { spawn } from 'node:child_process'
import type { Options, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'

/** The SDK ends Claude's input on close and sends SIGTERM 2 seconds later. This is when SIGKILL follows. */
const KILL_AFTER_MS = 4000
/** How long the exit may take to arrive after SIGKILL. */
const EXIT_WAIT_MS = 1000
const MAX_STDERR = 2000

export type ClaudeProcess = {
  /** Makes the SDK start Claude through this object, because the SDK does not report when the process is gone. */
  options: Pick<Options, 'spawnClaudeCodeProcess' | 'settingsDelivery'>
  /** Waits for the exit after the query was closed, and kills a process that does not exit in time. */
  waitForExit: () => Promise<void>
  /** The end of what Claude wrote to its error output. */
  errorOutput: () => string
}

export function claudeProcess(killAfterMs = KILL_AFTER_MS): ClaudeProcess {
  let kill = (): void => undefined
  let exited: Promise<void> = Promise.resolve()
  let stderr = ''

  function start({ command, args, cwd, env, signal }: SpawnOptions): SpawnedProcess {
    const child = spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    kill = () => void child.kill('SIGKILL')
    exited = new Promise((resolve) => {
      child.once('exit', () => resolve())
      child.on('error', () => {
        // Without a pid the process never started. Any other error says nothing about its end.
        if (child.pid === undefined) {
          resolve()
        }
      })
    })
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
    waitForExit: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const killed = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          kill()
          timer = setTimeout(resolve, EXIT_WAIT_MS)
        }, killAfterMs)
      })
      await Promise.race([exited, killed])
      clearTimeout(timer)
    },
    errorOutput: () => stderr.trim()
  }
}
