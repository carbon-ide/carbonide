import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../shared/ipc'
import { FRAME_SCHEME, FRAME_URL } from '../shared/visual'
import { frameResponse, isAllowedFrameUrl, networkSwitches } from './frames'
import { createMainWindowOptions } from './window'

function policyOf(text: string): Record<string, string> {
  return Object.fromEntries(
    text.split(';').map((entry) => {
      const [name = '', ...values] = entry.trim().split(' ')
      return [name, values.join(' ')]
    })
  )
}

describe('the page that shows HTML of an agent', () => {
  it('has an origin of its own and no network', () => {
    const response = frameResponse(FRAME_URL)
    const policy = policyOf(response.headers.get('content-security-policy') ?? '')
    expect(policy).toMatchObject({
      'default-src': "'none'",
      'connect-src': "'none'",
      'frame-src': "'none'",
      'form-action': "'none'",
      // Without `allow-same-origin`, the page cannot read the storage or the window of any other page.
      sandbox: 'allow-scripts'
    })
    expect(Object.values(policy).join(' ')).not.toMatch(/https?:|'self'|\*/)
  })

  it('is the only page of its scheme', () => {
    expect(frameResponse(`${FRAME_SCHEME}://page/other`).status).toBe(404)
    expect(frameResponse(`${FRAME_URL}?html=x`).status).toBe(404)
  })

  it('gets no preload script, so it has no way to call the main process', () => {
    expect(createMainWindowOptions('/preload/index.js', '#e4e9f4', DEFAULT_SETTINGS).webPreferences).toMatchObject({
      nodeIntegrationInSubFrames: false,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    })
  })

  it('may be in the window, which allows no page from the web', () => {
    const html = readFileSync(resolve(__dirname, '../renderer/index.html'), 'utf8')
    const policy = policyOf(/content="(default-src[^"]*)"/.exec(html)?.[1] ?? '')
    expect(policy['frame-src']).toBe(`'self' blob: ${FRAME_SCHEME}:`)
    expect(policy['script-src']).toBe("'self'")
  })
})

describe('the network of the window', () => {
  it('finds no computer, not even this one, because the policy of a page does not cover WebRTC', () => {
    const switches = new Map(networkSwitches(false))
    expect(switches.get('host-resolver-rules')).toBe('MAP * ~NOTFOUND')
    // A proxy would look the names up itself.
    expect(switches.has('no-proxy-server')).toBe(true)
  })

  it('finds only this computer when a server there has the renderer', () => {
    const switches = new Map(networkSwitches(true))
    expect(switches.get('host-resolver-rules')?.split(', ')).toEqual([
      'MAP * ~NOTFOUND',
      // `npm run dev` serves the renderer from here.
      'EXCLUDE localhost',
      'EXCLUDE 127.0.0.1',
      'EXCLUDE ::1',
      'EXCLUDE [::1]'
    ])
    expect(switches.has('no-proxy-server')).toBe(true)
  })
})

describe('isAllowedFrameUrl', () => {
  it.each([FRAME_URL, 'about:blank', 'about:srcdoc', 'blob:file:///1', 'chrome-extension://viewer/index.html'])(
    'allows %s',
    (url) => expect(isAllowedFrameUrl(url)).toBe(true)
  )

  it.each([
    'https://example.com/?data=1',
    'http://127.0.0.1:8080/',
    'http://localhost:5173/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,x',
    'mailto:a@example.com',
    'not a url'
  ])('refuses %s', (url) => expect(isAllowedFrameUrl(url)).toBe(false))
})
