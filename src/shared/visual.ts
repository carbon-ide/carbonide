/** HTML that the agent wrote runs only in pages of this scheme. It has no file, no server, and no part of Carbonide. */
export const FRAME_SCHEME = 'carbonide-frame'

export const FRAME_URL = `${FRAME_SCHEME}://page/`

/** Images are a part of the HTML by the time that this counts. */
export const MAX_VISUAL_HTML = 4_000_000
export const MAX_VISUAL_TEXT = 20_000
export const MAX_VISUAL_TITLE = 200

/** A page that the agent published in the thread. */
export type Visual = {
  title: string
  /** Has its images in it, so it needs no file and no network. */
  html: string
  /** What the page says, starting with its title. Find looks in it, and later sessions get it. */
  text: string
}

/** The visual as a message, for an agent that was not there. */
export function visualMessage(text: string): string {
  return `[Showed a visual]\n${text}`
}

export function isVisual(value: unknown): value is Visual {
  if (!value || typeof value !== 'object') {
    return false
  }
  const { title, html, text } = value as Partial<Record<keyof Visual, unknown>>
  return (
    typeof title === 'string' &&
    title.length <= MAX_VISUAL_TITLE &&
    typeof html === 'string' &&
    html.length <= MAX_VISUAL_HTML &&
    typeof text === 'string' &&
    text.length <= MAX_VISUAL_TEXT + MAX_VISUAL_TITLE + 1
  )
}
