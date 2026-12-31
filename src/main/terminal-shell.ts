import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, isAbsolute, win32 } from 'node:path'
import { VENDOR_ENV_KEYS } from '../host/adapters/login'
import { APP_NAME } from '../shared/shell'

export type Shell = {
  file: string
  args: string[]
  /** What the process of the shell can be called in the list of processes. */
  names: string[]
}

export type ShellSearch = {
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** The shell in the account of the person, for an app that was started without one in its environment. */
  accountShell?: () => string | null
  isProgram?: (file: string) => boolean
}

function isProgramFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function shellOfAccount(): string | null {
  try {
    return userInfo().shell
  } catch {
    return null
  }
}

function shellAt(file: string, args: string[]): Shell {
  let real = file
  try {
    // `/bin/sh` is often a link, and the list of processes can show either name.
    real = realpathSync(file)
  } catch {
    // The name of the link is enough then.
  }
  return { file, args, names: [basename(file), basename(real)] }
}

/** The shell that the person uses. Says in plain words why there is none. */
export function findShell({
  env,
  platform = process.platform,
  accountShell = shellOfAccount,
  isProgram = isProgramFile
}: ShellSearch): { shell: Shell } | { error: string } {
  if (platform === 'win32') {
    const folders = (env.PATH ?? env.Path ?? '').split(';').filter((folder) => win32.isAbsolute(folder))
    const system = env.SystemRoot ?? 'C:\\Windows'
    const candidates = [
      ...folders.map((folder) => win32.join(folder, 'pwsh.exe')),
      win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ...(env.ComSpec ? [env.ComSpec] : [])
    ]
    const file = candidates.find(isProgram)
    return file
      ? { shell: { file, args: [], names: [win32.basename(file)] } }
      : { error: 'Neither PowerShell nor the command prompt was found on this computer.' }
  }
  const chosen = env.SHELL || accountShell()
  // Terminals on macOS start a login shell, because apps do not get the PATH of the person there.
  const args = platform === 'darwin' ? ['-l'] : []
  if (chosen) {
    return isAbsolute(chosen) && isProgram(chosen)
      ? { shell: shellAt(chosen, args) }
      : { error: `Your shell ${chosen} was not found, or it cannot be started.` }
  }
  const file = ['/bin/bash', '/bin/zsh', '/bin/sh'].find(isProgram)
  return file ? { shell: shellAt(file, args) } : { error: 'No shell was found on this computer.' }
}

/** What Carbonide, its launcher and npm set for themselves. */
const OWN_VARIABLES =
  /^(?:CARBONIDE_\w*|ELECTRON_(?:RUN_AS_NODE|RENDERER_URL|EXEC_PATH|CLI_ARGS|NO_ATTACH_CONSOLE)|NODE_ENV_ELECTRON_VITE|INIT_CWD|npm_\w*)$/
/** They describe the terminal that Carbonide was started from. */
const OUTER_TERMINAL =
  /^(?:TMUX|TMUX_PANE|STY|WINDOW|WINDOWID|TERMCAP|COLUMNS|LINES|TERM_PROGRAM\w*|TERM_SESSION_ID|VTE_VERSION|WT_SESSION|WT_PROFILE_ID)$/i
const AGENT_KEYS = new Set(Object.values(VENDOR_ENV_KEYS).flat())

/**
 * The environment of the shell: the one of the person, without the secrets that Carbonide holds for itself or its agents.
 * `titleKey` is the variable with the key for thread titles. A shell that sets one of them in its own files still has it.
 */
export function shellEnvironment(
  env: NodeJS.ProcessEnv,
  titleKey: string,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const secret = new Set([...AGENT_KEYS, titleKey].map((name) => name.toUpperCase()))
  const kept = Object.entries(env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined &&
      !secret.has(entry[0].toUpperCase()) &&
      !OWN_VARIABLES.test(entry[0]) &&
      !OUTER_TERMINAL.test(entry[0])
  )
  const result: Record<string, string> = {
    ...Object.fromEntries(kept),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: APP_NAME
  }
  if (platform === 'darwin' && !result.LANG && !result.LC_ALL && !result.LC_CTYPE) {
    // An app that was opened from the Finder has no language, and programs then break every letter with an accent.
    result.LANG = 'en_US.UTF-8'
  }
  return result
}

/** Why the folder cannot be used, or null. */
export function folderProblem(folder: string): string | null {
  try {
    return statSync(folder).isDirectory() ? null : `The project folder ${folder} is not a folder any more.`
  } catch {
    return `The project folder ${folder} was not found.`
  }
}
