import type { ProcessMetric } from 'electron'
import { readFileSync } from 'node:fs'

/** Starts each line about the memory. */
const MEMORY_LOG = '[memory]'
/** How often the memory is measured. A warning can come this much later than its cause. */
export const MEASURE_EVERY_MS = 10_000
/** One regular line for this many measurements, which is every 5 minutes. */
export const MEASURES_PER_LINE = 30
/** The window draws the map after it was loaded, so the memory is compared with the second measurement after that. */
const MEASURES_TO_SETTLE = 2
/** How many lines a crash file gets. */
export const KEPT_LINES = 12
export const HIGH_MB = 2048
const MIN_GROWTH_MB = 500
/** Below this part of its limit, the memory went down again. At the limit itself, a warning could come every time. */
const DOWN_AGAIN = 0.9

const KINDS = ['window', 'background process', 'other'] as const
type Kind = (typeof KINDS)[number]

/** The memory of one process in MB. Null when the system does not give it. */
export type ProcessMemory = { kind: Kind; mb: number | null }

const count = (value: number): string => value.toLocaleString('en-US')

/** What Linux says about the memory of a process, in kB. */
function readLinuxMemory(pid: number): number | null {
  try {
    const size = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]
    return size ? Number(size) : null
  } catch {
    // The process has ended.
    return null
  }
}

/**
 * The processes of Carbonide itself. Electron lists only its own ones, so an agent or a program in a terminal is never
 * among them. `hostPid` is the background process while it runs. It is part of the result also when Electron leaves it
 * out, so that its number counts as missing.
 */
export function carbonideMemory(
  metrics: Array<Pick<ProcessMetric, 'pid' | 'type'> & { memory?: Partial<ProcessMetric['memory']> }>,
  hostPid: number | undefined,
  readMemory: (pid: number) => number | null = process.platform === 'linux' ? readLinuxMemory : () => null
): ProcessMemory[] {
  const isListed = metrics.some(({ pid }) => pid === hostPid)
  const all = hostPid === undefined || isListed ? metrics : [...metrics, { pid: hostPid, type: 'Utility' as const }]
  return all.map(({ pid, type, memory }) => {
    const size = memory?.workingSetSize || readMemory(pid)
    const kind = pid === hostPid ? 'background process' : type === 'Tab' ? 'window' : 'other'
    return { kind, mb: size ? size / 1024 : null }
  })
}

type Measured = {
  /** The sum of the known numbers. A kind without one is left out. */
  known: Map<Kind, number>
  /** The kinds with a process whose number is missing. */
  incomplete: Set<Kind>
}

function sumUp(processes: ProcessMemory[]): Measured {
  const known = new Map<Kind, number>()
  const incomplete = new Set<Kind>()
  for (const { kind, mb } of processes) {
    if (mb === null) {
      incomplete.add(kind)
    } else {
      known.set(kind, (known.get(kind) ?? 0) + mb)
    }
  }
  // Rounded here, so that the numbers of a line add up.
  known.forEach((mb, kind) => known.set(kind, Math.round(mb)))
  return { known, incomplete }
}

const total = ({ known }: Measured): number => [...known.values()].reduce((sum, mb) => sum + mb, 0)

/** Both sums have only the kinds that are complete in both, or else a missing number would look like a change. */
function compare(now: Measured, then: Measured): { now: number; then: number } | null {
  const kinds = KINDS.filter((kind) => !now.incomplete.has(kind) && !then.incomplete.has(kind))
  const sum = ({ known }: Measured): number => kinds.reduce((mb, kind) => mb + (known.get(kind) ?? 0), 0)
  const [nowMb, thenMb] = [sum(now), sum(then)]
  return thenMb > 0 ? { now: nowMb, then: thenMb } : null
}

/**
 * Says whether a warning is due. The same one only comes again after the memory went down or doubled once more.
 * `incomplete` has the kinds with a missing number.
 */
function createAlarm(): { isDue: (mb: number, limit: number, incomplete: Set<Kind>) => boolean; reset: () => void } {
  let warned: { mb: number; incomplete: Set<Kind> } | null = null
  return {
    isDue(mb, limit, incomplete) {
      // A number that is missing only since the warning makes the sum lower, but not the memory.
      const isComparable = [...incomplete].every((kind) => warned?.incomplete.has(kind))
      if (isComparable && mb < limit * DOWN_AGAIN) {
        warned = null
      }
      if (mb < limit || (warned && mb < warned.mb * 2)) {
        return false
      }
      warned = { mb, incomplete }
      return true
    },
    reset() {
      warned = null
    }
  }
}

export type MemoryLog = {
  start: () => void
  stop: () => void
  /** A project is being opened, so the memory of the map before says nothing any more. */
  mapOpening: () => void
  /** The window got a complete map. Only the first one after `mapOpening` counts. */
  mapLoaded: () => void
  /** The last lines, for a crash file. */
  lastLines: () => string[]
}

/** Shows the memory of Carbonide in the terminal that it was started from, and warns when it grows a lot. */
export function createMemoryLog(write: (line: string) => void, measure: () => ProcessMemory[]): MemoryLog {
  const lines: string[] = []
  const high = createAlarm()
  const grown = createAlarm()
  let timer: ReturnType<typeof setInterval> | undefined
  /** The measurements since the last regular line, also those that failed. */
  let measures = 0
  let isOpening = false
  /** How many measurements are left until the one that later ones are compared with. */
  let settling = 0
  let loaded: Measured | null = null

  function put(text: string): void {
    const line = `${MEMORY_LOG} ${text}`
    lines.push(line)
    lines.splice(0, lines.length - KEPT_LINES)
    try {
      write(line)
    } catch {
      // Without a terminal the line has nowhere to go, but a crash file can still have it.
    }
  }

  function describeMemory(now: Measured, change: { now: number; then: number } | null): string {
    const parts = KINDS.flatMap((kind) => {
      const mb = now.known.get(kind)
      return mb === undefined ? [] : [`${kind} ${count(mb)}`]
    })
    const text = `${count(total(now))} MB: ${parts.join(', ')}`
    if (!change) {
      return text
    }
    const more = change.now - change.then
    const size = more === 0 ? 'As much as' : `${count(Math.abs(more))} MB ${more > 0 ? 'more' : 'less'} than`
    return `${text}. ${size} after the map was loaded`
  }

  function look(): void {
    measures += 1
    let now: Measured
    try {
      now = sumUp(measure())
    } catch {
      // The next measurement tries again.
      return
    }
    if (now.known.size === 0) {
      return
    }
    if (settling > 0) {
      settling -= 1
      if (settling === 0) {
        loaded = now
      }
    }
    const change = loaded && compare(now, loaded)
    const text = describeMemory(now, change)
    if (high.isDue(total(now), HIGH_MB, now.incomplete)) {
      put(`Warning: Carbonide uses more than 2 GB of memory. ${text}`)
    }
    const grownMb = change && Math.max(change.then * 2, change.then + MIN_GROWTH_MB)
    if (change && grownMb && grown.isDue(change.now, grownMb, now.incomplete)) {
      put(`Warning: Carbonide uses at least twice as much memory as after the map was loaded. ${text}`)
    }
    // After a failed measurement the line is still due.
    if (measures >= MEASURES_PER_LINE) {
      measures = 0
      put(text)
    }
  }

  return {
    start() {
      timer ??= setInterval(look, MEASURE_EVERY_MS)
    },
    stop() {
      clearInterval(timer)
      timer = undefined
    },
    mapOpening() {
      isOpening = true
      settling = 0
      loaded = null
      grown.reset()
    },
    mapLoaded() {
      if (isOpening) {
        isOpening = false
        settling = MEASURES_TO_SETTLE
      }
    },
    lastLines: () => [...lines]
  }
}
