import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FAKE_CAPABILITIES } from '../../shared/adapters'
import { isRunning } from '../stubborn.fixtures'
import { createChildAdapter, HARNESS_CHILD_MESSAGE } from './child'
import { claudeProcess } from './claude-process'
import { connectCodex } from './codex-connection'
import { createSessionHost } from './session'

const WAIT_MS = 15_000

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

// Windows does not find a process whose parent is gone.
describe.skipIf(process.platform === 'win32')('a process that an agent leaves behind', () => {
  it('is gone when the session of an agent that ended by itself is reported as ended', async () => {
    await expect(serverAtSessionEnd({ tagged: true, exits: true })).resolves.toBe(false)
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
    const exited = claude.waitForExit()
    child?.stdin.end()
    await exited
    expect(isRunning(server.pid())).toBe(false)
  })
})
