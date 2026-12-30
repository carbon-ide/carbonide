import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import type { AgentRunSnapshot } from '../../../shared/ipc'
import type { RunControls } from '../runRules'
import { newThread } from '../threads/model'
import { ChangesPanel } from './ChangesPanel'

const ROOT = '/work/app'

function runOf(id: string, fields: Partial<AgentRunSnapshot> = {}): AgentRunSnapshot {
  return {
    id,
    projectRoot: ROOT,
    canonicalRoot: ROOT,
    cwd: `/copies/${id}`,
    isolation: 'worktree',
    warning: null,
    status: 'review',
    changed: ['app/page.tsx'],
    changes: [{ path: 'app/page.tsx', kind: 'edited', lines: { added: 2, removed: 1 } }],
    settled: null,
    copyLeft: false,
    backups: [],
    projectMissing: false,
    ...fields
  }
}

const TWO_FILES: AgentRunSnapshot['changes'] = [
  { path: 'app/page.tsx', kind: 'edited', lines: { added: 2, removed: 1 } },
  { path: 'old.ts', kind: 'deleted', lines: { added: 0, removed: 9 } }
]

function setup(runs: AgentRunSnapshot[], fields: Partial<RunControls> = {}) {
  const review: RunControls = {
    runs,
    busyRunIds: [],
    errors: {},
    canAccept: true,
    onAction: vi.fn(),
    onHideError: vi.fn(),
    ...fields
  }
  const onOpen = vi.fn()
  const threads = [
    newThread({ now: 1, title: 'A side question', runId: 'run-1', parentId: 'parent' }),
    newThread({ now: 1, title: 'Full greeting', runId: 'run-1' })
  ]
  const panel = (next: Partial<RunControls>, focusToken = 0) => (
    <ChangesPanel root={ROOT} threads={threads} review={{ ...review, ...next }} visible focusToken={focusToken} onOpen={onOpen} />
  )
  const { rerender } = render(panel({}))
  return {
    review,
    onOpen,
    user: userEvent.setup(),
    show: (next: Partial<RunControls>, focusToken?: number) => act(async () => rerender(panel(next, focusToken)))
  }
}

const group = (name: string) => within(screen.getByRole('region', { name }))
const rows = (name: string) =>
  group(name)
    .getAllByRole('treeitem')
    .map((row) => row.textContent)

it('lists the files by thread with their line counts, and opens one in the version of its run', async () => {
  const { onOpen, user } = setup([runOf('run-1', { changes: TWO_FILES }), runOf('run-2-without-thread')])
  expect(rows('Full greeting')).toEqual(['page.tsx app+2 -1', 'old.tsdeleted'])
  expect(rows('Run run-2-wi')).toEqual(['page.tsx app+2 -1'])
  act(() => group('Full greeting').getAllByRole('treeitem')[0]!.focus())
  await user.keyboard('{ArrowDown}{Enter}')
  await user.click(group('Run run-2-wi').getByRole('treeitem'))
  expect(onOpen.mock.calls).toEqual([
    ['old.ts', 'run-1'],
    ['app/page.tsx', 'run-2-without-thread']
  ])
})

it('says in one line that nothing waits, and leaves out runs that are not to review', () => {
  setup([
    runOf('running', { status: 'running' }),
    runOf('settled', { settled: 'accepted' }),
    runOf('elsewhere', { projectRoot: '/other', canonicalRoot: '/other' }),
    runOf('nothing', { changes: [] })
  ])
  expect(screen.getByRole('region', { name: 'Changes to review' })).toHaveTextContent(/^No changes wait for your review\.$/)
})

it('accepts and discards the whole run, and says how many files that is', async () => {
  const run = runOf('run-1', { changes: TWO_FILES })
  const { review, show, user } = setup([run])
  const accept = screen.getByRole('button', { name: 'Accept all 2 files of Full greeting' })
  const discard = screen.getByRole('button', { name: 'Discard all 2 files of Full greeting' })
  expect(accept).toHaveTextContent(/^Accept all 2$/)
  await user.click(accept)
  await user.click(discard)
  expect(vi.mocked(review.onAction).mock.calls).toEqual([
    [run, 'accept'],
    [run, 'discard']
  ])
  await show({ busyRunIds: ['run-1'] })
  expect(accept).toBeDisabled()
  expect(discard).toBeDisabled()
  await show({ errors: { 'run-1': { text: 'The project changed.' } } })
  expect(screen.getByText('The project changed.')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Hide error' }))
  expect(review.onHideError).toHaveBeenCalledExactlyOnceWith('run-1')
})

it('offers no Accept where the review in chat does not', () => {
  setup([runOf('run-1', { acceptUnreadable: true, warning: 'A file could not be copied.' })])
  expect(screen.queryByRole('button', { name: /^Accept/ })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Discard the file of Full greeting' })).toBeEnabled()
  expect(screen.getByText('A file could not be copied.')).toBeInTheDocument()
  expect(screen.getByText(/This run cannot be accepted/)).toBeInTheDocument()
})

it('keeps the keyboard when the run with the focus is gone, and takes the focus when it is asked to', async () => {
  const other = runOf('run-2')
  const { show } = setup([runOf('run-1'), other])
  act(() => screen.getByRole('button', { name: 'Accept the file of Full greeting' }).focus())
  await show({ runs: [other] })
  const panel = screen.getByRole('region', { name: 'Changes to review' })
  expect(panel).toHaveFocus()
  await show({ runs: [other] }, 1)
  expect(screen.getByRole('treeitem')).toHaveFocus()
  await show({ runs: [] }, 2)
  expect(panel).toHaveFocus()
})
