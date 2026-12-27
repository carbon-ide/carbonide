import {
  PERMISSION_MODES,
  PERMISSION_MODE_LABELS,
  isWiderMode,
  type AdapterProvider,
  type PermissionDecision,
  type PermissionMode
} from '../../shared/adapters'
import type { ChatAgent, ModelChoice } from '../../shared/chat'
import type { Thread } from '../../shared/threads'
import type { ChatState } from './chatState'

export type ChatReply =
  | { decision: PermissionDecision; feedback?: string }
  | { answer: string; files?: string[] }

/** What the model picker knows about the next message. */
export type ChatTarget = {
  /** Null while no provider is picked, so the host decides. */
  provider: AdapterProvider | null
  /** The agents that can take a message. */
  agents: ChatAgent[]
  /** The models that a message can name for a child thread. */
  models?: DelegateModel[]
}

export type DelegateModel = { provider: AdapterProvider; model: string; label: string }

/** How the user writes a model in a message. */
export function mentionOf({ provider, model }: Pick<DelegateModel, 'provider' | 'model'>): string {
  return `@${provider}/${model}`
}

/** The models that a message names, in the order of the message. */
export function namedModels(text: string, models: DelegateModel[]): ModelChoice[] {
  return models
    .flatMap(({ provider, model }) => {
      const name = mentionOf({ provider, model }).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // A longer name can start with this one, but a sentence can also end after it.
      const at = text.search(new RegExp(`(?<![\\w@/.-])${name}(?![\\w/@[-]|[.:]\\w)`, 'i'))
      return at < 0 ? [] : [{ at, choice: { provider, model } }]
    })
    .sort((left, right) => left.at - right.at)
    .map(({ choice }) => choice)
}

/** The models that fit the name that the user is writing at the end of a message. */
export function suggestedModels(text: string, models: DelegateModel[]): DelegateModel[] {
  const typed = /(?:^|\s)(@\S*)$/.exec(text)?.[1]?.toLowerCase()
  if (typed === undefined) {
    return []
  }
  return models.filter((entry) => {
    const name = mentionOf(entry).toLowerCase()
    return name !== typed && (name.startsWith(typed) || `@${entry.model}`.toLowerCase().startsWith(typed))
  })
}

export const NO_TARGET: ChatTarget = { provider: null, agents: [] }

/** What the model picker needs to know about the open thread. */
export type Chat = {
  /** Null while no thread is open. */
  activeId: string | null
  state: ChatState
  /** The model that the user or the host picked for this thread. */
  choice: ModelChoice | null
  /** The choice that was last sent to each provider. */
  sent: NonNullable<Thread['sent']>
  choose: (choice: ModelChoice) => void
  /** Tells the threads which agent the picker chose, so the modes on screen belong to that agent. */
  follow: (target: ChatTarget) => void
}

/** The agent of a provider, or without a provider the one that the host named. Null while it is not known. */
export function agentFor(
  hostAgent: ChatAgent | null,
  agents: ChatAgent[],
  provider: AdapterProvider | null
): ChatAgent | null {
  if (!provider) {
    return hostAgent
  }
  const listed = agents.find((agent) => agent.provider === provider)
  return listed ?? (hostAgent?.provider === provider ? hostAgent : null)
}

/** Supervised while no agent is known, because the rail cannot show a mode then. */
export function effectiveMode(wanted: PermissionMode, agent: ChatAgent | null): PermissionMode | null {
  if (!agent) {
    return 'supervised'
  }
  if (agent.permissionModes.includes(wanted)) {
    return wanted
  }
  return agent.permissionModes.includes('supervised') ? 'supervised' : null
}

/** Only the modes that the agent enforces, and for a child thread only those that are not wider than `limit`. */
export function permissionModeOptions(
  agent: ChatAgent,
  limit: PermissionMode = 'full-access'
): Array<{ value: PermissionMode; label: string }> {
  return PERMISSION_MODES.filter(
    (mode) => agent.permissionModes.includes(mode) && !isWiderMode(mode, limit)
  ).map((mode) => ({
    value: mode,
    label: PERMISSION_MODE_LABELS[mode]
  }))
}

/** What the user must know before choosing a mode that the agent's own service can weaken. */
export function modeCaution(agent: ChatAgent, mode: PermissionMode | null): string | null {
  // The Cursor SDK does not report the team's setting, so the rail cannot know whether it applies.
  return agent.provider === 'cursor' && mode === 'auto'
    ? 'If your Cursor team turned Auto-review off, Auto can run everything without review or a prompt. Choose Supervised if you need to be asked.'
    : null
}

/** A text after the passages that it is about. */
export function quoted(citations: string[], text: string): string {
  const quotes = citations.map((citation) =>
    citation
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
  )
  return [...quotes, text].join('\n\n')
}
