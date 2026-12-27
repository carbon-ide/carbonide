import { randomUUID } from 'node:crypto'
import type { AdapterEvent, AdapterMcpServers } from '../shared/adapters'
import type { ChatAnswerRequest, ChatEvent, ChatResult } from '../shared/chat'
import {
  MAX_APP_DATA,
  type ChatAppRequest,
  type ChatAppResult,
  type McpApp,
  type McpAppAction,
  type McpCall,
  type McpToolResult
} from '../shared/mcp-apps'
import type { AppTool, ConnectMcp, McpConnection } from './mcp-client'

const ASK_PREFIX = 'app:'
/** A page could otherwise fill the thread with requests. */
const MAX_ASKS = 3

/** The running turn of a chat, for the pages of its tools. */
export type AppTurn = {
  key: string
  sessionId: string
  cwd: string
  /** The servers from the settings that the session has. */
  servers: AdapterMcpServers
}

export type McpAppsOptions = {
  connect: ConnectMcp
  /** Null when the chat has no running turn. */
  turnOf: (chatId: string) => AppTurn | null
  publish: (event: ChatEvent) => void
}

type Ask = { chatId: string; sessionId: string; settle: (allowed: boolean) => void }

/** What the pages of one turn use. All of it ends with the turn. */
type Work = {
  connections: Map<string, Promise<McpConnection>>
  calls: Map<string, McpCall>
  /** Pages that are still read. The turn can end right after the call that they belong to. */
  showing: Set<Promise<void>>
}

const SHOW_AFTER_END_MS = 10_000

const NOT_RUNNING = 'The session is not running. Send a message first.'

function failed(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

function fits(value: unknown): boolean {
  return JSON.stringify(value).length <= MAX_APP_DATA
}

/** Claude writes `_` for each character that it does not allow in a name. */
function toolNamed({ tools }: McpConnection, name: string): AppTool | undefined {
  return tools.get(name) ?? [...tools].find(([known]) => known.replace(/[^\w-]/g, '_') === name)?.[1]
}

/** What the user reads before it happens. The whole input counts, so it is never cut without a word. */
function describe(action: Exclude<McpAppAction, { type: 'resource' }>): { app: string; detail: string } {
  if (action.type === 'tool') {
    return { app: `use the tool ${action.name}`, detail: JSON.stringify(action.input, null, 2) }
  }
  if (action.type === 'message') {
    return { app: 'send this message to the agent', detail: action.text }
  }
  const size = Math.floor((action.data.length * 3) / 4)
  return { app: 'save a file', detail: `${action.name}, ${size.toLocaleString('en-US')} bytes` }
}

/**
 * Shows the pages that MCP servers have for their tools, and does what those pages ask for. The page is not trusted, and
 * neither is the window that passes its wishes on, so every rule is checked here.
 */
export function createMcpApps({ connect, turnOf, publish }: McpAppsOptions) {
  const asks = new Map<string, Ask>()
  const works = new Map<string, Work>()
  const ending = new Set<Work>()
  /** The servers without any page, so later calls start no second process for them. */
  const plain = new Set<string>()

  function workOf(turn: AppTurn): Work {
    const known = works.get(turn.key)
    if (known) {
      return known
    }
    const work: Work = { connections: new Map(), calls: new Map(), showing: new Set() }
    works.set(turn.key, work)
    return work
  }

  function connection(turn: AppTurn, name: string): Promise<McpConnection> | null {
    const server = Object.hasOwn(turn.servers, name) ? turn.servers[name] : undefined
    if (!server) {
      return null
    }
    const { connections } = workOf(turn)
    let opened = connections.get(name)
    if (!opened) {
      opened = connect(server, turn.cwd)
      connections.set(name, opened)
      // The next use tries again.
      opened.catch(() => connections.delete(name))
    }
    return opened
  }

  async function show(chatId: string, turn: AppTurn, callId: string, call: McpCall, result: McpToolResult): Promise<void> {
    const identity = JSON.stringify(turn.servers[call.server])
    if (plain.has(identity)) {
      return
    }
    const opened = await connection(turn, call.server)
    if (!opened) {
      return
    }
    if (![...opened.tools.values()].some(({ page }) => page !== null)) {
      plain.add(identity)
      return
    }
    const uri = toolNamed(opened, call.tool)?.page
    const html = uri ? await opened.page(uri) : null
    if (html) {
      const app: McpApp = {
        ...call,
        input: fits(call.input) ? call.input : {},
        html,
        result: fits(result) ? result : null
      }
      publish({ chatId, event: { type: 'app', sessionId: turn.sessionId, callId, app } })
    }
  }

  function ask(chatId: string, turn: AppTurn, server: string, action: Parameters<typeof describe>[0]): Promise<boolean> {
    return new Promise((resolve) => {
      const requestId = `${ASK_PREFIX}${randomUUID()}`
      const { sessionId } = turn
      asks.set(requestId, {
        chatId,
        sessionId,
        settle: (allowed) => {
          asks.delete(requestId)
          resolve(allowed)
        }
      })
      publish({ chatId, event: { type: 'permission', sessionId, requestId, tool: server, ...describe(action) } })
    })
  }

  async function run({ chatId, server, action }: ChatAppRequest): Promise<ChatAppResult> {
    const turn = turnOf(chatId)
    if (!turn) {
      return failed(NOT_RUNNING)
    }
    const isCurrent = (): boolean => turnOf(chatId)?.key === turn.key
    const connecting = connection(turn, server)
    if (!connecting) {
      return failed(`The session does not have the MCP server "${server}".`)
    }
    const opened = await connecting
    if (!isCurrent()) {
      return failed(NOT_RUNNING)
    }
    if (action.type === 'resource') {
      return { ok: true, result: await opened.read(action.uri) }
    }
    const tool = action.type === 'tool' ? opened.tools.get(action.name) : undefined
    if (action.type === 'tool' && !tool?.forApps) {
      return failed(`The page cannot use a tool with the name "${action.name}".`)
    }
    // Only the server's own word that nothing changes makes a question unnecessary. This holds in every mode, because
    // the mode is about the agent and not about a page.
    if (!tool?.readOnly) {
      if ([...asks.values()].filter((entry) => entry.chatId === chatId).length >= MAX_ASKS) {
        return failed('Other requests of the page still wait for the user.')
      }
      if (!(await ask(chatId, turn, server, action))) {
        return failed('The user did not allow this.')
      }
      if (!isCurrent()) {
        return failed(NOT_RUNNING)
      }
    }
    return action.type === 'tool' ? { ok: true, result: await opened.call(action.name, action.input) } : { ok: true }
  }

  function dropAsks(chatId: string): void {
    for (const [requestId, { chatId: owner, sessionId, settle }] of asks) {
      if (owner === chatId) {
        settle(false)
        publish({ chatId, event: { type: 'request.resolved', sessionId, requestId } })
      }
    }
  }

  function closeAll({ connections }: Work): void {
    for (const opened of connections.values()) {
      void opened.then((connected) => connected.close()).catch(() => undefined)
    }
  }

  async function end(work: Work): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SHOW_AFTER_END_MS)
    })
    await Promise.race([Promise.allSettled(work.showing), late])
    clearTimeout(timer)
    ending.delete(work)
    closeAll(work)
  }

  return {
    /** Follows the tool calls of a chat, and shows the page of a call when it is done. */
    follow: (chatId: string, event: Extract<AdapterEvent, { type: 'tool' | 'tool.ended' }>): void => {
      const turn = turnOf(chatId)
      if (!turn) {
        return
      }
      if (event.type === 'tool') {
        // The page of a subagent's call has no place in the thread.
        if (event.callId && event.mcp && !event.subagentId && Object.hasOwn(turn.servers, event.mcp.server)) {
          workOf(turn).calls.set(event.callId, event.mcp)
        }
        return
      }
      const { calls } = workOf(turn)
      const call = calls.get(event.callId)
      calls.delete(event.callId)
      if (call && event.status === 'completed') {
        const result = event.result ?? { content: event.output ? [{ type: 'text', text: event.output }] : [] }
        // The call itself is shown in any case, so a server that does not answer Carbonide changes nothing.
        const { showing } = workOf(turn)
        const shown = show(chatId, turn, event.callId, call, result).catch(() => undefined)
        showing.add(shown)
        void shown.then(() => showing.delete(shown))
      }
    },

    run: (request: ChatAppRequest): Promise<ChatAppResult> =>
      run(request).catch((error: unknown) =>
        failed(turnOf(request.chatId) ? (error instanceof Error ? error.message : 'The server failed.') : NOT_RUNNING)
      ),

    /** Takes the answer to a request of a page. Null when the request is not one. */
    answer: (request: ChatAnswerRequest): ChatResult | null => {
      if (!request.requestId.startsWith(ASK_PREFIX)) {
        return null
      }
      const found = asks.get(request.requestId)
      if (found?.chatId !== request.chatId) {
        return failed('That permission request is not waiting for an answer.')
      }
      if (!('decision' in request)) {
        return failed('Permission answers must be allow or deny.')
      }
      found.settle(request.decision === 'allow')
      return { ok: true }
    },

    /** The turn is over, so nothing may be asked or done for its pages any more. */
    ended: (chatId: string, key: string): void => {
      const work = works.get(key)
      if (work) {
        works.delete(key)
        dropAsks(chatId)
        ending.add(work)
        void end(work)
      }
    },

    close: (): void => {
      for (const work of [...works.values(), ...ending]) {
        closeAll(work)
      }
      works.clear()
      asks.forEach(({ settle }) => settle(false))
    }
  }
}
