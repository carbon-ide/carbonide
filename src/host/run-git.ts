import { execFile, spawnSync } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'

const GIT_SAFE_ARGS = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  // `git log` would run the project's own `gpg.program`, and print the signature before the commit.
  '-c',
  'log.showSignature=false',
  // git-lfs runs commands named in the project's own .git/config.
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.clean=',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.required=false'
]

/** The patch of a large change can be much longer than any list of files. */
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024

export type GitResult = { ok: boolean; stdout: string; stderr: string; missing: boolean; status: number | null }

function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: 'C', GIT_ALLOW_PROTOCOL: 'none', ...env }
}

/** Runs git without the hooks and the helper commands that a project can configure. */
export function git(
  repoCwd: string,
  args: string[],
  timeout?: number,
  input?: string | Buffer,
  env?: NodeJS.ProcessEnv
): GitResult {
  const result = gitUntrimmed(repoCwd, args, timeout, input, env)
  // Porcelain -z records can start with a space. Trimming would drop that status byte.
  return args.includes('-z') ? result : { ...result, stdout: result.stdout.trim() }
}

/** Like `git`, for output where the spaces at the end count, such as a patch. */
export function gitUntrimmed(
  repoCwd: string,
  args: string[],
  timeout = 20_000,
  input?: string | Buffer,
  env: NodeJS.ProcessEnv = {}
): GitResult {
  const result = spawnSync('git', ['-C', repoCwd, ...GIT_SAFE_ARGS, ...args], {
    cwd: tmpdir(),
    env: gitEnv(env),
    encoding: 'utf8',
    timeout,
    input,
    maxBuffer: MAX_OUTPUT_BYTES,
    windowsHide: true
  })
  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout ?? '',
    stderr:
      errorCode === 'ETIMEDOUT'
        ? `Git took longer than ${timeout / 1000} seconds.`
        : (result.stderr || result.error?.message || '').trim(),
    missing: errorCode === 'ENOENT' || (result.status !== 0 && gitIsMacosStub(result.stderr ?? ''))
  }
}

/** Like `gitUntrimmed`, but the host goes on with other work meanwhile. Rejects when the signal ends it. */
export function gitInBackground(repoCwd: string, args: string[], signal: AbortSignal, timeout = 20_000): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', repoCwd, ...GIT_SAFE_ARGS, ...args],
      { cwd: tmpdir(), env: gitEnv({}), encoding: 'utf8', timeout, signal, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
      (error, stdout, stderr) => {
        if (signal.aborted) {
          reject(signal.reason)
          return
        }
        const status = !error ? 0 : typeof error.code === 'number' ? error.code : null
        resolve({
          ok: !error,
          status,
          stdout,
          stderr: error?.killed ? `Git was stopped before it was done.` : (stderr || error?.message || '').trim(),
          missing: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' || (error !== null && gitIsMacosStub(stderr))
        })
      }
    )
  })
}

/** Like `git`, for output that is not text. Null when git failed. */
export function gitBytes(repoCwd: string, args: string[], input: string): Buffer | null {
  const result = spawnSync('git', ['-C', repoCwd, ...GIT_SAFE_ARGS, ...args], {
    cwd: tmpdir(),
    env: gitEnv({}),
    input,
    maxBuffer: Infinity,
    windowsHide: true
  })
  return result.status === 0 ? result.stdout : null
}

/** Lets git write its output straight to a new file, so a large object never has to fit in memory. */
export function gitToFile(repoCwd: string, args: string[], file: string): boolean {
  const fd = openSync(file, 'wx')
  try {
    const result = spawnSync('git', ['-C', repoCwd, ...GIT_SAFE_ARGS, ...args], {
      cwd: tmpdir(),
      env: gitEnv({}),
      stdio: ['ignore', fd, 'ignore'],
      windowsHide: true
    })
    return result.status === 0
  } finally {
    closeSync(fd)
  }
}

/** The filters, hooks and conditional includes in the project's own git config, each as its scope, a tab and its key. */
export function localGitFilters(gitRoot: string): string[] {
  const listed = git(gitRoot, ['config', '--show-scope', '--name-only', '--get-regexp', '^(filter|hook|includeif)\\.'])
  // git config exits 1 when no key matches. Any other failure must not be treated as a clean repo.
  if (listed.status === 1) {
    return []
  }
  if (!listed.ok) {
    throw new Error(listed.stderr || 'The repository git config could not be checked for filters, hooks, or includes.')
  }
  return listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('local\t') || line.startsWith('worktree\t'))
    // `git` turns these four off, and `git lfs install --local` writes them.
    // The match stays case-sensitive: filter.LFS is a different driver.
    // A driver name can contain whitespace, so only these four exact keys are exempt.
    .filter((line) => !/^\w+\tfilter\.lfs\.(clean|smudge|process|required)$/.test(line))
}

// macOS ships a /usr/bin/git that only reports that the Command Line Tools are not installed.
function gitIsMacosStub(stderr: string): boolean {
  return /^xcode-select: .*no developer tools were found|^xcrun: error: invalid active developer path/im.test(stderr)
}
