import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The names that `tmpdir()` reads, on Linux and macOS and then on Windows.
const TEMP_VARIABLES = ['TMPDIR', 'TEMP', 'TMP']
const RUN_FOLDER = /^carbonide-test-run-(\d+)-/

/**
 * Gives each test run its own temporary folder, and removes it when the run ends. The tests make thousands of folders,
 * many with a whole git repository inside. Left in the shared folder, they use up every inode on the disk.
 */
export default function setup(): () => void {
  const shared = tmpdir()
  removeStoppedRuns(shared)
  const root = mkdtempSync(join(shared, `carbonide-test-run-${process.pid}-`))
  const before = TEMP_VARIABLES.map((name) => [name, process.env[name]] as const)
  // The workers start after this, and get these values from this process.
  for (const name of TEMP_VARIABLES) {
    process.env[name] = root
  }

  return () => {
    for (const [name, value] of before) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
    remove(root)
  }
}

/** A run that was killed could not remove its folder. The folders of runs that still go on are kept. */
function removeStoppedRuns(shared: string): void {
  for (const name of readdirSync(shared)) {
    const pid = RUN_FOLDER.exec(name)?.[1]
    if (pid && !isRunning(Number(pid))) {
      remove(join(shared, name))
    }
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Any other error, such as EPERM, is about a process that exists.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function remove(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch (error) {
    // The results of the tests are still right, so this must not fail the run.
    console.warn(`Could not remove the temporary folder of a test run: ${folder}`, error)
  }
}
