import { FRAME_SCHEME, FRAME_URL } from '../shared/visual'

/**
 * What a page from an agent may do. It runs its own scripts and shows its own images, but nothing in it can reach the
 * network, this computer, or the window around it. The `sandbox` keeps that also when something else opens the page.
 */
export const FRAME_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  'sandbox allow-scripts'
].join('; ')

/**
 * Switches for Chromium that keep the whole window on this computer. The policy above does not cover WebRTC, and a page
 * can get WebRTC back from a frame of its own. So the network refuses every other computer, by name and by address, and
 * no proxy of the system can find one instead. This computer is refused too, except when `devServer` says that the window
 * comes from the renderer server of `npm run dev`. The main process, the host, and the agents use the network of Node,
 * which this does not change.
 */
export function networkSwitches(devServer: boolean): Array<[name: string, value: string | undefined]> {
  const allowed = devServer ? ['localhost', '127.0.0.1', '::1', '[::1]'] : []
  return [
    ['host-resolver-rules', ['MAP * ~NOTFOUND', ...allowed.map((host) => `EXCLUDE ${host}`)].join(', ')],
    ['no-proxy-server', undefined]
  ]
}

/**
 * The window sends the page as a message, because no URL of the page can be opened from outside then. Removing WebRTC is
 * only a first barrier, because a frame inside the page has it again. `networkSwitches` is there for that one.
 */
const LOADER = `<!doctype html>
<meta charset="utf-8">
<script>
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    delete window[name]
  }
  addEventListener('message', (event) => {
    if (event.source === parent && event.data && event.data.type === 'carbonide.show') {
      document.open()
      document.write(event.data.html)
      document.close()
    }
  })
  parent.postMessage({ type: 'carbonide.ready' }, '*')
</script>
`

/** Every page of the scheme is the same empty one. */
export function frameResponse(url: string): Response {
  if (url !== FRAME_URL) {
    return new Response(null, { status: 404 })
  }
  return new Response(LOADER, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': FRAME_POLICY,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-dns-prefetch-control': 'off'
    }
  })
}

/** The PDF viewer of Chromium is an extension, and a preview of a file is a blob. No frame shows a page from the web. */
const FRAME_PROTOCOLS = [`${FRAME_SCHEME}:`, 'about:', 'blob:', 'chrome-extension:']

export function isAllowedFrameUrl(url: string): boolean {
  try {
    return FRAME_PROTOCOLS.includes(new URL(url).protocol)
  } catch {
    return false
  }
}
