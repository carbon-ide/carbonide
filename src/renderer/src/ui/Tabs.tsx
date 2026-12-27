import {
  useEffect,
  useId,
  useRef,
  useState,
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
  /** Gives the tab a button that closes it. Delete does the same from the keyboard. */
  onClose?: () => void
}

export type TabsProps = {
  items: TabItem[]
  value?: string
  defaultValue?: string
  onValueChange?: (id: string) => void
  label?: string
  /** Keeps the panels that are not shown, so what the user did in them is still there. */
  keepPanels?: boolean
  className?: string
}

function firstEnabledId(items: TabItem[]): string | undefined {
  return items.find((item) => !item.disabled)?.id
}

export function Tabs({
  items,
  value,
  defaultValue,
  onValueChange,
  label = 'Tabs',
  keepPanels = false,
  className
}: TabsProps): ReactElement {
  const reactId = useId()
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [uncontrolled, setUncontrolled] = useState(defaultValue ?? firstEnabledId(items) ?? '')
  const selected = value ?? uncontrolled
  const panels = items.filter((item) => item.panel && (keepPanels || (item.id === selected && !item.disabled)))
  const classes = ['ui-tabs', className].filter(Boolean).join(' ')

  // The tab that had the focus is gone after it was closed, so the one that is shown now takes it.
  const closing = useRef<string | null>(null)
  useEffect(() => {
    // The owner can ask a question first, and keep the tab.
    if (closing.current !== null && !items.some((item) => item.id === closing.current)) {
      closing.current = null
      tabRefs.current[items.findIndex((item) => item.id === selected)]?.focus()
    }
  }, [items, selected])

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
          const tabId = `${reactId}-tab-${item.id}`
          const panelId = `${reactId}-panel-${item.id}`
          const tab = (
            <button
              key={item.id}
              ref={(node) => {
                tabRefs.current[index] = node
              }}
              type="button"
              role="tab"
              id={tabId}
              className={['ui-tab', isSelected ? 'ui-tab--selected' : ''].filter(Boolean).join(' ')}
              aria-selected={isSelected}
              aria-controls={item.panel ? panelId : undefined}
              aria-keyshortcuts={item.onClose ? 'Delete' : undefined}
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
              {isSelected ? <span className="ui-tab__underline" /> : null}
            </button>
          )
          return item.onClose ? (
            <div
              key={item.id}
              className={isSelected ? 'ui-tab-box ui-tab-box--selected' : 'ui-tab-box'}
              role="presentation"
            >
              {tab}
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
      {panels.map((item) => (
        <div
          key={item.id}
          className="ui-tabs__panel"
          role="tabpanel"
          id={`${reactId}-panel-${item.id}`}
          aria-labelledby={`${reactId}-tab-${item.id}`}
          hidden={item.id !== selected}
        >
          {item.panel}
        </div>
      ))}
    </div>
  )
}
