// Fills all briefs of a project with Ask agent, as a user would: the host of the app runs, the requests are the ones of the
// map, all of them go to one chat, and the edits are accepted at the end.
import { execFileSync } from 'node:child_process'
import { copyFileSync, lstatSync, mkdirSync, readlinkSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DENIED, permits } from './permit.mjs'
import { addTokens } from './usage.mjs'

const WAIT_MS = 120_000
/** A request for 20 files takes minutes. One that takes this long is stuck. */
const TURN_MS = 45 * 60_000
const CHAT = 'brief-cost'
const CODE_FILE = /\.(?:[jt]sx?|[cm]js)$/i

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=Carbonide', '-c', 'user.email=carbonide@localhost', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })

/**
 * The briefs and skills of the project itself. The app keeps skills that have its version, so a script of the project
 * would run in the place of the one of the app. A link can stand for one of the folders.
 */
const LEFT_OUT = /^\.carbon(?:$|\/(?:briefs|skills)(?:\/|$))/i

/** Copies what git tracks to a repository of its own, without briefs and skills of Carbonide. Gives the commit and the number of code files. */
export function copyProject(from, to) {
  if (git(from, 'status', '--porcelain', '--', '.').trim()) {
    throw new Error(`${from} has changes that are not committed, so no commit says what is measured.`)
  }
  const files = git(from, 'ls-files', '-z').split('\0').filter((file) => file && !LEFT_OUT.test(file))
  for (const file of files) {
    const [source, target] = [join(from, file), join(to, file)]
    const info = lstatSync(source)
    mkdirSync(dirname(target), { recursive: true })
    if (info.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), target)
    } else if (info.isDirectory()) {
      throw new Error(`${file} is a submodule, and those cannot be copied.`)
    } else {
      copyFileSync(source, target)
    }
  }
  git(to, 'init', '-q', '-b', 'main')
  git(to, 'add', '-A', '-f')
  git(to, 'commit', '-q', '--no-verify', '-m', 'The measured project')
  // The project can be a folder of a repository that goes on without it.
  return { commit: git(from, 'log', '-1', '--format=%H', '--', '.').trim(), codeFiles: files.filter((file) => CODE_FILE.test(file)).length }
}

async function until(find, what, limitMs = WAIT_MS) {
  for (const end = Date.now() + limitMs; ; ) {
    const found = await find()
    if (found) {
      return found
    }
    if (Date.now() > end) {
      throw new Error(`Timed out waiting for ${what}.`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** The app without a window, with one project open. `closed` is the folder that holds everything of the measurement. */
export async function openProject(app, { root, runsDir, closed, adapters, home }) {
  const host = app.createHostRuntime({ adapters, runsDir, ...(home ? { home } : {}) })
  const responses = new Map()
  const state = { briefs: null, end: null, runId: null, cwd: null, denied: [], tools: {}, texts: [], usagePause: null }
  let nextId = 0
  const request = async (payload, limitMs) => {
    nextId += 1
    const id = `request-${nextId}`
    await host.handleRequest({ ...payload, id })
    return until(() => responses.get(id), payload.type, limitMs)
  }
  const onChat = ({ event }) => {
    if (event.type === 'chat.started') {
      state.runId = event.runId
    } else if (event.type === 'session.started') {
      state.cwd = event.cwd
    } else if (event.type === 'tool') {
      state.tools[event.name] = (state.tools[event.name] ?? 0) + 1
    } else if (event.type === 'text' || event.type === 'warning') {
      state.texts.push(event.text ?? event.message)
    } else if (event.type === 'permission') {
      const isAllowed = state.cwd !== null && permits(event, state.cwd, closed)
      if (!isAllowed) {
        state.denied.push(`${event.tool}: ${event.subject?.text ?? event.detail}`.slice(0, 300))
      }
      const answer = isAllowed ? { decision: 'allow' } : { decision: 'deny', feedback: DENIED }
      void request({ type: 'chat.answer', chatId: CHAT, requestId: event.requestId, ...answer })
    } else if (event.type === 'question') {
      const answer = 'Nobody can answer now. Decide by the skill.'
      void request({ type: 'chat.answer', chatId: CHAT, requestId: event.requestId, answer })
    } else if (event.type === 'session.ended') {
      state.end = event
    }
  }
  host.attachPort({
    on: () => undefined,
    start: () => undefined,
    postMessage: (message) => {
      if (!message.event) {
        responses.set(message.id, message)
      } else if (message.event.type === 'briefs.updated') {
        state.briefs = message.event.payload
      } else if (message.event.type === 'chat.event') {
        onChat(message.event.payload)
      }
    }
  })

  const opened = await request({ type: 'project.open', path: root })
  if (opened.type !== 'project.opened') {
    throw new Error(opened.error ?? `The project could not be opened: ${opened.type}`)
  }
  const listRuns = async () => (await request({ type: 'agent-run.list' })).runs

  /** The request that the map of the whole project would send now. `waiting` has the brief files to leave out. */
  async function nextRequest(waiting = new Set()) {
    await until(() => state.briefs?.settled && !state.briefs.ignoredUnknown, 'the briefs')
    const { snapshot } = await request({ type: 'graph.get' })
    const project = app.projectFiles(snapshot.graph)
    const view = { project, changed: new Set(), scope: app.WHOLE_PROJECT, filter: 'all', openHeights: new Map(), saved: {} }
    const ids = app.boardBriefs(snapshot.graph, project, app.buildBoard(view), null, true)
    return app.briefRequest(snapshot.graph, state.briefs.briefs, ids, waiting)
  }

  return {
    nextRequest,
    /** Says yes to the brief skills, like the user does before the first request. */
    addSkills: async () => {
      const { state: found } = await request({ type: 'skills.check', root })
      if (!found || found.error || found.askRefusal) {
        throw new Error(found?.error ?? found?.askRefusal ?? 'The brief skills could not be checked.')
      }
      const changes = app.approvalsOf(found.changes)
      if (changes.length > 0) {
        const { result } = await request({ type: 'skills.add', root, folder: found.folder, changes })
        if (!result.ok) {
          throw new Error(result.error)
        }
        git(root, 'add', '-A', '-f')
        git(root, 'commit', '-q', '--no-verify', '-m', 'Add the brief skills')
      }
    },
    /** The brief files that an agent wrote and that nobody has accepted. */
    waiting: async () => {
      const runs = await until(async () => {
        const listed = await listRuns()
        return listed.every((run) => run.settled || run.status === 'review') && listed
      }, 'the edits of the agent')
      const own = runs.filter((run) => !run.settled)
      return new Set([...app.writtenBriefs(new Map(), own).values()].flat())
    },
    ask: async (prompt, { provider, model, permissionMode }) => {
      Object.assign(state, { end: null, denied: [], tools: {}, texts: [] })
      const started = performance.now()
      const sent = await request({
        type: 'chat.send',
        chatId: CHAT,
        root,
        folder: app.folderIdentity(root),
        prompt,
        provider,
        permissionMode,
        // The app offers its four tools with every message. Its MCP servers belong to the user and are left out.
        delegates: true,
        visuals: true,
        themesFolder: join(closed, 'themes'),
        ...(model ? { model } : {})
      })
      if (!sent.result?.ok) {
        // A usage limit can also refuse the start, and the end of the session says so.
        return { ms: 0, error: sent.result?.error ?? 'The request was not sent.', usagePause: state.end?.usagePause ?? null, denied: [], tools: {}, text: '' }
      }
      try {
        await until(() => state.end, 'the agent', TURN_MS)
      } catch (error) {
        await request({ type: 'chat.stop', chatId: CHAT })
        await until(() => state.end, 'the agent to stop')
        state.end = { ...state.end, reason: 'error', error: error.message }
      }
      const { reason, error, usagePause = null } = state.end
      return {
        ms: Math.round(performance.now() - started),
        error: reason === 'completed' ? null : (error ?? `The turn was ${reason}.`),
        usagePause,
        denied: state.denied,
        tools: state.tools,
        text: state.texts.join('')
      }
    },
    accept: async () => {
      const revision = state.briefs?.revision
      const accepted = await request({ type: 'agent-run.accept', runId: state.runId })
      if (accepted.type !== 'agent-run.accepted') {
        throw new Error(accepted.error ?? 'The briefs could not be accepted.')
      }
      await until(() => state.briefs?.revision !== revision && state.briefs?.settled, 'the accepted briefs')
      // More files can still be read.
      await new Promise((resolve) => setTimeout(resolve, 1500))
    },
    stop: () => host.stop()
  }
}

const linesOf = (prompt, start) => prompt.split('\n').filter((line) => line.startsWith(start)).length

/** Counts what a request names. */
export const countPlaces = ({ covered, prompt }) => ({
  briefs: covered,
  files: linesOf(prompt, '- File '),
  groups: linesOf(prompt, '- Feature ') + linesOf(prompt, '- Capability ')
})

/** Counts everything that needs a brief, without an agent. */
export async function countProject(project, app) {
  const waiting = new Set()
  const total = { briefs: 0, files: 0, groups: 0, requests: 0 }
  const request = await project.nextRequest()
  for (let next = request; next; next = await project.nextRequest(waiting)) {
    const places = countPlaces(next)
    for (const key of Object.keys(places)) {
      total[key] += places[key]
    }
    total.requests += 1
    for (const [, kind, name] of next.prompt.matchAll(/^- (File|Feature|Capability) ("(?:[^"\\]|\\.)*")/gm)) {
      const target = JSON.parse(name)
      waiting.add(app.briefFileOf(kind === 'File' ? { kind: 'file', path: target } : { kind: 'group', id: target }))
    }
  }
  return { ...total, symbols: total.briefs - total.files - total.groups }
}

const plus = (left, right) => (left === null || right === null ? null : left + right)

/**
 * Asks until no brief is missing. `save` gets the record after each request, so nothing that was paid for is lost. It
 * never throws for what an agent does.
 */
export async function fillBriefs(project, { meter, provider, model, permissionMode, record, save, log = () => undefined }) {
  Object.assign(record, { status: 'running', requests: [], tokens: null, costUsd: null, ms: 0, calls: 0 })
  const end = (status, reason = null) => {
    Object.assign(record, { status, reason, endedAt: new Date().toISOString() })
    save()
    return record
  }
  try {
    let waiting = new Set()
    let acceptedAt = null
    let emptyAnswers = 0
    for (;;) {
      const next = await project.nextRequest(waiting)
      if (!next && waiting.size === 0) {
        return end('complete')
      }
      if (!next) {
        await project.accept()
        waiting = new Set()
        const left = await project.nextRequest()
        if (left && acceptedAt === left.count) {
          return end('incomplete', `${left.count} briefs are still missing.`)
        }
        acceptedAt = left?.count ?? null
        continue
      }
      const places = countPlaces(next)
      const { text, usagePause, ...turn } = await project.ask(next.prompt, { provider, model, permissionMode })
      const usage = meter.take()
      record.requests.push({ ...places, ...turn, ...usage })
      const isFirst = record.requests.length === 1
      record.tokens = isFirst ? usage.tokens : record.tokens && usage.tokens && addTokens(record.tokens, usage.tokens)
      record.costUsd = isFirst ? usage.costUsd : plus(record.costUsd, usage.costUsd)
      record.calls = isFirst ? usage.calls : plus(record.calls, usage.calls)
      record.ms += turn.ms
      record.models = [...new Set([...(record.models ?? []), ...usage.models])]
      record.version = meter.version?.() ?? record.version ?? null
      if (meter.split) {
        record.context = meter.split.read()
      }
      save()
      log(`  request ${record.requests.length}: ${places.briefs} briefs, ${Math.round(turn.ms / 1000)} s, ${usage.costUsd === null ? 'no cost reported' : `$${usage.costUsd.toFixed(2)}`}${turn.denied.length > 0 ? `, ${turn.denied.length} denied` : ''}`)
      if (turn.error) {
        return end(usagePause ? 'usage-limit' : 'error', turn.error)
      }
      const before = waiting.size
      waiting = await project.waiting()
      // An agent can end its turn before it wrote anything. A user asks once more then, and that costs too.
      if (waiting.size > before) {
        emptyAnswers = 0
      } else if (emptyAnswers === 1) {
        return end('incomplete', `The agent wrote no briefs for the same request twice. It said: ${text.slice(-500)}`)
      } else {
        emptyAnswers = 1
      }
    }
  } catch (error) {
    return end('error', error instanceof Error ? error.message : String(error))
  }
}
