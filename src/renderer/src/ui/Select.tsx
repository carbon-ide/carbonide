import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactElement
} from 'react'
import { CaretDownIcon } from './icons/Icon'

export type SelectOption = {
  value: string
  label: string
  disabled?: boolean
}

export type SelectProps = {
  label: string
  options: SelectOption[]
  value: string
  onValueChange?: (value: string) => void
  disabled?: boolean
  id?: string
  className?: string
  placeholder?: string
}

export function Select({
  label,
  options,
  value,
  onValueChange,
  disabled = false,
  id,
  className,
  placeholder = 'Select'
}: SelectProps): ReactElement {
  const generatedId = useId()
  const triggerId = id ?? generatedId
  const listId = `${triggerId}-list`
  const rootRef = useRef<HTMLDivElement>(null)
  // True while the last thing to move the list was the keys or its opening, not the pointer.
  const ignorePointerEnter = useRef(false)
  const [open, setOpen] = useState(false)
  const selectedIndex = options.findIndex((option) => option.value === value)
  const enabledIndexes = useMemo(
    () => options.map((option, index) => (option.disabled ? -1 : index)).filter((index) => index >= 0),
    [options]
  )
  const [activeIndex, setActiveIndex] = useState<number | null>(() => firstEnabled(options, value))

  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined

  useEffect(() => {
    if (!open) {
      return
    }

    function handlePointer(event: MouseEvent): void {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false)
      }
    }

    document.addEventListener('mousedown', handlePointer)
    return () => document.removeEventListener('mousedown', handlePointer)
  }, [open])

  // The list opens at the chosen option. Pointing at an option does not scroll, or the list would move under the mouse.
  useEffect(() => {
    if (open) {
      ignorePointerEnter.current = true
      revealInPanel(rootRef.current?.querySelector('.ui-select__list'))
      showOption(rootRef.current?.querySelector('.ui-select__option--active'))
    }
  }, [open])

  function firstEnabledIndex(): number | null {
    return firstEnabled(options, value)
  }

  function moveActive(delta: number): void {
    if (enabledIndexes.length === 0) {
      return
    }
    const current = activeIndex === null ? -1 : enabledIndexes.indexOf(activeIndex)
    const next = current === -1 ? 0 : (current + delta + enabledIndexes.length) % enabledIndexes.length
    const nextIndex = enabledIndexes[next]
    if (nextIndex !== undefined) {
      ignorePointerEnter.current = true
      setActiveIndex(nextIndex)
      showOption(document.getElementById(`${listId}-${nextIndex}`))
    }
  }

  function pointAt(index: number): void {
    if (!options[index]?.disabled) {
      setActiveIndex(index)
    }
  }

  function choose(index: number | null): void {
    if (index === null) {
      return
    }
    const option = options[index]
    if (!option || option.disabled || disabled) {
      return
    }
    onValueChange?.(option.value)
    setOpen(false)
  }

  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    if (disabled) {
      return
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        setActiveIndex(firstEnabledIndex())
        return
      }
      moveActive(event.key === 'ArrowDown' ? 1 : -1)
      return
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        setActiveIndex(firstEnabledIndex())
        return
      }
      choose(activeIndex)
      return
    }

    if (event.key === 'Escape' && open) {
      event.preventDefault()
      setOpen(false)
    }
  }

  function onRootBlur(event: FocusEvent<HTMLDivElement>): void {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setOpen(false)
    }
  }

  const classes = ['ui-select', open ? 'ui-select--open' : '', className].filter(Boolean).join(' ')
  const activeOptionId =
    open && activeIndex !== null && options[activeIndex] ? `${listId}-${activeIndex}` : undefined

  return (
    <div className={classes} ref={rootRef} onBlur={onRootBlur}>
      <label className="ui-select__label" htmlFor={triggerId}>
        {label}
      </label>
      <button
        id={triggerId}
        type="button"
        role="combobox"
        className="ui-select__trigger"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={activeOptionId}
        onClick={() => {
          if (!disabled) {
            setOpen((current) => !current)
            setActiveIndex(firstEnabledIndex())
          }
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <span className={selected ? 'ui-select__value' : 'ui-select__placeholder'}>
          {selected?.label ?? placeholder}
        </span>
        <span className="ui-select__caret">
          <CaretDownIcon size={12} />
        </span>
      </button>
      <ul
        id={listId}
        className="ui-select__list"
        role="listbox"
        aria-labelledby={triggerId}
        hidden={!open}
        onWheel={() => {
          ignorePointerEnter.current = false
        }}
      >
        {options.map((option, index) => (
          <li
            key={option.value}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={option.value === value}
            aria-disabled={option.disabled || undefined}
            className={[
              'ui-select__option',
              option.value === value ? 'ui-select__option--selected' : '',
              activeIndex !== null && index === activeIndex ? 'ui-select__option--active' : ''
            ]
              .filter(Boolean)
              .join(' ')}
            // This also fires when the list scrolls under a resting pointer. The wheel may do that, the keys may not.
            onMouseEnter={() => {
              if (!ignorePointerEnter.current) {
                pointAt(index)
              }
            }}
            onMouseMove={() => {
              ignorePointerEnter.current = false
              pointAt(index)
            }}
            onMouseDown={(event) => event.preventDefault()}
            // Opening can scroll the list under the pointer, so the second click of a double-click must not choose.
            onClick={(event) => {
              if (event.detail <= 1) {
                choose(index)
              }
            }}
          >
            {option.label}
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * The focus stays on the button, so the browser does not scroll the list by itself. `scrollIntoView` would also scroll
 * the panels around the list, and from a sticky toolbar it can send the chat back to its start.
 */
function showOption(option: Element | null | undefined): void {
  const list = option?.closest('.ui-select__list')
  if (option && list) {
    scrollInside(list, option)
    // The list can be taller than the panel, or the panel can have been scrolled since the list opened.
    revealInPanel(option)
  }
}

/** The body of a dialog and the settings cut off the lists inside them, so they scroll to show them. */
function revealInPanel(target: Element | null | undefined): void {
  const body = target?.closest('.ui-dialog__body, .settings-view__main')
  if (target && body) {
    scrollInside(body, target)
  }
}

/** Scrolls only the box, and only as far as the target needs. */
function scrollInside(box: Element, target: Element): void {
  const top = box.getBoundingClientRect().top + box.clientTop
  const bottom = top + box.clientHeight
  const rect = target.getBoundingClientRect()
  if (rect.top < top) {
    box.scrollTop -= top - rect.top
  } else if (rect.bottom > bottom) {
    box.scrollTop += rect.bottom - bottom
  }
}

function firstEnabled(options: SelectOption[], value: string): number | null {
  const selectedIndex = options.findIndex((option) => option.value === value)
  if (selectedIndex >= 0 && !options[selectedIndex]?.disabled) {
    return selectedIndex
  }
  const first = options.findIndex((option) => !option.disabled)
  return first >= 0 ? first : null
}
