import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { VENDOR_PROVIDERS, isVendorProvider, type AdapterDescriptor, type VendorProvider } from '../../shared/adapters'
import { AGENT_NAMES, type AgentOffer, type AgentResult, type AgentState, type AgentsApi } from '../../shared/agents'
import { signInEnded } from './agentStates'
import { readyVendors } from './modelChoice'
import { notReadyText } from './notReady'
import { Button, Checkbox, Dialog } from './ui'

const NO_ANSWER = 'Carbonide did not answer. Try again.'

export function sizeText(bytes: number | null): string {
  if (bytes === null) {
    return 'an unknown size'
  }
  return bytes < 1_000_000 ? 'less than 1 MB' : `${Math.round(bytes / 1_000_000)} MB`
}

type Todo = 'add' | 'update' | 'repair' | 'sign-in' | 'set-up'

const TODO_LABELS: Record<Todo, { button: string; title: string }> = {
  add: { button: 'Add', title: 'Add' },
  update: { button: 'Update', title: 'Update' },
  repair: { button: 'Repair', title: 'Repair' },
  'sign-in': { button: 'Sign in', title: 'Sign in to' },
  'set-up': { button: 'Set up', title: 'Set up' }
}

/** What the user has to do next before the agent can be used. */
function todoOf(state: AgentState | undefined, adapter: AdapterDescriptor | undefined): Todo {
  if (state?.state === 'missing') {
    return 'add'
  }
  if (state?.state === 'outdated') {
    return 'update'
  }
  if (state?.state === 'broken') {
    return 'repair'
  }
  return adapter?.login?.state === 'missing' ? 'sign-in' : 'set-up'
}

type AgentProps = {
  api: AgentsApi | undefined
  provider: VendorProvider
  state: AgentState | undefined
  adapter: AdapterDescriptor | undefined
  /** The agents are asked for their login now. */
  loading: boolean
  refresh: () => void
}

function Offer({
  offer,
  useOwn,
  onUseOwn,
  onTerms
}: {
  offer: AgentOffer
  useOwn: boolean
  onUseOwn: (useOwn: boolean) => void
  onTerms: () => void
}): ReactElement {
  const { own } = offer
  const nothing = useOwn && own?.bytes === 0
  return (
    <>
      <p className="start-screen__steps">
        {nothing
          ? 'Nothing has to be downloaded.'
          : `Carbonide downloads ${sizeText(useOwn && own ? own.bytes : offer.bytes)} from ${offer.from} to this computer.`}
      </p>
      {own ? (
        <Checkbox checked={useOwn} onChange={(event) => onUseOwn(event.target.checked)}>
          Use the program that is already installed: {own.path}
        </Checkbox>
      ) : null}
      <details className="agent-dialog__packages">
        <summary>Packages</summary>
        <ul>
          {offer.packages.map((name) => (
            <li key={name}>{name}</li>
          ))}
        </ul>
      </details>
      <p className="start-screen__steps">The terms of the vendor apply to these files.</p>
      <Button kind="secondary" size="small" onClick={onTerms}>
        Read the terms
      </Button>
    </>
  )
}

/** Leads from the question about the download to the sign-in, in one place. */
export function AgentDialog({
  api,
  provider,
  state,
  adapter,
  loading,
  refresh,
  again = false,
  onClose
}: AgentProps & {
  /** Offers the download also when the agent works, to replace its files. */
  again?: boolean
  onClose: () => void
}): ReactElement {
  const name = AGENT_NAMES[provider]
  const [offer, setOffer] = useState<AgentOffer | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [useOwn, setUseOwn] = useState(false)
  const [replaced, setReplaced] = useState(!again)
  const [signingIn, setSigningIn] = useState(false)
  const [asked, setAsked] = useState(0)
  /** The dialog keeps its name while it goes from one step to the next. */
  const [title] = useState(`${TODO_LABELS[again ? 'repair' : todoOf(state, adapter)].title} ${name}`)

  const hasFiles = state === undefined || (state.state === 'ready' && replaced)
  const works = state?.work ?? null
  const needsOffer = !hasFiles && !works

  useEffect(() => {
    if (!api || !needsOffer) {
      return
    }
    let current = true
    setOffer(null)
    api
      .offer(provider)
      .catch(() => ({ ok: false, error: NO_ANSWER }) as const)
      .then((result) => {
        if (!current) {
          return
        }
        if (result.ok) {
          setOffer(result.offer)
          setUseOwn(result.offer.own !== null)
        } else {
          setProblem(result.error)
        }
      })
    return () => {
      current = false
    }
  }, [api, provider, needsOffer, asked])

  // The sign-in in the browser has nobody left who waits for it.
  const waiting = useRef(false)
  waiting.current = signingIn
  useEffect(
    () => () => {
      if (waiting.current) {
        void api?.cancelSignIn(provider)
      }
    },
    [api, provider]
  )

  const take = async (work: Promise<AgentResult>): Promise<boolean> => {
    setProblem(null)
    const result = await work.catch((): AgentResult => ({ ok: false, error: NO_ANSWER }))
    if (!result.ok && !result.canceled) {
      setProblem(result.error)
    }
    return result.ok
  }

  const common = { open: true, kind: 'form', title, onCancel: onClose } as const
  // A download that failed while this was closed left its reason in the state.
  const shownProblem = problem ?? (hasFiles ? null : state?.error)
  const trouble = shownProblem ? (
    <p className="start-screen__steps start-screen__problem" role="alert">
      {shownProblem}
    </p>
  ) : null

  if (works) {
    return (
      <Dialog {...common} cancelLabel="Hide" confirmLabel="Cancel the download" confirmKind="secondary" onConfirm={() => void api?.cancel(provider)}>
        <p className="start-screen__steps" role="status">
          {works.step === 'download' ? `Downloading ${name}` : `Checking and unpacking ${name}`}
        </p>
        <div className="agent-dialog__progress">
          <progress className="start-screen__progress" aria-label={`Download of ${name}`} max={100} value={works.percent ?? undefined} />
          <span className="start-state">{works.percent === null ? '' : `${works.percent}%`}</span>
        </div>
      </Dialog>
    )
  }

  if (!hasFiles) {
    const start = (): void => {
      if (api && offer) {
        void take(api.add(provider, useOwn)).then((added) => {
          if (added) {
            setReplaced(true)
          }
        })
      } else if (problem) {
        setProblem(null)
        setAsked((count) => count + 1)
      }
    }
    const nothing = useOwn && offer?.own?.bytes === 0
    return (
      <Dialog
        {...common}
        confirmLabel={problem ? 'Try again' : !offer ? 'Checking' : nothing ? 'Use this program' : 'Download'}
        onConfirm={start}
      >
        {state?.state === 'outdated' ? (
          <p className="start-screen__steps">
            This Carbonide needs {name} {state.offered}. The version on this computer is {state.version}.
          </p>
        ) : state?.state === 'broken' ? (
          <p className="start-screen__steps">Some files of {name} are missing, so it has to be added again.</p>
        ) : null}
        {offer ? (
          <Offer offer={offer} useOwn={useOwn} onUseOwn={setUseOwn} onTerms={() => void api?.openTerms(provider)} />
        ) : problem ? null : (
          <p className="start-screen__steps" role="status">
            Checking what has to be downloaded.
          </p>
        )}
        {trouble}
      </Dialog>
    )
  }

  if (signingIn) {
    return (
      <Dialog {...common} cancelLabel="Close" confirmLabel="Stop waiting" confirmKind="secondary" onConfirm={() => void api?.cancelSignIn(provider)}>
        <p className="start-screen__steps" role="status">
          Sign in to {name} in your browser. Carbonide waits here until you are done.
        </p>
      </Dialog>
    )
  }

  if (adapter && readyVendors([adapter]).length > 0) {
    return (
      <Dialog {...common} cancelLabel={null} confirmLabel="Done" onConfirm={onClose}>
        <p className="start-screen__steps" role="status">
          {name} is ready.
        </p>
      </Dialog>
    )
  }

  const canSignIn = api !== undefined && adapter?.login?.state === 'missing'
  const signIn = (): void => {
    if (api) {
      setSigningIn(true)
      void take(api.signIn(provider)).then(() => {
        setSigningIn(false)
        signInEnded()
      })
    }
  }
  return (
    <Dialog
      {...common}
      cancelLabel="Close"
      confirmLabel={canSignIn ? 'Sign in with the browser' : loading ? 'Checking' : 'Check again'}
      onConfirm={canSignIn ? signIn : refresh}
    >
      {loading && !canSignIn ? (
        <p className="start-screen__steps" role="status">
          Checking {name}.
        </p>
      ) : (
        <p className="start-screen__steps">{adapter ? notReadyText(adapter) : null}</p>
      )}
      {canSignIn ? (
        <Button kind="secondary" size="small" aria-disabled={loading || undefined} onClick={refresh}>
          {loading ? 'Checking' : 'Check again'}
        </Button>
      ) : null}
      {trouble}
    </Dialog>
  )
}

function StepButton({
  provider,
  state,
  adapter,
  onOpen
}: Pick<AgentProps, 'provider' | 'state' | 'adapter'> & { onOpen: () => void }): ReactElement {
  const name = AGENT_NAMES[provider]
  const { button, title } = TODO_LABELS[todoOf(state, adapter)]
  const work = state?.work
  return (
    <Button
      kind="secondary"
      className="start-screen__button"
      aria-label={work ? `Show the download of ${name}` : `${title} ${name}`}
      onClick={onOpen}
    >
      {work ? (work.percent === null ? 'Adding' : `Adding ${work.percent}%`) : button}
    </Button>
  )
}

/** The next step for an agent that cannot be used yet, with the dialog that it opens. */
export function AgentButton({
  instead,
  ...props
}: AgentProps & {
  /** Takes the place of the button when there is no next step. The open dialog stays, to say that the agent is ready. */
  instead?: ReactNode
}): ReactElement {
  const [open, setOpen] = useState(false)
  return (
    <>
      {instead ?? <StepButton {...props} onOpen={() => setOpen(true)} />}
      {open ? <AgentDialog {...props} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

function describe(state: AgentState): string {
  const { source, version, program, offered } = state
  if (state.state === 'missing') {
    return offered ? 'Not added.' : 'Carbonide cannot add it on this system.'
  }
  if (source === 'code') {
    return 'Comes with the code of Carbonide.'
  }
  if (source === 'own') {
    return `Uses the program that is already installed: ${program}`
  }
  const text = `Version ${version}${program ? `, with the program ${program}` : ''}.`
  return state.state === 'outdated'
    ? `${text} This Carbonide needs version ${offered}.`
    : state.state === 'broken'
      ? `${text} Some of its files are missing.`
      : text
}

/** Every agent with its version, and what can be done with it. */
export function AgentSettings({
  api,
  states,
  adapters,
  loading,
  refresh
}: {
  api: AgentsApi
  states: AgentState[] | null
  adapters: AdapterDescriptor[] | null
  loading: boolean
  refresh: () => void
}): ReactElement {
  const [repairing, setRepairing] = useState<VendorProvider | null>(null)
  const [removing, setRemoving] = useState<VendorProvider | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const propsOf = (provider: VendorProvider): AgentProps => ({
    api,
    provider,
    state: states?.find((entry) => entry.provider === provider),
    adapter: adapters?.find((entry) => entry.provider === provider),
    loading,
    refresh
  })
  const remove = async (provider: VendorProvider): Promise<void> => {
    const result = await api.remove(provider).catch((): AgentResult => ({ ok: false, error: NO_ANSWER }))
    setProblem(result.ok ? null : result.error)
  }
  return (
    <>
      <ul className="agent-settings" aria-label="Agents">
        {VENDOR_PROVIDERS.map((provider) => {
          const props = propsOf(provider)
          const { state, adapter } = props
          const name = AGENT_NAMES[provider]
          // A repair keeps the agent connected, but its download has to stay in reach.
          const connected = state?.state === 'ready' && !state.work && adapter !== undefined && readyVendors([adapter]).length > 0
          const added = state?.source === 'added' && !state.work
          return (
            <li key={provider} className="setting__row">
              <div className="setting__text">
                <h3>{name}</h3>
                <p>{state ? describe(state) : 'Checking'}</p>
                {state?.error ? <p className="settings-view__problem">{state.error}</p> : null}
              </div>
              <div className="settings-view__actions">
                {state && (state.state !== 'missing' || state.offered) ? (
                  <AgentButton
                    {...props}
                    instead={connected ? <span className="start-state start-state--connected">Connected</span> : undefined}
                  />
                ) : null}
                {added && state.state === 'ready' ? (
                  <Button kind="secondary" className="start-screen__button" aria-label={`Repair ${name}`} onClick={() => setRepairing(provider)}>
                    Repair
                  </Button>
                ) : null}
                {added ? (
                  <Button kind="secondary" className="start-screen__button" aria-label={`Remove ${name}`} onClick={() => setRemoving(provider)}>
                    Remove
                  </Button>
                ) : null}
              </div>
            </li>
          )
        })}
      </ul>
      {problem ? (
        <p className="settings-view__problem" role="alert">
          {problem}
        </p>
      ) : null}
      {repairing ? <AgentDialog {...propsOf(repairing)} again onClose={() => setRepairing(null)} /> : null}
      <Dialog
        open={removing !== null}
        title={removing ? `Remove ${AGENT_NAMES[removing]}?` : ''}
        description="Its files are deleted from this computer, and chats cannot use it until you add it again. Your login stays, because the vendor keeps it."
        confirmLabel="Remove"
        onConfirm={() => {
          if (removing) {
            void remove(removing)
          }
        }}
        onOpenChange={() => setRemoving(null)}
      />
    </>
  )
}

/** The agents of a list that are not ready, each with why and with its next step. */
export function MissingAgentRows({
  states,
  adapters,
  onOpen
}: {
  states: AgentState[] | null
  adapters: AdapterDescriptor[]
  /** Asks for the dialog of an agent. Its row goes away when it is ready, so the dialog cannot be part of it. */
  onOpen: (provider: VendorProvider) => void
}): ReactElement {
  return (
    <>
      {adapters.map((adapter) => {
        const { provider } = adapter
        const state = states?.find((entry) => entry.provider === provider)
        const text =
          !state || state.state === 'ready' ? notReadyText(adapter) : isVendorProvider(provider) ? `${AGENT_NAMES[provider]}: ${describe(state)}` : ''
        return (
          <div key={provider} className="chat-rail__notice">
            <p className="chat-rail__hint">{text}</p>
            {state && isVendorProvider(provider) && (state.state !== 'missing' || state.offered) ? (
              <StepButton {...{ provider, state, adapter }} onOpen={() => onOpen(provider)} />
            ) : null}
          </div>
        )
      })}
    </>
  )
}
