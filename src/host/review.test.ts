import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import { FAKE_CAPABILITIES } from '../shared/adapters'
import type { ChatMessage, ChatRewindRequest, ChatStartedEvent } from '../shared/chat'
import { parsePatch } from '../shared/diff'
import type { DiffScope, WorkspaceCall, WorkspaceMethod, WorkspaceRequest, WorkspaceResult } from '../shared/workspace'
import { createClaudeAdapter, type ClaudeSdk } from './adapters/claude'
import type { AdapterSessionContext, AgentAdapter } from './adapters/types'
import { canCreateSymlink, commitAll, folderBytes, git, initGitProject, writeNextFiles } from './agent-runs.fixtures'
import { CHAT, PAGE, forever, openChat, say, scripted } from './chat.fixtures'

const page = (name: string): string => `export default function ${name}() { return null }\n`

/** Lets each turn do its own work, in order. */
function steps(...work: Array<(context: AdapterSessionContext) => void | Promise<void>>): ReturnType<typeof scripted> {
  let turn = 0
  return scripted(async (context) => {
    say(context, `Turn ${turn + 1}`)
    await work[turn++]?.(context)
  })
}

async function openReview(agent: AgentAdapter, root?: string) {
  const opened = await openChat([agent], {}, root)
  const call = async <Method extends WorkspaceMethod>(method: Method, request: WorkspaceRequest<Method>) => {
    const response = await opened.request({ type: 'workspace', call: { method, request } as WorkspaceCall })
    return (response.type === 'workspace' ? response.result : null) as WorkspaceResult<Method>
  }
  const started = (nth = 0): ChatStartedEvent =>
    opened.chatEvents.map(({ event }) => event).filter((event) => event.type === 'chat.started')[nth] as ChatStartedEvent
  /** Sends a message and waits for the end of its turn. Returns the start of that turn. */
  let turns = 0
  const turn = async (prompt: string, fields: Parameters<typeof opened.send>[1] = {}) => {
    const nth = turns++
    expect(await opened.send(prompt, fields)).toEqual({ ok: true })
    await opened.waitFor('session.ended', nth)
    // The end of the turn is saved in the project queue, and this waits for that queue.
    await opened.runs()
    return started(nth)
  }
  const diff = async (runId: string, scope: DiffScope, hideWhitespace = false) => {
    const result = await call('diff', { runId, scope, hideWhitespace })
    if (!result.ok) {
      throw new Error(result.error)
    }
    return result.files
  }
  const rewind = async (fields: Partial<ChatRewindRequest>) => {
    const response = await opened.request({
      type: 'chat.rewind',
      chatId: CHAT,
      root: opened.root,
      history: [],
      revertFiles: true,
      ...fields
    })
    return response.type === 'chat.rewound' ? response.result : null
  }
  const cwd = async (): Promise<string> => (await opened.runs())[0]?.cwd ?? ''
  return { ...opened, call, started, turn, diff, rewind, cwd }
}

describe('the diff of a turn', () => {
  it('has only the files that the turn changed, and none of a git pull', async () => {
    const root = initGitProject('one')
    const upstream = mkdtempSync(join(tmpdir(), 'carbonide-upstream-'))
    git(upstream, ['clone', '--quiet', root, 'clone'])
    const clone = join(upstream, 'clone')
    git(clone, ['config', 'user.email', 'carbonide@example.com'])
    git(clone, ['config', 'user.name', 'Carbonide'])
    writeFileSync(join(clone, 'pulled.txt'), 'from a colleague\n')
    git(clone, ['add', '.'])
    git(clone, ['commit', '--quiet', '-m', 'pulled'])
    const pull = (into: string): string => git(into, ['pull', '--quiet', '--ff-only', clone, 'HEAD'])

    const agent = steps(
      ({ cwd }) => {
        writeFileSync(join(cwd, PAGE), page('two'))
        pull(root)
      },
      ({ cwd }) => writeFileSync(join(cwd, 'second.txt'), 'x\n')
    )
    const { turn, diff, cwd } = await openReview(agent, root)
    const first = await turn('Rename the page')
    const scope = { type: 'turn', checkpointId: first.checkpointId! } as const
    const [file, ...others] = await diff(first.runId, scope)
    expect(others).toEqual([])
    expect(file).toMatchObject({ path: PAGE, status: 'edited', added: 1, removed: 1 })
    expect(parsePatch(file?.patch ?? '')[0]?.lines).toEqual([
      { kind: 'removed', text: page('one').trim(), old: 1, new: null },
      { kind: 'added', text: page('two').trim(), old: null, new: 1 }
    ])

    // Also when the pull reaches the worktree itself, between two turns.
    pull(await cwd())
    const second = await turn('Add a file')
    expect(await diff(first.runId, scope)).toHaveLength(1)
    const later = await diff(second.runId, { type: 'turn', checkpointId: second.checkpointId! })
    expect(later.map(({ path }) => path)).toEqual(['second.txt'])
  })

  it('shows the edits so far while the turn runs', async () => {
    const agent = scripted(({ cwd }) => {
      writeFileSync(join(cwd, 'new.txt'), 'x\n')
      return forever()
    })
    const { send, started, diff } = await openReview(agent)
    await send('Work')
    const { runId, checkpointId } = started()
    expect(await diff(runId, { type: 'turn', checkpointId: checkpointId! })).toMatchObject([
      { path: 'new.txt', status: 'added', added: 1 }
    ])
  })

  it('works for a project without git', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-plain-'))
    writeNextFiles(root, 'one')
    const agent = steps(({ cwd }) => writeFileSync(join(cwd, PAGE), page('two')))
    const { turn, diff, call, rewind, cwd } = await openReview(agent, root)
    const { runId, checkpointId } = await turn('Rename')
    expect(await diff(runId, { type: 'turn', checkpointId: checkpointId! })).toMatchObject([{ path: PAGE }])
    await expect(call('history', { runId })).resolves.toMatchObject({ ok: true, git: false })
    await expect(call('diff', { runId, scope: { type: 'uncommitted' } })).resolves.toMatchObject({ ok: false })
    await expect(rewind({ runId, checkpointId })).resolves.toEqual({ ok: true, note: null })
    expect(readFileSync(join(await cwd(), PAGE), 'utf8')).toBe(page('one'))
  })

  it('can hide changes of whitespace, and names files that have no text to show', async () => {
    const agent = steps(({ cwd }) => {
      writeFileSync(join(cwd, PAGE), page('one').replace('{ return', '{   return'))
      writeFileSync(join(cwd, 'data.bin'), Buffer.from([0, 1, 2]))
      writeFileSync(join(cwd, 'empty.txt'), '')
      writeFileSync(join(cwd, 'odd "name"\tü.txt'), 'x\ndiff --git a/x b/x\n')
    })
    const { turn, diff } = await openReview(agent)
    const { runId, checkpointId } = await turn('Work')
    const scope = { type: 'turn', checkpointId: checkpointId! } as const
    const all = await diff(runId, scope)
    expect(all.map(({ path }) => path)).toEqual([PAGE, 'data.bin', 'empty.txt', 'odd "name"\tü.txt'])
    expect(all[1]).toMatchObject({ patch: null, note: 'A binary file.' })
    expect(all[2]).toMatchObject({ patch: null, note: 'An empty file.' })
    expect(all[3]).toMatchObject({ added: 2, removed: 0 })
    expect((await diff(runId, scope, true)).map(({ path }) => path)).not.toContain(PAGE)
  })
})

describe('the other diffs of a run', () => {
  it('compares with the last commit, with the base branch, and shows one commit', async () => {
    const root = initGitProject('one')
    git(root, ['branch', '-M', 'main'])
    git(root, ['checkout', '--quiet', '-b', 'feature'])
    writeFileSync(join(root, 'feature.txt'), 'x\n')
    git(root, ['add', '.'])
    git(root, ['commit', '--quiet', '-m', 'Add the feature'])
    git(root, ['checkout', '--quiet', 'main'])
    writeFileSync(join(root, 'main-only.txt'), 'x\n')
    git(root, ['add', '.'])
    git(root, ['commit', '--quiet', '-m', 'Later work on main'])
    git(root, ['checkout', '--quiet', 'feature'])
    writeFileSync(join(root, 'mine.txt'), 'not committed\n')

    const agent = steps(({ cwd }) => writeFileSync(join(cwd, PAGE), page('two')))
    const { turn, diff, call } = await openReview(agent, root)
    const { runId } = await turn('Work')
    const paths = async (scope: DiffScope): Promise<string[]> => (await diff(runId, scope)).map(({ path }) => path)
    expect(await paths({ type: 'uncommitted' })).toEqual([PAGE, 'mine.txt'])
    expect(await paths({ type: 'branch' })).toEqual([PAGE, 'feature.txt', 'mine.txt'])
    const history = await call('history', { runId })
    if (!history.ok) {
      throw new Error(history.error)
    }
    expect(history).toMatchObject({ git: true, base: 'main', bases: ['feature', 'main'] })
    expect(history.commits.map(({ title }) => title)).toEqual(['Add the feature', 'init'])
    expect(await paths({ type: 'commit', commit: history.commits[0]!.id })).toEqual(['feature.txt'])
    expect(await paths({ type: 'commit', commit: history.commits[1]!.id })).toEqual([PAGE, 'package.json'])
    await expect(call('diff', { runId, scope: { type: 'branch', base: '--output=x' } })).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('no longer exists')
    })
  })

  it('names files as the opened folder of a monorepo does', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-'))
    writeNextFiles(join(repo, 'apps/web'), 'one')
    writeFileSync(join(repo, 'README.md'), 'one\n')
    commitAll(repo)
    const agent = steps(({ cwd }) => {
      writeFileSync(join(cwd, PAGE), page('two'))
      writeFileSync(join(cwd, '../../README.md'), 'two\n')
    })
    const { turn, diff, rewind, cwd } = await openReview(agent, join(repo, 'apps/web'))
    const { runId, checkpointId } = await turn('Work')
    const changed = await diff(runId, { type: 'turn', checkpointId: checkpointId! })
    expect(changed.map(({ path }) => path)).toEqual(['../../README.md', PAGE])
    await rewind({ runId, checkpointId })
    expect(readFileSync(join(await cwd(), '../../README.md'), 'utf8')).toBe('one\n')
  })
})

describe('a checkpoint', () => {
  it('saves the files under a hidden ref, and adds nothing to the branch or the worktree index', async () => {
    const root = initGitProject('one')
    const before = [git(root, ['log', '--branches', '--format=%H']), git(root, ['status', '--porcelain'])]
    const agent = steps(({ cwd }) => writeFileSync(join(cwd, PAGE), page('two')))
    const { turn, request, cwd } = await openReview(agent, root)
    const { runId, checkpointId } = await turn('Work')
    const refs = (): string => git(root, ['for-each-ref', '--format=%(refname)', 'refs/carbonide'])
    expect(refs()).toContain(`refs/carbonide/checkpoints/${runId}/${checkpointId}`)
    expect([git(root, ['log', '--branches', '--format=%H']), git(root, ['status', '--porcelain'])]).toEqual(before)
    expect(git(await cwd(), ['diff', '--cached', '--name-only'])).toBe('')

    await request({ type: 'agent-run.discard', runId })
    expect(refs()).toBe('')
  })

  it.skipIf(process.platform === 'win32' || !canCreateSymlink())(
    'puts back edited, deleted, new and linked files with their permissions, and leaves ignored files alone',
    async () => {
      const root = initGitProject('one')
      writeFileSync(join(root, '.gitignore'), '.env\n')
      writeFileSync(join(root, 'run.sh'), '#!/bin/sh\n')
      chmodSync(join(root, 'run.sh'), 0o750)
      mkdirSync(join(root, 'lib'))
      writeFileSync(join(root, 'lib/a.txt'), 'a\n')
      writeFileSync(join(root, 'pic.bin'), Buffer.from([0, 255, 10, 13]))
      symlinkSync('lib/a.txt', join(root, 'link'))
      git(root, ['add', '.'])
      git(root, ['commit', '--quiet', '-m', 'files'])
      const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
      const agent = steps(({ cwd }) => {
        writeFileSync(join(cwd, PAGE), page('two'))
        chmodSync(join(cwd, 'run.sh'), 0o644)
        writeFileSync(join(cwd, 'pic.bin'), 'text')
        rmSync(join(cwd, 'link'))
        rmSync(join(cwd, 'lib'), { recursive: true })
        // A restore that wrote through this link would change a file outside of the copy.
        symlinkSync(outside, join(cwd, 'lib'))
        mkdirSync(join(cwd, 'new/deep'), { recursive: true })
        writeFileSync(join(cwd, 'new/deep/file.txt'), 'x\n')
        writeFileSync(join(cwd, '.env'), 'KEY=1\n')
      })
      const { turn, rewind, runs, cwd } = await openReview(agent, root)
      const { runId, checkpointId } = await turn('Work')
      expect(await rewind({ runId, checkpointId })).toEqual({ ok: true, note: null })
      const copy = await cwd()
      expect(readFileSync(join(copy, PAGE), 'utf8')).toBe(page('one'))
      expect(lstatSync(join(copy, 'run.sh')).mode & 0o777).toBe(0o750)
      expect(readFileSync(join(copy, 'pic.bin'))).toEqual(Buffer.from([0, 255, 10, 13]))
      expect(readlinkSync(join(copy, 'link'))).toBe('lib/a.txt')
      expect(lstatSync(join(copy, 'lib')).isDirectory()).toBe(true)
      expect(readFileSync(join(copy, 'lib/a.txt'), 'utf8')).toBe('a\n')
      expect(existsSync(join(outside, 'a.txt'))).toBe(false)
      expect(existsSync(join(copy, 'new'))).toBe(false)
      expect(readFileSync(join(copy, '.env'), 'utf8')).toBe('KEY=1\n')
      expect((await runs())[0]).toMatchObject({ status: 'review', changed: [] })
    }
  )

  it('reverts to a later message without losing the turns before it', async () => {
    const agent = steps(
      ({ cwd }) => writeFileSync(join(cwd, 'one.txt'), '1\n'),
      ({ cwd }) => writeFileSync(join(cwd, 'one.txt'), '2\n')
    )
    const { root, turn, rewind, runs, request, cwd } = await openReview(agent)
    const project = folderBytes(root)
    await turn('First')
    const second = await turn('Second')
    await rewind({ runId: second.runId, checkpointId: second.checkpointId })
    expect(readFileSync(join(await cwd(), 'one.txt'), 'utf8')).toBe('1\n')
    // The open project changes only with Accept, and then gets the reverted files.
    expect(existsSync(join(root, 'one.txt'))).toBe(false)
    expect(folderBytes(root)).toEqual(project)
    expect((await runs())[0]?.changed).toEqual(['one.txt'])
    await expect(request({ type: 'agent-run.accept', runId: second.runId })).resolves.toMatchObject({
      type: 'agent-run.accepted'
    })
    expect(readFileSync(join(root, 'one.txt'), 'utf8')).toBe('1\n')
  })

  it('leaves the open project unchanged when the run is discarded after a revert', async () => {
    const root = initGitProject('one')
    writeFileSync(join(root, PAGE), page('mine'))
    const before = folderBytes(root)
    const agent = steps(
      ({ cwd }) => writeFileSync(join(cwd, PAGE), page('two')),
      ({ cwd }) => writeFileSync(join(cwd, PAGE), page('three'))
    )
    const { turn, rewind, request, runs, cwd } = await openReview(agent, root)
    await turn('First')
    const { runId, checkpointId } = await turn('Second')
    await rewind({ runId, checkpointId })
    expect(readFileSync(join(await cwd(), PAGE), 'utf8')).toBe(page('two'))
    await expect(request({ type: 'agent-run.discard', runId })).resolves.toMatchObject({ type: 'agent-run.discarded' })
    expect(folderBytes(root)).toEqual(before)
    expect(git(root, ['status', '--porcelain'])).toBe(`M ${PAGE}`)
    expect(await runs()).toEqual([])
    await expect(rewind({ runId, checkpointId })).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('already accepted or discarded')
    })
  })
})

describe('a rewind of the conversation', () => {
  const kept: ChatMessage[] = [
    { from: 'user', text: 'First' },
    { from: 'agent', text: 'Turn 1' }
  ]

  it('starts a new session with the kept messages when the agent cannot rewind', async () => {
    const agent = steps()
    const { turn, rewind } = await openReview(agent)
    await turn('First')
    const { runId, checkpointId } = await turn('Second, wrong')
    expect(await rewind({ runId, checkpointId, history: kept })).toEqual({
      ok: true,
      note: expect.stringContaining('starts a new session')
    })
    await turn('Second, right', { runId, history: kept })
    const last = agent.turns[2]
    expect(agent.turns.map(({ kind }) => kind)).toEqual(['start', 'resume', 'start'])
    expect(last?.context.sessionId).not.toBe(agent.turns[0]?.context.sessionId)
    expect(last?.context.cwd).toBe(agent.turns[0]?.context.cwd)
    expect(last?.context.prompt).toContain('Turn 1')
    expect(last?.context.prompt).toContain('Second, right')
    expect(last?.context.prompt).not.toContain('Second, wrong')
  })

  it('keeps the session of an agent that can drop turns', async () => {
    const control = vi.fn(async () => undefined)
    const agent = { ...steps(), capabilities: () => ({ ...FAKE_CAPABILITIES, rewind: true }), control }
    const { turn, rewind } = await openReview(agent)
    await turn('First')
    const { runId, checkpointId } = await turn('Second')
    await turn('Third')
    expect(await rewind({ runId, checkpointId, history: kept })).toEqual({ ok: true, note: null })
    expect(control).toHaveBeenCalledWith(expect.anything(), { type: 'rewind', turns: 2 })
    await turn('Again', { runId, history: kept })
    expect(agent.turns.at(-1)).toMatchObject({
      kind: 'resume',
      context: { sessionId: agent.turns[0]?.context.sessionId, prompt: 'Again' }
    })
  })

  /**
   * The real Claude adapter with a stand-in for the SDK. `work` gets the number of the turn and can return a message.
   * The result of the turn `clearedIn` carries another session id, as after `/clear`.
   */
  function claude(work: (cwd: string, turn: number) => object | void, clearedIn?: number) {
    let session = 'claude-session'
    const calls: Options[] = []
    const prompts: unknown[] = []
    const query = ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      calls.push(options)
      async function* messages() {
        for await (const message of prompt) {
          const turn = prompts.push(message.message.content)
          const main = { session_id: session, parent_tool_use_id: null }
          yield { ...main, type: 'system', subtype: 'init', permissionMode: options.permissionMode }
          yield { ...main, ...message }
          const extra = work(options.cwd ?? '', turn)
          if (extra) {
            yield { ...main, ...extra }
          }
          const content = [{ type: 'text', text: `Turn ${turn}` }]
          yield { ...main, type: 'assistant', uuid: `reply-${turn}`, message: { content } }
          if (turn === clearedIn) {
            session = 'cleared-session'
          }
          yield { ...main, session_id: session, type: 'result', subtype: 'success', is_error: false, result: '' }
        }
      }
      return Object.assign(messages(), {
        initializationResult: async () => ({ models: [], commands: [], agents: [] }),
        setPermissionMode: async (mode: string) => ({ mode }),
        close: () => undefined
      })
    }
    const adapter = createClaudeAdapter({
      env: {},
      run: async () => ({ code: 0, stdout: '{"loggedIn":true}', stderr: '', timedOut: false, missing: false }),
      loadSdk: async () => ({ query, BUILTIN_TOOL_NAMES: [] }) as unknown as ClaudeSdk,
      resolveBinary: () => ({ path: '/sdk/claude', source: 'sdk' })
    })
    return { adapter, calls, prompts }
  }

  it.each([true, false])(
    'goes back in the session of Claude and changes no file outside the checkpoint (files put back: %s)',
    async (revertFiles) => {
      const root = initGitProject('one')
      writeFileSync(join(root, '.gitignore'), '.env\n')
      commitAll(root)
      const outside = join(mkdtempSync(join(tmpdir(), 'carbonide-outside-')), 'notes.md')
      const others = (copy: string): string[] => [outside, join(copy, 'node_modules/lib/index.js'), join(copy, '.env')]
      const { adapter, calls, prompts } = claude((copy, turn) => {
        mkdirSync(join(copy, 'node_modules/lib'), { recursive: true })
        for (const path of [...others(copy), join(copy, PAGE)]) {
          writeFileSync(path, `Claude ${turn}\n`)
        }
      })
      const { turn, rewind, cwd } = await openReview(adapter, root)
      await turn('First', { provider: 'claude' })
      const { runId, checkpointId } = await turn('Second, wrong', { provider: 'claude' })
      const copy = await cwd()
      writeFileSync(outside, 'by hand\n')
      const before = others(copy).map((path) => readFileSync(path, 'utf8'))
      const started = calls.length

      expect(await rewind({ runId, checkpointId, history: kept, revertFiles })).toEqual({ ok: true, note: null })
      expect(calls).toHaveLength(started)
      expect(others(copy).map((path) => readFileSync(path, 'utf8'))).toEqual(before)
      expect(readFileSync(join(copy, PAGE), 'utf8')).toBe(revertFiles ? 'Claude 1\n' : 'Claude 2\n')

      await turn('Second, right', { provider: 'claude', runId, history: kept })
      expect(calls.at(-1)).toMatchObject({ resume: 'claude-session', resumeSessionAt: 'reply-1' })
      expect(prompts.at(-1)).toBe('Second, right')
    }
  )

  it('starts a new session with the kept messages when Claude compacted the conversation since', async () => {
    const { adapter, calls, prompts } = claude((_cwd, turn) =>
      turn === 2
        ? { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } }
        : undefined
    )
    const { turn, rewind } = await openReview(adapter)
    await turn('First', { provider: 'claude' })
    const { runId, checkpointId } = await turn('Second, wrong', { provider: 'claude' })
    expect(await rewind({ runId, checkpointId, history: kept })).toEqual({
      ok: true,
      note: expect.stringContaining('starts a new session')
    })
    await turn('Second, right', { provider: 'claude', runId, history: kept })
    expect(calls.at(-1)).not.toHaveProperty('resume')
    expect(prompts.at(-1)).toContain('Turn 1')
    expect(prompts.at(-1)).not.toContain('Second, wrong')
  })

  it.each([
    ['a message before it', 1],
    ['the message itself', 2]
  ])('starts a new session after Claude changed its session, from %s', async (_name, index) => {
    const { adapter, calls, prompts } = claude(() => undefined, 3)
    const { turn, rewind } = await openReview(adapter)
    const sent = [await turn('First', { provider: 'claude' })]
    sent.push(await turn('Second', { provider: 'claude' }))
    sent.push(await turn('/clear', { provider: 'claude' }))
    const { runId, checkpointId } = sent[index]!
    expect(await rewind({ runId, checkpointId, history: kept })).toEqual({
      ok: true,
      note: expect.stringContaining('starts a new session')
    })
    await turn('Go on', { provider: 'claude', runId, history: kept })
    expect(calls.at(-1)).not.toHaveProperty('resume')
    expect(calls.at(-1)).not.toHaveProperty('resumeSessionAt')
    expect(prompts.at(-1)).toContain('Turn 1')
    expect(prompts.at(-1)).toContain('Go on')
  })

  it('goes back in the new session of Claude to a message after the change', async () => {
    const { adapter, calls, prompts } = claude(() => undefined, 2)
    const { turn, rewind } = await openReview(adapter)
    await turn('First', { provider: 'claude' })
    await turn('/clear', { provider: 'claude' })
    await turn('Third', { provider: 'claude' })
    const { runId, checkpointId } = await turn('Fourth, wrong', { provider: 'claude' })
    expect(await rewind({ runId, checkpointId, history: kept })).toEqual({ ok: true, note: null })
    await turn('Fourth, right', { provider: 'claude', runId, history: kept })
    expect(calls.at(-1)).toMatchObject({ resume: 'cleared-session', resumeSessionAt: 'reply-3' })
    expect(prompts.at(-1)).toBe('Fourth, right')
  })

  it('goes back without the files when the user keeps them', async () => {
    const agent = steps(({ cwd }) => writeFileSync(join(cwd, PAGE), page('two')))
    const { turn, rewind, cwd } = await openReview(agent)
    const { runId, checkpointId } = await turn('Rename')
    expect(await rewind({ runId, checkpointId, revertFiles: false })).toEqual({ ok: true, note: null })
    expect(readFileSync(join(await cwd(), PAGE), 'utf8')).toBe(page('two'))
  })

  describe('to a message that the agent never got', () => {
    /** Two finished turns with a refused message between them or after them. This agent cannot drop turns. */
    async function openRefused(later: boolean) {
      const agent = steps()
      agent.capabilities = () => ({ ...FAKE_CAPABILITIES, permissionModes: ['supervised'] })
      const opened = await openReview(agent)
      const sent = [await opened.turn('First')]
      const refuse = async () =>
        expect(await opened.send('Refused', { permissionMode: 'full-access' })).toMatchObject({ ok: false })
      if (later) {
        await refuse()
        sent.push(await opened.turn('Second'))
      } else {
        sent.push(await opened.turn('Second'))
        await refuse()
      }
      return { ...opened, agent, runId: sent[0]!.runId, checkpoints: sent.map(({ checkpointId }) => checkpointId!) }
    }

    it('keeps the session when no turn came after it', async () => {
      const { agent, turn, rewind, runId, checkpoints } = await openRefused(false)
      const request = { history: kept, keptCheckpoints: checkpoints, revertFiles: false }
      expect(await rewind(request)).toEqual({ ok: true, note: null })
      await turn('Allowed', { runId, history: kept })
      expect(agent.turns.at(-1)).toMatchObject({
        kind: 'resume',
        context: { sessionId: agent.turns[0]?.context.sessionId, prompt: 'Allowed' }
      })
    })

    it('starts a new session when a later turn has to go', async () => {
      const { agent, turn, rewind, runId, checkpoints } = await openRefused(true)
      const request = { history: kept, keptCheckpoints: checkpoints.slice(0, 1), revertFiles: false }
      expect(await rewind(request)).toEqual({ ok: true, note: expect.stringContaining('starts a new session') })
      await turn('Allowed', { runId, history: kept })
      expect(agent.turns.at(-1)?.kind).toBe('start')
      expect(agent.turns.at(-1)?.context.prompt).not.toContain('Second')
    })

    it('keeps the session also when the message got a checkpoint before it was refused', async () => {
      const agent = steps()
      const { send, started, turn, rewind } = await openReview(agent)
      const first = await turn('First')
      const { resume } = agent
      agent.resume = async () => {
        throw new Error('The login expired.')
      }
      expect(await send('Refused')).toMatchObject({ ok: false })
      agent.resume = resume
      const { runId, checkpointId } = started(1)
      const request = { runId, checkpointId, history: kept, keptCheckpoints: [first.checkpointId!] }
      expect(await rewind({ ...request, revertFiles: false })).toEqual({ ok: true, note: null })
      expect(await send('Again', { runId, history: kept })).toEqual({ ok: true })
      expect(agent.turns.at(-1)).toMatchObject({ kind: 'resume', context: { prompt: 'Again' } })
    })
  })

  it('is refused while a turn runs, and when the checkpoint is gone', async () => {
    const agent = scripted((context) => {
      say(context, 'Working')
      return context.prompt.includes('Wait') ? forever() : undefined
    })
    const { root, turn, send, rewind, chat, waitFor } = await openReview(agent)
    const { runId, checkpointId } = await turn('First')
    git(root, ['update-ref', '-d', `refs/carbonide/checkpoints/${runId}/${checkpointId}`])
    await expect(rewind({ runId, checkpointId })).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('no longer exists')
    })
    // Nothing went back, so the session goes on.
    await send('Wait')
    expect(agent.turns[1]?.kind).toBe('resume')
    await expect(rewind({ runId, checkpointId })).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('current turn')
    })
    await chat({ type: 'chat.stop', chatId: CHAT })
    await waitFor('session.ended', 1)
  })
})

describe('the files of a run', () => {
  it('saves an edit to the worktree only, and Accept takes it over', async () => {
    const agent = steps(({ cwd }) => writeFileSync(join(cwd, PAGE), page('two')))
    const { root, turn, call, request } = await openReview(agent)
    const { runId } = await turn('Rename')
    const read = await call('read', { runId, path: PAGE })
    expect(read).toMatchObject({ ok: true, file: { path: PAGE, kind: 'text', text: page('two'), editable: true } })
    const base = read.ok ? read.file.hash : ''
    await expect(call('save', { runId, path: PAGE, text: page('fixed'), base })).resolves.toMatchObject({ ok: true })
    expect(readFileSync(join(root, PAGE), 'utf8')).toBe(page('one'))
    await expect(request({ type: 'agent-run.accept', runId })).resolves.toMatchObject({ type: 'agent-run.accepted' })
    expect(readFileSync(join(root, PAGE), 'utf8')).toBe(page('fixed'))
  })

  it('keeps both texts when the agent changed the file before the save, and asks which one to use', async () => {
    let write: (() => void) | undefined
    const agent = scripted((context) => {
      say(context, 'Working')
      write = () => writeFileSync(join(context.cwd, PAGE), page('agent'))
      return forever()
    })
    const { send, started, call, cwd } = await openReview(agent)
    await send('Work')
    const { runId } = started()
    const read = await call('read', { runId, path: PAGE })
    const base = read.ok ? read.file.hash : ''
    write?.()
    const refused = await call('save', { runId, path: PAGE, text: page('user'), base })
    expect(refused).toMatchObject({ ok: false, conflict: { path: PAGE, mine: page('user'), agent: page('agent') } })
    expect(readFileSync(join(await cwd(), PAGE), 'utf8')).toBe(page('agent'))
    const hash = !refused.ok && 'conflict' in refused ? refused.conflict.hash : null
    const mine = { runId, path: PAGE, keep: 'mine', text: page('user') } as const
    await expect(call('resolve', { ...mine, hash: base })).resolves.toMatchObject({ ok: false, conflict: { hash } })
    const kept = await call('resolve', { ...mine, hash })
    expect(readFileSync(join(await cwd(), PAGE), 'utf8')).toBe(page('user'))
    const after = await call('read', { runId, path: PAGE })
    expect(kept).toEqual({ ok: true, hash: after.ok ? after.file.hash : null })
  })

  it('asks when the agent writes over a text that the user saved during the turn', async () => {
    let finish: (() => void) | undefined
    const agent = scripted(async (context) => {
      say(context, 'Working')
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      writeFileSync(join(context.cwd, PAGE), page('agent'))
      writeFileSync(join(context.cwd, 'list.txt'), 'user\nb\nc\nagent\n')
    })
    const root = initGitProject('one')
    writeFileSync(join(root, 'list.txt'), 'a\nb\nc\nd\n')
    const { send, started, call, waitFor, events, request, runs } = await openReview(agent, root)
    await send('Work')
    const { runId } = started()
    for (const [path, text] of [
      [PAGE, page('user')],
      ['list.txt', 'user\nb\nc\nd\n']
    ] as const) {
      const read = await call('read', { runId, path })
      await call('save', { runId, path, text, base: read.ok ? read.file.hash : '' })
    }
    await expect(call('conflicts', { runId })).resolves.toEqual({ ok: true, conflicts: [] })
    finish?.()
    await waitFor('session.ended')
    await runs()
    // The agent kept the user's line in the list, so only the page needs an answer.
    const asked = await call('conflicts', { runId })
    expect(asked).toMatchObject({ conflicts: [{ path: PAGE, mine: page('user'), agent: page('agent') }] })
    expect(events('warning').at(-1)?.message).toContain(`both changed ${PAGE}`)
    await expect(request({ type: 'agent-run.accept', runId })).resolves.toMatchObject({
      type: 'agent-run.rejected',
      error: expect.stringContaining('which text to keep')
    })
    const hash = asked.ok ? asked.conflicts[0]!.hash : null
    await call('resolve', { runId, path: PAGE, keep: 'mine', text: page('user'), hash })
    await request({ type: 'agent-run.accept', runId })
    expect(readFileSync(join(root, PAGE), 'utf8')).toBe(page('user'))
    expect(readFileSync(join(root, 'list.txt'), 'utf8')).toBe('user\nb\nc\nagent\n')
  })

  it('does not name the files of a conflict while another project is open', async () => {
    let finish: (() => void) | undefined
    const agent = scripted(async (context) => {
      say(context, 'Working')
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      writeFileSync(join(context.cwd, PAGE), page('agent'))
    })
    const { root, send, started, call, waitFor, request, runs } = await openReview(agent)
    await send('Work')
    const { runId } = started()
    const read = await call('read', { runId, path: PAGE })
    await call('save', { runId, path: PAGE, text: page('user'), base: read.ok ? read.file.hash : '' })
    finish?.()
    await waitFor('session.ended')
    await runs()

    await request({ type: 'project.open', path: initGitProject('two') })
    await expect(request({ type: 'agent-run.accept', runId })).resolves.toMatchObject({
      type: 'agent-run.rejected',
      error: 'Open the project that this run belongs to before accepting.'
    })
    await request({ type: 'project.open', path: root })
    await expect(request({ type: 'agent-run.accept', runId })).resolves.toMatchObject({
      type: 'agent-run.rejected',
      error: expect.stringContaining(`both changed ${PAGE}`)
    })
  })

  it.skipIf(!canCreateSymlink()).each([
    ['a link', 'Keep the text of the agent', 'agent\n'],
    ['a folder', 'Leave it deleted', null]
  ])('lets the user keep what the agent did when it put %s in place of a saved file', async (kind, answer, agentText) => {
    let finish: (() => void) | undefined
    const agent = scripted(async (context) => {
      const { cwd, prompt } = context
      say(context, 'Working')
      if (prompt === 'Put the file back') {
        rmSync(join(cwd, PAGE))
        writeFileSync(join(cwd, PAGE), page('agent'))
        return
      }
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      rmSync(join(cwd, PAGE))
      if (kind === 'a link') {
        writeFileSync(join(cwd, 'app/other.tsx'), 'agent\n')
        symlinkSync('other.tsx', join(cwd, PAGE))
      } else {
        mkdirSync(join(cwd, PAGE))
      }
    })
    const { send, started, call, cwd, waitFor, request, runs } = await openReview(agent)
    await send('Work')
    const { runId } = started()
    const read = await call('read', { runId, path: PAGE })
    await call('save', { runId, path: PAGE, text: page('user'), base: read.ok ? read.file.hash : '' })
    finish?.()
    await waitFor('session.ended')
    await runs()

    const asked = await call('conflicts', { runId })
    expect(asked).toMatchObject({ conflicts: [{ path: PAGE, mine: page('user'), agent: agentText }] })
    const hash = asked.ok ? asked.conflicts[0]!.hash : null
    const choice = { runId, path: PAGE, text: page('user'), hash }
    await expect(call('resolve', { ...choice, keep: 'mine' })).resolves.toEqual({
      ok: false,
      error: expect.stringContaining(`Choose "${answer}" instead.`)
    })
    await expect(request({ type: 'agent-run.accept', runId })).resolves.toMatchObject({
      error: expect.stringContaining('which text to keep')
    })
    const before = lstatSync(join(await cwd(), PAGE))
    await expect(call('resolve', { ...choice, keep: 'agent' })).resolves.toEqual({ ok: true })
    expect(lstatSync(join(await cwd(), PAGE))).toEqual(before)
    await expect(call('conflicts', { runId })).resolves.toEqual({ ok: true, conflicts: [] })
    if (kind === 'a link') {
      // Accept takes no run with a changed link, but the question is out of its way.
      await expect(request({ type: 'agent-run.accept', runId })).resolves.toMatchObject({
        error: expect.stringContaining('changed a symbolic link')
      })
      await send('Put the file back')
      await waitFor('session.ended', 1)
      await runs()
    }
    await expect(request({ type: 'agent-run.accept', runId })).resolves.toMatchObject({ type: 'agent-run.accepted' })
  })

  it('opens files of the project only to read them, and no files outside the workspace', async () => {
    const outside = join(mkdtempSync(join(tmpdir(), 'carbonide-outside-')), 'notes.md')
    writeFileSync(outside, '# Notes\n')
    const { root, turn, call } = await openReview(steps())
    const { runId } = await turn('Work')
    for (const [from, path] of [[runId, outside], [runId, '../../run.json'], [null, outside], [null, '..']] as const) {
      await expect(call('read', { runId: from, path })).resolves.toEqual({
        ok: false,
        error: expect.stringContaining('outside the workspace')
      })
    }
    for (const path of [outside, '../escape.txt', '.git', 'node_modules/x.js']) {
      await expect(call('save', { runId, path, text: 'x', base: 'x' })).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('only be read')
      })
    }
    expect(readFileSync(outside, 'utf8')).toBe('# Notes\n')
    await expect(call('read', { runId: null, path: PAGE })).resolves.toMatchObject({ ok: true, file: { editable: false } })
    await expect(call('read', { runId: null, path: join(root, 'gone.txt') })).resolves.toMatchObject({ missing: true })
    await expect(call('read', { runId, path: '/dev/zero' })).resolves.toMatchObject({ ok: false })
    await expect(call('files', { runId })).resolves.toEqual({ ok: true, paths: [PAGE, 'package.json'] })
  })

  it.skipIf(!canCreateSymlink())('neither reads nor writes through a link that leads out of the copy', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    writeFileSync(join(outside, 'secret.txt'), 'x\n')
    const agent = steps(({ cwd }) => {
      symlinkSync(outside, join(cwd, 'folder'))
      symlinkSync(join(outside, 'secret.txt'), join(cwd, 'file.txt'))
    })
    const { turn, call } = await openReview(agent)
    const { runId } = await turn('Work')
    for (const path of ['folder/secret.txt', 'file.txt']) {
      await expect(call('read', { runId, path })).resolves.toEqual({
        ok: false,
        error: expect.stringContaining('outside the workspace')
      })
      const saved = await call('save', { runId, path, text: 'changed', base: 'x' })
      expect(saved).toMatchObject({ ok: false, error: expect.stringContaining('link') })
    }
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('x\n')
  })

  it('previews a PDF, a ZIP and a binary file', async () => {
    const name = Buffer.from('docs/a.txt')
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt32LE(12, 24)
    entry.writeUInt16LE(name.length, 28)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(1, 10)
    const agent = steps(({ cwd }) => {
      writeFileSync(join(cwd, 'a.pdf'), '%PDF-1.4')
      writeFileSync(join(cwd, 'a.zip'), Buffer.concat([entry, name, end]))
      writeFileSync(join(cwd, 'broken.zip'), 'no archive')
      writeFileSync(join(cwd, 'a.bin'), Buffer.from([0, 1]))
    })
    const { turn, call } = await openReview(agent)
    const { runId } = await turn('Work')
    const read = async (path: string) => {
      const result = await call('read', { runId, path })
      return result.ok ? result.file : null
    }
    expect(await read('a.pdf')).toMatchObject({ kind: 'pdf', data: Buffer.from('%PDF-1.4').toString('base64') })
    expect(await read('a.zip')).toMatchObject({ kind: 'zip', entries: [{ path: 'docs/a.txt', size: 12 }] })
    expect(await read('broken.zip')).toMatchObject({ kind: 'binary', note: expect.stringContaining('could not be read') })
    expect(await read('a.bin')).toMatchObject({ kind: 'binary', editable: false })
  })
})
