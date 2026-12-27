import { describe, expect, it, vi } from 'vitest'
import type { AdapterMcpServers } from '../shared/adapters'
import { isChatEvent, type ChatEvent } from '../shared/chat'
import { MAX_APP_DATA, type McpAppAction } from '../shared/mcp-apps'
import { createMcpApps, type AppTurn } from './mcp-apps'
import type { AppTool, ConnectMcp, McpConnection } from './mcp-client'

const SERVERS: AdapterMcpServers = { shop: { type: 'stdio', command: 'shop', args: [], env: {} } }
const PAGE = '<p>Cart</p>'

const tool = (fields: Partial<AppTool> = {}): AppTool => ({ page: null, readOnly: false, forApps: true, ...fields })

function setup(tools: Record<string, AppTool> = {}) {
  const connection = {
    tools: new Map(
      Object.entries({
        cart: tool({ page: 'ui://cart' }),
        list: tool({ readOnly: true }),
        order: tool(),
        secret: tool({ readOnly: true, forApps: false }),
        ...tools
      })
    ),
    page: vi.fn<McpConnection['page']>(async () => PAGE),
    read: vi.fn<McpConnection['read']>(async (uri) => ({ contents: [{ uri, text: 'x' }] })),
    call: vi.fn<McpConnection['call']>(async (name) => ({ content: [{ type: 'text', text: `did ${name}` }] })),
    close: vi.fn(async () => undefined)
  }
  const connect = vi.fn<ConnectMcp>(async () => connection)
  const events: Array<ChatEvent['event']> = []
  const current: { turn: AppTurn | null } = { turn: { key: 't1', sessionId: 's', cwd: '/work', servers: SERVERS } }
  const apps = createMcpApps({
    connect,
    turnOf: (chatId) => (chatId === 'chat' ? current.turn : null),
    publish: (event) => {
      expect(isChatEvent(event)).toBe(true)
      events.push(event.event)
    }
  })
  const of = <Type extends ChatEvent['event']['type']>(type: Type) =>
    events.filter((event): event is Extract<ChatEvent['event'], { type: Type }> => event.type === type)
  return {
    apps,
    connect,
    connection,
    current,
    of,
    act: (action: McpAppAction, server = 'shop') => apps.run({ chatId: 'chat', server, action }),
    asked: async (count = 1) => {
      await vi.waitFor(() => expect(of('permission')).toHaveLength(count))
      const ask = of('permission')[count - 1]
      if (!ask) {
        throw new Error('Nothing was asked.')
      }
      return ask
    },
    answer: (requestId: string, decision: 'allow' | 'deny') => apps.answer({ chatId: 'chat', requestId, decision }),
    call: (name = 'cart', input: Record<string, unknown> = { id: 1 }, server = 'shop') => {
      apps.follow('chat', {
        type: 'tool',
        sessionId: 's',
        callId: 'c',
        name,
        target: '',
        mcp: { server, tool: name, input }
      })
      apps.follow('chat', {
        type: 'tool.ended',
        sessionId: 's',
        callId: 'c',
        status: 'completed',
        result: { content: [{ type: 'text', text: 'one item' }] }
      })
    },
    end: () => {
      current.turn = null
      apps.ended('chat', 't1')
    }
  }
}

const ORDER: McpAppAction = { type: 'tool', name: 'order', input: { item: 7 } }

describe('what the page of an MCP server may do', () => {
  it('waits for approval before it runs a write tool', async () => {
    const { act, asked, answer, connection } = setup()
    const done = vi.fn()
    const result = act(ORDER)
    void result.then(done)
    const ask = await asked()
    expect(ask).toMatchObject({ tool: 'shop', app: 'use the tool order', detail: expect.stringContaining('"item": 7') })
    expect(connection.call).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()

    expect(answer(ask.requestId, 'allow')).toEqual({ ok: true })
    await expect(result).resolves.toEqual({ ok: true, result: { content: [{ type: 'text', text: 'did order' }] } })
    expect(connection.call).toHaveBeenCalledExactlyOnceWith('order', { item: 7 })
    // One answer counts once.
    expect(answer(ask.requestId, 'allow')).toMatchObject({ ok: false })
  })

  it('never runs a write tool that the user denied', async () => {
    const { act, asked, answer, connection } = setup()
    const result = act(ORDER)
    answer((await asked()).requestId, 'deny')
    await expect(result).resolves.toEqual({ ok: false, error: 'The user did not allow this.' })
    expect(connection.call).not.toHaveBeenCalled()
  })

  it('runs a read-only tool and reads a resource without a question', async () => {
    const { act, of, connection } = setup()
    await expect(act({ type: 'tool', name: 'list', input: {} })).resolves.toMatchObject({ ok: true })
    await expect(act({ type: 'resource', uri: 'shop://items' })).resolves.toMatchObject({ ok: true })
    expect(connection.read).toHaveBeenCalledWith('shop://items')
    expect(of('permission')).toEqual([])
  })

  it('asks before a message and before a file', async () => {
    const { act, asked, answer } = setup()
    const message = act({ type: 'message', text: 'Buy it' })
    const first = await asked()
    expect(first).toMatchObject({ app: 'send this message to the agent', detail: 'Buy it' })
    answer(first.requestId, 'allow')
    await expect(message).resolves.toEqual({ ok: true })

    const file = act({ type: 'file', name: 'bill.txt', data: btoa('abc') })
    const second = await asked(2)
    expect(second).toMatchObject({ app: 'save a file', detail: 'bill.txt, 3 bytes' })
    answer(second.requestId, 'deny')
    await expect(file).resolves.toMatchObject({ ok: false })
  })

  it('refuses tools that are not for pages, unknown tools, and servers that the session does not have', async () => {
    const { act, connection, connect } = setup()
    for (const name of ['secret', 'missing']) {
      await expect(act({ type: 'tool', name, input: {} })).resolves.toMatchObject({ ok: false })
    }
    expect(connection.call).not.toHaveBeenCalled()
    connect.mockClear()
    for (const server of ['other', 'constructor']) {
      await expect(act(ORDER, server)).resolves.toMatchObject({ ok: false })
    }
    expect(connect).not.toHaveBeenCalled()
  })

  it('asks no more than three things at once', async () => {
    const { act, asked } = setup()
    for (let count = 0; count < 3; count += 1) {
      void act(ORDER)
    }
    await asked(3)
    await expect(act(ORDER)).resolves.toMatchObject({ ok: false, error: expect.stringContaining('still wait') })
  })

  it('does nothing without a running session, and drops its requests when the turn ends', async () => {
    const { act, asked, answer, end, of, connection } = setup()
    const result = act(ORDER)
    const { requestId } = await asked()
    end()
    await expect(result).resolves.toMatchObject({ ok: false })
    expect(of('request.resolved')).toMatchObject([{ requestId }])
    expect(answer(requestId, 'allow')).toMatchObject({ ok: false })
    expect(connection.call).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(connection.close).toHaveBeenCalledOnce())
    await expect(act({ type: 'tool', name: 'list', input: {} })).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('not running')
    })
  })

  it('leaves the requests of the agent alone', () => {
    const { answer } = setup()
    expect(answer('p1', 'allow')).toBeNull()
  })
})

describe('the page of a call', () => {
  it('comes with the input and the result, also when the turn ends first', async () => {
    const { call, end, of, connection } = setup()
    call()
    end()
    await vi.waitFor(() => expect(of('app')).toHaveLength(1))
    expect(of('app')[0]).toEqual({
      type: 'app',
      sessionId: 's',
      callId: 'c',
      app: {
        server: 'shop',
        tool: 'cart',
        input: { id: 1 },
        html: PAGE,
        result: { content: [{ type: 'text', text: 'one item' }] }
      }
    })
    await vi.waitFor(() => expect(connection.close).toHaveBeenCalledOnce())
  })

  it('does not come for a tool without one, or for a server of the agent itself', async () => {
    const { call, connect, connection, of } = setup()
    call('list')
    call('cart', {}, 'own')
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
    await connect.mock.results[0]?.value
    expect(connection.page).not.toHaveBeenCalled()
    expect(of('app')).toEqual([])
  })

  it('leaves out data that is too large', async () => {
    const { call, of } = setup()
    call('cart', { text: 'x'.repeat(MAX_APP_DATA) })
    await vi.waitFor(() => expect(of('app')).toHaveLength(1))
    expect(of('app')[0]?.app.input).toEqual({})
  })

  it('connects only once to a server that has no pages', async () => {
    const { call, connect, end, current } = setup({ cart: tool() })
    call()
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve, 0))
    end()
    current.turn = { key: 't2', sessionId: 's2', cwd: '/work', servers: SERVERS }
    call()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(connect).toHaveBeenCalledOnce()
  })
})
