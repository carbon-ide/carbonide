import { spawn } from 'node:child_process'
import { processTree, type ProcessRoot } from '../host/process-tree'
import type { CloneProgress } from '../shared/start'

const END_MS = 5000
const MAX_ERROR_LINES = 4

/** The environment of the app can point Git at another repository. */
const OTHER_REPOSITORY = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR']

export type GitOptions = {
  cwd: string
  signal?: AbortSignal
  /** Every line that Git writes about its work. */
  onLine?: (line: string) => void
  /** Added to the environment of Git. */
  env?: NodeJS.ProcessEnv
}

function gitEnvironment(added: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !OTHER_REPOSITORY.includes(name)))
  return {
    ...env,
    LC_ALL: 'C',
    // Nobody could answer a question in a terminal. The credential helpers of the user still work.
    GIT_TERMINAL_PROMPT: '0',
    // This also holds for a redirect and for an address that the user's Git configuration replaces.
    GIT_ALLOW_PROTOCOL: 'https:ssh',
    ...added
  }
}

function failureText(lines: string[]): string {
  const text = lines.join('\n')
  if (/could not read (Username|Password)|Authentication failed|Permission denied \(publickey/i.test(text)) {
    return 'Git could not sign in to this repository. Sign in with Git on this computer, then try again.'
  }
  // Git only says that the connection failed. The reason is in the lines of ssh before that, mostly without a prefix.
  const lost = lines.findIndex((line) => line.startsWith('fatal: Could not read from remote repository'))
  const told =
    lost > 0
      ? lines.slice(0, lost + 1).filter((line) => !line.startsWith('Cloning into '))
      : lines.filter((line) => /^(fatal|error|ERROR|remote|ssh):/.test(line))
  return (told.length > 0 ? told : lines).slice(-MAX_ERROR_LINES).join(' ') || 'Git stopped without saying why.'
}

/** Runs Git without a shell. An abort ends it with everything that it started, and rejects once that is done. */
export function runGit(args: string[], { cwd, signal, onLine, env }: GitOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const startedAt = Date.now()
    const child = spawn('git', args, {
      cwd,
      env: gitEnvironment(env),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      // A group of its own, so the helpers of Git can be ended with it. Without a terminal, ssh cannot wait for an answer.
      detached: process.platform !== 'win32'
    })
    const root: ProcessRoot | null = child.pid === undefined ? null : { pid: child.pid, startedAt, held: true }
    const lines: string[] = []
    let rest = ''
    const takeLine = (line: string): void => {
      const text = line.trim()
      if (text) {
        onLine?.(text)
        // Progress is not a reason for a failure.
        if (!/\d+% \(/.test(text)) {
          lines.push(text)
          lines.splice(0, lines.length - 50)
        }
      }
    }
    const closed = new Promise<void>((done) => {
      child.once('close', () => done())
      child.once('error', () => done())
    })
    const onAbort = (): void => {
      const ending = root ? processTree(() => ({ roots: [root], tags: [] })).end(END_MS) : Promise.resolve()
      void ending
        .then(() => Promise.race([closed, new Promise((done) => setTimeout(done, END_MS).unref())]))
        .finally(() => reject(signal?.reason))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      // Git ends a line of progress with a carriage return.
      const parts = (rest + chunk).split(/[\r\n]/)
      rest = parts.pop() ?? ''
      parts.forEach(takeLine)
    })
    child.once('exit', () => {
      if (root) {
        root.ended = true
      }
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      signal?.removeEventListener('abort', onAbort)
      reject(error.code === 'ENOENT' ? new Error('Git is not installed. Install Git, then try again.') : error)
    })
    child.once('close', (code) => {
      if (signal?.aborted) {
        // The abort answers when all of the helpers are gone.
        return
      }
      signal?.removeEventListener('abort', onAbort)
      takeLine(rest)
      if (code === 0) {
        resolve()
      } else {
        reject(new Error(failureText(lines)))
      }
    })
  })
}

/** Reads a line such as `Receiving objects:  45% (9/20), 1.2 MiB`. Null for a line that says something else. */
export function readProgress(line: string): CloneProgress | null {
  const [, step, percent] = /^(?:remote: )?([A-Z][a-z]+ (?:objects|deltas|files)):\s+(?:(\d+)%|\d)/.exec(line) ?? []
  return step ? { step, percent: percent === undefined ? null : Number(percent) } : null
}
