import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { EMPTY_CAPABILITIES } from '../../shared/adapters'
import type { McpApp } from '../../shared/mcp-apps'
import { CARBONIDE_LIGHT } from '../../shared/themes'
import { applyTheme } from './theme'
import { log, setupRail } from './threads/rail.fixture'

const APP: McpApp = {
  server: 'shop',
  tool: 'cart',
  input: { id: 1 },
  html: '<p>Cart</p>',
  result: { content: [{ type: 'text', text: 'one item' }] }
}

const frame = (): HTMLIFrameElement => screen.getByTitle<HTMLIFrameElement>('cart from shop')

/** Speaks to the window as the page does. */
function page() {
  const source = frame().contentWindow as Window
  const post = vi.spyOn(source, 'postMessage').mockImplementation(() => undefined)
  const say = (data: unknown): void =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data, source }))
    })
  return {
    post,
    say,
    ask: async (id: number, method: string, params: unknown = {}): Promise<Record<string, unknown>> => {
      say({ jsonrpc: '2.0', id, method, params })
      return waitFor(() => {
        const answer = post.mock.calls.map(([data]) => data).find((data) => data.id === id)
        expect(answer).toBeDefined()
        return answer
      })
    }
  }
}

async function withApp(view?: { toolDisplay: 'hide-all' }) {
  const rail = await setupRail('/tmp/one', undefined, view ? { view } : {})
  const chatId = await rail.send('Show my cart')
  rail.emit(chatId, { type: 'session.started', provider: 'claude', cwd: '/tmp/one' })
  rail.publish({ chatId, event: { type: 'chat.turn', turnId: 't' } })
  rail.emit(chatId, { type: 'tool', callId: 'c', name: 'mcp__shop__cart', target: '' })
  rail.emit(chatId, { type: 'tool.ended', callId: 'c', status: 'completed' })
  return { ...rail, chatId, show: () => rail.emit(chatId, { type: 'app', callId: 'c', app: APP }) }
}

describe('the app of an MCP server', () => {
  it('gets the theme, the input, and the result of its call', async () => {
    applyTheme(CARBONIDE_LIGHT)
    const { show } = await withApp()
    show()
    expect(frame().getAttribute('sandbox')).toBe('allow-scripts')
    const { ask, say, post } = page()
    await expect(ask(1, 'ui/initialize')).resolves.toMatchObject({
      result: {
        protocolVersion: '2026-01-26',
        hostCapabilities: { serverTools: {}, message: { text: {} } },
        hostContext: {
          theme: 'light',
          displayMode: 'inline',
          styles: {
            variables: {
              '--color-background-primary': CARBONIDE_LIGHT.colors['panel.background'],
              '--color-text-secondary': CARBONIDE_LIGHT.colors['text.muted'],
              '--color-text-success': CARBONIDE_LIGHT.colors.string
            }
          }
        }
      }
    })
    say({ jsonrpc: '2.0', method: 'ui/notifications/initialized' })
    expect(post.mock.calls.map(([data]) => data).slice(-2)).toEqual([
      { jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { id: 1 } } },
      { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: APP.result }
    ])
  })

  it('hands a tool call to the host, and shows what it asks the user', async () => {
    const { api, show, emit, chatId, user } = await withApp()
    show()
    let finish: (value: { ok: true; result: unknown }) => void = () => undefined
    api.app.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    const { ask, post } = page()
    const answer = ask(1, 'tools/call', { name: 'order', arguments: { item: 7 } })
    expect(api.app).toHaveBeenCalledExactlyOnceWith({
      chatId,
      server: 'shop',
      action: { type: 'tool', name: 'order', input: { item: 7 } }
    })
    emit(chatId, { type: 'permission', requestId: 'app:1', tool: 'shop', app: 'use the tool order', detail: '{}' })
    const card = within(screen.getByRole('region', { name: 'Permission request' }))
    expect(card.getByText('An app of the MCP server shop asks to use the tool order.')).toBeInTheDocument()
    expect(post).not.toHaveBeenCalled()

    // A message is for the agent, so it does not decline the request of the app.
    await user.type(screen.getByLabelText('Message'), 'Go on')
    expect(screen.queryByRole('button', { name: /decline/i })).toBeNull()

    expect(card.queryByRole('button', { name: /Always allow/ })).not.toBeInTheDocument()
    await user.click(card.getByRole('button', { name: 'Allow once' }))
    expect(api.answer).toHaveBeenCalledExactlyOnceWith({ chatId, requestId: 'app:1', decision: 'allow' })
    finish({ ok: true, result: { content: [] } })
    await expect(answer).resolves.toMatchObject({ result: { content: [] } })
  })

  it('tells the page and the user when something was refused', async () => {
    const { api, show } = await withApp()
    show()
    api.app.mockResolvedValue({ ok: false, error: 'The user did not allow this.' })
    const { ask } = page()
    await expect(ask(1, 'tools/call', { name: 'order' })).resolves.toMatchObject({
      error: { message: 'The user did not allow this.' }
    })
    expect(within(log()).getByText('The user did not allow this.')).toBeInTheDocument()
    await expect(ask(2, 'ui/message', { role: 'user', content: { type: 'text', text: 'Buy' } })).resolves.toMatchObject({
      result: { isError: true }
    })
    expect(api.steer).not.toHaveBeenCalled()
    expect(api.send).toHaveBeenCalledOnce()
  })

  it('puts an allowed message in the thread, and saves an allowed file where the user wants', async () => {
    const { api, show, files, publish, chatId } = await withApp()
    const capabilities = { ...EMPTY_CAPABILITIES, steer: true }
    publish({ chatId, event: { type: 'chat.agent', provider: 'claude', label: 'Claude', capabilities } })
    show()
    const { ask } = page()
    await expect(ask(1, 'ui/message', { role: 'user', content: [{ type: 'text', text: 'Buy it' }] })).resolves.toMatchObject(
      { result: {} }
    )
    expect(await screen.findByText('Buy it')).toBeInTheDocument()
    expect(api.steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId, turnId: 't', prompt: 'Buy it' }))

    const contents = [{ type: 'resource', resource: { uri: 'file:///a/bill.txt', mimeType: 'text/plain', text: 'é' } }]
    await ask(2, 'ui/download-file', { contents })
    expect(api.app).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: { type: 'file', name: 'bill.txt', data: 'w6k=' } })
    )
    expect(files.export).toHaveBeenCalledExactlyOnceWith('bill.txt', 'w6k=')
  })

  it('refuses what it does not know without asking the host', async () => {
    const { api, show } = await withApp()
    show()
    const { ask } = page()
    await expect(ask(1, 'ui/open-link', { url: 'https://example.com' })).resolves.toMatchObject({
      error: { code: -32601 }
    })
    const image = { type: 'image', data: '', mimeType: 'image/png' }
    await expect(ask(2, 'ui/message', { content: [image] })).resolves.toMatchObject({ error: { code: -32602 } })
    expect(api.app).not.toHaveBeenCalled()
  })

  it('can still be viewed after the turn, but does nothing then', async () => {
    const { api, show, emit, chatId, store, close } = await withApp({ toolDisplay: 'hide-all' })
    emit(chatId, { type: 'session.ended', reason: 'completed' })
    // The page can arrive last.
    show()
    expect(screen.getByText('cart from shop (view only)')).toBeInTheDocument()
    const { ask } = page()
    await expect(ask(1, 'tools/call', { name: 'list' })).resolves.toMatchObject({
      error: { message: expect.stringContaining('not running') }
    })
    expect(api.app).not.toHaveBeenCalled()

    close()
    await setupRail('/tmp/one', store)
    expect(frame()).toBeInTheDocument()
  })
})
