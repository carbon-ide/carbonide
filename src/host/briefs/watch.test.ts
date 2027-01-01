import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BriefSnapshot } from '../../shared/briefs'
import { HOST_MESSAGE, type HostEvent, type HostRequest, type HostResponse } from '../../shared/ipc'
import { createAgentRunHost } from '../agent-runs'
import { loadCompiledProject } from '../compilers'
import { createHostRuntime, type HostRuntimeOptions } from '../runtime'
import type { ProjectChangeListener } from '../watch'
import {
  GREET,
  GREET_DRAFTS,
  briefFile,
  commitAll,
  git,
  makeProject,
  put,
  waitFor,
  writeBriefs
} from './testkit'

const GREET_PATH = 'lib/greet.ts'
const HI = `fn:${GREET_PATH}::greet:0`
const QUIET_MS = 700

type Host = ReturnType<typeof createHostRuntime>
type Opened = {
  host: Host
  events: HostEvent[]
  responses: HostResponse[]
  briefs: () => BriefSnapshot[]
  latest: () => BriefSnapshot | undefined
  count: (type: HostEvent['type']) => number
}

const hosts: Host[] = []
const runFolders: string[] = []

afterEach(() => {
  for (const host of hosts.splice(0)) {
    host.stop()
  }
  for (const folder of runFolders.splice(0)) {
    rmSync(folder, { recursive: true, force: true })
  }
})

async function open(root: string, options: HostRuntimeOptions = {}): Promise<Opened> {
  // The default folder holds the runs of the developer's own app, and a new host cleans those up.
  const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-watch-runs-'))
  runFolders.push(runsDir)
  const host = createHostRuntime({ gitPollMs: 50, runsDir, ...options })
  hosts.push(host)
  const events: HostEvent[] = []
  const responses: HostResponse[] = []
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
  await host.handleRequest({ id: 'open', type: 'project.open', path: root })
  expect(responses.at(-1)?.type).toBe('project.opened')
  const briefs = (): BriefSnapshot[] =>
    events.flatMap((event) => (event.type === 'briefs.updated' ? [event.payload] : []))
  await waitFor(() => briefs().length > 0)
  return {
    host,
    events,
    responses,
    briefs,
    latest: () => briefs().at(-1),
    count: (type) => events.filter((event) => event.type === type).length
  }
}

const quiet = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, QUIET_MS))

describe('watching briefs', () => {
  it('shows briefs that are added, changed and deleted outside, without touching the graph', async () => {
    const root = makeProject()
    const project = await open(root)
    expect(project.latest()?.briefs[HI]).toEqual({ status: 'missing', line: null })

    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    await waitFor(() => project.latest()?.briefs[HI]?.line === 'Says hi')
    writeBriefs(root, GREET_PATH, { symbols: { greet: { line: 'Greets you' } } })
    await waitFor(() => project.latest()?.briefs[HI]?.line === 'Greets you')
    rmSync(join(root, '.carbon'), { recursive: true })
    await waitFor(() => project.latest()?.briefs[HI]?.status === 'missing')

    await quiet()
    expect(project.count('graph.updated')).toBe(1)
    expect(project.count('project.changed')).toBe(0)
  })

  it('reads briefs that changed while the project was closed', async () => {
    const root = makeProject()
    const first = await open(root)
    await first.host.handleRequest({ id: 'close', type: 'project.close' })
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const second = await open(root)
    expect(second.latest()?.briefs[HI]).toEqual({ status: 'current', line: 'Says hi' })
  })

  it('sends one update for its own write and still sees another brief written at the same moment', async () => {
    const root = makeProject()
    const project = await open(root)
    const updates = project.briefs().length
    const target = { kind: 'file', path: GREET_PATH } as const
    expect((await project.host.saveBriefs({ target, drafts: GREET_DRAFTS })).ok).toBe(true)
    await quiet()
    expect(project.briefs()).toHaveLength(updates + 1)

    const saving = project.host.saveBriefs({ target, drafts: { symbols: { greet: { line: 'Greets you' } } } })
    writeBriefs(root, 'app/page.tsx', { symbols: { Page: { line: 'The home page' } } })
    await saving
    await waitFor(() => project.latest()?.briefs['fn:app/page.tsx::Page:0']?.line === 'The home page')
    expect(project.latest()?.briefs[HI]?.line).toBe('Greets you')
    await quiet()
    expect(project.count('graph.updated')).toBe(1)
    expect(project.count('project.changed')).toBe(0)
  })

  it('loads the graph first when one batch holds source and briefs', async () => {
    const root = makeProject()
    const project = await open(root)
    const from = project.events.length
    put(root, 'lib/extra.ts', 'export function extra() { return 1 }\n')
    writeBriefs(root, 'lib/extra.ts', { symbols: { extra: { line: 'One more' } } })
    const extra = 'fn:lib/extra.ts::extra:0'
    await waitFor(() => project.latest()?.briefs[extra]?.line === 'One more')
    const types = project.events.slice(from).map((event) => event.type).filter((type) => type !== 'heartbeat')
    expect(types).toEqual(['project.changed', 'graph.updated', 'briefs.updated'])
    const changed = project.events.find((event) => event.type === 'project.changed')
    expect(changed?.type === 'project.changed' && changed.payload.paths).toEqual([join(root, 'lib/extra.ts')])
  })

  it('reads a brief that changes in one batch with a file in an ignored folder', async () => {
    const root = makeProject()
    const listeners: ProjectChangeListener[] = []
    const project = await open(root, {
      watch: (_root, onChange) => {
        listeners.push(onChange)
        return { ready: Promise.resolve(), failed: () => false, close: async () => undefined }
      }
    })
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const ignored = join(root, 'generated/client.ts')
    const brief = join(root, briefFile(GREET_PATH))
    // The watcher leaves the ignored file out of the paths for the map.
    listeners.at(-1)?.([ignored, brief], [brief])
    await waitFor(() => project.latest()?.briefs[HI]?.line === 'Says hi')
    expect(project.count('graph.updated')).toBe(1)
  })

  it('keeps the brief of a file that comes back under a new name until the graph has loaded', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    let loads = 0
    let gate = Promise.resolve()
    const project = await open(root, {
      briefCleanupDelayMs: 1000,
      load: async (path) => {
        loads += 1
        await gate
        return loadCompiledProject(path)
      }
    })
    rmSync(join(root, GREET_PATH))
    await waitFor(() => project.latest()?.briefs[HI] === undefined)

    let finish = (): void => undefined
    gate = new Promise((resolve) => {
      finish = resolve
    })
    const before = loads
    put(root, 'lib/hello.ts', GREET)
    await waitFor(() => loads > before)
    // The cleanup is due while the graph is still loading.
    await new Promise((resolve) => setTimeout(resolve, 1300))
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(true)
    finish()
    await waitFor(() => project.latest()?.briefs['fn:lib/hello.ts::greet:0']?.line === 'Says hi')
  })

  it('ignores a nested .carbon folder', async () => {
    const root = makeProject()
    const project = await open(root)
    const updates = project.events.filter((event) => event.type !== 'heartbeat').length
    put(root, 'packages/web/.carbon/briefs/files/lib/greet.ts.json', '{}')
    await quiet()
    expect(project.events.filter((event) => event.type !== 'heartbeat')).toHaveLength(updates)
  })

  it('marks briefs after a checkout and starts no agent', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'next')
    put(root, GREET_PATH, GREET.replace('"hi"', '"hello"'))
    put(root, 'lib/extra.ts', 'export function extra() { return 1 }\n')
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    const project = await open(root)
    expect(project.latest()?.briefs[HI]?.status).toBe('current')

    git(root, 'switch', '-q', 'next')
    await waitFor(() => project.latest()?.briefs['file:lib/extra.ts']?.status === 'missing')
    await waitFor(() => project.latest()?.briefs[HI]?.status === 'stale')
    await quiet()
    expect(project.latest()).toMatchObject({ settled: true })
    expect(project.count('adapter.event')).toBe(0)
    expect(git(root, 'status', '--porcelain')).toBe('')
  })

  it('marks an edited file only once the edits stop, and drops the mark with a new brief', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const project = await open(root, { briefMarkDelayMs: 1500 })
    const page = 'fn:app/page.tsx::Page:0'
    let lastEdit = 0
    for (const word of ['hello', 'hey', 'howdy']) {
      lastEdit = Date.now()
      put(root, GREET_PATH, GREET.replace('"hi"', `"${word}"`))
      await new Promise((resolve) => setTimeout(resolve, 700))
    }
    await waitFor(() => project.latest()?.marks.includes(HI) === true)
    expect(Date.now() - lastEdit).toBeGreaterThanOrEqual(1500)
    expect(project.latest()?.briefs[HI]).toEqual({ status: 'stale', line: 'Says hi' })
    expect(project.latest()?.marks).not.toContain(`fn:${GREET_PATH}::bye:0`)
    // This brief was missing all along.
    expect(project.latest()?.briefs[page]?.status).toBe('missing')
    expect(project.latest()?.marks).not.toContain(page)

    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    await waitFor(() => project.latest()?.marks.length === 0)
    const revisions = project.briefs().map((snapshot) => snapshot.revision)
    expect(revisions).toEqual([...new Set(revisions)].sort((left, right) => left - right))
  })

  it('marks missing and stale cards after a checkout, not current ones, and starts no agent', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'next')
    put(root, GREET_PATH, GREET.replace('"hi"', '"hello"'))
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    const runs = createAgentRunHost({ runsDir: join(root, '..', `${basename(root)}-runs`) })
    runFolders.push(join(root, '..', `${basename(root)}-runs`))
    const start = vi.spyOn(runs, 'start')
    const project = await open(root, { briefMarkDelayMs: 600, agentRuns: runs })
    await quiet()
    expect(project.latest()?.marks).toEqual([])

    git(root, 'switch', '-q', 'next')
    await waitFor(() => project.latest()?.marks.includes(HI) === true)
    const { marks = [], briefs = {} } = project.latest() ?? {}
    expect(marks).toContain(HI)
    // The route and its file have one brief, so they have one mark.
    expect(marks).toContain('route:/')
    expect(marks).toContain('file:app/page.tsx')
    expect(marks).not.toContain(`fn:${GREET_PATH}::bye:0`)
    expect(marks).toEqual(Object.keys(briefs).filter((id) => briefs[id]?.status !== 'current'))
    expect(start).not.toHaveBeenCalled()
    expect(project.count('adapter.event')).toBe(0)
  })

  it('gives a route and its file the same brief', async () => {
    const root = makeProject()
    writeBriefs(root, 'app/page.tsx', { brief: { line: 'The home page' } })
    const project = await open(root)
    const shared = { status: 'current', line: 'The home page' }
    expect(project.latest()?.briefs['route:/']).toEqual(shared)
    expect(project.latest()?.briefs['file:app/page.tsx']).toEqual(shared)
  })

  it('keeps the briefs of a run off the open project until the run is accepted', async () => {
    const root = makeProject()
    commitAll(root)
    const project = await open(root)
    const ask = async (request: HostRequest): Promise<HostResponse | undefined> => {
      const from = project.responses.length
      await project.host.handleRequest(request)
      return project.responses.slice(from).find((response) => response.id === request.id)
    }
    const started = await ask({ id: 'start', type: 'agent-run.start' })
    if (started?.type !== 'agent-run.started') {
      throw new Error('The run did not start.')
    }
    writeBriefs(started.run.cwd, GREET_PATH, GREET_DRAFTS)
    await quiet()
    expect(project.latest()?.briefs[HI]).toEqual({ status: 'missing', line: null })

    const runId = started.run.id
    expect((await ask({ id: 'stop', type: 'agent-run.stop', runId }))?.type).toBe('agent-run.updated')
    expect((await ask({ id: 'accept', type: 'agent-run.accept', runId }))?.type).toBe('agent-run.accepted')
    await waitFor(() => project.latest()?.briefs[HI]?.line === 'Says hi')
  })

  it('does not confirm a brief right after an Accept that changed its code, until the user saw the new state', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    put(root, GREET_PATH, GREET.replace('"hi"', '"hello"'))
    commitAll(root)
    const project = await open(root)
    expect(project.latest()?.briefs[HI]?.status).toBe('stale')
    const before = readFileSync(join(root, briefFile(GREET_PATH)), 'utf8')
    const answer = (id: string): HostResponse | undefined => project.responses.find((response) => response.id === id)
    await project.host.handleRequest({ id: 'start', type: 'agent-run.start' })
    const started = answer('start')
    if (started?.type !== 'agent-run.started') {
      throw new Error('The run did not start.')
    }
    const runId = started.run.id
    const changed = GREET.replace('"hi"', '"hey"')
    put(started.run.cwd, GREET_PATH, changed)
    await project.host.handleRequest({ id: 'stop', type: 'agent-run.stop', runId })

    const confirm = (id: string): Promise<void> => {
      const { revision = 0, hostId = '' } = project.latest() ?? {}
      const brief = { root, node: HI, line: 'Says hi', revision, hostId }
      return project.host.handleRequest({ id, type: 'briefs.confirm', ...brief })
    }
    await Promise.all([project.host.handleRequest({ id: 'accept', type: 'agent-run.accept', runId }), confirm('early')])
    await waitFor(() => answer('accept') !== undefined && answer('early') !== undefined)
    expect(answer('accept')?.type).toBe('agent-run.accepted')
    expect(readFileSync(join(root, GREET_PATH), 'utf8')).toBe(changed)
    expect(answer('early')).toMatchObject({
      type: 'briefs.confirmed',
      result: { ok: false, error: expect.stringContaining('again first') }
    })
    expect(readFileSync(join(root, briefFile(GREET_PATH)), 'utf8')).toBe(before)

    let turn = 0
    await vi.waitFor(async () => {
      turn += 1
      await confirm(`late-${turn}`)
      expect(answer(`late-${turn}`)).toMatchObject({ type: 'briefs.confirmed', result: { ok: true } })
    }, 10_000)
  })

  it('drops the mark of a brief that the user confirms, and only for the open project', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const project = await open(root, { briefMarkDelayMs: 100 })
    put(root, GREET_PATH, GREET.replace('"hi"', '"hello"'))
    await waitFor(() => project.latest()?.marks.includes(HI) === true)

    const confirm = async (request: {
      root: string
      line: string
      hostId?: string
    }): Promise<HostResponse | undefined> => {
      const { revision = 0, hostId = '' } = project.latest() ?? {}
      const brief = { node: HI, revision, hostId, ...request }
      await project.host.handleRequest({ id: 'confirm', type: 'briefs.confirm', ...brief })
      return project.responses.at(-1)
    }
    // The window still shows the briefs of the last host, whose revisions say nothing about these.
    expect(await confirm({ root, line: 'Says hi', hostId: 'last-host' })).toMatchObject({
      type: 'briefs.confirmed',
      result: { ok: false, error: expect.stringContaining('process was restarted') }
    })
    expect(project.latest()?.marks).toContain(HI)
    expect(await confirm({ root: `${root}-other`, line: 'Says hi' })).toMatchObject({
      type: 'briefs.confirmed',
      result: { ok: false, error: 'That project is no longer open.' }
    })
    expect(await confirm({ root, line: 'Says hi' })).toMatchObject({ type: 'briefs.confirmed', result: { ok: true } })
    await waitFor(() => project.latest()?.marks.includes(HI) === false)
    expect(project.latest()?.briefs[HI]).toEqual({ status: 'current', line: 'Says hi' })
  })

  it('answers briefs.get with the newest briefs', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const project = await open(root)
    let reply: HostResponse | undefined
    project.host.attachPort({
      on: () => undefined,
      start: () => undefined,
      postMessage: (message) => {
        reply = message as HostResponse
      }
    })
    await project.host.handleRequest({ id: 'briefs', type: 'briefs.get' })
    expect(reply).toEqual({ id: 'briefs', type: 'briefs.state', snapshot: project.latest() })
  })
})
