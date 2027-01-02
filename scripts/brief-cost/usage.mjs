// Counts the tokens of whole turns, with subagents, from what each agent reports itself. The adapters of the app keep only
// the last count, for the context window, so each meter listens next to its adapter and changes nothing for the agent.
import { existsSync, readFileSync } from 'node:fs'

export const TOKEN_KINDS = ['input', 'cacheWrite', 'cacheRead', 'output']

const noTokens = () => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 })

/** A kind that one side does not know stays unknown, because a sum without it would look complete. */
export function addTokens(left, right) {
  return Object.fromEntries(
    TOKEN_KINDS.map((kind) => [kind, left[kind] === null || right[kind] === null ? null : left[kind] + right[kind]])
  )
}

const subtract = (left, right) => Object.fromEntries(TOKEN_KINDS.map((kind) => [kind, left[kind] - right[kind]]))

const contextOf = (usage) =>
  (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)

const textLength = (content) => {
  if (typeof content === 'string') {
    return content.length
  }
  return Array.isArray(content) ? content.reduce((sum, block) => sum + textLength(block?.text ?? block?.content ?? ''), 0) : 0
}

/** What the result of a tool brought into the context. */
function kindOfCall({ name, input }) {
  const target = JSON.stringify(input ?? {})
  if (target.includes('briefs.mjs')) {
    return 'script'
  }
  if (/\.carbon\/skills\/|SKILL\.md/.test(target)) {
    return 'skills'
  }
  return ['Read', 'Bash', 'Grep', 'Glob'].includes(name) ? 'code' : 'other'
}

const LEAST_CHARACTERS = 2.5

/**
 * Splits the context of each call by what is in it. The size of each context is exact. How much of its growth belongs to
 * which text is split by the number of characters, so the parts are estimates.
 */
export function createContextSplit() {
  /** One for the main agent and one for each subagent. */
  const agents = new Map()
  const added = {}
  const held = {}
  const add = (sums, kind, tokens) => {
    sums[kind] = (sums[kind] ?? 0) + tokens
  }
  const agentOf = (key) => {
    const agent = agents.get(key) ?? { size: 0, parts: {}, fresh: {} }
    agents.set(key, agent)
    return agent
  }
  return {
    /** Text that the next call of the agent gets for the first time. */
    note: (key, kind, length) => add(agentOf(key).fresh, kind, length),
    call: (key, size) => {
      const agent = agentOf(key)
      const fresh = Object.entries(agent.fresh)
      const length = fresh.reduce((sum, [, count]) => sum + count, 0)
      if (agent.size === 0) {
        // The rest of the first context is there before any work: the system prompt, the tools and the instructions.
        const known = fresh.map(([kind, count]) => [kind, Math.min(size, Math.round(count / 4))])
        const start = Math.max(0, size - known.reduce((sum, [, tokens]) => sum + tokens, 0))
        for (const [kind, tokens] of [['start', start], ...known]) {
          add(agent.parts, kind, tokens)
          add(added, kind, tokens)
        }
      } else if (size > agent.size) {
        const growth = size - agent.size
        // Text has at least so many characters for a token. What is left was never in a message, such as tools that the
        // program of the agent adds later, or thinking that it does not show.
        const seen = Math.min(growth, length / LEAST_CHARACTERS)
        for (const [kind, tokens] of [...fresh.map(([kind, count]) => [kind, (seen * count) / (length || 1)]), ['hidden', growth - seen]]) {
          if (tokens > 0) {
            add(agent.parts, kind, tokens)
            add(added, kind, tokens)
          }
        }
      } else {
        // The agent shortened its context.
        for (const kind of Object.keys(agent.parts)) {
          agent.parts[kind] *= size / agent.size
        }
      }
      agent.size = size
      agent.fresh = {}
      for (const [kind, tokens] of Object.entries(agent.parts)) {
        add(held, kind, tokens)
      }
    },
    /** `added` is how large each part is once. `held` counts it again for each call that had it in its context. */
    read: () => ({
      added: Object.fromEntries(Object.entries(added).map(([kind, tokens]) => [kind, Math.round(tokens)])),
      held: Object.fromEntries(Object.entries(held).map(([kind, tokens]) => [kind, Math.round(tokens)]))
    })
  }
}

const claudeTokens = (entries) =>
  entries.reduce(
    (sum, entry) =>
      addTokens(sum, {
        input: entry.inputTokens,
        cacheWrite: entry.cacheCreationInputTokens,
        cacheRead: entry.cacheReadInputTokens,
        output: entry.outputTokens
      }),
    noTokens()
  )

/**
 * Listens to the messages of the Agent SDK. `modelUsage` has the tokens of all models and subagents, but a resumed session
 * can go on from the totals of its earlier turns. The calls of the turn itself show which of both it is.
 */
export function createClaudeMeter({ allowsApiKey = false } = {}) {
  const split = createContextSplit()
  /** The last totals of each session. */
  const totals = new Map()
  let turns = []
  let version = null

  function listen() {
    const turn = { calls: new Map(), tools: new Map(), result: null, sessionId: null }
    turns.push(turn)
    return (message) => {
      if (message.type === 'system' && message.subtype === 'init') {
        version = message.claude_code_version ?? version
        // These runs are for the plan that is signed in, and a key would bill someone by the token.
        if (!allowsApiKey && message.apiKeySource && !['none', 'oauth'].includes(message.apiKeySource)) {
          throw new Error(`Claude uses an API key (${message.apiKeySource}) and not the plan that is signed in, so the run was stopped.`)
        }
      } else if (message.type === 'assistant') {
        const { id, usage, content = [] } = message.message
        const agent = message.parent_tool_use_id ?? 'main'
        // Claude sends one message for each block of an answer, and all of them have the usage of the same call.
        if (usage && !turn.calls.has(id)) {
          turn.calls.set(id, { cacheRead: usage.cache_read_input_tokens ?? 0, size: contextOf(usage) })
          split.call(agent, contextOf(usage))
        }
        for (const block of content) {
          if (block.type === 'tool_use') {
            turn.tools.set(block.id, block)
          }
          split.note(agent, 'answers', textLength(block.text ?? block.thinking ?? JSON.stringify(block.input ?? '')))
        }
      } else if (message.type === 'user') {
        const { content } = message.message
        const agent = message.parent_tool_use_id ?? 'main'
        for (const block of Array.isArray(content) ? content : [{ type: 'text', text: content }]) {
          const call = block.type === 'tool_result' ? turn.tools.get(block.tool_use_id) : null
          split.note(agent, call ? kindOfCall(call) : block.type === 'tool_result' ? 'other' : 'request', textLength(block.content ?? block.text))
        }
      } else if (message.type === 'result') {
        turn.result = message
        turn.sessionId = message.session_id
      }
    }
  }

  function read(turn) {
    const entries = Object.entries(turn.result.modelUsage ?? {})
    const now = { tokens: claudeTokens(entries.map(([, entry]) => entry)), cost: turn.result.total_cost_usd ?? 0 }
    const before = totals.get(turn.sessionId)
    totals.set(turn.sessionId, now)
    const seen = [...turn.calls.values()].reduce((sum, { cacheRead }) => sum + cacheRead, 0)
    const since = before && subtract(now.tokens, before.tokens)
    const goesOn =
      since &&
      TOKEN_KINDS.every((kind) => since[kind] >= 0) &&
      Math.abs(since.cacheRead - seen) <= Math.abs(now.tokens.cacheRead - seen)
    return {
      tokens: goesOn ? since : now.tokens,
      costUsd: goesOn ? now.cost - before.cost : now.cost,
      models: entries.map(([name, { canonicalModel }]) => canonicalModel ?? name)
    }
  }

  return {
    split,
    version: () => version,
    wrap: (sdk) => ({
      ...sdk,
      BUILTIN_TOOL_NAMES: sdk.BUILTIN_TOOL_NAMES,
      query: (params) => {
        const query = sdk.query(params)
        const onMessage = listen()
        return new Proxy(query, {
          get: (target, key) => {
            if (key === Symbol.asyncIterator) {
              return async function* () {
                for await (const message of target) {
                  onMessage(message)
                  yield message
                }
              }
            }
            const value = target[key]
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
      }
    }),
    /** What was used since the last time. The tokens are null when a turn ended without a report. */
    take: () => {
      // The adapter also opens Claude to ask what it supports, which calls no model.
      const ended = turns.filter(({ calls, result }) => calls.size > 0 || result)
      turns = []
      const reports = ended.flatMap((turn) => (turn.result ? [read(turn)] : []))
      const isWhole = ended.length > 0 && reports.length === ended.length
      return {
        tokens: isWhole ? reports.reduce((sum, { tokens }) => addTokens(sum, tokens), noTokens()) : null,
        costUsd: isWhole ? reports.reduce((sum, { costUsd }) => sum + costUsd, 0) : null,
        models: [...new Set(reports.flatMap(({ models }) => models))],
        calls: ended.reduce((sum, { calls }) => sum + calls.size, 0),
        largestContext: Math.max(0, ...ended.flatMap(({ calls }) => [...calls.values()].map(({ size }) => size)))
      }
    }
  }
}

/**
 * Reads what `codex-tee.mjs` wrote down. Codex reports a running total for each thread, also for one that goes on in a
 * later turn, and each subagent has a thread of its own. It does not say what it wrote to its cache, or what it cost.
 */
export function createCodexMeter(logFile) {
  const threads = new Map()
  const models = new Set()
  let position = 0
  return {
    take: () => {
      const before = [...threads.values()]
      const earlier = before.reduce((sum, { tokens }) => addTokens(sum, tokens), { ...noTokens(), cacheWrite: null })
      let calls = 0
      const lines = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').slice(0, -1) : []
      for (const line of lines.slice(position)) {
        const { method, params, result } = JSON.parse(line)
        if (result?.model && result.thread) {
          models.add(result.model)
        }
        const total = method === 'thread/tokenUsage/updated' ? params?.tokenUsage?.total : null
        if (![total?.inputTokens, total?.cachedInputTokens, total?.outputTokens].every(Number.isFinite)) {
          continue
        }
        const known = threads.get(params.threadId)
        if (known && known.total >= total.inputTokens + total.outputTokens) {
          // The same total can come more than once.
          continue
        }
        calls += 1
        threads.set(params.threadId, {
          total: total.inputTokens + total.outputTokens,
          tokens: {
            // Codex counts the cached tokens as input too.
            input: total.inputTokens - total.cachedInputTokens,
            cacheWrite: null,
            cacheRead: total.cachedInputTokens,
            output: total.outputTokens
          }
        })
      }
      position = lines.length
      const now = [...threads.values()].reduce((sum, { tokens }) => addTokens(sum, tokens), { ...noTokens(), cacheWrite: null })
      return {
        tokens: calls > 0 ? { ...subtract(now, earlier), cacheWrite: null } : null,
        costUsd: null,
        models: [...models],
        calls,
        largestContext: null
      }
    }
  }
}

/** Listens to the runs of the Cursor SDK, which report their tokens when they end. */
export function createCursorMeter() {
  let results = []
  const wrapAgent = (agent) =>
    new Proxy(agent, {
      get: (target, key) => {
        if (key === 'send') {
          return async (...args) => {
            const run = await target.send(...args)
            return new Proxy(run, {
              get: (inner, name) => {
                if (name === 'wait') {
                  return async () => {
                    const result = await inner.wait()
                    results.push(result)
                    return result
                  }
                }
                const value = inner[name]
                return typeof value === 'function' ? value.bind(inner) : value
              }
            })
          }
        }
        const value = target[key]
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
  return {
    wrap: (sdk) => ({
      ...sdk,
      createAgent: async (options) => wrapAgent(await sdk.createAgent(options)),
      resumeAgent: async (id, options) => wrapAgent(await sdk.resumeAgent(id, options))
    }),
    take: () => {
      const ended = results
      results = []
      const isWhole = ended.length > 0 && ended.every(({ usage }) => usage)
      return {
        tokens: isWhole
          ? ended.reduce(
              (sum, { usage }) =>
                addTokens(sum, {
                  // Cursor counts the whole prompt as input, with what it read from and wrote to the cache.
                  input: usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens,
                  cacheWrite: usage.cacheWriteTokens,
                  cacheRead: usage.cacheReadTokens,
                  output: usage.outputTokens
                }),
              noTokens()
            )
          : null,
        costUsd: null,
        models: [...new Set(ended.flatMap(({ model }) => (model?.id ? [model.id] : [])))],
        calls: null,
        largestContext: null
      }
    }
  }
}
