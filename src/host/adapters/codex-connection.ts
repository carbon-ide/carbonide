import type { ChildProcess } from 'node:child_process'
import { taskkill } from '../process-tree'
import { CODEX_EXIT_GRACE_MS, EXIT_WAIT_MS, TERM_GRACE_MS } from '../stop-times'
import { startAgentProcess, type AgentProcess } from './agent-process'
import {
  envForVendor,
  isBlockedCommand,
  isMissingCommand,
  missingHint,
  resolveVendorCommand,
  windowsShimCommand
} from './login'

const REQUEST_TIMEOUT_MS = 30_000
const METHOD_NOT_FOUND = -32601

export type CodexLaunch = {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
}

export type RpcId = string | number

export type CodexHandlers = {
  onNotification: (method: string, params: unknown) => void
  /** Codex waits on this request until respond or refuse is called with its id. */
  onRequest: (id: RpcId, method: string, params: unknown) => void
  onExit: () => void
}

export type CodexConnection = {
  /**
   * `onResult` runs before any later message is handled. Code after an await runs only once every message
   * that arrived together with the reply has been handled.
   */
  request: <Result>(method: string, params?: unknown, onResult?: (result: Result) => void) => Promise<Result>
  respond: (id: RpcId, result: unknown) => void
  refuse: (id: RpcId, message: string) => void
  close: () => void
  /**
   * Resolves once Codex, everything it started, and every process holding the output are gone and can no longer
   * change a file or a thread. This can take longer than the signals: a process they do not reach may outlive them.
   */
  exited: Promise<void>
  /** Closes the connection and waits a limited time for `exited`. Returns whether it happened. */
  closeAndWait: () => Promise<boolean>
}

export class CodexMissingError extends Error {
  constructor(
    message: string,
    /** The system refused to start Codex, so it can be installed all the same. */
    readonly blocked: boolean
  ) {
    super(message)
  }
}

export class CodexRpcError extends Error {
  constructor(
    message: string,
    readonly code: number | null
  ) {
    super(message)
  }

  get unsupported(): boolean {
    return this.code === METHOD_NOT_FOUND
  }
}

/** The request went out, but no answer came. Codex may have acted on it. */
export class CodexNoAnswerError extends Error {}

type RpcMessage = {
  id?: RpcId
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string }
}

function spawnCodex(launch: CodexLaunch, cwd: string | undefined): AgentProcess {
  const env = envForVendor('codex', launch.env)
  delete env.ELECTRON_RUN_AS_NODE
  const resolved = resolveVendorCommand(launch.command, env)
  const windowsShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)
  return startAgentProcess(
    windowsShim ? (env.ComSpec ?? 'cmd.exe') : resolved,
    windowsShim ? ['/d', '/s', '/c', windowsShimCommand(resolved, launch.args)] : launch.args,
    { cwd, env, stdio: ['pipe', 'pipe', 'inherit'], windowsVerbatimArguments: windowsShim }
  )
}

/**
 * On Windows a signal ends only the npm shim and leaves the Codex process below it running.
 * taskkill ends the whole tree, but only while the shim is still there to find it by. So the shim gets no signal when
 * taskkill fails, and `end` of the agent process, which follows, can still find the tree.
 */
export function endProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' || child.pid === undefined) {
    child.kill(signal)
    return
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return
  }
  taskkill(child.pid)
}

/**
 * Starts `codex app-server` and finishes the initialize handshake. Traffic is one JSON message per line on stdio.
 * With a `cwd` Codex works in a run's folder, so a failed start is reported only once the process is gone.
 */
export async function connectCodex(
  launch: CodexLaunch,
  handlers: CodexHandlers,
  options: { cwd?: string; signal?: AbortSignal } = {}
): Promise<CodexConnection> {
  options.signal?.throwIfAborted()
  const agent = spawnCodex(launch, options.cwd)
  const { child } = agent
  const outputEnded = new Promise<void>((resolve) => {
    child.once('close', () => resolve())
    child.once('error', () => {
      if (child.pid === undefined) {
        resolve()
      }
    })
  })
  const processExited = Promise.all([outputEnded, agent.gone]).then(() => undefined)
  let markSignalsSent = (): void => undefined
  const signalsSent = new Promise<void>((resolve) => {
    markSignalsSent = resolve
  })
  const pending = new Map<RpcId, { resolve: (result: unknown) => void; reject: (error: Error) => void }>()
  let nextId = 1
  let buffer = ''
  let closed = false

  function write(message: RpcMessage): void {
    if (!closed) {
      child.stdin?.write(`${JSON.stringify(message)}\n`)
    }
  }

  function rejectPending(error: Error): void {
    for (const waiter of pending.values()) {
      waiter.reject(error)
    }
    pending.clear()
  }

  function close(): void {
    if (closed) {
      return
    }
    closed = true
    options.signal?.removeEventListener('abort', close)
    rejectPending(new CodexNoAnswerError('Codex was stopped.'))
    // The app-server exits when its input ends. The signals are for one that does not.
    void agent.remember().then(() => child.stdin?.end())
    const timers = [
      setTimeout(() => endProcess(child, 'SIGTERM'), CODEX_EXIT_GRACE_MS),
      setTimeout(() => {
        agent.end()
        markSignalsSent()
      }, CODEX_EXIT_GRACE_MS * 2)
    ]
    timers.forEach((timer) => timer.unref?.())
    child.once('close', () => {
      timers.forEach((timer) => clearTimeout(timer))
      // Codex is gone, but something it started can still run, and the wait for that has a limit too.
      markSignalsSent()
    })
  }

  async function closeAndWait(): Promise<boolean> {
    close()
    let timer: ReturnType<typeof setTimeout> | undefined
    // The wait starts at the last signal to Codex, or at its exit, when what it left gets SIGTERM and then SIGKILL.
    // A timer of its own could end first when a busy computer delays both.
    const timedOut = signalsSent.then(
      () =>
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), TERM_GRACE_MS + EXIT_WAIT_MS)
        })
    )
    const gone = await Promise.race([processExited.then(() => true), timedOut])
    clearTimeout(timer)
    return gone
  }

  function exited(error: Error): void {
    if (closed) {
      return
    }
    closed = true
    // close sends no signals after this, so nothing has to wait for them.
    markSignalsSent()
    options.signal?.removeEventListener('abort', close)
    rejectPending(error)
    handlers.onExit()
  }

  function receive(message: RpcMessage): void {
    if (message.method !== undefined) {
      if (message.id === undefined) {
        handlers.onNotification(message.method, message.params)
      } else {
        handlers.onRequest(message.id, message.method, message.params)
      }
      return
    }
    const waiter = message.id === undefined ? undefined : pending.get(message.id)
    if (!waiter || message.id === undefined) {
      return
    }
    pending.delete(message.id)
    if (message.error) {
      waiter.reject(
        new CodexRpcError(message.error.message ?? 'Codex rejected the request.', message.error.code ?? null)
      )
    } else {
      waiter.resolve(message.result)
    }
  }

  function request<Result>(
    method: string,
    params: unknown = {},
    onResult?: (result: Result) => void
  ): Promise<Result> {
    return new Promise<Result>((resolve, reject) => {
      if (closed) {
        reject(new Error('Codex is not running.'))
        return
      }
      const id = nextId
      nextId += 1
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new CodexNoAnswerError(`Codex did not answer ${method} in time.`))
      }, REQUEST_TIMEOUT_MS)
      pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer)
          onResult?.(result as Result)
          resolve(result as Result)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        }
      })
      write({ id, method, params })
    })
  }

  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (closed) {
        return
      }
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message && typeof message === 'object') {
        receive(message as RpcMessage)
      }
    }
  })
  child.stdin?.on('error', () => {
    // The exit handler reports the failure.
  })
  child.on('error', (error: NodeJS.ErrnoException) => {
    exited(
      isMissingCommand(error)
        ? new CodexMissingError(missingHint('codex', isBlockedCommand(error)), isBlockedCommand(error))
        : new Error('Codex could not be started.')
    )
  })
  child.on('close', () => exited(new CodexNoAnswerError('Codex stopped before it answered.')))
  options.signal?.addEventListener('abort', close, { once: true })

  try {
    await request('initialize', {
      clientInfo: { name: 'carbonide', title: 'Carbonide', version: '0.1.0' },
      capabilities: { experimentalApi: true }
    })
  } catch (error) {
    // The caller reports the failure as the end of the session, so the process must be gone by then.
    await closeAndWait()
    if (options.cwd !== undefined) {
      await processExited
    }
    throw error
  }
  write({ method: 'initialized' })

  return {
    request,
    respond: (id, result) => write({ id, result }),
    refuse: (id, message) => write({ id, error: { code: METHOD_NOT_FOUND, message } }),
    close,
    exited: processExited,
    closeAndWait
  }
}
