import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { AGENT_TAG, processTree, type ProcessRoot } from '../process-tree'

const END_ROUND_MS = 5000
const EXIT_EVENT_MS = 500

export type AgentProcess = {
  child: ChildProcess
  /** Resolves once the process and everything it started are gone. It stays open for as long as one still runs. */
  gone: Promise<void>
  /** Remembers what the process has started so far. Call it before the process can end. */
  remember: () => void
  /** Kills the process and everything it started. Goes on until they are gone. */
  end: () => void
}

export type StartProcess = (command: string, args: string[], options: SpawnOptions) => ChildProcess

/** The agent processes that are not known to be gone, with their roots. */
const running = new Map<AgentProcess, ProcessRoot>()
const listeners = new Set<(roots: ProcessRoot[]) => void>()

function changed(): void {
  const roots = [...running.values()].map((root) => ({ ...root }))
  for (const listener of listeners) {
    listener(roots)
  }
}

/** Reports the agent processes each time one starts or is gone. The main process needs them if this host crashes. */
export function onAgentProcesses(listener: (roots: ProcessRoot[]) => void): void {
  listeners.add(listener)
}

/** Starts an agent so that all of its processes can be found and ended. */
export function startAgentProcess(
  command: string,
  args: string[],
  options: SpawnOptions,
  start: StartProcess = spawn
): AgentProcess {
  const tag = randomUUID()
  const startedAt = Date.now()
  const child = start(command, args, {
    ...options,
    env: { ...(options.env ?? process.env), [AGENT_TAG]: tag },
    // Its own process group, which still names the processes it leaves behind. On Windows this would open a console.
    detached: process.platform !== 'win32'
  })
  // The caller reports a failed start. An error after the start says nothing about the end of the process.
  child.on('error', () => undefined)
  if (child.pid === undefined) {
    return { child, gone: Promise.resolve(), remember: () => undefined, end: () => undefined }
  }

  const root: ProcessRoot = { pid: child.pid, startedAt }
  const tree = processTree(() => ({ roots: [root], tags: [`${AGENT_TAG}=${tag}`] }))
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      root.ended = true
      resolve()
    })
  })
  let ending = false

  async function untilGone(): Promise<void> {
    await exited
    // What it started can still write files. Without a process list, its own end is all that can be known.
    while ((await tree.end(END_ROUND_MS)) === 'running') {
      // The next round kills them again.
    }
    running.delete(agent)
    changed()
  }

  async function killUntilExit(): Promise<void> {
    while (!root.ended) {
      if ((await tree.end(END_ROUND_MS)) !== 'running') {
        // The exit is reported a moment after the process is gone.
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, EXIT_EVENT_MS))])
      }
    }
  }

  const agent: AgentProcess = {
    child,
    gone: untilGone(),
    remember: () => {
      // On Windows the list takes about a second, and a process there keeps the number of its parent anyway.
      if (process.platform !== 'win32') {
        void tree.remember()
      }
    },
    end: () => {
      if (!ending) {
        ending = true
        void killUntilExit()
      }
    }
  }
  running.set(agent, root)
  changed()
  return agent
}

/** Kills every agent process that is left. Returns false if one still runs when the time is over. */
export async function endAgentProcesses(timeoutMs: number): Promise<boolean> {
  const left = [...running.keys()]
  left.forEach((agent) => agent.end())
  let timer: ReturnType<typeof setTimeout> | undefined
  const ended = await Promise.race([
    Promise.all(left.map(({ gone }) => gone)).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
    })
  ])
  clearTimeout(timer)
  return ended
}
