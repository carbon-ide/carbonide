import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement
} from 'react'
import { createPortal } from 'react-dom'
import { Kbd } from './Kbd'
import { ListItem } from './ListItem'
import { trapTabKey } from './overlay'
import { SearchField } from './SearchField'

export type CommandItem = {
  id: string
  title: string
  subtitle?: string
  shortcut?: string
  group?: string
  /** Text that the search finds but the palette does not show. */
  keywords?: string
}

export type CommandPaletteProps = {
  items: CommandItem[]
  open?: boolean
  inline?: boolean
  placeholder?: string
  label?: string
  onSelect?: (id: string) => void
  onOpenChange?: (open: boolean) => void
  className?: string
}

function matchesQuery(item: CommandItem, query: string): boolean {
  if (!query) {
    return true
  }
  const haystack = `${item.title} ${item.subtitle ?? ''} ${item.group ?? ''} ${item.keywords ?? ''}`.toLowerCase()
  return haystack.includes(query)
}

export function CommandPalette({
  items,
  open = true,
  inline = false,
  placeholder = 'Match route…',
  label = 'Command palette',
  onSelect,
  onOpenChange,
  className
}: CommandPaletteProps): ReactElement | null {
  const listId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const [query, setQuery] = useState('')
  const [activeId, setActiveId] = useState<string | null>(items[0]?.id ?? null)

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return items.filter((item) => matchesQuery(item, needle))
  }, [items, query])

  const groups = useMemo(() => {
    const order: string[] = []
    const map = new Map<string, CommandItem[]>()
    for (const item of filtered) {
      const group = item.group ?? ''
      if (!map.has(group)) {
        order.push(group)
        map.set(group, [])
      }
      map.get(group)!.push(item)
    }
    return order.map((group) => ({ group, items: map.get(group)! }))
  }, [filtered])

  useEffect(() => {
    if (!filtered.some((item) => item.id === activeId)) {
      setActiveId(filtered[0]?.id ?? null)
    }
  }, [filtered, activeId])

  const firstId = useRef<string | null>(null)
  firstId.current = items[0]?.id ?? null

  // The items can change while the palette is open. That must not move the focus. A layout effect, as in Dialog.
  useLayoutEffect(() => {
    if (!open) {
      setQuery('')
      setActiveId(firstId.current)
      return
    }

    if (inline) {
      return
    }

    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const input = rootRef.current?.querySelector('input')
    input?.focus()

    return () => {
      previousFocus.current?.focus()
    }
  }, [open, inline])

  if (!open) {
    return null
  }

  const close = (): void => {
    onOpenChange?.(false)
  }

  const select = (id: string): void => {
    onSelect?.(id)
    if (!inline) {
      close()
    }
  }

  const move = (delta: number): void => {
    if (filtered.length === 0) {
      return
    }
    const current = filtered.findIndex((item) => item.id === activeId)
    const next = (current + delta + filtered.length) % filtered.length
    setActiveId(filtered[next]!.id)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      move(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      move(-1)
      return
    }
    if (event.key === 'Enter' && activeId) {
      event.preventDefault()
      select(activeId)
      return
    }
    if (!inline && rootRef.current) {
      trapTabKey(event.nativeEvent, rootRef.current)
    }
  }

  const onBackdrop = (event: MouseEvent<HTMLDivElement>): void => {
    if (!inline && event.target === event.currentTarget) {
      close()
    }
  }

  const palette = (
    <div
      className={['ui-command-layer', inline ? 'ui-command-layer--inline' : ''].filter(Boolean).join(' ')}
      onMouseDown={onBackdrop}
    >
      <div
        ref={rootRef}
        className={['ui-command-palette', className].filter(Boolean).join(' ')}
        role="dialog"
        aria-modal={inline ? undefined : true}
        aria-label={label}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <SearchField
          className="ui-command-palette__search"
          label="Search commands"
          placeholder={placeholder}
          value={query}
          onChange={(event) => {
            const next = event.target.value
            setQuery(next)
            if (!next.trim()) {
              setActiveId(items[0]?.id ?? null)
            }
          }}
          aria-controls={listId}
          aria-autocomplete="list"
        />
        <div id={listId} className="ui-command-palette__results" role="listbox" aria-label="Commands">
          {filtered.length === 0 ? (
            <p className="ui-command-palette__empty">No commands</p>
          ) : (
            groups.map(({ group, items: groupItems }) => (
              <div key={group || 'default'} className="ui-command-palette__group">
                {group ? <p className="ui-command-palette__group-label">{group}</p> : null}
                {groupItems.map((item) => {
                  const active = item.id === activeId
                  return (
                    <ListItem
                      key={item.id}
                      title={item.title}
                      subtitle={item.subtitle}
                      meta={item.shortcut}
                      hovered={active}
                      selected={active}
                      role="option"
                      aria-selected={active}
                      aria-pressed={undefined}
                      onMouseEnter={() => setActiveId(item.id)}
                      onClick={() => select(item.id)}
                    />
                  )
                })}
              </div>
            ))
          )}
        </div>
        <p className="ui-command-palette__group-label">Actions</p>
        <div className="ui-command-palette__hints">
          <Kbd>↑↓</Kbd>
          <Kbd>↵</Kbd>
          <Kbd>Esc</Kbd>
        </div>
      </div>
    </div>
  )

  if (inline || typeof document === 'undefined') {
    return palette
  }

  return createPortal(palette, document.body)
}
