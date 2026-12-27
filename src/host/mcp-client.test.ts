import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { afterEach, expect, it } from 'vitest'
import { connectMcp } from './mcp-client'

let http: Server | null = null

afterEach(() => {
  http?.closeAllConnections()
  http?.close()
  http = null
})

/** A server with one page, one tool for pages, and one that is only for the agent. */
function shop(): McpServer {
  const server = new McpServer({ name: 'shop', version: '1' })
  const answer = async () => ({ content: [{ type: 'text' as const, text: 'done' }] })
  server.registerTool('cart', { _meta: { ui: { resourceUri: 'ui://shop/cart' } } }, answer)
  server.registerTool('list', { annotations: { readOnlyHint: true } }, answer)
  server.registerTool('charge', { _meta: { ui: { visibility: ['model'] } } }, answer)
  server.registerTool('web', { _meta: { ui: { resourceUri: 'https://example.com' } } }, answer)
  server.registerResource('cart', 'ui://shop/cart', {}, async ({ href }) => ({
    contents: [{ uri: href, mimeType: 'text/html;profile=mcp-app', text: '<p>Cart</p>' }]
  }))
  server.registerResource('plain', 'ui://shop/plain', {}, async ({ href }) => ({
    contents: [{ uri: href, mimeType: 'text/html', text: '<p>Plain</p>' }]
  }))
  return server
}

it('reads what the tools of a server may do, and the page of a tool', async () => {
  const keys: unknown[] = []
  http = createServer((request, response) => {
    keys.push(request.headers['x-key'])
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    void shop()
      .connect(transport as Parameters<McpServer['connect']>[0])
      .then(() => transport.handleRequest(request, response))
  })
  await new Promise<void>((resolve) => http?.listen(0, '127.0.0.1', resolve))
  const { port } = http.address() as AddressInfo
  const connection = await connectMcp(
    { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { 'x-key': 'k' } },
    process.cwd()
  )
  expect(Object.fromEntries(connection.tools)).toEqual({
    cart: { page: 'ui://shop/cart', readOnly: false, forApps: true },
    list: { page: null, readOnly: true, forApps: true },
    charge: { page: null, readOnly: false, forApps: false },
    web: { page: null, readOnly: false, forApps: true }
  })
  await expect(connection.page('ui://shop/cart')).resolves.toBe('<p>Cart</p>')
  await expect(connection.page('ui://shop/plain')).resolves.toBeNull()
  await expect(connection.call('list', {})).resolves.toMatchObject({ content: [{ text: 'done' }] })
  expect(new Set(keys)).toEqual(new Set(['k']))
  await connection.close()
})
