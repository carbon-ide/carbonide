import { screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { isThread } from '../../shared/threads'
import { setupRail } from './threads/rail.fixture'

const WINDOWS = [{ label: '5 hours', usedPercent: 41.6, windowMinutes: 300, resetsAt: null }]

const rowTexts = (): Array<Array<string | null>> =>
  within(screen.getByRole('table', { name: 'Threads of this project' }))
    .getAllByRole('row')
    .slice(1)
    .map((row) => [...row.children].slice(0, 4).map((cell) => cell.textContent))

describe('the usage view', () => {
  it('shows what was reported for the thread and the other threads, also after a restart', async () => {
    const { user, store, send, emit, publish, close } = await setupRail()
    const chatId = await send('Build it')
    const agent = { provider: 'codex' as const, label: 'Codex', capabilities: { steer: true } }
    publish({ chatId, event: { type: 'chat.agent', ...agent } as never })
    emit(chatId, { type: 'session.started', provider: 'codex', cwd: '/tmp/one' })
    emit(chatId, { type: 'context-usage', usedTokens: 50_000, maxTokens: 200_000 })
    emit(chatId, { type: 'usage-limits', windows: WINDOWS })
    emit(chatId, { type: 'session.ended', reason: 'completed' })

    await user.click(screen.getByRole('button', { name: 'Usage' }))
    const dialog = within(screen.getByRole('dialog', { name: 'Usage' }))
    expect(dialog.getByText('Limits of Codex')).toBeInTheDocument()
    expect(dialog.getAllByText('50k of 200k tokens (25%)')).toHaveLength(2)
    expect(rowTexts()).toEqual([['Build it', 'Codex', '50k of 200k tokens (25%)', '5 hours: 42% used']])
    await user.click(dialog.getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    close()

    await setupRail('/tmp/one', store)
    await user.click(screen.getByRole('button', { name: 'New thread' }))
    await user.click(screen.getByRole('button', { name: 'Usage' }))
    // The new thread has reported nothing.
    expect(screen.getAllByText('Not reported')).toHaveLength(2)
    expect(rowTexts()).toHaveLength(1)
  })

  it('says so when nothing was reported', async () => {
    const { user } = await setupRail()
    await user.click(screen.getByRole('button', { name: 'Usage' }))
    expect(screen.getByText(/has reported its usage yet/)).toBeInTheDocument()
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('is checked when the threads are read', async () => {
    const { store, send, emit, close } = await setupRail()
    const chatId = await send('Build it')
    emit(chatId, { type: 'session.started', provider: 'claude', cwd: '/tmp/one' })
    emit(chatId, { type: 'context-usage', usedTokens: 1, maxTokens: 2 })
    close()
    const [saved] = (await store.load('/tmp/one')).store.threads
    expect(saved?.usage).toMatchObject({ provider: 'claude', context: { usedTokens: 1, maxTokens: 2 }, limits: null })
    expect(isThread(saved)).toBe(true)
    expect(isThread({ ...saved, usage: { ...saved?.usage, limits: [{ label: 5 }] } })).toBe(false)
  })
})
