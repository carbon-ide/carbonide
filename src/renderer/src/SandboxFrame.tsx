import { useEffect, useRef, useState, type ReactElement } from 'react'
import { colorVariable, THEME_COLORS } from '../../shared/themes'
import { FRAME_URL } from '../../shared/visual'

/** The colors and the font of the app that a page in the thread can use. */
const TOKENS = [...THEME_COLORS.map(colorVariable), '--font-ui']

const MIN_HEIGHT = 40
const MAX_HEIGHT = 720

export type FrameTheme = { dark: boolean; tokens: Record<string, string> }

export function readTheme(): FrameTheme {
  const root = document.documentElement
  const style = getComputedStyle(root)
  return {
    dark: root.dataset.theme !== 'light',
    tokens: Object.fromEntries(TOKENS.map((name) => [name, style.getPropertyValue(name).trim()]))
  }
}

/**
 * Runs before the page. It follows the theme of the app and says how high the page is. The braces keep its names free
 * for the scripts of the page.
 */
const HELPER = `{
addEventListener('message', ({ source, data }) => {
  if (source === parent && data && data.type === 'carbonide.theme') {
    const { style } = document.documentElement
    style.colorScheme = data.dark ? 'dark' : 'light'
    for (const [name, value] of Object.entries(data.tokens)) style.setProperty(name, value)
  }
})
const post = (height) => parent.postMessage({ type: 'carbonide.size', height }, '*')
let frame = innerHeight
let page = 0
// How much the frame just grew. Growth of the page soon after that can come from the frame.
let grown = 0
let settled
let loops = 0
addEventListener('resize', () => {
  grown = innerHeight - frame
  frame = innerHeight
  clearTimeout(settled)
  settled = setTimeout(() => { grown = 0 }, 100)
})
new ResizeObserver(() => {
  const height = Math.ceil(document.documentElement.getBoundingClientRect().height)
  if (height === page) return
  // A page with a height such as 100vh and a margin grows with the frame each time, and never fits.
  loops = grown > 0 && height - page >= grown ? loops + 1 : 0
  page = height
  if (loops < 2) post(height)
  // A page that grew on its own at the same moments fits after this. One that follows the frame grows only once more.
  else if (loops === 2) setTimeout(() => post(page), 300)
}).observe(document.documentElement)
}`

/** The whole page that the frame shows. The values of the theme come from the app and not from the agent. */
export function framePage(html: string, { dark, tokens }: FrameTheme): string {
  const variables = Object.entries(tokens).map(([name, value]) => `${name}: ${value};`)
  return [
    '<!doctype html><meta charset="utf-8">',
    `<style>:root { color-scheme: ${dark ? 'dark' : 'light'}; ${variables.join(' ')} }`,
    'body { box-sizing: border-box; margin: 0; padding: 12px; background: var(--color-panel-background); color: var(--color-text); font: 13px/1.5 var(--font-ui); }',
    `img, svg, video { max-width: 100%; }</style><script>${HELPER}</script>`,
    html
  ].join('\n')
}

type FrameMessage = { type?: unknown; height?: unknown }

/**
 * Shows HTML that Carbonide did not write. The page has an origin of its own and no network, so it reaches neither the
 * window nor any server. All it can do is send messages, and only `onMessage` acts on those.
 */
export function SandboxFrame({
  title,
  html,
  onMessage
}: {
  title: string
  html: string
  /** Gets every message that is not about the frame itself. `post` answers it. */
  onMessage?: (data: unknown, post: (data: unknown) => void) => void
}): ReactElement {
  const frame = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(160)
  const latest = useRef({ html, onMessage })
  latest.current = { html, onMessage }

  useEffect(() => {
    // The page has no origin that a message could be sent to, and what it gets here is no secret.
    const post = (data: unknown): void => frame.current?.contentWindow?.postMessage(data, '*')
    const onWindowMessage = ({ source, data }: MessageEvent<FrameMessage | null>): void => {
      if (!source || source !== frame.current?.contentWindow) {
        return
      }
      if (data?.type === 'carbonide.ready') {
        post({ type: 'carbonide.show', html: framePage(latest.current.html, readTheme()) })
      } else if (data?.type === 'carbonide.size') {
        if (typeof data.height === 'number' && Number.isFinite(data.height)) {
          setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, data.height)))
        }
      } else {
        latest.current.onMessage?.(data, post)
      }
    }
    window.addEventListener('message', onWindowMessage)
    const themes = new MutationObserver(() => post({ type: 'carbonide.theme', ...readTheme() }))
    themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => {
      window.removeEventListener('message', onWindowMessage)
      themes.disconnect()
    }
  }, [])

  return (
    <iframe
      ref={frame}
      className="chat-frame"
      title={title}
      // Never `allow-same-origin`. Without it, the page cannot read anything of Carbonide.
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      loading="lazy"
      src={FRAME_URL}
      style={{ height }}
    />
  )
}
