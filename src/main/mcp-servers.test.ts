import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAdapterMcpServers } from '../shared/adapters'
import type { McpServerInput } from '../shared/mcp'
import { createMcpSignIn, type McpLogin } from './mcp-login'
import { secretsPath } from './mcp-servers'
import { TEST_CIPHER, testStore } from './mcp.fixtures'
import { readSettings, settingsPath } from './persist'

const SECRET = 'sk-very-secret'
const newDir = (): string => mkdtempSync(join(tmpdir(), 'carbonide-mcp-'))
const program = (fields: Partial<McpServerInput> = {}): McpServerInput =>
  ({
    name: 'docs',
    type: 'stdio',
    command: 'docs-mcp',
    args: ['--fast'],
    secrets: ['DOCS_TOKEN'],
    values: { DOCS_TOKEN: SECRET },
    ...fields
  }) as McpServerInput
const site = (fields: Partial<McpServerInput> = {}): McpServerInput =>
  ({ name: 'web', type: 'http', url: 'https://example.com/mcp', secrets: [], values: {}, ...fields }) as McpServerInput

describe('the MCP servers of the user', () => {
  it('gives an added server to the sessions, and keeps its secret out of the settings file', async () => {
    const dir = newDir()
    const store = testStore(dir)
    const saved = store.save(program())
    expect(saved).toEqual({
      ok: true,
      servers: [
        { name: 'docs', type: 'stdio', command: 'docs-mcp', args: ['--fast'], enabled: true, secrets: ['DOCS_TOKEN'] }
      ]
    })
    // The answer goes to the window.
    expect(JSON.stringify(saved)).not.toContain(SECRET)
    expect(readFileSync(settingsPath(dir), 'utf8')).not.toContain(SECRET)
    expect(readFileSync(secretsPath(dir), 'utf8')).not.toContain(SECRET)
    if (process.platform !== 'win32') {
      expect(statSync(secretsPath(dir)).mode & 0o777).toBe(0o600)
    }
    await expect(store.resolve()).resolves.toEqual({
      servers: { docs: { type: 'stdio', command: 'docs-mcp', args: ['--fast'], env: { DOCS_TOKEN: SECRET } } },
      problems: []
    })
  })

  it('leaves a disabled server out until it is enabled again', async () => {
    const store = testStore(newDir())
    store.save(program())
    store.save(site())
    expect(store.enable('docs', false)).toMatchObject({ servers: [{ name: 'docs', enabled: false }, { name: 'web' }] })
    expect(Object.keys((await store.resolve()).servers)).toEqual(['web'])
    store.enable('docs', true)
    expect(Object.keys((await store.resolve()).servers)).toEqual(['docs', 'web'])
  })

  it('keeps a secret that is not entered again, also under a new name, and deletes it with the server', async () => {
    const dir = newDir()
    const store = testStore(dir)
    store.save(program())
    store.save(program({ name: 'manual', previous: 'docs', values: {} }))
    const { servers } = await store.resolve()
    expect(servers).toEqual({ manual: expect.objectContaining({ env: { DOCS_TOKEN: SECRET } }) })

    expect(store.remove('manual')).toEqual({ ok: true, servers: [] })
    expect(readFileSync(secretsPath(dir), 'utf8').trim()).toBe('{}')
    expect(store.save(program({ values: {} }))).toEqual({ ok: false, error: 'Enter a value for "DOCS_TOKEN".' })
  })

  it.each([
    ['the name of the tools of Carbonide', program({ name: 'carbonide' })],
    ['a name that Codex refuses', program({ name: 'a.b' })],
    ['a password in the URL', site({ url: 'https://me:pass@example.com/mcp' })],
    ['headers without https', site({ url: 'http://example.com/mcp', secrets: ['X-Key'], values: { 'X-Key': SECRET } })],
    ['a value with a line break', program({ values: { DOCS_TOKEN: 'a\nb' } })],
    ['another protocol', site({ url: 'file:///etc/passwd' })],
    ['a URL without a slash', site({ url: 'https:/example.com/mcp' })],
    ['a URL without both slashes', site({ url: 'https:example.com/mcp' })]
  ])('refuses %s', (_what, input) => {
    const dir = newDir()
    expect(testStore(dir).save(input)).toMatchObject({ ok: false })
    expect(readSettings(dir).mcpServers).toEqual([])
  })

  it('saves no secret without a keychain', () => {
    const dir = newDir()
    const store = testStore(dir, { cipher: { ...TEST_CIPHER, available: () => false } })
    expect(store.save(program())).toMatchObject({ ok: false, error: expect.stringContaining('no keychain') })
    expect(existsSync(secretsPath(dir))).toBe(false)
    expect(store.save(program({ secrets: [], values: {} }))).toMatchObject({ ok: true })
  })

  it('says which server is left out when its secret can no longer be read', async () => {
    const dir = newDir()
    const store = testStore(dir)
    store.save(program())
    writeFileSync(secretsPath(dir), '{"docs":"broken"}')
    await expect(store.resolve()).resolves.toEqual({
      servers: {},
      problems: [expect.stringContaining('"docs" was left out')]
    })
  })

  it('leaves out a server with a URL that the host would refuse, so the other ones still work', async () => {
    const dir = newDir()
    const store = testStore(dir)
    store.save(program())
    store.save(site())
    const settings = readFileSync(settingsPath(dir), 'utf8')
    writeFileSync(settingsPath(dir), settings.replace('https://example.com', 'example.com'))
    const { servers, problems } = await store.resolve()
    expect(Object.keys(servers)).toEqual(['docs'])
    expect(isAdapterMcpServers(servers)).toBe(true)
    expect(problems).toEqual([expect.stringContaining('"web" was left out, because its URL')])
  })

  it('drops a value that was written into the settings file', () => {
    const dir = newDir()
    testStore(dir).save(program())
    const settings = JSON.parse(readFileSync(settingsPath(dir), 'utf8')) as { mcpServers: object[] }
    settings.mcpServers = settings.mcpServers.map((server) => ({ ...server, env: { DOCS_TOKEN: SECRET } }))
    writeFileSync(settingsPath(dir), JSON.stringify(settings))
    expect(JSON.stringify(readSettings(dir))).not.toContain(SECRET)
  })
})

describe('a server with a sign-in page', () => {
  let server: Server | null = null
  afterEach(() => {
    server?.close()
    server?.closeAllConnections()
    server = null
  })

  /** An MCP server that is also its own authorization server, until that one moves. */
  async function startServer(
    expiresIn = 3600,
    /** `renewal` answers a refresh with this status, or never, and `code` is the error in that answer. */
    {
      page = '',
      renewal = 200,
      code,
      once = false
    }: { page?: string; renewal?: number | 'never'; code?: string; once?: boolean } = {}
  ): Promise<{ url: string; grants: string[]; moveLoginServer: () => void }> {
    const grants: string[] = []
    let origin = ''
    /** The same server under another name. */
    let loginOrigin = ''
    // Each refresh token counts only once.
    let refresh = ''
    server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', origin)
      const json = (body: object, status = 200): void => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk.toString()))
      request.on('end', () => {
        if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
          json({ resource: `${origin}/mcp`, authorization_servers: [loginOrigin] })
        } else if (`http://${request.headers.host}` !== loginOrigin) {
          json({}, 404)
        } else if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
          json({
            issuer: loginOrigin,
            authorization_endpoint: page || `${loginOrigin}/authorize`,
            token_endpoint: `${loginOrigin}/token`,
            registration_endpoint: `${loginOrigin}/register`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none']
          })
        } else if (url.pathname === '/register') {
          json({ ...(JSON.parse(body) as object), client_id: 'client-1' }, 201)
        } else if (url.pathname === '/token') {
          const form = new URLSearchParams(body)
          const grant = form.get('grant_type') ?? ''
          grants.push(grant)
          if (grant === 'refresh_token' && renewal !== 200) {
            if (renewal !== 'never') {
              json(code ? { error: code } : {}, renewal)
            }
            return
          }
          if (grant === 'refresh_token' && form.get('refresh_token') !== refresh) {
            json({ error: 'invalid_grant' }, 400)
            return
          }
          refresh = `refresh-${grants.length}`
          json({
            access_token: `${SECRET}-${grants.length}`,
            token_type: 'Bearer',
            ...(once ? {} : { refresh_token: refresh }),
            expires_in: expiresIn
          })
        } else {
          json({}, 404)
        }
      })
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    loginOrigin = origin
    return {
      url: `${origin}/mcp`,
      grants,
      moveLoginServer: () => (loginOrigin = origin.replace('127.0.0.1', 'localhost'))
    }
  }

  /** The user signs in, and the server sends the browser back to Carbonide. */
  const browser = (answer: (state: string) => string) =>
    vi.fn(async (page: string) => {
      const { searchParams } = new URL(page)
      const back = searchParams.get('redirect_uri') ?? ''
      // Another page guesses the address first.
      expect((await fetch(`${back}?code=stolen&state=wrong`)).status).toBe(404)
      expect((await fetch(`${new URL(back).origin}//`)).status).toBe(404)
      await fetch(`${back}?${answer(searchParams.get('state') ?? '')}`)
    })

  it('asks the user in the browser, and gives the session the login', async () => {
    const dir = newDir()
    const { url } = await startServer()
    const open = browser((state) => `code=ok&state=${state}`)
    const store = testStore(dir, { signIn: createMcpSignIn(open) })
    store.save(site({ url }))
    await expect(store.signIn('web')).resolves.toMatchObject({ ok: true, servers: [{ name: 'web', signedIn: true }] })
    expect(open).toHaveBeenCalledTimes(1)
    await expect(store.resolve()).resolves.toEqual({
      servers: { web: { type: 'http', url, headers: { Authorization: `Bearer ${SECRET}-1` } } },
      logins: ['web'],
      problems: []
    })
    for (const path of [settingsPath(dir), secretsPath(dir)]) {
      expect(readFileSync(path, 'utf8')).not.toContain(SECRET)
    }
    // The login belongs to that address only.
    expect(store.save(site({ url: 'https://example.com/other', previous: 'web' }))).toMatchObject({ ok: true })
    expect((await store.resolve()).servers.web).not.toHaveProperty('headers')
  })

  it('renews a login that is about to end', async () => {
    const { url, grants } = await startServer(1)
    const store = testStore(newDir(), { signIn: createMcpSignIn(browser((state) => `code=ok&state=${state}`)) })
    store.save(site({ url }))
    await store.signIn('web')
    expect((await store.resolve()).servers.web).toMatchObject({ headers: { Authorization: `Bearer ${SECRET}-2` } })
    expect(grants).toEqual(['authorization_code', 'refresh_token'])
  })

  it('renews a login once for messages that are sent together', async () => {
    const { url, grants } = await startServer(1)
    const store = testStore(newDir(), { signIn: createMcpSignIn(browser((state) => `code=ok&state=${state}`)) })
    store.save(site({ url }))
    await store.signIn('web')
    const renewed = {
      servers: { web: { type: 'http', url, headers: { Authorization: `Bearer ${SECRET}-2` } } },
      logins: ['web'],
      problems: []
    }
    await expect(Promise.all([store.resolve(), store.resolve()])).resolves.toEqual([renewed, renewed])
    expect(grants).toEqual(['authorization_code', 'refresh_token'])
    // The new refresh token was saved.
    await expect(store.resolve()).resolves.toMatchObject({ problems: [] })
  })

  const ENDED = 'because its login ended. Sign in again in Settings.'
  const NOT_RENEWED = 'Send a message later to try again. If that keeps happening, sign in again in Settings.'
  type Failure = { renewal?: number | 'never'; code?: string; once?: boolean; moves?: boolean }
  it.each<[string, Failure, string]>([
    ['a refusal of the refresh token', { renewal: 400, code: 'invalid_grant' }, ENDED],
    ['another refusal', { renewal: 401, code: 'invalid_client' }, NOT_RENEWED],
    ['an error of the server', { renewal: 503 }, NOT_RENEWED],
    ['no answer', { renewal: 'never' }, NOT_RENEWED],
    ['no refresh token', { once: true }, NOT_RENEWED],
    ['another login server', { moves: true }, NOT_RENEWED]
  ])('keeps a login that still works when its renewal gets %s', async (_what, { moves, ...options }, problem) => {
    const signIn = createMcpSignIn(browser((state) => `code=ok&state=${state}`), 200)
    const { url, moveLoginServer } = await startServer(60, options)
    const store = testStore(newDir(), { signIn })
    store.save(site({ url }))
    await expect(store.signIn('web')).resolves.toMatchObject({ ok: true })
    if (moves) {
      moveLoginServer()
    }
    await expect(store.resolve()).resolves.toMatchObject({
      servers: { web: { headers: { Authorization: `Bearer ${SECRET}-1` } } },
      problems: []
    })
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    try {
      await expect(store.resolve()).resolves.toEqual({ servers: {}, problems: [expect.stringContaining(problem)] })
    } finally {
      vi.mocked(Date.now).mockRestore()
    }
  })

  it('saves a renewed login that comes after the message stopped waiting', async () => {
    const loginOf = (token: string, expiresAt: number) =>
      ({ tokens: { access_token: token, token_type: 'Bearer' }, expiresAt }) as McpLogin
    let finish: () => void = () => undefined
    const renew = vi.fn((_url: string, login: McpLogin) =>
      login.tokens.access_token === 'old'
        ? new Promise<McpLogin>((resolve) => (finish = () => resolve(loginOf('new', Date.now() + 3_600_000))))
        : Promise.resolve(login)
    )
    const store = testStore(newDir(), { signIn: { open: async () => loginOf('old', 1), renew }, renewWaitMs: 20 })
    store.save(site())
    await store.signIn('web')
    const leftOut = { servers: {}, problems: [expect.stringContaining(NOT_RENEWED)] }
    await expect(store.resolve()).resolves.toEqual(leftOut)
    // The next message joins the same renewal, because the server can accept the refresh token only once.
    await expect(store.resolve()).resolves.toEqual(leftOut)
    expect(renew).toHaveBeenCalledTimes(1)
    finish()
    await vi.waitFor(async () =>
      expect(await store.resolve()).toMatchObject({
        servers: { web: { headers: { Authorization: 'Bearer new' } } },
        problems: []
      })
    )
  })

  it('gives a renewed login only to the server that it belongs to, with what was saved in the meantime', async () => {
    const url = 'https://example.com/mcp'
    const loginOf = (token: string) => ({ tokens: { access_token: token, token_type: 'Bearer' } }) as McpLogin
    const start = async (dir: string) => {
      let finish: () => void = () => undefined
      const signIn = {
        open: async () => loginOf('old'),
        renew: (_url: string, login: McpLogin) =>
          login.tokens.access_token === 'old'
            ? new Promise<McpLogin>((resolve) => (finish = () => resolve(loginOf('new'))))
            : Promise.resolve(login)
      }
      const store = testStore(dir, { signIn })
      store.save(site({ secrets: ['X-Key'], values: { 'X-Key': 'one' } }))
      await store.signIn('web')
      return { store, resolving: store.resolve(), finish: () => finish() }
    }

    const moved = await start(newDir())
    const other = 'https://example.org/mcp'
    moved.store.save(site({ url: other, previous: 'web' }))
    moved.finish()
    const signedOut = { servers: { web: { type: 'http', url: other } }, problems: [] }
    await expect(moved.resolving).resolves.toEqual(signedOut)
    await expect(moved.store.resolve()).resolves.toEqual(signedOut)

    const edited = await start(newDir())
    edited.store.save(site({ name: 'site', previous: 'web', secrets: ['X-Key'], values: { 'X-Key': 'two' } }))
    edited.finish()
    await expect(edited.resolving).resolves.toEqual({
      servers: { site: { type: 'http', url, headers: { 'X-Key': 'two', Authorization: 'Bearer new' } } },
      logins: ['site'],
      problems: []
    })

    const dir = newDir()
    const removed = await start(dir)
    removed.store.remove('web')
    removed.finish()
    await expect(removed.resolving).resolves.toEqual({ servers: {}, problems: [] })
    expect(readFileSync(secretsPath(dir), 'utf8').trim()).toBe('{}')
  })

  it.each(['file:///etc/passwd', 'ms-settings:privacy', 'http://example.com/authorize'])(
    'does not open %s as the sign-in page of a server',
    async (page) => {
      const { url } = await startServer(3600, { page })
      const open = vi.fn(async () => undefined)
      const store = testStore(newDir(), { signIn: createMcpSignIn(open) })
      store.save(site({ url }))
      await expect(store.signIn('web')).resolves.toEqual({
        ok: false,
        error: expect.stringContaining('does not use https, so it was not opened')
      })
      expect(open).not.toHaveBeenCalled()
    }
  )

  it('signs in to no server on another computer without https, because no session would take it then', async () => {
    const open = vi.fn(async () => ({ tokens: { access_token: 'x', token_type: 'Bearer' } }) as McpLogin)
    const store = testStore(newDir(), { signIn: { open, renew: async (_url, login) => login } })
    const url = 'http://mcp.internal:8080/mcp'
    store.save(site({ url }))
    await expect(store.signIn('web')).resolves.toEqual({ ok: false, error: expect.stringContaining('must use https') })
    expect(open).not.toHaveBeenCalled()
    await expect(store.resolve()).resolves.toEqual({ servers: { web: { type: 'http', url } }, problems: [] })
  })

  it('stays signed out when the user refuses', async () => {
    const { url } = await startServer()
    const refused = testStore(newDir(), {
      signIn: createMcpSignIn(browser((state) => `error=access_denied&state=${state}`))
    })
    refused.save(site({ url }))
    await expect(refused.signIn('web')).resolves.toEqual({ ok: false, error: 'The server refused the sign-in.' })
  })
})
