import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { commitAll, makeProject, put, writeBriefs, GREET_DRAFTS } from '../../src/host/briefs/testkit'
import { createAgent, planEnvironment, refusalOf } from './agents.mjs'
import * as app from './app'
import { measure, plannedCases, readResults } from './measure.mjs'
import { renderReport, summarize } from './report.mjs'

const SCRIPT = '.carbon/skills/update/scripts/briefs.mjs'
const folders = []
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })))

function tempFolder() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-measure-test-')))
  folders.push(folder)
  return folder
}

/** More files than one request can name. */
function makeBigProject() {
  const files = Object.fromEntries(Array.from({ length: 22 }, (_, index) => [`lib/part${index}.ts`, `export function part${index}() {\n  return ${index}\n}\n`]))
  const root = realpathSync(makeProject(files))
  folders.push(root)
  // Briefs of the project itself do not count, because each run starts without any.
  writeBriefs(root, 'lib/greet.ts', GREET_DRAFTS)
  commitAll(root)
  return root
}

function draftFor(prompt) {
  const draft = { files: {}, groups: {} }
  for (const line of prompt.split('\n').filter((entry) => entry.startsWith('- '))) {
    const [first, ...rest] = line.match(/"(?:[^"\\]|\\.)*"/g).map((name) => JSON.parse(name))
    if (line.startsWith('- File ')) {
      const symbols = Object.fromEntries(rest.map((symbol) => [symbol, { line: `About ${symbol}` }]))
      draft.files[first] = { ...(line.includes('the file itself') ? { brief: { line: 'About this file' } } : {}), symbols }
    } else {
      draft.groups[first] = { members: rest, brief: { line: 'About this group' } }
    }
  }
  return draft
}

/** The names of the tools that each MCP server offers, as an agent asks for them. */
async function toolsOf(servers = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const lists = Object.entries(servers).map(async ([name, { url, headers }]) => {
    const { result } = await (await fetch(url, { method: 'POST', headers, body })).json()
    return [name, result.tools.map((tool) => tool.name)]
  })
  return Object.fromEntries(await Promise.all(lists))
}

/**
 * A Claude that writes the briefs with the real script, and that goes on counting in a resumed session. Each turn costs
 * a dollar. `turnEnds` can end a turn in another way, and `waits` can keep it open until Claude is closed.
 */
function fakeClaude({ turnEnds = () => null, writesNothing = () => false, waits = () => null } = {}) {
  const prompts = []
  const servers = []
  const answers = []
  const sessions = new Map()
  async function* turn(prompt, options, closed) {
    const { value } = await prompt[Symbol.asyncIterator]().next()
    const text = value.message.content.map?.((block) => block.text).join('') ?? value.message.content
    prompts.push(text)
    servers.push(await toolsOf(options.mcpServers))
    const sessionId = options.resume ?? `session-${prompts.length}`
    const turns = (sessions.get(sessionId) ?? 0) + 1
    sessions.set(sessionId, turns)
    const base = { session_id: sessionId, parent_tool_use_id: null }
    yield { ...base, type: 'system', subtype: 'init', permissionMode: options.permissionMode, apiKeySource: 'none', claude_code_version: '9.9.9' }
    yield { ...base, type: 'user', uuid: value.uuid, message: value.message }
    const usage = { input_tokens: 1, cache_creation_input_tokens: 1000, cache_read_input_tokens: 1000 * (turns - 1), output_tokens: 5 }
    const draft = join(tempFolder(), 'draft.json')
    const input = { command: `node ${SCRIPT} write ${draft}` }
    yield { ...base, type: 'assistant', uuid: `a-${prompts.length}`, message: { id: `m-${prompts.length}`, model: 'claude-fake', usage, content: [{ type: 'tool_use', id: 'call', name: 'Bash', input }] } }
    const signal = new AbortController().signal
    answers.push((await options.canUseTool('Bash', { command: 'npm install' }, { signal, toolUseID: 'other' })).behavior)
    const decision = await options.canUseTool('Bash', input, { signal, toolUseID: 'call' })
    answers.push(decision.behavior)
    const otherEnd = turnEnds(prompts.length)
    if (decision.behavior === 'allow' && !otherEnd && !writesNothing(prompts.length)) {
      writeFileSync(draft, JSON.stringify(draftFor(text)))
      const ran = spawnSync(process.execPath, [join(options.cwd, SCRIPT), 'write', draft], { cwd: options.cwd, encoding: 'utf8' })
      yield { ...base, type: 'user', uuid: `u-${prompts.length}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: ran.stdout + ran.stderr }] } }
    }
    const modelUsage = { 'claude-fake': { inputTokens: turns, outputTokens: 5 * turns, cacheCreationInputTokens: 1000 * turns, cacheReadInputTokens: 500 * turns * (turns - 1), contextWindow: 200_000 } }
    yield* otherEnd ? otherEnd(base) : []
    if (await waits(prompts.length, closed)) {
      return
    }
    yield { ...base, type: 'result', subtype: 'success', is_error: Boolean(otherEnd), result: otherEnd ? 'Usage limit reached' : 'Done', total_cost_usd: turns, modelUsage }
  }
  const sdk = {
    BUILTIN_TOOL_NAMES: [],
    resolveSettings: async () => ({ effective: {} }),
    query: ({ prompt, options }) => {
      const closing = new AbortController()
      return Object.assign(turn(prompt, options, closing.signal), {
        close: () => closing.abort(),
        interrupt: async () => undefined,
        initializationResult: async () => ({ models: [], commands: [], agents: [] }),
        setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
        setPermissionMode: async (mode) => ({ mode })
      })
    }
  }
  const make = (loggedIn) => (provider, given, options) =>
    createAgent(provider, given, {
      ...options,
      env: { PATH: process.env.PATH },
      claude: {
        loadSdk: async () => sdk,
        resolveBinary: () => ({ path: 'claude', source: 'sdk' }),
        run: async () => ({ code: 0, stdout: JSON.stringify({ loggedIn }), stderr: '', timedOut: false, missing: false }),
        suggestionWaitMs: 0
      }
    })
  return { prompts, servers, answers, make }
}

const start = (root, file, make, more = {}) =>
  measure(app, { projects: [{ name: 'small', folder: root, source: 'made up' }], agents: ['claude'], runs: 1, budgetUsd: 60, file, make, home: tempFolder(), ...more })

describe('measuring a first fill', () => {
  it('asks in one chat until no brief is missing, and adds up what each request used', async () => {
    const root = makeBigProject()
    const file = join(tempFolder(), 'results.json')
    const claude = fakeClaude()
    expect(await start(root, file, claude.make(true))).toBeNull()

    const results = readResults(file)
    const project = results.projects.small
    expect(project).toMatchObject({ files: 24, source: 'made up' })
    expect(project.requests).toBeGreaterThan(1)
    expect(results.runs).toHaveLength(1)
    const [run] = results.runs
    expect(run).toMatchObject({ status: 'complete', models: ['claude-fake'], version: '9.9.9' })
    expect(run.requests).toHaveLength(project.requests)
    expect(run.requests.reduce((sum, { briefs }) => sum + briefs, 0)).toBe(project.briefs)
    // The report of a resumed session has the earlier turns in it, and they count once.
    const turns = project.requests
    expect(run.costUsd).toBe(turns)
    expect(run.tokens).toEqual({ input: turns, cacheWrite: 1000 * turns, cacheRead: 500 * turns * (turns - 1), output: 5 * turns })
    expect(claude.prompts.every((prompt) => prompt.includes('.carbon/skills/initialize/SKILL.md'))).toBe(true)
    expect(claude.answers).toEqual(Array.from({ length: turns }, () => ['deny', 'allow']).flat())
    expect(run.requests[0].denied).toEqual(['Bash: npm install'])
    // The app offers its own tools with each message.
    const carbonide = ['delegate_task', 'wait_for_task', 'show_visual', 'theme_format']
    expect(claude.servers).toEqual(Array.from({ length: turns }, () => ({ carbonide })))
    // The project itself stays as it was.
    expect(existsSync(join(root, '.carbon/skills'))).toBe(false)

    const report = renderReport(results)
    expect(report).toContain('| small | claude | supervised | claude-fake | 1 |')
    expect(report).toContain(`$${turns.toFixed(2)}`)

    // A second call finds the run and starts no agent.
    expect(await start(root, file, claude.make(true))).toBeNull()
    expect(claude.prompts).toHaveLength(turns)
  }, 120_000)

  it('keeps what was measured when a usage limit stops a run, and starts no other one', async () => {
    const root = makeBigProject()
    const file = join(tempFolder(), 'results.json')
    const limit = (base) => [{ ...base, type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1 } }]
    const claude = fakeClaude({ turnEnds: (count) => (count === 2 ? limit : null) })
    expect(await start(root, file, claude.make(true), { runs: 2 })).toMatch(/no usage left/)
    const { runs } = JSON.parse(readFileSync(file, 'utf8'))
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ status: 'usage-limit', costUsd: 2 })
    expect(claude.prompts).toHaveLength(2)
  }, 120_000)

  it('ends the agent and removes the copy when it is stopped with Ctrl+C', async () => {
    const root = makeBigProject()
    const file = join(tempFolder(), 'results.json')
    const signals = new EventEmitter()
    // The second turn goes on until it is ended.
    let isEnded = false
    const claude = fakeClaude({
      turnEnds: (count) => (count === 2 ? () => (signals.emit('SIGINT', 'SIGINT'), []) : null),
      waits: (count, signal) => count === 2 && new Promise((resolve) => signal.addEventListener('abort', () => resolve((isEnded = true))))
    })
    let copy = null
    const make = (provider, given, options) => {
      copy = options.folder
      return claude.make(true)(provider, given, options)
    }
    expect(await start(root, file, make, { runs: 2, signals })).toBe('Stopped by SIGINT.')
    expect(isEnded).toBe(true)
    expect(existsSync(copy)).toBe(false)
    const { runs } = readResults(file)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ status: 'stopped', reason: 'Stopped by SIGINT.' })
    expect(runs[0].requests[0]).toMatchObject({ costUsd: 1 })
    expect(claude.prompts).toHaveLength(2)
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0)
  }, 120_000)

  it('asks once more when an agent wrote nothing, and stops when that does not help', async () => {
    for (const [empty, status, count] of [[[1], 'complete', 3], [[1, 2], 'incomplete', 2]]) {
      const file = join(tempFolder(), 'results.json')
      const claude = fakeClaude({ writesNothing: (turn) => empty.includes(turn) })
      expect(await start(makeBigProject(), file, claude.make(true))).toBeNull()
      const [run] = readResults(file).runs
      expect(run).toMatchObject({ status, costUsd: count })
      expect(claude.prompts).toHaveLength(count)
      expect(claude.prompts[1]).toBe(claude.prompts[0])
    }
  }, 120_000)

  it('starts no run over the limit for the cost, and none without a login', async () => {
    const root = makeBigProject()
    const file = join(tempFolder(), 'results.json')
    const claude = fakeClaude()
    expect(await start(root, file, claude.make(false))).toBeNull()
    expect(readResults(file)).toMatchObject({ runs: [], skipped: { claude: expect.stringContaining('missing') } })
    expect(await start(root, file, claude.make(true), { budgetUsd: 1, runs: 2 })).toMatch(/limit is \$1/)
    // The run that was under way is finished.
    expect(readResults(file).runs).toMatchObject([{ status: 'complete' }])
  }, 120_000)

  it('measures another model and mode on their own, and keeps the source that is known', async () => {
    const root = makeBigProject()
    const file = join(tempFolder(), 'results.json')
    const claude = fakeClaude()
    const projects = [{ name: 'small', folder: root }]
    await start(root, file, claude.make(true))
    await start(root, file, claude.make(true), { projects, model: 'claude-other' })
    await start(root, file, claude.make(true), { projects, permissionMode: 'accept-edits' })
    await start(root, file, claude.make(true), { projects, model: 'claude-other' })
    const results = readResults(file)
    expect(results.runs.map(({ model, permissionMode }) => [model, permissionMode])).toEqual([
      [null, 'supervised'],
      ['claude-other', 'supervised'],
      [null, 'accept-edits']
    ])
    expect(summarize(results).map(({ mode, complete }) => [mode, complete])).toEqual([['supervised', 1], ['supervised', 1], ['accept-edits', 1]])
    expect(results.projects.small.source).toBe('made up')
  }, 120_000)

  it('only counts when that is asked for, and refuses runs of another commit in the same file', async () => {
    const root = makeBigProject()
    const file = join(tempFolder(), 'results.json')
    const claude = fakeClaude()
    expect(await start(root, file, claude.make(true), { countOnly: true })).toBeNull()
    expect(readResults(file)).toMatchObject({ projects: { small: { files: 24 } }, runs: [] })
    expect(claude.prompts).toEqual([])

    await start(root, file, claude.make(true))
    const count = claude.prompts.length
    put(root, 'lib/new.ts', 'export const a = 1\n')
    commitAll(root)
    await expect(start(root, file, claude.make(true))).rejects.toThrow('at another commit')
    expect(claude.prompts).toHaveLength(count)
  }, 120_000)

  it('refuses a project with changes that no commit has', async () => {
    const root = makeBigProject()
    put(root, 'lib/new.ts', 'export const a = 1\n')
    await expect(start(root, join(tempFolder(), 'results.json'), fakeClaude().make(true))).rejects.toThrow('not committed')
  })
})

describe('the choice of runs and the report', () => {
  it('gives Codex and Cursor only the first project', () => {
    expect(plannedCases(['small', 'medium'], ['claude', 'codex', 'cursor'])).toEqual([
      { project: 'small', agent: 'claude' },
      { project: 'small', agent: 'codex' },
      { project: 'small', agent: 'cursor' },
      { project: 'medium', agent: 'claude' }
    ])
  })

  it('takes the keys away that are billed by the token', () => {
    const env = { PATH: '/bin', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'b', CLAUDECODE: '1', CLAUDE_CODE_SSE_PORT: '1', CLAUDE_CONFIG_DIR: '/c', CURSOR_API_KEY: 'd' }
    expect(planEnvironment(app, env)).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/c', CURSOR_API_KEY: 'd' })
  })

  it('refuses a Codex that is signed in with a key', async () => {
    const server = fileURLToPath(new URL('../../src/host/adapters/fake-codex-app-server.mjs', import.meta.url))
    const codex = (account) =>
      app.createCodexAdapter({ command: process.execPath, args: [server], env: { PATH: process.env.PATH, HOME: tempFolder(), FAKE_CODEX_ACCOUNT: account } })
    expect(await refusalOf(codex('key'))).toContain('not signed in with ChatGPT')
    expect(await refusalOf(codex('none'))).toContain('missing')
    expect(await refusalOf(codex(''))).toBeNull()
  })

  it('gives the mean and the range, and does not guess what was not reported', () => {
    const run = (agent, costUsd, cacheWrite) => ({
      project: 'small',
      agent,
      status: 'complete',
      models: [],
      startedAt: '2027-01-01T10:00:00.000Z',
      requests: [{ costUsd }],
      ms: 60_000,
      costUsd,
      tokens: { input: 10, cacheWrite, cacheRead: 10, output: 10 }
    })
    const results = {
      projects: { small: { source: 'a', commit: 'abc', codeFiles: 10, files: 10, symbols: 5, groups: 5, briefs: 20, requests: 1 } },
      skipped: {},
      runs: [run('claude', 1, 70), run('claude', 3, 70), run('codex', null, null), { ...run('claude', 9, 1), status: 'error', reason: 'Broken' }]
    }
    const [claude, codex] = summarize(results)
    expect(claude).toMatchObject({ complete: 2, failed: 1, costUsd: { mean: 2, low: 1, high: 3 }, costPerFile: { mean: 0.2 }, tokensPerFile: { mean: 10 } })
    expect(codex).toMatchObject({ costUsd: null, costPerFile: null, tokensPerFile: null, tokens: { cacheWrite: null, input: { mean: 10 } } })
    const report = renderReport(results)
    expect(report).toContain('$2.00 ($1.00 to $3.00)')
    expect(report).toContain('$2,000 ($1,000 to $3,000)')
    expect(report).toContain('not reported')
    expect(report).toContain('| $9.00 | error: Broken |')
    expect(report).toContain('All Claude runs together: $13.00')
  })
})
