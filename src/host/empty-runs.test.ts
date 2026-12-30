import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FAKE_CAPABILITIES } from '../shared/adapters'
import type { ChatRewindRequest, ChatStartedEvent } from '../shared/chat'
import { newProject, startRun, stopRun, writeFiles, type Files } from './accept.fixtures'
import type { AdapterSessionContext, AgentAdapter } from './adapters/types'
import { createAgentRunHost } from './agent-runs'
import { canCreateSymlink, commitAll, git, initGitProject, writeNextFiles } from './agent-runs.fixtures'
import { CHAT, PAGE, WAIT_MS, openChat, say, scripted } from './chat.fixtures'

type Step = (context: AdapterSessionContext) => void

const answer: Step = () => undefined
const edit =
  (path: string, text = 'x\n'): Step =>
  ({ cwd }) =>
    writeFiles(cwd, { [path]: text })

/** An agent that does one step for each turn. */
function steps(...work: Step[]) {
  let turn = 0
  return scripted((context) => {
    say(context, `Turn ${turn + 1}`)
    work[turn++]?.(context)
  })
}

async function open(agent: AgentAdapter, root = initGitProject('one'), runsDir?: string) {
  const opened = await openChat([agent], runsDir ? { runsDir } : {}, root)
  let turns = 0
  /** Sends a message, and waits until its run was reviewed. Returns the start of the turn. */
  const turn = async (prompt: string, fields: Parameters<typeof opened.send>[1] = {}): Promise<ChatStartedEvent> => {
    const nth = turns++
    expect(await opened.send(prompt, fields)).toEqual({ ok: true })
    await opened.waitFor('session.ended', nth)
    await opened.runs()
    return opened.chatEvents
      .map(({ event }) => event)
      .filter((event) => event.type === 'chat.started')[nth] as ChatStartedEvent
  }
  const rewind = async (
    { runId, checkpointId }: ChatStartedEvent,
    fields: Partial<Pick<ChatRewindRequest, 'history' | 'keptCheckpoints'>> = {}
  ) => {
    const at = { runId, checkpointId, history: [], revertFiles: true }
    const response = await opened.request({ type: 'chat.rewind', chatId: CHAT, root, ...at, ...fields })
    return response.type === 'chat.rewound' ? response.result : null
  }
  const turnDiff = async ({ runId, checkpointId = '' }: ChatStartedEvent) => {
    const request = { runId, scope: { type: 'turn', checkpointId }, hideWhitespace: false } as const
    const response = await opened.request({ type: 'workspace', call: { method: 'diff', request } })
    const result = response.type === 'workspace' ? response.result : null
    return result?.ok && 'files' in result ? result.files.map(({ path }) => path) : result
  }
  return { ...opened, turn, rewind, turnDiff }
}

const refsOf = (root: string): string => git(root, ['for-each-ref', '--format=%(refname)', 'refs/carbonide'])
const worktreesOf = (root: string): number =>
  git(root, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree ')).length

describe('a turn that changed no files', () => {
  it('leaves no run and no copy, and the next one goes on with the session in the same folder', async () => {
    const pages: string[] = []
    const read: Step = ({ cwd }) => pages.push(readFileSync(join(cwd, PAGE), 'utf8'))
    const agent = steps(read, read, edit('new.txt'))
    const { root, turn, runs, events } = await open(agent)
    const { runId } = await turn('What is this?')
    const { cwd, sessionId } = agent.turns[0]!.context
    expect(await runs()).toEqual([])
    expect(existsSync(cwd)).toBe(false)
    expect(worktreesOf(root)).toBe(1)
    expect(refsOf(root)).toBe('')

    // The copy is made from the project as it is now.
    writeFileSync(join(root, PAGE), 'export default function mine() { return null }\n')
    await turn('And now?', { runId })
    expect(agent.turns[1]).toMatchObject({ kind: 'resume', context: { cwd, sessionId, prompt: 'And now?' } })
    expect(pages[1]).toContain('mine')
    expect(await runs()).toEqual([])

    await turn('Add a file', { runId })
    expect(agent.turns[2]).toMatchObject({ kind: 'resume', context: { cwd, sessionId } })
    expect(await runs()).toEqual([expect.objectContaining({ id: runId, status: 'review', changed: ['new.txt'] })])
    expect(events('warning')).toEqual([])
  })

  it('leaves no run in a project without git', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-plain-'))
    writeNextFiles(root, 'one')
    const agent = steps(answer, answer, edit(PAGE, 'two\n'))
    const { turn, runs, turnDiff, rewind } = await open(agent, root)
    const first = await turn('What is this?')
    expect(await runs()).toEqual([])
    expect(existsSync(agent.turns[0]!.context.cwd)).toBe(false)
    await turn('Go on')
    const third = await turn('Rename')
    expect(agent.turns.map(({ kind }) => kind)).toEqual(['start', 'resume', 'resume'])
    expect([await turnDiff(first), await turnDiff(third)]).toEqual([[], [PAGE]])
    expect(await rewind(first)).toMatchObject({ ok: true })
    expect(await runs()).toEqual([])
  })

  it('stays with what an earlier turn changed', async () => {
    const { turn, runs } = await open(steps(edit('new.txt'), answer))
    await turn('Add a file')
    await turn('What did you add?')
    expect(await runs()).toEqual([expect.objectContaining({ status: 'review', changed: ['new.txt'] })])
  })

  it('stays while an agent still works in the copy, says so, and goes away after that', async () => {
    let close = (): void => undefined
    const agent = steps((context) => context.hold?.(new Promise((resolve) => (close = resolve))))
    const { turn, runs } = await open(agent)
    await turn('What is this?')
    expect(await runs()).toEqual([
      expect.objectContaining({ status: 'review', changed: [], warning: expect.stringContaining('still works') })
    ])
    expect(existsSync(agent.turns[0]!.context.cwd)).toBe(true)
    close()
    await vi.waitFor(async () => expect(await runs()).toEqual([]), { timeout: WAIT_MS })
  })

  it('keeps what an open agent writes after the turn', async () => {
    let close = (): void => undefined
    const agent = steps((context) => context.hold?.(new Promise((resolve) => (close = resolve))))
    const { turn, runs } = await open(agent)
    await turn('What is this?')
    writeFileSync(join(agent.turns[0]!.context.cwd, 'late.txt'), 'late\n')
    close()
    await vi.waitFor(async () => expect((await runs())[0]).toMatchObject({ changed: ['late.txt'], warning: null }), {
      timeout: WAIT_MS
    })
  })

  it('stays when its changes cannot be read, and says so', async () => {
    const agent = steps(({ cwd }) => rmSync(join(cwd, '.git')))
    const { turn, runs } = await open(agent)
    await turn('Break it')
    expect(await runs()).toEqual([expect.objectContaining({ warning: expect.stringContaining('could not be read') })])
    expect(existsSync(agent.turns[0]!.context.cwd)).toBe(true)
  })

  it('goes away after Stop, also for a run without a thread', async () => {
    const { root, request, runs } = await open(steps())
    const started = await request({ type: 'agent-run.start' })
    const run = started.type === 'agent-run.started' ? started.run : null
    expect(await runs()).toHaveLength(1)
    expect(await request({ type: 'agent-run.stop', runId: run?.id ?? '' })).toMatchObject({ type: 'agent-run.updated' })
    expect(await runs()).toEqual([])
    expect(existsSync(run?.cwd ?? '')).toBe(false)
    expect(worktreesOf(root)).toBe(1)
  })
})

describe('going back after a cleanup', () => {
  it('shows the changes of the earlier turns, and puts the files back to them', async () => {
    const { root, turn, turnDiff, rewind, runs } = await open(steps(answer, answer, edit(PAGE, 'two\n')))
    const first = await turn('What is this?')
    const second = await turn('And that?')
    const third = await turn('Rename the page')
    expect(new Set([first.runId, second.runId, third.runId]).size).toBe(1)
    expect([await turnDiff(first), await turnDiff(second), await turnDiff(third)]).toEqual([[], [], [PAGE]])

    expect(await rewind(second)).toMatchObject({ ok: true })
    // Nothing is left to review after that.
    expect(await runs()).toEqual([])
    expect(refsOf(root)).toBe('')
    // Its files are the ones that the next copy starts with.
    expect(await rewind(first)).toMatchObject({ ok: true })
  })

  it('says that the checkpoint is gone for a turn whose edits were undone since', async () => {
    const undo: Step = ({ cwd }) => rmSync(join(cwd, 'new.txt'))
    const { turn, turnDiff, rewind, runs } = await open(steps(edit('new.txt'), undo, edit('other.txt')))
    const first = await turn('Add a file')
    const second = await turn('Remove it')
    expect(await runs()).toEqual([])
    const gone = { ok: false, error: expect.stringContaining('no longer exists') }
    expect(await rewind(second)).toEqual(gone)
    await turn('Add another')
    for (const earlier of [first, second]) {
      expect(await turnDiff(earlier)).toEqual(gone)
      expect(await rewind(earlier)).toEqual(gone)
    }
  })

  it.each([true, false])('does not give an earlier turn what the project got since (git: %s)', async (hasGit) => {
    const root = hasGit ? initGitProject('one') : mkdtempSync(join(tmpdir(), 'carbonide-plain-'))
    if (!hasGit) {
      writeNextFiles(root, 'one')
    }
    const agent = steps(answer, edit('new.txt'))
    const { turn, rewind } = await open(agent, root)
    const first = await turn('What is this?')
    writeFileSync(join(root, PAGE), 'mine\n')
    const second = await turn('Add a file')
    expect(await rewind(first)).toEqual({ ok: false, error: expect.stringContaining('no longer exists') })
    expect(existsSync(join(agent.turns[1]!.context.cwd, 'new.txt'))).toBe(true)
    // The turn that started with the new files still goes back to them.
    expect(await rewind(second)).toMatchObject({ ok: true })
  })

  it('gives the vendor the folder of the session to rewind and compact, and removes it again', async () => {
    const seen: string[] = []
    const control = vi.fn(async ({ cwd }: { cwd: string }, { type }: { type: string }) => {
      seen.push(`${type} ${existsSync(join(cwd, PAGE))}`)
    })
    const agent = Object.assign(steps(), {
      capabilities: () => ({ ...FAKE_CAPABILITIES, rewind: true, compact: true }),
      control
    })
    const { turn, rewind, chat, runs, root } = await open(agent)
    const first = await turn('First')
    const second = await turn('Second')
    const kept = { history: [{ from: 'user', text: 'First' } as const], keptCheckpoints: [first.checkpointId!] }
    expect(await rewind(second, kept)).toEqual({ ok: true, note: null })
    expect(await chat({ type: 'chat.control', chatId: CHAT, control: { type: 'compact' } })).toEqual({ ok: true })
    expect(seen).toEqual(['rewind true', 'compact true'])
    expect(await runs()).toEqual([])
    expect(worktreesOf(root)).toBe(1)
    await turn('Third')
    expect(agent.turns.at(-1)?.kind).toBe('resume')
  })
})

describe('clearing a run', () => {
  const PROJECT: Files = { 'a.txt': 'a\n', '.gitignore': '.env\ndist/\n' }

  it.each([
    ['a file that git ignores', { '.env': 'KEY=1\n' }, 'ignored files will not be copied: .env'],
    ['a file in a tool folder', { 'node_modules/lib/index.js': 'x\n' }, 'in tool folders'],
    ['an edit', { 'a.txt': 'b\n' }, null]
  ])('keeps %s', (_name, files, warning) => {
    const run = startRun(newProject(PROJECT, { git: true }))
    writeFiles(run.cwd, files)
    stopRun(run)
    expect(run.host.clear(run.id)).toBe(false)
    const [listed] = run.host.list()
    expect(listed?.warning).toEqual(warning === null ? null : expect.stringContaining(warning))
    expect(Object.keys(files).every((path) => existsSync(join(run.cwd, path)))).toBe(true)
  })

  it('keeps edits outside the opened folder', () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-'))
    writeNextFiles(join(repo, 'apps/web'), 'one')
    writeFiles(repo, { 'README.md': 'one\n', '.gitignore': '*.log\n' })
    commitAll(repo)
    for (const [path, warning] of [
      ['README.md', 'outside the opened folder: README.md'],
      ['made.log', 'files that git ignores: made.log']
    ] as const) {
      const run = startRun(join(repo, 'apps/web'))
      writeFiles(join(run.cwd, '../..'), { [path]: 'two\n' })
      stopRun(run)
      expect(run.host.clear(run.id)).toBe(false)
      expect(run.host.list()[0]).toMatchObject({ changed: [], warning: expect.stringContaining(warning) })
    }
  })

  it('keeps new files in tool folders outside the opened folder, but not for the ones from the start', () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-'))
    writeNextFiles(join(repo, 'apps/web'), 'one')
    writeFiles(repo, { 'libs/ui/.carbonide/old.txt': 'old\n' })
    commitAll(repo)
    const empty = startRun(join(repo, 'apps/web'))
    stopRun(empty)
    expect(empty.host.clear(empty.id)).toBe(true)

    const run = startRun(join(repo, 'apps/web'))
    writeFiles(join(run.cwd, '../..'), { 'libs/ui/.carbonide/note.txt': 'x\n' })
    stopRun(run)
    expect(run.host.clear(run.id)).toBe(false)
    const warning = 'outside the opened folder: libs/ui/.carbonide/note.txt.'
    expect(run.host.list()[0]).toMatchObject({ changed: [], warning: expect.stringContaining(warning) })

    // An older version did not save which files were there at the start, so none of them is deleted.
    const record = join(run.runsDir, run.id, 'run.json')
    const { worktreeStartSkippedFiles, ...saved } = JSON.parse(readFileSync(record, 'utf8')) as Record<string, unknown>
    expect(worktreeStartSkippedFiles).toEqual(['libs/ui/.carbonide/old.txt'])
    writeFileSync(record, JSON.stringify(saved))
    rmSync(join(run.cwd, '../../libs/ui/.carbonide/note.txt'))
    const [listed] = createAgentRunHost({ runsDir: run.runsDir }).list()
    expect(listed?.warning).toContain('libs/ui/.carbonide/old.txt')
    expect(existsSync(run.cwd)).toBe(true)
  })

  it.each([
    ['an edit in the opened folder', 'apps/web/.vercel/project.json', 'two\n'],
    ['an edit outside the opened folder', 'libs/ui/.carbonide/old.txt', 'two\n'],
    ['an edit in a committed package', 'node_modules/lib/index.js', 'two\n'],
    ['a deletion', 'libs/ui/.carbonide/old.txt', null]
  ])('keeps %s of a committed file in a tool folder', (_name, path, text) => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-'))
    writeNextFiles(join(repo, 'apps/web'), 'one')
    writeFiles(repo, {
      'apps/web/.vercel/project.json': 'one\n',
      'libs/ui/.carbonide/old.txt': 'one\n',
      'node_modules/lib/index.js': 'one\n'
    })
    commitAll(repo)
    const empty = startRun(join(repo, 'apps/web'))
    stopRun(empty)
    expect(empty.host.clear(empty.id)).toBe(true)

    const run = startRun(join(repo, 'apps/web'))
    const copy = join(run.cwd, '../..')
    if (text === null) {
      rmSync(join(copy, path))
    } else {
      writeFiles(copy, { [path]: text })
    }
    stopRun(run)
    expect(run.host.clear(run.id)).toBe(false)
    const warning = `committed files in tool folders: ${path}.`
    expect(run.host.list()[0]).toMatchObject({ changed: [], warning: expect.stringContaining(warning) })
    expect(existsSync(run.cwd)).toBe(true)
  })

  it('does not run a git filter that was added during the run', () => {
    const project = newProject({ ...PROJECT, '.vercel/project.json': 'one\n' }, { git: true })
    const run = startRun(project)
    const marker = join(run.runsDir, 'filter-ran')
    git(project, ['config', 'filter.demo.clean', `touch "${marker}"; cat`])
    writeFiles(project, { '.git/info/attributes': '*.json filter=demo\n' })
    writeFiles(run.cwd, { '.vercel/project.json': 'two\n' })
    stopRun(run)
    expect(run.host.clear(run.id)).toBe(false)
    expect(run.host.list()[0]?.warning).toContain('now defines a git filter')
    expect(existsSync(marker)).toBe(false)
  })

  it('keeps commits that are on no branch', () => {
    const run = startRun(newProject(PROJECT, { git: true }))
    git(run.cwd, ['commit', '--allow-empty', '-m', 'mine'])
    stopRun(run)
    expect(run.host.clear(run.id)).toBe(false)
    expect(run.host.list()[0]?.warning).toContain('commits')
  })

  it.skipIf(!canCreateSymlink())('keeps a changed link', () => {
    const project = newProject(PROJECT)
    symlinkSync('a.txt', join(project, 'link'))
    commitAll(project)
    const run = startRun(project)
    rmSync(join(run.cwd, 'link'))
    symlinkSync('package.json', join(run.cwd, 'link'))
    stopRun(run)
    expect(run.host.clear(run.id)).toBe(false)
    expect(run.host.list()[0]?.warning).toContain('symbolic links: link')
  })

  it('never removes a run that is still working', () => {
    const run = startRun(newProject(PROJECT, { git: true }))
    expect(run.host.clear(run.id)).toBe(false)
    expect(existsSync(run.cwd)).toBe(true)
  })

  it('makes only a cleared run again, and only for its own project', () => {
    const project = newProject(PROJECT, { git: true })
    const run = startRun(project)
    expect(run.host.renew(run.id, project)).toBeNull()
    stopRun(run)
    expect(run.host.clear(run.id)).toBe(true)
    expect(run.host.renew(run.id, newProject(PROJECT))).toBeNull()
    expect(run.host.renew(run.id, project)).toMatchObject({ ok: true, run: { id: run.id, cwd: run.cwd } })
    expect(readFileSync(join(run.cwd, 'a.txt'), 'utf8')).toBe('a\n')
  })

  it.each([true, false])('makes it again in the same folder when the project got or lost git (had git: %s)', (hadGit) => {
    const project = newProject(PROJECT, { git: hadGit })
    const run = startRun(project)
    stopRun(run)
    expect(run.host.clear(run.id)).toBe(true)
    if (hadGit) {
      rmSync(join(project, '.git'), { recursive: true })
    } else {
      commitAll(project)
    }
    const again = { id: run.id, cwd: run.cwd, isolation: 'copy' }
    expect(run.host.renew(run.id, project)).toMatchObject({ ok: true, run: again })
    writeFiles(run.cwd, { 'a.txt': 'b\n' })
    expect(stopRun(run).changed).toEqual(['a.txt'])
    expect(run.host.accept(run.id, project)).toMatchObject({ ok: true, changed: ['a.txt'] })
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('b\n')
  })
})

describe('runs of an earlier start', () => {
  const PROJECT: Files = { 'a.txt': 'a\n', '.gitignore': '.env\n' }

  it.each([true, false])('go away when they are empty (stopped before the app closed: %s)', (stopped) => {
    const project = newProject(PROJECT, { git: true })
    const run = startRun(project)
    if (stopped) {
      stopRun(run)
    }
    const next = createAgentRunHost({ runsDir: run.runsDir })
    expect(next.list()).toEqual([])
    expect(existsSync(run.cwd)).toBe(false)
    expect(worktreesOf(project)).toBe(1)
  })

  it.each([
    ['an edit', 'a.txt', { changed: ['a.txt'] }],
    ['a file that git ignores', '.env', { changed: [], warning: expect.stringContaining('.env') }]
  ])('stay with %s that came after their review', (_name, path, expected) => {
    const run = startRun(newProject(PROJECT, { git: true }))
    stopRun(run)
    writeFiles(run.cwd, { [path]: 'late\n' })
    const next = createAgentRunHost({ runsDir: run.runsDir })
    expect(next.list()).toEqual([expect.objectContaining({ id: run.id, ...expected })])
    expect(readFileSync(join(run.cwd, path), 'utf8')).toBe('late\n')
  })

  it('stay when their changes cannot be read, and say so', () => {
    const project = newProject(PROJECT, { git: true })
    const run = startRun(project)
    stopRun(run)
    renameSync(project, `${project}-moved`)
    const next = createAgentRunHost({ runsDir: run.runsDir })
    expect(next.list()).toEqual([
      expect.objectContaining({ id: run.id, warning: expect.stringContaining('could not be read') })
    ])
    expect(existsSync(run.cwd)).toBe(true)
  })

  it('stay while another app instance that started them still runs', () => {
    const run = startRun(newProject(PROJECT, { git: true }))
    const record = join(run.runsDir, run.id, 'run.json')
    const saved = JSON.parse(readFileSync(record, 'utf8')) as object
    // The parent of this process runs for as long as the test does.
    writeFileSync(record, JSON.stringify({ ...saved, ownerPid: process.ppid }))
    // The first start saves the run as reviewed, and the second one finds it like that.
    for (let start = 0; start < 2; start += 1) {
      const next = createAgentRunHost({ runsDir: run.runsDir })
      const kept = [
        expect.objectContaining({ id: run.id, warning: expect.stringContaining('Another running app instance') })
      ]
      expect(next.list()).toEqual(kept)
      // A Stop here does not end the agent of the other instance.
      expect(next.stop(run.id)).toMatchObject({ ok: true })
      expect(next.clear(run.id)).toBe(false)
      expect(next.list()).toEqual(kept)
      expect(existsSync(run.cwd)).toBe(true)
    }
  })

  it('let their thread go on with the earlier messages', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-chat-runs-'))
    const root = initGitProject('one')
    const run = startRun(root, runsDir)
    mkdirSync(join(run.cwd, 'empty'))
    const agent = steps(edit('new.txt'))
    const { turn, runs } = await open(agent, root, runsDir)
    expect(await runs()).toEqual([])
    await turn('Go on', { runId: run.id, history: [{ from: 'user', text: 'Earlier' }] })
    expect(agent.turns[0]?.context.prompt).toContain('Earlier')
    expect(await runs()).toEqual([expect.objectContaining({ changed: ['new.txt'] })])
  })
})
