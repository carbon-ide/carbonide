import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { AdapterMcpServer } from '../shared/adapters'
import { MAX_APP_HTML, type McpToolResult } from '../shared/mcp-apps'
import { HOST_TAG } from './process-tree'

const APP_TYPE = 'text/html;profile=mcp-app'
const MAX_PAGES = 20

export type AppTool = {
  /** The resource with the page of the tool. Null when it shows none. */
  page: string | null
  /** The server says that the tool changes nothing. */
  readOnly: boolean
  /** A page of the server may call it. */
  forApps: boolean
}

/** A connection of Carbonide to a server of the user, next to the one that the agent has. */
export type McpConnection = {
  tools: Map<string, AppTool>
  /** Null when the resource is not a page that can be shown. */
  page: (uri: string) => Promise<string | null>
  read: (uri: string) => Promise<unknown>
  call: (tool: string, input: Record<string, unknown>) => Promise<McpToolResult>
  close: () => Promise<void>
}

export type ConnectMcp = (server: AdapterMcpServer, cwd: string) => Promise<McpConnection>

function transportFor(server: AdapterMcpServer, cwd: string): Transport {
  if (server.type === 'stdio') {
    const tag = process.env[HOST_TAG]
    return new StdioClientTransport({
      command: server.command,
      args: server.args,
      // The tag lets the app end the process when the host could not.
      env: { ...getDefaultEnvironment(), ...server.env, ...(tag ? { [HOST_TAG]: tag } : {}) },
      cwd,
      stderr: 'ignore'
    })
  }
  const url = new URL(server.url)
  const options = { requestInit: { headers: server.headers } }
  return server.type === 'sse' ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options)
}

function appTool(tool: { _meta?: Record<string, unknown>; annotations?: { readOnlyHint?: boolean } }): AppTool {
  const ui = (tool._meta?.ui ?? {}) as { resourceUri?: unknown; visibility?: unknown }
  // The flat name is from before the extension was final.
  const uri = ui.resourceUri ?? tool._meta?.['ui/resourceUri']
  return {
    page: typeof uri === 'string' && uri.startsWith('ui://') ? uri : null,
    readOnly: tool.annotations?.readOnlyHint === true,
    forApps: !Array.isArray(ui.visibility) || ui.visibility.includes('app')
  }
}

export const connectMcp: ConnectMcp = async (server, cwd) => {
  const client = new Client(
    { name: 'Carbonide', version: '1.0.0' },
    { capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [APP_TYPE] } } } }
  )
  try {
    await client.connect(transportFor(server, cwd))
    const tools = new Map<string, AppTool>()
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const listed = await client.listTools({ cursor })
      listed.tools.forEach((tool) => tools.set(tool.name, appTool(tool)))
      cursor = listed.nextCursor
      if (!cursor) {
        break
      }
    }
    return {
      tools,
      page: async (uri) => {
        const { contents } = await client.readResource({ uri })
        const found = contents.find(({ mimeType }) => mimeType?.replace(/\s/g, '').toLowerCase() === APP_TYPE)
        if (!found) {
          return null
        }
        const html = 'text' in found ? found.text : Buffer.from(found.blob, 'base64').toString('utf8')
        return html.trim() && html.length <= MAX_APP_HTML ? html : null
      },
      read: (uri) => client.readResource({ uri }),
      call: async (name, input) => (await client.callTool({ name, arguments: input })) as McpToolResult,
      close: () => client.close()
    }
  } catch (error) {
    await client.close().catch(() => undefined)
    throw error
  }
}
