import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterProvider,
  PermissionDecision
} from '../../shared/adapters'
import { HARNESS_CANCEL_GRACE_MS, HARNESS_KILL_GRACE_MS } from '../stop-times'
import { startAgentProcess, type AgentProcess, type StartProcess } from './agent-process'
import type { AdapterSessionContext, AdapterSessionHandle, AgentAdapter } from './types'

export const HARNESS_CHILD_MESSAGE = {
  start: 'carbonide.harness.start',
  cancel: 'carbonide.harness.cancel',
  event: 'carbonide.harness.event',
  permission: 'carbonide.harness.permission',
  question: 'carbonide.harness.question'
} as const

const OUTPUT_GRACE_MS = 1000

export type HarnessChildHandle = {
  pid: number | undefined
  send: (message: unknown) => void
  kill: () => void
  onEvent: (listener: (event: AdapterEvent) => void) => void
  /** Called once the process and everything it started are gone. */
  onExit: (listener: (code: number | null) => void) => void
}

export function attachHarnessChild(agent: AgentProcess): HarnessChildHandle {
  const { child } = agent
  const eventListeners = new Set<(event: AdapterEvent) => void>()
  const exitListeners = new Set<(code: number | null) => void>()
  let buffer = ''
  let finished = false

  function finish(code: number | null): void {
    if (finished) {
      return
    }
    finished = true
    for (const listener of exitListeners) {
      listener(code)
    }
  }

  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) {
        continue
      }
      try {
        const parsed = JSON.parse(trimmed) as { type?: string; event?: AdapterEvent }
        if (parsed.type === HARNESS_CHILD_MESSAGE.event && parsed.event) {
          for (const listener of eventListeners) {
            listener(parsed.event)
          }
        }
      } catch {
        // Ignore a malformed child line. The session fails later if no end event arrives.
      }
    }
  })

  child.stdin?.on('error', () => {
    // The process end handler reports the failed session.
  })
  child.stdout?.on('error', () => {
    // The process end handler reports the failed session.
  })
  const outputEnded = new Promise<number | null>((resolve) => {
    child.once('error', () => {
      if (child.pid === undefined) {
        resolve(null)
      }
    })
    child.once('close', resolve)
    child.once('exit', (code) => {
      // Another process can hold the output open after the harness itself is gone.
      setTimeout(() => resolve(code), OUTPUT_GRACE_MS)
    })
  })
  void Promise.all([outputEnded, agent.gone]).then(([code]) => finish(code))

  return {
    pid: child.pid,
    send: (message) => {
      child.stdin?.write(`${JSON.stringify(message)}\n`)
    },
    kill: () => {
      void agent.remember().then(() => child.kill('SIGTERM'))
      setTimeout(() => {
        if (!finished) {
          agent.end()
        }
      }, HARNESS_KILL_GRACE_MS).unref()
    },
    onEvent: (listener) => {
      eventListeners.add(listener)
    },
    onExit: (listener) => {
      exitListeners.add(listener)
    }
  }
}

export function startHarnessChild(options: {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  spawn?: StartProcess
}): HarnessChildHandle {
  const agent = startAgentProcess(
    options.command,
    options.args,
    {
      cwd: options.cwd,
      env: {
        ...(options.env ?? process.env),
        ELECTRON_RUN_AS_NODE: '1'
      },
      stdio: ['pipe', 'pipe', 'inherit']
    },
    options.spawn
  )
  return attachHarnessChild(agent)
}

function childCommand(): { command: string; env: NodeJS.ProcessEnv } {
  return {
    command: process.execPath,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  }
}

export function createChildAdapter(options: {
  provider: AdapterProvider
  capabilities: AdapterCapabilities
  modulePath: string
  spawn?: StartProcess
}): AgentAdapter {
  async function startInChild(context: AdapterSessionContext): Promise<AdapterSessionHandle> {
    const runtime = childCommand()
    const child = startHarnessChild({
      command: runtime.command,
      args: [options.modulePath],
      cwd: context.cwd,
      env: runtime.env,
      spawn: options.spawn
    })

    // The process can still write files after it reports the end, so the session ends when the process is gone.
    let ended: AdapterEvent | null = null
    let cancelled = false
    child.onEvent((event) => {
      if (ended) {
        return
      }
      if (event.type === 'session.ended') {
        ended = event
        child.kill()
        return
      }
      context.emit(event)
    })
    child.onExit(() => {
      context.emit(
        ended ??
          (cancelled
            ? { type: 'session.ended', sessionId: context.sessionId, reason: 'cancelled' }
            : {
                type: 'session.ended',
                sessionId: context.sessionId,
                reason: 'error',
                error: 'The harness child exited before the session finished.'
              })
      )
    })

    child.send({
      type: HARNESS_CHILD_MESSAGE.start,
      sessionId: context.sessionId,
      cwd: context.cwd,
      prompt: context.prompt,
      permissionMode: context.permissionMode,
      model: context.model,
      instructions: context.instructions
    })

    return {
      sessionId: context.sessionId,
      cwd: context.cwd,
      answerPermission: (requestId: string, decision: PermissionDecision, feedback?: string) => {
        child.send({ type: HARNESS_CHILD_MESSAGE.permission, requestId, decision, feedback })
      },
      answerQuestion: (requestId: string, answer: string) => {
        child.send({ type: HARNESS_CHILD_MESSAGE.question, requestId, answer })
      },
      cancel: () => {
        if (cancelled) {
          return
        }
        cancelled = true
        child.send({ type: HARNESS_CHILD_MESSAGE.cancel, sessionId: context.sessionId })
        const timer = setTimeout(() => child.kill(), HARNESS_CANCEL_GRACE_MS)
        child.onExit(() => clearTimeout(timer))
      }
    }
  }

  return {
    provider: options.provider,
    capabilities: () => options.capabilities,
    start: startInChild,
    resume: async (context) => {
      if (!options.capabilities.resume) {
        throw new Error('This adapter cannot resume.')
      }
      return startInChild(context)
    }
  }
}
