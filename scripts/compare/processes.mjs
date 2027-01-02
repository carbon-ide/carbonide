// What the processes of an editor use. The system says it, so it is the same for each editor.
import { execFileSync } from 'node:child_process'
import { wait } from '../perf-host.mjs'

/** Below this share of one processor, an editor counts as idle. */
const IDLE = 0.1
const LOOK_MS = 2000
const QUIET_LOOKS = 3
const UNITS = { B: 1 / 1024 ** 2, K: 1 / 1024, M: 1, G: 1024, T: 1024 ** 2 }

const output = (program, args) => execFileSync(program, args, { encoding: 'utf8', maxBuffer: 64 * 1024 ** 2 })

/** `1:02.50`, which is `1:02,50` in some languages, or `1:02:03` and `1-02:03:04` of other systems, in seconds. */
function secondsOf(time) {
  const [clock, days = '0'] = time.replace(',', '.').split('-').reverse()
  return clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86_400
}

/** The output of `ps -axo pid=,ppid=,time=,command=`. */
export function parseProcesses(text) {
  return text.split('\n').flatMap((line) => {
    const [, pid, parent, time, command] = /^\s*(\d+)\s+(\d+)\s+([\d:.,-]+)\s+(.*)$/.exec(line) ?? []
    return pid ? [{ pid: Number(pid), parent: Number(parent), cpu: secondsOf(time), command }] : []
  })
}

/** The output of `top -l 1 -stats pid,mem`, as megabytes by process. It is the memory that the Activity Monitor shows. */
export function parseMemory(text) {
  return new Map(
    text.split('\n').flatMap((line) => {
      const [, pid, size, unit] = /^\s*(\d+)\*?\s+([\d.]+)([BKMGT])[+-]?\s*$/.exec(line) ?? []
      return pid ? [[Number(pid), Number(size) * UNITS[unit]]] : []
    })
  )
}

const isInside = (command, app) => command.startsWith(`${app}/`)

/**
 * All processes of an app: the one that was started, all below it, and the ones that left it but still run from its folder
 * or with its profile.
 */
export function processesOf(all, { pid, app, profile }) {
  const found = new Set(all.filter((row) => row.pid === pid || isInside(row.command, app) || row.command.includes(profile)).map((row) => row.pid))
  for (let size = -1; size !== found.size; ) {
    size = found.size
    all.filter(({ parent }) => found.has(parent)).forEach((row) => found.add(row.pid))
  }
  return all.filter((row) => found.has(row.pid))
}

export const listProcesses = () => parseProcesses(output('ps', ['-axo', 'pid=,ppid=,time=,command=']))

export const isRunning = (app, all = listProcesses()) => all.some(({ command }) => isInside(command, app))

/** Waits until the processes of an app do nothing for a while. Says whether that happened. */
export async function untilIdle(of, { limitMs, list = listProcesses, sleep = wait }) {
  const cpuOf = () => new Map(processesOf(list(), of).map(({ pid, cpu }) => [pid, cpu]))
  let before = cpuOf()
  let quiet = 0
  for (let waited = 0; waited < limitMs; waited += LOOK_MS) {
    await sleep(LOOK_MS)
    const now = cpuOf()
    const used = [...now].reduce((sum, [pid, cpu]) => sum + cpu - (before.get(pid) ?? 0), 0)
    before = now
    quiet = used < (IDLE * LOOK_MS) / 1000 ? quiet + 1 : 0
    if (quiet === QUIET_LOOKS) {
      return true
    }
  }
  return false
}

/** The memory of all processes of an app, in megabytes. */
export function memoryOf(of) {
  const memory = parseMemory(output('top', ['-l', '1', '-stats', 'pid,mem']))
  const known = processesOf(listProcesses(), of).flatMap(({ pid }) => memory.get(pid) ?? [])
  return known.length === 0 ? null : Math.round(known.reduce((sum, size) => sum + size, 0))
}
