// A stand-in for `codex app-server`. Tests run it as a real child process over stdio.
// FAKE_CODEX_LOG receives every client message, one JSON object per line, after a first line with the process cwd.
// The text of a turn picks what it does.
// A thread is saved once a user message is recorded. The turn 'unsaved' is answered but records nothing.
// The turn 'refused' is answered with an error.
// The text of a steered message can end the turn. 'finish' is answered after that, and 'no answer' never.
// FAKE_CODEX_LOSE_ROLLBACK never answers the first rollback. The process
//   'before' or 'after': exits before or after it applies the rollback.
//   'late': keeps running, and applies the rollback shortly after its input closes.
//   'stubborn': keeps running and ignores SIGTERM. It never applies the rollback.
//   'orphan': leaves a process that holds the output open until the file FAKE_CODEX_LOG.release exists.
//             Carbonide cannot find and kill it. The turn 'orphan' leaves one too.
// FAKE_CODEX_EXIT decides what happens once the input closes. The process
//   'slow': exits a moment later.
//   'never': keeps running, and ignores SIGTERM too.
// FAKE_CODEX_LIMITS_TOGETHER holds the reply to a usage limit read, and sends it with the update of a 'limit' turn.
// FAKE_CODEX_ASK_ON_INTERRUPT asks for an approval after an interrupt, and ends the turn once it has a reply.
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { FAKE_CODEX_LOG, FAKE_CODEX_ACCOUNT, FAKE_CODEX_REQUIREMENTS, FAKE_CODEX_HANG, FAKE_CODEX_REJECT } = process.env
const { FAKE_CODEX_LOSE_ROLLBACK, FAKE_CODEX_ASK_ON_INTERRUPT, FAKE_CODEX_EXIT, FAKE_CODEX_LIMITS_TOGETHER } = process.env
const HISTORY = `${FAKE_CODEX_LOG}.turns`
const LOST = `${FAKE_CODEX_LOG}.lost`
const THREADS = `${FAKE_CODEX_LOG}.threads`
const CHILD = 'thread-child'
const NO_REPLY = Symbol('no reply')
const waiting = new Map()
let thread = 'thread-1'
let handshake = 'none'
let nextServerId = 0
let turns = 0
let activeTurn = null
let goal = null
let heldLimitsRead = null

const log = (entry) => FAKE_CODEX_LOG && appendFileSync(FAKE_CODEX_LOG, `${JSON.stringify(entry)}\n`)
let batch = null
const send = (message) => {
  const line = `${JSON.stringify(message)}\n`
  if (batch) batch.push(line)
  else process.stdout.write(line)
}
const notify = (method, params) => send({ method, params })
const say = (delta, threadId = thread, itemId = `m-${threadId}`) =>
  notify('item/agentMessage/delta', { threadId, turnId: activeTurn, itemId, delta })

function ask(method, params) {
  const id = nextServerId++
  send({ id, method, params: { threadId: thread, turnId: activeTurn, itemId: 'i-1', ...params } })
  return new Promise((resolve) => waiting.set(id, resolve))
}

// Turn ids outlive the process, as they do in a real Codex thread.
const history = () => (existsSync(HISTORY) ? JSON.parse(readFileSync(HISTORY, 'utf8')) : [])
const saveHistory = (ids) => FAKE_CODEX_LOG && writeFileSync(HISTORY, JSON.stringify(ids))

// Every thread that was started, and whether it was saved.
const threads = () => (existsSync(THREADS) ? JSON.parse(readFileSync(THREADS, 'utf8')) : {})
const saveThread = (saved) =>
  FAKE_CODEX_LOG && writeFileSync(THREADS, JSON.stringify({ ...threads(), [thread]: saved }))

let onInputEnd = () => process.exit(0)
if (FAKE_CODEX_EXIT === 'slow') onInputEnd = () => setTimeout(() => process.exit(0), 300)
if (FAKE_CODEX_EXIT === 'never') {
  process.on('SIGTERM', () => {})
  onInputEnd = () => setTimeout(() => process.exit(0), 30_000)
}

// Gives up after 30 seconds, so a failed test leaves no process behind.
const HOLD_OUTPUT = `
  const release = process.argv[1]
  const started = Date.now()
  setInterval(() => {
    if (require('node:fs').existsSync(release) || Date.now() - started > 30000) process.exit(0)
  }, 20)`

/** Leaves a process that holds the output. Nothing connects it to Codex: no parent, group or environment. */
function holdOutput() {
  const start = `
    const [release, code] = process.argv.slice(1)
    const options = { stdio: ['ignore', 'inherit', 'ignore'], env: {}, detached: true, windowsHide: true }
    require('node:child_process').spawn(process.execPath, ['-e', code, release], options).unref()`
  spawnSync(process.execPath, ['-e', start, `${FAKE_CODEX_LOG}.release`, HOLD_OUTPUT], {
    stdio: ['ignore', 'inherit', 'ignore'],
    env: {}
  })
}

function rollback({ numTurns }) {
  const lose = existsSync(LOST) ? undefined : FAKE_CODEX_LOSE_ROLLBACK
  const apply = () => saveHistory(history().slice(0, -numTurns))
  if (lose) writeFileSync(LOST, '')
  if (lose === 'before') process.exit(3)
  if (lose === 'late') {
    onInputEnd = () =>
      setTimeout(() => {
        apply()
        process.exit(0)
      }, 300)
    return NO_REPLY
  }
  if (lose === 'stubborn') {
    process.on('SIGTERM', () => log({ signal: 'SIGTERM' }))
    onInputEnd = () => setTimeout(() => process.exit(0), 30_000)
    return NO_REPLY
  }
  if (lose === 'orphan') {
    holdOutput()
    return NO_REPLY
  }
  apply()
  if (lose === 'after') process.exit(3)
  return { thread: { id: thread } }
}

function beginTurn(recorded = true) {
  turns += 1
  activeTurn = `turn-${process.pid}-${turns}`
  if (recorded) {
    saveThread(true)
    saveHistory([...history(), activeTurn])
  }
  return { id: activeTurn, status: 'inProgress', items: [], error: null }
}

function endTurn(status = 'completed', error = null) {
  const id = activeTurn
  activeTurn = null
  notify('turn/completed', { threadId: thread, turn: { id, status, items: [], error } })
}

async function runTurn(text) {
  notify('turn/started', { threadId: thread, turn: { id: activeTurn, status: 'inProgress', items: [] } })
  say('Hello ')
  say('café')
  notify('item/completed', {
    threadId: thread,
    item: { type: 'agentMessage', id: `m-${thread}`, text: 'Hello café' }
  })
  if (text.includes('orphan')) holdOutput()
  if (text.includes('hold')) return
  if (text.includes('crash')) process.exit(3)
  if (text.includes('limit')) {
    const primary = { usedPercent: 100, windowDurationMins: 300, resetsAt: 1700000500 }
    const secondary = text.includes('unknown reset')
      ? { usedPercent: 100, windowDurationMins: 10080, resetsAt: null }
      : { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1700009000 }
    const update = { rateLimits: { limitId: 'codex', primary, secondary } }
    const fail = () => endTurn('failed', { message: 'Usage limit reached', codexErrorInfo: 'usageLimitExceeded' })
    if (heldLimitsRead !== null) {
      // One write, so the client reads the reply and the update together. The end of the turn comes later.
      batch = []
      send({ id: heldLimitsRead, result: methods['account/rateLimits/read']() })
      notify('account/rateLimits/updated', update)
      process.stdout.write(batch.join(''))
      batch = null
      setTimeout(fail, 100)
      return
    }
    notify('account/rateLimits/updated', update)
    return fail()
  }
  if (text.includes('fail')) return endTurn('failed', { message: 'Model overloaded', codexErrorInfo: 'serverOverloaded' })
  if (text.includes('activity')) {
    const reason = (kind, params) =>
      notify(`item/reasoning/${kind}`, { threadId: thread, turnId: activeTurn, itemId: 'r-1', ...params })
    reason('summaryPartAdded', { summaryIndex: 0 })
    reason('summaryTextDelta', { delta: 'Look first' })
    reason('textDelta', { delta: 'raw thoughts' })
    reason('summaryPartAdded', { summaryIndex: 1 })
    reason('summaryTextDelta', { delta: 'Then test' })
    notify('item/completed', { threadId: thread, item: { type: 'reasoning', id: 'r-1', summary: ['Look first'] } })
    const item = { type: 'commandExecution', id: 'run-1', command: 'npm test' }
    notify('item/started', { threadId: thread, item: { ...item, status: 'inProgress' } })
    notify('item/commandExecution/outputDelta', { threadId: thread, itemId: 'run-1', delta: '1 failed\n' })
    notify('item/completed', {
      threadId: thread,
      item: { ...item, status: 'failed', aggregatedOutput: '1 failed\n', exitCode: 1 }
    })
  }
  if (text.includes('child asks')) {
    notify('thread/started', { thread: { id: CHILD, agentNickname: 'Scout' } })
    await ask('item/commandExecution/requestApproval', { threadId: CHILD, command: 'ls' })
  }
  if (text.includes('command')) {
    const item = { type: 'commandExecution', id: 'i-1', command: 'npm test' }
    notify('item/started', { threadId: thread, item })
    const reply = await ask('item/commandExecution/requestApproval', { command: 'npm test', reason: 'Run the tests' })
    say(`command:${reply.result.decision}`)
  }
  if (text.includes('edit')) {
    const item = { type: 'fileChange', id: 'i-1', changes: [{ path: 'app/page.tsx' }] }
    notify('item/started', { threadId: thread, item })
    const reply = await ask('item/fileChange/requestApproval', { reason: null })
    say(`edit:${reply.result.decision}`)
  }
  if (text.includes('question')) {
    const reply = await ask('item/tool/requestUserInput', {
      questions: [
        { id: 'q1', header: 'File', question: 'Which file?', options: [{ label: 'a.ts', description: 'First' }] },
        { id: 'q2', header: 'Why', question: 'Why?', options: null }
      ]
    })
    say(`answers:${JSON.stringify(reply.result.answers)}`)
  }
  if (text.includes('withdraw')) {
    void ask('item/commandExecution/requestApproval', { command: 'ls' })
    notify('serverRequest/resolved', { threadId: thread, requestId: nextServerId - 1 })
  }
  if (text.includes('subagent')) {
    const item = { type: 'collabAgentToolCall', id: 'c-1', prompt: 'Look', receiverThreadIds: [CHILD] }
    notify('item/started', { threadId: thread, item: { ...item, agentsStates: {} } })
    say('child text', CHILD)
    const command = { type: 'commandExecution', id: 'child-cmd', command: 'ls' }
    notify('item/started', { threadId: CHILD, item: command })
    notify('item/completed', {
      threadId: CHILD,
      item: { ...command, status: 'completed', aggregatedOutput: 'a.ts', exitCode: 0 }
    })
    notify('turn/completed', { threadId: CHILD, turn: { id: 'child-turn', status: 'completed', error: null } })
    notify('item/completed', {
      threadId: thread,
      item: { ...item, agentsStates: { [CHILD]: { status: 'completed', message: 'Found it' } } }
    })
    say(' after subagent')
    if (text.includes('wait')) {
      const wait = { type: 'collabAgentToolCall', id: 'c-2', receiverThreadIds: [CHILD], agentsStates: {} }
      notify('item/completed', { threadId: thread, item: wait })
      say('## Res', thread, 'm-2')
      say('more child text', CHILD, 'm-child-2')
      say('ult', thread, 'm-2')
      // Not streamed.
      notify('item/completed', { threadId: thread, item: { type: 'agentMessage', id: 'm-3', text: 'Bye' } })
    }
  }
  if (text.includes('think twice')) {
    const think = (threadId, itemId, delta) =>
      notify('item/reasoning/summaryTextDelta', { threadId, turnId: activeTurn, itemId, delta })
    const wait = { type: 'collabAgentToolCall', id: 'c-3', receiverThreadIds: [CHILD], agentsStates: {} }
    notify('item/completed', { threadId: thread, item: wait })
    think(thread, 'r-2', 'Wait for ')
    think(CHILD, 'r-child-1', 'Read a.ts.')
    think(thread, 'r-2', 'the agent.')
    notify('item/completed', { threadId: thread, item: { ...wait, id: 'c-4' } })
    // Not streamed.
    for (const [threadId, id] of [[thread, 'r-3'], [CHILD, 'r-child-2']]) {
      notify('item/completed', { threadId, item: { type: 'reasoning', id, summary: ['Check the result.'] } })
    }
  }
  if (text.includes('child goes on')) {
    // Not streamed.
    notify('item/completed', { threadId: CHILD, item: { type: 'agentMessage', id: 'm-child-3', text: 'Two are tests.' } })
  }
  if (text.includes('plan')) {
    notify('turn/plan/updated', {
      threadId: thread,
      explanation: 'Two steps',
      plan: [
        { step: 'Read', status: 'completed' },
        { step: 'Write', status: 'inProgress' }
      ]
    })
  }
  if (text.includes('unknown')) {
    const reply = await ask('item/tool/call', { tool: 'x' })
    say(`refused:${reply.error.code}`)
  }
  notify('thread/tokenUsage/updated', {
    threadId: thread,
    turnId: activeTurn,
    tokenUsage: { total: { totalTokens: 90000 }, last: { totalTokens: 60000 }, modelContextWindow: 200000 }
  })
  setTimeout(() => {
    endTurn()
    runGoal()
  }, 30)
}

function runGoal() {
  if (!goal || activeTurn) return
  const { id } = beginTurn()
  notify('turn/started', { threadId: thread, turn: { id } })
  say('goal work')
  notify('thread/goal/updated', { threadId: thread, goal: { objective: goal, status: 'complete' } })
  goal = null
  endTurn()
}

function opened(params) {
  return {
    thread: { id: thread },
    model: params.model ?? 'gpt-default',
    reasoningEffort: 'medium',
    cwd: params.cwd,
    instructionSources: existsSync(join(params.cwd, 'AGENTS.md')) ? [join(params.cwd, 'AGENTS.md')] : []
  }
}

const methods = {
  'account/read': () => ({
    account:
      FAKE_CODEX_ACCOUNT === 'none'
        ? null
        : FAKE_CODEX_ACCOUNT === 'key'
          ? { type: 'apiKey' }
          : { type: 'chatgpt', email: 'user@example.com', planType: 'plus' },
    requiresOpenaiAuth: true
  }),
  'configRequirements/read': () => ({ requirements: JSON.parse(FAKE_CODEX_REQUIREMENTS ?? 'null') }),
  'model/list': ({ cursor }) =>
    cursor
      ? {
          data: [
            {
              id: 'b',
              model: 'gpt-default',
              displayName: 'Default',
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
              defaultReasoningEffort: 'low',
              serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Faster' }]
            }
          ],
          nextCursor: null
        }
      : {
          data: [
            { id: 'a', model: 'gpt-other', displayName: 'Other', supportedReasoningEfforts: [] },
            { id: 'h', model: 'gpt-hidden', displayName: 'Hidden', hidden: true }
          ],
          nextCursor: 'next'
        },
  'config/read': () => ({ config: { model: process.env.FAKE_CODEX_MODEL ?? null } }),
  'account/rateLimits/read': () => ({
    rateLimits: { limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1700000000 } }
  }),
  'thread/start': (params) => {
    thread = `thread-${Object.keys(threads()).length + 1}`
    saveThread(false)
    saveHistory([])
    return opened(params)
  },
  'thread/resume': opened,
  'thread/read': () => ({ thread: { id: thread, turns: history().map((id) => ({ id })) } }),
  'thread/rollback': rollback,
  'thread/goal/set': ({ objective, status }) => {
    if (status === 'paused') {
      goal = null
      return { goal: { objective, status } }
    }
    goal = objective
    setTimeout(runGoal, 0)
    return { goal: { objective, status: 'active' } }
  },
  'thread/goal/clear': () => {
    goal = null
    return { cleared: true }
  },
  'thread/compact/start': () => {
    setTimeout(() => {
      notify('item/completed', { threadId: thread, item: { type: 'contextCompaction', id: 'k-1' } })
    }, 10)
    return {}
  },
  'turn/start': ({ input }) => {
    const unsaved = input[0].text === 'unsaved'
    const turn = beginTurn(!unsaved)
    if (!unsaved) setTimeout(() => void runTurn(input[0].text), 0)
    return { turn }
  },
  'turn/steer': ({ input, expectedTurnId }) => {
    const turnId = activeTurn
    say(`steered:${input[0].text}:${expectedTurnId === activeTurn}`)
    if (input[0].text === 'crash') process.exit(3)
    if (input[0].text === 'finish' || input[0].text === 'no answer') endTurn()
    return input[0].text === 'no answer' ? NO_REPLY : { turnId }
  },
  'turn/interrupt': () => {
    setTimeout(async () => {
      if (FAKE_CODEX_ASK_ON_INTERRUPT) await ask('item/commandExecution/requestApproval', { command: 'late' })
      endTurn('interrupted')
    }, 0)
    return {}
  }
}

function receive(message) {
  log(message)
  if (message.method === undefined) {
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
    return
  }
  if (message.method === FAKE_CODEX_REJECT) {
    send({ id: message.id, error: { code: -32600, message: 'Rejected' } })
    return
  }
  if (message.method === 'initialize') {
    handshake = 'initialize'
    send({ id: message.id, result: { userAgent: 'fake' } })
    return
  }
  if (message.method === 'initialized') {
    handshake = 'ready'
    return
  }
  if (handshake !== 'ready') {
    send({ id: message.id, error: { code: -32600, message: 'Not initialized' } })
    return
  }
  if (message.method === FAKE_CODEX_HANG) return
  if (message.method === 'account/rateLimits/read' && FAKE_CODEX_LIMITS_TOGETHER) {
    heldLimitsRead = message.id
    return
  }
  if (message.method === 'turn/start' && message.params.input[0].text === 'refused') {
    send({ id: message.id, error: { code: -32600, message: 'Rejected' } })
    return
  }
  if (message.method === 'thread/resume') {
    const { threadId } = message.params
    if (!threads()[threadId]) {
      send({ id: message.id, error: { code: -32600, message: `no rollout found for thread id ${threadId}` } })
      return
    }
    thread = threadId
  }
  if (message.method === 'turn/start' && message.params.input[0].text === 'instant') {
    // One write, so the client reads the reply and the end of the turn together.
    const { id } = beginTurn()
    activeTurn = null
    const reply = { id: message.id, result: { turn: { id } } }
    const ended = { method: 'turn/completed', params: { threadId: thread, turn: { id, status: 'completed' } } }
    process.stdout.write(`${JSON.stringify(reply)}\n${JSON.stringify(ended)}\n`)
    return
  }
  if (message.method === 'turn/start' && message.params.input[0].text.startsWith('early')) {
    // The turn begins before the reply to its start, and that reply never comes.
    const { id } = beginTurn()
    notify('turn/started', { threadId: thread, turn: { id, status: 'inProgress' } })
    if (message.params.input[0].text === 'early crash') process.exit(3)
    endTurn()
    return
  }
  if (message.method === 'turn/steer' && message.params.input[0].text === 'too late') {
    // One write, so the client reads the refusal and the end of the turn together.
    batch = []
    send({ id: message.id, error: { code: -32600, message: 'No active turn' } })
    endTurn()
    process.stdout.write(batch.join(''))
    batch = null
    return
  }
  if (message.method === 'thread/goal/set' && message.params.objective === 'instant') {
    // One write, so the client reads the reply and the whole goal turn together.
    goal = message.params.objective
    batch = []
    send({ id: message.id, result: { goal: { objective: goal, status: 'active' } } })
    runGoal()
    process.stdout.write(batch.join(''))
    batch = null
    return
  }
  const method = methods[message.method]
  if (!method) {
    send({ id: message.id, error: { code: -32601, message: 'Unknown method' } })
    return
  }
  const result = method(message.params)
  if (result !== NO_REPLY) send({ id: message.id, result })
}

log({ cwd: process.cwd(), pid: process.pid })
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  const lines = buffer.split('\n')
  buffer = lines.pop()
  for (const line of lines) receive(JSON.parse(line))
})
process.stdin.on('end', () => onInputEnd())
