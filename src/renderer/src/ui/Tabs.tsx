import {
  useEffect,
  useId,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode
} from 'react'
import { CloseIcon } from './icons/Icon'

export type TabItem = {
  id: string
  label: string
  /** Said after the label to a screen reader, for what the icon shows. */
  note?: string
  /** Shown while the pointer rests on the tab. */
  title?: string
  icon?: ReactNode
  /** Shows only the icon. The label is still the name of the tab. */
  iconOnly?: boolean
  disabled?: boolean
  panel?: ReactNode
  /** The id of a panel that is shown outside of the tabs. That panel gets its name from the tab, with `tabId`. */
  controls?: string
  /** Gives the tab a button that closes it. Delete does the same from the keyboard. */
  onClose?: () => void
  /** Marks the tab with a dot and the word "changed". */
  changed?: boolean
  /** A few words after the label about something that went wrong. */
  alert?: string
}

export type TabsProps = {
  /** Starts the ids of the tabs, for a panel outside of them. */
  id?: string
  /**
   * Puts a tab before or after `target`. With it, the tabs that can be closed can also be moved: by dragging, and with
   * Ctrl+Shift and an arrow key.
   */
  onMove?: (id: string, target: string, after: boolean) => void
  items: TabItem[]
  value?: string
  defaultValue?: string
  onValueChange?: (id: string) => void
  label?: string
  /** Keeps the panels that are not shown, so what the user did in them is still there. */
  keepPanels?: boolean
  className?: string
}

/** The id of a tab in the `Tabs` with the id `tabsId`. */
export function tabId(tabsId: string, itemId: string): string {
  return `${tabsId}-tab-${itemId}`
}

function firstEnabledId(items: TabItem[]): string | undefined {
  return items.find((item) => !item.disabled)?.id
}

export function Tabs({
  id,
  items,
  value,
  defaultValue,
  onValueChange,
  onMove,
  label = 'Tabs',
  keepPanels = false,
  className
}: TabsProps): ReactElement {
  const ownId = useId()
  const tabsId = id ?? ownId
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [uncontrolled, setUncontrolled] = useState(defaultValue ?? firstEnabledId(items) ?? '')
  const selected = value ?? uncontrolled
  const panels = items.filter((item) => item.panel && (keepPanels || (item.id === selected && !item.disabled)))
  const classes = ['ui-tabs', className].filter(Boolean).join(' ')

  // The tab that had the focus is gone after it was closed, so the one that is shown now takes it.
  const closing = useRef<string | null>(null)
  /** The last panel with the focus. A panel can close its own tab, and the focus is then nowhere. */
  const focusedPanel = useRef<string | null>(null)
  useEffect(() => {
    const isPanelGone = focusedPanel.current !== null && !items.some((item) => item.id === focusedPanel.current)
    if (isPanelGone) {
      if (document.activeElement === document.body) {
        closing.current = focusedPanel.current
      }
      focusedPanel.current = null
    }
    // The owner can ask a question first, and keep the tab.
    if (closing.current !== null && !items.some((item) => item.id === closing.current)) {
      closing.current = null
      tabRefs.current[items.findIndex((item) => item.id === selected)]?.focus()
    }
  }, [items, selected])

  // A tab that opens past the end of the bar comes into view.
  useEffect(() => {
    tabRefs.current[items.findIndex((item) => item.id === selected)]?.scrollIntoView?.({
      block: 'nearest',
      inline: 'nearest'
    })
    // Only for another tab, because the user can scroll the bar in the meantime.
  }, [selected])

  const [dragged, setDragged] = useState<string | null>(null)
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null)
  /** Says where the tab is after a move with the keyboard. */
  const [moved, setMoved] = useState('')
  const movedId = useRef<string | null>(null)
  useEffect(() => {
    // Its element was taken out of the page for a moment, so it can have lost the focus.
    const index = items.findIndex((item) => item.id === movedId.current)
    if (index >= 0) {
      movedId.current = null
      tabRefs.current[index]?.focus()
      setMoved(`${items[index]?.label} is now tab ${index + 1} of ${items.length}`)
    }
  }, [items])

  function moveBy(index: number, direction: 1 | -1): void {
    const [item, neighbor] = [items[index], items[index + direction]]
    if (item?.onClose && neighbor?.onClose) {
      movedId.current = item.id
      onMove?.(item.id, neighbor.id, direction === 1)
    }
  }

  function onDragOver(event: DragEvent<HTMLElement>, item: TabItem): void {
    if (dragged === null) {
      return
    }
    event.preventDefault()
    const { left, width } = event.currentTarget.getBoundingClientRect()
    const after = event.clientX > left + width / 2
    if (drop?.id !== item.id || drop.after !== after) {
      setDrop({ id: item.id, after })
    }
  }

  function onDrop(event: DragEvent<HTMLElement>): void {
    if (dragged !== null && drop !== null) {
      event.preventDefault()
      if (drop.id !== dragged) {
        onMove?.(dragged, drop.id, drop.after)
      }
    }
    setDragged(null)
    setDrop(null)
  }

  function close(item: TabItem): void {
    closing.current = item.id
    item.onClose?.()
  }

  function select(id: string): void {
    const item = items.find((entry) => entry.id === id)
    if (!item || item.disabled || item.id === selected) {
      return
    }
    if (value === undefined) {
      setUncontrolled(id)
    }
    onValueChange?.(id)
  }

  function move(from: number, direction: 1 | -1): void {
    if (items.length === 0) {
      return
    }
    for (let step = 1; step <= items.length; step += 1) {
      const index = (from + direction * step + items.length * step) % items.length
      const item = items[index]
      if (item && !item.disabled) {
        select(item.id)
        tabRefs.current[index]?.focus()
        return
      }
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const isArrow = event.key === 'ArrowLeft' || event.key === 'ArrowRight'
    if (onMove && isArrow && event.shiftKey && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      moveBy(index, event.key === 'ArrowRight' ? 1 : -1)
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      move(index, 1)
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      move(index, -1)
      return
    }
    const item = items[index]
    if (event.key === 'Delete' && item?.onClose) {
      event.preventDefault()
      close(item)
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      const first = items.findIndex((item) => !item.disabled)
      if (first >= 0 && items[first]) {
        select(items[first].id)
        tabRefs.current[first]?.focus()
      }
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      for (let indexFromEnd = items.length - 1; indexFromEnd >= 0; indexFromEnd -= 1) {
        const item = items[indexFromEnd]
        if (item && !item.disabled) {
          select(item.id)
          tabRefs.current[indexFromEnd]?.focus()
          return
        }
      }
    }
  }

  return (
    <div className={classes}>
      <div className="ui-tabs__list" role="tablist" aria-label={label}>
        {items.map((item, index) => {
          const isSelected = item.id === selected && !item.disabled
          const panelId = `${tabsId}-panel-${item.id}`
          const tab = (
            <button
              key={item.id}
              ref={(node) => {
                tabRefs.current[index] = node
              }}
              type="button"
              role="tab"
              id={tabId(tabsId, item.id)}
              className={['ui-tab', isSelected ? 'ui-tab--selected' : ''].filter(Boolean).join(' ')}
              aria-selected={isSelected}
              aria-controls={item.panel ? panelId : item.controls}
              aria-keyshortcuts={
                item.onClose
                  ? `Delete${onMove ? ' Control+Shift+ArrowLeft Control+Shift+ArrowRight' : ''}`
                  : undefined
              }
              disabled={item.disabled}
              tabIndex={isSelected ? 0 : -1}
              title={item.title ?? (item.iconOnly ? item.label : undefined)}
              onClick={() => select(item.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              {item.icon ? (
                <span className="ui-tab__icon" aria-hidden="true">
                  {item.icon}
                </span>
              ) : null}
              <span className={item.iconOnly ? 'ui-visually-hidden' : 'ui-tab__label'}>{item.label}</span>
              {item.note ? <span className="ui-visually-hidden">{`, ${item.note}`}</span> : null}
              {item.changed ? <span className="ui-visually-hidden">, changed</span> : null}
              {item.alert ? (
                <>
                  <span className="ui-tab__alert" aria-hidden="true">
                    {item.alert}
                  </span>
                  <span className="ui-visually-hidden">, {item.alert}</span>
                </>
              ) : null}
              {isSelected ? <span className="ui-tab__underline" /> : null}
            </button>
          )
          return item.onClose ? (
            <div
              key={item.id}
              className={[
                'ui-tab-box',
                isSelected && 'ui-tab-box--selected',
                item.changed && 'ui-tab-box--changed',
                drop?.id === item.id && dragged !== item.id && `ui-tab-box--${drop.after ? 'after' : 'before'}`
              ]
                .filter(Boolean)
                .join(' ')}
              role="presentation"
              draggable={onMove !== undefined}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', item.title ?? item.label)
                setDragged(item.id)
              }}
              onDragOver={(event) => onDragOver(event, item)}
              onDrop={onDrop}
              onDragEnd={() => {
                setDragged(null)
                setDrop(null)
              }}
            >
              {tab}
              {item.changed ? <span className="ui-tab-box__dot changed-dot" /> : null}
              <button
                type="button"
                className="ui-tab-box__close"
                aria-label={`Close ${item.label}`}
                tabIndex={-1}
                onClick={() => close(item)}
              >
                <CloseIcon size={12} />
              </button>
            </div>
          ) : (
            tab
          )
        })}
      </div>
      <div className="ui-tabs__rule" />
      {onMove ? (
        <span className="ui-visually-hidden" aria-live="polite">
          {moved}
        </span>
      ) : null}
      {panels.map((item) => (
        <div
          key={item.id}
          className="ui-tabs__panel"
          role="tabpanel"
          id={`${tabsId}-panel-${item.id}`}
          aria-labelledby={tabId(tabsId, item.id)}
          hidden={item.id !== selected}
          onFocus={() => {
            focusedPanel.current = item.id
          }}
        >
          {item.panel}
        </div>
      ))}
    </div>
  )
}
