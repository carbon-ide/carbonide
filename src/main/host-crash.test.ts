import { fork, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HOST_MESSAGE } from '../shared/ipc'
import { createHostRuntime } from './host'
import {
  crashLine,
  MAX_CRASH_FILES,
  MAX_HOST_OUTPUT,
  readFatalError,
  readHostOutput,
  writeCrashFile
} from './host-crash'

const cleanUp: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanUp.splice(0).map((end) => end()))
})

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'carbonide-crash-'))
}

/** Answers a heartbeat, ends when it is asked to, and does what a test sends it as code. */
const HOST = `
  process.on('message', ({ request, message, code }) => {
    if (code) eval(code)
    if (message?.type === '${HOST_MESSAGE.shutdown}') process.exit(1)
    if (request) process.send({ id: request.id, type: 'heartbeat', payload: { at: 1, count: 7 } })
  })`

function startHost(logsDir: string, memoryLines?: () => string[]) {
  const script = join(tempDir(), 'host.cjs')
  writeFileSync(script, HOST)
  const hosts: ChildProcess[] = []
  /** What the runtime sees of each host. */
  const children: EventEmitter[] = []
  const notices: string[] = []
  const runtime = createHostRuntime({
    logsDir,
    memoryLines,
    processTree: () => ({ remember: async () => undefined, end: async () => 'gone', left: () => [], shown: () => [] }),
    createChannel: () => {
      const port = Object.assign(new EventEmitter(), {
        start: () => undefined,
        postMessage: ({ request }: { request: unknown }) => void hosts.at(-1)?.send({ request })
      })
      queueMicrotask(() => hosts.at(-1)?.on('message', (data) => port.emit('message', { data })))
      return { port1: {} as never, port2: port as never }
    },
    fork: () => {
      const host = fork(script, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      hosts.push(host)
      const child = new EventEmitter()
      children.push(child)
      host.on('exit', (code) => {
        child.emit('exit', code ?? 1)
        // As Electron does.
        host.stdout?.removeAllListeners('data')
        host.stderr?.removeAllListeners('data')
        Object.assign(child, { stdout: null, stderr: null })
      })
      return Object.assign(child, {
        stdout: host.stdout,
        stderr: host.stderr,
        kill: () => host.kill(),
        postMessage: (message: unknown) => void host.send({ message })
      })
    }
  })
  runtime.onNotice((text) => notices.push(text))
  cleanUp.push(async () => {
    // A host that is killed before the stop counts as crashed, and the runtime would start another one.
    await runtime.stop()
    hosts.forEach((host) => host.kill('SIGKILL'))
  })
  runtime.start()
  return { runtime, hosts, children, notices }
}

describe('a host process that crashes', () => {
  it('gives one crash file and one console line, and the next host works', async () => {
    const logsDir = join(tempDir(), 'logs')
    const { runtime, hosts, notices } = startHost(logsDir)
    await runtime.heartbeat()
    hosts[0]?.send({ code: `console.log('loading'); setTimeout(() => { throw new TypeError('no graph') })` })
    await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 10_000 })
    const files = readdirSync(logsDir)
    expect(files).toHaveLength(1)
    const path = join(logsDir, files[0] ?? '')
    expect(notices).toEqual([
      `The background process stopped and was restarted (exit code 1). Last error: TypeError: no graph Crash file: ${path}`
    ])
    const text = readFileSync(path, 'utf8')
    expect(text).toMatch(/^Time: \d{4}-\d\d-\d\dT[\d:.]+Z\nExit code: 1\n/)
    expect(text).toContain('loading')
    expect(text).toContain('TypeError: no graph\n    at ')
    expect(hosts).toHaveLength(2)
    await expect(runtime.heartbeat()).resolves.toEqual({ at: 1, count: 7 })
    expect(notices).toHaveLength(1)
  })

  it('puts the last lines about the memory into the crash file, before the output', async () => {
    const logsDir = join(tempDir(), 'logs')
    const lines = ['[memory] 612 MB: window 310', '[memory] 900 MB: window 320']
    const { runtime, hosts, notices } = startHost(logsDir, () => lines)
    await runtime.heartbeat()
    hosts[0]?.send({ code: `console.error('last words'); process.exit(3)` })
    await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 10_000 })
    const text = readFileSync(join(logsDir, readdirSync(logsDir)[0] ?? ''), 'utf8')
    expect(text).toContain(`Exit code: 3\n\nMemory before the crash:\n${lines.join('\n')}\n\nlast words\n`)
  })

  it('says why V8 ended the host, but saves nothing from the environment', async () => {
    const logsDir = join(tempDir(), 'logs')
    const { runtime, children, hosts, notices } = startHost(logsDir)
    await runtime.heartbeat()
    vi.stubEnv('CARBONIDE_TEST_KEY', 'secret-key')
    const report = process.report.getReport() as { header: { event: string } }
    vi.unstubAllEnvs()
    expect(JSON.stringify(report)).toContain('secret-key')
    report.header.event = 'Reached heap limit'
    children[0]?.emit('error', 'FatalError', 'v8::Heap', JSON.stringify(report))
    hosts[0]?.send({ code: `console.error('last words'); process.exit(134)` })
    await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 10_000 })
    expect(notices[0]).toContain('(exit code 134). Last error: FatalError: Reached heap limit at v8::Heap Crash file: ')
    const text = readFileSync(join(logsDir, readdirSync(logsDir)[0] ?? ''), 'utf8')
    expect(text).toContain('FatalError: Reached heap limit at v8::Heap\n')
    expect(text).toContain('"javascriptHeap"')
    expect(text).toContain('last words')
    expect(text).not.toContain('secret-key')
  })

  it('restarts when the crash file cannot be written, and leaves its path out of the line', async () => {
    const file = join(tempDir(), 'file')
    writeFileSync(file, '')
    const { runtime, hosts, notices } = startHost(join(file, 'logs'))
    await runtime.heartbeat()
    hosts[0]?.send({ code: `console.error('disk trouble'); process.exit(3)` })
    await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 10_000 })
    expect(notices).toEqual([
      'The background process stopped and was restarted (exit code 3). Last error: disk trouble'
    ])
    await expect(runtime.heartbeat()).resolves.toEqual({ at: 1, count: 7 })
  })

  it('gives neither after a stop that was asked for, also when the host exits with an error', async () => {
    const logsDir = join(tempDir(), 'logs')
    const { runtime, hosts, notices } = startHost(logsDir)
    await runtime.heartbeat()
    await runtime.stop()
    expect(hosts[0]?.exitCode).toBe(1)
    // Longer than the wait for the last output.
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(() => readdirSync(logsDir)).toThrow('ENOENT')
    expect(notices).toEqual([])
    expect(hosts).toHaveLength(1)
  })

  it('never blocks a host that prints more than a pipe holds, and keeps only the end', async () => {
    const logsDir = join(tempDir(), 'logs')
    const { runtime, hosts, notices } = startHost(logsDir)
    await runtime.heartbeat()
    // Without a reader, a synchronous write of this size never returns.
    hosts[0]?.send({
      code: `const fs = require('node:fs')
        const write = (text) => { for (let at = 0; at < text.length;) { try { at += fs.writeSync(2, text.slice(at)) } catch (error) { if (error.code !== 'EAGAIN') throw error } } }
        write('START' + 'x'.repeat(1000000) + '\\nError: the end\\n')
        process.exit(1)`
    })
    await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 10_000 })
    expect(notices[0]).toContain('Last error: Error: the end')
    const text = readFileSync(join(logsDir, readdirSync(logsDir)[0] ?? ''), 'utf8')
    expect(text).not.toContain('START')
    expect(text.slice(text.indexOf('\n\n') + 2)).toHaveLength(MAX_HOST_OUTPUT)
    expect(text.endsWith('x\nError: the end\n')).toBe(true)
  })
})

describe('a fatal error of V8', () => {
  it.each([
    ['is not JSON', 'cut off {'],
    ['is not an object', 'null'],
    ['has no header', '{"environmentVariables":{"KEY":"secret"}}']
  ])('still names the location when the report %s', (_name, report) => {
    const message = 'FatalError: v8::Heap'
    expect(readFatalError('v8::Heap', report)).toEqual({ message, details: message })
  })
})

describe('the output of a host', () => {
  it('still knows an error that arrives after the exit, when Electron has let go of the streams', async () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const host: { stdout: PassThrough | null; stderr: PassThrough | null } = { stdout, stderr }
    const output = readHostOutput(host)
    stderr.emit('data', Buffer.from('(node:1) Warning: old\n'))
    const finished = output.finish()
    stdout.removeAllListeners()
    stderr.removeAllListeners()
    Object.assign(host, { stdout: null, stderr: null })
    await new Promise((resolve) => setTimeout(resolve, 20))
    stderr.emit('data', Buffer.from('TypeError: no graph\n'))
    stdout.emit('data', Buffer.from('Error: only printed\n'))
    await finished
    expect(output.lastError()).toBe('TypeError: no graph')
  })

  it('keeps the last bytes of both streams together', () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const output = readHostOutput({ stdout, stderr })
    stdout.emit('data', Buffer.from('a'.repeat(MAX_HOST_OUTPUT)))
    stderr.emit('data', Buffer.from('bb'))
    stdout.emit('data', Buffer.from('c'))
    expect(output.text()).toBe(`${'a'.repeat(MAX_HOST_OUTPUT - 3)}bbc`)
    stdout.emit('data', Buffer.from('d'.repeat(MAX_HOST_OUTPUT + 1)))
    expect(output.text()).toBe('d'.repeat(MAX_HOST_OUTPUT))
    expect(output.lastError()).toBeNull()
  })

  it.each([
    ['the error before its stack', 'Error: one\nRangeError: two\n    at run (host.js:1:2)\n\nNode.js v24.1.0\n', 'RangeError: two'],
    ['the last line when none names an error', 'first\n\u001b[31msecond\u001b[0m\n\n', 'second'],
    ['nothing when there is none', '\n', null]
  ])('names %s', (_name, text, line) => {
    const stderr = new PassThrough()
    const output = readHostOutput({ stderr })
    stderr.emit('data', Buffer.from(text))
    expect(output.lastError()).toBe(line)
  })
})

describe('crash files', () => {
  it('removes the oldest one when the eleventh is written, and no other file', async () => {
    const folder = tempDir()
    writeFileSync(join(folder, 'notes.txt'), 'mine')
    const paths: Array<string | null> = []
    for (let day = 0; day <= MAX_CRASH_FILES; day += 1) {
      paths.push(
        await writeCrashFile(folder, { at: new Date(Date.UTC(2026, 0, day + 1)), code: 1, output: `crash ${day}` })
      )
    }
    const left = readdirSync(folder).map((name) => join(folder, name))
    expect(left.sort()).toEqual([...paths.slice(1), join(folder, 'notes.txt')].sort())
    expect(MAX_CRASH_FILES).toBe(10)
  })

  it('keeps the new file when the clock was set back', async () => {
    const folder = tempDir()
    for (let day = 2; day <= MAX_CRASH_FILES + 1; day += 1) {
      await writeCrashFile(folder, { at: new Date(Date.UTC(2026, 0, day)), code: 1, output: '' })
    }
    const path = await writeCrashFile(folder, { at: new Date(Date.UTC(2025, 0, 1)), code: 1, output: 'new' })
    expect(readFileSync(path ?? '', 'utf8')).toContain('new')
    expect(readdirSync(folder)).toHaveLength(MAX_CRASH_FILES)
  })

  it('leaves out of the line what is not known', () => {
    expect(crashLine(9, null, null)).toBe('The background process stopped and was restarted (exit code 9).')
  })
})
