import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { hasEnded } from './process-tree'

/** Shorter than the limit of a test, so a wait that fails says what it waited for. */
const READY_MS = 15_000

/** Read before a test changes the platform. */
const { platform } = process

/**
 * A program that ignores its closed input, every message and SIGTERM. It starts another one like it, in a process group
 * of its own, as agents do for their commands. Both write their numbers into a file. They end by themselves after a
 * minute, so a failed test does not leave them behind. The other one can have no tags, like a process whose environment
 * cannot be read.
 */
function stubbornProgram(pidFile: string, withoutTags: boolean): string {
  const child = `process.on('SIGTERM', () => {}); setTimeout(() => process.exit(), 60000);`
  return `
    process.on('SIGTERM', () => {})
    process.stdin.on('error', () => {}).resume()
    setTimeout(() => process.exit(), 60000)
    const announce = "require('node:fs').appendFileSync(" + ${JSON.stringify(JSON.stringify(pidFile))} + ", process.pid + ' ');"
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)} + announce], {
      stdio: 'ignore',
      detached: process.platform !== 'win32',
      env: ${withoutTags ? '{}' : 'process.env'}
    })
    eval(announce)`
}

/**
 * By the same rule as the process list of the host, a process that has ended does not count while its parent has not read
 * the exit code. For an orphan that is the init process, which can be late on a busy computer.
 */
export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (platform === 'win32') {
    return true
  }
  if (platform !== 'linux') {
    const { stdout, status } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
    // Without a line it was removed after the signal. Without `ps` nothing shows that it ended.
    return status === null || (stdout.trim() !== '' && !hasEnded(stdout.trim()))
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1')
    // The command is in parentheses and can contain spaces and parentheses itself.
    return !hasEnded(stat.slice(stat.lastIndexOf(')') + 2))
  } catch (error) {
    // It was removed after the signal. Any other failure does not show that it ended.
    return !['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')
  }
}

export type Stubborn = {
  script: string
  /** The numbers of both processes, once they ignore signals. */
  started: () => Promise<number[]>
  cleanUp: () => void
}

export function writeStubborn({ withoutTags = false } = {}): Stubborn {
  const dir = mkdtempSync(join(tmpdir(), 'carbonide-stubborn-'))
  const pidFile = join(dir, 'pids')
  const script = join(dir, 'stubborn.cjs')
  writeFileSync(script, stubbornProgram(pidFile, withoutTags))
  const read = (): number[] =>
    existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split(' ').filter(Boolean).map(Number) : []
  return {
    script,
    started: () =>
      vi.waitFor(
        () => {
          const pids = read()
          if (pids.length < 2) {
            throw new Error(`Only ${pids.length} of 2 stubborn processes run.`)
          }
          return pids
        },
        { timeout: READY_MS, interval: 20 }
      ),
    cleanUp: () => {
      for (const pid of read().filter(isRunning)) {
        process.kill(pid, 'SIGKILL')
      }
    }
  }
}

/** Starts the program. The first number is the one that started the other. */
export async function startStubborn(): Promise<{ pids: number[]; cleanUp: () => void }> {
  const { script, started, cleanUp } = writeStubborn()
  const root = spawn(process.execPath, [script], { stdio: ['pipe', 'ignore', 'ignore'] })
  const pids = await started()
  return { pids: [root.pid ?? 0, ...pids.filter((pid) => pid !== root.pid)], cleanUp }
}
