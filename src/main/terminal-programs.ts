import { execFile } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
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
          foreground: Number(fields[5])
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

/** Every running process, or null when they cannot be listed. */
export async function listPrograms(): Promise<Program[] | null> {
  if (process.platform === 'linux') {
    try {
      return listFromProc()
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
  return new Promise((resolve) => {
    execFile(
      '/bin/ps',
      ['-A', '-o', 'pid=,ppid=,tpgid=,stat=,tty=,lstart=,comm='],
      // The start must look the same as in `process-tree.ts`.
      { timeout: LIST_TIMEOUT_MS, maxBuffer: MAX_LIST_BYTES, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
      (error, stdout) => resolve(error ? null : parsePrograms(stdout))
    )
  })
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

/** The names of the programs that the person started, with the one that has the keyboard first. */
export function runningPrograms(all: Program[], shell: number, shellNames: string[]): string[] {
  const own = all.find(({ pid }) => pid === shell)
  const names = shellNames.map(plainName)
  const isShell = ({ name }: Program): boolean => names.includes(plainName(name))
  const below = programsBelow(all, shell)
  const helpers = new Set(below.filter(({ name }) => HELPERS.test(plainName(name))).map(({ pid }) => pid))
  const ofHelpers = new Set(childrenOf(below, helpers).map(({ pid }) => pid))
  const inFront = own?.foreground ?? null
  const started = below.filter(
    (program) =>
      !helpers.has(program.pid) &&
      !ofHelpers.has(program.pid) &&
      // A prompt can keep a copy of the shell in the background, for example to look at git.
      (!isShell(program) || program.pid === inFront)
  )
  // `exec vim` puts the program in the place of the shell.
  const replaced = own && !isShell(own) ? [own] : []
  const rank = (program: Program): number => (program.pid === inFront ? 0 : program.parent === shell ? 1 : 2)
  return [...replaced, ...started.sort((a, b) => rank(a) - rank(b))].map(({ name }) => plainName(name) || 'program')
}

export function asRoot({ pid, started }: Program): ProcessRoot {
  return { pid, started, startedAt: 0 }
}
