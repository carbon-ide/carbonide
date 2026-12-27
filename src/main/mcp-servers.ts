import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMcpUrl, mcpHeadersStayPrivate, type AdapterMcpServers } from '../shared/adapters'
import { mcpProblem, type McpResult, type McpServerInput, type SavedMcpServer } from '../shared/mcp'
import type { McpLogin } from './mcp-login'
import { readSettings, updateSettings } from './persist'

/** The part of Electron's `safeStorage` that is needed here. The key is in the keychain of the system. */
export type SecretCipher = {
  available: () => boolean
  encrypt: (text: string) => Buffer
  decrypt: (data: Buffer) => string
}

/** What the settings file must not hold about one server. */
type Secrets = { values: Record<string, string>; login?: McpLogin }

/** The server refused the refresh token, so only a new sign-in helps. */
export class LoginEndedError extends Error {}

/** Signs in to a server, or renews a login that is about to end. */
export type McpSignIn = {
  open: (url: string) => Promise<McpLogin>
  /** Rejects with a `LoginEndedError` only when the server says that the login ended. */
  renew: (url: string, login: McpLogin) => Promise<McpLogin>
}

export type McpStore = ReturnType<typeof createMcpStore>

const NO_KEYCHAIN =
  'This computer has no keychain that Carbonide can use, so secret values and logins cannot be saved. Nothing was changed.'

/** How long a message waits for the renewals. One that takes longer goes on, and its login is saved for later messages. */
const RENEW_WAIT_MS = 10_000

/** Rejects when `work` takes too long, but does not stop it. */
async function waitFor(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The server did not answer in time.')), ms)
  })
  try {
    await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

export function secretsPath(userDataDir: string): string {
  return join(userDataDir, 'mcp-secrets.json')
}

function failed(error: string): McpResult {
  return { ok: false, error }
}

/** Keeps the servers in the settings file and their secrets, encrypted, in a file of their own. */
export function createMcpStore(
  userDataDir: string,
  cipher: SecretCipher,
  signIn: McpSignIn,
  renewWaitMs: number = RENEW_WAIT_MS
) {
  const saved = (): SavedMcpServer[] => readSettings(userDataDir).mcpServers

  function readFile(): Record<string, string> {
    try {
      const parsed = JSON.parse(readFileSync(secretsPath(userDataDir), 'utf8')) as unknown
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {}
    } catch {
      return {}
    }
  }

  /** Null when there are secrets that this computer can no longer read. */
  function read(name: string): Secrets | null {
    const data = readFile()[name]
    if (data === undefined) {
      return { values: {} }
    }
    try {
      return JSON.parse(cipher.decrypt(Buffer.from(data, 'base64'))) as Secrets
    } catch {
      return null
    }
  }

  function write(change: (entries: Record<string, string>) => void): void {
    const entries = readFile()
    change(entries)
    mkdirSync(userDataDir, { recursive: true })
    const path = secretsPath(userDataDir)
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
  }

  function put(name: string, secrets: Secrets, previous = name): void {
    const isEmpty = Object.keys(secrets.values).length === 0 && !secrets.login
    write((entries) => {
      delete entries[previous]
      if (isEmpty) {
        delete entries[name]
      } else {
        entries[name] = cipher.encrypt(JSON.stringify(secrets)).toString('base64')
      }
    })
  }

  function store(servers: SavedMcpServer[]): McpResult {
    return { ok: true, servers: updateSettings(userDataDir, { mcpServers: servers }).mcpServers }
  }

  function change(name: string, update: (server: SavedMcpServer) => SavedMcpServer): McpResult {
    return store(saved().map((server) => (server.name === name ? update(server) : server)))
  }

  /** The renewals that run now. Many servers accept a refresh token only once, so messages sent together share one. */
  const renewals = new Map<string, Promise<void>>()

  function renew(url: string, login: McpLogin): Promise<void> {
    const token = login.tokens.access_token
    const key = JSON.stringify([url, token])
    const running = renewals.get(key)
    if (running) {
      return running
    }
    const work = signIn
      .renew(url, login)
      .then((renewed) => {
        if (renewed === login) {
          return
        }
        // The user can change, rename, or remove the server in the meantime. The login belongs only to the one that
        // still has the old login and the same address.
        for (const server of saved()) {
          const secrets = server.type !== 'stdio' && server.url === url ? read(server.name) : null
          if (secrets?.login?.tokens.access_token === token) {
            put(server.name, { ...secrets, login: renewed })
          }
        }
      })
      .finally(() => renewals.delete(key))
    renewals.set(key, work)
    return work
  }

  return {
    save: (input: McpServerInput): McpResult => {
      const problem = mcpProblem(input)
      if (problem) {
        return failed(problem)
      }
      const servers = saved()
      const { name, secrets: names, previous } = input
      const before = servers.find((server) => server.name === previous)
      if (servers.some((server) => server.name === name && server !== before)) {
        return failed(`There is already a server with the name "${name}".`)
      }
      const known = before ? read(before.name) : { values: {} }
      const values: Record<string, string> = {}
      for (const key of names) {
        const value = input.values[key] || known?.values[key]
        if (!value) {
          return failed(`Enter a value for "${key}".`)
        }
        values[key] = value
      }
      // A login belongs to the server that gave it.
      const samePlace = before && before.type !== 'stdio' && input.type !== 'stdio' && before.url === input.url
      const login = samePlace ? known?.login : undefined
      if ((names.length > 0 || login) && !cipher.available()) {
        return failed(NO_KEYCHAIN)
      }
      const next: SavedMcpServer = {
        name,
        enabled: before?.enabled ?? true,
        secrets: names,
        ...(input.type === 'stdio'
          ? { type: input.type, command: input.command.trim(), args: input.args }
          : { type: input.type, url: input.url.trim() }),
        ...(login ? { signedIn: true as const } : {})
      }
      put(name, { values, ...(login ? { login } : {}) }, before?.name)
      return store(before ? servers.map((server) => (server === before ? next : server)) : [...servers, next])
    },

    enable: (name: string, enabled: boolean): McpResult => change(name, (server) => ({ ...server, enabled })),

    remove: (name: string): McpResult => {
      put(name, { values: {} })
      return store(saved().filter((server) => server.name !== name))
    },

    signIn: async (name: string): Promise<McpResult> => {
      const server = saved().find((entry) => entry.name === name)
      if (!server || server.type === 'stdio') {
        return failed('Only a server with a URL has a sign-in page.')
      }
      // The login goes into a header, and no session takes a server that would send one in the open.
      if (!mcpHeadersStayPrivate({ type: server.type, url: server.url, headers: { Authorization: '' } })) {
        return failed('A server that you sign in to must use https.')
      }
      if (!cipher.available()) {
        return failed(NO_KEYCHAIN)
      }
      let login: McpLogin
      try {
        login = await signIn.open(server.url)
      } catch (error) {
        return failed(error instanceof Error ? error.message : 'The sign-in did not work.')
      }
      // The user can change or remove the server while the browser is open.
      const now = saved().find((entry) => entry.name === name)
      if (!now || now.type === 'stdio' || now.url !== server.url) {
        return failed('The server was changed during the sign-in. Sign in again.')
      }
      put(name, { values: read(name)?.values ?? {}, login })
      return change(name, (entry) => ({ ...entry, signedIn: true }))
    },

    /**
     * The enabled servers with their secrets, for the host only. `logins` names the ones that get a login in a header, and
     * `problems` each one that is left out.
     */
    resolve: async (): Promise<{ servers: AdapterMcpServers; logins?: string[]; problems: string[] }> => {
      /** Why a login was not renewed, by its access token. */
      const failures = new Map<string, unknown>()
      await Promise.all(
        saved().map(async (server) => {
          const login = server.enabled && server.type !== 'stdio' ? read(server.name)?.login : undefined
          if (login && server.type !== 'stdio') {
            await waitFor(renew(server.url, login), renewWaitMs).catch((error: unknown) =>
              failures.set(login.tokens.access_token, error)
            )
          }
        })
      )
      // The user can change the servers during the renewals, so all of this is read after them, without another wait.
      const servers: AdapterMcpServers = {}
      const logins: string[] = []
      const problems: string[] = []
      for (const server of saved().filter(({ enabled }) => enabled)) {
        const { name } = server
        const secrets = read(name)
        if (!secrets || server.secrets.some((key) => !secrets.values[key])) {
          problems.push(
            `The MCP server "${name}" was left out, because its secret values could not be read. Enter them again in Settings.`
          )
          continue
        }
        if (server.type === 'stdio') {
          servers[name] = { type: 'stdio', command: server.command, args: server.args, env: secrets.values }
          continue
        }
        if (!isMcpUrl(server.url)) {
          // Only an edited settings file, or one of an earlier version, has such a server.
          problems.push(
            `The MCP server "${name}" was left out, because its URL does not start with https:// or http://. Change it in Settings.`
          )
          continue
        }
        const { login } = secrets
        const failure = login && failures.get(login.tokens.access_token)
        // A login is renewed some minutes before its end, so it can still work after a renewal that failed.
        if (failure && (login.expiresAt ?? 0) <= Date.now()) {
          problems.push(
            failure instanceof LoginEndedError
              ? `The MCP server "${name}" was left out, because its login ended. Sign in again in Settings.`
              : `The MCP server "${name}" was left out, because its login could not be renewed. Send a message later to try again. If that keeps happening, sign in again in Settings.`
          )
          continue
        }
        if (login) {
          logins.push(name)
        }
        const headers = {
          ...secrets.values,
          ...(login ? { Authorization: `Bearer ${login.tokens.access_token}` } : {})
        }
        servers[name] = {
          type: server.type,
          url: server.url,
          ...(Object.keys(headers).length > 0 ? { headers } : {})
        }
      }
      return { servers, ...(logins.length > 0 ? { logins } : {}), problems }
    }
  }
}
