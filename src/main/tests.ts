import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { processTree, type ProcessRoot, type ProcessTree } from '../host/process-tree'
import { projectRelativePath } from '../host/project'
import {
  isTestRunning,
  MAX_CHANGED,
  MAX_TEST_OUTPUT,
  type TestReport,
  type TestRun,
  type TestRunner,
  type TestStart,
  type TestState
} from '../shared/tests'
import { findShell, folderProblem, shellEnvironment } from './terminal-shell'
import { END_TIMEOUT_MS } from './terminals'
import { endOfOutput, plainText, readReport } from './test-report'
import { readTestScript, reportArguments, runnerOf, testCommand } from './test-script'

/** In the environment of the tests and of everything they start, so all of it is found when they end. */
const TEST_TAG = 'CARBONIDE_TEST_TAG'
/** Output is sent this often at most, because each update has all of it. */
const OUTPUT_DELAY_MS = 250
/** How long the last output may take once all programs have ended. */
const LAST_OUTPUT_MS = 1000
const MAX_REPORT_BYTES = 100 * 1024 * 1024
const RUNNER_NAMES: Record<TestRunner, string> = { vitest: 'Vitest', jest: 'Jest' }

export type Tests = {
  /** Only reads what is there. */
  state: (root: string) => TestState
  /** `check` says why this project may not run its tests now, or null. */
  run: (root: string, check: () => Promise<string | null>) => Promise<TestStart>
  stop: () => Promise<void>
  /** Files of a project changed. */
  filesChanged: (root: string, paths: string[]) => void
  /** Ends the tests and forgets their results, unless they belong to the project `except`. */
  closeAll: (except?: string) => Promise<void>
}

type Active = {
  root: string
  run: TestRun
  /** What the script wrote, with colors. */
  written: string
  child: ChildProcess
  process: ProcessRoot | null
  tree: ProcessTree
  /** The folder for the results. */
  folder: string
  exit: { code: number | null; signal: NodeJS.Signals | null } | null
  /** Why the script did not start. */
  failure: string | null
  isStopped: boolean
  /** All its output has arrived. */
  closed: Promise<void>
  /** Set once the run ends, by itself or because of a stop. */
  ending?: Promise<void>
  timer?: NodeJS.Timeout
}

function notStarted(error: unknown): string {
  return `The tests could not be started. ${error instanceof Error ? error.message : ''}`.trim()
}

function testEnvironment(env: NodeJS.ProcessEnv, titleKey: string, tag: string): Record<string, string> {
  const { COLORTERM: _colors, TERM_PROGRAM: _program, ...rest } = shellEnvironment(env, titleKey)
  if (env.NODE_ENV_ELECTRON_VITE !== undefined) {
    // The development server of Carbonide set it for itself, and it changes what a runner does.
    delete rest.NODE_ENV
  }
  // The output goes into a pipe and not into a terminal.
  return { ...rest, TERM: 'dumb', [TEST_TAG]: tag }
}

/** They read `.bashrc` and `.zshrc`, where many people set up their package manager, only when they are interactive. */
const NEEDS_INTERACTIVE = new Set(['bash', 'zsh'])

/** Starts the command in the shell of the person, which knows where their programs are. */
function startCommand(command: string, root: string, variables: NodeJS.ProcessEnv, env: Record<string, string>): ChildProcess {
  const options = { cwd: root, env, windowsHide: true }
  if (process.platform === 'win32') {
    // The command prompt and not PowerShell, which by default refuses the .ps1 files of the package managers.
    return spawn(command, { ...options, stdio: ['ignore', 'pipe', 'pipe'], shell: true })
  }
  const found = findShell({ env: variables })
  const { file, args } = 'shell' in found ? found.shell : { file: '/bin/sh', args: [] }
  // Its own process group, by which its programs are found too.
  const group = { ...options, detached: true }
  if (!NEEDS_INTERACTIVE.has(basename(file))) {
    return spawn(file, [...args, '-c', command], { ...group, stdio: ['ignore', 'pipe', 'pipe'] })
  }
  // An interactive shell first complains that it has no terminal, and its files can greet the person, so the output
  // counts only from the command on. The files can also have changed the folder.
  const line = `exec >&3 2>&4 3>&- 4>&-; builtin cd -- "$1" && ${command}`
  return spawn(file, [...args, '-i', '-c', line, file, root], { ...group, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
}

/** Where the command writes. */
const outputsOf = (child: ChildProcess): Readable[] => child.stdio.filter((stream) => stream instanceof Readable)

async function readResults(file: string, root: string): Promise<TestReport | null> {
  try {
    return (await stat(file)).size > MAX_REPORT_BYTES ? null : readReport(await readFile(file, 'utf8'), root)
  } catch {
    return null
  }
}

/** What the results alone do not say about a run that nobody stopped. */
function noteOf({ exit, failure, run }: Active, report: TestReport | null): string | null {
  if (failure !== null) {
    return failure
  }
  const ended = exit?.signal ? `was ended by ${exit.signal}` : `ended with code ${exit?.code}`
  const isFailed = exit?.code !== 0
  if (!report) {
    const unread = run.runner ? `The results of ${RUNNER_NAMES[run.runner]} could not be read. ` : ''
    return isFailed ? `${unread}The script ${ended}.` : unread.trim() || null
  }
  if (!isFailed || report.failed + report.brokenFiles > 0) {
    return null
  }
  const isEmpty = report.passed + report.skipped === 0
  return `${isEmpty ? 'No test ran' : 'No test failed'}, but the script ${ended}. The output says why.`
}

/** Runs the test script of the open project, one run at a time. */
export function createTests(options: {
  onUpdate: (root: string, run: TestRun) => void
  /** The variable with the key for thread titles. */
  titleKey: () => string
  onNotice?: (text: string) => void
  env?: () => NodeJS.ProcessEnv
}): Tests {
  const { onUpdate, titleKey, onNotice, env = () => process.env } = options
  let current: Active | null = null
  let isStarting = false
  let timesClosed = 0
  /** The programs of runs that did not end. */
  const leftovers = new Set<ProcessTree>()

  function publish(active: Active, fields: Partial<TestRun> = {}): void {
    clearTimeout(active.timer)
    active.timer = undefined
    const text = plainText(active.written)
    const isLong = text.length > MAX_TEST_OUTPUT
    const outputCut = active.run.outputCut || isLong
    active.run = { ...active.run, ...fields, output: isLong ? text.slice(-MAX_TEST_OUTPUT) : text, outputCut }
    if (current === active) {
      onUpdate(active.root, active.run)
    }
  }

  function write(active: Active, text: string): void {
    active.written += text
    if (active.written.length > MAX_TEST_OUTPUT * 2) {
      active.written = endOfOutput(active.written, MAX_TEST_OUTPUT)
      active.run = { ...active.run, outputCut: true }
    }
    active.timer ??= setTimeout(() => publish(active), OUTPUT_DELAY_MS)
  }

  /** Ends what is left of the run, reads its results and says how it went. */
  async function finish(active: Active): Promise<void> {
    const { tree, child, root, folder } = active
    const isGone = (await tree.end(END_TIMEOUT_MS)) === 'gone'
    const names = tree.shown().map(({ name, pid }) => `${name || 'program'} (${pid})`)
    const left = isGone
      ? null
      : `Some programs of the tests could not be stopped${names.length > 0 ? `: ${names.join(', ')}` : ''}.`
    if (left) {
      leftovers.add(tree)
      onNotice?.(left)
    }
    let timer: NodeJS.Timeout | undefined
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LAST_OUTPUT_MS)
    })
    await Promise.race([active.closed, waited])
    clearTimeout(timer)
    outputsOf(child).forEach((stream) => stream.destroy())
    const report = active.run.runner && (await readResults(join(folder, 'results.json'), root))
    await rm(folder, { recursive: true, force: true }).catch(() => undefined)
    const isFailed = active.exit?.code !== 0 || (report?.failed ?? 0) + (report?.brokenFiles ?? 0) > 0
    const note = active.isStopped ? null : noteOf(active, report)
    publish(active, {
      status: active.isStopped ? 'stopped' : isFailed ? 'failed' : 'passed',
      report,
      note: [note, left].filter(Boolean).join(' ') || null
    })
  }

  function end(active: Active): Promise<void> {
    active.ending ??= finish(active).catch((error: unknown) => {
      console.error(error)
      publish(active, { status: 'failed', note: 'Carbonide could not find out how the tests ended.' })
    })
    return active.ending
  }

  async function stop(active: Active): Promise<void> {
    // When the script has ended by itself, only the rest of its programs is still ending.
    if (!active.ending) {
      active.isStopped = true
      publish(active, { status: 'stopping' })
    }
    await end(active)
  }

  async function start(root: string, check: () => Promise<string | null>): Promise<TestStart> {
    const closedBefore = timesClosed
    const problem = (await check()) ?? folderProblem(root)
    if (problem !== null) {
      return { ok: false, error: problem }
    }
    const found = readTestScript(root)
    if ('error' in found) {
      return { ok: false, error: found.error }
    }
    const folder = await mkdtemp(join(tmpdir(), 'carbonide-tests-'))
    if (timesClosed !== closedBefore) {
      await rm(folder, { recursive: true, force: true })
      return { ok: false, error: 'The project or the window was closed before the tests started.' }
    }
    const runner = runnerOf(found.script)
    const command = testCommand(found.manager, runner ? reportArguments(runner, join(folder, 'results.json')) : [])
    const variables = env()
    const tag = randomUUID()
    const startedAt = Date.now()
    let child: ChildProcess
    try {
      child = startCommand(command, root, variables, testEnvironment(variables, titleKey(), tag))
    } catch (error) {
      await rm(folder, { recursive: true, force: true })
      return { ok: false, error: notStarted(error) }
    }
    const active: Active = {
      root,
      run: { status: 'running', runner, output: '', outputCut: false, report: null, note: null, changed: [] },
      written: '',
      child,
      process: child.pid === undefined ? null : { pid: child.pid, startedAt, held: true },
      tree: processTree(() => ({ roots: active.process ? [active.process] : [], tags: [`${TEST_TAG}=${tag}`] })),
      folder,
      exit: null,
      failure: null,
      isStopped: false,
      closed: new Promise((resolve) => child.once('close', () => resolve()))
    }
    for (const stream of outputsOf(child)) {
      stream.setEncoding('utf8')
      stream.on('data', (text: string) => write(active, text))
      stream.on('error', () => undefined)
    }
    child.on('error', (error) => {
      // A signal that failed is reported here too, and the script still runs then.
      if (child.pid === undefined) {
        active.failure = notStarted(error)
        void end(active)
      }
    })
    child.once('exit', (code, signal) => {
      active.exit = { code, signal }
      if (active.process) {
        active.process = { ...active.process, held: false, ended: true, oursUntil: Date.now() }
      }
      void end(active)
    })
    current = active
    publish(active)
    return { ok: true }
  }

  return {
    state: (root) => {
      const found = readTestScript(root)
      return {
        root,
        unavailable: 'error' in found ? found.error : null,
        run: current?.root === root ? current.run : null
      }
    },
    run: async (root, check) => {
      if (isStarting || isTestRunning(current?.run ?? null)) {
        return { ok: false, error: 'The tests are already running.' }
      }
      isStarting = true
      try {
        return await start(root, check)
      } catch (error) {
        return { ok: false, error: notStarted(error) }
      } finally {
        isStarting = false
      }
    },
    stop: async () => {
      if (current && isTestRunning(current.run)) {
        await stop(current)
      }
    },
    filesChanged: (root, paths) => {
      const active = current
      if (active?.root !== root) {
        return
      }
      const { changed } = active.run
      const next = [...new Set([...changed, ...paths.map((path) => projectRelativePath(root, path) ?? path)])]
      if (next.length > changed.length && changed.length < MAX_CHANGED) {
        publish(active, { changed: next.slice(0, MAX_CHANGED) })
      }
    },
    closeAll: async (except) => {
      timesClosed += 1
      const active = current
      const ending: Array<Promise<unknown>> = [...leftovers].map(async (tree) => {
        if ((await tree.end(END_TIMEOUT_MS, { later: true, giveUp: true })) === 'gone') {
          leftovers.delete(tree)
        }
      })
      if (active && active.root !== except) {
        // Nobody hears of this run any more.
        current = null
        if (isTestRunning(active.run)) {
          ending.push(stop(active))
        }
      }
      await Promise.all(ending)
    }
  }
}
