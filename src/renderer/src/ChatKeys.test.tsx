import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CHAT_SETTINGS } from '../../shared/ipc'
import type { ChatKeyChanges } from '../../shared/keys'
import type { ChatAgent } from '../../shared/chat'
import { ChatKeyFields } from './ChatKeys'
import { log, setupRail, type RailOptions } from './threads/rail.fixture'

const AGENT: ChatAgent = { provider: 'claude', label: 'Claude', permissionModes: ['supervised', 'auto'], resume: true }

const setup = (options?: RailOptions) => setupRail('/tmp/one', undefined, options)
const message = (): HTMLElement => screen.getByLabelText('Message')
const withKeys = (keys: ChatKeyChanges): RailOptions => ({ composer: { keys } })

describe('the chat shortcuts', () => {
  it('sends with the key that the user set, and Enter then adds a line', async () => {
    const { api, user } = await setup(withKeys({ send: 'Ctrl+S' }))
    await user.type(message(), 'One{Enter}Two')
    expect(message()).toHaveValue('One\nTwo')
    expect(api.send).not.toHaveBeenCalled()
    await user.keyboard('{Control>}s{/Control}')
    expect(api.send).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'One\nTwo' }))
  })

  it('uses a remapped key to steer instead of queue, and not the old one', async () => {
    const { api, user, send } = await setup(withKeys({ 'follow-up': 'Alt+S' }))
    await send('Work')
    await user.type(message(), 'More')
    await user.keyboard('{Control>}{Shift>}{Enter}{/Shift}{/Control}')
    expect(message()).toHaveValue('More')
    await user.keyboard('{Alt>}s{/Alt}')
    expect(message()).toHaveValue('')
    expect(api.send).toHaveBeenCalledOnce()
  })

  it('stops with a remapped key, also from the message, and no longer with Escape', async () => {
    const { api, user, send } = await setup(withKeys({ stop: 'Ctrl+.' }))
    const chatId = await send('Work')
    log().focus()
    await user.keyboard('{Escape}')
    expect(api.stop).not.toHaveBeenCalled()
    await user.click(message())
    await user.keyboard('{Control>}.{/Control}')
    expect(api.stop).toHaveBeenCalledWith(chatId)
  })

  it('opens the search with a remapped key only', async () => {
    const { user } = await setup(withKeys({ find: 'Ctrl+J' }))
    await user.keyboard('{Control>}f{/Control}')
    expect(screen.queryByRole('search')).not.toBeInTheDocument()
    await user.keyboard('{Control>}j{/Control}')
    expect(screen.getByRole('search')).toBeInTheDocument()
  })

  it('opens a new thread and goes between threads', async () => {
    const { user, send, emit } = await setup()
    emit(await send('First'), { type: 'session.ended', reason: 'completed' })
    await user.keyboard('{Control>}{Shift>}o{/Shift}{/Control}')
    emit(await send('Second'), { type: 'session.ended', reason: 'completed' })
    expect(log()).toHaveTextContent('Second')
    await user.keyboard('{Control>}{Tab}{/Control}')
    expect(log()).toHaveTextContent('First')
    await user.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}')
    expect(log()).toHaveTextContent('Second')
    const titles = screen.getAllByRole('button', { name: /^(First|Second)/ }).map((row) => row.textContent ?? '')
    await user.keyboard('{Control>}2{/Control}')
    expect(titles[1]?.startsWith(log().querySelector('[data-turn]')?.textContent ?? '?')).toBe(true)
  })

  it('opens the permissions, and cites the selected text', async () => {
    const { user, send, emit } = await setup({ agent: AGENT })
    const chatId = await send('Work')
    emit(chatId, { type: 'text', text: 'The answer is $x^2$.' })
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    window.getSelection()?.selectAllChildren(log().querySelectorAll('p')[1] as Element)
    await user.keyboard('{Control>}{Shift>}e{/Shift}{/Control}')
    expect(screen.getByRole('list', { name: 'Cited in your message' })).toHaveTextContent('The answer is $x^2$.')
    await user.keyboard('{Control>}{Shift>}p{/Shift}{/Control}')
    expect(screen.getByRole('combobox', { name: /Permissions/ })).toHaveAttribute('aria-expanded', 'true')
  })

  it('moves through the thread list, the conversation, and the message with F6', async () => {
    const { user, send } = await setup()
    await send('Work')
    await user.click(message())
    await user.keyboard('{F6}')
    expect(screen.getByRole('navigation', { name: 'Threads' })).toContainElement(document.activeElement as HTMLElement)
    await user.keyboard('{F6}')
    expect(log()).toHaveFocus()
    await user.keyboard('{F6}')
    expect(message()).toHaveFocus()
    await user.keyboard('{Shift>}{F6}{/Shift}')
    expect(log()).toHaveFocus()
  })
})

describe('the shortcut settings', () => {
  function Fields() {
    const [keys, setKeys] = useState<ChatKeyChanges>({})
    return (
      <>
        <ChatKeyFields settings={{ ...DEFAULT_CHAT_SETTINGS, keys }} effortKeys={{ increase: 'Alt+E' }} onChange={setKeys} />
        <output>{JSON.stringify(keys)}</output>
      </>
    )
  }
  const field = (name: string): HTMLElement => screen.getByLabelText(`${name} shortcut`)

  it('records, refuses what is taken, clears, and resets', () => {
    render(<Fields />)
    expect(field('Send')).toHaveValue('Enter')
    fireEvent.keyDown(field('Send'), { key: 'Enter', altKey: true })
    expect(field('Send')).toHaveValue('Alt+Enter')

    fireEvent.keyDown(field('Find in chat'), { key: 'Tab', ctrlKey: true })
    expect(screen.getByRole('alert')).toHaveTextContent('Ctrl+Tab is already the shortcut for "Next thread".')
    fireEvent.keyDown(field('Find in chat'), { key: 'e', altKey: true })
    expect(screen.getByRole('alert')).toHaveTextContent('Increase effort')
    expect(field('Find in chat')).toHaveValue('Mod+F')

    fireEvent.keyDown(field('Find in chat'), { key: 'Backspace' })
    expect(field('Find in chat')).toHaveValue('')
    // Without any key, nothing could be sent from the keyboard.
    fireEvent.keyDown(field('Send'), { key: 'Backspace' })
    expect(field('Send')).toHaveValue('Enter')

    fireEvent.click(screen.getByRole('button', { name: 'Reset chat shortcuts' }))
    expect(document.querySelector('output')).toHaveTextContent('{}')
  })

  it('refuses a key that the window uses', () => {
    render(<Fields />)
    fireEvent.keyDown(field('Find in chat'), { key: 'b', ctrlKey: true })
    expect(screen.getByRole('alert')).toHaveTextContent('Ctrl+B is already the shortcut for "Show or hide the sidebar".')
    expect(field('Find in chat')).toHaveValue('Mod+F')
  })

  it('keeps an own key for Send while another action has the one that it would go back to', () => {
    const keys = { send: 'Alt+Enter', 'follow-up': 'Ctrl+Enter' }
    const onChange = vi.fn()
    render(
      <ChatKeyFields settings={{ ...DEFAULT_CHAT_SETTINGS, sendKey: 'mod-enter', keys }} effortKeys={{}} onChange={onChange} />
    )
    fireEvent.keyDown(field('Send'), { key: 'Backspace' })
    expect(screen.getByRole('alert')).toHaveTextContent('Mod+Enter is already the shortcut for "Steer')
    expect(onChange).not.toHaveBeenCalled()
  })
})
