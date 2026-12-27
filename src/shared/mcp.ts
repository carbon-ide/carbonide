import { isLoopbackUrl } from './adapters'

/** The name that the agents know the tools of Carbonide by. No other server can have it. */
export const OWN_MCP_SERVER = 'carbonide'

type McpServerPlace =
  | { type: 'stdio'; command: string; args: string[] }
  | { type: 'http' | 'sse'; url: string }

/** A server that every new agent session gets, as the settings file and the window have it. It holds no secret. */
export type SavedMcpServer = McpServerPlace & {
  name: string
  enabled: boolean
  /** The names of the environment variables or headers. Their values are kept encrypted in another file. */
  secrets: string[]
  /** The user signed in with the browser. */
  signedIn?: true
}

/** What the user entered. A name in `secrets` without a value here keeps the value it has. */
export type McpServerInput = McpServerPlace & {
  name: string
  secrets: string[]
  values: Record<string, string>
  /** The name that the server had before this change. Absent for a new one. */
  previous?: string
}

export type McpResult = { ok: true; servers: SavedMcpServer[] } | { ok: false; error: string }

export type McpApi = {
  save: (input: McpServerInput) => Promise<McpResult>
  enable: (name: string, enabled: boolean) => Promise<McpResult>
  remove: (name: string) => Promise<McpResult>
  /** Opens the sign-in page of the server in the browser. Resolves when the user is done there. */
  signIn: (name: string) => Promise<McpResult>
}

/** Codex takes no other names. */
const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isPlace(value: Partial<Record<string, unknown>>): boolean {
  return value.type === 'stdio'
    ? isText(value.command) && Array.isArray(value.args) && value.args.every((arg) => typeof arg === 'string')
    : (value.type === 'http' || value.type === 'sse') && isText(value.url)
}

function isNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText)
}

export function isMcpServerInput(value: unknown): value is McpServerInput {
  const input = value as McpServerInput | null
  return (
    !!input &&
    typeof input === 'object' &&
    isPlace(input) &&
    typeof input.name === 'string' &&
    isNames(input.secrets) &&
    !!input.values &&
    typeof input.values === 'object' &&
    Object.values(input.values).every((entry) => typeof entry === 'string') &&
    (input.previous === undefined || typeof input.previous === 'string')
  )
}

/** Why this server cannot be saved, or null. */
export function mcpProblem(input: McpServerInput): string | null {
  if (!SERVER_NAME.test(input.name)) {
    return 'Use only letters, digits, "_", and "-" in the name.'
  }
  if (input.name === OWN_MCP_SERVER) {
    return `The name "${OWN_MCP_SERVER}" belongs to the tools of Carbonide. Choose another name.`
  }
  const valid = input.type === 'stdio' ? ENV_NAME : HEADER_NAME
  const wrong = input.secrets.find((name) => !valid.test(name))
  if (wrong !== undefined) {
    return `"${wrong}" is not a valid name for ${input.type === 'stdio' ? 'an environment variable' : 'a header'}.`
  }
  if (Object.values(input.values).some((entry) => /[\r\n\0]/.test(entry))) {
    return 'A value cannot have a line break.'
  }
  if (input.type === 'stdio') {
    return null
  }
  let url: URL
  try {
    url = new URL(input.url)
  } catch {
    return 'Enter a full URL, such as https://example.com/mcp.'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'The URL must start with https:// or http://.'
  }
  if (url.username || url.password) {
    return 'The settings file would show the password in this URL. Use a header instead.'
  }
  return input.secrets.length > 0 && url.protocol !== 'https:' && !isLoopbackUrl(input.url)
    ? 'A server that gets headers must use https.'
    : null
}

/** Keeps only the fields of a saved server, so a value that was put in the settings file is dropped. */
export function parseMcpServers(value: unknown): SavedMcpServer[] {
  const found = new Map<string, SavedMcpServer>()
  for (const entry of Array.isArray(value) ? (value as Array<SavedMcpServer | null>) : []) {
    if (!entry || typeof entry !== 'object' || !isPlace(entry) || !isNames(entry.secrets ?? [])) {
      continue
    }
    const { name, enabled, secrets = [], signedIn } = entry
    if (typeof name !== 'string' || !SERVER_NAME.test(name) || name === OWN_MCP_SERVER) {
      continue
    }
    found.set(name, {
      name,
      enabled: enabled !== false,
      secrets,
      ...(entry.type === 'stdio'
        ? { type: entry.type, command: entry.command, args: entry.args }
        : { type: entry.type, url: entry.url }),
      ...(signedIn === true ? { signedIn } : {})
    })
  }
  return [...found.values()]
}

/** The hidden skills by project path. */
export function parseHiddenSkills(value: unknown): Record<string, string[]> {
  const entries: Array<[string, unknown]> = value && typeof value === 'object' ? Object.entries(value) : []
  return Object.fromEntries(entries.filter((entry): entry is [string, string[]] => isNames(entry[1])))
}
