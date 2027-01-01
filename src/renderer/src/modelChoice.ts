import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  isVendorProvider,
  type AdapterDescriptor,
  type AdapterModel,
  type AdapterProvider,
  type AdapterUsageWindow
} from '../../shared/adapters'
import {
  PROVIDER_LABELS,
  allowsChat,
  type ChatAgent,
  type ChatApi,
  type CustomModel,
  type ModelChoice
} from '../../shared/chat'
import type { AgentsApi, AgentState } from '../../shared/agents'
import { WINDOW_KEY_LABELS } from '../../shared/keys'
import type { ChatPreferences } from '../../shared/threads'
import { useAgentStates } from './agentStates'
import type { Chat, PickChoice } from './chat'

export function providerLabel(provider: AdapterProvider): string {
  return PROVIDER_LABELS[provider]
}

export function sameChoice(left: ModelChoice | null | undefined, right: ModelChoice | null | undefined): boolean {
  return (
    !!left &&
    !!right &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.effort === right.effort &&
    left.serviceTier === right.serviceTier
  )
}

/** The vendors that can take a message. One that allows only Auto or Full access is left out. */
export function readyVendors(adapters: AdapterDescriptor[]): AdapterDescriptor[] {
  return adapters.filter(
    ({ provider, available, login, capabilities }) =>
      isVendorProvider(provider) && available && login?.state === 'ready' && allowsChat(capabilities)
  )
}

export function readyAgents(adapters: AdapterDescriptor[]): ChatAgent[] {
  return readyVendors(adapters).map(({ provider, capabilities }) => ({
    provider,
    label: providerLabel(provider),
    permissionModes: capabilities.permissionModes,
    resume: capabilities.resume,
    goals: capabilities.goals === true
  }))
}

/** The models that the vendor lists, then the ones that the user added. */
export function modelsOf(adapter: AdapterDescriptor, customModels: CustomModel[] = []): AdapterModel[] {
  const { models, customModels: takesCustom } = adapter.capabilities
  const added = customModels.filter(
    ({ provider, id }) => takesCustom && provider === adapter.provider && !models.some((model) => model.id === id)
  )
  return [...models, ...added.map(({ id, label }) => ({ id, label }))]
}

/**
 * Drops what the vendor does not offer now. Without a model, the vendor's own configuration decides about all of it.
 * Without a list of models, the vendor checks the choice itself.
 */
export function fitChoice(choice: ModelChoice, adapter: AdapterDescriptor, customModels?: CustomModel[]): ModelChoice {
  const models = modelsOf(adapter, customModels)
  if (models.length === 0) {
    return choice
  }
  const model = models.find(({ id }) => id === choice.model)
  if (!model) {
    return { provider: adapter.provider }
  }
  const effort = model.efforts?.find((level) => level === choice.effort) ?? model.defaultEffort
  const tier = model.serviceTiers?.find(({ id }) => id === choice.serviceTier)
  return {
    provider: adapter.provider,
    model: model.id,
    ...(effort ? { effort } : {}),
    ...(tier ? { serviceTier: tier.id } : {})
  }
}

/** Null when no vendor can take the next message. A thread never moves to another vendor unless the user picks one. */
export function usableChoice(
  adapters: AdapterDescriptor[],
  wanted: ModelChoice | null,
  started: boolean,
  customModels?: CustomModel[]
): ModelChoice | null {
  const ready = readyVendors(adapters)
  const same = ready.find(({ provider }) => provider === wanted?.provider)
  if (same && wanted) {
    return fitChoice(wanted, same, customModels)
  }
  const first = started && wanted ? undefined : ready[0]
  return first ? { provider: first.provider } : null
}

/**
 * One level up or down. Null at the end, and when the current level is not known: Claude does not report what its
 * default resolves to, so a step from there could go the wrong way.
 */
export function stepEffort(choice: ModelChoice, model: AdapterModel | undefined, step: 1 | -1): ModelChoice | null {
  const efforts = model?.efforts ?? []
  const current = choice.effort ?? model?.defaultEffort
  const index = efforts.findIndex((level) => level === current)
  const effort = index >= 0 ? efforts[index + step] : undefined
  return effort ? { ...choice, effort } : null
}

/** Editing keys, the command palette, the search in the chat, the terminal, and the keys that send a message. */
const RESERVED = new Set(['A', 'C', 'F', 'K', 'V', 'X', 'Y', 'Z', '`', 'Enter'])

function isReserved(key: string, shift: boolean): boolean {
  return RESERVED.has(key) || Object.hasOwn(WINDOW_KEY_LABELS, shift ? `Mod+Shift+${key}` : `Mod+${key}`)
}

/** A shortcut that was saved before the window took its keys. It does nothing any more. */
export function isTakenShortcut(shortcut: string): boolean {
  const parts = shortcut.split('+')
  return !parts.includes('Alt') && isReserved(parts.at(-1) ?? '', parts.includes('Shift'))
}

type KeyPress = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>

/** The name of a key combination, or null when it cannot be a shortcut. */
export function shortcutOf(event: KeyPress): string | null {
  const { ctrlKey, metaKey, altKey, shiftKey } = event
  const key = event.key === ' ' ? 'Space' : event.key.length === 1 ? event.key.toUpperCase() : event.key
  if (['Control', 'Meta', 'Alt', 'AltGraph', 'Shift', 'Dead'].includes(key) || !(ctrlKey || metaKey || altKey)) {
    return null
  }
  // Alt with these arrows moves through the turns of a thread.
  if (altKey ? key === 'ArrowUp' || key === 'ArrowDown' : isReserved(key, shiftKey)) {
    return null
  }
  return [ctrlKey && 'Ctrl', metaKey && 'Cmd', altKey && 'Alt', shiftKey && 'Shift', key].filter(Boolean).join('+')
}

export type ModelChoices = {
  /** Adds an agent that is not on this computer yet. */
  agents?: AgentsApi
  agentStates: AgentState[] | null
  /** Null until the vendors have answered. */
  adapters: AdapterDescriptor[] | null
  loading: boolean
  /** The vendors could not be asked, so the host checks the login when a message is sent. */
  failed: boolean
  refresh: () => void
  /** What the next message goes to. Null when none is ready, or while it is not known yet. */
  choice: ModelChoice | null
  /** No vendor can take the next message, so it cannot be sent. */
  blocked: boolean
  /** Changes the model of this thread and remembers it for new ones. */
  choose: (choice: ModelChoice) => void
  /** The other models that get the next message, each in a thread of its own. */
  extras: ModelChoice[]
  setExtras: (extras: ModelChoice[]) => void
  limits: AdapterUsageWindow[]
  preferences: ChatPreferences
  savePreferences: (change: (preferences: ChatPreferences) => ChatPreferences) => void
}

export function useModelChoices({
  api,
  agents,
  root,
  chat,
  preferences,
  savePreferences
}: Pick<ModelChoices, 'agents' | 'preferences' | 'savePreferences'> & {
  api: ChatApi | undefined
  root: string | null
  chat: Chat
}): ModelChoices {
  const [adapters, setAdapters] = useState<AdapterDescriptor[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [picked, setExtras] = useState<ModelChoice[]>([])
  const [limits, setLimits] = useState<{ key: string; windows: AdapterUsageWindow[] }>({ key: '', windows: [] })
  const asked = useRef(0)

  const refresh = useCallback(() => {
    if (!api) {
      return
    }
    asked.current += 1
    const turn = asked.current
    setLoading(true)
    void api
      .options()
      .catch(() => [])
      .then((listed) => {
        if (turn !== asked.current) {
          return
        }
        setLoading(false)
        // The host always names every vendor, so an empty list means that it did not answer.
        setFailed(listed.length === 0)
        if (listed.length > 0) {
          setAdapters(listed)
        }
      })
  }, [api])

  useEffect(() => {
    if (root) {
      refresh()
    }
  }, [refresh, root])

  // An agent can also be added or removed in the settings.
  const agentStates = useAgentStates(agents, () => {
    if (root) {
      refresh()
    }
  })

  // The other models were picked for the next message of one thread.
  useEffect(() => setExtras([]), [root, chat.activeId])

  const choiceFor: PickChoice = (thread, asked) => {
    const wanted =
      asked ??
      thread.choice ??
      (root ? preferences.projectChoices?.[root] : undefined) ??
      preferences.lastChoice ??
      null
    // A command can leave a note in a thread that has sent nothing yet.
    const started = thread.state.items.some(({ kind }) => kind === 'user')
    return adapters ? usableChoice(adapters, wanted, started, preferences.customModels) : wanted
  }
  // Queued messages are sent without the composer, also in a thread that the rail does not show.
  chat.pick.current = choiceFor
  const choice = choiceFor(chat)
  const extras = picked.filter(({ provider, model }) => provider !== choice?.provider || model !== choice.model)

  const provider = choice?.provider
  const model = choice?.model
  const idle = chat.state.status === 'idle'
  const reportsLimits =
    adapters?.find((adapter) => adapter.provider === provider)?.capabilities.usageLimits === true
  const key = `${provider}:${model ?? ''}`
  useEffect(() => {
    // Asked again after each turn, because the turn used some of the limit.
    if (!api || !root || !provider || !reportsLimits || !idle) {
      return
    }
    let current = true
    void api.limits({ provider, model }).then(
      (windows) => {
        if (current) {
          setLimits({ key, windows })
        }
      },
      () => undefined
    )
    return () => {
      current = false
    }
  }, [api, root, provider, model, key, reportsLimits, idle])

  const { choose: chooseForThread, follow } = chat
  const { customModels } = preferences
  // Before the paint, so the rail never shows the permission modes of another agent than the picked one.
  useLayoutEffect(() => {
    const models = readyVendors(adapters ?? []).flatMap((adapter) =>
      modelsOf(adapter, customModels).map(({ id, label }) => ({ provider: adapter.provider, model: id, label }))
    )
    follow({ provider: provider ?? null, agents: readyAgents(adapters ?? []), models })
  }, [adapters, customModels, follow, provider])

  const choose = useCallback(
    (next: ModelChoice) => {
      chooseForThread(next)
      savePreferences((saved) => ({ ...saved, lastChoice: next }))
    },
    [chooseForThread, savePreferences]
  )

  return {
    agents,
    agentStates,
    adapters,
    loading,
    failed,
    refresh,
    choice,
    blocked: adapters !== null && choice === null,
    choose,
    extras,
    setExtras,
    limits: limits.key === key ? limits.windows : [],
    preferences,
    savePreferences
  }
}
