import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { isLoopbackUrl } from '../shared/adapters'
import { APP_NAME } from '../shared/shell'
import { NoAnswerError, type McpSignIn } from './mcp-servers'

/** A login to one server. It is only ever saved encrypted. */
export type McpLogin = {
  client: OAuthClientInformationMixed
  tokens: OAuthTokens
  redirectUrl: string
  /** Unix milliseconds. Absent when the server does not say. */
  expiresAt?: number
}

const SIGN_IN_TIMEOUT_MS = 5 * 60_000
/** A login that ends sooner than this is renewed, so it does not end at the start of the turn. */
const RENEW_BEFORE_MS = 5 * 60_000
/**
 * For all requests of one renewal together. It is much longer than a message waits, because a server can replace the
 * refresh token before its answer arrives, and the new login is lost without that answer.
 */
const RENEW_TIMEOUT_MS = 2 * 60_000
const TIMED_OUT = 'The sign-in was not finished in time. Try again.'

function expiry({ expires_in: seconds }: OAuthTokens): { expiresAt?: number } {
  return typeof seconds === 'number' ? { expiresAt: Date.now() + seconds * 1000 } : {}
}

/** What the library needs to know and to save during one sign-in. */
function createProvider(
  redirectUrl: string,
  options: { state?: string; login?: McpLogin; redirect: (url: URL) => void | Promise<void> }
): { provider: OAuthClientProvider; login: () => McpLogin | null } {
  let client = options.login?.client
  let tokens = options.login?.tokens
  let verifier = ''
  const { state } = options
  return {
    provider: {
      redirectUrl,
      clientMetadata: {
        client_name: APP_NAME,
        redirect_uris: [redirectUrl],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      },
      ...(state ? { state: () => state } : {}),
      clientInformation: () => client,
      saveClientInformation: (information) => {
        client = information
      },
      tokens: () => tokens,
      saveTokens: (next) => {
        tokens = next
      },
      redirectToAuthorization: options.redirect,
      saveCodeVerifier: (next) => {
        verifier = next
      },
      codeVerifier: () => verifier
    },
    login: () => (client && tokens ? { client, tokens, redirectUrl, ...expiry(tokens) } : null)
  }
}

/** Waits on this computer for the page that the browser goes to after the sign-in. */
async function listenForCode(state: string): Promise<{ redirectUrl: string; code: Promise<string>; close: () => void }> {
  let settle: { resolve: (code: string) => void; reject: (error: Error) => void }
  const code = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject }
  })
  // The sign-in can fail before anything waits for the code.
  code.catch(() => undefined)
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    // Any page can open this address, so only the answer to this sign-in counts.
    if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
      response.writeHead(404).end()
      return
    }
    const answer = url.searchParams.get('code')
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    response.end(answer ? `You can close this page and go back to ${APP_NAME}.` : 'The sign-in was refused.')
    if (answer) {
      settle.resolve(answer)
    } else {
      settle.reject(new Error('The server refused the sign-in.'))
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const timer = setTimeout(() => settle.reject(new Error(TIMED_OUT)), SIGN_IN_TIMEOUT_MS)
  return {
    redirectUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`,
    code,
    close: () => {
      clearTimeout(timer)
      server.close()
      server.closeAllConnections()
    }
  }
}

/** `openPage` shows a web page in the browser of the user. */
export function createMcpSignIn(
  openPage: (url: string) => Promise<void>,
  renewTimeoutMs: number = RENEW_TIMEOUT_MS
): McpSignIn {
  return {
    open: async (serverUrl) => {
      const { auth } = await import('@modelcontextprotocol/sdk/client/auth.js')
      const state = randomBytes(24).toString('hex')
      const listener = await listenForCode(state)
      try {
        const { provider, login } = createProvider(listener.redirectUrl, {
          state,
          redirect: async (url) => {
            // The server chose this address, and the system would open a file or a program just as well.
            if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackUrl(url.href))) {
              throw new Error('The sign-in page of this server does not use https, so it was not opened.')
            }
            await openPage(url.href)
          }
        })
        if ((await auth(provider, { serverUrl })) !== 'AUTHORIZED') {
          await auth(provider, { serverUrl, authorizationCode: await listener.code })
        }
        const done = login()
        if (!done) {
          throw new Error('The server did not give a login.')
        }
        return done
      } finally {
        listener.close()
      }
    },
    renew: async (serverUrl, login) => {
      if (login.expiresAt === undefined || login.expiresAt - Date.now() > RENEW_BEFORE_MS) {
        return login
      }
      if (!login.tokens.refresh_token) {
        throw new Error('The login ended.')
      }
      const { auth } = await import('@modelcontextprotocol/sdk/client/auth.js')
      const { InvalidGrantError } = await import('@modelcontextprotocol/sdk/server/auth/errors.js')
      // The library hides a request that failed, and goes on with another server or with the sign-in page instead. So
      // only the answer to the refresh token itself says that the login ended. A gateway can give any other answer.
      let asked = false
      let refused = false
      /** The server itself said where its login server is. */
      let located = false
      const renewing = createProvider(login.redirectUrl, {
        login,
        redirect: () => {
          // The library sends a refresh token only to the login server that gave it, so the server has another one now.
          refused ||= located && !asked
          throw new Error('The login ended.')
        }
      })
      const signal = AbortSignal.timeout(renewTimeoutMs)
      const fetchFn: FetchLike = async (url, init) => {
        const refreshes = init?.body instanceof URLSearchParams && init.body.get('grant_type') === 'refresh_token'
        asked ||= refreshes
        const response = await fetch(url, { ...init, signal })
        if (refreshes) {
          refused ||= response.status === 400 || response.status === 401
        } else if (new URL(url).pathname.startsWith('/.well-known/oauth-protected-resource')) {
          located ||= response.ok
        }
        return response
      }
      try {
        await auth(renewing.provider, { serverUrl, fetchFn })
      } catch (error) {
        // Some servers refuse a refresh token with another status, such as 403.
        throw refused || error instanceof InvalidGrantError
          ? error
          : new NoAnswerError('The server did not answer.', { cause: error })
      }
      return renewing.login() ?? login
    }
  }
}
