import { useState } from 'react'
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  EMPTY_CAPABILITIES,
  VENDOR_PROVIDERS,
  type AdapterDescriptor,
  type AdapterLoginState,
  type VendorProvider
} from '../../shared/adapters'
import type { AgentResult, AgentState } from '../../shared/agents'
import { AgentButton, AgentSettings, MissingAgentRows, sizeText } from './Agents'
import { ADDED, OFFER, stubAgentsApi } from './agents.fixtures'
import { useAgentStates } from './agentStates'

function adapter(provider: VendorProvider, state: AdapterLoginState): AdapterDescriptor {
  return {
    provider,
    available: state !== 'unavailable',
    capabilities: { ...EMPTY_CAPABILITIES, permissionModes: ['supervised'] },
    login: { provider, state, hint: state === 'ready' ? null : `The hint of ${provider}.` }
  }
}

function setup(
  part: 'button' | 'settings' | 'rows',
  states: Partial<Record<VendorProvider, Partial<AgentState>>>,
  logins: Partial<Record<VendorProvider, AdapterLoginState>> = {}
) {
  const { api, publish } = stubAgentsApi(states)
  const now = { ...logins }
  const refreshed = vi.fn()
  const opened = vi.fn()
  function Page() {
    const read = (): AdapterDescriptor[] => VENDOR_PROVIDERS.map((provider) => adapter(provider, now[provider] ?? 'unavailable'))
    const [adapters, setAdapters] = useState(read)
    const refresh = (): void => {
      refreshed()
      setAdapters(read())
    }
    const known = useAgentStates(api, refresh)
    const common = { api, loading: false, refresh }
    if (part === 'settings') {
      return <AgentSettings {...common} states={known} adapters={adapters} />
    }
    if (part === 'rows') {
      return <MissingAgentRows states={known} adapters={adapters} onOpen={opened} />
    }
    const state = known?.find(({ provider }) => provider === 'claude')
    return state ? <AgentButton {...common} provider="claude" state={state} adapter={adapters[0]} /> : null
  }
  render(<Page />)
  return { api, publish, refreshed, opened, logins: now, user: userEvent.setup() }
}

const button = (name: string) => screen.getByRole('button', { name })
const dialog = () => screen.getByRole('dialog')

it('names a size in a way that people read', () => {
  expect([null, 20_000, 83_400_000].map(sizeText)).toEqual(['an unknown size', 'less than 1 MB', '83 MB'])
})

describe('adding an agent', () => {
  it('asks before the download, and leads to the sign-in in the same place', async () => {
    const { api, publish, logins, user } = setup('button', { claude: {} })
    let added: (result: AgentResult) => void = () => undefined
    api.add.mockImplementation(() => new Promise((resolve) => (added = resolve)))
    await user.click(await screen.findByRole('button', { name: 'Add Claude Code' }))
    await waitFor(() => expect(dialog()).toHaveTextContent('Carbonide downloads 83 MB from registry.npmjs.org to this computer.'))
    expect(dialog()).toHaveTextContent('@test/sdk@2.0.0')
    await user.click(button('Read the terms'))
    expect(api.openTerms).toHaveBeenCalledExactlyOnceWith('claude')
    expect(api.add).not.toHaveBeenCalled()

    await user.click(button('Download'))
    expect(api.add).toHaveBeenCalledExactlyOnceWith('claude', false)
    publish('claude', { work: { step: 'download', percent: 40 } })
    expect(screen.getByRole('progressbar', { name: 'Download of Claude Code' })).toHaveValue(40)
    publish('claude', { work: { step: 'unpack', percent: null } })
    expect(dialog()).toHaveTextContent('Checking and unpacking Claude Code')

    logins.claude = 'missing'
    publish('claude', { ...ADDED, work: null })
    added({ ok: true })
    let signedIn: (result: AgentResult) => void = () => undefined
    api.signIn.mockImplementation(() => new Promise((resolve) => (signedIn = resolve)))
    await user.click(await screen.findByRole('button', { name: 'Sign in with the browser' }))
    expect(dialog()).toHaveTextContent('Sign in to Claude Code in your browser.')
    logins.claude = 'ready'
    signedIn({ ok: true })
    await waitFor(() => expect(dialog()).toHaveTextContent('Claude Code is ready.'))
    expect(dialog()).toHaveAccessibleName('Add Claude Code')
    await user.click(button('Done'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('can be canceled, or go on while the dialog is hidden', async () => {
    const { api, publish, user } = setup('button', { claude: { work: { step: 'download', percent: 10 } } })
    await user.click(await screen.findByRole('button', { name: 'Show the download of Claude Code' }))
    await user.click(button('Hide'))
    expect(api.cancel).not.toHaveBeenCalled()
    await user.click(button('Show the download of Claude Code'))
    await user.click(button('Cancel the download'))
    expect(api.cancel).toHaveBeenCalledExactlyOnceWith('claude')
    publish('claude', { work: null })
    await waitFor(() => expect(button('Download')).toBeInTheDocument())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('says what went wrong, and tries again', async () => {
    const { api, user } = setup('button', { claude: {} })
    api.offer.mockResolvedValueOnce({ ok: false, error: 'Check the internet connection.' })
    await user.click(await screen.findByRole('button', { name: 'Add Claude Code' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Check the internet connection.')
    await user.click(button('Try again'))
    api.add.mockResolvedValueOnce({ ok: false, error: 'The disk is full.' })
    await user.click(await screen.findByRole('button', { name: 'Download' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The disk is full.')
    await user.click(button('Try again'))
    expect(api.add).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('offers the program that is already installed', async () => {
    const { api, user } = setup('button', { claude: {} })
    api.offer.mockResolvedValue({ ok: true, offer: { ...OFFER, own: { path: '/usr/bin/claude', bytes: 2_000_000 } } })
    await user.click(await screen.findByRole('button', { name: 'Add Claude Code' }))
    const own = await screen.findByRole('checkbox', { name: /already installed: \/usr\/bin\/claude/ })
    expect(own).toBeChecked()
    expect(dialog()).toHaveTextContent('downloads 2 MB')
    await user.click(own)
    expect(dialog()).toHaveTextContent('downloads 83 MB')
    await user.click(own)
    await user.click(button('Download'))
    expect(api.add).toHaveBeenCalledExactlyOnceWith('claude', true)
  })

  it('stops waiting for a sign-in when its dialog goes away', async () => {
    const { api, user } = setup('button', { claude: ADDED }, { claude: 'missing' })
    api.signIn.mockImplementation(() => new Promise(() => undefined))
    await user.click(await screen.findByRole('button', { name: 'Sign in to Claude Code' }))
    await user.click(button('Sign in with the browser'))
    await user.click(button('Close'))
    expect(api.cancelSignIn).toHaveBeenCalledExactlyOnceWith('claude')
  })

  it('names both versions when an update is needed', async () => {
    const { user } = setup('button', { claude: { ...ADDED, state: 'outdated', version: '1.0.0' } })
    await user.click(await screen.findByRole('button', { name: 'Update Claude Code' }))
    expect(dialog()).toHaveTextContent('This Carbonide needs Claude Code 2.0.0. The version on this computer is 1.0.0.')
  })
})

describe('the settings', () => {
  it('list each agent with its version, and remove or repair it', async () => {
    const { api, publish, refreshed, user } = setup('settings', { claude: ADDED, codex: {}, cursor: { offered: null } }, { claude: 'ready' })
    const row = (at: number): HTMLElement => within(screen.getByRole('list', { name: 'Agents' })).getAllByRole('listitem')[at]!
    await waitFor(() => expect(row(0)).toHaveTextContent('Version 2.0.0.Connected'))
    expect(within(row(1)).getByRole('button', { name: 'Add Codex' })).toBeInTheDocument()
    expect(row(2)).toHaveTextContent('Carbonide cannot add it on this system.')
    expect(within(row(2)).queryByRole('button')).not.toBeInTheDocument()

    await user.click(button('Repair Claude Code'))
    await user.click(await screen.findByRole('button', { name: 'Download' }))
    expect(api.add).toHaveBeenCalledExactlyOnceWith('claude', false)
    await user.click(await screen.findByRole('button', { name: 'Done' }))

    await user.click(button('Remove Claude Code'))
    expect(api.remove).not.toHaveBeenCalled()
    await user.click(button('Remove'))
    expect(api.remove).toHaveBeenCalledExactlyOnceWith('claude')
    refreshed.mockClear()
    publish('claude', { state: 'missing', source: null, version: null })
    expect(refreshed).toHaveBeenCalledOnce()
    expect(within(row(0)).getByRole('button', { name: 'Add Claude Code' })).toBeInTheDocument()
  })
})

it('the settings keep the download of a repair in reach when its dialog is hidden', async () => {
  const { api, publish, user } = setup('settings', { claude: ADDED }, { claude: 'ready' })
  await user.click(await screen.findByRole('button', { name: 'Repair Claude Code' }))
  publish('claude', { work: { step: 'download', percent: 10 } })
  await user.click(button('Hide'))
  expect(screen.queryByText('Connected')).not.toBeInTheDocument()
  await user.click(button('Show the download of Claude Code'))
  await user.click(button('Cancel the download'))
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith('claude')
  publish('claude', { work: null })
  expect(screen.getByText('Connected')).toBeInTheDocument()
})

describe('the views that list the agents', () => {
  it('all ask again after a sign-in in one of them', async () => {
    const { user, refreshed } = setup('button', { claude: ADDED }, { claude: 'missing' })
    const other = vi.fn()
    const { api } = stubAgentsApi()
    const { unmount } = renderHook(() => useAgentStates(api, other))
    await user.click(await screen.findByRole('button', { name: 'Sign in to Claude Code' }))
    expect(other).not.toHaveBeenCalled()
    await user.click(button('Sign in with the browser'))
    await waitFor(() => expect(other).toHaveBeenCalledOnce())
    expect(refreshed).toHaveBeenCalledOnce()
    unmount()
    await user.click(await screen.findByRole('button', { name: 'Sign in with the browser' }))
    await waitFor(() => expect(refreshed).toHaveBeenCalledTimes(2))
    expect(other).toHaveBeenCalledOnce()
  })

  it('ask again when an agent was added before the first list arrived', async () => {
    const { api, publish } = stubAgentsApi({ claude: {} })
    let answer: (states: AgentState[]) => void = () => undefined
    api.list.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const changed = vi.fn()
    const { result } = renderHook(() => useAgentStates(api, changed))
    publish('claude', ADDED)
    expect(changed).toHaveBeenCalledOnce()
    await act(async () => answer([]))
    expect(result.current?.[0]).toMatchObject(ADDED)
    expect(changed).toHaveBeenCalledOnce()
  })

  it('do not ask again for the first list', async () => {
    const changed = vi.fn()
    const { api } = stubAgentsApi()
    const { result } = renderHook(() => useAgentStates(api, changed))
    await waitFor(() => expect(result.current).toHaveLength(3))
    expect(changed).not.toHaveBeenCalled()
  })
})

it('a list of agents that are not ready says why, with the next step', async () => {
  const { opened, user } = setup('rows', { claude: {}, codex: { offered: null }, cursor: ADDED }, { cursor: 'missing' })
  expect(await screen.findByText('Claude Code: Not added.')).toBeInTheDocument()
  expect(screen.getByText('Codex: Carbonide cannot add it on this system.')).toBeInTheDocument()
  expect(screen.getAllByRole('button').map((entry) => entry.getAttribute('aria-label'))).toEqual([
    'Add Claude Code',
    'Sign in to Cursor'
  ])
  await user.click(button('Sign in to Cursor'))
  expect(opened).toHaveBeenCalledExactlyOnceWith('cursor')
})
