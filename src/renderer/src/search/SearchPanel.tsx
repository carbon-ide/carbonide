import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { MAX_SEARCH_TEXT, type SearchApi, type SearchFile, type SearchLine, type SearchResult } from '../../../shared/search'
import { countText } from '../map/files'
import { FileName } from '../shell/FileName'
import { IconButton, SearchField, Tree, type TreeNode } from '../ui'

/** A search starts when the user stops typing for this long. */
export const SEARCH_DELAY_MS = 200

type Found = Extract<SearchResult, { ok: true }>
type Answer = Found | { ok: false; error: string }

const FAILED = 'The project could not be searched.'

/** Between a path and a line in the id of a row. No path has two slashes in a row. */
const LINE = '//'

function LineText({ line, text, cut, marks }: SearchLine): ReactElement {
  return (
    <>
      <span className="ui-visually-hidden">{`Line ${line}:`}</span>
      <span className="search-panel__number" aria-hidden="true">
        {line}
      </span>{' '}
      {cut ? '…' : ''}
      {marks.map(([start, end], index) => (
        <span key={start}>
          {text.slice(marks[index - 1]?.[1] ?? 0, start)}
          <mark>{text.slice(start, end)}</mark>
        </span>
      ))}
      {text.slice(marks.at(-1)?.[1] ?? 0)}
    </>
  )
}

/** On its own, so typing the next text does not draw all rows again. */
const Results = memo(function Results({
  files,
  onOpen
}: {
  files: SearchFile[]
  onOpen: (path: string, line: number) => void
}): ReactElement {
  const nodes = useMemo(
    () =>
      files.map(({ path, lines }): TreeNode => ({
        id: path,
        label: <FileName path={path} />,
        title: path,
        meta: lines.length,
        children: lines.map((line) => ({ id: `${path}${LINE}${line.line}`, label: <LineText {...line} /> }))
      })),
    [files]
  )
  const allIds = useMemo(() => files.map(({ path }) => path), [files])
  /** The open files of one answer. The next answer starts with all of them open. */
  const [open, setOpen] = useState<{ files: SearchFile[]; ids: string[] } | null>(null)
  return (
    <Tree
      label="Search results"
      nodes={nodes}
      expandedIds={open?.files === files ? open.ids : allIds}
      onExpandedChange={(ids) => setOpen({ files, ids })}
      onActivate={(id) => {
        const at = id.lastIndexOf(LINE)
        onOpen(id.slice(0, at), Number(id.slice(at + LINE.length)))
      }}
    />
  )
})

function summaryOf({ files }: Found): string {
  const lines = files.reduce((sum, file) => sum + file.lines.length, 0)
  return lines === 0 ? 'Nothing found.' : `${countText(lines, 'line')} in ${countText(files.length, 'file')}`
}

/** Finds text in the files of one project, so a window that opens another one needs a new panel. */
export const SearchPanel = memo(function SearchPanel({
  api,
  root,
  focusToken,
  onOpen
}: {
  api: SearchApi | undefined
  root: string
  /** A new number moves the focus to the field. */
  focusToken: number
  /** Opens a file of the project at a line. */
  onOpen: (path: string, line: number) => void
}): ReactElement {
  const [text, setText] = useState('')
  const [matchCase, setMatchCase] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  /** Enter searches for the same text again. */
  const [repeats, setRepeats] = useState(0)
  const [isSearching, setIsSearching] = useState(false)
  /** The last answer stays until the next one is there. */
  const [answer, setAnswer] = useState<Answer | null>(null)
  const field = useRef<HTMLInputElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  /** The focus was in the panel just before the last answer. */
  const hadFocus = useRef(false)

  useEffect(() => {
    if (!api || text === '') {
      setAnswer(null)
      setIsSearching(false)
      return
    }
    let isOver = false
    let isRunning = false
    setIsSearching(true)
    const timer = window.setTimeout(async () => {
      isRunning = true
      const result = await api
        .find({ root, text, matchCase, wholeWord })
        .catch((): SearchResult => ({ ok: false, canceled: false, error: FAILED }))
      isRunning = false
      if (isOver) {
        return
      }
      setIsSearching(false)
      if (result.ok || !result.canceled) {
        hadFocus.current = panel.current?.contains(document.activeElement) ?? false
        setAnswer(result)
      }
    }, SEARCH_DELAY_MS)
    return () => {
      isOver = true
      window.clearTimeout(timer)
      if (isRunning) {
        void api.cancel().catch(() => undefined)
      }
    }
  }, [api, matchCase, repeats, root, text, wholeWord])

  // The tree moves the focus to a row that is still there. Without one, the keyboard would be nowhere.
  useLayoutEffect(() => {
    if (hadFocus.current && document.activeElement === document.body) {
      field.current?.focus()
    }
    hadFocus.current = false
  }, [answer])

  const seenToken = useRef(focusToken)
  useEffect(() => {
    if (focusToken !== seenToken.current) {
      seenToken.current = focusToken
      field.current?.focus()
      field.current?.select()
    }
  }, [focusToken])

  const found = answer?.ok ? answer : null
  return (
    <div className="files-panel search-panel" ref={panel}>
      <form
        className="search-panel__form"
        role="search"
        onSubmit={(event) => {
          event.preventDefault()
          setRepeats((count) => count + 1)
        }}
      >
        <SearchField
          ref={field}
          label="Search the project"
          placeholder="Search"
          value={text}
          maxLength={MAX_SEARCH_TEXT}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setText(event.target.value)}
        />
        <span className="search-panel__options">
          <IconButton
            label="Match case"
            title="Match case"
            variant={matchCase ? 'selected' : 'ghost'}
            aria-pressed={matchCase}
            onClick={() => setMatchCase(!matchCase)}
          >
            Aa
          </IconButton>
          <IconButton
            label="Whole word"
            title="Whole word"
            variant={wholeWord ? 'selected' : 'ghost'}
            aria-pressed={wholeWord}
            onClick={() => setWholeWord(!wholeWord)}
          >
            <u>ab</u>
          </IconButton>
        </span>
      </form>
      {/* It is always there, because a screen reader only reads changes in what it knows. */}
      <div className="search-panel__status" role="status">
        {isSearching ? <p>Searching</p> : found ? <p>{summaryOf(found)}</p> : null}
        {found?.more && !isSearching ? <p>There are more. Search for a longer text to see them.</p> : null}
        {found && found.tooLarge > 0 && !isSearching ? (
          <p>{`${countText(found.tooLarge, 'file')} left out, too large to search.`}</p>
        ) : null}
      </div>
      {answer && !answer.ok && !isSearching ? (
        <p className="sidebar__empty" role="alert">
          {answer.error}
        </p>
      ) : null}
      {found && found.files.length > 0 ? <Results files={found.files} onOpen={onOpen} /> : null}
    </div>
  )
})
