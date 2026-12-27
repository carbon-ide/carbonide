import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { ChatResult, FilesApi } from '../../shared/chat'
import { isRecord, type ChatAppResult, type McpAppAction } from '../../shared/mcp-apps'
import { colorVariable, type ThemeColor } from '../../shared/themes'
import type { ThreadApp } from '../../shared/threads'
import { LOST_PAGE, SandboxFrame, readTheme } from './SandboxFrame'

const PROTOCOL_VERSION = '2026-01-26'
const VIEW_ONLY = 'The session is not running, so the app can only be viewed.'

const INVALID_REQUEST = -32600
const UNKNOWN_METHOD = -32601
const INVALID_PARAMS = -32602
const REFUSED = -32000

type Id = string | number
type Post = (data: unknown) => void

/** The names that MCP Apps define for colors, without `--color-`, and the color of the theme for each. */
const STANDARD_COLORS: Record<string, ThemeColor> = {
  'background-primary': 'panel.background',
  'background-secondary': 'raised.background',
  'background-tertiary': 'app.background',
  'text-primary': 'text',
  'text-secondary': 'text.muted',
  'text-danger': 'danger',
  'text-warning': 'needsYou',
  'text-success': 'string',
  'border-primary': 'border',
  'border-secondary': 'border'
}

function hostContext(): Record<string, unknown> {
  const { dark, tokens } = readTheme()
  const font = tokens['--font-ui'] ?? ''
  const variables = {
    ...Object.fromEntries(
      Object.entries(STANDARD_COLORS).map(([name, own]) => [`--color-${name}`, tokens[colorVariable(own)] ?? ''])
    ),
    '--font-sans': font,
    '--font-mono': font
  }
  return {
    theme: dark ? 'dark' : 'light',
    styles: { variables },
    displayMode: 'inline',
    availableDisplayModes: ['inline'],
    platform: 'desktop'
  }
}

/** The text of a message. Null when it also has something that would be left out without a word. */
function messageText(content: unknown): string | null {
  const blocks = Array.isArray(content) ? content : [content]
  const texts = blocks.map((block) =>
    isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : null
  )
  return texts.includes(null) ? null : texts.join('\n\n').trim() || null
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000))
  }
  return btoa(binary)
}

/** The one file that the page wants to save. A link to a file is not followed, because Carbonide would have to load it. */
function fileAction(contents: unknown): McpAppAction | null {
  const [entry, ...others] = Array.isArray(contents) ? contents : []
  const resource = isRecord(entry) && entry.type === 'resource' ? entry.resource : null
  if (others.length > 0 || !isRecord(resource) || typeof resource.uri !== 'string') {
    return null
  }
  const name = resource.uri.split(/[\\/]/).at(-1) || 'file'
  if (typeof resource.blob === 'string') {
    return { type: 'file', name, data: resource.blob }
  }
  return typeof resource.text === 'string' ? { type: 'file', name, data: toBase64(resource.text) } : null
}

/** What a request of the page means. Null when it is not complete, and undefined when there is no such request. */
function actionOf(method: string, params: Record<string, unknown>): McpAppAction | null | undefined {
  if (method === 'tools/call') {
    const { name, arguments: input = {} } = params
    return typeof name === 'string' && isRecord(input) ? { type: 'tool', name, input } : null
  }
  if (method === 'resources/read') {
    return typeof params.uri === 'string' ? { type: 'resource', uri: params.uri } : null
  }
  if (method === 'ui/message') {
    const text = messageText(params.content)
    return text === null ? null : { type: 'message', text }
  }
  return method === 'ui/download-file' ? fileAction(params.contents) : undefined
}

/**
 * The page that an MCP server shows for a call of its tool. It speaks the MCP Apps protocol, and this passes its wishes
 * on to the host, which asks the user before anything happens. The page has no other way out of its frame.
 */
export function McpAppFrame({
  app,
  running,
  onAction,
  files
}: {
  app: ThreadApp
  /** The session of the thread runs, so the page can do something. */
  running: boolean
  onAction: (server: string, action: McpAppAction) => Promise<ChatAppResult>
  files?: FilesApi
}): ReactElement {
  const page = useRef<Post | null>(null)
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    const observer = new MutationObserver(() =>
      page.current?.({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: hostContext() })
    )
    observer.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  const perform = async (action: McpAppAction): Promise<ChatAppResult> => {
    if (!running) {
      return { ok: false, error: VIEW_ONLY }
    }
    const result = await onAction(app.server, action)
    if (!result.ok || action.type !== 'file') {
      return result
    }
    const saved: ChatResult = files
      ? await files.export(action.name, action.data)
      : { ok: false, error: 'Files cannot be saved here.' }
    return saved
  }

  const onRequest = async (id: Id, method: string, params: Record<string, unknown>, post: Post): Promise<void> => {
    const reply = (result: unknown): void => post({ jsonrpc: '2.0', id, result })
    const refuse = (code: number, message: string): void => post({ jsonrpc: '2.0', id, error: { code, message } })
    if (method === 'ui/initialize') {
      reply({
        protocolVersion: PROTOCOL_VERSION,
        hostInfo: { name: 'Carbonide', version: '1.0.0' },
        hostCapabilities: { serverTools: {}, serverResources: {}, message: { text: {} }, downloadFile: {} },
        hostContext: hostContext()
      })
      return
    }
    if (method === 'ping') {
      reply({})
      return
    }
    if (method === 'ui/request-display-mode') {
      reply({ mode: 'inline' })
      return
    }
    const action = actionOf(method, params)
    if (!action) {
      refuse(
        action === null ? INVALID_PARAMS : UNKNOWN_METHOD,
        action === null ? `Carbonide cannot do this ${method}.` : `Carbonide does not support ${method}.`
      )
      return
    }
    setProblem(null)
    const result = await perform(action).catch((error: unknown) => ({
      ok: false as const,
      error: error instanceof Error ? error.message : 'The app could not do that.'
    }))
    if (!result.ok) {
      setProblem(result.error)
    }
    if (action.type === 'message' || action.type === 'file') {
      // These two say in their result that the user or the host refused.
      reply(result.ok ? {} : { isError: true })
    } else if (result.ok) {
      reply(result.result ?? {})
    } else {
      refuse(REFUSED, result.error)
    }
  }

  const onMessage = (data: unknown, post: Post): void => {
    if (!isRecord(data) || data.jsonrpc !== '2.0' || typeof data.method !== 'string') {
      return
    }
    const { id, method } = data
    if (id === undefined) {
      if (method === 'ui/notifications/initialized') {
        page.current = post
        post({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: app.input } })
        if (app.result) {
          post({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: app.result })
        }
      }
      return
    }
    if (typeof id !== 'string' && typeof id !== 'number') {
      post({ jsonrpc: '2.0', id: null, error: { code: INVALID_REQUEST, message: 'The request has no valid id.' } })
      return
    }
    void onRequest(id, method, isRecord(data.params) ? data.params : {}, post)
  }

  const title = `${app.tool} from ${app.server}`
  return (
    <figure className="chat-visual">
      <figcaption className="chat-visual__title">{running ? title : `${title} (view only)`}</figcaption>
      <SandboxFrame title={title} html={app.html ?? LOST_PAGE} onMessage={onMessage} />
      {problem ? (
        <p className="chat-rail__item chat-rail__item--note" role="status">
          {problem}
        </p>
      ) : null}
    </figure>
  )
}
