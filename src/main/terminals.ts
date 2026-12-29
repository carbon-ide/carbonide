import type { IPty } from '@lydell/node-pty'
import { randomUUID } from 'node:crypto'
import { processTree, startOf, type ProcessRoot, type ProcessTree } from '../host/process-tree'
import {
  MAX_TERMINALS,
  type TerminalClose,
  type TerminalEvent,
  type TerminalSize,
  type TerminalStart
} from '../shared/terminal'
import {
  asRoot,
  listPrograms,
  namesOf,
  programsBelow,
  programsLeft,
  runningPrograms,
  startedPrograms,
  type Program
} from './terminal-programs'
import { findShell, folderProblem, shellEnvironment, type Shell } from './terminal-shell'

/** Output is collected for this long, so a fast program does not send thousands of small messages. */
const OUTPUT_DELAY_MS = 8
/** A program waits when the window is this many characters behind, and goes on when it has caught up to the second. */
const MAX_BEHIND = 500_000
const RESUME_BEHIND = 100_000
/** How long all the programs of a terminal get to end. */
const END_TIMEOUT_MS = 3000
/** How long after some activity the running program is looked up, and the shortest time between two looks. */
const LOOK_AFTER_MS = process.platform === 'win32' ? 1000 : 250
const LOOK_EVERY_MS = process.platform === 'win32' ? 4000 : 1000

export type Spawn = (
  file: string,
  args: string[],
  options: TerminalSize & { cwd: string; env: Record<string, string>; name: string }
) => IPty

export type Terminals = {
  /** The caller has checked that `root` is the open project. */
  open: (root: string, size: TerminalSize) => Promise<TerminalStart>
  /** These three are false for a terminal that is not open. */
  write: (id: string, text: string) => boolean
  resize: (id: string, size: TerminalSize) => boolean
  shown: (id: string, characters: number) => boolean
  close: (id: string, force: boolean) => Promise<TerminalClose>
  /** Also counts a shell that has ended and left programs in the background. */
  count: () => number
  /** The folder of the terminals that `count` has. They all belong to one project. */
  root: () => string | null
  /** The programs that run in any terminal. */
  running: () => Promise<string[]>
  /** Ends all terminals, or those of every project but `except`. One that is still starting then does not start. */
  closeAll: (except?: string) => Promise<void>
  /** How often all terminals were ended, whatever their project. */
  timesClosed: () => number
}

type Session = {
  id: string
  root: string
  pty: IPty
  shell: Shell
  startedAt: number
  /** The start of the shell in the list of processes. */
  started?: string
  endedAt?: number
  /** What the person had started at the last look. */
  programs: Program[]
  program: string | null
  waiting: string
  timer?: NodeJS.Timeout
  behind: number
  paused: boolean
  closing?: Promise<TerminalClose>
}

/** The programs that a shell left in the background when it ended. */
type Leftover = { root: string; shell: number; programs: Program[]; ending?: Promise<void> }

/** Loaded on the first use, so that Carbonide still starts when the package for this system is missing. */
async function loadSpawn(): Promise<Spawn> {
  const { spawn } = await import('@lydell/node-pty')
  return spawn
}

export function createTerminals(options: {
  onEvent: (event: TerminalEvent) => void
  /** The variable with the key for thread titles. */
  titleKey: () => string
  onNotice?: (text: string) => void
  env?: () => NodeJS.ProcessEnv
  load?: () => Promise<Spawn>
  list?: () => Promise<Program[] | null>
}): Terminals {
  const { onEvent, titleKey, onNotice, env = () => process.env, load = loadSpawn, list = listPrograms } = options
  const sessions = new Map<string, Session>()
  const leftovers = new Set<Leftover>()
  /** Terminals that are being started, so the limit also counts those. */
  const starting = new Set<{ root: string; canceled: boolean }>()
  let timesClosed = 0
  let lookTimer: NodeJS.Timeout | undefined
  let looking = false
  /** Something happened while the list was made, so that list can be out of date already. */
  let lookAgain = false
  let lookedAt = 0

  function flush(session: Session): void {
    clearTimeout(session.timer)
    session.timer = undefined
    if (session.waiting) {
      const text = session.waiting
      session.waiting = ''
      session.behind += text.length
      onEvent({ type: 'output', id: session.id, text })
      if (!session.paused && session.behind > MAX_BEHIND) {
        session.paused = true
        session.pty.pause()
      }
    }
  }

  async function look(): Promise<void> {
    lookedAt = Date.now()
    const all = await list()
    if (!all) {
      return
    }
    for (const session of sessions.values()) {
      session.programs = startedPrograms(all, session.pty.pid, session.shell.names)
      const program = namesOf(session.programs)[0] ?? null
      if (session.endedAt === undefined && program !== session.program) {
        session.program = program
        onEvent({ type: 'program', id: session.id, program })
      }
    }
  }

  /** What a program does shows as input or output of its terminal, so a quiet terminal costs nothing. */
  function lookSoon(): void {
    if (looking) {
      lookAgain = true
      return
    }
    lookTimer ??= setTimeout(
      () => {
        lookTimer = undefined
        looking = true
        void look().finally(() => {
          looking = false
          if (lookAgain) {
            lookAgain = false
            lookSoon()
          }
        })
      },
      Math.max(LOOK_AFTER_MS, lookedAt + LOOK_EVERY_MS - Date.now())
    )
    lookTimer.unref()
  }

  function updateLeftover(leftover: Leftover, all: Program[] | null, justEnded = false): void {
    if (!all || leftover.ending) {
      return
    }
    leftover.programs = programsLeft(all, leftover.shell, leftover.programs, justEnded)
    if (leftover.programs.length === 0) {
      leftovers.delete(leftover)
    }
  }

  function active(id: string): Session | undefined {
    const session = sessions.get(id)
    return session?.endedAt === undefined && !session?.closing ? session : undefined
  }

  async function start(root: string, size: TerminalSize, isCanceled: () => boolean): Promise<TerminalStart> {
    if (sessions.size + starting.size > MAX_TERMINALS) {
      return { ok: false, error: `There are already ${MAX_TERMINALS} terminals. Close one first.` }
    }
    const problem = folderProblem(root)
    if (problem) {
      return { ok: false, error: problem }
    }
    const variables = env()
    const found = findShell({ env: variables })
    if ('error' in found) {
      return { ok: false, error: found.error }
    }
    let spawn: Spawn
    try {
      spawn = await load()
    } catch (error) {
      console.error(error)
      return { ok: false, error: 'The part of Carbonide that runs terminals is missing for this system. Install it again.' }
    }
    if (isCanceled()) {
      return { ok: false, error: 'The project or the window was closed before the terminal started.' }
    }
    const { shell } = found
    let pty: IPty
    const startedAt = Date.now()
    try {
      pty = spawn(shell.file, shell.args, {
        ...size,
        cwd: root,
        env: shellEnvironment(variables, titleKey()),
        name: 'xterm-256color'
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'The system gave no reason.'
      return { ok: false, error: `The shell ${shell.file} could not be started. ${reason}` }
    }
    const session: Session = {
      id: randomUUID(),
      root,
      pty,
      shell,
      startedAt,
      programs: [],
      program: null,
      waiting: '',
      behind: 0,
      paused: false
    }
    sessions.set(session.id, session)
    if (process.platform !== 'win32') {
      // Windows keeps the number of the shell in use for as long as its console is open.
      void startOf(pty.pid).then((started) => {
        session.started = started
      })
    }
    pty.onData((text) => {
      session.waiting += text
      session.timer ??= setTimeout(() => flush(session), OUTPUT_DELAY_MS)
      lookSoon()
    })
    pty.onExit(({ exitCode, signal }) => {
      session.endedAt = Date.now()
      flush(session)
      if (!session.closing) {
        sessions.delete(session.id)
        const leftover: Leftover = { root, shell: pty.pid, programs: session.programs }
        leftovers.add(leftover)
        void list().then((all) => updateLeftover(leftover, all, true))
      }
      // The code is 0 after a signal too. A shell that was closed on purpose ended as it should, and any other failed.
      const code = signal ? 128 + signal : exitCode
      onEvent({ type: 'exit', id: session.id, code: session.closing ? 0 : code })
    })
    return { ok: true, id: session.id }
  }

  function rootOf({ pty, startedAt, started, endedAt }: Session): ProcessRoot {
    return {
      pid: pty.pid,
      startedAt,
      started,
      ended: endedAt !== undefined,
      oursUntil: endedAt,
      held: process.platform === 'win32' && endedAt === undefined
    }
  }

  /** Ends the programs of the tree, and gives those that could not be stopped. */
  async function endTree(tree: ProcessTree): Promise<string[]> {
    const result = await tree.end(END_TIMEOUT_MS)
    const left = result === 'gone' ? [] : tree.shown().map(({ name, pid }) => `${name || 'A program'} (${pid})`)
    if (left.length > 0) {
      onNotice?.(`These programs of a closed terminal could not be stopped: ${left.join(', ')}.`)
    }
    return left
  }

  async function endLeftover(leftover: Leftover): Promise<void> {
    await endTree(processTree(() => ({ roots: leftover.programs.map(asRoot), tags: [] })))
    leftovers.delete(leftover)
  }

  async function end(session: Session, all: Program[] | null): Promise<TerminalClose> {
    const below = all ? programsBelow(all, session.pty.pid).map(asRoot) : []
    const tree = processTree(() => ({ roots: [rootOf(session), ...below], tags: [] }))
    if (process.platform !== 'win32') {
      // Programs that start others are found now, while each still has its parent.
      await tree.remember()
      try {
        // A shell ignores SIGTERM, but tells its programs about this one and saves its history.
        session.pty.kill('SIGHUP')
      } catch {
        // It is gone already.
      }
    }
    const left = await endTree(tree)
    if (process.platform === 'win32') {
      try {
        session.pty.kill()
      } catch {
        // The console closed together with its last program.
      }
    }
    clearTimeout(session.timer)
    sessions.delete(session.id)
    return { closed: true, left }
  }

  /** What runs in these terminals. A list that cannot be made hides nothing: the shell then counts as busy. */
  function runningIn(all: Program[] | null, of: Session[]): string[] {
    return of
      .filter(({ endedAt }) => endedAt === undefined)
      .flatMap(({ pty, shell, program }) =>
        all ? runningPrograms(all, pty.pid, shell.names) : [program ?? 'A program that Carbonide cannot see']
      )
  }

  async function close(id: string, force: boolean): Promise<TerminalClose> {
    const session = sessions.get(id)
    if (!session) {
      return { closed: true, left: [] }
    }
    if (session.closing) {
      return session.closing
    }
    const all = await list()
    if (!force) {
      if (session.endedAt !== undefined) {
        // The shell ended while the list was made. What it left goes on, because nobody was asked about it.
        return { closed: true, left: [] }
      }
      const programs = runningIn(all, [session])
      if (programs.length > 0) {
        return { closed: false, programs: [...new Set(programs)] }
      }
    }
    // Another call can have come first while the list was made.
    session.closing ??= end(session, all)
    return session.closing
  }

  return {
    open: async (root, size) => {
      const pending = { root, canceled: false }
      starting.add(pending)
      try {
        return await start(root, size, () => pending.canceled)
      } finally {
        starting.delete(pending)
      }
    },
    write: (id, text) => {
      const session = active(id)
      if (!session) {
        return false
      }
      session.pty.write(text)
      lookSoon()
      return true
    },
    resize: (id, { cols, rows }) => {
      const session = active(id)
      try {
        session?.pty.resize(cols, rows)
      } catch {
        // The shell has just ended.
      }
      return session !== undefined
    },
    shown: (id, characters) => {
      const session = active(id)
      if (!session) {
        return false
      }
      session.behind = Math.max(0, session.behind - characters)
      if (session.paused && session.behind < RESUME_BEHIND) {
        session.paused = false
        session.pty.resume()
      }
      return true
    },
    close,
    count: () => sessions.size + leftovers.size,
    root: () => [...leftovers, ...sessions.values()].at(-1)?.root ?? null,
    running: async () => {
      if (sessions.size + leftovers.size === 0) {
        return []
      }
      const all = await list()
      leftovers.forEach((leftover) => updateLeftover(leftover, all))
      const left = [...leftovers].flatMap(({ programs }) => namesOf(programs))
      return [...new Set([...runningIn(all, [...sessions.values()]), ...left])]
    },
    timesClosed: () => timesClosed,
    closeAll: async (except) => {
      if (except === undefined) {
        timesClosed += 1
      }
      for (const pending of starting) {
        pending.canceled ||= pending.root !== except
      }
      const others = [...sessions.values()].filter(({ root }) => root !== except)
      const isLeft = ({ root }: Leftover): boolean => root !== except
      if (others.length > 0 || [...leftovers].some(isLeft)) {
        const all = await list()
        leftovers.forEach((leftover) => updateLeftover(leftover, all))
        await Promise.all([
          ...others.map((session) => (session.closing ??= end(session, all))),
          ...[...leftovers].filter(isLeft).map((leftover) => (leftover.ending ??= endLeftover(leftover)))
        ])
      }
    }
  }
}
