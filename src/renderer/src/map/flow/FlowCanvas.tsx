import {
  Background,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
  type NodeMouseHandler
} from '@xyflow/react'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode
} from 'react'
import type { BriefSnapshot, GraphSnapshot } from '../../../../shared/ipc'
import { fitPadding, FLOW_OVERVIEW, isUnderOverview, MAX_ZOOM, MIN_ZOOM, useKeepView } from '../../mapView'
import { folderName } from '../../shell/fileTree'
import { Breadcrumbs } from '../../ui'
import { OWN_ESCAPE } from '../../ui/overlay'
import { nextCard, type Direction } from '../board'
import { projectFiles } from '../files'
import { FindOnMap, type Found } from '../FindOnMap'
import { OWN_CONTROL } from '../MapCards'
import { ZoomButton } from '../ZoomButton'
import { FlowContext, flowEdgeTypes, flowNodeTypes, partOf, type FlowEdge, type FlowNode, type LinePart } from './FlowCards'
import { buildFlow, type FlowBoard, type PageCard } from './layout'
import { readPages, type FlowPage } from './pages'
import type { RoutedLine } from './routes'
import { selectedText, selectPage, type Selection } from './selection'
import '@xyflow/react/dist/style.css'

/** With more cards than this, only the ones on screen are drawn. */
const MAX_DRAWN = 150
/** The whole map is never shown larger than this. */
const FIT_ZOOM = 1

const DIRECTIONS: Record<string, Direction> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down'
}

const SIDES = [
  { type: 'source' as const, position: Position.Right },
  { type: 'target' as const, position: Position.Left }
]

function flowNodes({ areas, bars, cards, headings }: FlowBoard): FlowNode[] {
  const fixed = { draggable: false, selectable: false }
  const place = <T extends { id: string; position: { x: number; y: number } }>(
    { id, position }: T,
    { width, height }: { width: number; height: number }
  ) => ({
    ...fixed,
    id,
    position,
    width,
    height,
    measured: { width, height },
    // Known before a card is drawn, so lines also reach cards that are not on screen.
    handles: SIDES.map((side) => ({ ...side, x: width / 2, y: height / 2, width: 1, height: 1 }))
  })
  return [
    ...areas.map((area): FlowNode => ({
      ...place(area, area.size),
      type: 'area',
      // Below the lines, which go into it.
      zIndex: -1,
      style: { pointerEvents: 'none' },
      data: { label: area.label }
    })),
    ...headings.map((heading): FlowNode => ({
      ...place(heading, { width: 200, height: 20 }),
      type: 'heading',
      data: { text: heading.text }
    })),
    ...bars.map((bar): FlowNode => ({ ...place(bar, bar.size), type: 'bar', data: { name: bar.name } })),
    ...cards.map((card): FlowNode => ({ ...place(card, card.size), type: 'page', data: { card } }))
  ]
}

/** With a selected page, the lines on the way to it are last, because the last line is on top. */
function flowEdges(lines: RoutedLine[], selection: Selection | null): FlowEdge[] {
  const partOfLine = ({ id, from, to }: RoutedLine): LinePart => {
    if (!selection) return null
    if (selection.wayLines.has(id)) return 'way'
    return from === selection.page.id || to === selection.page.id ? 'near' : 'dim'
  }
  const order: LinePart[] = [null, 'dim', 'near', 'way']
  return lines
    .map((line) => ({ line, part: partOfLine(line) }))
    .sort((a, b) => order.indexOf(a.part) - order.indexOf(b.part))
    .map(({ line, part }) => {
      const isLit = part === 'way' || part === 'near'
      // An arrow grows with the width of its line.
      const size = part === 'way' ? 8 : 14
      return {
        id: line.id,
        type: 'way',
        source: line.from,
        target: line.to,
        className: ['flow-link', line.automatic && 'flow-link--automatic', part && `flow-link--${part}`].filter(Boolean).join(' '),
        data: { line, part },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: isLit ? 'var(--color-function)' : 'var(--color-map-wire)',
          width: size,
          height: size
        }
      }
    })
}

export type FlowCanvasProps = {
  snapshot: GraphSnapshot
  briefs: BriefSnapshot | null
  /** False while the files or another tab cover it. */
  visible: boolean
  viewSwitch: ReactNode
  /** The page that was selected somewhere else, which takes the keyboard. A new object goes there again. */
  target: { page: string } | null
  /** The id of a page. */
  selected: string | null
  onSelect: (page: string | null) => void
  onOpenFile: (path: string) => void
}

/** `show` moves the view only when a part of the card cannot be seen. */
type Goal = { type: 'fit' } | { type: 'card' | 'show'; id: string }

function FlowCanvasInner({
  snapshot,
  briefs,
  visible,
  viewSwitch,
  target,
  selected,
  onSelect,
  onOpenFile
}: FlowCanvasProps): ReactElement {
  const { fitView, getViewport, getZoom, setCenter, setViewport, zoomIn, zoomOut } = useReactFlow()
  const nodesInitialized = useNodesInitialized()
  const canvas = useRef<HTMLDivElement>(null)
  const flow = useRef<HTMLDivElement>(null)
  useKeepView(flow)
  const [goal, setGoal] = useState<Goal | null>({ type: 'fit' })
  const [foundId, setFoundId] = useState<string | null>(null)

  const map = useMemo(() => readPages(snapshot.graph), [snapshot.graph])
  const board = useMemo(() => buildFlow(map), [map])
  const project = useMemo(() => projectFiles(snapshot.graph), [snapshot.graph])
  const selection = useMemo(
    () => (selected === null ? null : selectPage(snapshot.graph, map, selected)),
    [map, selected, snapshot.graph]
  )
  const nodes = useMemo(() => flowNodes(board), [board])
  const edges = useMemo(() => {
    const extra = selection ? buildFlow(map, selection.lines).extra : []
    return flowEdges([...board.lines, ...extra], selection)
  }, [board, map, selection])
  const overviewClass = useCallback(
    ({ id, type }: FlowNode): string => {
      const part = partOf(id, selection)
      return type !== 'page'
        ? 'map-overview__label'
        : part === 'selected' || part === 'way'
          ? `map-overview__card map-overview__card--${part}`
          : 'map-overview__card'
    },
    [selection]
  )
  const wasSelected = useRef(false)
  useEffect(() => {
    wasSelected.current ||= selection !== null
  }, [selection])
  const fit = useCallback(() => setGoal({ type: 'fit' }), [])

  // When pages come or go, the card in the middle stays where it is on screen, and the others move around it.
  const before = useRef(board)
  useLayoutEffect(() => {
    const last = before.current
    before.current = board
    if (last === board) {
      return
    }
    const { x, y, zoom } = getViewport()
    const { clientWidth, clientHeight } = flow.current ?? { clientWidth: 0, clientHeight: 0 }
    const middle = { x: (clientWidth / 2 - x) / zoom, y: (clientHeight / 2 - y) / zoom }
    const now = new Map(board.cards.map((card) => [card.id, card.position]))
    const away = ({ position, size }: PageCard): number =>
      Math.hypot(position.x + size.width / 2 - middle.x, position.y + size.height / 2 - middle.y)
    const [kept] = last.cards.filter(({ id }) => now.has(id)).sort((a, b) => away(a) - away(b))
    const to = kept && now.get(kept.id)
    if (kept && to && (to.x !== kept.position.x || to.y !== kept.position.y)) {
      void setViewport({ x: x - (to.x - kept.position.x) * zoom, y: y - (to.y - kept.position.y) * zoom, zoom })
    }
  }, [board, getViewport, setViewport])

  const centerCard = useCallback(
    ({ position, size }: PageCard): void => {
      void setCenter(position.x + size.width / 2, position.y + size.height / 2, {
        zoom: Math.max(0.8, Math.min(1, getZoom()))
      })
    },
    [getZoom, setCenter]
  )

  const focusRetry = useRef(0)
  /** A card that was off screen is drawn a moment after the view moved to it. Only the newest call gets the focus. */
  const focusCard = useCallback((id: string): void => {
    cancelAnimationFrame(focusRetry.current)
    const attempt = (left: number): void => {
      const heads = flow.current?.querySelectorAll<HTMLElement>('[data-card]') ?? []
      const head = [...heads].find(({ dataset }) => dataset.card === id)
      if (head) {
        head.focus({ preventScroll: true })
      } else if (left > 0) {
        focusRetry.current = requestAnimationFrame(() => attempt(left - 1))
      }
    }
    attempt(20)
  }, [])

  /** Moves the view only when the card is not fully on screen, or when the overview covers it. */
  const showCard = useCallback(
    (card: PageCard): void => {
      const { clientWidth, clientHeight } = flow.current ?? { clientWidth: 0, clientHeight: 0 }
      if (clientWidth === 0) {
        return
      }
      const view = getViewport()
      const { x, y, zoom } = view
      const size = { width: clientWidth, height: clientHeight }
      const [left, top] = [card.position.x * zoom + x, card.position.y * zoom + y]
      if (
        left < 0 ||
        top < 0 ||
        left + card.size.width * zoom > clientWidth ||
        top + card.size.height * zoom > clientHeight ||
        isUnderOverview({ ...card.position, ...card.size }, view, size, FLOW_OVERVIEW, 'left')
      ) {
        centerCard(card)
      }
    },
    [centerCard, getViewport]
  )

  useEffect(() => {
    // A map that is covered has no size to fit into, so it waits until it is on screen.
    if (!visible || !nodesInitialized || !goal || nodes.length === 0) {
      return
    }
    let inner = 0
    const outer = window.requestAnimationFrame(() => {
      inner = window.requestAnimationFrame(() => {
        setGoal(null)
        const card = goal.type === 'fit' ? undefined : board.cards.find(({ id }) => id === goal.id)
        if (goal.type === 'fit') {
          const { clientWidth: width, clientHeight: height } = flow.current ?? { clientWidth: 0, clientHeight: 0 }
          const parts = [...board.areas, ...board.cards].map(({ position, size }) => ({ ...position, ...size }))
          const padding = fitPadding(parts, { width, height }, FIT_ZOOM, FLOW_OVERVIEW, 'left')
          void fitView({ padding, maxZoom: FIT_ZOOM })
        } else if (card && goal.type === 'show') {
          showCard(card)
          focusCard(card.id)
        } else if (card) {
          centerCard(card)
        }
      })
    })
    return () => {
      window.cancelAnimationFrame(outer)
      window.cancelAnimationFrame(inner)
    }
  }, [board, centerCard, fitView, focusCard, goal, nodes.length, nodesInitialized, showCard, visible])

  useEffect(() => {
    if (target) {
      setGoal({ type: 'show', id: target.page })
    }
  }, [target])

  const search = useCallback(
    (query: string): Found[] => {
      const wanted = query.trim().toLowerCase()
      return !wanted
        ? []
        : board.cards
            .filter(({ page }) => `${page.address}\n${page.file}`.toLowerCase().includes(wanted))
            .map(({ id, page }) => ({ type: 'page', id, label: page.address }))
    },
    [board]
  )

  const openPage = useCallback(({ file }: FlowPage): void => onOpenFile(file), [onOpenFile])
  const isOwnControl = ({ target }: { target: EventTarget }): boolean =>
    (target as Element).closest(`[${OWN_CONTROL}]`) !== null

  const onNodeClick: NodeMouseHandler<FlowNode> = (event, node) => {
    // Space on the head of a card arrives here as a click too. The second click of two finds the page selected already.
    if (node.type === 'page' && !isOwnControl(event)) {
      onSelect(node.id)
      focusCard(node.id)
      // A card under the pointer stays there, or the second click would miss it.
      if (event.detail === 0) {
        showCard(node.data.card)
      }
    } else if (node.type === 'heading') {
      onSelect(null)
    }
  }

  const clearSelection = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape' || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
      return
    }
    event.preventDefault()
    // The Open button goes away with the selection, and the keyboard must not leave the map with it.
    if (selected !== null && isOwnControl(event)) {
      focusCard(selected)
    }
    onSelect(null)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return
    }
    if (event.key === 'Enter') {
      const card = board.cards.find(({ id }) => id === (event.target as HTMLElement).dataset.card)
      if (!card) {
        return
      }
      // Without this, Enter would also be a click, which only selects.
      if (!event.repeat) {
        openPage(card.page)
      }
    } else if (event.key === '+' || event.key === '=') {
      void zoomIn()
    } else if (event.key === '-') {
      void zoomOut()
    } else if (event.key === '0') {
      fit()
    } else {
      const direction = DIRECTIONS[event.key]
      const id = (event.target as HTMLElement).dataset.card
      // Shift moves a card in the files. Here a card has its place for a reason.
      if (!direction || id === undefined || event.shiftKey) {
        return
      }
      const next = nextCard(board.cards, id, direction)
      const card = board.cards.find((entry) => entry.id === next)
      if (card) {
        showCard(card)
        focusCard(card.id)
      }
    }
    event.preventDefault()
  }

  const state = useMemo(
    () => ({ project, briefs, foundId, selection, onOpen: openPage }),
    [briefs, foundId, openPage, project, selection]
  )
  return (
    <div className="graph-canvas" ref={canvas} tabIndex={-1} {...OWN_ESCAPE} onKeyDown={clearSelection}>
      <p className="ui-visually-hidden" role="status" aria-label="Selected page">
        {selection ? selectedText(selection) : wasSelected.current ? 'No page is selected.' : ''}
      </p>
      <div className="graph-canvas__crumbs">
        <Breadcrumbs
          items={[
            { id: 'project', label: folderName(snapshot.root) },
            { id: 'app', label: 'app' },
            { id: 'pages', label: 'pages' }
          ]}
        />
        {viewSwitch}
        <FindOnMap
          search={search}
          placeholder="Find a page"
          onFind={({ id }) => {
            setFoundId(id)
            setGoal({ type: 'card', id })
          }}
          onClose={(focus) => {
            if (focus && foundId !== null) {
              focusCard(foundId)
            }
            setFoundId(null)
          }}
        />
        <ZoomButton onFit={fit} />
      </div>
      <div className="graph-canvas__flow" ref={flow} role="group" aria-label="Pages" onKeyDown={onKeyDown}>
        <FlowContext.Provider value={state}>
          <ReactFlow<FlowNode, FlowEdge>
            // The files are a map in the same window, and the arrows of both would have the same ids.
            id="pages-flow"
            nodes={nodes}
            edges={edges}
            nodeTypes={flowNodeTypes}
            edgeTypes={flowEdgeTypes}
            onNodeClick={onNodeClick}
            onNodeDoubleClick={(event, node) => {
              if (node.type === 'page' && !isOwnControl(event)) {
                openPage(node.data.card.page)
              }
            }}
            onPaneClick={() => {
              canvas.current?.focus({ preventScroll: true })
              onSelect(null)
            }}
            // Two clicks open a page, and must not zoom the map under it.
            zoomOnDoubleClick={false}
            minZoom={MIN_ZOOM}
            maxZoom={MAX_ZOOM}
            proOptions={{ hideAttribution: true }}
            onlyRenderVisibleElements={nodes.length > MAX_DRAWN}
            nodesConnectable={false}
            nodesDraggable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            disableKeyboardA11y
          >
            <Background id="pages-flow" gap={20} size={1} />
            <MiniMap<FlowNode>
              ariaLabel="Overview of the pages"
              position="bottom-left"
              pannable
              zoomable
              style={FLOW_OVERVIEW}
              nodeBorderRadius={10}
              nodeClassName={overviewClass}
            />
          </ReactFlow>
        </FlowContext.Provider>
      </div>
    </div>
  )
}

/** Drawn again only for new props, because the window around it changes with every word of a reply. */
export const FlowCanvas = memo(function FlowCanvas(props: FlowCanvasProps): ReactElement {
  return (
    <ReactFlowProvider>
      <FlowCanvasInner {...props} />
    </ReactFlowProvider>
  )
})
