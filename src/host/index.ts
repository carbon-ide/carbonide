import { writeSync } from 'node:fs'
import { basename } from 'node:path'
import { HOST_MESSAGE } from '../shared/ipc'
import { MAP_LOG } from '../shared/map-log'
import { agentLeftovers, onAgentProcesses } from './adapters/agent-process'
import { plainLine } from './load-log'
import { createMapThread } from './map-client'
import { HOST_TAG, processTree, startOf, type ProcessRoot } from './process-tree'
import { createHostRuntime, type HostPort } from './runtime'
import { LEFT_REPORT_MS, SHUTDOWN_CANCEL_MS, SHUTDOWN_END_MS } from './stop-times'

const runsDir = process.env.CARBONIDE_AGENT_RUNS_DIR
/** Written at once, so the lines are also there when this process ends. The main process shows it. */
function log(line: string): void {
  try {
    writeSync(process.stdout.fd, `${line}\n`)
  } catch {
    // Without a reader the line has nowhere to go.
  }
}

const mapsDir = process.env.CARBONIDE_MAPS_DIR
const mapsVersion = process.env.CARBONIDE_MAPS_VERSION
/** The projects whose map could not be saved. The reason is written once, and not after each change of a file. */
const unsaved = new Set<string>()
const mapThread = process.env.CARBONIDE_MAP_THREAD
const mapWork = mapThread
  ? createMapThread({
      path: mapThread,
      maps: mapsDir && mapsVersion ? { folder: mapsDir, version: mapsVersion } : null,
      onUnsaved: (root, reason) => {
        if (!unsaved.has(root)) {
          unsaved.add(root)
          const line = `${MAP_LOG} The map of ${basename(root)} could not be saved, so the next open parses the code again: ${reason}`
          log(plainLine(line))
        }
      },
      onFailure: (reason) => log(plainLine(`${MAP_LOG} ${reason} The next change reads the code again.`))
    })
  : undefined

const runtime = createHostRuntime({ ...(runsDir ? { runsDir } : {}), log, mapWork })
const hostTag = process.env[HOST_TAG]
const self: ProcessRoot = { pid: process.pid, startedAt: Date.now() - process.uptime() * 1000 }

let agents: ProcessRoot[] = []
/** What this host could not end before its exit. */
let left: ProcessRoot[] = []

/**
 * The main process ends these if this host crashes, hangs or cannot end them itself. What an agent left behind is in
 * every report, because once that agent is gone the main process cannot connect it to anything.
 */
function reportProcesses(): void {
  const isAgent = ({ pid, started }: ProcessRoot): boolean =>
    agents.some((agent) => agent.pid === pid && agent.started === started)
  const leftovers = agentLeftovers().filter((root) => !isAgent(root))
  process.parentPort?.postMessage({
    type: HOST_MESSAGE.processes,
    host: self,
    agents: [...agents, ...leftovers, ...left]
  })
}

/** Ends the agents, and then everything else below this process, such as a command that the Cursor SDK started. */
async function shutDown(): Promise<void> {
  const deadline = Date.now() + SHUTDOWN_CANCEL_MS + SHUTDOWN_END_MS
  await runtime.stop().catch(() => undefined)
  const leftByAgents = agentLeftovers()
  const tree = processTree(() => ({
    roots: [self, ...leftByAgents],
    tags: hostTag ? [`${HOST_TAG}=${hostTag}`] : []
  }))
  // Waiting for a process that refuses SIGKILL would use up the time that the report needs on a busy computer.
  const result = await tree.end(Math.max(0, deadline - Date.now()), { giveUp: true })
  if (result !== 'gone') {
    // Once the parents are gone, the main process cannot find these by itself. One that has ended by now does no harm,
    // because each is only taken with its start.
    left = [...leftByAgents, ...tree.left()]
    reportProcesses()
    await new Promise((resolve) => setTimeout(resolve, LEFT_REPORT_MS))
  }
  // A normal exit also lets the Claude SDK end any process it still has. A signal would not.
  // With any code but 0 the main process looks for processes that are left.
  process.exit(result === 'gone' ? 0 : 1)
}

onAgentProcesses((roots) => {
  agents = roots
  reportProcesses()
})

process.parentPort?.on('message', (event) => {
  if (event.data?.type === HOST_MESSAGE.shutdown) {
    void shutDown()
    return
  }
  const [nextPort] = event.ports
  if (nextPort) {
    runtime.attachPort(nextPort as HostPort)
  }
})

reportProcesses()
void startOf(self.pid).then((started) => {
  self.started = started
  reportProcesses()
})
