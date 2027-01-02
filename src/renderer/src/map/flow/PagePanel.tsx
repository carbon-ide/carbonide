import { useEffect, useLayoutEffect, useMemo, useRef, type ReactElement } from 'react'
import type { Graph } from '../../../../shared/graph'
import type { BriefSnapshot } from '../../../../shared/ipc'
import { countText, projectFiles } from '../files'
import { PageFacts } from './PageFacts'
import { flowFacts, NO_LINK, NO_WAY, readPages, type FlowPage, type PageMap, type Place } from './pages'
import { selectPage } from './selection'

/** The page tab: the selected page, or the whole flow while none is selected. */
export function PagePanel({
  graph,
  briefs,
  selected,
  onSelect,
  onOpenFile,
  onOpenLine,
  onShowFiles
}: {
  graph: Graph
  briefs: BriefSnapshot | null
  /** The id of a page. */
  selected: string | null
  onSelect: (id: string) => void
  onOpenFile: (path: string) => void
  onOpenLine: (path: string, line: number) => void
  onShowFiles: () => void
}): ReactElement {
  const panel = useRef<HTMLDivElement>(null)
  const map = useMemo(() => readPages(graph), [graph])
  const project = useMemo(() => projectFiles(graph), [graph])
  const selection = useMemo(() => (selected === null ? null : selectPage(graph, map, selected)), [graph, map, selected])

  // The panel scrolls in the one around it. Another page begins at its top.
  useEffect(() => {
    if (panel.current?.parentElement) {
      panel.current.parentElement.scrollTop = 0
    }
  }, [selected])

  /** The button that was used goes away with the old content, and the keyboard must not leave the panel with it. */
  const keepFocus = (): void => panel.current?.focus({ preventScroll: true })
  const select = (id: string): void => {
    keepFocus()
    onSelect(id)
  }

  // A change of the project can take away the button with the focus, for example when its link moves to another line.
  // The button is already gone when the effect runs, so the focus is read before the update.
  const hadFocus = panel.current?.contains(document.activeElement) ?? false
  useLayoutEffect(() => {
    if (hadFocus && document.activeElement === document.body) {
      keepFocus()
    }
  })
  return (
    <div
      className="page-panel"
      ref={panel}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && selection) {
          keepFocus()
        }
      }}
    >
      {selection ? (
        <PageFacts
          selection={selection}
          project={project}
          briefs={briefs}
          onSelect={select}
          onOpenFile={onOpenFile}
          onOpenLine={onOpenLine}
        />
      ) : (
        <WholeFlow graph={graph} map={map} onShowPage={select} onOpenLine={onOpenLine} onShowFiles={onShowFiles} />
      )}
    </div>
  )
}

function WholeFlow({
  graph,
  map,
  onShowPage,
  onOpenLine,
  onShowFiles
}: {
  graph: Graph
  map: PageMap
  onShowPage: (id: string) => void
  onOpenLine: (path: string, line: number) => void
  onShowFiles: () => void
}): ReactElement {
  const { apiRoutes, mostClicks, noPage, pageCount, unreadable, withoutLink, withoutWay } = useMemo(
    () => flowFacts(graph, map),
    [graph, map]
  )
  const isComplete = withoutLink.length === 0 && withoutWay.length === 0
  const pageList = (pages: FlowPage[]): ReactElement => (
    <ul>
      {pages.map(({ id, address }) => (
        <li key={id}>
          <button type="button" className="page-panel__link" onClick={() => onShowPage(id)}>
            {address}
          </button>
        </li>
      ))}
    </ul>
  )
  const placeButton = ({ file, line }: Place, address?: string): ReactElement => (
    <li key={`${file}:${line}:${address ?? ''}`}>
      <button type="button" className="page-panel__place" title={`${file}:${line}`} onClick={() => onOpenLine(file, line)}>
        {address === undefined ? null : <span className="page-panel__address">{address}</span>}
        {`${file}:${line}`}
      </button>
    </li>
  )
  return (
    <>
      <section>
        <h3>{countText(pageCount, 'page')}</h3>
        <p>
          {mostClicks === null
            ? 'No links from the start to another page were found.'
            : mostClicks === 0
              ? 'You are sent to every page with a way from the start without a click.'
              : `Every page with a way from the start is within ${countText(mostClicks, 'click')} of it.`}
        </p>
        {apiRoutes > 0 ? (
          <p>
            {`${countText(apiRoutes, 'API route')}. `}
            <button type="button" className="page-panel__link" onClick={onShowFiles}>
              Show in Files
            </button>
          </p>
        ) : null}
      </section>
      <section>
        <h3>How to read it</h3>
        <p>
          A page stands right of the one above it in its address. Without such a page, further right means more clicks. Each
          band is a feature. Dashed lines send you on by themselves. Select a page to see how you get there, and its links to
          other features. Click it again to see the processes that make it work.
        </p>
      </section>
      <section>
        {withoutWay.length > 0 ? (
          <>
            <h3 className="page-panel__open">{NO_WAY}</h3>
            {pageList(withoutWay)}
          </>
        ) : null}
        {withoutLink.length > 0 || isComplete ? (
          <h3 className={isComplete ? undefined : 'page-panel__open'}>{NO_LINK}</h3>
        ) : null}
        {withoutLink.length > 0 ? pageList(withoutLink) : null}
        <p>
          {isComplete
            ? 'A way from the start was found to every page.'
            : 'Something else can still lead there. Lines from these pages are not drawn.'}
        </p>
      </section>
      <section>
        <h3 className={unreadable.length > 0 ? 'page-panel__open' : undefined}>
          {unreadable.length > 0 ? `${countText(unreadable.length, 'link')} could not be read` : 'Links'}
        </h3>
        {unreadable.length > 0 ? <ul>{unreadable.map((place) => placeButton(place))}</ul> : <p>Every link could be read.</p>}
        {noPage.length > 0 ? (
          <>
            <h3 className="page-panel__open">{`${countText(noPage.length, 'link')} to no page`}</h3>
            <ul>{noPage.map((place) => placeButton(place, place.address))}</ul>
          </>
        ) : null}
      </section>
    </>
  )
}
