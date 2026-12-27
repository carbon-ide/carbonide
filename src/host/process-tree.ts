import { execFile, spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TERM_GRACE_MS } from './stop-times'

/** In the environment of the host, and so of everything it starts. A new value for each host. */
export const HOST_TAG = 'CARBONIDE_HOST_TAG'
/** In the environment of one agent process and of everything it starts. */
export const AGENT_TAG = 'CARBONIDE_AGENT_TAG'

export type ProcessRoot = {
  pid: number
  /** When it was started, in milliseconds. */
  startedAt: number
  /** It is known to be gone, so another process can have its number by now. */
  ended?: boolean
  /**
   * This process started it and still has its open child handle. On Windows that keeps the number from being used again
   * until the exit is reported. Never sent to another process, which has no such handle.
   */
  held?: boolean
}

/** A root as it was for one list. */
type ListedRoot = ProcessRoot & {
  /** Set when the root ended while the list was made: when the list was begun. The root still had its number then. */
  ranAt?: number
}

export type ProcessTarget = {
  roots: ProcessRoot[]
  /** Entries of the environment, as `NAME=value`, that mark a process as one of the target. */
  tags: string[]
}

/** `running` also when the time was too short to tell. `unknown` when the running processes cannot be listed. */
export type EndResult = 'gone' | 'running' | 'unknown'

export type ProcessEntry = {
  pid: number
  parent: number
  /** Null on Windows, which has no process groups. */
  group: number | null
  /** Tells a process from a later one with the same number. */
  started: string
  /** In milliseconds. Known only on Windows, where a parent number can belong to a process that is long gone. */
  startedAt: number | null
  tagged: boolean
}

const LIST_TIMEOUT_MS = 5000
/** A list that takes longer than this counts as one that cannot be made. */
export const LONGEST_LIST_MS = 20_000
const MAX_LIST_BYTES = 256 * 1024 * 1024
/** The clock of the process list and the one of Node can differ a little. */
const CLOCK_SLACK_MS = 1000
/**
 * A process that started this much later than a root with the same number is another one. This is longer than the slack
 * above, because the start of a root is taken by our own clock around the launch.
 */
const REUSED_AFTER_MS = 10_000

function hasTag(pid: string, tags: string[]): boolean {
  try {
    const environment = readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0')
    return tags.some((tag) => environment.includes(tag))
  } catch {
    // The process of another user.
    return false
  }
}

function listFromProc(tags: string[]): ProcessEntry[] | null {
  let names: string[]
  try {
    names = readdirSync('/proc')
  } catch {
    return null
  }
  const entries: ProcessEntry[] = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) {
      continue
    }
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'latin1')
      // The command is in parentheses and can contain spaces and parentheses itself.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      // A zombie does nothing any more. It only waits for its parent to read the exit code.
      if (fields[0] === 'Z' || fields[0] === 'X') {
        continue
      }
      entries.push({
        pid: Number(name),
        parent: Number(fields[1]),
        group: Number(fields[2]),
        started: fields[19] ?? '',
        startedAt: null,
        tagged: tags.length > 0 && hasTag(name, tags)
      })
    } catch {
      // It ended while the list was read.
    }
  }
  return entries.length > 0 ? entries : null
}

/** Reads `ps -o pid=,ppid=,pgid=,stat=,lstart=,command=`. With `-E` the environment follows the command. */
export function parsePs(output: string, tags: string[]): ProcessEntry[] {
  return output.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)(.*)$/.exec(line)
    if (!match || match[4]?.startsWith('Z')) {
      return []
    }
    const words = (match[6] ?? '').split(/\s+/)
    return [
      {
        pid: Number(match[1]),
        parent: Number(match[2]),
        group: Number(match[3]),
        started: match[5] ?? '',
        startedAt: null,
        tagged: tags.some((tag) => words.includes(tag))
      }
    ]
  })
}

const WINDOWS_LIST = [
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate',
  'Where-Object CreationDate',
  'ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }'
].join(' | ')

/** Reads the lines of `WINDOWS_LIST`: number, parent, start time. */
export function parseWindowsList(output: string): ProcessEntry[] {
  return output.split('\n').flatMap((line) => {
    const match = /^\s*(\d+) (\d+) (\d+)\s*$/.exec(line)
    return match
      ? [
          {
            pid: Number(match[1]),
            parent: Number(match[2]),
            group: null,
            started: match[3] ?? '',
            startedAt: Number(match[3]),
            tagged: false
          }
        ]
      : []
  })
}

function systemProgram(...path: string[]): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...path)
}

/** Every running process, `late` when the time was too short for the list, or null when they cannot be listed. */
function listProcesses(tags: string[], timeoutMs: number): Promise<ProcessEntry[] | 'late' | null> {
  if (process.platform === 'linux') {
    return Promise.resolve(listFromProc(tags))
  }
  const windows = process.platform === 'win32'
  const command = windows ? systemProgram('WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/ps'
  const args = windows
    ? ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LIST]
    : ['-A', '-E', '-ww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command=']
  return new Promise((resolve) => {
    try {
      const lister = execFile(
        command,
        args,
        {
          timeout: Math.max(1, timeoutMs),
          killSignal: 'SIGKILL',
          maxBuffer: MAX_LIST_BYTES,
          windowsHide: true,
          env: { ...process.env, LC_ALL: 'C' }
        },
        (error, stdout) => {
          if (error?.killed && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            resolve('late')
            return
          }
          const entries = error ? [] : windows ? parseWindowsList(stdout) : parsePs(stdout, tags)
          // The list also contains the program that made it, and on Windows the console of that program. What started
          // before that program belongs to an earlier one with the same number, which can be a root.
          const listerStart = entries.find(({ pid }) => pid === lister.pid)?.startedAt
          const others = entries.filter(({ pid, parent, startedAt }) => {
            const older = startedAt !== null && listerStart != null && startedAt < listerStart
            return pid !== lister.pid && (parent !== lister.pid || older)
          })
          resolve(others.length > 0 ? others : null)
        }
      )
    } catch {
      resolve(null)
    }
  })
}

/**
 * The processes of the target: its roots, all that carry a tag, and everything below or in the group of those.
 * `known` holds the start of each process that an earlier list showed to belong to the target, by number.
 */
export function selectProcesses(
  entries: ProcessEntry[],
  roots: ListedRoot[],
  known: ReadonlyMap<number, string> = new Map(),
  self = process.pid
): ProcessEntry[] {
  const byPid = new Map(entries.map((entry) => [entry.pid, entry]))
  // Once another process has the number of one that ended, that process is not part of the target any more. A start that
  // differs from the known one shows the same, also when nobody has reported the end of the root. So does a start
  // on Windows that is clearly later than the root's, unless the root is held and so still has its number. For a root
  // that ended while the list was made, the start time alone tells: a later program started after the list was begun.
  function isReused(root: ListedRoot): boolean {
    const entry = byPid.get(root.pid)
    if (!entry) {
      return false
    }
    const { started, startedAt } = entry
    if (root.ranAt !== undefined && startedAt !== null) {
      return startedAt > root.ranAt
    }
    const endedBefore = root.ended && root.ranAt === undefined
    const later = !root.held && startedAt !== null && startedAt > root.startedAt + REUSED_AFTER_MS
    return endedBefore || later || (known.get(root.pid) ?? started) !== started
  }
  const usable = new Map(roots.flatMap((root) => (isReused(root) ? [] : [[root.pid, root] as const])))
  const reused = roots.filter(isReused)
  // The entry of a root that ended while the list was made leads to what it started, but gets no signal itself, because
  // another process can have its number by now. This does not apply when a running root has that number.
  const running = new Set(roots.flatMap(({ pid, ended }) => (ended ? [] : [pid])))
  const justEnded = new Set(
    [...usable.values()].flatMap(({ pid, ranAt }) => (ranAt !== undefined && !running.has(pid) ? [pid] : []))
  )
  const earlier = new Set(
    [...known].flatMap(([pid, started]) => ((byPid.get(pid)?.started ?? started) === started ? [pid] : []))
  )
  const selected = new Set<number>()

  /** Only the leader of a group has its number, so a group that merely contains a process is never taken. */
  function inGroup({ group }: ProcessEntry): boolean {
    return group !== null && (usable.has(group) || earlier.has(group) || selected.has(group))
  }

  /**
   * A root started it before a later program got the number of that root. Both starts come from the same list, so they
   * are compared without slack. Without the start times nothing tells the two apart.
   */
  function isBelowReused({ parent, startedAt }: ProcessEntry): boolean {
    const laterStart = byPid.get(parent)?.startedAt
    if (startedAt === null || laterStart == null || startedAt >= laterStart) {
      return false
    }
    return reused.some((root) => root.pid === parent && startedAt >= root.startedAt - CLOCK_SLACK_MS)
  }

  function isBelow({ parent, startedAt }: ProcessEntry): boolean {
    const root = usable.get(parent)
    if (!root && !selected.has(parent)) {
      return false
    }
    const parentStart = byPid.has(parent) ? byPid.get(parent)?.startedAt : root?.startedAt
    return startedAt === null || parentStart == null || startedAt >= parentStart - CLOCK_SLACK_MS
  }

  let before = -1
  while (selected.size > before) {
    before = selected.size
    for (const entry of entries) {
      const { pid, tagged } = entry
      if (pid === self || selected.has(pid)) {
        continue
      }
      if (tagged || usable.has(pid) || earlier.has(pid) || inGroup(entry) || isBelow(entry) || isBelowReused(entry)) {
        selected.add(pid)
      }
    }
  }
  return entries.filter(({ pid }) => selected.has(pid) && !justEnded.has(pid))
}

function signal(pid: number, name: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(pid, name)
  } catch {
    // It is gone already. If it is not, the next list shows it.
  }
}

/**
 * Ends a process on Windows with everything below it. This works only while the process itself still runs. Nothing
 * tells the caller when it fails.
 */
export function taskkill(pid: number): void {
  try {
    spawn(systemProgram('taskkill.exe'), ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true
    }).on('error', () => undefined)
  } catch {
    // Node reports only some launch failures through the event. A blocked taskkill makes spawn itself throw.
  }
}

export type ProcessTree = {
  /** Remembers the processes that belong to the target now, so they are still found when their parent is gone. */
  remember: () => Promise<void>
  /**
   * Ends every process of the target until none is left, or until the time is over. Each gets one SIGTERM, so that it
   * can clean up, and SIGKILL a moment later. With `force` SIGKILL comes at once. Set `callsAgain` when another call
   * follows a `running`. SIGKILL is then left to that call if this one has too little time for the full wait.
   */
  end: (timeoutMs: number, options?: { force?: boolean; callsAgain?: boolean }) => Promise<EndResult>
}

export function processTree(target: () => ProcessTarget): ProcessTree {
  const known = new Map<number, string>()
  /** The processes that got SIGTERM. A second one makes some programs give up their cleanup. */
  const asked = new Set<string>()
  /** When SIGKILL replaces SIGTERM. Set once, so a later round does not start with SIGTERM again. */
  let killFrom: number | null = null
  /**
   * The processes that got SIGKILL: the starts of each number, undefined when it was not known. None gets a second
   * one, because another process can have the number by then. A list that was begun before can still show the process
   * that is gone. A different start shows a later process of the target, which gets its own SIGKILL.
   */
  const killed = new Map<number, (string | undefined)[]>()
  /**
   * What the last complete list of `end` found, until it got SIGKILL. That is sent when it is due, also while the next
   * list is still being made. Always empty on Windows, where the first signal already ends a process and its number
   * can be used again at once.
   */
  let last: ProcessEntry[] = []
  /** The last complete list still had a process of the target. */
  let leftover = false

  function liveRoots(): ProcessRoot[] {
    return target().roots.filter(({ pid, ended }) => !ended && pid !== process.pid)
  }

  async function find(timeoutMs: number): Promise<ProcessEntry[] | 'late' | null> {
    const begun = target()
    const begunAt = Date.now()
    // By number and start, because an ended root and a running one can have the same number.
    const id = ({ pid, startedAt }: ProcessRoot): string => `${pid} ${startedAt}`
    const endedBefore = new Set(begun.roots.filter(({ ended }) => ended).map(id))
    const entries = await listProcesses(begun.tags, timeoutMs)
    if (!entries || entries === 'late') {
      return entries
    }
    // The target is read again, because a root can end while the list is made.
    const listedRoots = target().roots.map((root) =>
      root.ended && !endedBefore.has(id(root)) ? { ...root, ranAt: begunAt } : root
    )
    const found = selectProcesses(entries, listedRoots, known)
    found.forEach(({ pid, started }) => known.set(pid, started))
    leftover = found.length > 0
    return found
  }

  function kill(pid: number, started: string | undefined): void {
    const starts = killed.get(pid) ?? []
    // Without both starts, nothing tells the process that was killed from a later one.
    const comparable = started !== undefined && !starts.includes(undefined)
    if (starts.length === 0 || (comparable && !starts.includes(started))) {
      killed.set(pid, [...starts, started])
      signal(pid, 'SIGKILL')
    }
  }

  function killLast(): void {
    const due = last
    last = []
    due.forEach(({ pid, started }) => kill(pid, started))
  }

  function stop({ pid, started }: ProcessEntry, force: boolean): void {
    const id = `${pid} ${started}`
    if (force) {
      kill(pid, started)
    } else if (!asked.has(id)) {
      asked.add(id)
      signal(pid, 'SIGTERM')
    }
  }

  async function end(timeoutMs: number, { force = false, callsAgain = false } = {}): Promise<EndResult> {
    const deadline = Date.now() + timeoutMs
    if (force) {
      killFrom = 0
    }
    if (process.platform === 'win32') {
      // The list takes about a second there, and this needs none. If it fails, the list below still finds the whole
      // tree, so no root is killed on its own before that. Another program can have the number of a root that is not
      // held, so such a root is only ended once a list shows it with the expected start.
      liveRoots()
        .filter(({ held }) => held)
        .forEach(({ pid }) => taskkill(pid))
    }
    for (let pause = 20; ; pause = Math.min(pause * 2, 500)) {
      const listing = find(deadline - Date.now())
      // A slow list must not hold back a SIGKILL that is due.
      const timer =
        killFrom !== null && last.length > 0 ? setTimeout(killLast, Math.max(0, killFrom - Date.now())) : undefined
      const found = await listing
      clearTimeout(timer)
      if (!found || found === 'late') {
        const result = found === 'late' && (leftover || timeoutMs < LONGEST_LIST_MS) ? 'running' : 'unknown'
        // What the last list found is killed too, unless another call follows and the wait after SIGTERM is not over.
        const waits = callsAgain && result === 'running' && Date.now() < (killFrom ?? 0)
        if (!waits) {
          killLast()
        }
        // Without a list, only a held root is sure to still have its number on Windows. The others get nothing, not
        // even taskkill above, so after a host crash an agent can go on when there is no list.
        liveRoots()
          .filter(({ held }) => held || process.platform !== 'win32')
          .forEach(({ pid }) => kill(pid, known.get(pid)))
        return result
      }
      if (found.length === 0) {
        last = []
        return 'gone'
      }
      // In the only call, half of a short time stays for SIGKILL. A slow list can have used up a part of it already.
      killFrom ??= Date.now() + (callsAgain ? TERM_GRACE_MS : Math.min(TERM_GRACE_MS, (deadline - Date.now()) / 2))
      const untilKill = killFrom - Date.now()
      found.forEach((entry) => stop(entry, untilKill <= 0))
      last = untilKill <= 0 || process.platform === 'win32' ? [] : found
      const left = deadline - Date.now()
      if (left <= 0) {
        return 'running'
      }
      const wait = Math.min(pause, left, untilKill > 0 ? untilKill : pause)
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }

  return {
    remember: async () => {
      await find(LIST_TIMEOUT_MS)
    },
    end
  }
}

/** Ends every process of the target. Resolves when none is left, or when the time is over. */
export function endProcesses(target: ProcessTarget, timeoutMs: number): Promise<EndResult> {
  return processTree(() => target).end(timeoutMs)
}
