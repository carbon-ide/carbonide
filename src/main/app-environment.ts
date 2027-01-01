import { spawn } from 'node:child_process'
import { delimiter, isAbsolute } from 'node:path'
import { findShell, type Shell } from './terminal-shell'

/** A shell that is not done by then does not hold up the window any longer. */
const SHELL_TIMEOUT_MS = 5000
/** The files of the shell can print anything, so the answer stands between two of these. */
const MARK = '__CARBONIDE_PATH__'
/** They read `.bashrc` and `.zshrc`, where many people set up their programs, only when they are interactive. */
const SHELL_ARGS = ['-i', '-l', '-c']
/** `tcsh` takes `-l` only alone. It reads `.tcshrc` or `.cshrc` without it. */
const CSH_ARGS = ['-i', '-c']

/** What the start script of an AppImage puts folders of the AppImage into. */
const APPIMAGE_LISTS = ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']
const APPIMAGE_VARIABLES = ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD']

/**
 * Takes out what an AppImage adds for itself. The terminals, the tests, git and the agents would get it too, and load the
 * libraries of Carbonide instead of the ones of the system. Returns the AppImage file, or null for any other app.
 */
export function leaveAppImage(env: NodeJS.ProcessEnv): string | null {
  const { APPDIR: folder, APPIMAGE: file } = env
  if (!folder || !file) {
    return null
  }
  for (const name of APPIMAGE_LISTS) {
    const kept = (env[name] ?? '').split(':').filter((entry) => entry && entry !== folder && !entry.startsWith(`${folder}/`))
    if (kept.length > 0) {
      env[name] = kept.join(':')
    } else {
      delete env[name]
    }
  }
  for (const name of APPIMAGE_VARIABLES) {
    delete env[name]
  }
  return file
}

/** The folders of the shell come first, in the order of the person. */
export function joinPaths(fromShell: string, current: string): string {
  const folders = [...fromShell.split(delimiter), ...current.split(delimiter)]
  return [...new Set(folders.filter((folder) => isAbsolute(folder)))].join(delimiter)
}

/** Prints with what is built into the shell, because its PATH may lead to no other program. */
function probeArgs({ names }: Shell): string[] {
  return names.some((name) => /^(?:bsd-|t)?csh$/.test(name))
    ? [...CSH_ARGS, `echo ${MARK}; echo "$PATH"; echo ${MARK}`]
    : [...SHELL_ARGS, `printf '%s\\n' ${MARK} "$PATH" ${MARK}`]
}

/** Asks the shell of the person for its PATH. Null when it does not answer in time. */
export function readShellPath(
  env: NodeJS.ProcessEnv,
  { shell, timeoutMs = SHELL_TIMEOUT_MS }: { shell?: Shell; timeoutMs?: number } = {}
): Promise<string | null> {
  const found = shell ? { shell } : findShell({ env })
  if (!('shell' in found)) {
    return Promise.resolve(null)
  }
  const { file } = found.shell
  const args = probeArgs(found.shell)
  return new Promise((resolve) => {
    // Its own process group, so it cannot take over a terminal that Carbonide was started from.
    const child = spawn(file, args, {
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    let output = ''
    const answer = (): void => {
      child.stdout.destroy()
      const [, path = '', after] = output.split(MARK)
      // Only the line breaks around it go, because the name of a folder can end with a space.
      resolve((after !== undefined && path.replace(/^\n|\n$/g, '')) || null)
    }
    const ended = (): void => {
      clearTimeout(timer)
      answer()
    }
    // It also ends a shell that has answered but hangs in its logout files.
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        // It has ended just now.
      }
      answer()
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (text: string) => {
      output += text
      // A program that the files of the shell left in the background can keep the output open.
      if (output.split(MARK).length > 2) {
        answer()
      }
    })
    child.on('error', ended)
    child.on('close', ended)
  })
}

/**
 * An app that was opened from the Finder or a menu gets a short PATH without the programs that the person installed. This
 * gives it the PATH of their shell, which the terminals, the tests, git and the agents then get from here.
 */
export async function takeShellPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  read: (env: NodeJS.ProcessEnv) => Promise<string | null> = readShellPath
): Promise<void> {
  if (platform === 'win32') {
    // Windows gives every app the same PATH.
    return
  }
  // `spawn` throws some errors at once, such as for a program of another processor. The window has to open anyway.
  const path = await read(env).catch(() => null)
  if (path) {
    env.PATH = joinPaths(path, env.PATH ?? '')
  }
}
