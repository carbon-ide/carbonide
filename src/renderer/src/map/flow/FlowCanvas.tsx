import {
  Background,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow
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
import { fitPadding, FLOW_OVERVIEW, MAX_ZOOM, MIN_ZOOM, useKeepView } from '../../mapView'
import { folderName } from '../../shell/fileTree'
import { Breadcrumbs } from '../../ui'
import { nextCard, type Direction } from '../board'
import { briefOf, projectFiles } from '../files'
import { FindOnMap, type Found } from '../FindOnMap'
import { ZoomButton } from '../ZoomButton'
import { FlowContext, flowEdgeTypes, flowNodeTypes, type FlowEdge, type FlowNode } from './FlowCards'
import { buildFlow, type FlowBoard, type PageCard } from './layout'
import { readPages } from './pages'
import { pathThrough, type Path } from './path'
import type { CardCode } from './cardText'
import { functionCode } from './functionCode'
import { buildInside, type PartBoard, type PartCard } from './processBoard'
import { codeIndex } from './processes'
import '@xyflow/react/dist/style.css'

/** With more cards than this, only the ones on screen are drawn. */
const MAX_DRAWN = 150
/** How many of the nodes above the open one are in the path with their names. */
const SHOWN_ABOVE = 1
/** The whole map is never shown larger than this. */
const FIT_ZOOM = 1
/** The space around a card that shows its code. */
const CODE_MARGIN = 24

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

type AnyCard = PageCard | PartCard
/** All pages, or the inside of one card. */
type AnyBoard = Omit<FlowBoard, 'cards'> & { cards: AnyCard[] }

const insideBoard = ({ areas, cards, lines }: PartBoard): AnyBoard => ({ areas, cards, lines, headings: [], bars: [] })

function flowNodes({ areas, bars, cards, headings }: AnyBoard): FlowNode[] {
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
    ...cards.map((card): FlowNode =>
      'page' in card
        ? { ...place(card, card.size), type: 'page', data: { card } }
        : { ...place(card, card.size), type: 'part', data: { card } }
    )
  ]
}

/** Lines of the path that is lit up are above the others, and those others step back. */
function flowEdges({ lines }: AnyBoard, path: Path | null): FlowEdge[] {
  const toneOf = (id: string): string => (!path ? '' : path.lines.has(id) ? ' flow-link--lit' : ' flow-link--far')
  return lines.map((line) => ({
    id: line.id,
    type: 'way',
    source: line.from,
    target: line.to,
    className: `flow-link${line.automatic ? ' flow-link--automatic' : ''}${toneOf(line.id)}`,
    data: { line, isFar: path !== null && !path.lines.has(line.id) },
    zIndex: path?.lines.has(line.id) ? 1 : 0,
    markerEnd: {
      type: MarkerType.ArrowClosed,
      color: path?.lines.has(line.id) ? 'var(--color-function)' : 'var(--color-map-wire)',
      width: 14,
      height: 14
    }
  }))
}

export type FlowCanvasProps = {
  snapshot: GraphSnapshot
  briefs: BriefSnapshot | null
  /** False while the files or another tab cover it. */
  visible: boolean
  viewSwitch: ReactNode
  /** The page to go to. A new object goes there again. */
  target: { page: string } | null
  onOpenFile: (path: string) => void
  onOpenLine: (path: string, line: number) => void
  /** The text of a file of the project. Null when it cannot be read. */
  readFile: (path: string) => Promise<string | null>
}

type Goal = { type: 'fit'; focus?: string } | { type: 'card' | 'code'; id: string; focus: boolean }

function FlowCanvasInner({
  snapshot,
  briefs,
  visible,
  viewSwitch,
  target,
  onOpenFile,
  onOpenLine,
  readFile
}: FlowCanvasProps): ReactElement {
  const { fitView, getViewport, getZoom, setCenter, setViewport, zoomIn, zoomOut } = useReactFlow()
  const nodesInitialized = useNodesInitialized()
  const flow = useRef<HTMLDivElement>(null)
  useKeepView(flow)
  const [goal, setGoal] = useState<Goal | null>({ type: 'fit' })
  const [foundId, setFoundId] = useState<string | null>(null)

  const project = useMemo(() => projectFiles(snapshot.graph), [snapshot.graph])
  // A card is as tall as its text. Briefs are read again and again, but only new words may move the cards.
  const words = JSON.stringify(Object.entries(briefs?.briefs ?? {}).flatMap(([id, { line }]) => (line ? [[id, line]] : [])))
  const briefLines = useMemo(() => new Map<string, string>(JSON.parse(words)), [words])
  const pageTexts = JSON.stringify([...project.files.values()].map((file) => [file.path, briefOf(file, briefs).text]))
  const pages = useMemo((): AnyBoard => {
    const texts = new Map<string, string | null>(JSON.parse(pageTexts))
    return buildFlow(readPages(snapshot.graph), ({ file }) => texts.get(file) ?? null)
  }, [pageTexts, snapshot.graph])
  const index = useMemo(() => codeIndex(snapshot.graph), [snapshot.graph])
  /** The cards that were opened, each one inside the one before it. */
  const [opened, setOpened] = useState<string[]>([])
  /** The cards that show their code, each with its function. */
  const [unfolded, setUnfolded] = useState<ReadonlyMap<string, string>>(new Map())
  const [codes, setCodes] = useState<ReadonlyMap<string, CardCode>>(new Map())
  const shownCodes = useMemo(() => new Map([...codes].filter(([id]) => unfolded.has(id))), [codes, unfolded])
  // A new graph has new lines, so the code is read again. The old code stays until then.
  useEffect(() => {
    let isCurrent = true
    for (const [id, codeId] of unfolded) {
      const node = index.nodes.get(codeId)
      const { file, code } = node ?? {}
      if (file && code) {
        void readFile(file)
          .catch(() => null)
          .then((text) => {
            if (isCurrent) {
              const own = text === null ? null : functionCode(file, text, code.line, code.endLine)
              setCodes((all) => new Map(all).set(id, own ?? { firstLine: code.line, parts: null }))
            }
          })
      }
    }
    return () => {
      isCurrent = false
    }
  }, [index, readFile, unfolded])
  // Code that went away takes what was opened inside it along.
  const inside = useMemo(() => {
    const boards = opened.map((id) => buildInside(index, id, { briefs: briefLines, codes: shownCodes }))
    const gone = boards.indexOf(null)
    return (gone < 0 ? boards : boards.slice(0, gone)) as PartBoard[]
  }, [briefLines, index, opened, shownCodes])
  const trail = opened.slice(0, inside.length)
  const openId = trail.at(-1) ?? null
  const openName = inside.at(-1)?.name ?? null
  const board = useMemo(() => {
    const last = inside.at(-1)
    return last ? insideBoard(last) : pages
  }, [inside, pages])
  /** The card that was clicked once. Its path is lit up, and the next click opens it. */
  const [picked, setPicked] = useState<string | null>(null)
  const path = useMemo(
    () => (picked !== null && board.cards.some(({ id }) => id === picked) ? pathThrough(picked, board.lines) : null),
    [board, picked]
  )
  const allNodes = useMemo(() => flowNodes(board), [board])
  const nodes = useMemo(
    () =>
      !path
        ? allNodes
        : allNodes.map((node) =>
            node.type === 'area' || node.type === 'heading' || path.nodes.has(node.id) ? node : { ...node, className: 'flow-far' }
          ),
    [allNodes, path]
  )
  const edges = useMemo(() => flowEdges(board, path), [board, path])
  const fit = useCallback(() => setGoal({ type: 'fit' }), [])

  // When pages or words come or go, the card in the middle stays where it is on screen, and the others move around it.
  const before = useRef({ board, openId })
  useLayoutEffect(() => {
    const last = before.current
    before.current = { board, openId }
    if (last.board === board || last.openId !== openId) {
      return
    }
    const { x, y, zoom } = getViewport()
    const { clientWidth, clientHeight } = flow.current ?? { clientWidth: 0, clientHeight: 0 }
    const middle = { x: (clientWidth / 2 - x) / zoom, y: (clientHeight / 2 - y) / zoom }
    const now = new Map(board.cards.map((card) => [card.id, card.position]))
    const changed = last.board.cards.find((own) =>
      board.cards.some((card) => card.id === own.id && 'code' in card && 'code' in own && (card.code === null) !== (own.code === null))
    )
    const away = ({ position, size }: AnyCard): number =>
      Math.hypot(position.x + size.width / 2 - middle.x, position.y + size.height / 2 - middle.y)
    // A card that opens or closes its code stays below the pointer.
    const [near] = last.board.cards.filter(({ id }) => now.has(id)).sort((a, b) => away(a) - away(b))
    const kept = changed ?? near
    const to = kept && now.get(kept.id)
    if (kept && to && (to.x !== kept.position.x || to.y !== kept.position.y)) {
      void setViewport({ x: x - (to.x - kept.position.x) * zoom, y: y - (to.y - kept.position.y) * zoom, zoom })
    }
  }, [board, getViewport, openId, setViewport])

  const centerCard = useCallback(
    ({ position, size }: AnyCard): void => {
      void setCenter(position.x + size.width / 2, position.y + size.height / 2, {
        zoom: Math.max(0.8, Math.min(1, getZoom()))
      })
    },
    [getZoom, setCenter]
  )

  /** Large enough to read, and from its first line on when it is taller than the map. */
  const showCode = useCallback(
    ({ position, size }: AnyCard): void => {
      const { clientWidth: width, clientHeight: height } = flow.current ?? { clientWidth: 0, clientHeight: 0 }
      const zoom = Math.max(0.7, Math.min(1, (width - 2 * CODE_MARGIN) / size.width))
      const middle = (room: number, own: number, at: number): number => Math.max(CODE_MARGIN, (room - own * zoom) / 2) - at * zoom
      void setViewport({ x: middle(width, size.width, position.x), y: middle(height, size.height, position.y), zoom })
    },
    [setViewport]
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

  useEffect(() => {
    // A map that is covered has no size to fit into, so it waits until it is on screen.
    if (!visible || !nodesInitialized || !goal || nodes.length === 0) {
      return
    }
    let inner = 0
    const outer = window.requestAnimationFrame(() => {
      inner = window.requestAnimationFrame(() => {
        setGoal(null)
        const card = goal.type !== 'fit' ? board.cards.find(({ id }) => id === goal.id) : undefined
        if (goal.type === 'fit') {
          const { clientWidth: width, clientHeight: height } = flow.current ?? { clientWidth: 0, clientHeight: 0 }
          const parts = [...board.areas, ...board.cards].map(({ position, size }) => ({ ...position, ...size }))
          const padding = fitPadding(parts, { width, height }, FIT_ZOOM, FLOW_OVERVIEW, 'left')
          void fitView({ padding, maxZoom: FIT_ZOOM })
          if (goal.focus !== undefined) {
            focusCard(goal.focus)
          }
        } else if (card) {
          if (goal.type === 'code') {
            showCode(card)
          } else {
            centerCard(card)
          }
          if (goal.focus) {
            focusCard(card.id)
          }
        }
      })
    })
    return () => {
      window.cancelAnimationFrame(outer)
      window.cancelAnimationFrame(inner)
    }
  }, [board, centerCard, showCode, fitView, focusCard, goal, nodes.length, nodesInitialized, visible])

  useEffect(() => {
    if (target) {
      setOpened([])
      setPicked(null)
      setFoundId(target.page)
      setGoal({ type: 'card', id: target.page, focus: true })
    }
  }, [target])

  const search = useCallback(
    (query: string): Found[] => {
      const wanted = query.trim().toLowerCase()
      return !wanted
        ? []
        : board.cards
            .map((card) =>
              'page' in card
                ? { id: card.id, label: card.page.address, file: card.page.file }
                : { id: card.id, label: card.part.name, file: card.part.file }
            )
            .filter(({ label, file }) => `${label}\n${file}`.toLowerCase().includes(wanted))
            .map(({ id, label }) => ({ type: 'page', id, label }))
    },
    [board]
  )

  /** A card that was just opened. The map goes to it once its code is there and it has its size. */
  const [waiting, setWaiting] = useState<string | null>(null)
  useEffect(() => {
    if (waiting !== null && board.cards.some((card) => card.id === waiting && 'code' in card && card.code !== null)) {
      setWaiting(null)
      setGoal({ type: 'code', id: waiting, focus: true })
    }
  }, [board, waiting])

  const openInside = (id: string): void => {
    setPicked(null)
    setUnfolded(new Map())
    const at = trail.indexOf(id)
    // A process can lead back to one that is open already.
    setOpened(at < 0 ? [...trail, id] : trail.slice(0, at + 1))
    setFoundId(null)
    setGoal({ type: 'fit', focus: id })
  }
  /** Goes up until so many nodes are open, to the card of the one that was open below. */
  const closeTo = (count: number): void => {
    setPicked(null)
    setUnfolded(new Map())
    const from = trail[count]
    setOpened(trail.slice(0, count))
    setFoundId(null)
    setGoal(from === undefined ? { type: 'fit' } : { type: 'card', id: from, focus: true })
  }
  const fold = (id: string): void => setUnfolded((all) => new Map([...all].filter(([own]) => own !== id)))
  const choose = (card: AnyCard): void => {
    // The path of the card that stands for the whole map is the whole map, and a card without lines has none.
    const isWhole = 'part' in card && card.isOpen
    if (card.id !== picked && !unfolded.has(card.id) && !isWhole && pathThrough(card.id, board.lines)) {
      setPicked(card.id)
      return
    }
    if ('part' in card && card.part.type === 'code' && card.part.codeId !== null) {
      if (unfolded.has(card.id)) {
        fold(card.id)
      } else {
        setCodes((all) => new Map([...all].filter(([id]) => id !== card.id)))
        setUnfolded(new Map(unfolded).set(card.id, card.part.codeId))
        setWaiting(card.id)
        setPicked(null)
      }
      return
    }
    const { file, line } = 'page' in card ? { file: card.page.file, line: null } : card.part
    const opensMap = 'page' in card ? buildInside(index, card.id) !== null : card.part.size !== ''
    if (opensMap) {
      openInside(card.id)
    } else {
      setPicked(null)
      if (line === null) {
        onOpenFile(file)
      } else {
        onOpenLine(file, line)
      }
    }
  }

  /** Moves the view only when the card is not fully on screen. */
  const showCard = (card: AnyCard): void => {
    const { clientWidth, clientHeight } = flow.current ?? { clientWidth: 0, clientHeight: 0 }
    if (clientWidth === 0) {
      return
    }
    const { x, y, zoom } = getViewport()
    const [left, top] = [card.position.x * zoom + x, card.position.y * zoom + y]
    if (
      left < 0 ||
      top < 0 ||
      left + card.size.width * zoom > clientWidth ||
      top + card.size.height * zoom > clientHeight
    ) {
      centerCard(card)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return
    }
    if (event.key === '+' || event.key === '=') {
      void zoomIn()
    } else if (event.key === '-') {
      void zoomOut()
    } else if (event.key === '0') {
      fit()
    } else if (event.key === 'Escape' && (trail.length > 0 || path)) {
      const open = (event.target as HTMLElement).closest('article')?.querySelector<HTMLElement>('[data-card]')?.dataset.card
      if (open !== undefined && unfolded.has(open)) {
        fold(open)
        focusCard(open)
      } else if (path) {
        setPicked(null)
      } else {
        closeTo(trail.length - 1)
      }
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

  const state = useMemo(() => ({ project, briefs, foundId, pickedId: path ? picked : null, onOpenLine }), [briefs, foundId, onOpenLine, path, picked, project])
  return (
    <div className="graph-canvas">
      <div className="graph-canvas__crumbs">
        <Breadcrumbs
          items={[
            // Inside a node the room is for the way back.
            ...(trail.length > 0
              ? []
              : [
                  { id: 'project', label: folderName(snapshot.root) },
                  { id: 'app', label: 'app' }
                ]),
            { id: 'pages', label: 'pages', ...(trail.length > 0 ? { onSelect: () => closeTo(0) } : {}) },
            ...trail
              .map((id, at) => ({
                id,
                // Only the last ones have their name, and the one before those leads to the rest.
                label: at === trail.length - 1 - SHOWN_ABOVE - 1 ? '…' : inside[at]!.name,
                onSelect: () => closeTo(at + 1)
              }))
              .slice(-SHOWN_ABOVE - 2)
          ]}
        />
        {viewSwitch}
        <FindOnMap
          // A search is about the map that it began on.
          key={openId}
          search={search}
          placeholder={openId === null ? 'Find a page' : 'Find a part'}
          onFind={({ id }) => {
            setFoundId(id)
            setGoal({ type: 'card', id, focus: false })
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
      <div className="graph-canvas__flow" ref={flow} role="group" aria-label={openName === null ? 'Pages' : `Inside ${openName}`} onKeyDown={onKeyDown}>
        <FlowContext.Provider value={state}>
          <ReactFlow<FlowNode, FlowEdge>
            // The files are a map in the same window, and the arrows of both would have the same ids.
            id="pages-flow"
            nodes={nodes}
            edges={edges}
            nodeTypes={flowNodeTypes}
            edgeTypes={flowEdgeTypes}
            onNodeClick={(event, node) => {
              if ((event.target as Element).closest('[data-code]')) {
                return
              }
              // Enter and Space on the head of a card arrive here as a click too.
              if (node.type === 'page' || node.type === 'part') {
                choose(node.data.card)
              }
            }}
            onPaneClick={() => setPicked(null)}
            // The second click of two opens a card, so it must not also zoom.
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
              ariaLabel={openName === null ? 'Overview of the pages' : `Overview of ${openName}`}
              position="bottom-left"
              pannable
              zoomable
              style={FLOW_OVERVIEW}
              nodeBorderRadius={10}
              nodeClassName={({ type }) => (type === 'page' || type === 'part' ? 'map-overview__card' : 'map-overview__label')}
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
