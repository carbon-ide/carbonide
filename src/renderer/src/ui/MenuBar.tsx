import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'

export type MenuItem = {
  id: string
  title: string
  /** As it is shown, for example `Ctrl+O`. */
  shortcut?: string
  /** The same shortcut for `aria-keyshortcuts`. */
  keys?: string
  disabled?: boolean
  /** Draws a line above the item. */
  separated?: boolean
}

export type Menu = { label: string; items: MenuItem[] }

export type MenuBarProps = {
  menus: Menu[]
  onSelect: (id: string) => void
  label?: string
}

type OpenMenu = { index: number; focus: 'first' | 'last' | 'menu'; byKeyboard: boolean }

/** The menus of an app. A chosen item runs with the focus back where it was, so Paste reaches the text field. */
export function MenuBar({ menus, onSelect, label = 'Menu' }: MenuBarProps): ReactElement {
  const [open, setOpen] = useState<OpenMenu | null>(null)
  const [tabStop, setTabStop] = useState(0)
  const bar = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const buttons = useRef<Array<HTMLButtonElement | null>>([])
  /** What had the focus before the menus got it. */
  const before = useRef<HTMLElement | null>(null)

  const items = (): HTMLElement[] => [
    ...(popup.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])
  ]

  useEffect(() => {
    if (open) {
      const target = open.focus === 'menu' ? popup.current : items().at(open.focus === 'first' ? 0 : -1)
      ;(target ?? popup.current)?.focus()
    }
  }, [open])

  const isOpen = open !== null
  useEffect(() => {
    if (!isOpen) {
      return
    }
    const close = (event: Event): void => {
      if (!(event.target instanceof Node && bar.current?.contains(event.target))) {
        setOpen(null)
      }
    }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('blur', close)
    }
  }, [isOpen])

  const show = (index: number, focus: OpenMenu['focus'], byKeyboard: boolean): void => {
    const active = document.activeElement
    if (active instanceof HTMLElement && !bar.current?.contains(active)) {
      before.current = active
    }
    const next = (index + menus.length) % menus.length
    setTabStop(next)
    setOpen({ index: next, focus, byKeyboard })
  }

  const restoreFocus = (): void => {
    if (before.current?.isConnected) {
      before.current.focus()
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const current = open?.index ?? tabStop
    const move = (step: 1 | -1): void => {
      if (open) {
        show(current + step, 'first', true)
      } else {
        const next = (current + step + menus.length) % menus.length
        setTabStop(next)
        buttons.current[next]?.focus()
      }
    }
    const focusItem = (step: 1 | -1): void => {
      const all = items()
      const at = all.indexOf(document.activeElement as HTMLElement)
      const next = at === -1 ? (step === 1 ? 0 : -1) : (at + step) % all.length
      all.at(next)?.focus()
    }
    const actions: Record<string, (() => void) | undefined> = {
      ArrowRight: () => move(1),
      ArrowLeft: () => move(-1),
      ArrowDown: () => (open ? focusItem(1) : show(current, 'first', true)),
      ArrowUp: () => (open ? focusItem(-1) : show(current, 'last', true)),
      Home: open ? () => items().at(0)?.focus() : undefined,
      End: open ? () => items().at(-1)?.focus() : undefined,
      Escape: open
        ? () => {
            setOpen(null)
            if (open.byKeyboard) {
              buttons.current[current]?.focus()
            } else {
              restoreFocus()
            }
          }
        : undefined
    }
    if (event.key === 'Tab') {
      setOpen(null)
      return
    }
    const action = actions[event.key]
    if (action) {
      event.preventDefault()
      event.stopPropagation()
      action()
    }
  }

  return (
    <div
      ref={bar}
      className="ui-menu-bar"
      role="menubar"
      aria-label={label}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        const from = event.relatedTarget
        if (from instanceof HTMLElement && !bar.current?.contains(from)) {
          before.current = from
        }
      }}
    >
      {menus.map((menu, index) => {
        const expanded = open?.index === index
        return (
          <div key={menu.label} className="ui-menu-bar__menu" role="none">
            <button
              ref={(node) => {
                buttons.current[index] = node
              }}
              type="button"
              role="menuitem"
              className="ui-menu-bar__button"
              aria-haspopup="menu"
              aria-expanded={expanded}
              tabIndex={index === tabStop ? 0 : -1}
              onMouseDown={(event) => {
                // Keeps the focus and the selection of the page.
                event.preventDefault()
                if (event.button !== 0) {
                  return
                }
                if (expanded) {
                  setOpen(null)
                  restoreFocus()
                } else {
                  show(index, 'menu', false)
                }
              }}
              onMouseEnter={() => {
                if (open && !expanded) {
                  show(index, 'menu', open.byKeyboard)
                }
              }}
              onClick={(event) => {
                // Enter, Space and a screen reader click without a mouse button.
                if (event.detail === 0) {
                  if (expanded) {
                    setOpen(null)
                  } else {
                    show(index, 'first', true)
                  }
                }
              }}
            >
              {menu.label}
            </button>
            {expanded ? (
              <div ref={popup} className="ui-menu" role="menu" aria-label={menu.label} tabIndex={-1}>
                {menu.items.map((item) => (
                  <div key={item.id} role="none">
                    {item.separated ? <div className="ui-menu__line" role="separator" /> : null}
                    <button
                      type="button"
                      role="menuitem"
                      className="ui-menu__item"
                      disabled={item.disabled}
                      aria-keyshortcuts={item.keys}
                      tabIndex={-1}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={(event) => event.currentTarget.focus()}
                      onClick={() => {
                        setOpen(null)
                        restoreFocus()
                        onSelect(item.id)
                      }}
                    >
                      <span className="ui-menu__title">{item.title}</span>
                      {item.shortcut ? (
                        <span className="ui-menu__shortcut" aria-hidden="true">
                          {item.shortcut}
                        </span>
                      ) : null}
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
