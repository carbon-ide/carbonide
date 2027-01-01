import { describe, expect, it, vi } from 'vitest'
import { EMPTY_CAPABILITIES } from '../../shared/adapters'
import { isAgentAdded, whenAdded } from './added'
import { createSessionHost } from './session'
import type { AgentAdapter } from './types'

function claude() {
  return {
    provider: 'claude' as const,
    capabilities: () => ({ ...EMPTY_CAPABILITIES, permissionModes: ['supervised' as const] }),
    login: vi.fn(async () => ({ provider: 'claude' as const, state: 'ready' as const, hint: null })),
    prepare: vi.fn(async () => undefined),
    start: vi.fn<AgentAdapter['start']>(),
    resume: vi.fn<AgentAdapter['resume']>()
  }
}

describe('whenAdded', () => {
  it('finds the packages when Carbonide runs from the code', () => {
    expect([isAgentAdded('claude'), isAgentAdded('cursor')]).toEqual([true, true])
  })

  it('reports a missing package as not added, and starts nothing', async () => {
    const adapter = claude()
    const host = createSessionHost({ adapters: [whenAdded(adapter, 'claude', () => false)] })
    expect(await host.describe('claude', { refresh: true })).toEqual({
      provider: 'claude',
      available: false,
      capabilities: EMPTY_CAPABILITIES,
      login: { provider: 'claude', state: 'not-added', hint: 'Not added to Carbonide yet.' }
    })
    expect(
      await host.start({ provider: 'claude', cwd: process.cwd(), prompt: 'Go', permissionMode: 'supervised' })
    ).toEqual({ ok: false, error: 'Claude is not added to Carbonide yet.' })
    expect(adapter.login).not.toHaveBeenCalled()
    expect(adapter.prepare).not.toHaveBeenCalled()
    expect(adapter.start).not.toHaveBeenCalled()
  })

  it('uses the adapter as soon as the package is there', async () => {
    let added = false
    const host = createSessionHost({ adapters: [whenAdded(claude(), 'claude', () => added)] })
    expect((await host.describe('claude')).available).toBe(false)
    added = true
    expect(await host.describe('claude')).toMatchObject({ available: true, login: { state: 'ready' } })
  })
})
