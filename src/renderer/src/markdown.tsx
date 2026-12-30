import type { ReactElement, ReactNode } from 'react'
import { markdownParts } from './liveMarkdown'

/** Shows one line without its Markdown signs. Links stay text, because a preview leads nowhere. */
function inline(line: string): ReactNode[] {
  return markdownParts(line).map(({ kind, text }, index) => {
    if (kind === 'code') {
      return <code key={index}>{text.slice(1, -1)}</code>
    }
    if (kind === 'strong') {
      return <strong key={index}>{text.slice(2, -2)}</strong>
    }
    if (kind === 'emphasis') {
      return <em key={index}>{text.slice(1, -1)}</em>
    }
    if (kind === 'link') {
      const [, label, target] = /^!?\[([^\]]*)\]\(([^)]*)\)$/.exec(text) ?? []
      return (
        <span key={index} title={target}>
          {label || target}
        </span>
      )
    }
    return text
  })
}

/** A longer line is data and not text to read, so it is shown as it was written. */
const MAX_STYLED_LINE = 10_000

function isLong(line: string): boolean {
  return line.length > MAX_STYLED_LINE
}

const LIST_ITEM = /^\s*(?:[-*+]|(\d+)[.)])\s+/
const RULE = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/

/** The common parts of Markdown, enough to read a document. Anything else is shown as it was written. */
export function Markdown({ text }: { text: string }): ReactElement {
  const lines = text.split(/\r?\n/)
  const blocks: ReactNode[] = []
  const take = (matches: (line: string) => boolean, from: number): string[] => {
    let end = from
    while (end < lines.length && matches(lines[end] ?? '')) {
      end += 1
    }
    return lines.slice(from, end)
  }
  let at = 0
  while (at < lines.length) {
    const line = lines[at] ?? ''
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    const heading = isLong(line) ? null : /^ {0,3}(#{1,6})\s+(.*)$/.exec(line)
    const list = isLong(line) ? null : LIST_ITEM.exec(line)
    if (fence) {
      // Only a line of at least as many of the same signs, and nothing else, ends the code.
      const code = take((other) => {
        const mark = /^\s*(`{3,}|~{3,})\s*$/.exec(other)?.[1]
        return !mark?.startsWith(fence)
      }, at + 1)
      blocks.push(<pre key={at}>{code.join('\n')}</pre>)
      at += code.length + 2
    } else if (isLong(line)) {
      blocks.push(<p key={at}>{line}</p>)
      at += 1
    } else if (heading) {
      const Heading = `h${heading[1]?.length ?? 1}` as 'h1'
      blocks.push(<Heading key={at}>{inline(heading[2] ?? '')}</Heading>)
      at += 1
    } else if (RULE.test(line)) {
      blocks.push(<hr key={at} />)
      at += 1
    } else if (list) {
      const ordered = list[1] !== undefined
      const entries = take((other) => {
        const next = isLong(other) ? null : LIST_ITEM.exec(other)
        return next !== null && (next[1] !== undefined) === ordered
      }, at)
      const children = entries.map((entry, index) => <li key={index}>{inline(entry.replace(LIST_ITEM, ''))}</li>)
      blocks.push(
        ordered ? (
          <ol key={at} start={Number(list[1])}>
            {children}
          </ol>
        ) : (
          <ul key={at}>{children}</ul>
        )
      )
      at += entries.length
    } else if (/^ {0,3}>/.test(line)) {
      const quote = take((other) => !isLong(other) && /^ {0,3}>/.test(other), at)
      blocks.push(<blockquote key={at}>{inline(quote.map((entry) => entry.replace(/^ {0,3}>\s?/, '')).join('\n'))}</blockquote>)
      at += quote.length
    } else if (line.trim() === '') {
      at += 1
    } else {
      const starts = (other: string): boolean =>
        isLong(other) || other.trim() === '' || LIST_ITEM.test(other) || RULE.test(other) || /^\s*(?:`{3,}|~{3,}|>|#{1,6}\s)/.test(other)
      const rest = take((other) => !starts(other), at + 1)
      blocks.push(<p key={at}>{inline([line, ...rest].join('\n'))}</p>)
      at += rest.length + 1
    }
  }
  return <div className="file-preview__markdown">{blocks}</div>
}
