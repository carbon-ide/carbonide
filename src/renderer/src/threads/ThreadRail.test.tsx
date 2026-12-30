/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act as settle, createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_CAPABILITIES, PERMISSION_MODES } from '../../../shared/adapters'
import { LARGE_PASTE_BYTES, MESSAGE_LIMIT, type FilesResult } from '../../../shared/chat'
import type { AgentRunSnapshot } from '../../../shared/ipc'
import { fileOf } from '../chat.fixtures'
import { lines, log, memoryStore, setupRail } from './rail.fixture'

const list = () => within(screen.getByRole('navigation', { name: 'Threads' }))
const section = (name: string) => within(list().getByRole('region', { name }))
const openRow = (title: string) => list().getByRole('button', { name: new RegExp(`^${title}`) })

type Rail = Awaited<ReturnType<typeof setupRail>>

const run = (id: string): AgentRunSnapshot => ({
  id,
  projectRoot: '/tmp/one',
  cwd: `/runs/${id}`,
  isolation: 'worktree',
  warning: null,
  status: 'review',
  changed: [],
  changes: [],
  canonicalRoot: '/tmp/one',
  settled: null,
  copyLeft: false,
  backups: [],
  projectMissing: false
})

async function act(rail: Rail, title: string, action: string): Promise<void> {
  await rail.user.click(list().getByRole('button', { name: `Actions for ${title}` }))
  await rail.user.click(list().getByRole('button', { name: action }))
}

async function finished(rail: Rail, text: string, reply = 'Done.'): Promise<string> {
  await rail.user.click(screen.getByRole('button', { name: 'New thread' }))
  const id = await rail.send(text)
  rail.emit(id, { type: 'text', text: reply })
  rail.emit(id, { type: 'session.ended', reason: 'completed' })
  return id
}

function drop(target: Element, dataTransfer: object): void {
  const event = createEvent.drop(target)
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
  fireEvent(target, event)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the thread list', () => {
  it('asks for a project only when none is open, not while the saved threads are read', async () => {
    const store = memoryStore()
    const rail = await setupRail(null, store)
    expect(screen.getByText('Open a project to see its threads.')).toBeInTheDocument()

    const saved = await store.load('/tmp/one')
    let finish: () => void = () => undefined
    store.load.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve(saved))))
    await rail.open('/tmp/one')
    expect(screen.getByText('Reading the threads')).toBeInTheDocument()
    expect(screen.queryByText('Open a project to see its threads.')).not.toBeInTheDocument()

    await settle(async () => finish())
    expect(screen.queryByText('Reading the threads')).not.toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Threads' })).toBeInTheDocument()
  })

  it('keeps a result unread when a project with an open chat takes the place of one with a closed chat', async () => {
    const rail = await setupRail('/tmp/one', memoryStore(), { hidden: true })
    await finished(rail, 'Work')
    expect(list().getByText(/Unread result/)).toBeInTheDocument()

    await rail.open('/tmp/two', { hidden: false })
    expect(list().queryByText(/Unread result/)).not.toBeInTheDocument()
    await rail.open('/tmp/one', { hidden: true })
    expect(list().getByText(/Unread result/)).toBeInTheDocument()
    await rail.open('/tmp/one', { hidden: false })
    expect(list().queryByText(/Unread result/)).not.toBeInTheDocument()
  })

  it('pins, settles, snoozes, archives and finds threads, also after a restart', async () => {
    const store = memoryStore()
    const rail = await setupRail('/tmp/one', store)
    for (const title of ['Alpha', 'Beta', 'Gamma', 'Delta']) {
      await finished(rail, title, `The ${title} reply`)
    }
    await act(rail, 'Alpha', 'Pin')
    await act(rail, 'Beta', 'Settle')
    await act(rail, 'Delta', 'Archive')
    await rail.user.click(list().getByRole('button', { name: 'Actions for Gamma' }))
    await rail.user.click(list().getByRole('button', { name: 'Snooze…' }))
    await rail.user.click(list().getByRole('button', { name: 'Until tomorrow' }))

    const check = async ({ user }: Rail): Promise<void> => {
      expect(section('Pinned').getByText('Alpha')).toBeInTheDocument()
      expect(section('Done').getByText('Beta')).toBeInTheDocument()
      expect(section('Snoozed').getByText('Gamma')).toBeInTheDocument()
      // Done also has the finished threads that are not settled.
      await user.click(list().getByRole('button', { name: 'Actions for Beta' }))
      expect(list().getByRole('button', { name: 'Reopen' })).toBeInTheDocument()
      expect(list().queryByRole('button', { name: 'Settle' })).not.toBeInTheDocument()
      await user.type(screen.getByLabelText('Search threads'), 'delta reply')
      expect(section('Archived').getByText('The Delta reply')).toBeInTheDocument()
      expect(list().queryByText('Alpha')).not.toBeInTheDocument()
    }
    await check(rail)
    rail.close()

    const again = await setupRail('/tmp/one', memoryStore(store.saved))
    expect(lines()).toEqual(['Delta', 'The Delta reply'])
    await check(again)
    await act(again, 'Delta', 'Reopen')
    expect(section('Done').getByText('Delta')).toBeInTheDocument()
  })

  it('switches threads and undoes an action', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    await finished(rail, 'Beta')
    await rail.user.click(openRow('Alpha'))
    expect(lines()).toEqual(['Alpha', 'Done.'])
    await act(rail, 'Beta', 'Settle')
    await rail.user.click(screen.getByRole('button', { name: 'Undo' }))
    expect(section('Done').getByText('Beta')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
    // A settled thread is in Done too, but only one that is not settled can be settled.
    await rail.user.click(list().getByRole('button', { name: 'Actions for Beta' }))
    expect(list().getByRole('button', { name: 'Settle' })).toBeInTheDocument()
    expect(list().queryByRole('button', { name: 'Reopen' })).not.toBeInTheDocument()
  })

  it('takes files that are dropped on a row, and pinned threads in a new order', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    const moved = await finished(rail, 'Beta')
    const row = (title: string) => openRow(title).closest('li')!
    drop(row('Alpha'), { files: [new File([''], 'shot.png')], types: ['Files'], getData: () => '' })
    await within(await screen.findByRole('list', { name: 'Attached' })).findByText('shot.png')
    expect(lines()).toEqual(['Alpha', 'Done.'])
    const id = await rail.send('Look')
    expect(rail.api.send.mock.lastCall?.[0].attachments).toEqual([{ kind: 'image', path: '/files/shot.png' }])
    rail.emit(id, { type: 'session.ended', reason: 'completed' })

    await act(rail, 'Alpha', 'Pin')
    await act(rail, 'Beta', 'Pin')
    drop(row('Alpha'), { files: [], types: [], getData: () => moved })
    const titles = section('Pinned')
      .getAllByRole('button', { name: /^(Alpha|Beta)/ })
      .map((button) => button.querySelector('.thread-list__title')?.textContent)
    expect(titles).toEqual(['Beta', 'Alpha'])
  })

  it('keeps a folder that is dropped on a row a folder, and says in the thread what it cannot take', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    await finished(rail, 'Beta')
    const names = ['designs', 'gone.txt']
    rail.files.describe.mockResolvedValueOnce({ files: [fileOf('/files/designs/')], errors: ['gone.txt could not be read.'] })
    drop(openRow('Alpha').closest('li')!, {
      files: names.map((name) => new File([''], name)),
      types: ['Files'],
      getData: () => ''
    })
    await within(await screen.findByRole('list', { name: 'Attached' })).findByText('designs')
    expect(rail.files.describe).toHaveBeenCalledExactlyOnceWith(names.map((name) => `/files/${name}`))
    expect(lines()).toEqual(['Alpha', 'Done.', 'gone.txt could not be read.'])
    await rail.send('Look')
    expect(rail.api.send.mock.lastCall?.[0].attachments).toEqual([{ kind: 'folder', path: '/files/designs' }])
  })

  it('opens the thread at the drop, holds its send until the files are read, and does not open it again', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    await finished(rail, 'Beta')
    let read: (result: FilesResult) => void = () => undefined
    rail.files.describe.mockReturnValueOnce(new Promise((resolve) => (read = resolve)))
    drop(openRow('Alpha').closest('li')!, { files: [new File([''], 'shot.png')], types: ['Files'], getData: () => '' })
    expect(lines()).toEqual(['Alpha', 'Done.'])
    await rail.user.type(screen.getByLabelText('Message'), 'Look{Enter}')
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()

    // The other thread does not wait, and the first one still does when the user comes back.
    await rail.user.click(openRow('Beta'))
    await rail.user.type(screen.getByLabelText('Message'), 'More')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    await rail.user.click(openRow('Alpha'))
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    await rail.user.click(openRow('Beta'))
    expect(rail.api.send).toHaveBeenCalledTimes(2)

    await settle(async () => read({ files: [fileOf('/files/shot.png')], errors: [] }))
    expect(lines()).toEqual(['Beta', 'Done.'])
    expect(screen.queryByRole('list', { name: 'Attached' })).not.toBeInTheDocument()
    await rail.user.click(openRow('Alpha'))
    await rail.user.click(screen.getByRole('button', { name: 'Send' }))
    expect(rail.api.send.mock.lastCall?.[0]).toMatchObject({
      prompt: 'Look',
      attachments: [{ kind: 'image', path: '/files/shot.png' }]
    })
  })

  it('keeps an unused draft while files that were dropped on it are read', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    await rail.user.click(screen.getByRole('button', { name: 'New thread' }))
    let read: (result: FilesResult) => void = () => undefined
    rail.files.describe.mockReturnValueOnce(new Promise((resolve) => (read = resolve)))
    drop(section('Working').getByText('New thread').closest('li')!, {
      files: [new File([''], 'a.txt')],
      types: ['Files'],
      getData: () => ''
    })
    await rail.user.click(openRow('Alpha'))
    await settle(async () => read({ files: [fileOf('/files/a.txt')], errors: [] }))
    await rail.user.click(section('Working').getByText('New thread'))
    expect(within(screen.getByRole('list', { name: 'Attached' })).getByText('a.txt')).toBeInTheDocument()
  })
})

describe('the message box', () => {
  it('has the model, effort and mode next to Send, and the rest behind More options', async () => {
    const options = async () => [
      {
        provider: 'claude' as const,
        available: true,
        capabilities: {
          ...EMPTY_CAPABILITIES,
          permissionModes: [...PERMISSION_MODES],
          models: [{ id: 'opus', label: 'Opus 5.6', efforts: ['low', 'medium'], defaultEffort: 'medium' }]
        },
        login: { provider: 'claude' as const, state: 'ready' as const, hint: null }
      }
    ]
    const rail = await setupRail('/tmp/one', memoryStore(), {
      tools: false,
      options,
      agent: { provider: 'claude', label: 'Claude', permissionModes: [...PERMISSION_MODES], resume: true },
      preferences: { lastChoice: { provider: 'claude', model: 'opus', effort: 'medium' } }
    })
    const box = within(screen.getByRole('form', { name: 'Composer' }))
    expect(box.getByRole('combobox', { name: 'Model' })).toHaveTextContent('Opus 5.6')
    expect(box.getByRole('combobox', { name: 'Effort' })).toHaveTextContent('medium')
    expect(box.getByRole('combobox', { name: 'Permissions for Claude' })).toHaveTextContent('Supervised')
    expect(box.getByRole('button', { name: 'Send' })).toBeDisabled()

    expect(screen.queryByRole('button', { name: 'Attach files' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Provider' })).not.toBeInTheDocument()
    await rail.user.click(screen.getByRole('button', { name: 'More options' }))
    for (const name of ['Attach files', 'Attach folder', 'Send in background', 'Send and go to next']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    expect(screen.getByRole('combobox', { name: 'Provider' })).toBeInTheDocument()
  })

  it('shows Stop while the agent works, and how much of the context is used', async () => {
    const rail = await setupRail('/tmp/one', memoryStore(), { tools: false })
    expect(screen.queryByRole('group', { name: 'Usage' })).not.toBeInTheDocument()
    const id = await rail.send('Work')
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()
    rail.emit(id, { type: 'context-usage', usedTokens: 36_000, maxTokens: 200_000 })
    const usage = within(screen.getByRole('group', { name: 'Usage' }))
    expect(usage.getByText('Context 18% used')).toHaveAttribute('title', '36k of 200k tokens (18%)')
    await rail.user.click(screen.getByRole('button', { name: 'Stop turn' }))
    expect(rail.api.stop).toHaveBeenCalledWith(id)
  })
})

describe('the runs to review', () => {
  const copies = (place: HTMLElement) =>
    within(place)
      .queryAllByText(/^Isolated copy: /)
      .map((line) => line.textContent?.split('/').at(-1))
  const shown = () => copies(screen.getByRole('complementary', { name: 'Chat' }))
  const loose = () => copies(screen.getByRole('region', { name: 'Runs without a thread' }))

  it('are only those of the threads on screen, until the project closes and no other thread can be opened', async () => {
    const rail = await setupRail('/tmp/one', memoryStore(), { runs: ['a', 'b', 'side', 'none'].map(run) })
    const start = (chatId: string, runId: string) =>
      rail.publish({ chatId, event: { type: 'chat.started', runId, provider: 'claude', branch: null } })
    start(await finished(rail, 'Alpha'), 'a')
    start(await finished(rail, 'Beta'), 'b')
    expect(shown()).toEqual(['b'])
    expect(loose()).toEqual(['side', 'none'])
    start(await rail.send('/side Why?'), 'side')
    expect(shown()).toEqual(['b', 'side'])
    // The runs of threads that are not on screen are not here either.
    expect(loose()).toEqual(['none'])

    // The side chat is still on screen, so its run is not listed twice.
    await rail.open(null)
    expect(shown()).toEqual(['a', 'b', 'none', 'side'])
    expect(screen.queryByRole('region', { name: 'Runs without a thread' })).not.toBeInTheDocument()
  })

  it('offer Accept only while a project is open', async () => {
    const rail = await setupRail('/tmp/one', memoryStore(), { runs: [run('a')] })
    expect(screen.getByRole('button', { name: 'Accept' })).toBeInTheDocument()

    await rail.open(null)
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
    expect(screen.getByText(/^To accept the isolated edits, open the project first\./)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument()
  })

  it('give links, images and comments their folder before a session starts again', async () => {
    const changed: AgentRunSnapshot = { ...run('a'), changes: [{ kind: 'edited', path: 'app/page.tsx' }] }
    const store = memoryStore()
    const before = await setupRail('/tmp/one', store, { runs: [changed] })
    before.publish({
      chatId: await finished(before, 'Alpha', 'See [the page](app/page.tsx) ![shot](shot.png)'),
      event: { type: 'chat.started', runId: 'a', provider: 'claude', branch: null }
    })
    before.close()

    const rail = await setupRail('/tmp/one', memoryStore(store.saved), { runs: [changed] })
    const bases = ['/runs/a', '/tmp/one']
    expect(rail.files.preview).toHaveBeenCalledExactlyOnceWith({ path: 'shot.png', bases, id: expect.any(String) })
    await rail.user.click(within(log()).getByRole('button', { name: /the page/ }))
    expect(rail.files.preview).toHaveBeenLastCalledWith({ path: 'app/page.tsx', bases })
    await rail.user.keyboard('{Escape}')
    await rail.user.click(screen.getByRole('button', { name: 'Comment on app/page.tsx' }))
    expect(screen.getByRole('button', { name: 'Add comment' })).toBeInTheDocument()
  })

  it('keep their error and question in reach when another thread is open', async () => {
    const kept: AgentRunSnapshot = { ...run('a'), settled: 'accepted', copyLeft: true, copyKept: true }
    const rail = await setupRail('/tmp/one', memoryStore(), {
      runs: [kept],
      runErrors: { a: { run: kept, text: 'The disk is full.' } },
      copyQuestions: { a: { run: kept, text: 'Remove these edits?' } }
    })
    rail.publish({
      chatId: await finished(rail, 'Alpha'),
      event: { type: 'chat.started', runId: 'a', provider: 'claude', branch: null }
    })
    const review = within(screen.getByRole('region', { name: 'Agent run review' }))
    expect(review.getByText('The disk is full.')).toBeInTheDocument()
    expect(review.getByText('Remove these edits?')).toBeInTheDocument()
    expect(screen.queryByText('Agent run a in /tmp/one')).not.toBeInTheDocument()

    await finished(rail, 'Beta')
    expect(screen.queryByRole('region', { name: 'Agent run review' })).not.toBeInTheDocument()
    expect(screen.getAllByText('Agent run a in /tmp/one')).toHaveLength(2)
    expect(screen.getByText('The disk is full.')).toBeInTheDocument()
    expect(screen.getByText('Remove these edits?')).toBeInTheDocument()
  })

  it('keep their error in reach when a subagent or a side chat is open in the main view', async () => {
    const rail = await setupRail('/tmp/one', memoryStore(), {
      runs: [run('a')],
      runErrors: { a: { run: run('a'), text: 'The disk is full.' } }
    })
    const id = await rail.send('Work')
    rail.publish({ chatId: id, event: { type: 'chat.started', runId: 'a', provider: 'claude', branch: null } })
    rail.emit(id, { type: 'subagent', subagentId: 's', status: 'running', description: 'Find callers' })
    rail.emit(id, { type: 'text', text: 'Reading b.ts.', subagentId: 's' })
    await rail.user.click(screen.getByRole('button', { name: /Subagent Find callers/ }))
    await rail.user.click(screen.getByRole('button', { name: 'Open subagent' }))
    expect(screen.getAllByText('The disk is full.')).toHaveLength(1)
    await rail.user.click(screen.getByRole('button', { name: 'Open in main view' }))
    const subagent = within(screen.getByRole('region', { name: 'Subagent' }))
    expect(subagent.getByText('Agent run a in /tmp/one')).toBeInTheDocument()
    expect(subagent.getByText('The disk is full.')).toBeInTheDocument()
    await rail.user.click(screen.getByRole('button', { name: 'Close subagent' }))

    rail.emit(id, { type: 'session.ended', reason: 'completed' })
    await rail.send('/side Why?')
    await rail.user.click(screen.getByRole('button', { name: 'Open in main view' }))
    expect(screen.queryByRole('region', { name: 'Agent run review' })).not.toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Side chat' })).getByText('The disk is full.')).toBeInTheDocument()
  })

  it('open without a thread next to a subagent in the main view, but the ones of its hidden thread do not', async () => {
    const rail = await setupRail('/tmp/one', memoryStore(), { runs: [run('a'), run('none')] })
    const id = await rail.send('Work')
    rail.publish({ chatId: id, event: { type: 'chat.started', runId: 'a', provider: 'claude', branch: null } })
    rail.emit(id, { type: 'subagent', subagentId: 's', status: 'running', description: 'Find callers' })
    rail.emit(id, { type: 'text', text: 'Reading b.ts.', subagentId: 's' })
    await rail.user.click(screen.getByRole('button', { name: /Subagent Find callers/ }))
    await rail.user.click(screen.getByRole('button', { name: 'Open subagent' }))
    const chat = within(screen.getByRole('complementary', { name: 'Chat' }))
    const changes = () => chat.queryByRole('region', { name: 'Changes and files' })
    await rail.user.click(chat.getByRole('button', { name: 'Open changes' }))
    expect(changes()).toBeInTheDocument()
    await rail.user.click(screen.getByRole('button', { name: 'Open in main view' }))
    expect(changes()).not.toBeInTheDocument()

    const loose = within(screen.getByRole('region', { name: 'Runs without a thread' }))
    await rail.user.click(loose.getByRole('button', { name: 'Open changes' }))
    expect(changes()).toBeInTheDocument()
    expect(rail.workspace.diff).toHaveBeenLastCalledWith(expect.objectContaining({ runId: 'none' }))
  })

  it.each(['Stop', 'Discard'])('turn off the resume at the reset when %s ends a turn that still starts', async (action) => {
    const rail = await setupRail('/tmp/one', memoryStore(), { runs: [{ ...run('a'), status: 'running' }] })
    const id = await rail.send('Work')
    rail.publish({ chatId: id, event: { type: 'chat.started', runId: 'a', provider: 'claude', branch: null } })
    const resetsAt = Math.round(Date.now() / 1000) + 3600
    rail.emit(id, { type: 'session.ended', reason: 'error', error: 'Limit', usagePause: { resetsAt } })
    await rail.user.click(screen.getByRole('button', { name: 'Resume at reset' }))
    expect(screen.getByRole('button', { name: 'Do not resume at reset' })).toBeInTheDocument()

    // The host has not accepted this message yet.
    let refuse: () => void = () => undefined
    rail.api.send.mockReturnValueOnce(
      new Promise((resolve) => (refuse = () => resolve({ ok: false, error: 'The turn was stopped.' })))
    )
    await rail.send('A mistake')
    const review = within(screen.getByRole('region', { name: 'Agent run review' }))
    await rail.user.click(review.getByRole('button', { name: action }))
    rail.emit(id, { type: 'session.ended', reason: 'cancelled' })
    refuse()
    expect(await screen.findByRole('button', { name: 'Resume at reset' })).toBeInTheDocument()
  })
})

describe('the open thread', () => {
  it('sends to several models at once', async () => {
    const vendor = (provider: 'claude' | 'codex' | 'cursor', id: string, label: string, hint: string | null = null) => ({
      provider,
      available: true,
      capabilities: { ...EMPTY_CAPABILITIES, permissionModes: ['supervised' as const], models: [{ id, label }] },
      login: { provider, state: hint ? ('missing' as const) : ('ready' as const), hint }
    })
    const { api, user } = await setupRail('/tmp/one', memoryStore(), {
      options: async () => [
        vendor('claude', 'opus', 'Opus'),
        vendor('codex', 'gpt', 'GPT'),
        vendor('cursor', 'auto', 'Auto', 'Sign in with cursor-agent login.')
      ],
      preferences: { lastChoice: { provider: 'claude', model: 'opus' } }
    })
    await user.type(screen.getByLabelText('Message'), 'Compare')
    await user.click(screen.getByText('More model options'))
    expect(screen.getByText('Cursor: Sign in with cursor-agent login.')).toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: 'Codex GPT' }))
    await user.click(screen.getByRole('button', { name: 'Send to 2 threads' }))
    expect(api.send.mock.calls.map(([request]) => request.model)).toEqual(['opus', 'gpt'])
    expect(section('Working').getAllByText('Compare')).toHaveLength(2)
  })

  it('leaves a fresh draft open after a background start', async () => {
    const { user } = await setupRail()
    await user.type(screen.getByLabelText('Message'), 'Slow work')
    await user.click(screen.getByRole('button', { name: 'Send in background' }))
    expect(lines()).toEqual([])
    expect(screen.getByLabelText('Message')).toHaveValue('')
    expect(section('Working').getByText('Slow work')).toBeInTheDocument()
  })

  it('opens a side chat about a selected passage, and adds its result on request', async () => {
    const rail = await setupRail()
    const { user } = rail
    await finished(rail, 'Build it', 'Built with a cache.')
    const reply = within(log()).getByText('Built with a cache.')
    window.getSelection()?.selectAllChildren(reply)
    fireEvent.mouseUp(reply)
    await user.click(screen.getByRole('button', { name: 'Ask in side chat' }))
    const side = within(screen.getByRole('region', { name: 'Side chat' }))
    await user.type(side.getByLabelText('Side message'), 'Why?')
    await user.click(side.getByRole('button', { name: 'Send' }))
    const request = rail.api.send.mock.lastCall?.[0]
    expect(request?.prompt).toBe('About this passage:\n> Built with a cache.\n\nWhy?')
    rail.emit(request?.chatId ?? '', { type: 'text', text: 'It is faster.' })
    rail.emit(request?.chatId ?? '', { type: 'session.ended', reason: 'completed' })
    expect(lines()).toEqual(['Build it', 'Built with a cache.'])
    expect(lines('Side conversation')).toContain('It is faster.')
    await user.click(side.getByRole('button', { name: 'Add result to thread' }))
    expect(lines()).toEqual(['Build it', 'Built with a cache.', 'It is faster.'])
  })

  it('shows a draft that was stashed in a side chat in the main composer at once, and the other way around', async () => {
    const rail = await setupRail()
    const { user } = rail
    await finished(rail, 'Build it', 'Built with a cache.')
    window.getSelection()?.selectAllChildren(within(log()).getByText('Built with a cache.'))
    fireEvent.mouseUp(within(log()).getByText('Built with a cache.'))
    await user.click(screen.getByRole('button', { name: 'Ask in side chat' }))
    const region = screen.getByRole('region', { name: 'Side chat' })
    const side = within(region)
    for (const toggle of screen.getAllByTitle('Attach files, stash the draft, and more')) {
      if (toggle.getAttribute('aria-expanded') !== 'true') {
        await user.click(toggle)
      }
    }
    await user.type(side.getByLabelText('Side message'), 'For later')
    await user.click(side.getByRole('button', { name: 'Stash' }))
    const stashed = screen.getAllByRole('button', { name: 'Stashed (1)' })
    expect(stashed).toHaveLength(2)
    const main = stashed.find((toggle) => !region.contains(toggle)) as HTMLElement
    await user.click(main)
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    expect(screen.getByLabelText('Message')).toHaveValue('For later')
    expect(screen.queryByRole('button', { name: /^Stashed/ })).not.toBeInTheDocument()
  })

  it('says what the agent did not get, and sends it with the next message on request', async () => {
    const rail = await setupRail()
    const messages = [{ from: 'context' as const, text: 'A side result', rest: true as const }]
    const color = ['The user refers to a thread.', 'Blue <message>', 'Red'].map((text) => ({
      from: 'context' as const,
      text,
      rest: true as const,
      linked: true as const
    }))
    rail.api.send.mockResolvedValueOnce({
      ok: true,
      leftOut: [
        { id: 'result', thread: null, whole: true, messages },
        { id: 'color', thread: 'Pick a color', whole: false, messages: color }
      ]
    })
    const id = await rail.send('Work')
    rail.emit(id, { type: 'session.ended', reason: 'completed' })
    const notice = within(screen.getByRole('region', { name: 'Context that did not fit' }))
    expect(notice.getByText(/Left out: a side chat result\./)).toBeInTheDocument()
    expect(notice.getByText('A side result')).not.toBeVisible()
    for (const summary of notice.getAllByText('Show the missing text')) {
      await rail.user.click(summary)
    }
    expect(notice.getByText('A side result')).toBeVisible()
    expect(notice.getByText(/^Blue/).textContent).toBe('Blue <message>\n\nRed')
    const result = 'Send the missing part of a side chat result with the next message'
    const thread = 'Send the missing part of the thread "Pick a color" with the next message'
    await rail.user.click(notice.getByRole('checkbox', { name: result }))
    expect(notice.getByRole('checkbox', { name: result })).toBeChecked()
    expect(notice.getByRole('checkbox', { name: thread })).not.toBeChecked()
    let accept: () => void = () => undefined
    rail.api.send.mockReturnValueOnce(new Promise((resolve) => (accept = () => resolve({ ok: true }))))
    await rail.send('Go on')
    expect(rail.api.send.mock.lastCall?.[0].added).toEqual(messages)
    // The answer can change what is left out, so until then the text can only be read.
    const controls = [notice.getByRole('button', { name: 'Dismiss' }), ...notice.getAllByRole('checkbox')]
    controls.forEach((control) => expect(control).toBeDisabled())
    await rail.user.click(notice.getAllByText('Show the missing text')[0]!)
    expect(notice.getByText('A side result')).not.toBeVisible()
    accept()
    await waitFor(() => expect(notice.getByRole('button', { name: 'Dismiss' })).toBeEnabled())
    expect(notice.getByRole('checkbox', { name: thread })).toBeEnabled()
    expect(notice.queryByRole('checkbox', { name: result })).not.toBeInTheDocument()
    expect(notice.getByRole('checkbox', { name: thread })).not.toBeChecked()
    await rail.user.click(notice.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('region', { name: 'Context that did not fit' })).not.toBeInTheDocument()
  })

  it('forgets a selected passage when another thread opens', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    await finished(rail, 'Beta', 'A passage.')
    const reply = within(log()).getByText('A passage.')
    window.getSelection()?.selectAllChildren(reply)
    fireEvent.mouseUp(reply)
    expect(screen.getByRole('button', { name: 'Ask in side chat' })).toBeInTheDocument()
    // Opened without a mouse, so no other event reads the selection again.
    fireEvent.click(openRow('Alpha'))
    expect(lines()).toEqual(['Alpha', 'Done.'])
    expect(screen.queryByRole('button', { name: 'Ask in side chat' })).not.toBeInTheDocument()
  })

  it('shows in the list and in the parent that a closed side chat waits for an approval', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    const side = await rail.send('/side Run the tests')
    await rail.user.click(screen.getByRole('button', { name: 'Close side chat' }))
    expect(section('Working').getByText('Side chat is working')).toBeInTheDocument()
    expect(section('Working').getByText('Side chat: Working')).toBeInTheDocument()
    rail.emit(side, { type: 'permission', requestId: 'p', tool: 'Bash', detail: 'npm test' })
    expect(section('Working').getByText('Side chat needs your answer')).toBeInTheDocument()
    expect(section('Working').getByText('Side chat: Needs your answer')).toBeInTheDocument()
    await rail.user.click(screen.getByRole('button', { name: 'Side chat: Run the tests (Needs approval)' }))
    expect(screen.getByRole('region', { name: 'Permission request' })).toBeInTheDocument()
  })

  it('does not archive a thread while its side chat runs or waits for the user', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    const side = await rail.send('/side Run the tests')
    await rail.user.click(screen.getByRole('button', { name: 'Close side chat' }))
    await rail.user.click(list().getByRole('button', { name: 'Actions for Alpha' }))
    const archive = () => list().getByRole('button', { name: 'Archive' })
    expect(archive()).toBeDisabled()
    rail.emit(side, { type: 'permission', requestId: 'p', tool: 'Bash', detail: 'npm test' })
    expect(archive()).toBeDisabled()
    rail.emit(side, { type: 'session.ended', reason: 'completed' })
    expect(archive()).toBeEnabled()
    await rail.user.click(archive())
    expect(section('Archived')).toBeDefined()
  })

  it('forks from a reply', async () => {
    const rail = await setupRail()
    const id = await finished(rail, 'One', 'First')
    await rail.send('Two')
    rail.emit(id, { type: 'text', text: 'Second' })
    rail.emit(id, { type: 'session.ended', reason: 'completed' })
    await rail.user.click(screen.getAllByRole('button', { name: 'Fork from here' })[0]!)
    expect(lines()).toEqual(['One', 'First'])
    expect(section('Done').getByText('One (fork)')).toBeInTheDocument()
  })

  it('pastes a copied thread reference as a chip', async () => {
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    const write = vi.spyOn(navigator.clipboard, 'writeText')
    await rail.user.click(screen.getByRole('button', { name: 'Copy thread reference' }))
    expect(write).toHaveBeenCalledOnce()
    await rail.user.click(screen.getByRole('button', { name: 'New thread' }))
    await rail.user.click(screen.getByLabelText('Message'))
    await rail.user.paste()
    expect(screen.getByLabelText('Message')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Remove Thread: Alpha' })).toBeInTheDocument()
  })

  it('pastes the text around a thread reference over the selection', async () => {
    const rail = await setupRail()
    const id = await finished(rail, 'Alpha')
    await rail.user.click(screen.getByRole('button', { name: 'New thread' }))
    const message = screen.getByLabelText<HTMLInputElement>('Message')
    await rail.user.type(message, 'Do OLD now')
    message.setSelectionRange(3, 6)
    await rail.user.paste(`[Alpha](carbonide://thread/${id}) this`)
    expect(message).toHaveValue('Do this now')
    expect([message.selectionStart, message.selectionEnd]).toEqual([7, 7])
    expect(screen.getByRole('button', { name: 'Remove Thread: Alpha' })).toBeInTheDocument()
  })

  it('keeps the edit of a queued message while another thread is open', async () => {
    const { api, user, send, emit } = await setupRail()
    const id = await send('Alpha')
    await user.type(screen.getByLabelText('Message'), 'Frist{Enter}')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.clear(screen.getByLabelText('Edit queued message'))
    await user.type(screen.getByLabelText('Edit queued message'), 'First')
    await user.click(screen.getByRole('button', { name: 'New thread' }))
    expect(screen.queryByLabelText('Edit queued message')).not.toBeInTheDocument()
    emit(id, { type: 'session.ended', reason: 'completed' })
    await user.click(openRow('Alpha'))
    expect(screen.getByLabelText('Edit queued message')).toHaveValue('First')
    expect(api.send).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(api.send).toHaveBeenCalledTimes(2)
    expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: id, prompt: 'First' }))
  })

  it('keeps the line breaks next to a thread reference, and the next paste lands at the cursor', async () => {
    const rail = await setupRail()
    const id = await finished(rail, 'Alpha')
    await rail.user.click(screen.getByRole('button', { name: 'New thread' }))
    const message = screen.getByLabelText<HTMLInputElement>('Message')
    await rail.user.type(message, 'Compare with B')
    message.setSelectionRange(8, 8)
    await rail.user.paste(`[Alpha](carbonide://thread/${id}) one\ntwo\r\nthree`)
    expect(message).toHaveValue('Compare one\ntwo\nthreewith B')
    expect([message.selectionStart, message.selectionEnd]).toEqual([21, 21])
    message.setSelectionRange(27, 27)
    await rail.user.paste(`[Alpha](carbonide://thread/${id}) end`)
    expect(message).toHaveValue('Compare one\ntwo\nthreewith Bend')
  })

  it('attaches a large text that has a thread reference as a file', async () => {
    const rail = await setupRail()
    const id = await finished(rail, 'Alpha')
    await rail.user.click(screen.getByRole('button', { name: 'New thread' }))
    await rail.user.click(screen.getByLabelText('Message'))
    const rest = 'x'.repeat(LARGE_PASTE_BYTES)
    await rail.user.paste(`[Alpha](carbonide://thread/${id}) ${rest}`)
    expect(await screen.findByText('pasted-text.txt')).toBeInTheDocument()
    expect(screen.getByLabelText('Message')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Remove Thread: Alpha' })).toBeInTheDocument()
  })

  it('attaches no empty file for a paste of only a thread reference into a message over the limit', async () => {
    const rail = await setupRail()
    const id = await finished(rail, 'Alpha')
    await rail.user.click(screen.getByRole('button', { name: 'New thread' }))
    const message = screen.getByLabelText('Message')
    const long = 'x'.repeat(MESSAGE_LIMIT + 1)
    fireEvent.change(message, { target: { value: long } })
    await rail.user.click(message)
    await rail.user.paste(`[Alpha](carbonide://thread/${id})`)
    expect(screen.getByRole('button', { name: 'Remove Thread: Alpha' })).toBeInTheDocument()
    await settle(async () => undefined)
    expect(screen.queryByText('pasted-text.txt')).not.toBeInTheDocument()
    expect(message).toHaveValue(long)
  })

  it('cuts a long chip label, so its remove button stays in view', async () => {
    const styles = join(dirname(fileURLToPath(import.meta.url)), '../styles.css')
    const style = document.createElement('style')
    style.textContent = readFileSync(styles, 'utf8').replace(/@import[^;]*;/, '')
    document.head.append(style)
    const rail = await setupRail()
    await finished(rail, 'Alpha')
    const name = `${'W'.repeat(180)}.png`
    drop(openRow('Alpha').closest('li')!, { files: [new File([''], name)], types: ['Files'], getData: () => '' })
    const label = getComputedStyle(await screen.findByText(name))
    expect([label.minWidth, label.overflow, label.textOverflow]).toEqual([
      expect.stringMatching(/^0(px)?$/),
      'hidden',
      'ellipsis'
    ])
    expect(getComputedStyle(screen.getByRole('button', { name: `Remove ${name}` })).flexShrink).toBe('0')
    style.remove()
  })

  it('moves through the turns', async () => {
    const rail = await setupRail()
    const id = await finished(rail, 'One')
    await rail.send('Two')
    rail.emit(id, { type: 'session.ended', reason: 'completed' })
    await rail.user.click(screen.getByRole('button', { name: 'Previous turn' }))
    expect(document.activeElement).toHaveTextContent('Two')
    await rail.user.click(screen.getByRole('button', { name: 'Previous turn' }))
    expect(document.activeElement).toHaveTextContent('One')
    await rail.user.click(screen.getByRole('button', { name: 'Next turn' }))
    expect(document.activeElement).toHaveTextContent('Two')
  })

  it('starts from the last turn again when another thread opens', async () => {
    const rail = await setupRail()
    const previous = () => rail.user.click(screen.getByRole('button', { name: 'Previous turn' }))
    for (const [first, last] of [['One', 'Two'], ['Three', 'Four']] as const) {
      const id = await finished(rail, first)
      await rail.send(last)
      rail.emit(id, { type: 'session.ended', reason: 'completed' })
    }
    await previous()
    await previous()
    expect(document.activeElement).toHaveTextContent('Three')
    await rail.user.click(openRow('One'))
    await previous()
    expect(document.activeElement).toHaveTextContent('Two')
  })

  it('opens a child thread beside its parent, with its own composer and its own review', async () => {
    const agent = {
      provider: 'codex' as const,
      label: 'Codex',
      permissionModes: ['supervised' as const, 'full-access' as const],
      resume: true
    }
    const rail = await setupRail('/tmp/one', memoryStore(), { agent, runs: [run('run-parent'), run('run-child')] })
    const parent = await rail.send('Build it')
    rail.publish({ chatId: parent, event: { type: 'chat.started', provider: 'codex', runId: 'run-parent', branch: null } })
    rail.publish({
      chatId: parent,
      event: {
        type: 'chat.delegated',
        child: { chatId: 'child', title: 'Tests', prompt: 'Test it', permissionMode: 'supervised', provider: 'codex' }
      }
    })
    rail.publish({ chatId: 'child', event: { type: 'chat.started', provider: 'codex', runId: 'run-child', branch: null } })
    rail.emit(parent, { type: 'session.ended', reason: 'completed' })
    expect(section('Working').getByText('Build it')).toBeInTheDocument()
    expect(section('Working').getByText('Child thread is working')).toBeInTheDocument()
    expect(screen.getAllByText('Accept')).toHaveLength(1)

    await rail.user.click(screen.getByRole('button', { name: 'Thread: Tests' }))
    const child = within(screen.getByRole('region', { name: 'Child thread' }))
    expect(child.getAllByText('Accept')).toHaveLength(1)
    expect(screen.getAllByText('Accept')).toHaveLength(2)
    expect(child.getByLabelText('Child message')).toBeInTheDocument()

    await rail.user.click(screen.getByRole('button', { name: 'Stop child threads' }))
    expect(rail.api.stop).toHaveBeenLastCalledWith('child')
    rail.emit('child', { type: 'session.ended', reason: 'cancelled' })
    expect(section('Done').getByText('Build it')).toBeInTheDocument()

    // The parent is Supervised, so the child cannot be anything wider.
    await rail.user.click(child.getByRole('combobox', { name: 'Child permissions for Codex' }))
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Supervised'])
    await rail.user.keyboard('{Escape}')
    await rail.user.click(child.getByRole('button', { name: 'Open in main view' }))
    expect(screen.queryByLabelText('Message')).not.toBeInTheDocument()
    await rail.user.click(screen.getByRole('button', { name: 'Close child thread' }))
    expect(screen.getByLabelText('Message')).toBeInTheDocument()
  })

  /** Starts a turn whose subagent wrote something, and opens that subagent next to the thread. */
  async function withSubagent(rail: Rail, id: string): Promise<void> {
    rail.emit(id, { type: 'subagent', subagentId: 's', status: 'running', description: 'Find callers' })
    rail.emit(id, { type: 'text', text: 'Reading b.ts.', subagentId: 's' })
    await rail.user.click(screen.getByRole('button', { name: /Subagent Find callers/ }))
    await rail.user.click(screen.getByRole('button', { name: 'Open subagent' }))
  }

  /** Sends with Enter, because a running thread has no Send button and a side chat has one of its own. */
  async function enter(rail: Rail, text: string): Promise<string> {
    await rail.user.type(screen.getByLabelText('Message'), `${text}{Enter}`)
    return rail.api.send.mock.lastCall?.[0].chatId ?? ''
  }

  const wide = (rail: Rail) => rail.user.click(screen.getByRole('button', { name: 'Open in main view' }))

  async function escape(rail: Rail): Promise<void> {
    await rail.user.click(document.body)
    await rail.user.keyboard('{Escape}')
  }

  it.each(['side chat', 'subagent'])('comes back with Retry when the project is lost behind a wide %s', async (kind) => {
    const rail = await setupRail()
    const id = await rail.send('Work')
    if (kind === 'subagent') {
      await withSubagent(rail, id)
    } else {
      await enter(rail, '/side Why?')
    }
    await wide(rail)
    expect(screen.queryByRole('log', { name: 'Conversation' })).not.toBeInTheDocument()
    await rail.open(null)
    expect(lines()[0]).toBe('Work')
    expect(screen.getByRole('alert')).toHaveTextContent('The project of this chat is no longer open.')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('stops with Escape the side chat first, and then the thread next to it', async () => {
    const rail = await setupRail()
    const id = await rail.send('Work')
    const side = await enter(rail, '/side Why?')
    await escape(rail)
    expect(rail.api.stop.mock.calls).toEqual([[side]])
    await escape(rail)
    expect(rail.api.stop.mock.calls).toEqual([[side], [id]])
  })

  it('does not stop with Escape a side chat behind a subagent, or a thread behind the main view', async () => {
    const rail = await setupRail()
    const id = await rail.send('Work')
    const side = await enter(rail, '/side Why?')
    await withSubagent(rail, id)
    await escape(rail)
    expect(rail.api.stop.mock.calls).toEqual([[id]])
    rail.emit(id, { type: 'session.ended', reason: 'cancelled' })
    await escape(rail)
    expect(rail.api.stop.mock.calls).toEqual([[id]])

    await rail.user.click(screen.getByRole('button', { name: 'Close subagent' }))
    rail.emit(side, { type: 'session.ended', reason: 'completed' })
    await enter(rail, 'More')
    await wide(rail)
    await escape(rail)
    expect(rail.api.stop.mock.calls).toEqual([[id]])
  })

  it('does not stop with Escape the hidden thread of a subagent in the main view', async () => {
    const rail = await setupRail()
    await withSubagent(rail, await rail.send('Work'))
    await wide(rail)
    await escape(rail)
    expect(rail.api.stop).not.toHaveBeenCalled()
  })

  it.each([
    [{ type: 'permission', requestId: 'r', tool: 'Bash', detail: 'npm test' }, 'approval', 'Permission request'],
    [{ type: 'question', requestId: 'r', prompt: 'Which file?' }, 'answer', 'Question from the agent']
  ] as const)('says in a wide subagent that its thread waits (%o)', async (request, wanted, card) => {
    const rail = await setupRail()
    const id = await rail.send('Work')
    await withSubagent(rail, id)
    const waits = `The thread waits for your ${wanted}.`
    rail.emit(id, request)
    // The request itself is on screen next to the subagent.
    expect(screen.queryByText(waits)).not.toBeInTheDocument()
    await wide(rail)
    expect(screen.getByText(waits)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: card })).not.toBeInTheDocument()

    await rail.user.click(screen.getByRole('button', { name: 'Go to thread' }))
    expect(screen.getByRole('region', { name: card })).toBeInTheDocument()
    expect(screen.queryByText(waits)).not.toBeInTheDocument()
    await wide(rail)
    rail.emit(id, { type: 'request.resolved', requestId: 'r' })
    expect(screen.queryByText(waits)).not.toBeInTheDocument()
  })

  it('reads no messages of a hidden thread to a screen reader', async () => {
    const rail = await setupRail('/tmp/one', memoryStore(), { view: { announceMessages: true } })
    const status = () => screen.getByRole('status', { name: 'Chat status' })
    const id = await rail.send('Work')
    const side = await enter(rail, '/side Why?')
    const say = (chatId: string, text: string): void => {
      rail.emit(chatId, { type: 'text', text })
      rail.emit(chatId, { type: 'tool', name: 'Read', target: 'a.ts' })
    }
    say(id, 'Beside.')
    expect(status()).toHaveTextContent('Beside.')
    await wide(rail)
    say(id, 'Hidden parent.')
    say(side, 'Visible side.')
    expect(status()).toHaveTextContent('Side chat: Visible side.')
    expect(status()).not.toHaveTextContent('Hidden parent.')
    // A request of the hidden thread is still read, with the name of that thread.
    rail.emit(id, { type: 'permission', requestId: 'p', tool: 'Bash', detail: 'ls' })
    expect(status()).toHaveTextContent('Work: Approval needed.')

    await rail.user.click(screen.getByRole('button', { name: 'Open beside' }))
    await withSubagent(rail, id)
    say(side, 'Hidden side.')
    say(id, 'Visible parent.')
    expect(status()).toHaveTextContent('Visible parent.')
    expect(status()).not.toHaveTextContent('Hidden side.')
  })

  it('offers to go on after a usage limit', async () => {
    const rail = await setupRail()
    const id = await rail.send('Work')
    const resetsAt = Math.round(Date.now() / 1000) + 3600
    rail.emit(id, { type: 'session.ended', reason: 'error', error: 'Limit', usagePause: { resetsAt } })
    const limit = within(screen.getByRole('region', { name: 'Usage limit' }))
    await rail.user.click(limit.getByRole('button', { name: 'Resume at reset' }))
    expect(limit.getByRole('button', { name: 'Do not resume at reset' })).toBeInTheDocument()
    await rail.user.click(limit.getByRole('button', { name: 'Snooze until reset' }))
    expect(section('Snoozed').getByText('Work')).toBeInTheDocument()
    await rail.user.click(limit.getByRole('button', { name: 'Resume' }))
    expect(rail.api.send).toHaveBeenCalledTimes(2)
    expect(section('Working').getByText('Work')).toBeInTheDocument()
  })

  it('offers only Send again for a message that the agent may have got, also at a usage limit', async () => {
    const rail = await setupRail()
    const id = await rail.send('Work')
    const resetsAt = Math.round(Date.now() / 1000) + 3600
    rail.emit(id, { type: 'session.ended', reason: 'error', error: 'Limit', usagePause: { resetsAt } })
    rail.api.send.mockResolvedValueOnce({ ok: false, error: 'Host process exited', unknown: true })
    await rail.send('Go on')
    expect(await screen.findByRole('button', { name: 'Send again' })).toBeInTheDocument()
    const limit = within(screen.getByRole('region', { name: 'Usage limit' }))
    expect(limit.getAllByRole('button').map((button) => button.textContent)).toEqual(['Snooze until reset'])
  })

  it('says in the snooze menu that the thread still resumes at the reset, and turns that off there', async () => {
    const rail = await setupRail('/tmp/one', memoryStore(), { preferences: { onLimit: 'resume' } })
    const id = await rail.send('Work')
    const resetsAt = Math.round(Date.now() / 1000) + 3600
    rail.emit(id, { type: 'session.ended', reason: 'error', error: 'Limit', usagePause: { resetsAt } })
    await act(rail, 'Work', 'Snooze…')
    const menu = within(list().getByRole('group', { name: 'Snooze' }))
    expect(menu.getByText(/still resumes when its usage limit resets/)).toBeInTheDocument()

    await rail.user.click(menu.getByRole('button', { name: 'Do not resume at reset' }))
    expect(menu.queryByText(/still resumes/)).not.toBeInTheDocument()
    const limit = within(screen.getByRole('region', { name: 'Usage limit' }))
    expect(limit.getByRole('button', { name: 'Resume at reset' })).toBeInTheDocument()
    // The menu stays open, so the thread can be snoozed next.
    await rail.user.click(menu.getByRole('button', { name: 'Until tomorrow' }))
    expect(section('Snoozed').getByText('Work')).toBeInTheDocument()
  })

  it('offers to resume at the reset only while the provider that hit the limit is chosen', async () => {
    const vendor = (provider: 'claude' | 'codex') => ({
      provider,
      available: true,
      capabilities: { ...EMPTY_CAPABILITIES, permissionModes: ['supervised' as const], resume: true },
      login: { provider, state: 'ready' as const, hint: null }
    })
    const rail = await setupRail('/tmp/one', memoryStore(), {
      options: async () => [vendor('claude'), vendor('codex')],
      preferences: { lastChoice: { provider: 'claude' } }
    })
    const pick = async (provider: string) => {
      await rail.user.click(screen.getByRole('combobox', { name: 'Provider' }))
      await rail.user.click(screen.getByRole('option', { name: provider }))
    }
    const id = await rail.send('Work')
    const resetsAt = Math.round(Date.now() / 1000) + 3600
    rail.emit(id, { type: 'session.ended', reason: 'error', error: 'Limit', usagePause: { resetsAt } })
    const limit = within(screen.getByRole('region', { name: 'Usage limit' }))
    expect(limit.getByRole('button', { name: 'Resume at reset' })).toBeInTheDocument()

    await pick('Codex')
    expect(limit.queryByRole('button', { name: 'Resume at reset' })).not.toBeInTheDocument()
    expect(limit.getByRole('button', { name: 'Snooze until reset' })).toBeInTheDocument()

    await pick('Claude')
    expect(limit.getByRole('button', { name: 'Resume at reset' })).toBeInTheDocument()
  })
})
