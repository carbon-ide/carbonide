import { isVendorProvider, type VendorProvider } from '../shared/adapters'
import type { AgentOfferResult, AgentResult, AgentState } from '../shared/agents'
import { IPC_CHANNELS } from '../shared/ipc'
import { AGENT_TERMS, type Agents } from './agents'
import type { HostRuntime } from './host'
import { answerWindow, type GetWindow } from './terminal-ipc'

/** Answers only the page of the window itself. It can name one of the three agents, but no package and no address. */
export function registerAgentsIpc({
  agents,
  host,
  getWindow,
  openExternal
}: {
  agents: Pick<Agents, 'list' | 'offer' | 'add' | 'cancel' | 'remove'>
  host: Pick<HostRuntime, 'signIn' | 'cancelSignIn'>
  getWindow: GetWindow
  openExternal: (url: string) => Promise<void>
}): void {
  const handle = answerWindow(getWindow)
  const refused = { ok: false, error: 'That is not an agent that Carbonide can add.' } as const
  const forAgent = <T>(channel: string, otherwise: T, work: (provider: VendorProvider, more: unknown) => T | Promise<T>): void =>
    handle<T>(channel, otherwise, (provider, more) => (isVendorProvider(provider) ? work(provider, more) : otherwise))

  handle<AgentState[]>(IPC_CHANNELS.agentsList, [], () => agents.list())
  forAgent<AgentOfferResult>(IPC_CHANNELS.agentsOffer, refused, (provider) => agents.offer(provider))
  forAgent<AgentResult>(IPC_CHANNELS.agentsAdd, refused, (provider, useOwn) => agents.add(provider, useOwn === true))
  forAgent<void>(IPC_CHANNELS.agentsCancel, undefined, (provider) => agents.cancel(provider))
  forAgent<AgentResult>(IPC_CHANNELS.agentsRemove, refused, (provider) => agents.remove(provider))
  forAgent<AgentResult>(IPC_CHANNELS.agentsSignIn, refused, (provider) => host.signIn(provider))
  forAgent<void>(IPC_CHANNELS.agentsCancelSignIn, undefined, (provider) => host.cancelSignIn(provider))
  forAgent<void>(IPC_CHANNELS.agentsTerms, undefined, (provider) => openExternal(AGENT_TERMS[provider]))
}
