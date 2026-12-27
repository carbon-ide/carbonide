import type { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FAKE_CAPABILITIES, type AdapterEvent } from '../../shared/adapters'
import { isRunning, writeStubborn } from '../stubborn.fixtures'
import { agentLeftovers, endAgentProcesses, startAgentProcess } from './agent-process'
import { createChildAdapter, HARNESS_CHILD_MESSAGE } from './child'
import { createClaudeAdapter } from './claude'
import { claudeProcess } from './claude-process'
import { connectCodex } from './codex-connection'
import { createSessionHost } from './session'

const WAIT_MS = 15_000
/** Longer than an agent takes to exit, so a list that was not waited for comes too late. */
const PS_DELAY_MS = 300

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  // Read before a test changes the platform.
  const onLinux = process.platform === 'linux'
  return {
    ...actual,
    // Makes the ps of macOS slow. The one of Linux has another meaning for -E, so there the list has no tags.
    execFile: ((command: string, args: string[], options: object, done: () => void) => {
      const known = onLinux ? args.filter((arg) => arg !== '-E') : args
      setTimeout(() => actual.execFile(command, known, options, done), PS_DELAY_MS)
      return { pid: undefined }
    }) as unknown as typeof execFile
  }
})

// A busy computer can take longer for a real list than a stop waits for it, and then nothing connects the server to its
// agent. These tests are about the wait itself, so its limits are long. process-tree-slow.test.ts checks the real one.
vi.mock('../stop-times', async (original) => ({
  ...(await original<typeof import('../stop-times')>()),
  REMEMBER_WAIT_MS: 15_000,
  // Codex gets SIGTERM after the first, also without a list. The second limits the lists after its exit.
  CODEX_EXIT_GRACE_MS: 15_000,
  EXIT_WAIT_MS: 15_000
}))

const cleanUp: Array<() => void> = []

afterEach(() => {
  cleanUp.splice(0).forEach((end) => end())
})

/**
 * Code for an agent that starts a server in a session of its own, as `setsid npm run dev &` does. Without the
 * environment of the agent the server has no tag, so only a list from before the agent ends connects the two.
 */
function serverStart(options: { tagged: boolean }) {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'carbonide-left-')), 'pid')
  const pid = (): number => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0)
  cleanUp.push(() => {
    if (pid() && isRunning(pid())) {
      process.kill(pid(), 'SIGKILL')
    }
  })
  const code = `
    const server = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
      detached: true,
      ${options.tagged ? '' : 'env: {}'}
    })
    server.unref()
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(server.pid));`
  return { code, pid }
}

/** Runs a harness that starts the server and reports its end. Returns whether the server ran at that moment. */
async function serverAtSessionEnd(options: { tagged: boolean; exits: boolean }): Promise<boolean> {
  const server = serverStart(options)
  const script = join(mkdtempSync(join(tmpdir(), 'carbonide-harness-')), 'harness.cjs')
  writeFileSync(
    script,
    `process.stdin.once('data', (data) => {
      ${server.code}
      const { sessionId } = JSON.parse(String(data).split('\\n')[0])
      const event = { type: 'session.ended', sessionId, reason: 'completed' }
      const line = JSON.stringify({ type: ${JSON.stringify(HARNESS_CHILD_MESSAGE.event)}, event }) + '\\n'
      process.stdout.write(line, () => ${options.exits ? 'process.exit()' : 'undefined'})
    })`
  )
  const host = createSessionHost({
    adapters: [createChildAdapter({ provider: 'fake', capabilities: FAKE_CAPABILITIES, modulePath: script })]
  })
  const ended = new Promise<boolean>((resolve) => {
    host.onEvent((event) => {
      if (event.type === 'session.ended') {
        expect(event.reason).toBe('completed')
        resolve(isRunning(server.pid()))
      }
    })
  })
  const cwd = mkdtempSync(join(tmpdir(), 'carbonide-left-run-'))
  await host.start({ provider: 'fake', cwd, prompt: 'Work', permissionMode: 'supervised' })
  const running = await ended
  expect(server.pid()).toBeGreaterThan(0)
  return running
}

const platform = process.platform

it.skipIf(platform === 'win32')(
  'ends what an agent that ended by itself left behind before its session is reported as ended',
  async () => {
    await expect(serverAtSessionEnd({ tagged: true, exits: true })).resolves.toBe(false)
  }
)

it.skipIf(platform === 'win32')('does not wait for a process that refuses SIGKILL when all agents are ended', async () => {
  const stubborn = writeStubborn()
  const agent = startAgentProcess(process.execPath, [stubborn.script], { stdio: ['pipe', 'ignore', 'ignore'] })
  const pids = await stubborn.started()
  const server = pids.find((pid) => pid !== agent.child.pid) ?? 0
  const kill = process.kill.bind(process)
  const blocked = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === server && signal !== 0) {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    }
    return kill(pid, signal)
  })
  cleanUp.push(() => {
    blocked.mockRestore()
    stubborn.cleanUp()
  })
  const begun = Date.now()
  await expect(endAgentProcesses(WAIT_MS)).resolves.toBe(false)
  expect(Date.now() - begun).toBeLessThan(WAIT_MS / 2)
  expect(pids.filter(isRunning)).toEqual([server])
  // The host still reports it to the main process.
  expect(agentLeftovers().map(({ pid }) => pid)).toEqual([server])
})

// Windows does not find a process whose parent is gone. Linux also runs these with the list of macOS.
describe.skipIf(platform === 'win32').each([
  ...new Set([platform, 'darwin'])
])('a process that an agent leaves behind on %s', (listedAs) => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: listedAs })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
  })

  it('is found without its tag when a harness is ended', async () => {
    await expect(serverAtSessionEnd({ tagged: false, exits: false })).resolves.toBe(false)
  })

  it('is found without its tag when Codex is closed', async () => {
    const server = serverStart({ tagged: false })
    const program = `
      process.stdin.once('data', () => {
        ${server.code}
        console.log(JSON.stringify({ id: 1, result: {} }))
      })
      process.stdin.once('end', () => process.exit())`
    const connection = await connectCodex(
      { command: process.execPath, args: ['-e', program], env: { PATH: process.env.PATH } },
      { onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined }
    )
    expect(isRunning(server.pid())).toBe(true)
    await expect(connection.closeAndWait()).resolves.toBe(true)
    expect(isRunning(server.pid())).toBe(false)
  })

  it('is found without its tag when Claude is closed', async () => {
    const server = serverStart({ tagged: false })
    const claude = claudeProcess()
    const child = claude.options.spawnClaudeCodeProcess?.({
      command: process.execPath,
      args: ['-e', `${server.code} process.stdin.resume().once('end', () => process.exit())`],
      env: { ...process.env },
      signal: new AbortController().signal
    })
    await vi.waitFor(() => expect(server.pid()).toBeGreaterThan(0), { timeout: WAIT_MS })
    await claude.closeAndWait(() => child?.stdin.end())
    expect(isRunning(server.pid())).toBe(false)
  })

  it('is found without its tag when Claude still sends messages after the cancel', async () => {
    const server = serverStart({ tagged: false })
    // The real SDK runs this program, because the SDK ends its input as soon as nobody reads the messages any more.
    const path = join(mkdtempSync(join(tmpdir(), 'carbonide-claude-')), 'claude')
    const program = `#!${process.execPath}
      const send = (message) => console.log(JSON.stringify({ session_id: 'claude-session', ...message }))
      process.stdin.once('data', () => {
        ${server.code}
        send({ type: 'system', subtype: 'init', permissionMode: 'default' })
        const event = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working' } }
        setInterval(() => send({ type: 'stream_event', parent_tool_use_id: null, event }), 10)
      })
      process.stdin.once('end', () => process.exit())`
    writeFileSync(path, program, { mode: 0o755 })
    const adapter = createClaudeAdapter({
      env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'unused' },
      resolveBinary: () => ({ path, source: 'path' }),
      cancelGraceMs: 20
    })
    const events: AdapterEvent[] = []
    let runningAtEnd: boolean | undefined
    const session = await adapter.start({
      sessionId: 'session',
      cwd: mkdtempSync(join(tmpdir(), 'carbonide-left-run-')),
      prompt: 'Work',
      permissionMode: 'supervised',
      model: null,
      instructions: [],
      emit: (event) => {
        events.push(event)
        if (event.type === 'session.ended') {
          runningAtEnd = isRunning(server.pid())
        }
      }
    })
    await vi.waitFor(() => expect(events.some(({ type }) => type === 'text')).toBe(true), { timeout: WAIT_MS })
    expect(isRunning(server.pid())).toBe(true)
    session.cancel()
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'session.ended', reason: 'cancelled' }), {
      timeout: WAIT_MS
    })
    expect(runningAtEnd).toBe(false)
  })
})
