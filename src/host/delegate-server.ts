import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { VENDOR_PROVIDERS, type AdapterMcpServers } from '../shared/adapters'
import { OWN_MCP_SERVER as SERVER_NAME } from '../shared/mcp'
import { colorVariable, THEME_COLORS } from '../shared/themes'
import type { VisualInput } from './visuals'

const PROTOCOL_VERSION = '2025-06-18'
const MAX_BODY_BYTES = 1_000_000

export type DelegateInput = { prompt: string; title?: string; provider?: string; model?: string }

export type ToolReply = { text: string; isError?: true }

export type DelegateTools = {
  delegate: (chatId: string, input: DelegateInput) => Promise<ToolReply>
  wait: (chatId: string, taskId: string) => Promise<ToolReply>
  show: (chatId: string, input: VisualInput) => ToolReply
}

/** What the agent of a chat may use. */
export type OfferedTools = { delegates: boolean; visuals: boolean }

export type DelegateServer = {
  /** The server for the sessions of one chat. It is the same each time, because a session keeps it when it resumes. */
  serversFor: (chatId: string, offered: OfferedTools) => Promise<AdapterMcpServers>
  /** The sessions of the chat can no longer call the tools. */
  forget: (chatId: string) => void
  close: () => void
}

const text = (description: string): object => ({ type: 'string', description })

const TOOLS = [
  {
    name: 'delegate_task',
    title: 'Delegate a task',
    description:
      'Starts a child thread in Carbonide that works on one task in its own copy of the project, and waits for its result. ' +
      'Use it when the user asks to delegate work, or names another model with @provider/model. ' +
      'The child starts from the open project: it sees neither this conversation nor edits that you made and the user has not accepted, so the prompt must hold everything it needs. ' +
      'Its edits stay in its own copy until the user accepts them, so you do not see them either. ' +
      'The user may have to approve the task first. When the result takes long, the reply has a task id for wait_for_task.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: text('The whole task, for an agent that knows nothing about this conversation.'),
        title: text('A few words that name the task.'),
        provider: {
          type: 'string',
          enum: VENDOR_PROVIDERS,
          description:
            'The vendor of the child. Leave it out to use the model that the user named, or else the same model as yours.'
        },
        model: text('A model id of that vendor. Leave it out unless the user named one.')
      },
      required: ['prompt']
    },
    // It only starts work that the user approves and reviews.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: 'wait_for_task',
    title: 'Wait for a delegated task',
    description: 'Waits for a task of delegate_task and returns its result. Call it again while the task still works.',
    inputSchema: {
      type: 'object',
      properties: { task_id: text('The task id from delegate_task.') },
      required: ['task_id']
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }
]

const VISUAL_TOOL = {
  name: 'show_visual',
  title: 'Show a visual',
  description:
    'Shows an HTML page in the conversation, such as a chart, a diagram, a table, or a small interactive demo. ' +
    'Use it when seeing something helps the user more than text. ' +
    'The page runs in a sandbox without any network, so put all styles and scripts in the HTML itself. ' +
    'An image in your working folder can be named by its path, and Carbonide puts it into the page. ' +
    `Use the CSS variables ${THEME_COLORS.map(colorVariable).join(', ')}, and --font-ui, so the page fits the theme of the app. ` +
    'The page stands on --color-panel-background. Use --color-string for success and --color-needs-you for warnings.',
  inputSchema: {
    type: 'object',
    properties: {
      html: text('The page, or only the content of its body.'),
      title: text('A few words that name the visual.'),
      text: text('What the visual says, in words. The user can search for it. Without it, the text of the page is used.')
    },
    required: ['html']
  },
  annotations: { readOnlyHint: true, openWorldHint: false }
}

type Rpc = { id?: unknown; method?: unknown; params?: Record<string, unknown> }

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message)
  }
}

async function readBody(request: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** An empty text counts as left out, because some models fill in every field. */
function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function reply(response: ServerResponse, status: number, body?: unknown): void {
  response.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' })
  response.end(body === undefined ? undefined : JSON.stringify(body))
}

/**
 * Offers the tools of Carbonide to the agents as an MCP server on this computer. Each chat has a token of its own, so a
 * call always belongs to the chat that makes it, and no other program can start work.
 */
export function createDelegateServer(tools: DelegateTools): DelegateServer {
  const chats = new Map<string, string>()
  const tokens = new Map<string, string>()
  const offers = new Map<string, OfferedTools>()
  let listening: Promise<{ server: Server; url: string }> | null = null
  let closed = false

  async function callTool(chatId: string, params: Record<string, unknown>): Promise<unknown> {
    const input = (params.arguments ?? {}) as Record<string, unknown>
    const { delegates, visuals } = offers.get(chatId) ?? { delegates: false, visuals: false }
    let result: ToolReply
    if (visuals && params.name === VISUAL_TOOL.name) {
      const html = optionalText(input.html)
      result = html
        ? tools.show(chatId, { html, title: optionalText(input.title), text: optionalText(input.text) })
        : { text: 'The visual needs HTML.', isError: true }
    } else if (!delegates) {
      throw new RpcError(-32602, 'Unknown tool.')
    } else if (params.name === 'delegate_task') {
      const prompt = optionalText(input.prompt)
      const [title, provider, model] = [input.title, input.provider, input.model].map(optionalText)
      result = prompt
        ? await tools.delegate(chatId, { prompt, title, provider, model })
        : { text: 'The task needs a prompt.', isError: true }
    } else if (params.name === 'wait_for_task') {
      result = await tools.wait(chatId, optionalText(input.task_id) ?? '')
    } else {
      throw new RpcError(-32602, 'Unknown tool.')
    }
    return { content: [{ type: 'text', text: result.text }], isError: result.isError === true }
  }

  async function answer(chatId: string, { method, params = {} }: Rpc): Promise<unknown> {
    if (method === 'initialize') {
      const { protocolVersion } = params
      return {
        protocolVersion: typeof protocolVersion === 'string' ? protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: '1.0.0' }
      }
    }
    if (method === 'ping') {
      return {}
    }
    if (method === 'tools/list') {
      const offered = offers.get(chatId)
      return { tools: [...(offered?.delegates ? TOOLS : []), ...(offered?.visuals ? [VISUAL_TOOL] : [])] }
    }
    if (method === 'tools/call') {
      return callTool(chatId, params)
    }
    throw new RpcError(-32601, 'Method not found.')
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
    const chatId = token === undefined ? undefined : chats.get(token)
    if (chatId === undefined) {
      reply(response, 401)
      return
    }
    if (request.method !== 'POST') {
      // The server sends nothing by itself, so it has no stream to offer.
      reply(response, 405)
      return
    }
    const body = await readBody(request)
    if (body === null) {
      reply(response, 413)
      return
    }
    let message: Rpc | null
    try {
      message = JSON.parse(body) as Rpc | null
    } catch {
      message = null
    }
    if (typeof message?.method !== 'string') {
      reply(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request.' } })
      return
    }
    const { id } = message
    if (id === undefined) {
      reply(response, 202)
      return
    }
    try {
      reply(response, 200, { jsonrpc: '2.0', id, result: await answer(chatId, message) })
    } catch (error) {
      const code = error instanceof RpcError ? error.code : -32603
      const text = error instanceof Error ? error.message : 'The tool failed.'
      reply(response, 200, { jsonrpc: '2.0', id, error: { code, message: text } })
    }
  }

  function listen(): Promise<{ server: Server; url: string }> {
    return new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        handle(request, response).catch(() => response.destroy())
      })
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.unref()
        resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` })
      })
    })
  }

  return {
    serversFor: async (chatId, offered) => {
      if (closed) {
        throw new Error('The host is about to exit.')
      }
      offers.set(chatId, offered)
      listening ??= listen()
      const { url } = await listening.catch((error: unknown) => {
        // The next turn tries again.
        listening = null
        throw error
      })
      const token = tokens.get(chatId) ?? randomBytes(32).toString('hex')
      tokens.set(chatId, token)
      chats.set(token, chatId)
      return { [SERVER_NAME]: { type: 'http', url, headers: { Authorization: `Bearer ${token}` }, trusted: true } }
    },
    forget: (chatId) => {
      chats.delete(tokens.get(chatId) ?? '')
      tokens.delete(chatId)
      offers.delete(chatId)
    },
    close: () => {
      closed = true
      chats.clear()
      tokens.clear()
      listening?.then(
        ({ server }) => {
          server.close()
          server.closeAllConnections()
        },
        () => undefined
      )
    }
  }
}
