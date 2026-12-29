import { createEvent, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentRunSnapshot } from '../../../shared/ipc'
import type { Thread } from '../../../shared/threads'
import { newThread } from './model'
import { memoryStore, setupRail, type RailOptions } from './rail.fixture'
import { dayText } from './stateLine'

const NOON = new Date(2026, 11, 16, 12).getTime()
const DAY = 24 * 60 * 60 * 1000

const list = () => within(screen.getByRole('navigation', { name: 'Threads' }))
const group = (name: string) => within(list().getByRole('region', { name }))

/** The title and the state of each thread of a group. */
const rows = (name: string) =>
  [...list().getByRole('region', { name }).querySelectorAll('.thread-list__open')].map((row) =>
    [...row.querySelectorAll('.thread-list__title, .thread-list__state')].map((part) => part.textContent)
  )

const run = (id: string, files: string[]): AgentRunSnapshot => ({
  id,
  projectRoot: '/tmp/one',
  cwd: `/runs/${id}`,
  isolation: 'worktree',
  warning: null,
  status: 'review',
  changed: files,
  changes: files.map((path) => ({ kind: 'edited', path })),
  canonicalRoot: '/tmp/one',
  settled: null,
  copyLeft: false,
  backups: [],
  projectMissing: false
})

/** A thread with a finished turn. */
const used = (title: string, fields: Partial<Thread> = {}): Thread =>
  newThread({ id: title.replaceAll(' ', '-'), now: NOON, title, items: [{ kind: 'user', text: title }], ...fields })

/** Opens a project whose saved threads are these. */
async function withThreads(threads: Thread[], options: RailOptions = {}) {
  vi.spyOn(Date, 'now').mockReturnValue(NOON)
  const saved = { '/tmp/one': { version: 1 as const, openThreadId: threads[0]?.id ?? null, threads } }
  return setupRail('/tmp/one', memoryStore(saved), options)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the thread list', () => {
  it('groups the threads and says in one line how each one is', async () => {
    const rail = await withThreads(
      [
        used('full greeting', { pinned: 0, runId: 'a' }),
        used('blog dates'),
        used('faster home page'),
        used('about page copy', { activeAt: NOON - DAY, review: { result: 'accepted', at: NOON - DAY } }),
        used('new blog layout', { activeAt: NOON - 2 * DAY, review: { result: 'discarded', at: NOON - 2 * DAY } }),
        used('old question', { activeAt: NOON - 3 * DAY, settledAt: NOON }),
        used('dark theme', { snoozedUntil: new Date(2026, 11, 17, 9).getTime() }),
        used('put away', { archivedAt: NOON })
      ],
      { runs: [run('a', ['lib/greet.ts'])] }
    )
    for (const title of ['blog dates', 'faster home page']) {
      await rail.user.click(list().getByRole('button', { name: new RegExp(`^${title}`) }))
      await rail.send('Go on')
    }
    rail.emit('blog-dates', { type: 'permission', requestId: 'p', tool: 'Bash', detail: 'npm install date-fns' })
    rail.emit('faster-home-page', { type: 'tool', callId: 't', name: 'Bash', target: 'npm test' })

    const groups = list().getAllByRole('region').map((region) => region.getAttribute('aria-label'))
    expect(groups).toEqual(['Pinned', 'Working', 'Done', 'Snoozed', 'Archived'])
    expect(rows('Pinned')).toEqual([['full greeting', '1 file to review']])
    expect(rows('Working')).toEqual(
      expect.arrayContaining([
        ['blog dates', 'Needs your answer'],
        ['faster home page', 'Running npm test']
      ])
    )
    expect(rows('Done')).toEqual([
      ['about page copy', 'Accepted yesterday'],
      ['new blog layout', 'Discarded Monday'],
      ['old question', 'Finished Sunday']
    ])
    expect(rows('Snoozed')).toEqual([['dark theme', expect.stringMatching(/^Back tomorrow at 0?9:00/)]])
    // The archive stays closed until it is wanted.
    expect(group('Archived').getByRole('button')).toHaveAttribute('aria-expanded', 'false')
  })

  it('has a sign for each thread in the color of its state', async () => {
    const rail = await withThreads([used('asks'), used('works'), used('review', { runId: 'a' })], {
      runs: [run('a', ['a.ts', 'b.ts'])]
    })
    for (const title of ['works', 'asks']) {
      await rail.user.click(list().getByRole('button', { name: new RegExp(`^${title}`) }))
      await rail.send('Go on')
    }
    rail.emit('asks', { type: 'question', requestId: 'q', prompt: 'Which?' })
    const dot = (title: string) =>
      list().getByRole('button', { name: new RegExp(`^${title}`) }).querySelector('.thread-dot')?.className
    expect(dot('asks')).toContain('thread-dot--needs-you')
    expect(dot('works')).toContain('thread-dot--working')
    expect(dot('review')).toContain('thread-dot--needs-you')
    expect(group('Done').getByText('2 files to review')).toBeInTheDocument()
  })

  it('opens a tab for a chosen thread, and shows its conversation', async () => {
    const rail = await withThreads([used('first'), used('second')])
    const tabs = () =>
      within(screen.getByRole('tablist', { name: 'Open threads' }))
        .getAllByRole('tab')
        .map((tab) => tab.textContent)
    expect(tabs()).toEqual(['first'])
    await rail.user.click(list().getByRole('button', { name: /^second/ }))
    expect(tabs()).toEqual(['first', 'second'])
    expect(list().getByRole('button', { name: /^second/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('log', { name: 'Conversation' })).toHaveTextContent('second')
  })

  it('keeps child threads under their parent, which counts as working while one of them does', async () => {
    const rail = await withThreads([used('other'), used('parent')])
    rail.publish({
      chatId: 'parent',
      event: {
        type: 'chat.delegated',
        child: { chatId: 'child', title: 'Write tests', prompt: 'Test it', permissionMode: 'supervised', provider: 'codex' }
      }
    })
    const children = () => within(group('Working').getByRole('list', { name: 'Threads of parent' }))
    expect(rows('Working')).toEqual([
      ['parent', 'Child thread is working'],
      ['Write tests', 'Working']
    ])
    rail.emit('child', { type: 'permission', requestId: 'p', tool: 'Run', detail: 'npm test' })
    expect(rows('Working')).toEqual([
      ['parent', 'Child thread needs your answer'],
      ['Write tests', 'Needs your answer']
    ])

    await rail.user.click(children().getByRole('button', { name: /^Write tests/ }))
    expect(screen.getByRole('tab', { selected: true, name: /^parent/ })).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Child thread' })).getByRole('log')).toBeInTheDocument()

    rail.emit('child', { type: 'session.ended', reason: 'completed' })
    // It is still there after its work.
    expect(rows('Done')).toEqual(
      expect.arrayContaining([
        ['parent', 'Finished today'],
        ['Write tests', 'Finished today']
      ])
    )
  })

  it('gives files that are dropped on a child thread to the child, not to its parent', async () => {
    const rail = await withThreads([used('parent')])
    rail.publish({
      chatId: 'parent',
      event: {
        type: 'chat.delegated',
        child: { chatId: 'child', title: 'Write tests', prompt: 'Test it', permissionMode: 'supervised', provider: 'codex' }
      }
    })
    const row = list().getByRole('button', { name: /^Write tests/ })
    const event = createEvent.drop(row)
    const dataTransfer = { files: [new File([''], 'shot.png')], types: ['Files'], getData: () => '' }
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
    fireEvent(row, event)
    const child = within(await screen.findByRole('region', { name: 'Child thread' }))
    expect(within(await child.findByRole('list', { name: 'Attached' })).getByText('shot.png')).toBeInTheDocument()
    expect(screen.getAllByRole('list', { name: 'Attached' })).toHaveLength(1)
  })

  it('says what became of a run only until the thread goes on', async () => {
    const store = memoryStore({
      '/tmp/one': {
        version: 1,
        openThreadId: 'work',
        threads: [used('work', { runId: 'a', review: { result: 'accepted', at: NOON } })]
      }
    })
    vi.spyOn(Date, 'now').mockReturnValue(NOON)
    const rail = await setupRail('/tmp/one', store)
    expect(rows('Done')).toEqual([['work', 'Accepted today']])
    await rail.send('More')
    rail.publish({ chatId: 'work', event: { type: 'chat.started', runId: 'b', provider: 'claude', branch: null } })
    rail.emit('work', { type: 'session.ended', reason: 'completed' })
    expect(rows('Done')).toEqual([['work', 'Finished today']])
  })
})

describe('the name of a day', () => {
  it.each([
    [0, 'today'],
    [-1, 'yesterday'],
    [1, 'tomorrow'],
    [-2, 'Monday'],
    [6, 'Tuesday'],
    [-7, '9 December'],
    [30, '15 January 2027']
  ])('is short for a day near now (%i)', (days, text) => {
    const day = new Date(2026, 11, 16 + days, 1).getTime()
    expect(dayText(day, NOON)).toBe(text)
  })
})
