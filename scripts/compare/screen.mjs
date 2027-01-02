// Builds and starts `screen.swift`, and keeps what it saw last.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const SOURCE = fileURLToPath(new URL('screen.swift', import.meta.url))

/** Builds the program once for each version of its source. */
export function buildScreen(folder) {
  const hash = createHash('sha256').update(readFileSync(SOURCE)).digest('hex').slice(0, 12)
  const program = join(folder, `screen-${hash}`)
  if (!existsSync(program)) {
    mkdirSync(folder, { recursive: true })
    try {
      execFileSync('xcrun', ['swiftc', '-O', '-swift-version', '5', SOURCE, '-o', program], { stdio: 'inherit' })
    } catch {
      throw new Error('The program that reads the screen could not be built. It needs the command line tools of Xcode: xcode-select --install')
    }
  }
  return program
}

/** `input` and `output` are those of the program. */
export function connectScreen({ input, output }) {
  const waiting = new Map()
  let latest = null
  let lastId = 0
  let problem = null
  let wake = () => undefined
  let greet
  const greeting = new Promise((done) => {
    greet = done
  })
  const end = (reason) => {
    problem ??= new Error(reason)
    waiting.forEach(({ failed }) => failed(problem))
    waiting.clear()
    greet({ ready: false, missing: [] })
    wake()
  }
  const lines = createInterface({ input: output })
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    if (message.look) {
      latest = message.look
      wake()
    } else if (message.stopped) {
      end(`The screen can no longer be read: ${message.stopped}`)
    } else if (message.ready !== undefined) {
      greet(message)
    } else {
      const { done, failed } = waiting.get(message.id) ?? {}
      waiting.delete(message.id)
      if (message.error) {
        failed?.(new Error(message.error))
      } else {
        done?.()
      }
    }
  })
  lines.on('close', () => end('The program that reads the screen has ended.'))
  input.on('error', () => undefined)

  return {
    greeting,
    /** The newest picture: its time, and its lines of text with their places. */
    latest: () => latest,
    /** Waits for the next picture, but not longer than this. */
    async change(ms) {
      if (!problem) {
        await new Promise((done) => {
          const timer = setTimeout(done, ms)
          wake = () => {
            clearTimeout(timer)
            done()
          }
        })
      }
      if (problem) {
        throw problem
      }
    },
    command(name, options = {}) {
      if (problem) {
        return Promise.reject(problem)
      }
      lastId += 1
      const id = lastId
      return new Promise((done, failed) => {
        waiting.set(id, { done, failed })
        input.write(`${JSON.stringify({ ...options, do: name, id })}\n`)
      })
    }
  }
}

export async function startScreen(folder) {
  const child = spawn(buildScreen(folder), { stdio: ['pipe', 'pipe', 'inherit'] })
  child.on('error', () => undefined)
  const screen = connectScreen({ input: child.stdin, output: child.stdout })
  const { ready, missing } = await screen.greeting
  if (!ready) {
    throw new Error(
      missing.length === 0
        ? 'The program that reads the screen did not start.'
        : `Allow your terminal app under System Settings > Privacy & Security > ${missing.join(', and under ')}. Then quit the terminal app, open it again, and start this again.`
    )
  }
  return { ...screen, stop: () => child.kill() }
}
