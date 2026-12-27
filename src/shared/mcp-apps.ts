export const MAX_APP_HTML = 3_000_000
/** The input and the result of the call, each as JSON. */
export const MAX_APP_DATA = 500_000
const MAX_APP_MESSAGE = 20_000
/** Base64 is a third longer than the file. */
const MAX_APP_FILE = 14_000_000
const MAX_FILE_NAME = 200

/** What a tool of an MCP server answered, as MCP defines it. */
export type McpToolResult = { content: unknown[]; structuredContent?: Record<string, unknown>; isError?: boolean }

/** The call of an MCP tool, as the vendor reports it. */
export type McpCall = { server: string; tool: string; input: Record<string, unknown> }

/** The page that an MCP server shows for a call of its tool. It has all it needs to be looked at later. */
export type McpApp = McpCall & {
  html: string
  /** Null when it was too large to save. */
  result: McpToolResult | null
}

/** What a page asks for. Everything but a read waits for the user. */
export type McpAppAction =
  | { type: 'tool'; name: string; input: Record<string, unknown> }
  | { type: 'resource'; uri: string }
  | { type: 'message'; text: string }
  /** `data` is Base64. */
  | { type: 'file'; name: string; data: string }

export type ChatAppRequest = { chatId: string; server: string; action: McpAppAction }

/** `result` is what the server answered to a tool call or a read. */
export type ChatAppResult = { ok: true; result?: unknown } | { ok: false; error: string }

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit
}

export function isMcpCall(value: unknown): value is McpCall {
  return isRecord(value) && isText(value.server, 100) && isText(value.tool, 1000) && isRecord(value.input)
}

export function isMcpToolResult(value: unknown): value is McpToolResult {
  return (
    isRecord(value) &&
    Array.isArray(value.content) &&
    (value.structuredContent === undefined || isRecord(value.structuredContent)) &&
    (value.isError === undefined || typeof value.isError === 'boolean')
  )
}

export function isMcpApp(value: unknown): value is McpApp {
  if (!isMcpCall(value)) {
    return false
  }
  const { html, result } = value as Partial<McpApp>
  return isText(html, MAX_APP_HTML) && (result === null || isMcpToolResult(result))
}

function isAction(value: unknown): value is McpAppAction {
  if (!isRecord(value)) {
    return false
  }
  if (value.type === 'tool') {
    return isText(value.name, 1000) && isRecord(value.input)
  }
  if (value.type === 'resource') {
    return isText(value.uri, 4000)
  }
  if (value.type === 'message') {
    return isText(value.text, MAX_APP_MESSAGE)
  }
  return value.type === 'file' && isText(value.name, MAX_FILE_NAME) && isFileData(value.data)
}

export function isFileData(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_APP_FILE && /^[A-Za-z0-9+/]*={0,2}$/.test(value)
}

/** The page chose the name, so it is only a name and never a path. */
export function safeFileName(name: string): string {
  const last = name.split(/[\\/]/).at(-1) ?? ''
  const plain = last.replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '').replace(/^\.+/, '').trim()
  return plain.slice(0, MAX_FILE_NAME) || 'file'
}

export function isChatAppRequest(value: unknown): value is ChatAppRequest {
  return isRecord(value) && isText(value.chatId, 1000) && isText(value.server, 100) && isAction(value.action)
}
