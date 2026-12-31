import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement
} from 'react'
import { linesText } from '../draft'
import { highlightLines, languageOf } from '../highlight'
import { Code } from '../map/MapCards'
import type { CodePart } from '../map/heads'
import { Button } from '../ui'
import { ChatIcon } from '../ui/icons/Icon'

const ROW = 24
/** Lines above and below the screen that are drawn too, so a fast scroll shows no gap. */
const EXTRA = 20
/** Without a size, as in a tab that was just opened, this many pixels are drawn. */
const FIRST_HEIGHT = 800
/** Larger files stay in one color, because the colors would take too long to find. */
const MAX_COLORED = 500_000
/** A longer line is cut on screen. The lines that the user copies or asks about are whole. */
const MAX_LINE = 1000

/** The chosen lines, as positions from 0. `head` is the one that moves with Shift. */
type Choice = { anchor: number; head: number }

const rangeOf = ({ anchor, head }: Choice): [number, number] => [Math.min(anchor, head), Math.max(anchor, head)]

export function linesOf(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
}

function cut(parts: CodePart[]): CodePart[] {
  let left = MAX_LINE
  const kept: CodePart[] = []
  for (const part of parts) {
    if (part.text.length > left) {
      return [...kept, { ...part, text: part.text.slice(0, left) }, { text: '…', tone: 'weak' }]
    }
    left -= part.text.length
    kept.push(part)
  }
  return kept
}

/** The code of a file, to read and to choose lines from. Only the lines on screen are drawn. */
export function CodeView({
  path,
  text,
  target,
  onAsk
}: {
  path: string
  text: string
  /** A line, from 1, that is chosen and comes into view. A new object does so again. */
  target?: { line: number }
  /** Asks about lines, the first one with its number. Without it, lines can only be chosen and copied. */
  onAsk?: (from: number, code: string[]) => void
}): ReactElement {
  const id = useId()
  const lines = useMemo(() => linesOf(text), [text])
  const parts = useMemo(
    () => highlightLines(lines.join('\n'), text.length > MAX_COLORED ? 'plain' : languageOf(path)),
    [lines, path, text.length]
  )
  const longest = useMemo(() => lines.reduce((most, line) => Math.max(most, line.length), 0), [lines])
  const scroller = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ top: 0, height: FIRST_HEIGHT })
  const [choice, setChoice] = useState<Choice | null>(null)

  // The file can change while lines are chosen. They stay chosen only while they say the same.
  const [shownLines, setShownLines] = useState(lines)
  if (shownLines !== lines) {
    setShownLines(lines)
    if (choice) {
      const [from, to] = rangeOf(choice)
      const code = (all: string[]): string => all.slice(from, to + 1).join('\n')
      if (to >= lines.length || code(shownLines) !== code(lines)) {
        setChoice(null)
      }
    }
  }

  const measure = (): void => {
    const box = scroller.current
    if (box && box.clientHeight > 0) {
      const next = { top: Math.floor(box.scrollTop / ROW), height: box.clientHeight }
      setView((current) => (current.top === next.top && current.height === next.height ? current : next))
    }
  }
  useLayoutEffect(measure, [lines])
  useEffect(() => {
    if (!scroller.current || typeof ResizeObserver === 'undefined') {
      return
    }
    const observer = new ResizeObserver(measure)
    observer.observe(scroller.current)
    return () => observer.disconnect()
  }, [])

  const first = Math.max(0, view.top - EXTRA)
  const last = Math.min(lines.length, view.top + Math.ceil(view.height / ROW) + EXTRA)
  const [from, to] = choice ? rangeOf(choice) : [-1, -1]
  const isChosen = (index: number): boolean => index >= from && index <= to && choice !== null
  const ask = choice && onAsk ? (): void => onAsk(from + 1, lines.slice(from, to + 1)) : null

  const show = (index: number): void => {
    const box = scroller.current
    if (!box || box.clientHeight === 0) {
      return
    }
    // One more line below, where the button to ask is.
    const [top, bottom] = [index * ROW, (index + 3) * ROW]
    if (top < box.scrollTop) {
      box.scrollTop = top
    } else if (bottom > box.scrollTop + box.clientHeight) {
      box.scrollTop = bottom - box.clientHeight
    }
    measure()
  }

  useLayoutEffect(() => {
    const box = scroller.current
    if (!target || !box) {
      return
    }
    // The file can be shorter by now.
    const index = Math.max(0, Math.min(lines.length, target.line) - 1)
    setChoice({ anchor: index, head: index })
    box.scrollTop = Math.max(0, index * ROW - box.clientHeight / 3)
    setView({ top: Math.floor(box.scrollTop / ROW), height: box.clientHeight || FIRST_HEIGHT })
    // Only for another target, because the file can change while the person reads elsewhere in it.
  }, [target])

  const onKeyDown = (event: KeyboardEvent): void => {
    const page = Math.max(1, Math.floor(view.height / ROW) - 1)
    const isCommand = event.ctrlKey || event.metaKey
    if (isCommand && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      setChoice({ anchor: 0, head: lines.length - 1 })
      return
    }
    if (event.altKey || (isCommand && event.key !== 'Home' && event.key !== 'End')) {
      return
    }
    if (event.key === 'Escape' && choice) {
      event.preventDefault()
      setChoice(null)
      return
    }
    if (event.key === 'Enter' && ask) {
      event.preventDefault()
      ask()
      return
    }
    const head = choice?.head ?? null
    const start = head ?? view.top
    const next = (
      {
        // The first key chooses the line at the top of the screen.
        ArrowDown: head === null ? start : start + 1,
        ArrowUp: head === null ? start : start - 1,
        PageDown: start + page,
        PageUp: start - page,
        Home: 0,
        End: lines.length - 1
      } as Record<string, number>
    )[event.key]
    if (next === undefined) {
      return
    }
    event.preventDefault()
    const line = Math.max(0, Math.min(lines.length - 1, next))
    setChoice({ anchor: event.shiftKey && choice ? choice.anchor : line, head: line })
    show(line)
  }

  const lineAt = (event: MouseEvent): number | null => {
    const row = (event.target as Element).closest<HTMLElement>('[data-line]')
    return row ? Number(row.dataset.line) : null
  }
  /** The line where the pointer went down. */
  const pressed = useRef<number | null>(null)
  const onMouseDown = (event: MouseEvent<HTMLElement>): void => {
    const line = lineAt(event)
    if (event.button !== 0 || line === null) {
      return
    }
    if (event.shiftKey && choice) {
      // Without this, the browser would also mark the text in between.
      event.preventDefault()
      event.currentTarget.focus({ preventScroll: true })
      setChoice({ ...choice, head: line })
    } else {
      setChoice({ anchor: line, head: line })
    }
    pressed.current = event.shiftKey && choice ? choice.anchor : line
  }
  const onMouseOver = (event: MouseEvent): void => {
    if ((event.buttons & 1) === 0) {
      pressed.current = null
      return
    }
    const line = lineAt(event)
    if (pressed.current !== null && line !== null && line !== choice?.head) {
      // Inside a line, a drag marks its text. Over more lines, it chooses the lines.
      window.getSelection()?.removeAllRanges()
      setChoice({ anchor: pressed.current, head: line })
    }
  }

  const onCopy = (event: ClipboardEvent): void => {
    if (choice && !window.getSelection()?.toString()) {
      event.preventDefault()
      event.clipboardData.setData('text/plain', lines.slice(from, to + 1).join('\n'))
    }
  }

  const rows: ReactElement[] = []
  for (let index = first; index < last; index += 1) {
    rows.push(
      <div
        key={index}
        id={`${id}-${index}`}
        role="option"
        aria-selected={isChosen(index)}
        aria-setsize={lines.length}
        aria-posinset={index + 1}
        data-line={index}
        className={isChosen(index) ? 'code-view__row code-view__row--chosen' : 'code-view__row'}
        style={{ top: index * ROW }}
      >
        <span className="code-view__number">{index + 1}</span>
        <code className="code-view__code">
          <Code parts={cut(parts[index] ?? [])} />
        </code>
      </div>
    )
  }
  const head = choice?.head ?? -1
  return (
    <div className="code-view" ref={scroller} onScroll={measure}>
      <div
        className={from === to ? 'code-view__lines' : 'code-view__lines code-view__lines--many'}
        role="listbox"
        aria-label={`Lines of ${path}`}
        aria-multiselectable="true"
        aria-activedescendant={head >= first && head < last ? `${id}-${head}` : undefined}
        aria-keyshortcuts={onAsk ? 'Enter' : undefined}
        tabIndex={0}
        style={{ height: lines.length * ROW, minWidth: `calc(${Math.min(longest, MAX_LINE) + 2}ch + 60px)` }}
        onKeyDown={onKeyDown}
        onMouseDown={onMouseDown}
        onMouseOver={onMouseOver}
        onCopy={onCopy}
      >
        {rows}
      </div>
      {ask ? (
        <div className="code-view__ask" style={{ top: (to + 1) * ROW }}>
          <Button size="small" onClick={ask}>
            <ChatIcon size={16} />
            Ask about {linesText(from + 1, to + 1)}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
