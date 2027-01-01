import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

/** How much of the output of one host is kept, in bytes. */
export const MAX_HOST_OUTPUT = 64 * 1024
export const MAX_CRASH_FILES = 10
/** How long output that was written just before the exit may take to arrive. */
const LAST_OUTPUT_MS = 200
const MAX_LINE = 300
const CRASH_FILE = /^host-crash-.*\.log$/
const ERROR_LINE = /^\s*(Uncaught\s+)?[\w.]*(Error|Exception)\b/

/** What of the diagnostic report of Node goes into a crash file. The rest has the environment, which can hold keys. */
const REPORT_PARTS = ['javascriptStack', 'nativeStack', 'javascriptHeap', 'resourceUsage'] as const

/** Why V8 ended a host, for example because it had no memory left. */
export type FatalError = {
  /** One line for the console. */
  message: string
  /** The text for the crash file. */
  details: string
}

/** Reads what Electron says about a fatal error of V8: where it was, and the diagnostic report of Node as JSON. */
export function readFatalError(location: string, report: string): FatalError {
  let parts: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(report)
    parts = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    // The location alone still says something.
  }
  const event = (parts.header as { event?: unknown } | null | undefined)?.event
  const reason = [typeof event === 'string' ? event : '', location].filter(Boolean).join(' at ')
  const message = `FatalError: ${reason || 'V8 could not continue'}`
  const kept = Object.fromEntries(REPORT_PARTS.flatMap((name) => (name in parts ? [[name, parts[name]]] : [])))
  const details = Object.keys(kept).length > 0 ? `${message}\n${JSON.stringify(kept, null, 2)}` : message
  return { message: message.replace(/\s+/g, ' ').slice(0, MAX_LINE), details }
}

export type HostOutput = {
  /** Both streams, in the order in which they arrived. */
  text: () => string
  /** The last line on stderr that names an error, or else its last line. Null when it is empty. */
  lastError: () => string | null
  /** Call this when the exit is reported. Resolves once the last output had time to arrive. */
  finish: () => Promise<void>
}

/** Reads the output of a host for as long as it runs, so a full pipe never blocks it, and keeps the end. */
export function readHostOutput(host: {
  stdout?: NodeJS.ReadableStream | null
  stderr?: NodeJS.ReadableStream | null
}): HostOutput {
  const chunks: Array<{ isError: boolean; data: Buffer }> = []
  let size = 0

  function keep(isError: boolean, data: Buffer): void {
    chunks.push({ isError, data })
    size += data.length
    for (let first = chunks[0]; first && size > MAX_HOST_OUTPUT; first = chunks[0]) {
      const extra = Math.min(size - MAX_HOST_OUTPUT, first.data.length)
      size -= extra
      if (extra === first.data.length) {
        chunks.shift()
      } else {
        // A copy, because a part of a buffer keeps all of it in memory.
        first.data = Buffer.from(first.data.subarray(extra))
      }
    }
  }

  const sources = [host.stdout, host.stderr].flatMap((stream) => {
    if (!stream) {
      return []
    }
    // Read now, because Electron sets both streams of the host to null once it has reported the exit.
    const isError = stream === host.stderr
    const onData = (data: Buffer | string): void => keep(isError, Buffer.from(data))
    // A stream that breaks has no more output. Without a listener the error would end the main process.
    const onError = (): void => undefined
    const listen = (): void => {
      stream.off('data', onData).on('data', onData)
      stream.off('error', onError).on('error', onError)
    }
    listen()
    return [{ listen }]
  })

  const read = (onlyErrors: boolean): string =>
    Buffer.concat(chunks.flatMap(({ isError, data }) => (isError || !onlyErrors ? [data] : []))).toString('utf8')

  return {
    text: () => read(false),
    lastError: () => {
      const lines = stripVTControlCharacters(read(true))
        .split(/[\r\n]+/)
        .map((line) => line.trim())
        // Node ends its report of an uncaught error with its version.
        .filter((line) => line && !/^Node\.js v\d/.test(line))
      const line = lines.filter((entry) => ERROR_LINE.test(entry)).at(-1) ?? lines.at(-1)
      return line ? line.slice(0, MAX_LINE) : null
    },
    finish: async () => {
      // Electron removes every listener right after it reports the exit.
      process.nextTick(() => sources.forEach(({ listen }) => listen()))
      await new Promise((resolve) => setTimeout(resolve, LAST_OUTPUT_MS))
    }
  }
}

/**
 * Writes one crash file and removes the oldest ones. Resolves with its path, or with null when it could not be written.
 * A folder on a slow or lost drive can hold this up for as long as the system waits for it.
 */
export async function writeCrashFile(
  folder: string,
  crash: { at: Date; code: number; output: string; memory?: string[] }
): Promise<string | null> {
  const time = crash.at.toISOString()
  const name = `host-crash-${time.replace(/[:.]/g, '-')}.log`
  const path = join(folder, name)
  try {
    await mkdir(folder, { recursive: true })
    // The output can name files and projects, so other users may not read it.
    // The memory comes before the output, which ends with the error.
    const memory = crash.memory?.length ? `Memory before the crash:\n${crash.memory.join('\n')}\n\n` : ''
    await writeFile(path, `Time: ${time}\nExit code: ${crash.code}\n\n${memory}${crash.output}`, { mode: 0o600 })
  } catch {
    return null
  }
  try {
    // The names sort by time. The new file stays also when the clock was set back.
    const older = (await readdir(folder))
      .filter((entry) => CRASH_FILE.test(entry) && entry !== name)
      .sort()
    for (const entry of older.slice(0, Math.max(0, older.length + 1 - MAX_CRASH_FILES))) {
      await rm(join(folder, entry), { force: true })
    }
  } catch {
    // The next crash tries again.
  }
  return path
}

/** The line in the console panel. */
export function crashLine(code: number, lastError: string | null, path: string | null): string {
  return [
    `The background process stopped and was restarted (exit code ${code}).`,
    ...(lastError ? [`Last error: ${lastError}`] : []),
    ...(path ? [`Crash file: ${path}`] : [])
  ].join(' ')
}
