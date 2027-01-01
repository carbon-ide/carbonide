import { useLayoutEffect, useState } from 'react'
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EMPTY_CAPABILITIES,
  VENDOR_LOGIN_HINTS,
  type AdapterDescriptor,
  type AdapterLoginState,
  type VendorProvider
} from '../../shared/adapters'
import type { AgentRunSnapshot, CarbonideApi, ProjectOpenResult } from '../../shared/ipc'
import type { CloneProgress } from '../../shared/start'
import { DEFAULT_CHAT_PREFERENCES, type ChatPreferences } from '../../shared/threads'
import { ADDED, stubAgentsApi } from './agents.fixtures'
import { stubChatApi } from './chat.fixtures'
import { stubStartApi } from './start.fixtures'
import { connectedAgent, openedText, StartScreen, useAgentList } from './StartScreen'

function vendor(provider: VendorProvider, state: AdapterLoginState = 'ready'): AdapterDescriptor {
  return {
    provider,
    available: state === 'ready' || state === 'missing',
    capabilities: {
      ...EMPTY_CAPABILITIES,
      permissionModes: ['supervised'],
      models:
        provider === 'claude'
          ? [
              { id: 'opus', label: 'Opus 5.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
              { id: 'haiku', label: 'Haiku 5.5' }
            ]
          : []
    },
    login: { provider, state, hint: state === 'ready' ? null : VENDOR_LOGIN_HINTS[provider] }
  }
}

function runOf(projectRoot: string, fields: Partial<AgentRunSnapshot>): AgentRunSnapshot {
  return {
    id: projectRoot,
    projectRoot,
    canonicalRoot: projectRoot,
    cwd: '/runs/a',
    isolation: 'worktree',
    warning: null,
    status: 'running',
    changed: [],
    changes: [],
    settled: null,
    copyLeft: false,
    backups: [],
    projectMissing: false,
    ...fields
  }
}

type Setup = {
  adapters?: AdapterDescriptor[]
  runs?: AgentRunSnapshot[]
  sendKey?: string
  change?: (start: ReturnType<typeof stubStartApi>) => void
  added?: ReturnType<typeof stubAgentsApi>['api']
}

const OPUS: ChatPreferences = { ...DEFAULT_CHAT_PREFERENCES, lastChoice: { provider: 'claude', model: 'opus', effort: 'medium' } }

function setup({ adapters = [vendor('claude'), vendor('codex')], runs = [], sendKey = 'Enter', change, added }: Setup = {}) {
  const start = stubStartApi()
  change?.(start)
  const chat = stubChatApi().api
  chat.options.mockResolvedValue(adapters)
  const api = { start, chat, agents: added } as unknown as CarbonideApi
  const onOpened = vi.fn()
  const onOpenFolder = vi.fn(async () => undefined)
  const onOpenRecent = vi.fn(async (_path: string) => undefined)
  const onRecents = vi.fn()
  const onCloneDropped = vi.fn()
  let preferences = OPUS
  let firstFocus: Element | null = null
  function Window() {
    const [chatPreferences, setPreferences] = useState(OPUS)
    const [error, setError] = useState<string | null>(null)
    preferences = chatPreferences
    // Runs in the commit that puts the screen on the page, before any useEffect.
    useLayoutEffect(() => {
      firstFocus = document.activeElement
    }, [])
    const agents = useAgentList(chat, true)
    // Stays the same between renders, as in the window.
    const [showOpened] = useState(() => async (result: ProjectOpenResult, first?: unknown): Promise<void> => {
      onOpened(result, first)
      setError(result.ok || result.canceled ? null : result.error)
    })
    return (
      <>
        <StartScreen
          api={api}
          error={error}
          runs={runs}
          agents={agents}
          preferences={chatPreferences}
          savePreferences={setPreferences}
          sendKey={sendKey}
          takesFocus
          onOpenFolder={onOpenFolder}
          onOpenRecent={onOpenRecent}
          onOpened={showOpened}
          onRecents={onRecents}
          onCloneDropped={onCloneDropped}
        />
        <output>{connectedAgent(agents, chatPreferences)}</output>
      </>
    )
  }
  const view = render(<Window />)
  return {
    ...view,
    start,
    chat,
    onOpened,
    onOpenFolder,
    onOpenRecent,
    onRecents,
    onCloneDropped,
    preferences: () => preferences,
    firstFocus: () => firstFocus,
    user: userEvent.setup()
  }
}

const message = (): HTMLElement => screen.getByRole('textbox', { name: 'What do you want to build?' })
const sendButton = (): HTMLElement => screen.getByRole('button', { name: 'Create the project' })
const button = (name: string): HTMLElement => screen.getByRole('button', { name })

afterEach(() => vi.useRealTimers())

describe('a new project', () => {
  it('has the focus in the message field as soon as the field is on the page', () => {
    const { firstFocus } = setup()
    expect(firstFocus()).toBe(message())
  })

  it('shows the exact folder first, and then creates it with the message and the choice', async () => {
    const { user, start, onOpened } = setup()
    expect(message()).toHaveFocus()
    expect(sendButton()).toHaveAttribute('aria-disabled', 'true')
    await screen.findByText('Opus 5.6', { selector: '.ui-select__value' })
    expect(await screen.findByRole('combobox', { name: 'Where the new folder goes' })).toHaveTextContent(
      'New folder in ~/projects'
    )
    await user.type(message(), 'Build a recipe box')
    expect(await screen.findByText('/home/me/projects/recipe-box')).toBeInTheDocument()
    expect(start.create).not.toHaveBeenCalled()

    await user.keyboard('{Enter}')
    expect(start.create).toHaveBeenCalledExactlyOnceWith('/home/me/projects/recipe-box')
    expect(onOpened).toHaveBeenCalledExactlyOnceWith(
      { ok: true, root: '/home/me/projects/recipe-box' },
      { text: 'Build a recipe box', choice: { provider: 'claude', model: 'opus', effort: 'medium' }, supervised: true }
    )
  })

  it('does not send before the folder is known, or without text', async () => {
    let answer: (path: string) => void = () => undefined
    const { user, start } = setup({
      change: (api) =>
        api.plan.mockImplementation(
          () => new Promise((resolve) => (answer = (path) => resolve({ ok: true, path })))
        )
    })
    await screen.findByText('Opus 5.6', { selector: '.ui-select__value' })
    await user.click(message())
    await user.keyboard('   {Enter}')
    expect(start.plan).not.toHaveBeenCalled()
    await user.type(message(), 'Shop{Enter}')
    await user.click(sendButton())
    expect(start.create).not.toHaveBeenCalled()
    await act(async () => answer('/home/me/projects/shop'))
    await user.click(sendButton())
    expect(start.create).toHaveBeenCalledExactlyOnceWith('/home/me/projects/shop')
  })

  it('keeps the text when the folder got files in the meantime, and offers the next one', async () => {
    const { user, start } = setup({
      change: (api) => {
        api.create.mockResolvedValue({ ok: false, canceled: false, error: '/home/me/projects/shop already has files.' })
        api.plan.mockResolvedValueOnce({ ok: true, path: '/home/me/projects/shop' })
        api.plan.mockResolvedValue({ ok: true, path: '/home/me/projects/shop-2' })
      }
    })
    await screen.findByText('Opus 5.6', { selector: '.ui-select__value' })
    // One change, so the folder is planned once.
    fireEvent.change(message(), { target: { value: 'Shop' } })
    await screen.findByText('/home/me/projects/shop')
    await user.click(sendButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('already has files')
    expect(message()).toHaveValue('Shop')
    expect(await screen.findByText('/home/me/projects/shop-2')).toBeInTheDocument()
    expect(start.create).toHaveBeenCalledOnce()
  })

  it('takes another place, model and effort with the keyboard', async () => {
    const { user, start, preferences } = setup()
    await screen.findByText('Opus 5.6', { selector: '.ui-select__value' })
    fireEvent.change(message(), { target: { value: 'Shop' } })
    await user.tab()
    expect(screen.getByRole('combobox', { name: 'Where the new folder goes' })).toHaveFocus()
    await user.keyboard('{Enter}{ArrowDown}{Enter}')
    expect(start.pickFolder).toHaveBeenCalledOnce()
    expect(await screen.findByText('New folder in /work', { selector: '.ui-select__value' })).toBeInTheDocument()
    // The folder is checked again for the new place.
    await waitFor(() => expect(start.plan).toHaveBeenCalledTimes(2))

    await user.tab()
    await user.tab()
    expect(screen.getByRole('combobox', { name: 'Effort' })).toHaveFocus()
    await user.keyboard('{Enter}{ArrowDown}{Enter}')
    expect(preferences().lastChoice).toEqual({ provider: 'claude', model: 'opus', effort: 'high' })
    await user.tab({ shift: true })
    await user.keyboard('{Enter}{ArrowDown}{Enter}')
    expect(preferences().lastChoice).toEqual({ provider: 'claude', model: 'haiku' })
    expect(screen.queryByRole('combobox', { name: 'Effort' })).not.toBeInTheDocument()
  })

  it('follows the key that sends', async () => {
    const { user, start } = setup({ sendKey: 'Mod+Enter' })
    await screen.findByText('Opus 5.6', { selector: '.ui-select__value' })
    await user.type(message(), 'Shop{Enter}')
    await screen.findByText('/home/me/projects/shop')
    expect(start.create).not.toHaveBeenCalled()
    await user.keyboard('{Control>}{Enter}{/Control}')
    expect(start.create).toHaveBeenCalledOnce()
  })

  it('cannot start without an agent, and says why', async () => {
    const { user, start } = setup({ adapters: [vendor('claude', 'missing'), vendor('codex', 'unavailable')] })
    expect(await screen.findByText('No agent ready')).toBeInTheDocument()
    await user.type(message(), 'Shop{Enter}')
    expect(screen.getByText('Add an agent below and sign in to start a project.')).toBeInTheDocument()
    expect(start.create).not.toHaveBeenCalled()
  })
})

describe('the other ways to start', () => {
  it('opens a folder and the sample project, one at a time', async () => {
    let finish: (result: ProjectOpenResult) => void = () => undefined
    const { user, start, onOpenFolder, onOpened } = setup({
      change: (api) => api.sample.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
    })
    await user.click(button('Open a folder'))
    expect(onOpenFolder).toHaveBeenCalledOnce()
    await user.click(button('Try the sample project'))
    expect(screen.getByText('Copying the sample project')).toBeInTheDocument()
    await user.click(button('Try the sample project'))
    await user.click(button('Open a folder'))
    await user.click(button('Clone from GitHub'))
    expect(start.sample).toHaveBeenCalledOnce()
    expect(onOpenFolder).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await act(async () => finish({ ok: true, root: '/copy' }))
    expect(onOpened).toHaveBeenCalledExactlyOnceWith({ ok: true, root: '/copy' }, undefined)
  })

  it('says so when the app does not answer, and can go on', async () => {
    const { user, start } = setup({ change: (api) => api.sample.mockRejectedValue(new Error('gone')) })
    await user.click(button('Try the sample project'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Carbonide did not answer.')
    await user.click(button('Try the sample project'))
    expect(start.sample).toHaveBeenCalledTimes(2)
  })

  function drop(files: File[], types = ['Files']): Event {
    const event = createEvent.drop(document.body, { dataTransfer: { files, types } })
    fireEvent(document.body, event)
    return event
  }

  it('opens a dropped folder, but not two, and leaves dropped text alone', async () => {
    const { start, onOpened } = setup()
    const [shop, other] = [new File([], 'shop'), new File([], 'other')]
    await act(async () => void drop([shop, other]))
    expect(screen.getByRole('alert')).toHaveTextContent('Drop only one folder.')
    let event: Event | undefined
    await act(async () => void (event = drop([shop])))
    expect(event?.defaultPrevented).toBe(true)
    expect(start.openDropped).toHaveBeenCalledExactlyOnceWith(shop)
    expect(onOpened).toHaveBeenLastCalledWith({ ok: true, root: '/tmp/dropped' }, undefined)
    expect(drop([], ['text/plain']).defaultPrevented).toBe(false)
  })
})

describe('a clone', () => {
  const ADDRESS = 'https://github.com/owner/shop'
  function slowClone() {
    let finish: (result: ProjectOpenResult) => void = () => undefined
    let report: (progress: CloneProgress) => void = () => undefined
    const change = (api: ReturnType<typeof stubStartApi>): void => {
      api.clone.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
      api.onCloneProgress.mockImplementation((listener) => {
        report = listener
        return () => undefined
      })
    }
    return {
      change,
      finish: (result: ProjectOpenResult) => act(async () => finish(result)),
      report: (progress: CloneProgress) => act(async () => report(progress))
    }
  }

  it.each([
    ['file:///etc', 'https://'],
    ['--upload-pack=touch', 'not the address'],
    ['https://token@github.com/owner/shop', 'token']
  ])('does not start for %s', async (address, reason) => {
    const { user, start } = setup()
    await user.click(button('Clone from GitHub'))
    const dialog = within(screen.getByRole('dialog', { name: 'Clone from GitHub' }))
    expect(dialog.getByLabelText('Repository address')).toHaveFocus()
    await user.type(dialog.getByLabelText('Repository address'), `${address}{Enter}`)
    expect(dialog.getByRole('status')).toHaveTextContent(reason)
    await user.click(dialog.getByRole('button', { name: 'Clone' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(start.clone).not.toHaveBeenCalled()
  })

  it('shows the folder, the progress, and opens the project', async () => {
    const { change, finish, report } = slowClone()
    const { user, start, onOpened } = setup({ change })
    await user.click(button('Clone from GitHub'))
    await user.type(screen.getByLabelText('Repository address'), ADDRESS)
    expect(await screen.findByText('/home/me/projects/shop')).toBeInTheDocument()
    await user.click(button('Choose folder'))
    expect(await screen.findByText('New folder in /work', { selector: 'span:not(.ui-select__value)' })).toBeInTheDocument()
    await screen.findByText('/home/me/projects/shop')
    await user.click(button('Clone'))
    expect(start.clone).toHaveBeenCalledExactlyOnceWith(ADDRESS, '/home/me/projects/shop')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    expect(screen.getByText('Connecting')).toBeInTheDocument()
    await report({ step: 'Counting objects', percent: null })
    expect(screen.getByRole('progressbar', { name: 'Clone of shop' })).not.toHaveAttribute('value')
    await report({ step: 'Receiving objects', percent: 45 })
    expect(screen.getByText('Receiving objects 45%')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Clone of shop' })).toHaveAttribute('value', '45')
    await finish({ ok: true, root: '/work/shop' })
    expect(onOpened).toHaveBeenCalledExactlyOnceWith({ ok: true, root: '/work/shop' }, undefined)
  })

  it('can be canceled, and stays until everything is removed', async () => {
    const { change, finish } = slowClone()
    const { user, start } = setup({ change })
    await user.click(button('Clone from GitHub'))
    await user.type(screen.getByLabelText('Repository address'), ADDRESS)
    await screen.findByText('/home/me/projects/shop')
    await user.keyboard('{Enter}')
    await user.click(button('Cancel'))
    await user.click(button('Cancel'))
    expect(start.cancelClone).toHaveBeenCalledOnce()
    expect(screen.getByText('Canceling the clone of shop')).toBeInTheDocument()
    await finish({ ok: false, canceled: true })
    expect(screen.queryByText('Canceling the clone of shop')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(button('Open a folder')).not.toHaveAttribute('aria-disabled')
  })

  it('cannot be canceled any more while its project opens', async () => {
    const { change, finish, report } = slowClone()
    const { user } = setup({ change })
    await user.click(button('Clone from GitHub'))
    await user.type(screen.getByLabelText('Repository address'), ADDRESS)
    await screen.findByText('/home/me/projects/shop')
    await user.keyboard('{Enter}')
    // This click came too late.
    await user.click(button('Cancel'))
    await report({ step: 'Opening the project', percent: null, cloned: true })
    expect(screen.getByText('shop is cloned. Opening the project')).toBeInTheDocument()
    expect(screen.queryByText('Canceling the clone of shop')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    await finish({ ok: true, root: '/home/me/projects/shop' })
    expect(screen.queryByText('shop is cloned. Opening the project')).not.toBeInTheDocument()
  })

  it('says why it failed, and keeps the address for another try', async () => {
    const { user } = setup({
      change: (api) =>
        api.clone.mockResolvedValue({ ok: false, canceled: false, error: 'fatal: repository not found' })
    })
    await user.click(button('Clone from GitHub'))
    await user.type(screen.getByLabelText('Repository address'), ADDRESS)
    await screen.findByText('/home/me/projects/shop')
    await user.click(button('Clone'))
    expect(await screen.findByRole('alert')).toHaveTextContent('fatal: repository not found')
    await user.click(button('Clone from GitHub'))
    expect(screen.getByLabelText('Repository address')).toHaveValue(ADDRESS)
  })

  it.each([
    ['is canceled, and says so, when another project opens from the menu', false, { ok: false, canceled: true }, 1],
    ['says nothing about it when the user canceled it before that', true, { ok: false, canceled: true }, 0],
    ['says nothing about it when it was complete by then', false, { ok: true, root: '/home/me/projects/shop' }, 0]
  ] as const)('%s', async (_name, cancels, result, told) => {
    const { change, finish } = slowClone()
    const { user, start, unmount, onCloneDropped } = setup({ change })
    await user.click(button('Clone from GitHub'))
    await user.type(screen.getByLabelText('Repository address'), ADDRESS)
    await screen.findByText('/home/me/projects/shop')
    await user.click(button('Clone'))
    if (cancels) {
      await user.click(button('Cancel'))
    }
    unmount()
    expect(start.cancelClone).toHaveBeenCalled()
    await finish(result)
    expect(onCloneDropped.mock.calls).toEqual(told ? [['shop']] : [])
  })
})

describe('recent projects', () => {
  const listed = ['/p/review', '/p/busy', '/p/gone', '/p/quiet'].map((path) => ({
    path,
    openedAt: null,
    missing: path === '/p/gone'
  }))

  it('show their state, open with the keyboard, and a missing one can be removed', async () => {
    const { user, start, onOpenRecent, onRecents } = setup({
      runs: [
        runOf('/p/review', { status: 'review', changes: [{ path: 'a.ts', kind: 'edited' }] }),
        runOf('/p/busy', {})
      ],
      change: (api) => {
        api.recents.mockResolvedValue(listed)
        api.forget.mockResolvedValue(listed.filter(({ missing }) => !missing))
      }
    })
    const list = within(await screen.findByRole('list', { name: 'Recent projects' }))
    expect(list.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'review1 change to review',
      'busyWorking',
      'goneFolder is missingRemove',
      'quietOpened earlier'
    ])
    const [first, second] = list.getAllByRole('button')
    act(() => first?.focus())
    await user.keyboard('{ArrowDown}')
    expect(second).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onOpenRecent).toHaveBeenCalledExactlyOnceWith('/p/busy')

    await user.keyboard('{ArrowDown}')
    expect(list.getByRole('button', { name: 'Remove gone from the list' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(start.forget).toHaveBeenCalledExactlyOnceWith('/p/gone')
    expect(onRecents).toHaveBeenCalledExactlyOnceWith(['/p/review', '/p/busy', '/p/quiet'])
    await waitFor(() => expect(list.getByRole('button', { name: /quiet/ })).toHaveFocus())
  })

  it('name the folder above when two have the same name', async () => {
    setup({
      change: (api) =>
        api.recents.mockResolvedValue(['/a/shop', '/b/shop', '/b/site'].map((path) => ({ path, openedAt: null, missing: false })))
    })
    expect(await screen.findByText('a/shop')).toBeInTheDocument()
    expect(screen.getByText('b/shop')).toBeInTheDocument()
    expect(screen.getByText('site')).toBeInTheDocument()
  })

  it('say when they were opened', () => {
    const at = (day: number, hour = 9): number => new Date(2026, 5, day, hour).getTime()
    const now = at(17)
    expect(openedText(at(17, 1), now)).toBe('Opened today')
    expect(openedText(at(16, 23), now)).toBe('Opened yesterday')
    expect(openedText(at(15), now)).toBe('Opened Monday')
    expect(openedText(at(10), now)).toBe('Opened Jun 10')
    expect(openedText(new Date(2025, 5, 10).getTime(), now)).toBe('Opened Jun 10, 2025')
    expect(openedText(null, now)).toBe('Opened earlier')
  })

  it.each([
    ['starts', [2026, 2, 28]],
    ['ends', [2026, 9, 24]]
  ] as const)('count whole days when summer time %s in London', (_name, [year, month, day]) => {
    vi.stubEnv('TZ', 'Europe/London')
    try {
      const at = (days: number): number => new Date(year, month, day + days, 9).getTime()
      // Proves that the time zone is used: the night between these days has 23 or 25 hours.
      expect(at(1) - at(0)).not.toBe(24 * 60 * 60 * 1000)
      expect(openedText(at(0), at(0))).toBe('Opened today')
      expect(openedText(at(0), at(1))).toBe('Opened yesterday')
      expect(openedText(at(0), at(2))).toBe('Opened Saturday')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('the agents', () => {
  it('show their real state with the steps to sign in or install', async () => {
    const { user, chat } = setup({ adapters: [vendor('claude'), vendor('codex', 'unavailable'), vendor('cursor', 'missing')] })
    const list = within(screen.getByRole('list', { name: 'Agents on this computer' }))
    const rows = (): Array<string | null> => list.getAllByRole('listitem').map((row) => row.textContent)
    expect(rows()).toEqual(['Claude CodeChecking', 'CodexChecking', 'CursorChecking'])
    await waitFor(() => expect(rows()).toEqual(['Claude CodeConnected', 'CodexSet up', 'CursorSign in']))
    expect(document.querySelector('output')).toHaveTextContent('Claude Code')

    await user.click(list.getByRole('button', { name: 'Set up Codex' }))
    expect(screen.getByRole('dialog', { name: 'Set up Codex' })).toHaveTextContent(VENDOR_LOGIN_HINTS.codex)
    await user.click(button('Close'))
    await user.click(list.getByRole('button', { name: 'Sign in to Cursor' }))
    expect(screen.getByRole('dialog', { name: 'Sign in to Cursor' })).toHaveTextContent(VENDOR_LOGIN_HINTS.cursor)
    chat.options.mockResolvedValue([vendor('claude'), vendor('codex'), vendor('cursor')])
    await user.click(button('Check again'))
    await waitFor(() => expect(rows()).toEqual(['Claude CodeConnected', 'CodexConnected', 'CursorConnected']))
  })

  it('say when one is not added', async () => {
    setup({ adapters: [vendor('claude', 'not-added'), vendor('codex', 'not-added'), vendor('cursor', 'missing')] })
    const list = within(screen.getByRole('list', { name: 'Agents on this computer' }))
    const rows = (): Array<string | null> => list.getAllByRole('listitem').map((row) => row.textContent)
    await waitFor(() => expect(rows()).toEqual(['Claude CodeNot addedSet up', 'CodexNot addedSet up', 'CursorSign in']))
  })

  it('say that one is not added next to the button that adds it', async () => {
    const { api: added, publish } = stubAgentsApi({ claude: {}, codex: {}, cursor: { ...ADDED, state: 'outdated' } })
    const { chat } = setup({ added, adapters: [vendor('claude', 'not-added'), vendor('codex', 'not-added'), vendor('cursor', 'not-added')] })
    const list = within(screen.getByRole('list', { name: 'Agents on this computer' }))
    const rows = (): Array<string | null> => list.getAllByRole('listitem').map((row) => row.textContent)
    await waitFor(() => expect(rows()).toEqual(['Claude CodeNot addedAdd', 'CodexNot addedAdd', 'CursorUpdate']))
    publish('claude', { work: { step: 'download', percent: 10 } })
    expect(rows()[0]).toBe('Claude CodeAdding 10%')
    chat.options.mockResolvedValue([vendor('claude'), vendor('codex', 'not-added'), vendor('cursor', 'not-added')])
    publish('claude', { ...ADDED, work: null })
    await waitFor(() => expect(rows()[0]).toBe('Claude CodeConnected'))
  })

  it('can be added, and are connected without a restart', async () => {
    const { api: added, publish } = stubAgentsApi({ claude: {}, codex: { offered: null }, cursor: { ...ADDED, state: 'outdated' } })
    const { user, chat } = setup({ added, adapters: [vendor('claude', 'unavailable'), vendor('codex', 'unavailable'), vendor('cursor', 'unavailable')] })
    const list = within(screen.getByRole('list', { name: 'Agents on this computer' }))
    const rows = (): Array<string | null> => list.getAllByRole('listitem').map((row) => row.textContent)
    await waitFor(() => expect(rows()).toEqual(['Claude CodeAdd', 'CodexNot for this system', 'CursorUpdate']))
    await user.click(list.getByRole('button', { name: 'Add Claude Code' }))
    await user.click(await screen.findByRole('button', { name: 'Download' }))
    expect(added.add).toHaveBeenCalledExactlyOnceWith('claude', false)
    chat.options.mockResolvedValue([vendor('claude'), vendor('codex', 'unavailable'), vendor('cursor', 'unavailable')])
    publish('claude', ADDED)
    expect(await screen.findByText('Claude Code is ready.')).toBeInTheDocument()
    await user.click(button('Done'))
    expect(rows()[0]).toBe('Claude CodeConnected')
    // A repair from the settings.
    publish('claude', { work: { step: 'download', percent: 10 } })
    expect(rows()[0]).toBe('Claude CodeAdding 10%')
    publish('claude', { work: null })
    expect(rows()[0]).toBe('Claude CodeConnected')
  })

  it('say when they could not be checked', async () => {
    const { user, chat } = setup({ adapters: [] })
    expect(await screen.findByText('The agents could not be checked.')).toBeInTheDocument()
    expect(screen.getAllByText('Not known')).toHaveLength(3)
    chat.options.mockResolvedValue([vendor('claude'), vendor('codex'), vendor('cursor')])
    await user.click(button('Check again'))
    expect(await screen.findAllByText('Connected')).toHaveLength(3)
  })
})
