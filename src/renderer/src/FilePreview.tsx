import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { FilePreview, FilesApi, PreviewResult } from '../../shared/chat'
import { Markdown } from './markdown'
import { mediaStore, watchDistance, type Media, type MediaEntry } from './mediaStore'
import { Button, Dialog } from './ui'

/** Together these allow at most 50,000 cells, because each one is an element of the page. */
const MAX_ROWS = 500
const MAX_COLUMNS = 100

/** Null while the file is read. With a new `version` it is read again, and the old one stays on screen until then. */
function usePreview(
  files: FilesApi | undefined,
  path: string | null,
  bases: string[],
  version?: unknown
): PreviewResult | null {
  const [loaded, setLoaded] = useState<{ key: string; result: PreviewResult } | null>(null)
  const baseKey = bases.join('\0')
  const key = `${path}\0${baseKey}`
  useEffect(() => {
    let current = true
    if (files && path) {
      const done = (result: PreviewResult): void => {
        if (current) {
          setLoaded({ key, result })
        }
      }
      files.preview({ path, bases: baseKey ? baseKey.split('\0') : [] }).then(done, () => done({ ok: false, error: 'The file could not be read.' }))
    }
    return () => {
      current = false
      // A dialog that opens the same file again must not show what it read before.
      if (version === undefined) {
        setLoaded(null)
      }
    }
  }, [baseKey, files, key, path, version])
  return loaded?.key === key ? loaded.result : null
}

function useBlobUrl(preview: FilePreview | null): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!preview || !('data' in preview)) {
      setUrl(null)
      return
    }
    const next = URL.createObjectURL(new Blob([preview.data], { type: preview.mimeType }))
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [preview])
  return url
}

/** Splits CSV into rows. A quoted cell can hold separators, quotes, and line breaks. Blank lines are left out. */
export function csvRows(text: string, separator: ',' | '\t' = ','): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let blank = true
  const cells =
    separator === ','
      ? /(?:"((?:[^"]|"")*)"|([^,\r\n]*))(,|\r?\n|\r|$)/g
      : /(?:"((?:[^"]|"")*)"|([^\t\r\n]*))(\t|\r?\n|\r|$)/g
  for (const [, quoted, plain, end] of text.matchAll(cells)) {
    row.push(quoted?.replace(/""/g, '"') ?? plain ?? '')
    // Quotes around nothing are a cell that is empty on purpose.
    blank &&= quoted === undefined && !plain && end !== separator
    if (end === separator) {
      continue
    }
    if (!blank) {
      rows.push(row)
    }
    if (end === '') {
      break
    }
    row = []
    blank = true
  }
  return rows
}

function PreviewBody({ preview, url }: { preview: FilePreview; url: string | null }): ReactElement | null {
  if (preview.kind === 'image') {
    return url ? <img className="file-preview__media" src={url} alt={preview.name} /> : null
  }
  if (preview.kind === 'video') {
    return url ? <video className="file-preview__media" src={url} controls aria-label={preview.name} /> : null
  }
  if (preview.kind === 'pdf') {
    return url ? <iframe className="file-preview__frame" src={url} title={preview.name} /> : null
  }
  if (preview.kind === 'html') {
    // The empty sandbox runs no scripts and keeps the page away from Carbonide.
    return <iframe className="file-preview__frame" sandbox="" srcDoc={preview.text} title={preview.name} />
  }
  if (preview.kind === 'markdown') {
    return <Markdown text={preview.text} />
  }
  if (preview.kind === 'csv') {
    const rows = csvRows(preview.text, /\.tsv$/i.test(preview.name) ? '\t' : ',')
    const columns = rows.slice(0, MAX_ROWS).reduce((most, row) => Math.max(most, row.length), 0)
    return (
      <>
        <table className="file-preview__table">
          <tbody>
            {rows.slice(0, MAX_ROWS).map((row, index) => (
              <tr key={index}>
                {row
                  .slice(0, MAX_COLUMNS)
                  .map((cell, column) => (index === 0 ? <th key={column}>{cell}</th> : <td key={column}>{cell}</td>))}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length > MAX_ROWS ? <p>Only the first {MAX_ROWS} rows are shown.</p> : null}
        {columns > MAX_COLUMNS ? <p>Only the first {MAX_COLUMNS} columns are shown.</p> : null}
      </>
    )
  }
  if (preview.kind === 'zip') {
    return (
      <ul className="file-preview__entries">
        {preview.entries.map((entry, index) => (
          <li key={index}>
            {entry.name} <span className="file-preview__size">{entry.size.toLocaleString('en-US')} bytes</span>
          </li>
        ))}
      </ul>
    )
  }
  if (preview.kind === 'text') {
    return <pre className="file-preview__text">{preview.text}</pre>
  }
  return 'reason' in preview ? <p>{preview.reason}</p> : null
}

/** Shows a file without a way to change it. */
export function FilePreviewDialog({
  files,
  path,
  bases,
  note,
  onOpenInFiles,
  onClose
}: {
  files: FilesApi | undefined
  path: string | null
  bases: string[]
  /** Says which version of the file this is. */
  note?: string
  /** Opens the file next to its thread, where a file of a run can be edited. Absent when that thread is not on screen. */
  onOpenInFiles?: (path: string) => void
  onClose: () => void
}): ReactElement {
  const result = usePreview(files, path, bases)
  const preview = result?.ok ? result.preview : null
  const url = useBlobUrl(preview)
  const cut = preview && 'truncated' in preview && preview.truncated ? ' Only the first part is shown.' : ''
  return (
    <Dialog
      open={path !== null}
      title={preview?.name ?? path?.split(/[\\/]/).at(-1) ?? ''}
      description={
        preview
          ? `${note ? `${note} ` : ''}${preview.outside ? 'Outside the project, read-only. ' : ''}${preview.path}${cut}`
          : undefined
      }
      kind="form"
      className="file-preview"
      confirmLabel="Close"
      cancelLabel={null}
      onOpenChange={onClose}
    >
      {preview ? (
        <>
          {onOpenInFiles && !preview.outside ? (
            <Button size="small" kind="secondary" onClick={() => onOpenInFiles(preview.path)}>
              Open in Files
            </Button>
          ) : null}
          <PreviewBody preview={preview} url={url} />
        </>
      ) : (
        <p role="status">{result && !result.ok ? result.error : 'Reading the file'}</p>
      )}
    </Dialog>
  )
}

/** An image, a video or another file without text, in a place that already says which file it is. */
export function FileMedia({
  files,
  path,
  base,
  version
}: {
  files: FilesApi
  path: string
  /** The folder that has the version to show. */
  base: string
  /** Changes when the file can have changed. */
  version: unknown
}): ReactElement {
  const result = usePreview(files, path, [base], version)
  const preview = result?.ok ? result.preview : null
  const url = useBlobUrl(preview)
  return preview ? (
    <PreviewBody preview={preview} url={url} />
  ) : (
    <p role="status">{result && !result.ok ? result.error : 'Reading the file'}</p>
  )
}

/**
 * An image or video in the conversation. It opens large with a click. Only the ones near the visible part are loaded, and
 * the box has the same height with and without its media, so nothing around it moves.
 */
export function InlineMedia({
  files,
  path,
  bases,
  onPreview
}: {
  files: FilesApi | undefined
  path: string
  bases: string[]
  onPreview?: (path: string) => void
}): ReactElement {
  const box = useRef<HTMLDivElement>(null)
  const entry = useRef<MediaEntry | null>(null)
  const [media, setMedia] = useState<Media | null>(null)
  const baseKey = bases.join('\0')
  useEffect(() => {
    if (!files || !box.current) {
      return
    }
    const added = mediaStore.add(files, { path, bases: baseKey ? baseKey.split('\0') : [] }, setMedia)
    entry.current = added
    const stop = watchDistance(box.current, { setNear: added.setNear, onFar: added.free })
    return () => {
      stop()
      added.remove()
      entry.current = null
      setMedia(null)
    }
  }, [baseKey, files, path])
  const setBusy = (busy: boolean): void => entry.current?.setBusy(busy)
  return (
    <div ref={box} className="chat-media">
      {media?.kind === 'video' && media.url ? (
        <video
          src={media.url}
          controls
          aria-label={media.name}
          onPlay={() => setBusy(true)}
          onPause={() => setBusy(false)}
          // A video that breaks while it plays reports no pause.
          onError={() => setBusy(false)}
        />
      ) : (
        <button type="button" className="chat-link" onClick={() => onPreview?.(path)}>
          {media?.kind === 'image' && media.url ? <img src={media.url} alt={media.name} decoding="async" /> : path}
        </button>
      )}
    </div>
  )
}
