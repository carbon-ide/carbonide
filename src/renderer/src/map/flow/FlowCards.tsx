import { BaseEdge, EdgeLabelRenderer, Handle, Position, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react'
import { createContext, memo, useContext, type ReactElement } from 'react'
import type { BriefSnapshot } from '../../../../shared/ipc'
import { briefOf, type ProjectFiles } from '../files'
import type { PageCard } from './layout'
import { pageName, shortAddress } from './pages'
import type { RoutedLine } from './routes'

/** What the cards read. It is not part of the nodes, so a new brief moves nothing. */
export const FlowContext = createContext<{
  project: ProjectFiles
  briefs: BriefSnapshot | null
  foundId: string | null
} | null>(null)

export type PageFlowNode = Node<{ card: PageCard }, 'page'>
export type AreaFlowNode = Node<{ label: string }, 'area'>
export type HeadingFlowNode = Node<{ text: string }, 'heading'>
export type BarFlowNode = Node<{ name: string }, 'bar'>
export type FlowNode = PageFlowNode | AreaFlowNode | HeadingFlowNode | BarFlowNode
export type FlowEdge = Edge<{ line: RoutedLine }, 'way'>

/** What fits on a card in the font of the heads, where every letter has one width. */
const ADDRESS_ROOM = 23

/** The map measures a card when it is drawn, and then only draws lines to the handles that it finds inside. */
function Handles(): ReactElement {
  return (
    <>
      <Handle type="source" position={Position.Right} className="map-card__handle" />
      <Handle type="target" position={Position.Left} className="map-card__handle" />
    </>
  )
}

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
  return (
    <article className={state.foundId === card.id ? 'map-card map-card--found' : 'map-card'}>
      <button
        type="button"
        className="map-card__head page-card__head"
        data-card={card.id}
        title={[page.address, ...card.notes].join('\n')}
        aria-label={pageName(page, text ?? '', [...(isOld ? ['Brief out of date'] : []), ...card.notes])}
        aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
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
      <Handles />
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

const BarView = memo(function BarView({ data }: NodeProps<BarFlowNode>): ReactElement {
  return (
    <div className="flow-bar" title={data.name}>
      <span>{data.name}</span>
      <Handles />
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
      {label ? (
        <EdgeLabelRenderer>
          <span
            className="flow-link__label nopan"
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
