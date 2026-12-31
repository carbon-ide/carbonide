import { act } from '@testing-library/react'
import { vi } from 'vitest'
import { VENDOR_PROVIDERS, type VendorProvider } from '../../shared/adapters'
import type { AgentOffer, AgentResult, AgentState, AgentsApi } from '../../shared/agents'

export function agentState(provider: VendorProvider, fields: Partial<AgentState> = {}): AgentState {
  return {
    provider,
    state: 'missing',
    source: null,
    version: null,
    program: null,
    offered: '2.0.0',
    work: null,
    error: null,
    ...fields
  }
}

export const ADDED = { state: 'ready', source: 'added', version: '2.0.0' } as const

export const OFFER: AgentOffer = {
  from: 'registry.npmjs.org',
  packages: ['@test/sdk@2.0.0'],
  bytes: 83_000_000,
  own: null,
  terms: 'https://vendor.test/terms'
}

/** The agents of the main process. Without states, every agent is there. */
export function stubAgentsApi(initial: Partial<Record<VendorProvider, Partial<AgentState>>> = {}) {
  let states = VENDOR_PROVIDERS.map((provider) => agentState(provider, initial[provider] ?? ADDED))
  const listeners = new Set<(states: AgentState[]) => void>()
  const done = async (): Promise<AgentResult> => ({ ok: true })
  const api = {
    list: vi.fn<AgentsApi['list']>(async () => states),
    offer: vi.fn<AgentsApi['offer']>(async () => ({ ok: true, offer: OFFER })),
    add: vi.fn<AgentsApi['add']>(done),
    cancel: vi.fn<AgentsApi['cancel']>(async () => undefined),
    remove: vi.fn<AgentsApi['remove']>(done),
    signIn: vi.fn<AgentsApi['signIn']>(done),
    cancelSignIn: vi.fn<AgentsApi['cancelSignIn']>(async () => undefined),
    openTerms: vi.fn<AgentsApi['openTerms']>(async () => undefined),
    onUpdated: vi.fn<AgentsApi['onUpdated']>((listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    })
  }
  const publish = (provider: VendorProvider, fields: Partial<AgentState>): void =>
    act(() => {
      states = states.map((state) => (state.provider === provider ? { ...state, ...fields } : state))
      listeners.forEach((listener) => listener(states))
    })
  return { api, publish }
}
