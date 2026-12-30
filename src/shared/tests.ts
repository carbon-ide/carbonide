/** The messages between the window and the main process about the tests of the open project. Agents get none of them. */

/** The runners whose results Carbonide can read. */
export type TestRunner = 'vitest' | 'jest'

export type TestStatus = 'passed' | 'failed' | 'skipped'

export type TestCase = {
  /** With the names of the groups around it. */
  name: string
  status: TestStatus
  /** Why it failed. */
  message: string | null
  /** The line of the file where it failed, from 1. */
  line: number | null
}

export type TestFile = {
  /** Relative to the project, with slashes. The whole path for a file outside of it. */
  path: string
  /** Whether the file is in the project, so that it can be opened. */
  inProject: boolean
  passed: number
  failed: number
  skipped: number
  tests: TestCase[]
  /** Why the file itself failed, such as an import that does not work. */
  problem: { message: string; line: number | null } | null
}

export type TestReport = {
  passed: number
  failed: number
  skipped: number
  /** Files that failed without a failed test in them. */
  brokenFiles: number
  /** Files with a failure come first. */
  files: TestFile[]
  /** How many tests are counted but not listed, because there are too many. */
  unlisted: number
}

export type TestRun = {
  /** `running` until everything that the script started has ended. */
  status: 'running' | 'stopping' | 'passed' | 'failed' | 'stopped'
  /** Null for a runner that Carbonide does not know. Then only the output says what happened. */
  runner: TestRunner | null
  /** The end of what the script wrote, as plain text. */
  output: string
  /** The start of the output is not there, because it was too long. */
  outputCut: boolean
  report: TestReport | null
  /** What the person should know about this run besides its results. */
  note: string | null
  /** The files that changed since the run started, relative to the project. Not more than `MAX_CHANGED`. */
  changed: string[]
}

export type TestState = {
  root: string
  /** Why the tests cannot run, in one line, or null when they can. */
  unavailable: string | null
  run: TestRun | null
}

export type TestStart = { ok: true } | { ok: false; error: string }

/** The most characters of output that are kept. */
export const MAX_TEST_OUTPUT = 200_000
export const MAX_CHANGED = 100

export const NO_TEST_SCRIPT = 'The package.json of this project has no test script.'

export type TestsApi = {
  /** Reads whether the project has a test script. Never starts it. Null when that project is not open. */
  get: (root: string) => Promise<TestState | null>
  /** Runs the test script of the open project. */
  run: (root: string) => Promise<TestStart>
  /** Ends the script with everything it started. Answers when that is done. */
  stop: () => Promise<void>
  onUpdated: (listener: (update: { root: string; run: TestRun }) => void) => () => void
}

export function isTestRunning(run: TestRun | null): boolean {
  return run?.status === 'running' || run?.status === 'stopping'
}
