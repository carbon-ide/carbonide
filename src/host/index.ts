import { HOST_MESSAGE } from '../shared/ipc'
import { onAgentProcesses } from './adapters/agent-process'
import { endProcesses, HOST_TAG, startOf, type ProcessRoot } from './process-tree'
import { createHostRuntime, type HostPort } from './runtime'
import { SHUTDOWN_CANCEL_MS, SHUTDOWN_END_MS } from './stop-times'

const runsDir = process.env.CARBONIDE_AGENT_RUNS_DIR
const runtime = createHostRuntime(runsDir ? { runsDir } : {})
const hostTag = process.env[HOST_TAG]
const self: ProcessRoot = { pid: process.pid, startedAt: Date.now() - process.uptime() * 1000 }

let agents: ProcessRoot[] = []

/** The main process ends these if this host crashes or hangs. */
function reportProcesses(): void {
  process.parentPort?.postMessage({ type: HOST_MESSAGE.processes, host: self, agents })
}

/** Ends the agents, and then everything else below this process, such as a command that the Cursor SDK started. */
async function shutDown(): Promise<void> {
  const deadline = Date.now() + SHUTDOWN_CANCEL_MS + SHUTDOWN_END_MS
  await runtime.stop().catch(() => undefined)
  const left = await endProcesses(
    { roots: [self], tags: hostTag ? [`${HOST_TAG}=${hostTag}`] : [] },
    deadline - Date.now()
  )
  // A normal exit also lets the Claude SDK end any process it still has. A signal would not.
  // With any code but 0 the main process looks for processes that are left.
  process.exit(left === 'gone' ? 0 : 1)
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
