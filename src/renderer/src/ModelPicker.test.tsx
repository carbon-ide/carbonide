import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
  EMPTY_CAPABILITIES,
  type AdapterDescriptor,
  type AdapterLoginState,
  type VendorProvider
} from '../../shared/adapters'
import type { ChatApi, ChatEvent } from '../../shared/chat'
import { DEFAULT_CHAT_PREFERENCES, type ChatPreferences } from '../../shared/threads'
import { shortcutOf, stepEffort } from './modelChoice'
import { setupRail } from './threads/rail.fixture'

const ROOT = '/tmp/one'

const CAPABILITIES: Record<VendorProvider, Partial<AdapterDescriptor['capabilities']>> = {
  claude: {
    customModels: true,
    usageLimits: true,
    models: [
      {
        id: 'opus',
        label: 'Opus',
        efforts: ['low', 'high', 'max'],
        serviceTiers: [
          { id: 'standard', label: 'Standard' },
          { id: 'fast', label: 'Fast' }
        ]
      },
      { id: 'haiku', label: 'Haiku' }
    ]
  },
  codex: { models: [{ id: 'gpt', label: 'GPT', efforts: ['low', 'medium'], defaultEffort: 'medium' }] },
  cursor: { models: [{ id: 'composer', label: 'Composer' }] }
}

function vendors(states: Partial<Record<VendorProvider, AdapterLoginState>>): AdapterDescriptor[] {
  return (['claude', 'codex', 'cursor'] as const).map((provider) => {
    const state = states[provider] ?? 'missing'
    return {
      provider,
      available: true,
      capabilities: { ...EMPTY_CAPABILITIES, permissionModes: ['supervised'], ...CAPABILITIES[provider] },
      login: { provider, state, hint: state === 'ready' ? null : `Run the ${provider} login.` }
    }
  })
}

async function setup(
  states: Partial<Record<VendorProvider, AdapterLoginState>>,
  initial: Partial<ChatPreferences> = {},
  options: ChatApi['options'] = async () => vendors(states)
) {
  const { api, user, open, preferences, publish } = await setupRail(ROOT, undefined, { options, preferences: initial })
  return {
    api,
    user,
    open,
    preferences,
    pick: async (label: string, option: string) => {
      await user.click(await screen.findByRole('combobox', { name: label }))
      await user.click(screen.getByRole('option', { name: option }))
    },
    send: async (text: string, button = 'Send') => {
      await user.type(screen.getByLabelText('Message'), text)
      await user.click(screen.getByRole('button', { name: button }))
      return api.send.mock.lastCall?.[0]
    },
    emit: (chatId: string, event: ChatEvent['event']) => publish({ chatId, event })
  }
}

/** The titles and agents of the "Compare" threads in a section of the thread list. */
const listed = (section: string) =>
  within(screen.getByRole('region', { name: section }))
    .getAllByRole('button', { name: /^Compare/ })
    .map((row) => row.textContent)

/** What every message has while no folder is known and no other mode is chosen. */
const COMMON = { root: ROOT, folder: null, permissionMode: 'supervised', delegates: true }

const value = async (label: string) => (await screen.findByRole('combobox', { name: label })).textContent

describe('the model picker', () => {
  it('lists only the vendors that are ready', async () => {
    const { user } = await setup({ claude: 'missing', codex: 'ready', cursor: 'ready' })
    await user.click(await screen.findByRole('combobox', { name: 'Provider' }))
    const list = screen.getAllByRole('listbox')[0] as HTMLElement
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual(['Codex', 'Cursor'])
    expect(await value('Provider')).toBe('Codex')
  })

  it("leaves the model and effort to the vendor's own configuration until the user picks a model", async () => {
    const { api, pick, send, emit } = await setup({ codex: 'ready' })
    expect(await value('Model')).toBe('Set in Codex')
    expect(screen.queryByRole('combobox', { name: 'Effort' })).not.toBeInTheDocument()
    const { chatId = '' } = (await send('First')) ?? {}
    expect(api.send).toHaveBeenLastCalledWith({ ...COMMON, chatId, prompt: 'First', provider: 'codex' })
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })

    await pick('Model', 'GPT')
    expect(await value('Effort')).toBe('medium')
    expect(await send('Second')).toMatchObject({ model: 'gpt', effort: 'medium' })
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    await pick('Model', 'Set in Codex')
    await send('Third')
    const history = ['First', 'Second'].map((text) => ({ from: 'user', text }))
    expect(api.send).toHaveBeenLastCalledWith({ ...COMMON, chatId, prompt: 'Third', provider: 'codex', history })
  })

  it('goes back to the model that the thread last used when the provider is changed back', async () => {
    const { pick, send, emit } = await setup({ claude: 'ready', codex: 'ready' })
    await pick('Model', 'Opus')
    await pick('Effort', 'high')
    const { chatId = '' } = (await send('First')) ?? {}
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    await pick('Model', 'Haiku')
    await pick('Provider', 'Codex')
    expect(await value('Model')).toBe('Set in Codex')
    await pick('Provider', 'Claude')
    expect(await value('Model')).toBe('Opus')
    expect(await send('Second')).toMatchObject({ provider: 'claude', model: 'opus', effort: 'high' })
  })

  it('suggests the models to delegate to, and keeps the model of the thread', async () => {
    const { user, send } = await setup({ claude: 'ready', codex: 'ready' })
    await screen.findByRole('combobox', { name: 'Provider' })
    const names = () =>
      within(screen.getByRole('group', { name: 'Models to delegate to' }))
        .getAllByRole('button')
        .map((button) => button.textContent)
    await user.type(screen.getByLabelText('Message'), 'Ask @')
    expect(names()).toContain('@codex/gpt')
    await user.type(screen.getByLabelText('Message'), 'gp')
    expect(names()).toEqual(['@codex/gpt'])
    await user.click(screen.getByRole('button', { name: '@codex/gpt' }))
    expect(screen.getByLabelText('Message')).toHaveFocus()
    expect(screen.queryByRole('group', { name: 'Models to delegate to' })).not.toBeInTheDocument()
    expect(await send('to test it')).toMatchObject({
      prompt: 'Ask @codex/gpt to test it',
      provider: 'claude',
      delegateTo: [{ provider: 'codex', model: 'gpt' }]
    })
  })

  it('keeps the model of a thread that started before the vendors answered', async () => {
    let answer: ((listed: AdapterDescriptor[]) => void) | undefined
    const { api, send, emit } = await setup({}, {}, () => new Promise((resolve) => (answer = resolve)))
    const { chatId = '' } = (await send('First')) ?? {}
    emit(chatId, { type: 'chat.started', runId: 'run', provider: 'claude', branch: null })
    emit(chatId, { type: 'session.started', sessionId: 'a', provider: 'claude', cwd: '/tmp' })
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    await act(async () => answer?.(vendors({ claude: 'ready', codex: 'ready' })))
    await send('Second')
    const history = [{ from: 'user', text: 'First' }]
    expect(api.send).toHaveBeenLastCalledWith({
      ...COMMON,
      chatId,
      prompt: 'Second',
      provider: 'claude',
      runId: 'run',
      history
    })
  })

  it('skips a vendor that allows no permission mode for chat, and says so', async () => {
    const listed = vendors({ codex: 'ready', cursor: 'ready' }).map((adapter) =>
      adapter.provider === 'codex'
        ? { ...adapter, capabilities: { ...adapter.capabilities, permissionModes: ['auto' as const, 'full-access' as const] } }
        : adapter
    )
    const { send } = await setup({}, {}, async () => listed)
    expect(await value('Provider')).toBe('Cursor')
    expect(screen.getByText('Codex allows no permission mode that chat can use.')).toBeInTheDocument()
    expect(await send('Hello')).toMatchObject({ provider: 'cursor' })
  })

  it('cannot send without a login, and says how to sign in', async () => {
    const { api, user } = await setup({})
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Claude: Run the claude login.')
    await user.type(screen.getByLabelText('Message'), 'Hello{Enter}')
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(api.send).not.toHaveBeenCalled()

    api.options.mockResolvedValue(vendors({ cursor: 'ready' }))
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.type(screen.getByLabelText('Message'), '{Enter}')
    expect(api.send).toHaveBeenCalledWith(expect.objectContaining({ provider: 'cursor' }))
  })

  it('leaves the login check to the host when the vendors could not be asked', async () => {
    const { api, send } = await setup({ claude: 'ready' }, { lastChoice: { provider: 'codex', model: 'gpt' } })
    api.options.mockResolvedValue([])
    await screen.findByRole('combobox', { name: 'Provider' })
    api.options.mockRejectedValueOnce(new Error('Host stopped'))
    fireEvent.click(screen.getByText('More model options'))
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByText('The models could not be loaded.')).toBeInTheDocument()
    expect(await send('Hello')).toMatchObject({ provider: 'claude' })
  })

  it('sends the chosen model, effort and speed, and keeps the transcript when the provider changes', async () => {
    const { api, pick, send, emit } = await setup({ claude: 'ready', codex: 'ready' })
    await pick('Model', 'Opus')
    await pick('Effort', 'high')
    await pick('Speed', 'Fast')
    const first = await send('Build it')
    const chatId = first?.chatId ?? ''
    expect(first).toEqual({ ...COMMON, chatId, prompt: 'Build it', provider: 'claude', model: 'opus', effort: 'high', serviceTier: 'fast' })
    emit(chatId, { type: 'session.started', sessionId: 'a', provider: 'claude', cwd: '/tmp' })
    emit(chatId, { type: 'text', sessionId: 'a', text: 'Built.' })
    emit(chatId, { type: 'context-usage', sessionId: 'a', usedTokens: 50_000, maxTokens: 200_000 })
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    expect(screen.getByText('Context: 50k of 200k tokens (25%)')).toBeInTheDocument()

    await pick('Provider', 'Codex')
    await pick('Model', 'GPT')
    const history = [
      { from: 'user', text: 'Build it' },
      { from: 'agent', text: 'Built.' }
    ]
    const second = { ...COMMON, chatId, prompt: 'Test it', provider: 'codex', model: 'gpt', effort: 'medium', history }
    expect(await send('Test it')).toEqual(second)
    expect(api.send).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('log')).toHaveTextContent(/Build it.*Built\..*Test it/)
    emit(chatId, { type: 'session.started', sessionId: 'b', provider: 'codex', cwd: '/tmp' })
    expect(screen.queryByText(/^Context:/)).not.toBeInTheDocument()
  })

  it('does not move a thread to another vendor when its own is signed out', async () => {
    const { api, user, send, emit } = await setup({ claude: 'ready', codex: 'ready' })
    await screen.findByRole('combobox', { name: 'Provider' })
    const { chatId = '' } = (await send('Build it')) ?? {}
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    api.options.mockResolvedValue(vendors({ codex: 'ready' }))
    fireEvent.click(screen.getByText('More model options'))
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('choose another provider')
    await user.type(screen.getByLabelText('Message'), 'More{Enter}')
    expect(api.send).toHaveBeenCalledOnce()
  })

  it('remembers the last choice for new threads, and a project default comes first', async () => {
    const { user, open, pick, preferences } = await setup({ claude: 'ready', codex: 'ready', cursor: 'ready' })
    await pick('Provider', 'Cursor')
    fireEvent.click(screen.getByText('More model options'))
    await user.click(screen.getByRole('checkbox', { name: 'Use for new threads in this project' }))
    await pick('Provider', 'Codex')
    await pick('Model', 'GPT')
    expect(preferences()).toEqual({
      ...DEFAULT_CHAT_PREFERENCES,
      lastChoice: { provider: 'codex', model: 'gpt', effort: 'medium' },
      projectChoices: { [ROOT]: { provider: 'cursor' } }
    })
    await open('/tmp/two')
    expect(await value('Provider')).toBe('Codex')
    await open(ROOT)
    expect(await value('Provider')).toBe('Cursor')
  })

  it('adds a model that the vendor does not list', async () => {
    const { user, send, preferences, pick } = await setup({ claude: 'ready', cursor: 'ready' })
    fireEvent.click(await screen.findByText('More model options'))
    await user.type(screen.getByLabelText('Other Claude model ID'), 'claude-next')
    await user.type(screen.getByLabelText('Display name'), 'Next')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(preferences().customModels).toEqual([{ provider: 'claude', id: 'claude-next', label: 'Next' }])
    expect(await value('Model')).toBe('Next')
    expect(await send('Hello')).toMatchObject({ provider: 'claude', model: 'claude-next' })

    await user.click(screen.getByRole('button', { name: 'Remove this model' }))
    expect(await value('Model')).toBe('Set in Claude')
    // Cursor takes only the models it lists.
    await pick('Provider', 'Cursor')
    expect(screen.queryByRole('button', { name: 'Add' })).not.toBeInTheDocument()
  })

  it('starts one thread for each chosen model with the same prompt', async () => {
    const { api, user, pick, send, emit } = await setup({ claude: 'ready', codex: 'ready' })
    await pick('Model', 'Opus')
    fireEvent.click(await screen.findByText('More model options'))
    await user.click(screen.getByRole('checkbox', { name: 'Claude Haiku' }))
    await user.click(screen.getByRole('checkbox', { name: 'Codex GPT' }))
    await send('Compare', 'Send to 3 threads')
    const sent = api.send.mock.calls.map(([request]) => request)
    expect(sent.map(({ prompt, model }) => [prompt, model])).toEqual([
      ['Compare', 'opus'],
      ['Compare', 'haiku'],
      ['Compare', 'gpt']
    ])
    expect(new Set(sent.map(({ chatId }) => chatId)).size).toBe(3)

    emit(sent[2]?.chatId ?? '', { type: 'text', sessionId: 'c', text: 'From GPT' })
    emit(sent[2]?.chatId ?? '', { type: 'session.ended', sessionId: 'c', reason: 'completed' })
    expect(screen.getByRole('log')).not.toHaveTextContent('From GPT')
    expect(listed('Working')).toHaveLength(2)
    expect(listed('Working')).toEqual(
      expect.arrayContaining([expect.stringContaining('Claude · opus'), expect.stringContaining('Claude · haiku')])
    )
    expect(listed('Active')).toEqual([expect.stringContaining('Codex · gpt')])
    await user.click(screen.getByRole('button', { name: /^Compare.*Codex · gpt/ }))
    expect(screen.getByRole('log')).toHaveTextContent('CompareFrom GPT')
    // The other models were for that one message.
    expect(await send('Go on')).toMatchObject({ chatId: sent[2]?.chatId, model: 'gpt' })
  })

  it('goes on in a used thread when other models get the message too', async () => {
    const { api, user, send, emit } = await setup({ claude: 'ready', codex: 'ready' })
    fireEvent.click(await screen.findByText('More model options'))
    const { chatId = '' } = (await send('Build it')) ?? {}
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    await user.click(screen.getByRole('checkbox', { name: 'Codex GPT' }))
    await send('Add tests', 'Send to 2 threads')
    const [, second, third] = api.send.mock.calls.map(([request]) => request)
    expect(api.send).toHaveBeenCalledTimes(3)
    expect(second).toMatchObject({ chatId, prompt: 'Add tests', provider: 'claude' })
    expect(third).toMatchObject({ prompt: 'Add tests', provider: 'codex' })
    expect(third?.chatId).not.toBe(chatId)
    expect(screen.getByRole('log')).toHaveTextContent('Build itAdd tests')
  })

  it('offers the permission modes of the picked provider, and falls back when it lacks the chosen one', async () => {
    const listed = vendors({ claude: 'ready', codex: 'ready' }).map((adapter) => {
      const other = adapter.provider === 'claude' ? ('full-access' as const) : ('auto' as const)
      return { ...adapter, capabilities: { ...adapter.capabilities, permissionModes: ['supervised' as const, other] } }
    })
    const { user, pick, send, emit } = await setup({}, {}, async () => listed)
    await pick('Permissions for Claude', 'Full access')
    const first = await send('First')
    expect(first).toMatchObject({ provider: 'claude', permissionMode: 'full-access' })
    emit(first?.chatId ?? '', { type: 'session.ended', sessionId: 'a', reason: 'completed' })

    await pick('Provider', 'Codex')
    expect(screen.queryByRole('combobox', { name: 'Permissions for Claude' })).not.toBeInTheDocument()
    expect(await value('Permissions for Codex')).toBe('Supervised')
    await user.click(screen.getByRole('combobox', { name: 'Permissions for Codex' }))
    expect(screen.getByRole('option', { name: 'Auto' })).toBeInTheDocument()
    await user.click(screen.getByRole('option', { name: 'Supervised' }))
    expect(await send('Second')).toMatchObject({ provider: 'codex', permissionMode: 'supervised' })
  })

  it('keeps the mode, requests and citations of each thread apart, and announces the others', async () => {
    const listed = vendors({ claude: 'ready', codex: 'ready' }).map((adapter) => ({
      ...adapter,
      capabilities: { ...adapter.capabilities, permissionModes: ['supervised' as const, 'full-access' as const] }
    }))
    const { api, user, pick, send, emit } = await setup({}, {}, async () => listed)
    await pick('Permissions for Claude', 'Full access')
    fireEvent.click(screen.getByText('More model options'))
    await user.click(screen.getByRole('checkbox', { name: 'Codex GPT' }))
    await send('Plan it', 'Send to 2 threads')
    const [first, second] = api.send.mock.calls.map(([request]) => request)
    expect(first).toMatchObject({ provider: 'claude', permissionMode: 'full-access' })
    // Full access was chosen for Claude only.
    expect(second).toMatchObject({ provider: 'codex', permissionMode: 'supervised' })

    emit(first?.chatId ?? '', { type: 'plan', sessionId: 'a', explanation: 'The plan', steps: [] })
    await user.click(screen.getByRole('button', { name: 'Cite' }))
    emit(second?.chatId ?? '', { type: 'permission', sessionId: 'b', requestId: 'p1', tool: 'Run', detail: 'ls' })
    expect(screen.queryByRole('region', { name: 'Permission request' })).not.toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Chat status' })).toHaveTextContent('Plan it: Approval needed.')

    await user.click(screen.getByRole('button', { name: /^Plan it.*Codex · gpt/ }))
    expect(screen.queryByRole('list', { name: 'Cited in your message' })).not.toBeInTheDocument()
    expect(await value('Permissions for Codex')).toBe('Supervised')
    await user.type(screen.getByLabelText('Message'), 'Not this{Enter}')
    expect(api.answer).toHaveBeenLastCalledWith({
      chatId: second?.chatId,
      requestId: 'p1',
      decision: 'deny',
      feedback: 'Not this'
    })
  })

  it('goes on with the picked provider after a usage limit', async () => {
    const listed = vendors({ claude: 'ready', codex: 'ready' }).map((adapter) => ({
      ...adapter,
      capabilities: { ...adapter.capabilities, resume: true }
    }))
    const { api, user, pick, send, emit } = await setup({}, {}, async () => listed)
    await screen.findByRole('combobox', { name: 'Provider' })
    const { chatId = '' } = (await send('Work')) ?? {}
    emit(chatId, { type: 'text', sessionId: 'a', text: 'Half' })
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'error', error: 'Limit', usagePause: { resetsAt: null } })
    await pick('Provider', 'Codex')
    await pick('Model', 'GPT')
    await user.click(screen.getByRole('button', { name: 'Resume' }))
    expect(api.send).toHaveBeenLastCalledWith({
      ...COMMON,
      chatId,
      prompt: 'Continue where you stopped.',
      original: 'Work',
      provider: 'codex',
      model: 'gpt',
      effort: 'medium',
      history: [
        { from: 'user', text: 'Work' },
        { from: 'agent', text: 'Half' }
      ]
    })
  })

  it('retries with the choice that the picker shows after the failed model was removed', async () => {
    const custom = { provider: 'claude' as const, id: 'claude-wrong', label: 'Wrong' }
    const { api, user, pick, send, emit } = await setup({ claude: 'ready' }, { customModels: [custom] })
    await pick('Model', 'Wrong')
    const { chatId = '', model } = (await send('Work')) ?? {}
    expect(model).toBe('claude-wrong')
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'error', error: 'No such model' })
    fireEvent.click(screen.getByText('More model options'))
    await user.click(screen.getByRole('button', { name: 'Remove this model' }))
    expect(await value('Model')).toBe('Set in Claude')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.send).toHaveBeenCalledTimes(2)
    expect(api.send).toHaveBeenLastCalledWith({ ...COMMON, chatId, prompt: 'Work', provider: 'claude' })
  })

  it('retries without a model that the vendor no longer lists', async () => {
    let listed = vendors({ claude: 'ready' })
    const { api, user, pick, send, emit } = await setup({}, {}, async () => listed)
    await pick('Model', 'Haiku')
    const { chatId = '' } = (await send('Work')) ?? {}
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'error', error: 'No such model' })
    listed = listed.map((adapter) => ({
      ...adapter,
      capabilities: { ...adapter.capabilities, models: adapter.capabilities.models.filter(({ id }) => id !== 'haiku') }
    }))
    fireEvent.click(screen.getByText('More model options'))
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(async () => expect(await value('Model')).toBe('Set in Claude'))
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.send).toHaveBeenLastCalledWith({ ...COMMON, chatId, prompt: 'Work', provider: 'claude' })
  })

  it('shows the usage limits of the model, and asks again after a turn', async () => {
    const { api, pick, send, emit } = await setup({ claude: 'ready', codex: 'ready' })
    api.limits.mockResolvedValue([{ label: '5 hours', usedPercent: 41.6, windowMinutes: 300, resetsAt: null }])
    await pick('Model', 'Opus')
    expect(await screen.findByText('5 hours: 42% used')).toBeInTheDocument()
    expect(api.limits).toHaveBeenLastCalledWith({ provider: 'claude', model: 'opus' })
    const { chatId = '' } = (await send('Work')) ?? {}
    const asked = api.limits.mock.calls.length
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    await waitFor(() => expect(api.limits).toHaveBeenCalledTimes(asked + 1))
    // Codex does not report limits here.
    await pick('Provider', 'Codex')
    expect(screen.queryByText('5 hours: 42% used')).not.toBeInTheDocument()
    expect(api.limits).toHaveBeenCalledTimes(asked + 1)
  })

  it('changes the effort with the keys that the user set', async () => {
    const { pick, preferences } = await setup({ claude: 'ready' })
    await pick('Model', 'Opus')
    const up = { key: 'ArrowUp', ctrlKey: true, shiftKey: true }
    fireEvent.keyDown(window, up)
    expect(await value('Effort')).toBe('Default')

    const increase = screen.getByLabelText('Increase effort shortcut')
    fireEvent.keyDown(increase, { key: 'k', ctrlKey: true })
    expect(increase).toHaveValue('')
    fireEvent.keyDown(increase, up)
    expect(increase).toHaveValue('Ctrl+Shift+ArrowUp')
    fireEvent.keyDown(screen.getByLabelText('Decrease effort shortcut'), { ...up, key: 'ArrowDown' })
    // Recording a key does not use it.
    expect(await value('Effort')).toBe('Default')

    // Claude does not say which level its default is, so a step could go the wrong way.
    const hint = 'Choose an effort to change it with the shortcuts.'
    fireEvent.keyDown(window, up)
    expect(await value('Effort')).toBe('Default')
    expect(screen.getByText(hint)).toBeInTheDocument()
    await pick('Effort', 'low')
    expect(screen.queryByText(hint)).not.toBeInTheDocument()
    fireEvent.keyDown(window, up)
    expect(await value('Effort')).toBe('high')
    fireEvent.keyDown(window, { ...up, key: 'ArrowDown' })
    expect(await value('Effort')).toBe('low')
    fireEvent.keyDown(increase, { key: 'Backspace' })
    expect(preferences().effortKeys).toEqual({ decrease: 'Ctrl+Shift+ArrowDown' })
  })
})

describe('stepEffort and shortcutOf', () => {
  it('stop at the ends, and take only combinations with a modifier', () => {
    const model = { id: 'm', label: 'M', efforts: ['low', 'high'] }
    expect(stepEffort({ provider: 'claude', effort: 'high' }, model, 1)).toBeNull()
    expect(stepEffort({ provider: 'claude', effort: 'low' }, model, -1)).toBeNull()
    expect(stepEffort({ provider: 'claude' }, { id: 'm', label: 'M' }, 1)).toBeNull()
    // Without a chosen level, a step starts from the default when the vendor reports it.
    const all = { ...model, efforts: ['low', 'medium', 'high', 'max'] }
    expect(stepEffort({ provider: 'codex' }, { ...all, defaultEffort: 'high' }, 1)?.effort).toBe('max')
    expect(stepEffort({ provider: 'claude' }, all, 1)).toBeNull()
    expect(stepEffort({ provider: 'claude' }, all, -1)).toBeNull()
    const none = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }
    expect(shortcutOf({ ...none, key: 'e' })).toBeNull()
    expect(shortcutOf({ ...none, key: 'Control', ctrlKey: true })).toBeNull()
    expect(shortcutOf({ ...none, key: 'v', metaKey: true })).toBeNull()
    expect(shortcutOf({ ...none, key: 'e', altKey: true })).toBe('Alt+E')
    // These move through the turns of a thread.
    expect(shortcutOf({ ...none, key: 'ArrowUp', altKey: true })).toBeNull()
  })
})
