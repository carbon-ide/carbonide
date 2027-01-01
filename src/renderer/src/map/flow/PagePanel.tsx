import { useMemo, type ReactElement } from 'react'
import type { Graph } from '../../../../shared/graph'
import { countText } from '../files'
import { flowFacts, NO_LINK, NO_WAY, readPages, type FlowPage, type Place } from './pages'

/** What the page tab says while no page is selected. */
export function PagePanel({
  graph,
  onShowPage,
  onOpenLine,
  onShowFiles
}: {
  graph: Graph
  onShowPage: (id: string) => void
  onOpenLine: (path: string, line: number) => void
  onShowFiles: () => void
}): ReactElement {
  const map = useMemo(() => readPages(graph), [graph])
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
    <div className="page-panel">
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
          Further right means more clicks. Each band is a feature. Dashed lines send you on by themselves. Links between
          features show only when a page is selected, which is not possible yet. Click a page to see the processes that make it work.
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
    </div>
  )
}
