import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { AGENT_TAG, LONGEST_LIST_MS, processTree, startOf, type ProcessRoot, type ProcessTree } from '../process-tree'

const END_ROUND_MS = 5000
const EXIT_EVENT_MS = 500
/** How often a wait for the end of all agents checks whether going on is of any use. */
const REFUSED_CHECK_MS = 50
/** Shorter than the wait for SIGKILL of every agent, so SIGTERM still comes first. */
const REMEMBER_WAIT_MS = 1000

export type AgentProcess = {
  child: ChildProcess
  /** Resolves once the process and everything it started are gone. It stays open for as long as one still runs. */
  gone: Promise<void>
  /**
   * Remembers what the process has started so far. Tell the process to stop only once this resolves, because what it
   * started can no longer be connected to it afterwards. A slow list holds this up for a moment at most.
   */
  remember: () => Promise<void>
  /** Kills the process and everything it started, without SIGTERM first. Goes on until they are gone. */
  end: () => void
}

export type StartProcess = (command: string, args: string[], options: SpawnOptions) => ChildProcess

/** The agent processes that are not known to be gone, with their roots. */
const running = new Map<AgentProcess, ProcessRoot>()
/** The process tree of each of them, which knows what it last saw of the agent. */
const trees = new Map<AgentProcess, ProcessTree>()
const listeners = new Set<(roots: ProcessRoot[]) => void>()

function changed(): void {
  const roots = [...running.values()].map((root) => ({ ...root }))
  for (const listener of listeners) {
    listener(roots)
  }
}

/**
 * Reports the agent processes each time one starts, ends or is gone, or its start is read from the process list. The
 * main process needs them if this host crashes.
 */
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
    return { child, gone: Promise.resolve(), remember: () => Promise.resolve(), end: () => undefined }
  }

  const root: ProcessRoot = { pid: child.pid, startedAt }
  // Only this process holds the child, so the root that is reported to the main process does not say so.
  const tree = processTree(() => ({ roots: [{ ...root, held: true }], tags: [`${AGENT_TAG}=${tag}`] }))
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      root.ended = true
      root.oursUntil = Date.now()
      // Another process can get the number from now on, also while something below the root still runs.
      changed()
      resolve()
    })
  })
  let ending = false

  async function untilGone(): Promise<void> {
    await exited
    // What it started can still write files. Without a process list, its own end is all that can be known.
    // Each round has more time, for a computer that is slow to list its processes.
    let round = END_ROUND_MS
    while ((await tree.end(round, { callsAgain: true })) === 'running') {
      round = Math.min(round * 2, LONGEST_LIST_MS)
    }
    running.delete(agent)
    trees.delete(agent)
    changed()
  }

  async function killUntilExit(): Promise<void> {
    while (!root.ended) {
      if ((await tree.end(END_ROUND_MS, { force: true })) !== 'running') {
        // The exit is reported a moment after the process is gone.
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, EXIT_EVENT_MS))])
      }
    }
  }

  const agent: AgentProcess = {
    child,
    gone: untilGone(),
    remember: async () => {
      // On Windows the list takes about a second. A process there keeps the number of its parent, which finds it only
      // while every process between it and the agent still runs. One that lost such a parent is not found.
      if (process.platform === 'win32') {
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const waited = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, REMEMBER_WAIT_MS)
      })
      await Promise.race([tree.remember(), waited])
      clearTimeout(timer)
    },
    end: () => {
      if (!ending) {
        ending = true
        void killUntilExit()
      }
    }
  }
  running.set(agent, root)
  trees.set(agent, tree)
  changed()
  void startOf(root.pid).then((started) => {
    // Until the exit is reported, no other process can have the number.
    if (started !== undefined && !root.ended) {
      root.started = started
      changed()
    }
  })
  return agent
}

/** What the agents left behind, also where nothing but their own process trees can still connect it to them. */
export function agentLeftovers(): ProcessRoot[] {
  return [...trees.values()].flatMap((tree) => tree.left())
}

/**
 * Kills every agent process that is left. Returns false if one still runs when the time is over, or as soon as only
 * processes that refused SIGKILL are left, because more time would end none of them.
 */
export async function endAgentProcesses(timeoutMs: number): Promise<boolean> {
  const left = [...running.keys()]
  left.forEach((agent) => agent.end())
  let timer: ReturnType<typeof setTimeout> | undefined
  let check: ReturnType<typeof setInterval> | undefined
  const ended = await Promise.race([
    Promise.all(left.map(({ gone }) => gone)).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
      check = setInterval(() => {
        const still = left.flatMap((agent) => trees.get(agent) ?? [])
        if (still.length > 0 && still.every((tree) => tree.onlyRefused())) {
          resolve(false)
        }
      }, REFUSED_CHECK_MS)
    })
  ])
  clearTimeout(timer)
  clearInterval(check)
  return ended
}
