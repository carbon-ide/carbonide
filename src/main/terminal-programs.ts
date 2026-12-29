import { execFile } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { listProcesses, type ProcessRoot } from '../host/process-tree'

export type Program = {
  pid: number
  parent: number
  name: string
  /** Its start as `process-tree.ts` shows it, which tells it from a later process with the same number. */
  started: string
  /** The terminal it belongs to. Null without one, and on Windows, which does not say. */
  tty: string | null
  /** The process group that has the keyboard of that terminal. */
  foreground: number | null
  /** Its output goes into a pipe. Only looked up for a program with the name of its parent, and not on Windows. */
  piped?: boolean
  /** The number of the shell whose session it belongs to, also after that shell has ended. Only known on Linux. */
  session?: number
}

/** They belong to the prompt and run for as long as the shell does, or to the Windows console itself. */
const HELPERS = /^(?:gitstatusd|starship|oh-my-posh|conhost|openconsole)/i
const LIST_TIMEOUT_MS = 5000
const MAX_LIST_BYTES = 16 * 1024 * 1024
const MAX_NAME_LENGTH = 40

function listFromProc(): Program[] {
  return readdirSync('/proc').flatMap((pid) => {
    if (!/^\d+$/.test(pid)) {
      return []
    }
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'latin1')
      const nameEnd = stat.lastIndexOf(')')
      const fields = stat.slice(nameEnd + 2).split(' ')
      if (fields[0] === 'Z' || fields[0] === 'X') {
        return []
      }
      return [
        {
          pid: Number(pid),
          parent: Number(fields[1]),
          name: Buffer.from(stat.slice(stat.indexOf('(') + 1, nameEnd), 'latin1').toString('utf8'),
          started: fields[19] ?? '',
          tty: fields[4] === '0' ? null : (fields[4] ?? null),
          foreground: Number(fields[5]),
          session: Number(fields[3])
        }
      ]
    } catch {
      // It ended while the list was read.
      return []
    }
  })
}

/** Reads `ps -A -o pid=,ppid=,tpgid=,stat=,tty=,lstart=,comm=`. */
export function parsePrograms(output: string): Program[] {
  return output.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*?)\s*$/.exec(line)
    if (!match || match[4]?.startsWith('Z')) {
      return []
    }
    return [
      {
        pid: Number(match[1]),
        parent: Number(match[2]),
        name: basename(match[7] ?? ''),
        started: match[6] ?? '',
        tty: /^\?+$/.test(match[5] ?? '') ? null : (match[5] ?? null),
        foreground: Number(match[3])
      }
    ]
  })
}

/** The numbers of the processes with a pipe in the output of `lsof -d 1 -F pt`. */
export function parsePiped(output: string): Set<number> {
  const piped = new Set<number>()
  let pid = 0
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1))
    } else if (line === 'tPIPE' || line === 'tFIFO') {
      piped.add(pid)
    }
  }
  return piped
}

function pipedOf(pids: number[]): Promise<Set<number>> {
  return new Promise((resolve) => {
    execFile(
      '/usr/sbin/lsof',
      ['-w', '-n', '-P', '-a', '-p', pids.join(','), '-d', '1', '-F', 'pt'],
      { timeout: LIST_TIMEOUT_MS, maxBuffer: MAX_LIST_BYTES },
      // It also reports an error when one of the processes has just ended, and still lists the others.
      (_error, stdout) => resolve(parsePiped(stdout))
    )
  })
}

function isPiped(pid: number): boolean {
  try {
    return statSync(`/proc/${pid}/fd/1`).isFIFO()
  } catch {
    return false
  }
}

/** Finds out for each program that can be a copy of the shell above it whether it writes into a pipe. */
async function withPipes(programs: Program[]): Promise<Program[]> {
  const names = new Map(programs.map(({ pid, name }) => [pid, plainName(name)]))
  const copies = programs.filter(({ tty, name, parent }) => tty !== null && names.get(parent) === plainName(name))
  if (copies.length === 0) {
    return programs
  }
  const pids = copies.map(({ pid }) => pid)
  const piped = process.platform === 'linux' ? new Set(pids.filter(isPiped)) : await pipedOf(pids)
  return programs.map((program) => (piped.has(program.pid) ? { ...program, piped: true } : program))
}

/** Every running process, or null when they cannot be listed. */
export async function listPrograms(): Promise<Program[] | null> {
  if (process.platform === 'linux') {
    try {
      return await withPipes(listFromProc())
    } catch {
      return null
    }
  }
  if (process.platform === 'win32') {
    const entries = await listProcesses([], LIST_TIMEOUT_MS)
    return Array.isArray(entries)
      ? entries.map(({ pid, parent, name, started }) => ({ pid, parent, name, started, tty: null, foreground: null }))
      : null
  }
  const programs = await new Promise<Program[] | null>((resolve) => {
    execFile(
      '/bin/ps',
      ['-A', '-o', 'pid=,ppid=,tpgid=,stat=,tty=,lstart=,comm='],
      // The start must look the same as in `process-tree.ts`.
      { timeout: LIST_TIMEOUT_MS, maxBuffer: MAX_LIST_BYTES, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
      (error, stdout) => resolve(error ? null : parsePrograms(stdout))
    )
  })
  return programs && withPipes(programs)
}

/** A program chooses its own name, so nothing but plain text of a sensible length reaches the window. */
function plainName(name: string): string {
  return name
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/gu, '')
    .replace(/^-/, '')
    .replace(/\.exe$/i, '')
    .trim()
    .slice(0, MAX_NAME_LENGTH)
}

function childrenOf(programs: Program[], roots: Set<number>): Program[] {
  const byPid = new Map(programs.map((program) => [program.pid, program]))
  const found = new Map<number, Program>()
  let before = -1
  while (found.size > before) {
    before = found.size
    for (const program of programs) {
      // On Windows a parent number can belong to a later process, whose start is a number of milliseconds there.
      const parent = byPid.get(program.parent)
      const tooOld = process.platform === 'win32' && parent && Number(program.started) < Number(parent.started)
      if (!roots.has(program.pid) && !tooOld && (roots.has(program.parent) || found.has(program.parent))) {
        found.set(program.pid, program)
      }
    }
  }
  return [...found.values()]
}

/**
 * What the shell started and what still runs, also a program whose own parent is gone, as long as it has not left the
 * terminal.
 */
export function programsBelow(all: Program[], shell: number): Program[] {
  const tty = all.find(({ pid }) => pid === shell)?.tty ?? null
  const roots = new Set([shell, ...all.filter((program) => tty !== null && program.tty === tty).map(({ pid }) => pid)])
  const below = childrenOf(all, roots)
  return all.filter((program) => program.pid !== shell && (roots.has(program.pid) || below.includes(program)))
}

/**
 * What still runs of the programs that a shell left when it ended, with everything they started since. `known` is what an
 * earlier list showed. `justEnded` says that no other shell can have the number of this one yet.
 */
export function programsLeft(all: Program[], shell: number, known: Program[], justEnded: boolean): Program[] {
  const alive = all.filter(({ pid, started }) => known.some((one) => one.pid === pid && one.started === started))
  // The system gives the number of a session to nobody else while a program is in it.
  const isSame = justEnded || alive.some(({ session }) => session === shell)
  const roots = new Set([...alive, ...all.filter(({ session }) => isSame && session === shell)].map(({ pid }) => pid))
  const below = childrenOf(all, roots)
  return all.filter(
    (program) =>
      // The shell itself is only one of them when it is known to have refused to end.
      (program.pid !== shell || alive.includes(program)) &&
      !HELPERS.test(plainName(program.name)) &&
      (roots.has(program.pid) || below.includes(program))
  )
}

export function namesOf(programs: Program[]): string[] {
  return programs.map(({ name }) => plainName(name) || 'program')
}

/** The programs that the person started, with the one that has the keyboard first. */
export function startedPrograms(all: Program[], shell: number, shellNames: string[]): Program[] {
  const own = all.find(({ pid }) => pid === shell)
  const names = shellNames.map(plainName)
  const isShell = ({ name }: Program): boolean => names.includes(plainName(name))
  const below = programsBelow(all, shell)
  const helpers = new Set(below.filter(({ name }) => HELPERS.test(plainName(name))).map(({ pid }) => pid))
  const ofHelpers = new Set(childrenOf(below, helpers).map(({ pid }) => pid))
  const inFront = own?.foreground ?? null
  // A prompt can keep a copy of the shell in the background, for example to look at git. The prompt reads its answers
  // from a pipe or from a second terminal. A job of the person has neither.
  const ofPrompt = ({ piped, tty }: Program): boolean =>
    piped === true || (tty !== null && own !== undefined && own.tty !== null && tty !== own.tty)
  const started = below.filter(
    (program) =>
      !helpers.has(program.pid) &&
      !ofHelpers.has(program.pid) &&
      (!isShell(program) || program.pid === inFront || !ofPrompt(program))
  )
  // `exec vim` puts the program in the place of the shell.
  const replaced = own && !isShell(own) ? [own] : []
  const rank = (program: Program): number => (program.pid === inFront ? 0 : program.parent === shell ? 1 : 2)
  return [...replaced, ...started.sort((a, b) => rank(a) - rank(b))]
}

/** The names of `startedPrograms`. */
export function runningPrograms(all: Program[], shell: number, shellNames: string[]): string[] {
  return namesOf(startedPrograms(all, shell, shellNames))
}

export function asRoot({ pid, started }: Program): ProcessRoot {
  return { pid, started, startedAt: 0 }
}
