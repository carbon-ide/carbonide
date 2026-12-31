import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode
} from 'react'
import { VENDOR_LOGIN_HINTS, isVendorProvider, type AdapterDescriptor, type VendorProvider } from '../../shared/adapters'
import { MESSAGE_LIMIT, type ChatApi, type ModelChoice } from '../../shared/chat'
import type { AgentRunSnapshot, CarbonideApi, ProjectOpenResult } from '../../shared/ipc'
import { isPressed } from '../../shared/keys'
import {
  projectFolderName,
  readRepositoryAddress,
  type CloneProgress,
  type FolderPlan,
  type NewProjectsFolder,
  type RecentProject
} from '../../shared/start'
import type { ChatPreferences } from '../../shared/threads'
import { fitChoice, modelsOf, providerLabel, readyVendors, usableChoice } from './modelChoice'
import { notReadyText, ownSettingLabel } from './ModelPicker'
import { changesToReview, folderName } from './shell/fileTree'
import { Button, Dialog, Field, Select, type SelectOption } from './ui'
import { ArrowUpIcon, FolderIcon } from './ui/icons/Icon'

const AGENTS: Record<VendorProvider, string> = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor' }
const VENDORS = Object.keys(AGENTS) as VendorProvider[]

/** The first message of a new project, with the model that gets it. */
export type FirstMessage = {
  text: string
  choice: ModelChoice
  /** A new project starts in Supervised. Without that mode, the user has to choose one before the message is sent. */
  supervised: boolean
}

export type AgentList = {
  /** Null until the agents have answered. */
  adapters: AdapterDescriptor[] | null
  loading: boolean
  /** The host did not answer the last time. */
  failed: boolean
  refresh: () => void
}

/** The agents of this computer. They are asked while `wanted` is true. */
export function useAgentList(api: ChatApi | undefined, wanted: boolean): AgentList {
  const [adapters, setAdapters] = useState<AdapterDescriptor[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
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
    if (wanted) {
      refresh()
    }
  }, [refresh, wanted])
  return { adapters, loading, failed, refresh }
}

/** The name of the agent that a new project would use. */
export function connectedAgent({ adapters }: AgentList, preferences: ChatPreferences): string | null {
  const provider = usableChoice(adapters ?? [], preferences.lastChoice ?? null, false)?.provider
  return isVendorProvider(provider) ? AGENTS[provider] : null
}

const DAY = 24 * 60 * 60 * 1000

function dayOf(time: number): number {
  const date = new Date(time)
  // The local date as a day in UTC, where a change of the clock cannot make a day shorter or longer.
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY
}

export function openedText(openedAt: number | null, now: number): string {
  if (openedAt === null) {
    return 'Opened earlier'
  }
  const days = dayOf(now) - dayOf(openedAt)
  if (days <= 0) {
    return 'Opened today'
  }
  if (days === 1) {
    return 'Opened yesterday'
  }
  const date = new Date(openedAt)
  if (days < 7) {
    return `Opened ${date.toLocaleDateString('en-US', { weekday: 'long' })}`
  }
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return `Opened ${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) })}`
}

/** What waits for the user comes before what the agent does, and both before the time. */
function recentState({ path, openedAt }: RecentProject, runs: AgentRunSnapshot[]): ReactNode {
  const changes = changesToReview(runs, path).size
  if (changes > 0) {
    return (
      <span className="start-state start-state--review">
        {changes === 1 ? '1 change to review' : `${changes} changes to review`}
      </span>
    )
  }
  const works = runs.some(
    ({ status, projectRoot, canonicalRoot }) =>
      status === 'running' && (projectRoot === path || canonicalRoot === path)
  )
  return works ? (
    <span className="start-state start-state--working">Working</span>
  ) : (
    <span className="start-state">{openedText(openedAt, Date.now())}</span>
  )
}

/** The name of the folder, with the one above it when two projects have the same name. */
function recentName(path: string, all: RecentProject[]): string {
  const name = folderName(path)
  const twins = all.filter((entry) => folderName(entry.path) === name).length > 1
  const above = path.split(/[\\/]/).filter(Boolean).at(-2)
  return twins && above ? `${above}/${name}` : name
}

function RecentProjects({
  projects,
  runs,
  busy,
  onOpen,
  onForget
}: {
  projects: RecentProject[]
  runs: AgentRunSnapshot[]
  busy: boolean
  onOpen: (path: string) => void
  onForget: (path: string) => Promise<void>
}): ReactElement {
  const list = useRef<HTMLUListElement>(null)
  const buttons = (): HTMLButtonElement[] => [...(list.current?.querySelectorAll('button') ?? [])]
  const onKeyDown = (event: KeyboardEvent): void => {
    const all = buttons()
    const at = all.findIndex((button) => button === document.activeElement)
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key]
    if (next !== undefined && at >= 0) {
      event.preventDefault()
      all[next]?.focus()
    }
  }
  const forget = async (path: string, index: number): Promise<void> => {
    await onForget(path)
    // The button is gone, so the focus goes to the row that took its place.
    requestAnimationFrame(() => (buttons()[index] ?? buttons().at(-1) ?? list.current)?.focus())
  }
  return (
    <ul ref={list} className="start-screen__recents" aria-label="Recent projects" tabIndex={-1} onKeyDown={onKeyDown}>
      {projects.map((project, index) => {
        const name = recentName(project.path, projects)
        return (
          <li key={project.path}>
            {project.missing ? (
              <div className="start-recent start-recent--missing" title={project.path}>
                <FolderIcon size={16} />
                <span className="start-recent__name">{name}</span>
                <span className="start-state">Folder is missing</span>
                <Button
                  kind="secondary"
                  className="start-screen__button"
                  aria-label={`Remove ${name} from the list`}
                  onClick={() => void forget(project.path, index)}
                >
                  Remove
                </Button>
              </div>
            ) : (
              <button
                type="button"
                className="start-recent"
                title={project.path}
                aria-disabled={busy || undefined}
                onClick={() => onOpen(project.path)}
              >
                <FolderIcon size={16} />
                <span className="start-recent__name">{name}</span>
                {recentState(project, runs)}
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function Agents({ agents }: { agents: AgentList }): ReactElement {
  const { adapters, loading, failed, refresh } = agents
  const [shown, setShown] = useState<VendorProvider | null>(null)
  const ready = readyVendors(adapters ?? [])
  const adapterOf = (vendor: VendorProvider): AdapterDescriptor | undefined =>
    adapters?.find(({ provider }) => provider === vendor)
  const needsSignIn = (vendor: VendorProvider): boolean => adapterOf(vendor)?.login?.state === 'missing'
  const isNotAdded = (vendor: VendorProvider): boolean => adapterOf(vendor)?.login?.state === 'not-added'
  const shownAdapter = shown ? adapterOf(shown) : undefined
  return (
    <>
      <ul className="start-screen__agents" aria-label="Agents on this computer">
        {VENDORS.map((vendor) => (
          <li key={vendor} className="start-agent">
            <span>{AGENTS[vendor]}</span>
            {ready.some(({ provider }) => provider === vendor) ? (
              <span className="start-state start-state--connected">Connected</span>
            ) : adapters === null ? (
              <span className="start-state">{failed && !loading ? 'Not known' : 'Checking'}</span>
            ) : (
              <>
                {isNotAdded(vendor) ? <span className="start-state start-state--beside">Not added</span> : null}
                <Button
                  kind="secondary"
                  className="start-screen__button"
                  aria-label={needsSignIn(vendor) ? `Sign in to ${AGENTS[vendor]}` : `Set up ${AGENTS[vendor]}`}
                  onClick={() => setShown(vendor)}
                >
                  {needsSignIn(vendor) ? 'Sign in' : 'Set up'}
                </Button>
              </>
            )}
          </li>
        ))}
      </ul>
      {failed ? (
        <div className="start-screen__note" role="status">
          <span>The agents could not be checked.</span>
          <Button kind="secondary" className="start-screen__button" aria-disabled={loading || undefined} onClick={refresh}>
            {loading ? 'Checking' : 'Check again'}
          </Button>
        </div>
      ) : (
        <p className="start-screen__note" role="status">
          {loading && adapters ? 'Checking the agents.' : null}
        </p>
      )}
      <Dialog
        open={shown !== null}
        kind="form"
        title={shown ? `${needsSignIn(shown) ? 'Sign in to' : 'Set up'} ${AGENTS[shown]}` : ''}
        confirmLabel="Check again"
        cancelLabel="Close"
        onConfirm={refresh}
        onOpenChange={() => setShown(null)}
      >
        <p className="start-screen__steps">
          {shownAdapter ? notReadyText(shownAdapter) : shown ? VENDOR_LOGIN_HINTS[shown] : null}
        </p>
      </Dialog>
    </>
  )
}

/** Asks for the exact folder of a new project. Null while the answer for this name and place is on its way. */
function usePlan(api: CarbonideApi | undefined, name: string | null, parent: string | undefined, attempt: number): FolderPlan | null {
  const key = JSON.stringify([name, parent, attempt])
  const [answer, setAnswer] = useState<{ key: string; plan: FolderPlan } | null>(null)
  useEffect(() => {
    if (!api || name === null || parent === undefined) {
      return
    }
    let current = true
    const take = (plan: FolderPlan): void => {
      if (current) {
        setAnswer({ key, plan })
      }
    }
    api.start.plan(name).then(take, () => take({ ok: false, error: 'The folder could not be checked.' }))
    return () => {
      current = false
    }
  }, [api, name, parent, key])
  return answer?.key === key ? answer.plan : null
}

const CHOOSE_FOLDER = 'choose'

function PlannedFolder({ plan }: { plan: FolderPlan | null }): ReactElement | null {
  if (!plan) {
    return null
  }
  return plan.ok ? (
    <>
      Creates <span className="start-screen__path">{plan.path}</span>
    </>
  ) : (
    <span className="start-screen__problem">{plan.error}</span>
  )
}

function CloneDialog({
  api,
  open,
  address,
  folder,
  attempt,
  onAddressChange,
  onPickFolder,
  onClone,
  onClose
}: {
  api: CarbonideApi | undefined
  open: boolean
  address: string
  folder: NewProjectsFolder | null
  attempt: number
  onAddressChange: (address: string) => void
  onPickFolder: () => void
  onClone: (address: string, path: string, name: string) => void
  onClose: () => void
}): ReactElement {
  const [tried, setTried] = useState(false)
  const read = readRepositoryAddress(address)
  const plan = usePlan(api, open && read.ok ? read.name : null, folder?.path, attempt)
  const submit = (): void => {
    if (!read.ok) {
      setTried(true)
    } else if (plan?.ok) {
      setTried(false)
      onClone(read.address, plan.path, read.name)
    }
  }
  return (
    <Dialog
      open={open}
      kind="form"
      title="Clone from GitHub"
      description="Git on this computer clones the repository with the sign-in that it already has."
      confirmLabel="Clone"
      onConfirm={submit}
      onCancel={() => {
        setTried(false)
        onClose()
      }}
    >
      <form
        className="start-clone"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <Field
          label="Repository address"
          placeholder="https://github.com/owner/name"
          autoComplete="off"
          spellCheck={false}
          value={address}
          onChange={(event) => onAddressChange(event.target.value)}
        />
        <div className="start-clone__folder">
          <span>New folder in {folder?.label}</span>
          <Button kind="secondary" size="small" onClick={onPickFolder}>
            Choose folder
          </Button>
        </div>
        <p className="start-screen__hint" role="status">
          {read.ok ? (
            <PlannedFolder plan={plan} />
          ) : tried ? (
            <span className="start-screen__problem">{read.error}</span>
          ) : null}
        </p>
      </form>
    </Dialog>
  )
}

/** What runs now. Only one thing can, because each of them ends with an open project. */
type Work = { kind: 'open' } | { kind: 'create' | 'sample'; text: string } | { kind: 'clone'; name: string }

export function StartScreen({
  api,
  error,
  runs,
  agents,
  preferences,
  savePreferences,
  sendKey,
  takesFocus,
  onOpenFolder,
  onOpenRecent,
  onOpened,
  onRecents,
  onCloneDropped,
  children
}: {
  api: CarbonideApi | undefined
  /** Why the last project could not be opened. */
  error: string | null
  runs: AgentRunSnapshot[]
  agents: AgentList
  preferences: ChatPreferences
  savePreferences: (change: (preferences: ChatPreferences) => ChatPreferences) => void
  sendKey: string | null
  /** True while no other tab is open. The message field then has the focus, also after the last other tab was closed. */
  takesFocus: boolean
  onOpenFolder: () => Promise<unknown>
  onOpenRecent: (path: string) => Promise<unknown>
  /** Shows the project, or why there is none. */
  onOpened: (result: ProjectOpenResult, first?: FirstMessage) => Promise<unknown>
  onRecents: (paths: string[]) => void
  /** A clone was canceled because another project took the place of this screen. */
  onCloneDropped: (name: string) => void
  /** The reviews of all runs, because the project of a run can be one that does not open any more. */
  children?: ReactNode
}): ReactElement {
  const headingId = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState('')
  const [folder, setFolder] = useState<NewProjectsFolder | null>(null)
  const [recents, setRecents] = useState<RecentProject[] | null>(null)
  const [work, setWork] = useState<Work | null>(null)
  const working = useRef<Work | null>(null)
  const [progress, setProgress] = useState<CloneProgress | null>(null)
  const [canceling, setCanceling] = useState(false)
  /** The user pressed Cancel, so nobody has to tell them that the clone is gone. */
  const cancelAsked = useRef(false)
  /** This screen went away during a clone that the user did not cancel. */
  const left = useRef(false)
  const [cloneOpen, setCloneOpen] = useState(false)
  const [address, setAddress] = useState('')
  const [dragged, setDragged] = useState(false)
  /** Counts the finished tries, because a failed one can have left another folder free. */
  const [attempt, setAttempt] = useState(0)
  const busy = work !== null

  const takeRecents = useCallback(
    (listed: RecentProject[]) => {
      setRecents(listed)
      onRecents(listed.map(({ path }) => path))
    },
    [onRecents]
  )
  useEffect(() => {
    void api?.start.folder().then(setFolder, () => undefined)
  }, [api])
  useEffect(() => {
    void api?.start.recents().then(setRecents, () => undefined)
  }, [api, attempt])
  useEffect(
    () =>
      api?.start.onCloneProgress((next) => {
        setProgress(next)
        if (next.cloned) {
          // A Cancel that came too late did nothing, and the project opens.
          setCanceling(false)
        }
      }),
    [api]
  )
  // Before the screen is painted, so the field is never on screen without the focus and no typed text is lost.
  useLayoutEffect(() => {
    if (takesFocus) {
      input.current?.focus()
    }
  }, [takesFocus])
  // Another project can be opened from the menu, and nobody waits for the clone then.
  useEffect(
    () => () => {
      if (working.current?.kind === 'clone') {
        left.current = !cancelAsked.current
        void api?.start.cancelClone()
      }
    },
    [api]
  )

  const run = useCallback(
    async (next: Work, action: () => Promise<unknown>): Promise<void> => {
      if (working.current) {
        return
      }
      working.current = next
      setWork(next)
      setProgress(null)
      try {
        await action()
      } catch {
        await onOpened({ ok: false, canceled: false, error: 'Carbonide did not answer. Try again.' })
      } finally {
        working.current = null
        setWork(null)
        setCanceling(false)
        setAttempt((count) => count + 1)
      }
    },
    [onOpened]
  )

  useEffect(() => {
    const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') === true
    const onDragOver = (event: DragEvent): void => {
      if (hasFiles(event)) {
        event.preventDefault()
        setDragged(true)
      }
    }
    const onDragLeave = (event: DragEvent): void => {
      // It also fires between two parts of the page. Only outside the window there is nothing next.
      if (event.relatedTarget === null) {
        setDragged(false)
      }
    }
    const onDrop = (event: DragEvent): void => {
      if (!hasFiles(event)) {
        return
      }
      event.preventDefault()
      setDragged(false)
      const [file, ...others] = event.dataTransfer?.files ?? []
      if (!api || !file) {
        return
      }
      void run({ kind: 'open' }, async () =>
        onOpened(
          others.length > 0
            ? { ok: false, canceled: false, error: 'Drop only one folder.' }
            : await api.start.openDropped(file)
        )
      )
    }
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [api, onOpened, run])

  const { customModels, lastChoice } = preferences
  const ready = useMemo(() => readyVendors(agents.adapters ?? []), [agents.adapters])
  const choice = usableChoice(ready, lastChoice ?? null, false, customModels)
  const adapter = ready.find(({ provider }) => provider === choice?.provider)
  const model = adapter && modelsOf(adapter, customModels).find(({ id }) => id === choice?.model)
  const choose = (next: ModelChoice): void => savePreferences((saved) => ({ ...saved, lastChoice: next }))

  const choices = ready.flatMap((entry) => [
    { adapter: entry, model: undefined as string | undefined, label: ownSettingLabel(entry.provider) },
    ...modelsOf(entry, customModels).map(({ id, label }) => ({ adapter: entry, model: id, label }))
  ])
  const valueOf = (provider: string, id: string | undefined): string => `${provider}:${id ?? ''}`
  const modelOptions: SelectOption[] = choices.map(({ adapter: { provider }, model: id, label }) => {
    const twins = choices.filter((entry) => entry.label === label).length > 1
    return { value: valueOf(provider, id), label: twins ? `${label} (${providerLabel(provider)})` : label }
  })

  const described = text.trim().length > 0
  const plan = usePlan(api, described ? projectFolderName(text) : null, folder?.path, attempt)
  const tooLong = text.length > MESSAGE_LIMIT
  const canSend = plan?.ok === true && choice !== null && !tooLong && !busy

  const send = (): void => {
    if (!api || !canSend || !choice || !adapter) {
      return
    }
    const { path } = plan
    const supervised = adapter.capabilities.permissionModes.includes('supervised')
    void run({ kind: 'create', text: `Creating ${path}` }, async () =>
      onOpened(await api.start.create(path), { text, choice, supervised })
    )
  }
  const pickFolder = (): void => {
    void api?.start.pickFolder().then(setFolder, () => undefined)
  }
  const clone = (from: string, path: string, name: string): void => {
    setCloneOpen(false)
    if (api) {
      cancelAsked.current = false
      void run({ kind: 'clone', name }, async () => {
        const result = await api.start.clone(from, path)
        // A clone that was complete already still opens, so only the result tells whether it was canceled.
        if (left.current && !result.ok && result.canceled) {
          onCloneDropped(name)
        }
        await onOpened(result)
      })
    }
  }
  const cancelClone = (): void => {
    if (canceling) {
      return
    }
    setCanceling(true)
    cancelAsked.current = true
    void api?.start.cancelClone().catch(() => setCanceling(false))
  }

  return (
    <div className={dragged ? 'start-screen start-screen--dragged' : 'start-screen'}>
      <div className="start-screen__column">
        <h1 id={headingId} className="start-screen__title">
          <span className="start-screen__prompt" aria-hidden="true">
            &gt;
          </span>{' '}
          What do you want to build?
        </h1>
        <div className="start-composer">
          <div className="start-composer__body">
            <textarea
              ref={input}
              className="start-composer__input"
              aria-labelledby={headingId}
              placeholder="Describe a new Next.js app, or open one below"
              spellCheck={false}
              value={text}
              readOnly={busy}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (isPressed(event, sendKey) && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  send()
                }
              }}
            />
            <p className="start-screen__hint" role="status">
              {!described ? null : tooLong ? (
                <span className="start-screen__problem">
                  A message can have {MESSAGE_LIMIT.toLocaleString('en-US')} characters.
                </span>
              ) : agents.adapters && !choice ? (
                'Sign in to an agent below to start a project.'
              ) : (
                <PlannedFolder plan={plan} />
              )}
            </p>
          </div>
          <div className="start-composer__footer">
            <Select
              label="Where the new folder goes"
              value={folder?.path ?? ''}
              placeholder="New folder"
              disabled={busy || !folder}
              options={[
                ...(folder ? [{ value: folder.path, label: `New folder in ${folder.label}` }] : []),
                { value: CHOOSE_FOLDER, label: 'Choose another folder' }
              ]}
              onValueChange={(value) => {
                if (value === CHOOSE_FOLDER) {
                  pickFolder()
                }
              }}
            />
            <Select
              label="Model"
              value={choice ? valueOf(choice.provider, choice.model) : ''}
              placeholder={agents.adapters === null && !agents.failed ? 'Checking agents' : 'No agent ready'}
              disabled={busy || !choice}
              options={modelOptions}
              onValueChange={(value) => {
                const picked = choices.find((entry) => valueOf(entry.adapter.provider, entry.model) === value)
                if (picked) {
                  const { provider } = picked.adapter
                  // The effort stays when the new model has it.
                  choose(fitChoice({ provider, model: picked.model, effort: choice?.effort }, picked.adapter, customModels))
                }
              }}
            />
            {choice && model?.efforts?.length ? (
              <Select
                label="Effort"
                value={choice.effort ?? ''}
                disabled={busy}
                options={[
                  ...(model.defaultEffort ? [] : [{ value: '', label: 'Default' }]),
                  ...model.efforts.map((effort) => ({
                    value: effort,
                    label: effort.charAt(0).toUpperCase() + effort.slice(1)
                  }))
                ]}
                onValueChange={(value) => choose({ ...choice, effort: value || undefined })}
              />
            ) : null}
            <button
              type="button"
              className="start-composer__send"
              aria-label="Create the project"
              title="Create the project"
              aria-disabled={!canSend || undefined}
              onClick={send}
            >
              <ArrowUpIcon size={16} />
            </button>
          </div>
        </div>
        <div className="start-screen__actions">
          <Button
            kind="secondary"
            className="start-screen__button"
            aria-disabled={busy || undefined}
            onClick={() => void run({ kind: 'open' }, onOpenFolder)}
          >
            Open a folder
          </Button>
          <Button
            kind="secondary"
            className="start-screen__button"
            aria-disabled={busy || undefined}
            onClick={() => setCloneOpen(!busy)}
          >
            Clone from GitHub
          </Button>
          <Button
            kind="secondary"
            className="start-screen__button"
            aria-disabled={busy || undefined}
            onClick={() =>
              void run({ kind: 'sample', text: 'Copying the sample project' }, async () => {
                if (api) {
                  await onOpened(await api.start.sample())
                }
              })
            }
          >
            Try the sample project
          </Button>
        </div>
        {work?.kind === 'clone' && progress?.cloned ? (
          <p className="start-screen__work" role="status">
            {work.name} is cloned. Opening the project
          </p>
        ) : work?.kind === 'clone' ? (
          <div className="start-screen__work">
            <span role="status">
              {canceling ? `Canceling the clone of ${work.name}` : `Cloning ${work.name}`}
            </span>
            {canceling ? null : (
              <>
                <progress
                  className="start-screen__progress"
                  aria-label={`Clone of ${work.name}`}
                  max={100}
                  value={progress?.percent ?? undefined}
                />
                <span className="start-state">
                  {progress ? [progress.step, progress.percent === null ? '' : `${progress.percent}%`].join(' ').trim() : 'Connecting'}
                </span>
              </>
            )}
            <Button
              kind="secondary"
              className="start-screen__button"
              aria-disabled={canceling || undefined}
              onClick={cancelClone}
            >
              Cancel
            </Button>
          </div>
        ) : work && 'text' in work ? (
          <p className="start-screen__work" role="status">
            {work.text}
          </p>
        ) : error && !busy ? (
          <p className="start-screen__work start-screen__problem" role="alert">
            {error}
          </p>
        ) : null}
        <div className="start-screen__lists">
          <section>
            <h2 className="start-screen__heading">Recent</h2>
            {recents && recents.length > 0 ? (
              <RecentProjects
                projects={recents}
                runs={runs}
                busy={busy}
                onOpen={(path) => void run({ kind: 'open' }, () => onOpenRecent(path))}
                onForget={async (path) => {
                  if (api) {
                    takeRecents(await api.start.forget(path))
                  }
                }}
              />
            ) : recents ? (
              <p className="start-screen__empty">Projects that you open are listed here.</p>
            ) : null}
          </section>
          <section>
            <h2 className="start-screen__heading">Agents on this computer</h2>
            <Agents agents={agents} />
          </section>
        </div>
        {children}
      </div>
      <CloneDialog
        api={api}
        open={cloneOpen}
        address={address}
        folder={folder}
        attempt={attempt}
        onAddressChange={setAddress}
        onPickFolder={pickFolder}
        onClone={clone}
        onClose={() => setCloneOpen(false)}
      />
    </div>
  )
}
