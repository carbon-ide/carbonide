import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { IconButton, SearchField } from '../ui'
import { CloseIcon, MagnifyingGlassIcon } from '../ui/icons/Icon'
import type { FolderCard } from './board'
import type { ProjectFiles } from './files'
import { folderLabel } from './folders'
import { textOf } from './heads'

/** A card of a folder or a page that is on the map, or a file that can also be inside a folder. */
export type Found = { type: 'folder' | 'file' | 'page'; id: string; label: string }

/** The folders on the map first, then every file whose path or head has the text. */
export function findOnMap(query: string, folders: FolderCard[], project: ProjectFiles): Found[] {
  const wanted = query.trim().toLowerCase()
  if (!wanted) {
    return []
  }
  const inFolders = folders
    .map(({ id, folder }): Found => ({ type: 'folder', id, label: folderLabel(folder) }))
    .filter(({ label }) => label.toLowerCase().includes(wanted))
  const files = [...project.files.values()]
    .filter(({ path, head }) => `${path}\n${textOf(head)}`.toLowerCase().includes(wanted))
    .map(({ path }): Found => ({ type: 'file', id: path, label: path }))
  return [...inFolders, ...files]
}

/** Finds a card by its name. Enter goes to the next one, also into a folder. */
export function FindOnMap({
  search,
  placeholder,
  onFind,
  onClose
}: {
  /** What has the text, in order. It stays the same function while the map does. */
  search: (query: string) => Found[]
  placeholder: string
  onFind: (found: Found) => void
  /** With `focus`, the card that was found last takes the keyboard. */
  onClose: (focus: boolean) => void
}): ReactElement {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [current, setCurrent] = useState<Found | null>(null)
  const field = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLSpanElement>(null)
  const matches = useMemo(() => search(query), [query, search])
  const at = matches.findIndex(({ type, id }) => type === current?.type && id === current.id)

  useEffect(() => {
    if (open) {
      field.current?.querySelector('input')?.focus()
    }
  }, [open])

  const go = (step: 1 | -1): void => {
    const next = matches[at < 0 ? (step === 1 ? 0 : matches.length - 1) : (at + step + matches.length) % matches.length]
    if (next) {
      setCurrent(next)
      onFind(next)
    }
  }
  const close = (): void => {
    const hasCard = current !== null
    setOpen(false)
    setQuery('')
    setCurrent(null)
    onClose(hasCard)
    if (!hasCard) {
      // The button comes back in place of the field.
      requestAnimationFrame(() => button.current?.querySelector('button')?.focus())
    }
  }

  if (!open) {
    return (
      <span ref={button}>
        <IconButton label="Find on the map" title="Find on the map" onClick={() => setOpen(true)}>
          <MagnifyingGlassIcon size={16} />
        </IconButton>
      </span>
    )
  }
  const status = !query.trim()
    ? ''
    : matches.length === 0
      ? 'Nothing found'
      : at < 0
        ? `${matches.length} found`
        : `${at + 1} of ${matches.length}`
  return (
    <div className="map-find" ref={field} role="search">
      <SearchField
        label="Find on the map"
        placeholder={placeholder}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          setCurrent(null)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            go(event.shiftKey ? -1 : 1)
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            close()
          }
        }}
      />
      <span className="map-find__status" role="status">
        {status}
        {current ? <span className="ui-visually-hidden">: {current.label}</span> : null}
      </span>
      <IconButton label="Close the search" onClick={close}>
        <CloseIcon size={12} />
      </IconButton>
    </div>
  )
}
