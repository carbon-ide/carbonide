import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createClaudeMeter, createCodexMeter, createContextSplit, createCursorMeter } from './usage.mjs'

const usage = (input, write, read) => ({
  input_tokens: input,
  cache_creation_input_tokens: write,
  cache_read_input_tokens: read,
  output_tokens: 1
})
const answer = (id, used, parent = null) => ({
  type: 'assistant',
  parent_tool_use_id: parent,
  message: { id, usage: used, content: [{ type: 'text', text: 'Done' }] }
})
const result = (session, tokens, cost) => ({
  type: 'result',
  session_id: session,
  total_cost_usd: cost,
  modelUsage: Object.fromEntries(
    Object.entries(tokens).map(([model, [inputTokens, cacheCreationInputTokens, cacheReadInputTokens, outputTokens]]) => [
      model,
      { inputTokens, cacheCreationInputTokens, cacheReadInputTokens, outputTokens }
    ])
  )
})

async function play(meter, messages) {
  const sdk = meter.wrap({
    BUILTIN_TOOL_NAMES: [],
    query: () => ({
      close: () => 'closed',
      async *[Symbol.asyncIterator]() {
        yield* messages
      }
    })
  })
  const query = sdk.query({})
  expect(query.close()).toBe('closed')
  const seen = []
  for await (const message of query) {
    seen.push(message)
  }
  return seen
}

describe('the Claude meter', () => {
  it('adds up the models and subagents, and passes every message on', async () => {
    const meter = createClaudeMeter()
    const messages = [
      answer('a', usage(5, 100, 0)),
      // The second block of the same answer.
      answer('a', usage(5, 100, 0)),
      answer('b', usage(3, 50, 0), 'task-1'),
      result('s', { opus: [5, 100, 0, 20], haiku: [3, 50, 0, 10] }, 0.5)
    ]
    expect(await play(meter, messages)).toEqual(messages)
    expect(meter.take()).toEqual({
      tokens: { input: 8, cacheWrite: 150, cacheRead: 0, output: 30 },
      costUsd: 0.5,
      models: ['opus', 'haiku'],
      calls: 2,
      largestContext: 105
    })
    expect(meter.take()).toMatchObject({ tokens: null, calls: 0 })
  })

  it('counts a resumed turn once, whether its report goes on from the last one or starts again', async () => {
    for (const second of [
      result('s', { opus: [12, 130, 1100, 30] }, 0.8),
      result('s', { opus: [7, 30, 1000, 10] }, 0.3)
    ]) {
      const meter = createClaudeMeter()
      await play(meter, [answer('a', usage(5, 100, 100)), result('s', { opus: [5, 100, 100, 20] }, 0.5)])
      meter.take()
      await play(meter, [answer('b', usage(7, 30, 1000)), second])
      const { tokens, costUsd } = meter.take()
      expect(tokens).toEqual({ input: 7, cacheWrite: 30, cacheRead: 1000, output: 10 })
      expect(costUsd).toBeCloseTo(0.3)
    }
  })

  it('says that the tokens are not known when a turn ended without a report', async () => {
    const meter = createClaudeMeter()
    await play(meter, [answer('a', usage(5, 100, 0))])
    expect(meter.take()).toMatchObject({ tokens: null, costUsd: null, calls: 1 })
  })

  it('stops a run that would use an API key', async () => {
    const init = (apiKeySource) => ({ type: 'system', subtype: 'init', apiKeySource })
    await expect(play(createClaudeMeter(), [init('user')])).rejects.toThrow('API key')
    await expect(play(createClaudeMeter(), [init('none')])).resolves.toHaveLength(1)
  })
})

describe('the parts of the context', () => {
  it('splits the growth by the length of the new texts, and counts each part again for each call', () => {
    const split = createContextSplit()
    split.note('main', 'request', 400)
    split.call('main', 1100)
    split.note('main', 'code', 1200)
    split.note('main', 'skills', 400)
    split.call('main', 1500)
    expect(split.read()).toEqual({
      added: { start: 1000, request: 100, code: 300, skills: 100 },
      held: { start: 2000, request: 200, code: 300, skills: 100 }
    })
  })

  it('does not count growth as a text that is too short for it', () => {
    const split = createContextSplit()
    split.call('main', 1000)
    split.note('main', 'skills', 250)
    split.call('main', 1500)
    expect(split.read().added).toEqual({ start: 1000, skills: 100, hidden: 400 })
  })
})

describe('the Codex meter', () => {
  let folder
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'carbonide-codex-meter-'))
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  const update = (threadId, inputTokens, cachedInputTokens, outputTokens) => ({
    method: 'thread/tokenUsage/updated',
    params: { threadId, tokenUsage: { total: { inputTokens, cachedInputTokens, outputTokens } } }
  })

  it('adds up the threads and takes only what is new, without a guess for the cache writes', () => {
    const log = join(folder, 'log')
    const meter = createCodexMeter(log)
    const write = (...messages) => appendFileSync(log, messages.map((message) => `${JSON.stringify(message)}\n`).join(''))
    expect(meter.take()).toMatchObject({ tokens: null })
    write({ result: { thread: { id: 'a' }, model: 'gpt' } }, update('a', 100, 40, 10), update('a', 300, 200, 20), update('a', 300, 200, 20), update('b', 50, 0, 5))
    expect(meter.take()).toEqual({
      tokens: { input: 150, cacheWrite: null, cacheRead: 200, output: 25 },
      costUsd: null,
      models: ['gpt'],
      calls: 3,
      largestContext: null
    })
    // A resumed thread first repeats its total.
    write(update('a', 300, 200, 20), update('a', 400, 280, 25))
    expect(meter.take()).toMatchObject({ tokens: { input: 20, cacheRead: 80, output: 5 }, calls: 1 })
  })

  it('gets the lines with the tokens from a program that it passes everything on for', () => {
    const program = join(folder, 'codex.mjs')
    const lines = [{ result: { thread: { id: 'a', text: 'code' }, model: 'gpt' } }, { method: 'item/completed', params: { text: 'code' } }, update('a', 9, 4, 2)]
    writeFileSync(program, `process.stdin.on('data', () => { console.log(${JSON.stringify(lines.map((line) => JSON.stringify(line)).join('\n'))}) })`)
    const log = join(folder, 'log')
    const tee = fileURLToPath(new URL('codex-tee.mjs', import.meta.url))
    const output = execFileSync(process.execPath, [tee, log, process.execPath, program], { input: 'start\n', encoding: 'utf8' })
    expect(output.trim().split('\n').map((line) => JSON.parse(line))).toEqual(lines)
    expect(readFileSync(log, 'utf8')).not.toContain('code')
    expect(createCodexMeter(log).take()).toMatchObject({ tokens: { input: 5, cacheRead: 4, output: 2 }, models: ['gpt'] })
  })
})

describe('the Cursor meter', () => {
  it('takes the tokens of each run, and none when a run reports none', async () => {
    const reported = { inputTokens: 4, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 }
    const results = [{ model: { id: 'auto' }, usage: reported }, { usage: reported }, {}]
    const meter = createCursorMeter()
    const agent = { agentId: 'a', send: async () => ({ wait: async () => results.shift() }) }
    const sdk = meter.wrap({ createAgent: async () => agent, resumeAgent: async () => agent })
    await (await (await sdk.createAgent({})).send('Hi')).wait()
    await (await (await sdk.resumeAgent('a', {})).send('Hi')).wait()
    expect(meter.take()).toMatchObject({ tokens: { input: 2, cacheWrite: 2, cacheRead: 4, output: 6 }, models: ['auto'] })
    await (await (await sdk.createAgent({})).send('Hi')).wait()
    expect(meter.take()).toMatchObject({ tokens: null, costUsd: null })
  })
})
