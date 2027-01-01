import { BaseEdge, EdgeLabelRenderer, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react'
import { createContext, memo, useContext, type ReactElement } from 'react'
import type { BriefSnapshot } from '../../../../shared/ipc'
import { briefOf, type ProjectFiles } from '../files'
import { OWN_CONTROL } from '../MapCards'
import type { PageCard } from './layout'
import { pageName, shortAddress, type FlowPage } from './pages'
import type { RoutedLine } from './routes'
import type { Selection } from './selection'

/** What the cards read. It is not part of the nodes, so a new brief moves nothing. */
export const FlowContext = createContext<{
  project: ProjectFiles
  briefs: BriefSnapshot | null
  foundId: string | null
  selection: Selection | null
  onOpen: (page: FlowPage) => void
} | null>(null)

/** How a card or a bar looks while a page is selected. One that only is linked to the page looks as always. */
export function partOf(id: string, selection: Selection | null): 'selected' | 'way' | 'dim' | null {
  if (!selection) {
    return null
  }
  return id === selection.page.id ? 'selected' : selection.way.has(id) ? 'way' : selection.near.has(id) ? null : 'dim'
}

const classes = (...names: Array<string | false | null>): string => names.filter(Boolean).join(' ')

export type PageFlowNode = Node<{ card: PageCard }, 'page'>
export type AreaFlowNode = Node<{ label: string }, 'area'>
export type HeadingFlowNode = Node<{ text: string }, 'heading'>
export type BarFlowNode = Node<{ name: string }, 'bar'>
export type FlowNode = PageFlowNode | AreaFlowNode | HeadingFlowNode | BarFlowNode
/** `way` is a part of the way to the selected page, `near` another link from or to it, and `dim` all the others. */
export type LinePart = 'way' | 'near' | 'dim' | null
export type FlowEdge = Edge<{ line: RoutedLine; part: LinePart }, 'way'>

/** What fits on a card in the font of the heads, where every letter has one width. */
const ADDRESS_ROOM = 23

const PageView = memo(function PageView({ data }: NodeProps<PageFlowNode>): ReactElement {
  const state = useContext(FlowContext)
  if (!state) {
    throw new Error('A page must be on the map.')
  }
  const { card } = data
  const { page } = card
  const file = state.project.files.get(page.file)
  const { text, mark } = file ? briefOf(file, state.briefs) : { text: null, mark: null }
  const isOld = mark === 'stale'
  const extras = page.extras.length > 0 ? `+ ${page.extras.join(', ')}` : ''
  const part = partOf(card.id, state.selection)
  const isSelected = part === 'selected'
  return (
    <article className={classes('map-card', state.foundId === card.id && 'map-card--found', part && `page-card--${part}`)}>
      <button
        type="button"
        className="map-card__head page-card__head"
        data-card={card.id}
        title={page.address}
        aria-pressed={isSelected}
        aria-label={pageName(page, text ?? '', [...(isOld ? ['Brief out of date'] : []), ...card.notes])}
        aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight Space Enter"
      >
        <span className="map-card__name">{shortAddress(page.address, ADDRESS_ROOM)}</span>
      </button>
      <div className="page-card__body">
        <p className="page-card__line" title={isOld ? `Brief out of date: ${text}` : (text ?? undefined)}>
          {text}
        </p>
        <p className="page-card__line" title={extras || undefined}>
          {extras}
        </p>
      </div>
      {isSelected ? (
        <button
          type="button"
          className="page-card__open"
          aria-label={`Open ${page.address}`}
          title={page.file}
          {...{ [OWN_CONTROL]: '' }}
          onClick={() => state.onOpen(page)}
        >
          Open
        </button>
      ) : null}
    </article>
  )
})

const AreaView = memo(function AreaView({ data }: NodeProps<AreaFlowNode>): ReactElement {
  return (
    <div className="flow-area">
      <p className="flow-area__label">{data.label}</p>
    </div>
  )
})

const HeadingView = memo(function HeadingView({ data }: NodeProps<HeadingFlowNode>): ReactElement {
  return <p className="map-label flow-heading">{data.text}</p>
})

const BarView = memo(function BarView({ id, data }: NodeProps<BarFlowNode>): ReactElement {
  const part = partOf(id, useContext(FlowContext)?.selection ?? null)
  return (
    <div className={classes('flow-bar', part && `flow-bar--${part}`)} title={data.name}>
      <span>{data.name}</span>
    </div>
  )
})

export const flowNodeTypes = { page: PageView, area: AreaView, heading: HeadingView, bar: BarView }

/** The layout knows the whole way, so the ends that the map works out itself are not used. */
const WayView = memo(function WayView({ data, markerEnd }: EdgeProps<FlowEdge>): ReactElement | null {
  if (!data) {
    return null
  }
  const { label, points } = data.line
  return (
    <>
      <BaseEdge path={`M${points.map(({ x, y }) => `${x},${y}`).join(' L')}`} {...(markerEnd ? { markerEnd } : {})} />
      {/* The words of a dim line would cover the lines that lit up. */}
      {label && data.part !== 'dim' ? (
        <EdgeLabelRenderer>
          <span
            className={classes('flow-link__label', data.part && 'flow-link__label--lit', 'nopan')}
            title={label.full === label.text ? undefined : label.full}
            style={{
              width: label.width,
              transform: `translate(-50%, -50%) translate(${label.position.x}px, ${label.position.y}px)`
            }}
          >
            {label.text}
          </span>
        </EdgeLabelRenderer>
      ) : null}
    </>
  )
})

export const flowEdgeTypes = { way: WayView }
