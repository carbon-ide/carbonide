import {
  Background,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
  type NodeChangeset,
  type NodeMouseHandler,
  type OnNodeDrag
} from '@xyflow/react'
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode
} from 'react'
import { MAX_REQUEST_FILES, allBriefsWait, briefRequest, type BriefRequest } from '../../shared/brief-request'
import type { NodeBrief } from '../../shared/briefs'
import type { BriefSnapshot, GraphSnapshot, LayoutFile, LayoutPositions } from '../../shared/ipc'
import type { WorkspaceApi } from '../../shared/workspace'
import { boardBriefs } from './briefScope'
import {
  buildBoard,
  nextCard,
  shownPaths,
  type Board,
  type Card,
  type Direction,
  type FolderCard,
  type MapFilter
} from './map/board'
import { diffKey, useFileDiffs } from './map/fileDiffs'
import { ownBrief, projectFiles, withChanged } from './map/files'
import { FindOnMap, findOnMap, type Found } from './map/FindOnMap'
import { foldersIn, isInScope, placeOfFiles, scopeId, scopeOfFile, scopeTrail, WHOLE_PROJECT, type Scope } from './map/folders'
import { MapContext, nodeTypes, openHeight, OWN_CONTROL, type MapNode, type MapState } from './map/MapCards'
import { countShifts, edgeTypes, linkRoutes, linkSides, type LinkFlowEdge } from './map/MapLinks'
import { ZoomButton } from './map/ZoomButton'
import { fitPadding, MAX_ZOOM, MIN_ZOOM, OVERVIEW, useKeepView } from './mapView'
import type { RunControls } from './runRules'
import { folderName, type ChangedFile, type FileChanges } from './shell/fileTree'
import { Breadcrumbs, Button, EmptyState } from './ui'
import { OWN_ESCAPE } from './ui/overlay'
import '@xyflow/react/dist/style.css'

/** Changed files past this number start closed, so a large change does not fill the map. */
const MAX_OPEN = 4
/** With more cards than this, only the ones on screen are drawn. */
const MAX_DRAWN = 150
const STEP = 20
const NO_CHANGES: FileChanges = new Map()
const NONE_FOUND: ReadonlySet<string> = new Set()
const NO_REVIEW: RunControls = {
  runs: [],
  busyRunIds: [],
  errors: {},
  canAccept: false,
  onAction: () => undefined,
  onHideError: () => undefined
}
/** The whole map is never shown larger than this. */
const FIT_ZOOM = 1

const DIRECTIONS: Record<string, Direction> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down'
}

const NONE_WAIT: ReadonlySet<string> = new Set()

export type BriefActions = {
  /** False while no agent is ready. The briefs then only keep their marks. */
  canAsk: boolean
  /** Asks for the briefs of these cards. */
  ask: (ids: string[]) => void
  /** The user says that the out-of-date line still fits. */
  confirm: (id: string, line: string) => void
}

type GraphCanvasProps = {
  snapshot: GraphSnapshot
  /** The briefs of the project in `snapshot`, or null until they arrive. */
  briefs?: BriefSnapshot | null
  /** The brief files that agents wrote and that wait for Accept or Discard. Nobody can ask for them until then. */
  waitingBriefs?: ReadonlySet<string>
  briefActions?: BriefActions
  layout: LayoutFile
  layoutEpoch?: number
  /** False while another tab covers the map. */
  visible?: boolean
  /** The choice between this view and the pages. */
  viewSwitch?: ReactNode
  /** The files with a change to review, by path. */
  changes?: FileChanges
  review?: RunControls
  workspace?: Pick<WorkspaceApi, 'diff'>
  /** The file to go to. A new object goes there again. With a run, its card opens with the changes of that run. */
  target?: { path: string; runId?: string } | null
  /** The files of a run to bring on screen together. Each new object does it once. */
  reveal?: { files: string[] } | null
  /** Opens a file, in the version of the run that its card shows. */
  onOpenFile?: (path: string, runId?: string) => void
  onLayoutChange: (canvas: string, positions: LayoutPositions) => void | Promise<void>
}

/** What the view shows next: the whole map, or one card. */
type Goal = { type: 'fit' } | { type: 'card'; id: string; focus: boolean }

function flowNodes(board: Board, openPaths: ReadonlySet<string>): MapNode[] {
  const cards = [...board.cards.filter(({ moved }) => !moved), ...board.cards.filter(({ moved }) => moved)]
  return [
    ...board.labels.map((label): MapNode => ({
      id: label.id,
      type: 'label',
      position: label.position,
      width: 200,
      height: 20,
      measured: { width: 200, height: 20 },
      draggable: false,
      data: { label }
    })),
    ...cards.map((card): MapNode => {
      const { width, height } = card.size
      const side = { y: height / 2, width: 1, height: 1 }
      const base = {
        id: card.id,
        position: card.position,
        width,
        height,
        measured: { width, height },
        // A card that the user moved stays above the one whose place it takes.
        zIndex: card.moved ? 1000 : 0,
        // Known before the card is drawn, so links also reach cards that are not on screen.
        handles: [
          { id: 'in-left', type: 'target' as const, position: Position.Left, x: 0, ...side },
          { id: 'in-right', type: 'target' as const, position: Position.Right, x: width, ...side },
          { id: 'out-left', type: 'source' as const, position: Position.Left, x: 0, ...side },
          { id: 'out-right', type: 'source' as const, position: Position.Right, x: width, ...side }
        ]
      }
      return card.type === 'file'
        ? { ...base, type: 'file', data: { card, open: openPaths.has(card.id) } }
        : { ...base, type: 'folder', data: { card } }
    })
  ]
}

/** Whether the node of a file would look the same and stand at the same place. */
function isSameFile(left: MapNode, right: MapNode): boolean {
  return (
    left.type === 'file' &&
    right.type === 'file' &&
    left.position.x === right.position.x &&
    left.position.y === right.position.y &&
    left.width === right.width &&
    left.height === right.height &&
    left.measured?.width === right.measured?.width &&
    left.measured?.height === right.measured?.height &&
    left.zIndex === right.zIndex &&
    left.data.open === right.data.open &&
    left.data.card.file === right.data.card.file &&
    left.data.card.changed === right.data.card.changed
  )
}

function flowEdges(board: Board): LinkFlowEdge[] {
  const cards = new Map(board.cards.map((card) => [card.id, card]))
  const isFolders = board.cards[0]?.type === 'folder'
  // The last line is on top, so no grey one hides the way to a change. A `zIndex` would lift lines above the cards.
  const inOrder = [...board.links.filter(({ toChange }) => !toChange), ...board.links.filter(({ toChange }) => toChange)]
  const ends = inOrder.map((link) => ({ ...link, source: cards.get(link.from)!, target: cards.get(link.to)! }))
  const routes = linkRoutes(ends, board.cards, isFolders)
  const links = ends.map((link, index) => ({ ...link, route: routes[index]! }))
  const counts = isFolders ? countShifts(links, board.cards) : []
  return links.map(({ id, source, target, count, toChange, route }, index) => {
    const { from, to } = linkSides(source, target)
    return {
      id,
      type: 'link',
      source: source.id,
      target: target.id,
      sourceHandle: `out-${from}`,
      targetHandle: `in-${to}`,
      className: toChange ? 'map-link map-link--change' : 'map-link',
      data: { toChange, route, count: counts[index] ?? null },
      // The arrow says the same as the color.
      ...(toChange
        ? { markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--color-function)', width: 14, height: 14 } }
        : {}),
      ...(isFolders ? { label: String(count) } : {})
    }
  })
}

/** One function for all renders, because the overview draws every card again for a new one. */
function overviewClass(node: MapNode): string {
  if (node.type === 'label') {
    return 'map-overview__label'
  }
  const isChanged = node.type === 'file' ? node.data.card.changed : node.data.card.changed.size > 0
  return isChanged ? 'map-overview__card map-overview__card--changed' : 'map-overview__card'
}

function FilterChoice({
  filter,
  hasChange,
  onChange
}: {
  filter: MapFilter
  hasChange: boolean
  onChange: (filter: MapFilter) => void
}): ReactElement {
  const name = useId()
  const options: Array<{ id: MapFilter; label: string }> = [
    { id: 'all', label: 'All files' },
    { id: 'change', label: 'This change' }
  ]
  return (
    <div className="segmented" role="radiogroup" aria-label="Files on the map">
      {options.map(({ id, label }) => {
        const isOff = id === 'change' && !hasChange
        return (
          <label key={id} title={isOff ? 'There is no change to review' : undefined}>
            <input type="radio" name={name} checked={filter === id} disabled={isOff} onChange={() => onChange(id)} />
            <span>{label}</span>
          </label>
        )
      })}
    </div>
  )
}

function GraphCanvasInner({
  snapshot,
  briefs = null,
  waitingBriefs = NONE_WAIT,
  briefActions,
  layout,
  layoutEpoch = 0,
  visible = true,
  viewSwitch,
  changes = NO_CHANGES,
  review = NO_REVIEW,
  workspace,
  target = null,
  reveal = null,
  onOpenFile,
  onLayoutChange
}: GraphCanvasProps): ReactElement {
  const { fitView, getNodes, getViewport, getZoom, setCenter, zoomIn, zoomOut } = useReactFlow()
  const nodesInitialized = useNodesInitialized()
  const flow = useRef<HTMLDivElement>(null)
  useKeepView(flow)

  const [scope, setScope] = useState<Scope>(WHOLE_PROJECT)
  const [wantedFilter, setFilter] = useState<MapFilter>('all')
  const [canvases, setCanvases] = useState<Record<string, LayoutPositions>>(layout.canvases)
  /** What the user opened or closed. The others follow the default. */
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map())
  /** The id of the run that the user chose for a file that several changed. The others show the first. */
  const [chosenRuns, setChosenRuns] = useState<ReadonlyMap<string, string>>(new Map())
  const [goal, setGoal] = useState<Goal | null>({ type: 'fit' })
  const [foundIds, setFoundIds] = useState(NONE_FOUND)
  /** The card that the user went to last. It stays the current one while the keyboard is on a button above the map. */
  const [currentId, setCurrentId] = useState<string | null>(null)

  // Another project starts anew. A new epoch only brings other saved positions.
  const [loaded, setLoaded] = useState({ root: snapshot.root, epoch: layoutEpoch })
  if (loaded.root !== snapshot.root || loaded.epoch !== layoutEpoch) {
    setLoaded({ root: snapshot.root, epoch: layoutEpoch })
    setCanvases(layout.canvases)
    setGoal({ type: 'fit' })
    if (loaded.root !== snapshot.root) {
      setScope(WHOLE_PROJECT)
      setFilter('all')
      setChosen(new Map())
      setChosenRuns(new Map())
      setFoundIds(NONE_FOUND)
      setCurrentId(null)
    }
  }

  const changed = useMemo(() => new Set(changes.keys()), [changes])
  const filter = changed.size > 0 ? wantedFilter : 'all'
  const known = useMemo(() => projectFiles(snapshot.graph), [snapshot.graph])
  const project = useMemo(() => withChanged(known, changed), [changed, known])

  const runOf = useCallback(
    (path: string): ChangedFile | undefined => {
      const all = changes.get(path) ?? []
      return all.find(({ runId }) => runId === chosenRuns.get(path)) ?? all[0]
    },
    [changes, chosenRuns]
  )
  const openPaths = useMemo(() => {
    const paths = shownPaths({ project, changed, scope, filter })
    // A folder card has no room for a diff, so none is read for it.
    const onMap = foldersIn(paths, scope) ? [] : paths.filter((path) => changed.has(path))
    const byDefault = new Set(onMap.slice(0, MAX_OPEN))
    return new Set(onMap.filter((path) => chosen.get(path) ?? byDefault.has(path)))
  }, [changed, chosen, filter, project, scope])
  const wanted = useMemo(
    () =>
      [...openPaths].flatMap((path) => {
        const change = runOf(path)
        return change ? [{ path, runId: change.runId, reviewId: change.reviewId }] : []
      }),
    [openPaths, runOf]
  )
  const diffs = useFileDiffs(workspace, wanted, changes)
  const unreadRuns = useMemo(() => {
    const unread = wanted.filter((one) => {
      const diff = diffs.get(diffKey(one))
      return !diff || diff.reviewId !== one.reviewId
    })
    return new Set(unread.map(({ runId }) => runId))
  }, [diffs, wanted])
  const heights = JSON.stringify(
    wanted.map((one) => {
      const { lines } = runOf(one.path) ?? {}
      // Until the change is read, its size is a guess, so the cards below hardly move.
      const rows = diffs.get(diffKey(one))?.rows.length ?? (lines ? lines.added + lines.removed + 3 : 2)
      const hasMessage = Boolean(review.errors[one.runId] ?? review.runs.find(({ id }) => id === one.runId)?.warning)
      return [one.path, openHeight(rows, hasMessage, (changes.get(one.path)?.length ?? 0) > 1)]
    })
  )

  const board = useMemo(
    () =>
      buildBoard({
        project,
        changed,
        scope,
        filter,
        openHeights: new Map(JSON.parse(heights) as Array<[string, number]>),
        saved: canvases
      }),
    [canvases, changed, filter, heights, project, scope]
  )
  const latest = useRef({ board, project })
  latest.current = { board, project }

  const [nodes, setNodes] = useState<MapNode[]>(() => flowNodes(board, openPaths))
  const edges = useMemo(() => flowEdges(board), [board])
  // Not in an effect, because the map would then draw every line twice: first with the old places of the cards.
  const [shown, setShown] = useState({ board, openPaths })
  if (shown.board !== board || shown.openPaths !== openPaths) {
    setShown({ board, openPaths })
    setNodes((current) => {
      const known = new Map(current.map((node) => [node.id, node]))
      return flowNodes(board, openPaths).map((node) => {
        const old = known.get(node.id)
        // A card under the pointer stays there when something else changes.
        if (old?.dragging) {
          return { ...node, position: old.position, dragging: true }
        }
        // The map works through every node that is a new object, so a card that did not change keeps its own.
        return old && isSameFile(old, node) ? old : node
      })
    })
  }

  /** The user moved the view, so it no longer follows the size of the map. */
  const isMoved = useRef(false)
  const fit = useCallback(() => setGoal({ type: 'fit' }), [])
  useEffect(() => {
    if (!isMoved.current) {
      setGoal((current) => current ?? { type: 'fit' })
    }
  }, [heights])

  const centerCard = useCallback(
    (card: Card, duration = 0): void => {
      const { position, size } = card
      isMoved.current = true
      void setCenter(position.x + size.width / 2, position.y + size.height / 2, {
        zoom: Math.max(0.8, Math.min(1, getZoom())),
        duration
      })
    },
    [getZoom, setCenter]
  )

  /** A card that was off screen is drawn a moment after the view moved to it. */
  const focusCard = useCallback((id: string): void => {
    setCurrentId(id)
    const attempt = (left: number): void => {
      const heads = flow.current?.querySelectorAll<HTMLElement>('[data-card]') ?? []
      const head = [...heads].find(({ dataset }) => dataset.card === id)
      if (head) {
        head.focus({ preventScroll: true })
      } else if (left > 0) {
        requestAnimationFrame(() => attempt(left - 1))
      }
    }
    attempt(20)
  }, [])

  useEffect(() => {
    // A map behind another tab has no size to fit into, so it waits until it is on screen.
    if (!visible || !nodesInitialized || !goal || nodes.length === 0) {
      return
    }
    const card = goal.type === 'card' ? board.cards.find(({ id }) => id === goal.id) : undefined
    let inner = 0
    const outer = window.requestAnimationFrame(() => {
      inner = window.requestAnimationFrame(() => {
        setGoal(null)
        if (goal.type === 'fit') {
          isMoved.current = false
          const { clientWidth: width, clientHeight: height } = flow.current ?? { clientWidth: 0, clientHeight: 0 }
          const parts = getNodes().map(({ position, width = 0, height = 0 }) => ({ ...position, width, height }))
          void fitView({ padding: fitPadding(parts, { width, height }, FIT_ZOOM), maxZoom: FIT_ZOOM })
        } else if (card) {
          centerCard(card)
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
  }, [board, centerCard, fitView, focusCard, getNodes, goal, nodes.length, nodesInitialized, visible])

  const openScope = useCallback(
    (next: Scope): void => {
      setScope(next)
      setFoundIds(NONE_FOUND)
      fit()
    },
    [fit]
  )

  /** Shows the card of a file, and opens the folders around it for that. */
  const goToFile = useCallback((path: string, focus: boolean): void => {
    const { board, project } = latest.current
    if (!project.files.has(path)) {
      return
    }
    if (!board.cards.some(({ id, type }) => type === 'file' && id === path)) {
      setFilter('all')
      setScope(scopeOfFile([...project.files.keys()], path))
    }
    setFoundIds(new Set([path]))
    setCurrentId(path)
    setGoal({ type: 'card', id: path, focus })
  }, [])
  useEffect(() => {
    if (target) {
      const { path, runId } = target
      if (runId !== undefined) {
        setChosen((current) => new Map(current).set(path, true))
        setChosenRuns((current) => new Map(current).set(path, runId))
      }
      goToFile(path, true)
    }
  }, [goToFile, target])

  // The map can open again later, and an old request must not move it then.
  const revealed = useRef(reveal)
  useEffect(() => {
    if (!reveal || reveal === revealed.current) {
      return
    }
    revealed.current = reveal
    const { board, project } = latest.current
    const known = reveal.files.filter((path) => project.files.has(path))
    const [first, ...others] = known
    if (first === undefined) {
      return
    }
    if (others.length === 0) {
      goToFile(first, true)
      return
    }
    const shown = new Set(board.cards.flatMap(({ id, type }) => (type === 'file' ? [id] : [])))
    if (known.every((path) => shown.has(path))) {
      setFoundIds(new Set(known))
    } else {
      const { scope, cards } = placeOfFiles([...project.files.keys()], known)
      setFilter('all')
      setScope(scope)
      setFoundIds(new Set(cards))
    }
    fit()
  }, [fit, goToFile, reveal])

  const goToFound = ({ type, id }: Found): void => {
    if (type === 'file') {
      goToFile(id, false)
    } else {
      setFoundIds(new Set([id]))
      setCurrentId(id)
      setGoal({ type: 'card', id, focus: false })
    }
  }

  // Saving: a later change of the same canvas wins over a reset that fails.
  const revisions = useRef<Record<string, number>>({})
  const savePositions = useCallback(
    (canvas: string, positions: LayoutPositions): { saved: Promise<void>; isLatest: () => boolean } => {
      const revision = (revisions.current[canvas] ?? 0) + 1
      revisions.current[canvas] = revision
      setCanvases((current) => ({ ...current, [canvas]: positions }))
      const saved = Promise.resolve().then(() => onLayoutChange(canvas, positions))
      return { saved, isLatest: () => revisions.current[canvas] === revision }
    },
    [onLayoutChange]
  )
  const moveCards = useCallback(
    (moved: Array<{ id: string; position: { x: number; y: number } }>): void => {
      const { canvas } = latest.current.board
      if (canvas === null) {
        return
      }
      const next = Object.fromEntries(
        moved.map(({ id, position }): [string, [number, number]] => [id, [Math.round(position.x), Math.round(position.y)]])
      )
      void savePositions(canvas, { ...canvases[canvas], ...next }).saved.catch(() => undefined)
    },
    [canvases, savePositions]
  )
  const onNodeDragStop: OnNodeDrag<MapNode> = useCallback(
    (_event, node, dragged) => {
      isMoved.current = true
      const moved = dragged.length > 0 ? dragged : [node]
      const ids = new Set(moved.map(({ id }) => id))
      setNodes((current) => current.map((entry) => (ids.has(entry.id) ? { ...entry, dragging: false } : entry)))
      moveCards(moved)
    },
    [moveCards]
  )
  const saved = board.canvas === null ? undefined : canvases[board.canvas]
  const canReset = Object.keys(saved ?? {}).length > 0
  const resetLayout = (): void => {
    const { canvas } = board
    if (canvas === null || !saved) {
      return
    }
    fit()
    const save = savePositions(canvas, {})
    void save.saved.catch(() => {
      if (save.isLatest()) {
        setCanvases((current) => ({ ...current, [canvas]: saved }))
        fit()
      }
    })
  }

  const onNodesChange = useCallback((nodeChanges: NodeChangeset<MapNode>) => {
    setNodes((current) => nodeChanges.applyTo(current))
  }, [])

  const activate = useCallback(
    (card: Card): void => {
      setCurrentId(card.id)
      if (card.type === 'folder') {
        const { folder, direct } = card.folder
        openScope({ folder, direct })
        focusAfter.current = true
      } else {
        onOpenFile?.(card.id, runOf(card.id)?.runId)
      }
    },
    [onOpenFile, openScope, runOf]
  )
  // The card of an opened folder is gone, so the first one inside it takes the keyboard.
  const focusAfter = useRef(false)
  useEffect(() => {
    if (focusAfter.current) {
      focusAfter.current = false
      const [first] = board.cards
      if (first) {
        focusCard(first.id)
      }
    }
  }, [board, focusCard])

  const onNodeClick: NodeMouseHandler<MapNode> = useCallback(
    (event, node) => {
      // Enter and Space on the head of a card arrive here as a click too.
      if (node.type !== 'label' && !(event.target as Element).closest(`[${OWN_CONTROL}]`)) {
        activate(node.data.card)
      }
    },
    [activate]
  )

  /** Moves the view only when the card is not fully on screen. */
  const showCard = (id: string): void => {
    const card = board.cards.find((entry) => entry.id === id)
    const { clientWidth, clientHeight } = flow.current ?? { clientWidth: 0, clientHeight: 0 }
    if (!card || clientWidth === 0) {
      return
    }
    const { x, y, zoom } = getViewport()
    const [left, top] = [card.position.x * zoom + x, card.position.y * zoom + y]
    const isShown =
      left >= 0 && top >= 0 && left + card.size.width * zoom <= clientWidth && top + card.size.height * zoom <= clientHeight
    if (!isShown) {
      centerCard(card)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return
    }
    if (event.key === '+' || event.key === '=') {
      isMoved.current = true
      void zoomIn()
    } else if (event.key === '-') {
      isMoved.current = true
      void zoomOut()
    } else if (event.key === '0') {
      fit()
    } else {
      const direction = DIRECTIONS[event.key]
      const id = (event.target as HTMLElement).dataset.card
      const card = board.cards.find((entry) => entry.id === id)
      if (!direction || !card) {
        return
      }
      if (event.shiftKey) {
        const [x, y] = { left: [-STEP, 0], right: [STEP, 0], up: [0, -STEP], down: [0, STEP] }[direction] as [number, number]
        moveCards([{ id: card.id, position: { x: card.position.x + x, y: card.position.y + y } }])
      } else {
        const next = nextCard(board.cards, card.id, direction)
        if (next !== null) {
          showCard(next)
          focusCard(next)
        }
      }
    }
    event.preventDefault()
  }

  /**
   * Tab reaches a card without the map. A press of the mouse counts only once it is a click, because the buttons above
   * the map can move it a little, away from the pointer.
   */
  const onKeyUp = (event: KeyboardEvent<HTMLDivElement>): void => {
    const id = (event.target as HTMLElement).dataset.card
    if (id !== undefined) {
      setCurrentId(id)
    }
  }

  // A drag renders often, and none of this changes then.
  const pending = useMemo<PendingBriefs | null>(() => {
    if (!briefs) {
      return null
    }
    const card = board.cards.find(({ id }) => id === currentId)
    const own = card?.type === 'file' ? ownBrief(card.file, briefs) : undefined
    const isWholeProject = scopeId(scope) === '' && filter === 'all'
    const ids = boardBriefs(snapshot.graph, project, board, own?.id ?? null, isWholeProject)
    const current = card && own ? { ...own, path: card.id } : null
    if (briefs.ignoredUnknown) {
      // A request could name files that the copy of the agent does not have.
      return { current, ids, ofCard: null, ofBoard: null, allWait: false }
    }
    return {
      current,
      ids,
      ofCard: own ? briefRequest(snapshot.graph, briefs.briefs, [own.id], waitingBriefs) : null,
      ofBoard: briefRequest(snapshot.graph, briefs.briefs, ids, waitingBriefs),
      allWait: allBriefsWait(snapshot.graph, briefs.briefs, ids, waitingBriefs)
    }
  }, [board, briefs, currentId, filter, project, scope, snapshot.graph, waitingBriefs])

  const onToggle = useCallback((path: string, open: boolean) => {
    isMoved.current = true
    setChosen((current) => new Map(current).set(path, open))
  }, [])
  const onNextRun = useCallback(
    (path: string) => {
      const all = changes.get(path) ?? []
      const shown = all.findIndex(({ runId }) => runId === runOf(path)?.runId)
      const next = all[(shown + 1) % all.length]
      if (next) {
        setChosenRuns((current) => new Map(current).set(path, next.runId))
      }
    },
    [changes, runOf]
  )
  const state = useMemo<MapState>(
    () => ({ project, briefs, changes, diffs, unreadRuns, review, runOf, foundIds, onToggle, onNextRun }),
    [briefs, changes, diffs, foundIds, onNextRun, onToggle, project, review, runOf, unreadRuns]
  )

  const isFolders = board.cards[0]?.type === 'folder'
  const folderCards = useMemo(() => board.cards.filter((card): card is FolderCard => card.type === 'folder'), [board])
  const search = useCallback((query: string) => findOnMap(query, folderCards, project), [folderCards, project])
  const trail = scopeTrail(scope)
  const isWhole = scopeId(scope) === ''
  const crumbs = [
    { id: 'project', label: folderName(snapshot.root), onSelect: () => openScope(WHOLE_PROJECT) },
    ...(isWhole
      ? [{ id: 'app', label: 'app' }]
      : trail.map((entry) => ({ id: scopeId(entry.scope), label: entry.label, onSelect: () => openScope(entry.scope) })))
  ]
  // The files of an opened folder can all be gone.
  const isGone = board.cards.length === 0 && filter === 'all' && !isWhole
  useEffect(() => {
    if (isGone && ![...project.files.keys()].some((path) => isInScope(path, scope))) {
      openScope(WHOLE_PROJECT)
    }
  }, [isGone, openScope, project, scope])

  return (
    // A click anywhere on the map gives it the keyboard, and Escape then stops no agent.
    <div className="graph-canvas" tabIndex={-1} {...OWN_ESCAPE}>
      <div className="graph-canvas__crumbs">
        <Breadcrumbs items={crumbs} />
        {canReset ? (
          <Button kind="ghost" size="small" onClick={resetLayout}>
            Reset layout
          </Button>
        ) : null}
        <FilterChoice
          filter={filter}
          hasChange={changed.size > 0}
          onChange={(next) => {
            setFilter(next)
            setFoundIds(NONE_FOUND)
            fit()
          }}
        />
        {briefActions && pending ? (
          <BriefButtons actions={briefActions} pending={pending} settled={briefs?.settled === true} />
        ) : null}
        {viewSwitch}
        <FindOnMap
          search={search}
          placeholder="Find a file"
          onFind={goToFound}
          onClose={(focus) => {
            const [found] = foundIds
            if (focus && found !== undefined) {
              focusCard(found)
            }
            setFoundIds(NONE_FOUND)
          }}
        />
        {isFolders ? <span className="graph-canvas__mode">folders</span> : null}
        <ZoomButton onFit={fit} />
      </div>
      <div
        className="graph-canvas__flow"
        ref={flow}
        role="group"
        aria-label="Map"
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
      >
        <MapContext.Provider value={state}>
          <ReactFlow<MapNode, LinkFlowEdge>
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={onNodesChange}
            onNodeClick={onNodeClick}
            onNodeDragStop={onNodeDragStop}
            onMoveStart={(event) => {
              // Without an event, the map moved itself.
              isMoved.current ||= event !== null
            }}
            minZoom={MIN_ZOOM}
            maxZoom={MAX_ZOOM}
            proOptions={{ hideAttribution: true }}
            onlyRenderVisibleElements={nodes.length > MAX_DRAWN}
            nodesConnectable={false}
            nodesDraggable={board.canvas !== null}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            disableKeyboardA11y
          >
            <Background gap={20} size={1} />
            {board.cards.length > 0 ? (
              <MiniMap<MapNode>
                ariaLabel="Overview of the map"
                pannable
                zoomable
                style={OVERVIEW}
                nodeBorderRadius={10}
                nodeClassName={overviewClass}
              />
            ) : null}
          </ReactFlow>
        </MapContext.Provider>
        {board.cards.length === 0 && filter === 'change' ? (
          <div className="graph-canvas__empty">
            <EmptyState
              title="Nothing here is in this change"
              description="The change touches files in other folders."
              action={
                <Button kind="secondary" size="small" onClick={() => openScope(WHOLE_PROJECT)}>
                  Show the whole change
                </Button>
              }
            />
          </div>
        ) : null}
      </div>
    </div>
  )
}

type PendingBriefs = {
  /** The file that the actions for one brief are about. */
  current: { id: string; path: string; brief: NodeBrief } | null
  ids: string[]
  ofCard: BriefRequest | null
  ofBoard: BriefRequest | null
  allWait: boolean
}

/** `settled` is false while git changes the files, when a brief can look out of date for a moment. */
function BriefButtons({
  actions,
  pending: { current, ids, ofCard, ofBoard, allWait },
  settled
}: {
  actions: BriefActions
  pending: PendingBriefs
  settled: boolean
}): ReactElement {
  const brief = current?.brief
  const line = brief?.status === 'stale' && !brief.blocked ? brief.line : null
  return (
    <div className="graph-canvas__actions">
      {current && line !== null ? (
        <Button
          kind="ghost"
          size="small"
          disabled={!settled}
          title={`Keeps the brief of ${current.path} as it is and drops its mark`}
          onClick={() => actions.confirm(current.id, line)}
        >
          Still correct
        </Button>
      ) : null}
      {actions.canAsk && current && ofCard ? (
        <Button
          kind="ghost"
          size="small"
          disabled={!settled}
          title={current.path}
          onClick={() => actions.ask([current.id])}
        >
          {brief?.status === 'stale' ? 'Ask agent to update this brief' : 'Ask agent for this brief'}
        </Button>
      ) : null}
      {actions.canAsk && ofBoard ? (
        <Button
          kind="ghost"
          size="small"
          disabled={!settled}
          title={
            ofBoard.covered < ofBoard.count
              ? `One request covers up to ${MAX_REQUEST_FILES} files. When the agent is done, ask again for the next ones.`
              : undefined
          }
          onClick={() => actions.ask(ids)}
        >
          {`Ask agent to update ${ofBoard.count} ${ofBoard.count === 1? 'brief' : 'briefs'}`}
        </Button>
      ) : null}
      {allWait ? <span className="graph-canvas__hint">Briefs wait for Accept</span> : null}
    </div>
  )
}

/** Drawn again only for new props, because the window around it changes with every word of a reply. */
export const GraphCanvas = memo(function GraphCanvas(props: GraphCanvasProps): ReactElement {
  return (
    <ReactFlowProvider>
      <GraphCanvasInner {...props} />
    </ReactFlowProvider>
  )
})
