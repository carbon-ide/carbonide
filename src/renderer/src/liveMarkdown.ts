export type MarkdownPart = {
  text: string
  kind: 'text' | 'heading' | 'marker' | 'quote' | 'fence' | 'code' | 'strong' | 'emphasis' | 'link'
}

/** Styling runs on every key press, so a very long draft stays plain. */
export const LIVE_MARKDOWN_LIMIT = 20_000

/** A link ends its search where the next one could start. Otherwise each bracket would read the rest of the line. */
const INLINE =
  /(?<code>`[^`\n]+`)|(?<strong>\*\*[^*\n]+\*\*|__[^_\n]+__)|(?<link>!?\[[^[\]\n]*\]\((?:(?!\]\()[^)\n])*\))|(?<emphasis>(?<![\w*])\*[^*\s][^*\n]*\*|(?<![\w_])_[^_\s][^_\n]*_(?!\w))/g

function inline(line: string): MarkdownPart[] {
  const parts: MarkdownPart[] = []
  let end = 0
  for (const match of line.matchAll(INLINE)) {
    if (match.index > end) {
      parts.push({ kind: 'text', text: line.slice(end, match.index) })
    }
    const { code, strong, link } = match.groups ?? {}
    parts.push({ kind: code ? 'code' : strong ? 'strong' : link ? 'link' : 'emphasis', text: match[0] })
    end = match.index + match[0].length
  }
  return end < line.length ? [...parts, { kind: 'text', text: line.slice(end) }] : parts
}

/** Splits typed Markdown for styling. The parts joined together are always exactly the typed text. */
export function markdownParts(source: string): MarkdownPart[] {
  const parts: MarkdownPart[] = []
  let fence: string | null = null
  source.split('\n').forEach((line, index) => {
    if (index > 0) {
      parts.push({ kind: 'text', text: '\n' })
    }
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence !== null || mark) {
      parts.push({ kind: 'fence', text: line })
      if (fence === null) {
        fence = mark ?? null
      } else if (mark?.startsWith(fence) && line.trim() === mark) {
        fence = null
      }
      return
    }
    if (/^ {0,3}#{1,6}\s/.test(line)) {
      parts.push({ kind: 'heading', text: line })
      return
    }
    if (/^ {0,3}>/.test(line)) {
      parts.push({ kind: 'quote', text: line })
      return
    }
    const marker = /^\s*(?:[-*+]|\d+[.)])\s(?:\[[ xX]\]\s)?/.exec(line)?.[0] ?? ''
    if (marker) {
      parts.push({ kind: 'marker', text: marker })
    }
    parts.push(...inline(line.slice(marker.length)))
  })
  return parts
}
