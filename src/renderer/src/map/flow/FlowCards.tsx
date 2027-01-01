import { BaseEdge, EdgeLabelRenderer, Handle, Position, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react'
import { createContext, memo, useContext, type ReactElement, type ReactNode } from 'react'
import type { BriefSnapshot } from '../../../../shared/ipc'
import { Button } from '../../ui'
import { CodeIcon, TableIcon } from '../../ui/icons/Icon'
import { briefOf, type ProjectFiles } from '../files'
import { Code, OWN_CONTROL } from '../MapCards'
import type { CardCode, CardText } from './cardText'
import type { PageCard } from './layout'
import { pageName, type FlowPage } from './pages'
import { partLabel, type PartCard } from './processBoard'
import type { RoutedLine } from './routes'

/** What the cards read that does not change their size. */
export const FlowContext = createContext<{
  project: ProjectFiles
  briefs: BriefSnapshot | null
  foundId: string | null
  lit: Lit | null
  onOpenPageFile: (page: FlowPage) => void
  onOpenLine: (path: string, line: number) => void
} | null>(null)

/** What lights up for a card that was clicked once: the ids of cards, bars and lines. */
export type Lit = {
  id: string
  way: ReadonlySet<string>
  wayLines: ReadonlySet<string>
  near: ReadonlySet<string>
  nearLines: ReadonlySet<string>
}
type CardPart = 'selected' | 'way' | 'dim' | null

/** How a card or a bar looks while something is lit up. One that is only near looks as always. */
export function partOf(id: string, lit: Lit | null): CardPart {
  if (!lit) {
    return null
  }
  return id === lit.id ? 'selected' : lit.way.has(id) ? 'way' : lit.near.has(id) ? null : 'dim'
}

const classes = (...names: Array<string | false | null>): string => names.filter(Boolean).join(' ')

export type PageFlowNode = Node<{ card: PageCard }, 'page'>
export type PartFlowNode = Node<{ card: PartCard }, 'part'>
export type AreaFlowNode = Node<{ label: string }, 'area'>
export type HeadingFlowNode = Node<{ text: string }, 'heading'>
export type BarFlowNode = Node<{ name: string }, 'bar'>
export type FlowNode = PageFlowNode | PartFlowNode | AreaFlowNode | HeadingFlowNode | BarFlowNode
/** `way` is a part of the way to the selected page, `near` another line that lights up with a card, and `dim` all the others. */
export type LinePart = 'way' | 'near' | 'dim' | null
export type FlowEdge = Edge<{ line: RoutedLine; part: LinePart }, 'way'>

/** The map measures a card when it is drawn, and then only draws lines to the handles that it finds inside. */
function Handles(): ReactElement {
  return (
    <>
      <Handle type="source" position={Position.Right} className="map-card__handle" />
      <Handle type="target" position={Position.Left} className="map-card__handle" />
    </>
  )
}

type FlowCardProps = {
  id: string
  lines: CardText
  isFound: boolean
  part: CardPart
  title: string
  label: string
  isOld: boolean
  type?: PartCard['part']['type']
  code?: ReactElement | null
  isPage?: boolean
  children?: ReactNode
}

/** The lines are broken by the layout, which made the card as tall as they are. */
function FlowCard(props: FlowCardProps): ReactElement {
  const { id, lines, isFound, part, title, label, isOld, type = 'brief', code = null, isPage = false, children } = props
  const isSelected = part === 'selected'
  return (
    <article className={classes('map-card', `flow-card flow-card--${type}`, isFound && 'map-card--found', part && `page-card--${part}`)}>
      <button
        type="button"
        className="map-card__head flow-card__head"
        data-card={id}
        title={isSelected ? `${title}\nClick again to open` : title}
        aria-label={label}
        aria-pressed={isPage ? isSelected : undefined}
        aria-description={isSelected && !isPage ? 'Its path is shown. Press Enter again to open.' : undefined}
        aria-expanded={type === 'code' ? code !== null : undefined}
        aria-keyshortcuts={`ArrowUp ArrowDown ArrowLeft ArrowRight${isPage ? ' Space Enter' : ''}`}
      >
        <span className="map-card__name">{lines.name.join('\n')}</span>
        {type === 'code' ? <CodeIcon size={12} className="flow-card__icon" /> : null}
        {type === 'model' ? <TableIcon size={12} className="flow-card__icon" /> : null}
      </button>
      <div className="flow-card__body">
        {lines.text.length > 0 ? (
          <p className="flow-card__text" title={isOld ? 'Brief out of date' : undefined}>
            {lines.text.join('\n')}
          </p>
        ) : null}
        {lines.rows.length > 0 ? (
          <ul className="flow-card__rows">
            {lines.rows.map(({ name, type: of }, index) => (
              <li key={index}>
                <span>{name}</span>
                <span className="flow-card__type">{of}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {lines.foot.length > 0 ? <p className="flow-card__text">{lines.foot.join('\n')}</p> : null}
      </div>
      {code}
      {children}
      <Handles />
    </article>
  )
}

/** A click in here is not a click on the card, so the user can select the code. */
function CodeBlock({ code, name, onOpen }: { code: CardCode; name: string; onOpen: () => void }): ReactElement {
  const { firstLine, parts } = code
  return (
    <div className="flow-card__code nodrag nopan" data-code>
      {parts ? (
        // The keyboard can scroll only what it can reach.
        <div className="flow-card__lines nowheel" role="group" aria-label={`Code of ${name}`} tabIndex={0}>
          {parts.map((line, index) => (
            <div key={index} className="flow-card__line">
              <span className="flow-card__number" style={{ width: `${String(firstLine + parts.length).length}ch` }} aria-hidden>
                {firstLine + index}
              </span>
              <code>
                <Code parts={line} />
              </code>
            </div>
          ))}
        </div>
      ) : (
        <p className="flow-card__text flow-card__failed">{'The code could not be\nread.'}</p>
      )}
      <div className="flow-card__actions">
        <Button size="small" kind="ghost" onClick={onOpen}>
          Open file
        </Button>
      </div>
    </div>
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
  const isSelected = partOf(card.id, state.lit) === 'selected'
  return (
    <FlowCard
      id={card.id}
      lines={card.lines}
      isFound={state.foundId === card.id}
      part={partOf(card.id, state.lit)}
      title={[page.address, ...card.notes].join('\n')}
      label={pageName(page, text ?? '', [...(isOld ? ['Brief out of date'] : []), ...card.notes])}
      isOld={isOld}
      isPage
    >
      {isSelected ? (
        <button
          type="button"
          className="page-card__open"
          aria-label={`Open file of ${page.address}`}
          title={page.file}
          {...{ [OWN_CONTROL]: '' }}
          onClick={() => state.onOpenPageFile(page)}
        >
          Open file
        </button>
      ) : null}
    </FlowCard>
  )
})

const PartView = memo(function PartView({ data }: NodeProps<PartFlowNode>): ReactElement {
  const state = useContext(FlowContext)
  if (!state) {
    throw new Error('A part must be on the map.')
  }
  const { code, id, lines, part } = data.card
  const brief = part.briefId === null ? undefined : state.briefs?.briefs[part.briefId]
  const isOld = Boolean(brief?.line) && brief?.status === 'stale' && state.briefs?.marks.includes(part.briefId!) === true
  return (
    <FlowCard
      id={id}
      lines={lines}
      isFound={state.foundId === id}
      part={partOf(id, state.lit)}
      title={`${part.name}\n${part.line === null ? part.file : `${part.file}:${part.line}`}`}
      label={partLabel(part, isOld)}
      isOld={isOld}
      type={part.type}
      code={code && <CodeBlock code={code} name={part.name} onOpen={() => state.onOpenLine(part.file, part.line ?? 1)} />}
    />
  )
})

const AreaView = memo(function AreaView({ data }: NodeProps<AreaFlowNode>): ReactElement {
  return (
    <div className="flow-area">
      <p className="flow-area__label">{data.label}</p>
      <Handles />
    </div>
  )
})

const HeadingView = memo(function HeadingView({ data }: NodeProps<HeadingFlowNode>): ReactElement {
  return <p className="map-label flow-heading">{data.text}</p>
})

const BarView = memo(function BarView({ id, data }: NodeProps<BarFlowNode>): ReactElement {
  const part = partOf(id, useContext(FlowContext)?.lit ?? null)
  return (
    <div className={classes('flow-bar', part && `flow-bar--${part}`)} title={data.name}>
      <span>{data.name}</span>
      <Handles />
    </div>
  )
})

export const flowNodeTypes = { page: PageView, part: PartView, area: AreaView, heading: HeadingView, bar: BarView }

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
