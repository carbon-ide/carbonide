import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FAKE_CAPABILITIES } from '../../shared/adapters'
import { briefRequest, type BriefRequest } from '../../shared/brief-request'
import type { BriefSnapshot } from '../../shared/briefs'
import type { GraphSnapshot } from '../../shared/graph'
import { HOST_MESSAGE, type HostEvent, type HostRequest, type HostResponse } from '../../shared/ipc'
import type { AdapterSessionContext, AgentAdapter } from '../adapters/types'
import { folderIdentity } from '../run-files'
import { createHostRuntime } from '../runtime'
import type { BriefDrafts } from './format'
import { GREET, GREET_DRAFTS, briefFile, commitAll, git, makeProject, put, waitFor, writeBriefs } from './testkit'

const SCRIPT = '.carbon/skills/update/scripts/briefs.mjs'
const GREET_PATH = 'lib/greet.ts'
const HI = `fn:${GREET_PATH}::greet:0`
const CHANGED = GREET.replace('"hi"', '"hello"')

type Unsent = HostRequest extends infer Request ? (Request extends { id: string } ? Omit<Request, 'id'> : never) : never

const hosts: Array<ReturnType<typeof createHostRuntime>> = []
const folders: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(hosts.splice(0).map((host) => host.stop()))
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true })
  }
})

function tempFolder(name: string): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), `carbonide-ask-${name}-`)))
  folders.push(folder)
  return folder
}

/** What an agent writes for the places that a request names, and nothing else. */
function draftFor(prompt: string): { files: Record<string, BriefDrafts>; groups: Record<string, unknown> } {
  const names = (text: string): string[] => (text.match(/"(?:[^"\\]|\\.)*"/g) ?? []).map((name) => JSON.parse(name) as string)
  const files: Record<string, BriefDrafts> = {}
  const groups: Record<string, unknown> = {}
  for (const line of prompt.split('\n')) {
    const [first = '', ...rest] = names(line)
    if (line.startsWith('- File ')) {
      files[first] = {
        ...(line.includes('the file itself') ? { brief: { line: 'About this file' } } : {}),
        symbols: Object.fromEntries(rest.map((symbol) => [symbol, { line: `About ${symbol}` }]))
      }
    } else if (line.startsWith('- ')) {
      groups[first] = { members: rest, brief: { line: 'About this group' } }
    }
  }
  return { files, groups }
}

/** Follows a request with the real script, in the folder that the host gave it. */
function briefAgent() {
  const contexts: AdapterSessionContext[] = []
  const run: AgentAdapter['start'] = async (context) => {
    contexts.push(context)
    const draft = join(tempFolder('draft'), 'draft.json')
    writeFileSync(draft, JSON.stringify(draftFor(context.prompt)))
    const ran = spawnSync(process.execPath, [join(context.cwd, SCRIPT), 'write', draft], {
      cwd: context.cwd,
      encoding: 'utf8'
    })
    setTimeout(() => {
      context.emit({ type: 'text', sessionId: context.sessionId, text: ran.stderr || ran.stdout })
      context.emit(
        ran.status === 0
          ? { type: 'session.ended', sessionId: context.sessionId, reason: 'completed' }
          : { type: 'session.ended', sessionId: context.sessionId, reason: 'error', error: ran.stderr }
      )
    }, 5)
    return {
      sessionId: context.sessionId,
      cwd: context.cwd,
      answerPermission: () => undefined,
      answerQuestion: () => undefined,
      cancel: () => undefined
    }
  }
  const adapter: AgentAdapter = { provider: 'fake', capabilities: () => FAKE_CAPABILITIES, start: run, resume: run }
  return { adapter, contexts }
}

function makeSkilledProject(): string {
  const root = realpathSync(makeProject())
  folders.push(root)
  cpSync(resolve('.carbon/skills'), join(root, '.carbon/skills'), { recursive: true })
  return root
}

async function open(root: string) {
  const { adapter, contexts } = briefAgent()
  const host = createHostRuntime({
    adapters: [adapter],
    runsDir: tempFolder('runs'),
    home: tempFolder('home'),
    gitPollMs: 50,
    briefMarkDelayMs: 100
  })
  hosts.push(host)
  const responses: HostResponse[] = []
  const events: HostEvent[] = []
  host.attachPort({
    on: () => undefined,
    start: () => undefined,
    postMessage: (message) => {
      const envelope = message as HostResponse | { type: typeof HOST_MESSAGE.event; event: HostEvent }
      if ('event' in envelope) {
        events.push(envelope.event)
      } else {
        responses.push(envelope)
      }
    }
  })
  let count = 0
  const request = async (payload: Unsent): Promise<HostResponse> => {
    count += 1
    const id = `request-${count}`
    await host.handleRequest({ ...payload, id } as HostRequest)
    return vi.waitFor(() => responses.find((response) => response.id === id) ?? Promise.reject(new Error('No answer yet.')))
  }
  expect((await request({ type: 'project.open', path: root })).type).toBe('project.opened')
  const briefs = (): BriefSnapshot | undefined =>
    events.flatMap((event) => (event.type === 'briefs.updated' ? [event.payload] : [])).at(-1)
  await waitFor(() => briefs()?.settled === true)
  const response = await request({ type: 'graph.get' })
  const { graph } = (response.type === 'graph.state' ? response.snapshot : null) as GraphSnapshot
  const cards = [...graph.groups, ...graph.nodes].map(({ id }) => id)
  const ends = (): number =>
    events.filter((event) => event.type === 'chat.event' && event.payload.event.type === 'session.ended').length
  return {
    contexts,
    briefs,
    request,
    /** What the canvas of the whole project would ask for now. */
    pending: (): BriefRequest | null => briefRequest(graph, briefs()?.briefs ?? {}, cards),
    /** Sends a request the way the chat does, and waits for the end of the turn. */
    ask: async (prompt: string): Promise<string> => {
      const before = ends()
      const sent = await request({
        type: 'chat.send',
        chatId: 'chat-1',
        root,
        folder: folderIdentity(root),
        prompt,
        provider: 'fake'
      })
      expect(sent).toMatchObject({ type: 'chat.done', result: { ok: true } })
      await waitFor(() => ends() > before, 'the end of the turn')
      const listed = await request({ type: 'agent-run.list' })
      return (listed.type === 'agent-run.state' && listed.runs.at(-1)?.id) || ''
    }
  }
}

describe('asking an agent for briefs', () => {
  it('fills the project after Accept, keeps the line of a person, and shows the same in a clone', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch')
    const root = makeSkilledProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const file = briefFile(GREET_PATH)
    put(root, file, readFileSync(join(root, file), 'utf8').replace('Says hi', 'My own words'))
    put(root, GREET_PATH, CHANGED)
    commitAll(root)

    const project = await open(root)
    expect(project.contexts).toHaveLength(0)
    const asked = project.pending()
    expect(asked?.prompt).toContain('- File "app/page.tsx": the file itself and the symbol "Page"')
    expect(asked?.prompt.split('\n')).toContain(`- File "${GREET_PATH}": the file itself`)
    expect(asked?.prompt).toMatch(/^- Feature .*, with the members /m)
    // The person's line and the code are never sent.
    expect(asked?.prompt).not.toMatch(/"greet"|My own words|hello/)

    const before = project.briefs()?.briefs
    const runId = await project.ask(asked?.prompt ?? '')
    expect(project.contexts).toHaveLength(1)
    expect(project.contexts[0]?.cwd).not.toBe(root)
    expect(project.briefs()?.briefs).toEqual(before)

    expect((await project.request({ type: 'agent-run.accept', runId })).type).toBe('agent-run.accepted')
    await waitFor(() => project.pending() === null)
    expect(project.briefs()?.briefs[HI]).toEqual({ status: 'stale', line: 'My own words', edited: true })

    // Newer briefs can still arrive after the Accept, and then the answer is to look again.
    await vi.waitFor(async () => {
      const { revision = 0, hostId = '' } = project.briefs() ?? {}
      const brief = { root, node: HI, line: 'My own words', revision, hostId }
      const confirmed = await project.request({ type: 'briefs.confirm', ...brief })
      expect(confirmed).toMatchObject({ type: 'briefs.confirmed', result: { ok: true } })
    }, 10_000)
    await waitFor(() => Object.values(project.briefs()?.briefs ?? {}).every(({ status }) => status === 'current'))
    await waitFor(() => project.briefs()?.marks.length === 0)

    commitAll(root)
    const clone = join(tempFolder('clone'), 'elsewhere')
    git(root, 'clone', '-q', root, clone)
    const other = await open(clone)
    await waitFor(() => other.briefs()?.briefs[HI]?.status === 'current')
    expect(other.briefs()?.briefs).toEqual(project.briefs()?.briefs)
    expect(other.briefs()?.marks).toEqual([])
    expect(other.pending()).toBeNull()
    expect(other.contexts).toHaveLength(0)
    expect(fetched).not.toHaveBeenCalled()
  }, 60_000)

  it('leaves the briefs of the open project as they were after Discard', async () => {
    const root = makeSkilledProject()
    commitAll(root)
    const project = await open(root)
    const before = project.briefs()?.briefs
    const runId = await project.ask(project.pending()?.prompt ?? '')
    expect(existsSync(join(project.contexts[0]?.cwd ?? '', briefFile(GREET_PATH)))).toBe(true)

    expect((await project.request({ type: 'agent-run.discard', runId })).type).toBe('agent-run.discarded')
    await new Promise((done) => setTimeout(done, 700))
    expect(project.briefs()?.briefs).toEqual(before)
    expect(existsSync(join(root, '.carbon/briefs'))).toBe(false)
    expect(git(root, 'status', '--porcelain')).toBe('')
  }, 60_000)

  it('starts no session when a checkout puts briefs out of date', async () => {
    const root = makeSkilledProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'next')
    put(root, GREET_PATH, CHANGED)
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    const project = await open(root)
    git(root, 'switch', '-q', 'next')
    await waitFor(() => project.briefs()?.marks.includes(HI) === true)
    await new Promise((done) => setTimeout(done, 700))
    expect(project.contexts).toHaveLength(0)
    expect(await project.request({ type: 'agent-run.list' })).toMatchObject({ type: 'agent-run.state', runs: [] })
  }, 60_000)
})
