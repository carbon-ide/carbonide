import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { build } from 'vite'
import { FAKE_CAPABILITIES } from '../../shared/adapters'
import { createChildAdapter, HARNESS_CHILD_MESSAGE, startHarnessChild } from './child'

const here = dirname(fileURLToPath(import.meta.url))

async function buildHarnessChild(): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), 'carbonide-harness-build-'))
  await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      ssr: resolve(here, 'harness-child.ts'),
      outDir,
      emptyOutDir: true,
      minify: false,
      rollupOptions: {
        output: {
          format: 'cjs',
          entryFileNames: 'harness-child.cjs',
          codeSplitting: false
        }
      }
    }
  })
  return join(outDir, 'harness-child.cjs')
}

async function waitForEvent(
  events: Array<{ type: string }>,
  type: string,
  timeoutMs = 4000
): Promise<void> {
  const started = Date.now()
  while (!events.some((event) => event.type === type) && Date.now() - started < timeoutMs) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
  }
}

describe('startHarnessChild', () => {
  it('runs a harness as its own child, streams an event, and can be cancelled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-harness-child-'))
    const script = join(dir, 'fake-harness.mjs')
    writeFileSync(
      script,
      `
        import { stdin, stdout } from 'node:process'
        let buffer = ''
        stdin.setEncoding('utf8')
        stdin.on('data', (chunk) => {
          buffer += chunk
          const lines = buffer.split('\\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            if (!line.trim()) continue
            const message = JSON.parse(line)
            if (message.type === '${HARNESS_CHILD_MESSAGE.start}') {
              stdout.write(JSON.stringify({
                type: '${HARNESS_CHILD_MESSAGE.event}',
                event: { type: 'text', sessionId: message.sessionId, text: 'child:' + message.cwd }
              }) + '\\n')
            }
            if (message.type === '${HARNESS_CHILD_MESSAGE.cancel}') {
              stdout.write(JSON.stringify({
                type: '${HARNESS_CHILD_MESSAGE.event}',
                event: { type: 'session.ended', sessionId: message.sessionId, reason: 'cancelled' }
              }) + '\\n')
              process.exit(0)
            }
          }
        })
      `
    )

    const child = startHarnessChild({
      command: process.execPath,
      args: [script],
      cwd: dir
    })
    const events: Array<{ type: string; text?: string; reason?: string }> = []
    child.onEvent((event) => {
      events.push(event)
    })

    child.send({
      type: HARNESS_CHILD_MESSAGE.start,
      sessionId: 'child-1',
      cwd: dir
    })

    const started = Date.now()
    while (!events.some((event) => event.type === 'text') && Date.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(events[0]).toMatchObject({ type: 'text', text: `child:${dir}` })

    child.send({ type: HARNESS_CHILD_MESSAGE.cancel, sessionId: 'child-1' })
    while (!events.some((event) => event.type === 'session.ended') && Date.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(events.some((event) => event.type === 'session.ended' && event.reason === 'cancelled')).toBe(
      true
    )
    child.kill()
  })
})

describe('createChildAdapter', () => {
  it('starts the real fake harness, waits for permission and a question, then finishes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-child-adapter-'))
    writeFileSync(join(dir, 'AGENTS.md'), 'Stay in the worktree.')
    const modulePath = await buildHarnessChild()
    const adapter = createChildAdapter({
      provider: 'fake',
      capabilities: FAKE_CAPABILITIES,
      modulePath
    })
    const events: Array<{ type: string; text?: string; reason?: string; requestId?: string }> = []
    const handle = await adapter.start({
      sessionId: 's-child',
      cwd: dir,
      prompt: 'Go',
      permissionMode: 'supervised',
      model: 'fake-model',
      instructions: [{ path: 'AGENTS.md', text: 'Stay in the worktree.' }],
      emit: (event) => {
        events.push(event)
      }
    })

    await waitForEvent(events, 'permission')
    const permission = events.find((event) => event.type === 'permission')
    expect(permission?.requestId).toBeTruthy()
    handle.answerPermission(permission?.requestId ?? '', 'allow')
    await waitForEvent(events, 'question')
    const question = events.find((event) => event.type === 'question')
    handle.answerQuestion(question?.requestId ?? '', 'AGENTS.md')
    await waitForEvent(events, 'session.ended')
    expect(events.map((event) => event.type)).toEqual([
      'text',
      'tool',
      'permission',
      'question',
      'text',
      'session.ended'
    ])
    expect(events.at(-1)).toMatchObject({ reason: 'completed' })
    expect(events.some((event) => event.text?.includes('Loaded AGENTS.md'))).toBe(true)

    const firstPermission = permission?.requestId
    const resumed: Array<{ type: string; requestId?: string; reason?: string }> = []
    const resumedHandle = await adapter.resume({
      sessionId: 's-child',
      cwd: dir,
      prompt: 'Again',
      permissionMode: 'supervised',
      model: 'fake-model',
      instructions: [{ path: 'AGENTS.md', text: 'Stay in the worktree.' }],
      emit: (event) => {
        resumed.push(event)
      }
    })
    await waitForEvent(resumed, 'permission')
    const nextPermission = resumed.find((event) => event.type === 'permission')
    expect(nextPermission?.requestId).toBeTruthy()
    expect(nextPermission?.requestId).not.toBe(firstPermission)
    resumedHandle.cancel()
    await waitForEvent(resumed, 'session.ended')
    expect(resumed.at(-1)).toMatchObject({ type: 'session.ended', reason: 'cancelled' })
  })

  it('cancels the real harness when cancel arrives during startup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-child-cancel-'))
    const modulePath = await buildHarnessChild()
    const adapter = createChildAdapter({
      provider: 'fake',
      capabilities: FAKE_CAPABILITIES,
      modulePath
    })
    const events: Array<{ type: string; reason?: string }> = []
    const handle = await adapter.start({
      sessionId: 's-cancel',
      cwd: dir,
      prompt: 'Stop',
      permissionMode: 'supervised',
      model: 'fake-model',
      instructions: [],
      emit: (event) => {
        events.push(event)
      }
    })
    handle.cancel()
    await waitForEvent(events, 'session.ended')
    expect(events.at(-1)).toMatchObject({ type: 'session.ended', reason: 'cancelled' })
  })

  it('ends the session when the child exits without a terminal event', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-child-exit-'))
    const script = join(dir, 'exit-now.cjs')
    writeFileSync(script, 'process.exit(0)\n')
    const adapter = createChildAdapter({
      provider: 'fake',
      capabilities: FAKE_CAPABILITIES,
      modulePath: script
    })
    const events: Array<{ type: string; reason?: string }> = []
    await adapter.start({
      sessionId: 's-exit',
      cwd: dir,
      prompt: 'Go',
      permissionMode: 'auto',
      model: 'fake-model',
      instructions: [],
      emit: (event) => {
        events.push(event)
      }
    })
    await waitForEvent(events, 'session.ended')
    expect(events).toEqual([
      {
        type: 'session.ended',
        sessionId: 's-exit',
        reason: 'error',
        error: 'The harness child exited before the session finished.'
      }
    ])
  })

  it('reports the end only after the process that wrote in the folder is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-child-late-'))
    const script = join(dir, 'late.cjs')
    writeFileSync(
      script,
      `
        const fs = require('node:fs')
        process.on('SIGTERM', () => setTimeout(() => {
          fs.writeFileSync('late.txt', 'written after the end was reported')
          process.exit(0)
        }, 100))
        process.stdin.on('data', () => undefined)
        process.stdout.write(JSON.stringify({
          type: 'carbonide.harness.event',
          event: { type: 'session.ended', sessionId: 's-late', reason: 'completed' }
        }) + '\\n')
      `
    )
    const adapter = createChildAdapter({ provider: 'fake', capabilities: FAKE_CAPABILITIES, modulePath: script })
    const writtenAtEnd: boolean[] = []
    await adapter.start({
      sessionId: 's-late',
      cwd: dir,
      prompt: 'Go',
      permissionMode: 'auto',
      model: 'fake-model',
      instructions: [],
      emit: (event) => {
        if (event.type === 'session.ended') {
          writtenAtEnd.push(existsSync(join(dir, 'late.txt')))
        }
      }
    })
    const started = Date.now()
    while (writtenAtEnd.length === 0 && Date.now() - started < 4000) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    // Windows ends a process at once, without running its signal handler.
    expect(writtenAtEnd).toEqual([process.platform !== 'win32'])
  })

  it('ends a harness that ignores the cancel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-child-stuck-'))
    const script = join(dir, 'stuck.cjs')
    writeFileSync(script, "process.on('SIGTERM', () => undefined)\nsetInterval(() => undefined, 1000)\n")
    const adapter = createChildAdapter({ provider: 'fake', capabilities: FAKE_CAPABILITIES, modulePath: script })
    const events: Array<{ type: string; reason?: string }> = []
    const handle = await adapter.start({
      sessionId: 's-stuck',
      cwd: dir,
      prompt: 'Go',
      permissionMode: 'auto',
      model: 'fake-model',
      instructions: [],
      emit: (event) => {
        events.push(event)
      }
    })
    handle.cancel()
    await waitForEvent(events, 'session.ended', 9000)
    expect(events).toEqual([{ type: 'session.ended', sessionId: 's-stuck', reason: 'cancelled' }])
  }, 12_000)

  it('keeps a multibyte character that is split across stdout chunks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-child-utf8-'))
    const script = join(dir, 'utf8.cjs')
    writeFileSync(
      script,
      `
        const line = JSON.stringify({
          type: 'carbonide.harness.event',
          event: { type: 'text', sessionId: 's-utf8', text: 'café' }
        }) + '\\n'
        const bytes = Buffer.from(line, 'utf8')
        const split = bytes.indexOf(0xc3)
        process.stdout.write(bytes.subarray(0, split + 1))
        setTimeout(() => {
          process.stdout.write(bytes.subarray(split + 1))
          process.stdout.write(JSON.stringify({
            type: 'carbonide.harness.event',
            event: { type: 'session.ended', sessionId: 's-utf8', reason: 'completed' }
          }) + '\\n')
        }, 30)
      `
    )
    const adapter = createChildAdapter({
      provider: 'fake',
      capabilities: FAKE_CAPABILITIES,
      modulePath: script
    })
    const events: Array<{ type: string; text?: string }> = []
    await adapter.start({
      sessionId: 's-utf8',
      cwd: dir,
      prompt: 'Go',
      permissionMode: 'auto',
      model: 'fake-model',
      instructions: [],
      emit: (event) => {
        events.push(event)
      }
    })
    await waitForEvent(events, 'session.ended')
    expect(events[0]).toMatchObject({ type: 'text', text: 'café' })
  })

  it('does not stall when the child writes a large stderr log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-child-stderr-'))
    const script = join(dir, 'stderr.cjs')
    writeFileSync(
      script,
      `
        process.stderr.write('x'.repeat(256 * 1024))
        process.stdout.write(JSON.stringify({
          type: 'carbonide.harness.event',
          event: { type: 'session.ended', sessionId: 's-err', reason: 'completed' }
        }) + '\\n')
      `
    )
    const adapter = createChildAdapter({
      provider: 'fake',
      capabilities: FAKE_CAPABILITIES,
      modulePath: script
    })
    const events: Array<{ type: string; reason?: string }> = []
    await adapter.start({
      sessionId: 's-err',
      cwd: dir,
      prompt: 'Go',
      permissionMode: 'auto',
      model: 'fake-model',
      instructions: [],
      emit: (event) => {
        events.push(event)
      }
    })
    await waitForEvent(events, 'session.ended')
    expect(events.at(-1)).toMatchObject({ reason: 'completed' })
  })
})
