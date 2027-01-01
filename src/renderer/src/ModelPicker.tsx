import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { AdapterProvider, AdapterUsageWindow, VendorProvider } from '../../shared/adapters'
import type { ModelChoice } from '../../shared/chat'
import type { ChatPreferences } from '../../shared/threads'
import { AgentDialog, MissingAgentRows } from './Agents'
import type { Chat } from './chat'
import {
  fitChoice,
  isTakenShortcut,
  modelsOf,
  providerLabel,
  readyVendors,
  sameChoice,
  shortcutOf,
  stepEffort,
  type ModelChoices
} from './modelChoice'
import { Button, Checkbox, Field, Select } from './ui'

/** The entry that leaves a setting to the vendor. */
const VENDOR_DEFAULT = ''

/** Names the entry that sends no model. The Cursor SDK reads no model from a configuration and takes its automatic one. */
export function ownSettingLabel(provider: AdapterProvider): string {
  return provider === 'cursor' ? 'Automatic' : `Set in ${providerLabel(provider)}`
}

function choiceLabel({ provider, model }: ModelChoice, { adapters, preferences }: ModelChoices): string {
  const adapter = adapters?.find((entry) => entry.provider === provider)
  const listed = adapter && modelsOf(adapter, preferences.customModels).find(({ id }) => id === model)
  return [providerLabel(provider), listed?.label ?? model].filter(Boolean).join(' ')
}

export function contextText({ usedTokens, maxTokens }: { usedTokens: number; maxTokens: number }): string {
  const share = maxTokens > 0 ? ` (${Math.round((usedTokens / maxTokens) * 100)}%)` : ''
  return `${shortCount(usedTokens)} of ${shortCount(maxTokens)} tokens${share}`
}

function shortCount(tokens: number): string {
  return tokens < 1000 ? String(tokens) : `${Math.round(tokens / 1000)}k`
}

export function limitText({ label, usedPercent, resetsAt }: AdapterUsageWindow): string {
  const resets =
    resetsAt === null
      ? ''
      : `, resets ${new Date(resetsAt * 1000).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`
  return `${label}: ${Math.round(usedPercent)}% used${resets}`
}

function CustomModelForm({ models, choice }: { models: ModelChoices; choice: ModelChoice }): ReactElement {
  const [id, setId] = useState('')
  const [label, setLabel] = useState('')
  const { preferences, savePreferences, choose } = models
  const { provider } = choice
  const isChosen = (entry: { provider: string; id: string }): boolean =>
    entry.provider === provider && entry.id === choice.model
  return (
    <>
      <form
        className="chat-rail__form"
        aria-label="Add a model"
        onSubmit={(event) => {
          event.preventDefault()
          const model = { provider, id: id.trim(), label: label.trim() || id.trim() }
          if (!model.id) {
            return
          }
          savePreferences((saved) => ({
            ...saved,
            customModels: [
              ...(saved.customModels ?? []).filter((entry) => entry.provider !== provider || entry.id !== model.id),
              model
            ]
          }))
          choose({ provider, model: model.id })
          setId('')
          setLabel('')
        }}
      >
        <Field
          label={`Other ${providerLabel(provider)} model ID`}
          autoComplete="off"
          value={id}
          onChange={(event) => setId(event.target.value)}
        />
        <Field label="Display name" autoComplete="off" value={label} onChange={(event) => setLabel(event.target.value)} />
        <Button type="submit" size="small" kind="secondary" disabled={!id.trim()}>
          Add
        </Button>
      </form>
      {preferences.customModels?.some(isChosen) ? (
        <Button
          size="small"
          kind="secondary"
          onClick={() =>
            savePreferences((saved) => ({
              ...saved,
              customModels: saved.customModels?.filter((entry) => !isChosen(entry))
            }))
          }
        >
          Remove this model
        </Button>
      ) : null}
    </>
  )
}

/** The vendors that can be chosen, and what is known about the chosen model. */
function listsOf({ adapters, choice, preferences: { customModels } }: ModelChoices) {
  const ready = readyVendors(adapters ?? [])
  const adapter = ready.find(({ provider }) => provider === choice?.provider)
  const listed = adapter ? modelsOf(adapter, customModels) : []
  return {
    ready,
    notReady: (adapters ?? []).filter((entry) => !ready.includes(entry)),
    adapter,
    listed,
    model: listed.find(({ id }) => id === choice?.model)
  }
}

/** The agents that are not ready, and the dialog of one of them. The dialog stays when the rows go away. */
function useMissingAgents(models: ModelChoices): { rows: ReactElement; dialog: ReactElement | null } {
  const { agents: api, agentStates: states, adapters, loading, refresh } = models
  const [provider, setProvider] = useState<VendorProvider | null>(null)
  const state = states?.find((entry) => entry.provider === provider)
  const adapter = adapters?.find((entry) => entry.provider === provider)
  return {
    rows: <MissingAgentRows states={states} adapters={listsOf(models).notReady} onOpen={setProvider} />,
    dialog: provider ? (
      <AgentDialog {...{ api, provider, state, adapter, loading, refresh }} onClose={() => setProvider(null)} />
    ) : null
  }
}

function CheckAgain({ models: { loading, refresh } }: { models: ModelChoices }): ReactElement {
  return (
    <Button size="small" kind="secondary" disabled={loading} onClick={refresh}>
      {loading ? 'Checking' : 'Check again'}
    </Button>
  )
}

function ProviderSelect({ chat, models }: { chat: Chat; models: ModelChoices }): ReactElement {
  const { choice, choose, preferences } = models
  const { ready, adapter } = listsOf(models)
  return (
    <Select
      className="chat-rail__provider"
      label="Provider"
      value={choice?.provider ?? ''}
      options={ready.map(({ provider }) => ({ value: provider, label: providerLabel(provider) }))}
      onValueChange={(value) => {
        const next = ready.find(({ provider }) => provider === value)
        if (next && next !== adapter) {
          // Back at a provider of this thread, its session can go on with the model it had.
          choose(fitChoice(chat.sent[next.provider] ?? { provider: next.provider }, next, preferences.customModels))
        }
      }}
    />
  )
}

/** What keeps the user from picking a model. */
export function ModelNotices({ models }: { models: ModelChoices }): ReactElement | null {
  const { adapters, choice, blocked, loading, failed } = models
  const { increase, decrease } = models.preferences.effortKeys ?? {}
  const { ready, notReady, model } = listsOf(models)
  const missing = useMissingAgents(models)
  // An agent that needs an update or a repair was added, although the host cannot use its files.
  const noneAdded =
    notReady.length > 0 &&
    notReady.every(({ login }) => login?.state === 'not-added') &&
    !models.agentStates?.some(({ state }) => state === 'outdated' || state === 'broken')
  const checking = adapters === null && loading
  const needsEffort = Boolean((increase || decrease) && model?.efforts?.length && !choice?.effort && !model.defaultEffort)
  if (!checking && !failed && !blocked && !needsEffort) {
    return missing.dialog
  }
  return (
    <div className="chat-rail__notices">
      {checking ? <p className="chat-rail__hint">Checking which agents are signed in.</p> : null}
      {failed ? (
        <div className="chat-rail__notice">
          <p className="chat-rail__hint">The models could not be loaded.</p>
          <CheckAgain models={models} />
        </div>
      ) : null}
      {blocked ? (
        <div className="chat-rail__notice" role="alert">
          <p className="chat-rail__hint">
            {ready.length > 0
              ? 'The agent of this thread is not ready. Sign in, or choose another provider.'
              : noneAdded
                ? 'No agent is added yet. Add one and sign in to send a message.'
                : 'No agent is ready. Add one and sign in to send a message.'}
          </p>
          {missing.rows}
          <CheckAgain models={models} />
        </div>
      ) : null}
      {needsEffort ? (
        <p className="chat-rail__hint">Choose an effort to change it with the shortcuts.</p>
      ) : null}
      {missing.dialog}
    </div>
  )
}

/** The model and its effort, in the bar of the message field. The provider takes their place when it lists no model. */
export function ModelSelects({ chat, models }: { chat: Chat; models: ModelChoices }): ReactElement {
  const { choice, choose, preferences } = models
  const { customModels, effortKeys } = preferences
  const { ready, adapter, listed, model } = listsOf(models)

  const onStep = useRef<(step: 1 | -1) => void>(() => undefined)
  onStep.current = (step) => {
    const next = choice && stepEffort(choice, model, step)
    if (next) {
      choose(next)
    }
  }
  const { increase, decrease } = effortKeys ?? {}
  useEffect(() => {
    if (!increase && !decrease) {
      return
    }
    const onKey = (event: KeyboardEvent): void => {
      const pressed = event.defaultPrevented ? null : shortcutOf(event)
      if (pressed && (pressed === increase || pressed === decrease)) {
        event.preventDefault()
        onStep.current(pressed === increase ? 1 : -1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [increase, decrease])

  return (
    <>
      {adapter && choice && listed.length > 0 ? (
        <Select
          className="chat-rail__model"
          label="Model"
          value={choice.model ?? VENDOR_DEFAULT}
          options={[
            { value: VENDOR_DEFAULT, label: ownSettingLabel(adapter.provider) },
            ...listed.map(({ id, label }) => ({ value: id, label }))
          ]}
          onValueChange={(value) => choose(fitChoice({ ...choice, model: value || undefined }, adapter, customModels))}
        />
      ) : ready.length > 0 ? (
        <ProviderSelect chat={chat} models={models} />
      ) : null}
      {choice && model?.efforts?.length ? (
        <Select
          className="chat-rail__effort"
          label="Effort"
          value={choice.effort ?? VENDOR_DEFAULT}
          options={[
            ...(model.defaultEffort ? [] : [{ value: VENDOR_DEFAULT, label: 'Default' }]),
            ...model.efforts.map((effort) => ({ value: effort, label: effort }))
          ]}
          onValueChange={(value) => choose({ ...choice, effort: value || undefined })}
        />
      ) : null}
    </>
  )
}

/** The choices about the model that are needed less often. */
export function ModelOptions({
  chat,
  models,
  root
}: {
  chat: Chat
  models: ModelChoices
  root: string
}): ReactElement {
  const { choice, choose, extras, setExtras, preferences, savePreferences } = models
  const { customModels } = preferences
  const { ready, adapter, listed, model } = listsOf(models)
  const others = ready.flatMap((entry) =>
    modelsOf(entry, customModels)
      .filter(({ id }) => entry !== adapter || id !== choice?.model)
      .map(({ id }) => fitChoice({ provider: entry.provider, model: id }, entry, customModels))
  )
  const projectChoice = preferences.projectChoices?.[root]
  const missing = useMissingAgents(models)
  const { context } = chat.state
  return (
    <div className="chat-rail__picker" role="group" aria-label="Model options">
      {ready.length > 0 && listed.length > 0 ? (
        <div className="chat-rail__selects">
          <ProviderSelect chat={chat} models={models} />
          {choice && model?.serviceTiers?.length ? (
            <Select
              label="Speed"
              value={choice.serviceTier ?? VENDOR_DEFAULT}
              options={[
                { value: VENDOR_DEFAULT, label: 'Default' },
                ...model.serviceTiers.map(({ id, label }) => ({ value: id, label }))
              ]}
              onValueChange={(value) => choose({ ...choice, serviceTier: value || undefined })}
            />
          ) : null}
        </div>
      ) : null}
      {context ? (
        <p className="chat-rail__hint">Context: {contextText(context)}</p>
      ) : null}
      {models.limits.length > 0 ? (
        <ul className="chat-rail__limits" aria-label="Usage limits">
          {models.limits.map((window) => (
            <li key={window.label} className="chat-rail__hint">
              {limitText(window)}
            </li>
          ))}
        </ul>
      ) : null}
      {choice && adapter ? (
        <details className="chat-rail__more">
          <summary>More model options</summary>
          <div className="chat-rail__more-body">
            <Checkbox
              checked={sameChoice(projectChoice, choice)}
              onChange={(event) => {
                const { checked } = event.target
                savePreferences((saved) => {
                  const { [root]: _previous, ...rest } = saved.projectChoices ?? {}
                  return { ...saved, projectChoices: checked ? { ...rest, [root]: choice } : rest }
                })
              }}
            >
              Use for new threads in this project
            </Checkbox>
            {projectChoice && !sameChoice(projectChoice, choice) ? (
              <p className="chat-rail__hint">New threads here use {choiceLabel(projectChoice, models)}.</p>
            ) : null}
            {others.length > 0 ? (
              <fieldset className="chat-rail__others">
                <legend>Send the next message to other models too, each in a new thread</legend>
                {others.map((other) => {
                  const isOther = (entry: ModelChoice): boolean =>
                    entry.provider === other.provider && entry.model === other.model
                  return (
                    <Checkbox
                      key={`${other.provider}:${other.model}`}
                      checked={extras.some(isOther)}
                      onChange={(event) =>
                        setExtras(
                          event.target.checked ? [...extras, other] : extras.filter((entry) => !isOther(entry))
                        )
                      }
                    >
                      {choiceLabel(other, models)}
                    </Checkbox>
                  )
                })}
              </fieldset>
            ) : null}
            {adapter.capabilities.customModels ? <CustomModelForm models={models} choice={choice} /> : null}
            {missing.rows}
            <CheckAgain models={models} />
          </div>
        </details>
      ) : null}
      {missing.dialog}
    </div>
  )
}

/** How full the context is, and the limit of the plan that is closest to its end. */
export function UsageLine({
  context,
  limits
}: {
  context: { usedTokens: number; maxTokens: number } | null
  limits: AdapterUsageWindow[]
}): ReactElement | null {
  const [first, ...rest] = limits
  if (!context && !first) {
    return null
  }
  const plan = first && rest.reduce((most, window) => (window.usedPercent > most.usedPercent ? window : most), first)
  return (
    <div className="chat-composer__usage" role="group" aria-label="Usage">
      {context ? (
        <span title={contextText(context)}>
          {context.maxTokens > 0
            ? `Context ${Math.round((context.usedTokens / context.maxTokens) * 100)}% used`
            : `Context ${shortCount(context.usedTokens)} tokens used`}
        </span>
      ) : null}
      {plan ? <span title={limits.map(limitText).join('\n')}>{`Plan ${Math.round(plan.usedPercent)}% used`}</span> : null}
    </div>
  )
}

/** Records the key combinations that change the effort. */
export function EffortKeyFields({
  preferences,
  savePreferences,
  isTaken = () => false
}: Pick<ModelChoices, 'preferences' | 'savePreferences'> & {
  /** Another shortcut has this combination. */
  isTaken?: (shortcut: string) => boolean
}): ReactElement {
  const field = (name: 'increase' | 'decrease', label: string): ReactElement => (
    <Field
      label={label}
      readOnly
      placeholder="Press keys, for example Ctrl+Shift+ArrowUp"
      value={preferences.effortKeys?.[name] ?? ''}
      onKeyDown={(event) => {
        const { key, ctrlKey, metaKey, altKey } = event
        const plain = !ctrlKey && !metaKey && !altKey
        const clears = plain && (key === 'Backspace' || key === 'Delete')
        const pressed = shortcutOf(event)
        if (pressed ? isTaken(pressed) : !clears) {
          return
        }
        event.preventDefault()
        savePreferences((saved: ChatPreferences) => {
          const { [name]: _previous, ...rest } = saved.effortKeys ?? {}
          // One combination cannot do both.
          const other = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== pressed))
          return { ...saved, effortKeys: pressed ? { ...other, [name]: pressed } : other }
        })
      }}
    />
  )
  const { increase, decrease } = preferences.effortKeys ?? {}
  const taken = [increase, decrease].filter((shortcut) => shortcut !== undefined).filter(isTakenShortcut)
  return (
    <>
      {field('increase', 'Increase effort shortcut')}
      {field('decrease', 'Decrease effort shortcut')}
      {taken.map((shortcut) => (
        <p key={shortcut} className="chat-composer__problem">
          {`Carbonide now uses ${shortcut} for something else. Choose another shortcut for the effort.`}
        </p>
      ))}
    </>
  )
}
