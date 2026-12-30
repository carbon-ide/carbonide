import { execFile, spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { TERM_GRACE_MS } from './stop-times'

/** In the environment of the host, and so of everything it starts. A new value for each host. */
export const HOST_TAG = 'CARBONIDE_HOST_TAG'
/** In the environment of one agent process and of everything it starts. */
export const AGENT_TAG = 'CARBONIDE_AGENT_TAG'

export type ProcessRoot = {
  pid: number
  /** When it was started, in milliseconds by the clock of Node. Only used until `started` is known. */
  startedAt: number
  /** Its start as the process list shows it. Together with the number this is the identity of the process. */
  started?: string
  /** It is known to be gone, so another process can have its number by now. */
  ended?: boolean
  /**
   * When its exit, or the crash of the host that reported it, was seen, in milliseconds. What has its number as parent
   * and started after that can belong to a later program.
   */
  oursUntil?: number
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
  /** The program, for the user to recognise it. Empty when the list does not say. */
  name: string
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
/** How long before the deadline the roots are checked on their own when there is no list yet. Half of a short time. */
const ROOT_CHECK_MS = 2000
const MAX_LIST_BYTES = 256 * 1024 * 1024
/** The clock of the process list and the one of Node can differ a little. */
const CLOCK_SLACK_MS = 1000
/**
 * A process that started this much later than a root with the same number is another one. This is longer than the slack
 * above, because the start of a root is taken by our own clock around the launch.
 */
const REUSED_AFTER_MS = 10_000

/**
 * Whether a process with this state, as `/proc` and `ps` show it, does nothing any more. It only waits for its parent
 * to read the exit code, and signal 0 still reaches it until then.
 */
export function hasEnded(state = ''): boolean {
  return /^[ZX]/.test(state)
}

function hasTag(pid: string, tags: string[]): boolean {
  try {
    const environment = readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0')
    return tags.some((tag) => environment.includes(tag))
  } catch {
    // The process of another user.
    return false
  }
}

function listFromProc(tags: string[], pids?: number[]): ProcessEntry[] | null {
  let names: string[]
  try {
    names = pids?.map(String) ?? readdirSync('/proc')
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
      if (hasEnded(fields[0])) {
        continue
      }
      entries.push({
        pid: Number(name),
        name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')),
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
    if (!match || hasEnded(match[4])) {
      return []
    }
    const words = (match[6] ?? '').trim().split(/\s+/)
    return [
      {
        pid: Number(match[1]),
        // Only the program, because the arguments and the environment can hold secrets.
        name: basename(words[0] ?? ''),
        parent: Number(match[2]),
        group: Number(match[3]),
        started: match[5] ?? '',
        startedAt: null,
        tagged: tags.some((tag) => words.includes(tag))
      }
    ]
  })
}

function windowsList(pids?: number[]): string {
  const filter = pids ? ` -Filter "${pids.map((pid) => `ProcessId=${pid}`).join(' OR ')}"` : ''
  return [
    `Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name${filter}`,
    'Where-Object CreationDate',
    'ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()) $($_.Name)" }'
  ].join(' | ')
}

/** Reads the lines of `windowsList`: number, parent, start time, program. */
export function parseWindowsList(output: string): ProcessEntry[] {
  return output.split('\n').flatMap((line) => {
    const match = /^\s*(\d+) (\d+) (\d+)(?: (.*?))?\s*$/.exec(line)
    return match
      ? [
          {
            pid: Number(match[1]),
            name: match[4] ?? '',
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

/**
 * Every running process, or only those with the numbers in `pids`. `late` when the time was too short for the list, or
 * null when nothing can be listed.
 */
export function listProcesses(
  tags: string[],
  timeoutMs: number,
  pids?: number[]
): Promise<ProcessEntry[] | 'late' | null> {
  if (process.platform === 'linux') {
    return Promise.resolve(listFromProc(tags, pids))
  }
  const windows = process.platform === 'win32'
  const command = windows ? systemProgram('WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/ps'
  const args = windows
    ? ['-NoProfile', '-NonInteractive', '-Command', windowsList(pids)]
    : [...(pids ? ['-p', pids.join(',')] : ['-A']), '-E', '-ww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command=']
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
          // ps shows each start in local time, so without a fixed zone a start would change with the zone of the computer.
          env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }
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

/** The starts that the process list shows for these numbers now. Leaves out what is gone or cannot be read in time. */
async function startsOf(pids: number[], timeoutMs: number): Promise<Map<number, string>> {
  const entries = pids.length > 0 ? await listProcesses([], timeoutMs, pids) : null
  return new Map(Array.isArray(entries) ? entries.map(({ pid, started }) => [pid, started]) : [])
}

/** The start that the process list shows for this number. Undefined when it cannot be read. */
export async function startOf(pid: number): Promise<string | undefined> {
  return (await startsOf([pid], LIST_TIMEOUT_MS)).get(pid)
}

/**
 * The earliest start that something below the root can have, on Windows. Starts of the list are compared as they are.
 * The slack is only for a start that comes from the clock of Node.
 */
function earliestBelow({ started, startedAt }: ProcessRoot): number {
  return started === undefined ? startedAt - CLOCK_SLACK_MS : Number(started)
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
  /** Another process has the number of the root by now, so it is not part of the target. */
  function isReused(root: ListedRoot): boolean {
    const entry = byPid.get(root.pid)
    if (!entry || (root.held && !root.ended)) {
      return false
    }
    if (root.started !== undefined) {
      return entry.started !== root.started
    }
    // Its start was never read, so only what else is known about the root tells. When it ended while the list was made,
    // a later program with its number started after the list was begun.
    const endedBefore = root.ended && root.ranAt === undefined
    const later = entry.startedAt !== null && entry.startedAt > (root.ranAt ?? root.startedAt + REUSED_AFTER_MS)
    return endedBefore || later || (known.get(root.pid) ?? entry.started) !== entry.started
  }
  const usable = new Map(roots.flatMap((root) => (isReused(root) ? [] : [[root.pid, root] as const])))
  const reused = roots.filter(isReused)
  // A list can still show a root that ended while it was made. That leads to what the root started, but the root gets no
  // signal itself, because another process can have its number by now. A running root with that number does get one.
  const running = new Set(roots.flatMap(({ pid, ended }) => (ended ? [] : [pid])))
  const justEnded = new Set(
    [...usable.values()].flatMap(({ pid, ended }) => (ended && !running.has(pid) ? [pid] : []))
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
   * A root started it before a later program got the number of that root. Without the start times nothing tells the two
   * apart.
   */
  function isBelowReused({ parent, startedAt }: ProcessEntry): boolean {
    const laterStart = byPid.get(parent)?.startedAt
    if (startedAt === null || laterStart == null || startedAt >= laterStart) {
      return false
    }
    return reused.some((root) => root.pid === parent && startedAt >= earliestBelow(root))
  }

  function isBelow({ parent, startedAt }: ProcessEntry): boolean {
    const root = usable.get(parent)
    if (!root && !selected.has(parent)) {
      return false
    }
    const parentStart = byPid.get(parent)?.startedAt ?? (root ? earliestBelow(root) : null)
    return startedAt === null || parentStart === null || startedAt >= parentStart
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

/** Whether a process has this number. After a reuse that is another one, so only a `false` is certain. */
function numberInUse(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Any other failure, such as a missing permission, does not show that it ended.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** False for a process that this user may not end, such as one that was started with sudo. */
function takesSignals(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'EPERM'
  }
}

function toRoot({ pid, started, startedAt }: ProcessEntry): ProcessRoot {
  return { pid, started, startedAt: startedAt ?? 0 }
}

/** Returns false when the process may still run but refused the signal, such as one that was started with sudo. */
function signal(pid: number, name: 'SIGTERM' | 'SIGKILL'): boolean {
  try {
    process.kill(pid, name)
    return true
  } catch (error) {
    // Mostly it is gone already. If it is not, the next list shows it.
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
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
   *
   * Set `later` for every call after the first cleanup, when other programs can have got the numbers of the target. Only
   * a process that a list showed as part of the target with the same start, that has a tag, or that a root of the target
   * started on Windows before `oursUntil`, then gets a signal, together with what is below it while it runs. Anything
   * else that may belong to the target only counts as `running`. The call returns before the time is over when a complete
   * list shows only processes that it cannot end.
   *
   * With `giveUp` the call also returns `running` early when a complete list shows only processes that refused SIGKILL.
   * A loop that calls again at once must not set it, because it would never pause.
   */
  end: (
    timeoutMs: number,
    options?: { force?: boolean; callsAgain?: boolean; later?: boolean; giveUp?: boolean }
  ) => Promise<EndResult>
  /**
   * What the last complete list showed of the target, as roots for another tree. That tree also finds the ones whose
   * parent is gone and whose environment it cannot read. After a `later` call without a list, these are the known
   * processes whose number is still in use.
   */
  left: () => ProcessRoot[]
  /**
   * What was left in the last complete list of `end` that was begun after the last signal. Empty without such a list,
   * because what just got a signal can be gone.
   */
  shown: () => ProcessEntry[]
  /** Whether the last complete list showed only processes that refused SIGKILL, so that waiting for them is no use. */
  onlyRefused: () => boolean
}

/** `onLeft` runs each time a complete list shows other processes of the target than the last one, so `left` changed. */
export function processTree(target: () => ProcessTarget, onLeft?: () => void): ProcessTree {
  const known = new Map<number, string>()
  /** The processes that got SIGTERM. A second one makes some programs give up their cleanup. */
  const asked = new Set<string>()
  /** When SIGKILL replaces SIGTERM. Set once, so a later round does not start with SIGTERM again. */
  let killFrom: number | null = null
  /**
   * The processes that got SIGKILL: the starts of each number, undefined when it was not known. None gets another
   * signal, because another process can have the number by then. A list that was begun before can still show the process
   * that is gone. A different start shows a later process of the target, which gets its own SIGKILL.
   */
  const killed = new Map<number, (string | undefined)[]>()
  /** The processes that refused SIGKILL, by number and start. */
  const refused = new Set<string>()
  /**
   * What the last complete list of `end` found, until it got SIGKILL. That is sent when it is due, also while the next
   * list is still being made. Always empty on Windows, where the first signal already ends a process and its number
   * can be used again at once.
   */
  let last: ProcessEntry[] = []
  /** The processes of the target in the last complete list. */
  let leftover: ProcessEntry[] = []
  let shown: ProcessEntry[] = []
  /** Whether a signal was sent since the last list was begun. */
  let signalled = false
  /**
   * Takes the place of the roots of the target after a `later` call. A complete list leaves only what it found. Without
   * a list, a root whose number was free counts as ended for good, whoever gets that number afterwards.
   */
  let followed: ProcessRoot[] | null = null
  /** How many complete lists `end` has acted on. */
  let completeLists = 0

  function currentRoots(later: boolean): ProcessRoot[] {
    return followed ?? [...target().roots, ...(later ? leftover.map(toRoot) : [])]
  }

  function liveRoots(later: boolean): ProcessRoot[] {
    return currentRoots(later).filter(({ pid, ended }) => !ended && pid !== process.pid)
  }

  /** Whether a root of the target started it while the number of that root was surely its own. Only Windows can tell. */
  function startedByRoot({ parent, startedAt }: ProcessEntry): boolean {
    return target().roots.some(
      (root) =>
        root.pid === parent &&
        root.oursUntil !== undefined &&
        startedAt !== null &&
        startedAt >= Number(root.started ?? root.startedAt) &&
        startedAt <= root.oursUntil
    )
  }

  /** The part of `found` that surely belongs to the target. The rest was only found through a number it once had. */
  function surelyOurs(entries: ProcessEntry[], found: ProcessEntry[]): ProcessEntry[] {
    const ours = entries.filter((entry) => known.get(entry.pid) === entry.started || startedByRoot(entry))
    const sure = new Set(selectProcesses(entries, ours.map(toRoot)))
    return found.filter((entry) => sure.has(entry))
  }

  /** Of what is `found`, only what is `sure` may get a signal. */
  async function find(
    timeoutMs: number,
    later = false
  ): Promise<{ found: ProcessEntry[]; sure: ProcessEntry[] } | 'late' | null> {
    const begunAt = Date.now()
    // By number and start, because an ended root and a running one can have the same number.
    const id = ({ pid, startedAt }: ProcessRoot): string => `${pid} ${startedAt}`
    const ranBefore = new Set(currentRoots(later).filter(({ ended }) => !ended).map(id))
    const entries = await listProcesses(target().tags, timeoutMs)
    if (!entries || entries === 'late') {
      return entries
    }
    // The roots are read after the list, because one can end while it is made.
    const roots = currentRoots(later).map((root) =>
      root.ended && ranBefore.has(id(root)) ? { ...root, ranAt: begunAt } : root
    )
    const found = selectProcesses(entries, roots, known)
    const sure = later ? surelyOurs(entries, found) : found
    if (later) {
      // What this list does not show is gone for good, so its number means nothing from now on.
      known.clear()
      followed = found.map(toRoot)
    }
    sure.forEach(({ pid, started }) => known.set(pid, started))
    const namesOf = (entries: ProcessEntry[]): string => entries.map(({ pid, started }) => `${pid} ${started}`).join()
    const isNew = namesOf(found) !== namesOf(leftover)
    leftover = found
    if (isNew) {
      onLeft?.()
    }
    return { found, sure }
  }

  function send(pid: number, name: 'SIGTERM' | 'SIGKILL'): boolean {
    signalled = true
    shown = []
    return signal(pid, name)
  }

  function wasKilled(pid: number, started: string | undefined): boolean {
    const starts = killed.get(pid) ?? []
    // Without both starts, nothing tells the process that was killed from a later one.
    const comparable = started !== undefined && !starts.includes(undefined)
    return starts.length > 0 && (!comparable || starts.includes(started))
  }

  function kill(pid: number, started: string | undefined): void {
    if (!wasKilled(pid, started)) {
      killed.set(pid, [...(killed.get(pid) ?? []), started])
      if (!send(pid, 'SIGKILL')) {
        refused.add(`${pid} ${started}`)
      }
    }
  }

  function onlyRefused(): boolean {
    return leftover.length > 0 && leftover.every(({ pid, started }) => refused.has(`${pid} ${started}`))
  }

  /**
   * Without a new list, a number is only killed when a look at it alone still shows the recorded start. Nothing is
   * killed when `isDue` says after the look that a list has come in the meantime.
   */
  async function killChecked(
    due: Array<{ pid: number; started: string }>,
    timeoutMs: number,
    isDue = (): boolean => true
  ): Promise<void> {
    const starts = await startsOf(
      due.map(({ pid }) => pid),
      timeoutMs
    )
    if (!isDue()) {
      return
    }
    // The next list finds what could not be checked in time.
    due.filter(({ pid, started }) => starts.get(pid) === started).forEach(({ pid, started }) => kill(pid, started))
  }

  /** A list that comes during the look is newer, so it decides instead. */
  function killLast(timeoutMs: number): Promise<void> {
    const due = last
    const listsBefore = completeLists
    last = []
    return killChecked(due, timeoutMs, () => completeLists === listsBefore)
  }

  /** The running roots that this process does not hold, so their numbers have to be checked before a signal. */
  function recordedRoots(later: boolean): Array<{ pid: number; started: string }> {
    return liveRoots(later).flatMap(({ pid, held, started = known.get(pid) }) =>
      held || started === undefined || (later && known.get(pid) !== started) ? [] : [{ pid, started }]
    )
  }

  function stop({ pid, started }: ProcessEntry, force: boolean): void {
    const id = `${pid} ${started}`
    if (force) {
      kill(pid, started)
    } else if (!asked.has(id) && !wasKilled(pid, started)) {
      asked.add(id)
      send(pid, 'SIGTERM')
    }
  }

  async function end(
    timeoutMs: number,
    { force = false, callsAgain = false, later = false, giveUp = false } = {}
  ): Promise<EndResult> {
    const deadline = Date.now() + timeoutMs
    const timeLeft = (): number => Math.max(1, deadline - Date.now())
    let killing: Promise<unknown> = Promise.resolve()
    if (force) {
      killFrom = 0
    }
    if (later && !followed) {
      // A start that was reported with a root was read from a list too.
      for (const { pid, started } of liveRoots(later)) {
        if (started !== undefined && !known.has(pid)) {
          known.set(pid, started)
        }
      }
    }
    if (process.platform === 'win32') {
      // The list takes about a second there, and this needs none. If it fails, the list below still finds the whole
      // tree, so no held root is killed on its own before that. Another program can have the number of a root that is not
      // held, so such a root is only ended once a list shows it with the expected start.
      liveRoots(later)
        .filter(({ held }) => held)
        .forEach(({ pid }) => taskkill(pid))
    }
    let hasList = false
    let checking: Promise<void> | undefined
    // A list that is cut off at the deadline leaves no time to check the recorded roots, and maybe no other call
    // follows. So they are checked, and killed, while the first list is still being made.
    const checkTimer = setTimeout(
      () => {
        checking = killChecked(recordedRoots(later), timeLeft(), () => !hasList)
      },
      timeoutMs - Math.min(ROOT_CHECK_MS, timeoutMs / 2)
    )
    for (let pause = 20; ; pause = Math.min(pause * 2, 500)) {
      signalled = false
      const listing = find(deadline - Date.now(), later)
      // A slow list must not hold back a SIGKILL that is due.
      const timer =
        killFrom !== null && last.length > 0
          ? setTimeout(
              () => {
                killing = Promise.all([killing, killLast(timeLeft())])
              },
              Math.max(0, killFrom - Date.now())
            )
          : undefined
      const list = await listing
      clearTimeout(timer)
      clearTimeout(checkTimer)
      if (!list || list === 'late') {
        if (later) {
          leftover = leftover.filter(({ pid }) => numberInUse(pid))
        }
        const result = list === 'late' && (leftover.length > 0 || timeoutMs < LONGEST_LIST_MS) ? 'running' : 'unknown'
        // What the last list found is killed too, unless another call follows and the wait after SIGTERM is not over.
        const waits = callsAgain && result === 'running' && Date.now() < (killFrom ?? 0)
        // Without a list, only a held root is sure to still have its number. The others are checked. That needs a list
        // of its own on Windows and macOS, so after a host crash an agent can go on when there is none.
        liveRoots(later)
          .filter(({ held }) => held)
          .forEach(({ pid, started }) => kill(pid, started ?? known.get(pid)))
        await Promise.all([
          killing,
          waits ? undefined : killLast(timeLeft()),
          checking ?? killChecked(recordedRoots(later), timeLeft())
        ])
        if (later) {
          // By the next call nothing may hold the number of a root any more.
          followed = currentRoots(later).map((root) => ({
            ...root,
            held: false,
            ended: root.ended || !numberInUse(root.pid)
          }))
        }
        return result
      }
      const { found, sure } = list
      hasList = true
      completeLists += 1
      shown = signalled ? [] : found
      if (found.length === 0) {
        last = []
        return 'gone'
      }
      if (later && !sure.some(({ pid }) => takesSignals(pid))) {
        // More time would end none of them.
        await killing
        return 'running'
      }
      // In the only call, half of a short time stays for SIGKILL. A slow list can have used up a part of it already.
      killFrom ??= Date.now() + (callsAgain ? TERM_GRACE_MS : Math.min(TERM_GRACE_MS, (deadline - Date.now()) / 2))
      const untilKill = killFrom - Date.now()
      sure.forEach((entry) => stop(entry, untilKill <= 0))
      last = untilKill <= 0 || process.platform === 'win32' ? [] : sure
      const left = deadline - Date.now()
      if (left <= 0 || (giveUp && onlyRefused())) {
        await killing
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
    end,
    left: () => followed?.filter(({ ended }) => !ended) ?? leftover.map(toRoot),
    shown: () => shown,
    onlyRefused
  }
}
