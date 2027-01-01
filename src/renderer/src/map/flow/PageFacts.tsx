import { useLayoutEffect, type ReactElement, type ReactNode, type RefObject } from 'react'
import type { BriefSnapshot } from '../../../../shared/ipc'
import { IconButton } from '../../ui'
import { FileIcon } from '../../ui/icons/Icon'
import { briefOf, countText, type ProjectFiles } from '../files'
import type { FlowPage, Place } from './pages'
import {
  leadsToWords,
  linkKey,
  noStepsText,
  stepWords,
  wayInWords,
  type PageLink,
  type Selection,
  type Words
} from './selection'

const placeText = ({ file, line }: Place): string => `${file}:${line}`

/** A link in words. The row selects the page that it is about, and its button opens the line in the code. */
function LinkRow({
  words: { text, name },
  number,
  page,
  place,
  onSelect,
  onOpenLine
}: {
  words: Words
  number?: number
  /** Null for a menu or a file, which cannot be selected. */
  page: FlowPage | null
  place: Place | null
  onSelect: (id: string) => void
  onOpenLine: (path: string, line: number) => void
}): ReactElement {
  const content = (
    <>
      <span className="page-panel__words">{number === undefined ? text : `${number}. ${text}`}</span>{' '}
      <span className="page-panel__name">{name}</span>
    </>
  )
  return (
    <li className="page-panel__row">
      {page ? (
        <button type="button" className="page-panel__choice" title={`Select ${page.address}`} onClick={() => onSelect(page.id)}>
          {content}
        </button>
      ) : (
        <p className="page-panel__choice">{content}</p>
      )}
      {place ? (
        <IconButton
          className="page-panel__code"
          label={`Open ${placeText(place)}`}
          title={placeText(place)}
          onClick={() => onOpenLine(place.file, place.line)}
        >
          <FileIcon size={12} />
        </IconButton>
      ) : null}
    </li>
  )
}

/** What the page tab says about the selected page. */
export function PageFacts({
  panel,
  selection,
  project,
  briefs,
  onSelect,
  onOpenFile,
  onOpenLine
}: {
  /** What takes the keyboard when the page is gone. */
  panel: RefObject<HTMLElement | null>
  selection: Selection
  project: ProjectFiles
  briefs: BriefSnapshot | null
  onSelect: (id: string) => void
  onOpenFile: (path: string) => void
  onOpenLine: (path: string, line: number) => void
}): ReactElement {
  // When a change of the project takes the page away, its buttons go too. This runs while they still have the focus.
  useLayoutEffect(
    () => () => {
      if (panel.current?.contains(document.activeElement)) {
        panel.current.focus({ preventScroll: true })
      }
    },
    [panel]
  )
  const { page, steps, otherWaysIn, leadsTo, unreadable } = selection
  const file = project.files.get(page.file)
  const brief = file ? briefOf(file, briefs) : null
  const noSteps = noStepsText(selection)
  const row = (link: PageLink, words: Words, other: FlowPage | null, number?: number): ReactNode => (
    <LinkRow
      key={`${number ?? ''} ${linkKey(link)}`}
      words={words}
      {...(number === undefined ? {} : { number })}
      page={other}
      place={link.place}
      onSelect={onSelect}
      onOpenLine={onOpenLine}
    />
  )
  return (
    <>
      <section>
        <h3 className="page-panel__title">{page.address}</h3>
        {brief?.text ? <p>{brief.text}</p> : null}
        {brief?.mark === 'stale' ? <p className="page-panel__open">Brief out of date</p> : null}
        <button type="button" className="page-panel__file" title="Open the file" onClick={() => onOpenFile(page.file)}>
          {page.file}
        </button>
      </section>
      <section>
        <h3>How you get here</h3>
        {page.gap === null ? null : <p className="page-panel__open">{page.gap}</p>}
        {noSteps === null ? null : <p>{noSteps}</p>}
        {steps.length > 0 ? <ol>{steps.map((link, index) => row(link, stepWords(link), link.from, index + 1))}</ol> : null}
      </section>
      <section>
        <h3>Other ways in</h3>
        {otherWaysIn.length > 0 ? (
          <ul>{otherWaysIn.map((link) => row(link, wayInWords(link), link.from))}</ul>
        ) : (
          <p>No other links were found.</p>
        )}
      </section>
      <section>
        <h3>Leads to</h3>
        {leadsTo.length > 0 ? (
          <ul>{leadsTo.map((link) => row(link, leadsToWords(link), link.to))}</ul>
        ) : (
          <p>No links to other pages were found.</p>
        )}
        {unreadable.length > 0 ? (
          <>
            <h3 className="page-panel__open">{`${countText(unreadable.length, 'link')} could not be read`}</h3>
            <ul>
              {unreadable.map((place) => (
                <li key={placeText(place)}>
                  <button type="button" className="page-panel__place" onClick={() => onOpenLine(place.file, place.line)}>
                    {placeText(place)}
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>
    </>
  )
}
