import { useEffect, useState, type ReactElement, type ReactNode } from 'react'
import type { WorkspaceFile } from '../../../shared/workspace'

/** Together these allow about 50,000 cells, because each one is an element of the page. */
const MAX_TABLE_ROWS = 500
const MAX_TABLE_COLUMNS = 100

const INLINE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\s][^*\n]*)\*|!?\[([^\]\n]*)\]\(([^)\n]*)\)/g

/** Links are not opened from a preview, so only their text and address show. */
function inline(text: string): ReactNode[] {
  const parts: ReactNode[] = []
  let end = 0
  for (const match of text.matchAll(INLINE)) {
    const [whole, , code, strong, alsoStrong, emphasis, label, address] = match
    const bold = strong ?? alsoStrong
    const key = match.index
    parts.push(
      text.slice(end, key),
      code !== undefined ? (
        <code key={key}>{code}</code>
      ) : bold !== undefined ? (
        <strong key={key}>{inline(bold)}</strong>
      ) : emphasis !== undefined ? (
        <em key={key}>{inline(emphasis)}</em>
      ) : (
        <span key={key} className="preview__link" title={address}>
          {label || address}
        </span>
      )
    )
    end = key + whole.length
  }
  return [...parts, text.slice(end)]
}

const LIST_ITEM = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/
const BLOCK_START = /^(?:#{1,6}\s|\s*(?:```|~~~)|>|\s*(?:[-*+]|\d+[.)])\s|(?:[-*_]\s*){3,}$)/

/** A small file can have thousands of quotes in each other. Below this depth they show as plain text. */
const MAX_QUOTE_DEPTH = 20

/** The common parts of Markdown as elements, so nothing in a file can become markup of the app. */
export function Markdown({ text, depth = 0 }: { text: string; depth?: number }): ReactElement {
  const lines = text.split(/\r?\n/)
  const blocks: ReactNode[] = []
  let at = 0
  /** Takes the lines from here on for as long as they pass. */
  const take = (test: (line: string) => boolean): string[] => {
    const from = at
    while (at < lines.length && test(lines[at] ?? '')) {
      at += 1
    }
    return lines.slice(from, at)
  }
  while (at < lines.length) {
    const line = lines[at] ?? ''
    const key = at
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line)
    const fence = /^\s*(```|~~~)/.exec(line)?.[1]
    if (!line.trim()) {
      at += 1
    } else if (heading) {
      at += 1
      const Heading = `h${heading[1]?.length ?? 1}` as 'h1'
      blocks.push(<Heading key={key}>{inline(heading[2] ?? '')}</Heading>)
    } else if (fence) {
      at += 1
      const code = take((entry) => !entry.trimStart().startsWith(fence))
      at += 1
      blocks.push(<pre key={key}>{code.join('\n')}</pre>)
    } else if (/^(?:[-*_]\s*){3,}$/.test(line)) {
      at += 1
      blocks.push(<hr key={key} />)
    } else if (line.startsWith('>')) {
      const quote = take((entry) => entry.startsWith('>'))
        .map((entry) => entry.replace(/^>\s?/, ''))
        .join('\n')
      blocks.push(
        <blockquote key={key}>
          {depth + 1 < MAX_QUOTE_DEPTH ? <Markdown text={quote} depth={depth + 1} /> : quote}
        </blockquote>
      )
    } else if (LIST_ITEM.test(line)) {
      const items: string[] = []
      for (const entry of take((next) => LIST_ITEM.test(next) || /^\s+\S/.test(next))) {
        const item = LIST_ITEM.exec(entry)
        if (item) {
          items.push(item[2] ?? '')
        } else {
          items.push(`${items.pop() ?? ''} ${entry.trim()}`)
        }
      }
      const List = LIST_ITEM.exec(line)?.[1] ? 'ol' : 'ul'
      blocks.push(
        <List key={key}>
          {items.map((item, index) => (
            <li key={index}>{inline(item)}</li>
          ))}
        </List>
      )
    } else {
      at += 1
      const paragraph = [line, ...take((entry) => entry.trim() !== '' && !BLOCK_START.test(entry))]
      blocks.push(<p key={key}>{inline(paragraph.join('\n'))}</p>)
    }
  }
  return <div className="preview__markdown">{blocks}</div>
}

/** Reads rows with quoted fields, which can hold commas, quotes and line breaks. */
export function parseCsv(text: string, maxRows = Infinity): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  /** Also set by a quoted field without text, so the row is there although it looks empty. */
  let started = false
  const endRow = (): void => {
    rows.push([...row, field])
    row = []
    field = ''
    started = false
  }
  for (let at = 0; at < text.length && rows.length < maxRows; at += 1) {
    const char = text[at]
    if (quoted) {
      if (char !== '"') {
        field += char
      } else if (text[at + 1] === '"') {
        field += '"'
        at += 1
      } else {
        quoted = false
      }
    } else if (char === '"' && field === '') {
      quoted = true
      started = true
    } else if (char === ',') {
      row.push(field)
      field = ''
    } else if (char === '\n') {
      endRow()
    } else if (char !== '\r') {
      field += char
    }
  }
  if (rows.length < maxRows && (started || field !== '' || row.length > 0)) {
    endRow()
  }
  return rows
}

function CsvTable({ text }: { text: string }): ReactElement {
  const rows = parseCsv(text, MAX_TABLE_ROWS + 2)
  const [head = [], ...body] = rows
  const isWide = rows.some((row) => row.length > MAX_TABLE_COLUMNS)
  return (
    <>
      <table className="preview__table">
        <thead>
          <tr>
            {head.slice(0, MAX_TABLE_COLUMNS).map((field, index) => (
              <th key={index}>{field}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.slice(0, MAX_TABLE_ROWS).map((row, index) => (
            <tr key={index}>
              {row.slice(0, MAX_TABLE_COLUMNS).map((field, column) => (
                <td key={column}>{field}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {body.length > MAX_TABLE_ROWS ? (
        <p className="chat-rail__weak">Only the first {MAX_TABLE_ROWS} rows are shown. The source has all of them.</p>
      ) : null}
      {isWide ? (
        <p className="chat-rail__weak">Only the first {MAX_TABLE_COLUMNS} columns are shown. The source has all of them.</p>
      ) : null}
    </>
  )
}

function PdfPreview({ path, data }: { path: string; data: string }): ReactElement | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0))
    const created = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
    setUrl(created)
    return () => URL.revokeObjectURL(created)
  }, [data])
  return url ? <iframe className="preview__frame" title={`Preview of ${path}`} src={url} /> : null
}

function formatSize(size: number): string {
  return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`
}

const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g

/** The spaces before the lines grow with the depth, so a small file with many levels can become a huge text. */
const MAX_JSON_DEPTH = 200
const MAX_JSON_LENGTH = 2 * 1024 * 1024

/**
 * Indents JSON, or returns null for other text and for JSON above the limits. The values stay as they are written,
 * because a parsed file loses the digits of long numbers, keys that are there twice, and the order of keys that are
 * numbers.
 */
export function prettyJson(text: string): string | null {
  try {
    JSON.parse(text)
    let pretty = ''
    let depth = 0
    let last = ''
    for (const [token] of text.matchAll(JSON_TOKEN)) {
      const closes = token === '}' || token === ']'
      const afterOpen = last === '{' || last === '['
      if (closes) {
        depth -= 1
      }
      // An empty object or list stays on one line.
      if (closes ? !afterOpen : afterOpen || last === ',') {
        pretty += `\n${'  '.repeat(depth)}`
      }
      pretty += token === ':' ? ': ' : token
      if (token === '{' || token === '[') {
        depth += 1
      }
      if (depth > MAX_JSON_DEPTH || pretty.length > MAX_JSON_LENGTH) {
        return null
      }
      last = token
    }
    return pretty
  } catch {
    return null
  }
}

/** The file as it is meant to be read. Null for a file that has only its source. */
export function preview(file: WorkspaceFile): ReactElement | null {
  const { kind, path, text = '' } = file
  if (kind === 'markdown') {
    return <Markdown text={text} />
  }
  if (kind === 'csv') {
    return <CsvTable text={text} />
  }
  if (kind === 'json') {
    const pretty = prettyJson(text)
    return pretty === null ? null : <pre className="preview__code">{pretty}</pre>
  }
  if (kind === 'html') {
    // Without any permission, the page runs no script, and the policy of the app keeps it from loading anything.
    return <iframe className="preview__frame" title={`Preview of ${path}`} sandbox="" srcDoc={text} />
  }
  if (kind === 'pdf') {
    return <PdfPreview path={path} data={file.data ?? ''} />
  }
  if (kind === 'zip') {
    return (
      <table className="preview__table" aria-label={`Files in ${path}`}>
        <tbody>
          {file.entries?.map((entry, index) => (
            <tr key={index}>
              <td>{entry.path}</td>
              <td>{formatSize(entry.size)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )
  }
  return null
}
