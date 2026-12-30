import { afterEach, describe, expect, it, vi } from 'vitest'
import { mcpHeadersStayPrivate } from '../shared/adapters'
import { parseThemeFile, THEME_COLORS } from '../shared/themes'
import { createDelegateServer, type DelegateServer, type DelegateTools, type OfferedTools } from './delegate-server'

const servers: DelegateServer[] = []

afterEach(() => {
  servers.splice(0).forEach((server) => server.close())
})

async function setup(offered: OfferedTools = { delegates: true, visuals: false }) {
  const tools = {
    delegate: vi.fn<DelegateTools['delegate']>(async () => ({ text: 'Done' })),
    wait: vi.fn<DelegateTools['wait']>(async () => ({ text: 'No such task', isError: true })),
    show: vi.fn<DelegateTools['show']>(() => ({ text: 'Shown' }))
  }
  const server = createDelegateServer(tools)
  servers.push(server)
  const entry = async (chatId: string) => {
    const found = (await server.serversFor(chatId, offered)).carbonide
    if (found?.type !== 'http') {
      throw new Error('No HTTP server.')
    }
    return found
  }
  const post = async (chatId: string, message: unknown, headers?: Record<string, string>) => {
    const { url, headers: own } = await entry(chatId)
    return fetch(url, {
      method: 'POST',
      headers: headers ?? own,
      body: typeof message === 'string' ? message : JSON.stringify(message)
    })
  }
  const rpc = async (chatId: string, method: string, params?: object) =>
    (await post(chatId, { jsonrpc: '2.0', id: 7, method, params })).json()
  return { server, tools, entry, post, rpc }
}

describe('createDelegateServer', () => {
  it('follows the MCP handshake and lists its tools', async () => {
    const { post, rpc } = await setup()
    await expect(rpc('a', 'initialize', { protocolVersion: '2025-03-26' })).resolves.toMatchObject({
      jsonrpc: '2.0',
      id: 7,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'carbonide' } }
    })
    const noted = await post('a', { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect([noted.status, await noted.text()]).toEqual([202, ''])
    await expect(rpc('a', 'tools/list')).resolves.toMatchObject({
      result: { tools: [{ name: 'delegate_task' }, { name: 'wait_for_task' }] }
    })
    await expect(rpc('a', 'ping')).resolves.toMatchObject({ result: {} })
    await expect(rpc('a', 'resources/list')).resolves.toMatchObject({ error: { code: -32601 } })
  })

  it('calls the tools for the chat that the token belongs to', async () => {
    const { tools, rpc } = await setup()
    const task = { prompt: ' Write tests ', model: '', provider: 'codex' }
    await expect(rpc('b', 'tools/call', { name: 'delegate_task', arguments: task })).resolves.toMatchObject({
      result: { content: [{ type: 'text', text: 'Done' }], isError: false }
    })
    expect(tools.delegate).toHaveBeenCalledExactlyOnceWith('b', { prompt: 'Write tests', provider: 'codex' })
    await expect(rpc('a', 'tools/call', { name: 'delegate_task', arguments: {} })).resolves.toMatchObject({
      result: { isError: true }
    })
    await expect(rpc('a', 'tools/call', { name: 'wait_for_task', arguments: { task_id: 't' } })).resolves.toMatchObject({
      result: { isError: true }
    })
    expect(tools.wait).toHaveBeenCalledExactlyOnceWith('a', 't')
    await expect(rpc('a', 'tools/call', { name: 'other' })).resolves.toMatchObject({ error: { code: -32602 } })
  })

  it('offers a chat only its own tools', async () => {
    const { tools, rpc } = await setup({ delegates: false, visuals: true })
    await expect(rpc('a', 'tools/list')).resolves.toMatchObject({ result: { tools: [{ name: 'show_visual' }] } })
    const call = (name: string, args: object) => rpc('a', 'tools/call', { name, arguments: args })
    await expect(call('show_visual', { html: '<p>Hi</p>', title: 'Chart' })).resolves.toMatchObject({
      result: { content: [{ text: 'Shown' }] }
    })
    expect(tools.show).toHaveBeenCalledExactlyOnceWith('a', { html: '<p>Hi</p>', title: 'Chart' })
    await expect(call('show_visual', {})).resolves.toMatchObject({ result: { isError: true } })
    await expect(call('delegate_task', { prompt: 'x' })).resolves.toMatchObject({ error: { code: -32602 } })
    expect(tools.delegate).not.toHaveBeenCalled()

    const delegating = await setup()
    await expect(
      delegating.rpc('a', 'tools/call', { name: 'show_visual', arguments: { html: 'x' } })
    ).resolves.toMatchObject({ error: { code: -32602 } })
    expect(delegating.tools.show).not.toHaveBeenCalled()
  })

  it('tells an agent the themes folder and a format that Carbonide reads', async () => {
    const { rpc } = await setup({ delegates: false, visuals: false, themesFolder: '/data/themes' })
    await expect(rpc('a', 'tools/list')).resolves.toMatchObject({
      result: { tools: [{ name: 'theme_format', annotations: { readOnlyHint: true } }] }
    })
    const { result } = (await rpc('a', 'tools/call', { name: 'theme_format' })) as {
      result: { content: [{ text: string }]; isError: boolean }
    }
    const { text } = result.content[0]
    expect(result.isError).toBe(false)
    expect(text).toContain('/data/themes')
    expect(text).toContain('- on button: button.text')
    const example = parseThemeFile(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1), 'example.json')
    expect(example).toMatchObject({ ok: true, notes: [], theme: { type: 'dark', extends: 'carbonide-dark' } })
    expect(example.ok && Object.keys(example.theme.colors).sort()).toEqual([...THEME_COLORS].sort())

    const other = await setup()
    await expect(other.rpc('a', 'tools/call', { name: 'theme_format' })).resolves.toMatchObject({
      error: { code: -32602 }
    })
  })

  it('is only for this computer and for a known token', async () => {
    const { server, entry, post, tools } = await setup()
    const own = await entry('a')
    expect(new URL(own.url).hostname).toBe('127.0.0.1')
    expect(mcpHeadersStayPrivate(own)).toBe(true)
    expect(await entry('a')).toEqual(own)
    expect((await entry('b')).headers).not.toEqual(own.headers)

    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delegate_task', arguments: { prompt: 'x' } } }
    expect((await post('a', call, {})).status).toBe(401)
    expect((await post('a', call, { Authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await fetch(own.url, { headers: own.headers })).status).toBe(405)
    expect((await post('a', 'not json')).status).toBe(400)
    expect((await post('a', 'x'.repeat(1_100_000))).status).toBe(413)
    server.forget('a')
    expect((await post('b', call, own.headers)).status).toBe(401)
    expect(tools.delegate).not.toHaveBeenCalled()
  })
})
