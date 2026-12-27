import { useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from 'react'
import type { ChatItem } from './chatState'
import { FORMULA } from './ReplyText'
import { findMatches, type FindMatch } from './transcriptText'
import { Button, IconButton, SearchField } from './ui'
import { CloseIcon } from './ui/icons/Icon'

const HIGHLIGHT = 'chat-find'

/**
 * The match as a range over the text nodes, because links split a message into several of them. A formula shows other
 * characters than the message has, so a match in one marks all of it.
 */
export function rangeOf(element: Element, { start, length }: FindMatch): Range | null {
  const range = document.createRange()
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, (node) =>
    node.parentElement?.closest(`[${FORMULA}]`)
      ? NodeFilter.FILTER_REJECT
      : node instanceof Text || (node as Element).hasAttribute(FORMULA)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP
  )
  let offset = 0
  let started = false
  while (walker.nextNode()) {
    const node = walker.currentNode
    const formula = node instanceof Element ? (node.getAttribute(FORMULA) ?? '') : null
    const size = (formula ?? node.textContent ?? '').length
    if (!started && start < offset + size) {
      if (formula === null) {
        range.setStart(node, start - offset)
      } else {
        range.setStartBefore(node)
      }
      started = true
    }
    if (started && start + length <= offset + size) {
      if (formula === null) {
        range.setEnd(node, start + length - offset)
      } else {
        range.setEndAfter(node)
      }
      return range
    }
    offset += size
  }
  return null
}

/** The element with exactly the text of the item. It is missing while a group or the reasoning is closed. */
function textOf(log: HTMLElement | null, item: number | undefined): Element | null {
  return item === undefined ? null : (log?.querySelector(`[data-item="${item}"]`) ?? null)
}

/** The element of the item, or the entry that holds it while its own element is missing. */
function elementOf(log: HTMLElement | null, item: number | undefined): Element | null {
  return textOf(log, item) ?? (item === undefined ? null : (log?.querySelector(`[data-items~="${item}"]`) ?? null))
}

export function ChatFind({
  items,
  log,
  query,
  onQueryChange,
  asked,
  onClose
}: {
  items: ChatItem[]
  log: RefObject<HTMLElement | null>
  /** The transcript shows hidden items that match it. */
  query: string
  onQueryChange: (query: string) => void
  /** How often the user asked for the search since it was closed. Zero when it is closed. */
  asked: number
  onClose: () => void
}): ReactElement {
  const [index, setIndex] = useState(0)
  const field = useRef<HTMLDivElement>(null)
  /** The element with the mark of the current match. */
  const marked = useRef<Element | null>(null)
  const matches = useMemo(() => findMatches(items, query), [items, query])
  const at = matches.length > 0 ? index % matches.length : 0
  const match = matches[at]
  const { item, start, length } = match ?? {}
  const found = item === undefined ? undefined : items[item]
  const text = found && found.kind !== 'tool' ? found.text : undefined
  const open = asked > 0 || query !== ''

  useEffect(() => {
    if (asked > 0) {
      field.current?.querySelector('input')?.focus()
    }
  }, [asked])

  // The transcript can replace the element of the match, for example when a single call becomes a group. So each render
  // looks for it again.
  useEffect(() => {
    const element = elementOf(log.current, item)
    if (element !== marked.current) {
      marked.current?.removeAttribute('data-found')
      element?.setAttribute('data-found', 'true')
      marked.current = element
    }
  })

  useEffect(() => {
    elementOf(log.current, item)?.scrollIntoView?.({ block: 'center' })
  }, [item, length, log, start])

  // A reply that still grows can turn the match into a link, which replaces the text nodes of the range. This does not
  // scroll, so the view stays where the user left it.
  useEffect(() => {
    const element = textOf(log.current, item)
    const marks = typeof CSS === 'undefined' ? undefined : CSS.highlights
    if (!element || !marks || item === undefined || start === undefined || !length) {
      return
    }
    const range = rangeOf(element, { item, start, length })
    if (range) {
      marks.set(HIGHLIGHT, new Highlight(range))
    }
    return () => {
      marks.delete(HIGHLIGHT)
    }
  }, [item, length, log, start, text])

  const step = (by: 1 | -1): void => {
    if (matches.length > 0) {
      setIndex((at + by + matches.length) % matches.length)
    }
  }

  return (
    <div
      ref={field}
      className="chat-find"
      role={open ? 'search' : undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
        } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
          event.preventDefault()
          step(event.shiftKey ? -1 : 1)
        }
      }}
    >
      <SearchField
        label="Find in chat"
        placeholder="Find in chat"
        value={query}
        onChange={(event) => {
          onQueryChange(event.target.value)
          setIndex(0)
        }}
      />
      {open ? (
        <>
          <span className="chat-find__count" role="status">
            {!query.trim() ? '' : matches.length > 0 ? `${at + 1} of ${matches.length}` : 'No matches'}
          </span>
          <Button size="small" kind="ghost" disabled={matches.length === 0} onClick={() => step(-1)}>
            Previous
          </Button>
          <Button size="small" kind="ghost" disabled={matches.length === 0} onClick={() => step(1)}>
            Next
          </Button>
          <IconButton label="Close find" onClick={onClose}>
            <CloseIcon size={12} />
          </IconButton>
        </>
      ) : null}
    </div>
  )
}
