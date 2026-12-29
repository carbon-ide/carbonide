import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { AgentRunSnapshot } from '../../shared/ipc'
import { RunReview } from './RunReview'

const RUN: AgentRunSnapshot = {
  id: 'run-1',
  projectRoot: '/tmp/one',
  cwd: '/runs/run-1',
  isolation: 'worktree',
  warning: null,
  status: 'review',
  changed: ['lib/greet.ts'],
  changes: [{ path: 'lib/greet.ts', kind: 'edited', lines: { added: 2, removed: 1 } }],
  canonicalRoot: '/tmp/one',
  settled: null,
  copyLeft: false,
  backups: [],
  projectMissing: false
}

function show(run: Partial<AgentRunSnapshot> = {}, canAccept = true) {
  const onAction = vi.fn()
  const onReview = vi.fn()
  const onShowOnMap = vi.fn()
  const { container } = render(
    <RunReview
      run={{ ...RUN, ...run }}
      busy={false}
      error={undefined}
      question={undefined}
      canAccept={canAccept}
      onHideError={() => undefined}
      onAction={onAction}
      onReview={onReview}
      onShowOnMap={onShowOnMap}
    />
  )
  return { container, onAction, onReview, onShowOnMap, user: userEvent.setup() }
}

const head = (container: HTMLElement): string | null | undefined =>
  container.querySelector('.product-shell__run-head')?.textContent
const files = (): Array<string | null> => screen.getAllByRole('listitem').map((row) => row.textContent)

describe('RunReview', () => {
  it('names the one file, and shows its line counts once', () => {
    const { container } = show()
    expect(head(container)).toBe('1 file to review+2 -1')
    expect(files()).toEqual(['edited lib/greet.ts'])
  })

  it('counts the lines of each file and of all files', () => {
    const { container } = show({
      changes: [
        ...RUN.changes,
        { path: 'app/page.tsx', kind: 'added', lines: { added: 10, removed: 0 } },
        // An image has no lines.
        { path: 'logo.png', kind: 'deleted' }
      ]
    })
    expect(head(container)).toBe('3 files to review+12 -1')
    expect(files()).toEqual(['edited lib/greet.ts+2 -1', 'added app/page.tsx+10 -0', 'deleted logo.png'])
  })

  it('has Show on map first, and Accept last', async () => {
    const { user, onAction, onReview, onShowOnMap } = show()
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Open changes',
      'Show on map',
      'Discard',
      'Accept'
    ])
    await user.click(screen.getByRole('button', { name: 'Show on map' }))
    expect(onShowOnMap).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Open changes' }))
    expect(onReview).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    await user.click(screen.getByRole('button', { name: 'Accept' }))
    expect(onAction.mock.calls.map(([action]) => action)).toEqual(['discard', 'accept'])
  })

  it('folds away where the run works, but not when something about it needs attention', () => {
    show()
    const about = screen.getByText('About this run').closest('details')!
    expect(about).not.toHaveAttribute('open')
    expect(within(about).getByText('Isolated copy: /runs/run-1')).toBeInTheDocument()
  })

  it.each([
    { name: 'a warning', run: { warning: 'This folder is not a git repository.' }, canAccept: true },
    { name: 'a missing project', run: { projectMissing: true }, canAccept: true },
    { name: 'no open project', run: {}, canAccept: false },
    { name: 'a finished run', run: { settled: 'accepted' as const, copyLeft: true }, canAccept: true }
  ])('shows where the run works with $name', ({ run, canAccept }) => {
    show(run, canAccept)
    expect(screen.queryByText('About this run')).not.toBeInTheDocument()
    expect(screen.getByText('Isolated copy: /runs/run-1')).toBeInTheDocument()
  })

  it('does not call changes ready while the agent still works', () => {
    const { container } = show({ status: 'running' })
    expect(head(container)).toBe('1 file changed so far+2 -1')
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
  })
})
