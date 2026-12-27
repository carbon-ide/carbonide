import {
  Background,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
  useViewport,
  type Edge,
  type EdgeChangeset,
  type NodeChangeset,
  type NodeMouseHandler,
  type OnNodeDrag
} from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { MAX_REQUEST_FILES, allBriefsWait, briefRequest, type BriefRequest } from '../../shared/brief-request'
import type { NodeBrief } from '../../shared/briefs'
import type { BriefSnapshot, GraphSnapshot, LayoutFile, LayoutPositions } from '../../shared/ipc'
import { canvasCards, focusedCard } from './briefScope'
import { CarbonNode, type CarbonFlowNode } from './CarbonNode'
import { cardContent, sameContent } from './cardContent'
import { MAX_ZOOM, MIN_ZOOM, useKeepView } from './mapView'
import { Scene } from './scene'
import { Breadcrumbs, Button } from './ui'
import '@xyflow/react/dist/style.css'

const nodeTypes = { carbon: CarbonNode }
const NODE_WIDTH = 200
const NODE_HEIGHT = 92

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
  onLayoutChange: (canvas: string, positions: LayoutPositions) => void | Promise<void>
}

function sceneNodes(
  scene: Scene,
  briefs: BriefSnapshot | null,
  selectedId: string | null,
  onActivate: (id: string) => void
): CarbonFlowNode[] {
  const ids = scene.visibleIds()
  const ordered = [...ids.filter((id) => !scene.isMoved(id)), ...ids.filter((id) => scene.isMoved(id))]
  const contentOf = cardContent(scene, briefs)
  return ordered.map((id) => {
    const group = scene.groupInfo(id)
    const node = scene.node(id)
    const pos = scene.positions[id] ?? [0, 0]
    return {
      id,
      type: 'carbon' as const,
      position: { x: pos[0], y: pos[1] },
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      measured: { width: NODE_WIDTH, height: NODE_HEIGHT },
      zIndex: scene.isMoved(id) ? 1000 : 0,
      data: {
        title: group?.label ?? node?.label ?? id,
        kind: group?.kind ?? node?.kind,
        content: contentOf(id),
        selected: selectedId === id,
        onActivate: () => onActivate(id)
      }
    }
  })
}

function sceneEdges(scene: Scene): Edge[] {
  return scene.visibleEdges().map((edge, index) => ({
    id: `${edge.kind}:${edge.from}:${edge.to}:${index}`,
    source: edge.from,
    target: edge.to,
    label: edge.label || undefined
  }))
}

/** On its own, because the zoom changes all the time while the map moves. */
function ZoomButton({ onFit }: { onFit: () => void }): ReactElement {
  const percent = `${Math.round(useViewport().zoom * 100)}%`
  return (
    <Button
      kind="ghost"
      size="small"
      aria-label={`Zoom ${percent}. Show the whole map`}
      title="Show the whole map"
      onClick={onFit}
    >
      {percent}
    </Button>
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
  onLayoutChange
}: GraphCanvasProps): ReactElement {
  const sceneRef = useRef(new Scene(snapshot.graph))
  const [nodes, setNodes] = useState<CarbonFlowNode[]>([])
  const [edges, setEdges] = useState<Edge[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [fitToken, setFitToken] = useState(0)
  const [canReset, setCanReset] = useState(false)
  const { fitView } = useReactFlow()
  const nodesInitialized = useNodesInitialized()
  const flow = useRef<HTMLDivElement>(null)
  useKeepView(flow)
  const loadedRoot = useRef<string | null>(null)
  const loadedEpoch = useRef(-1)
  const lastGeneration = useRef(0)
  const lastHostId = useRef<string | null>(null)
  const lastFit = useRef(-1)
  const selectedIdRef = useRef<string | null>(null)
  const canvasRevision = useRef<Record<string, number>>({})
  const briefsRef = useRef<BriefSnapshot | null>(null)
  selectedIdRef.current = selectedId
  briefsRef.current = briefs

  const activate = useCallback((id: string) => {
    const scene = sceneRef.current
    setSelectedId(id)
    scene.drill(id)
    scene.ensureLayout()
    syncFlowRef.current(id)
    setCanReset(scene.hasMovedCards())
    requestFitRef.current()
  }, [])

  const persistRef = useRef<() => void>(() => undefined)
  const syncFlowRef = useRef<(selected: string | null) => void>(() => undefined)
  const requestFitRef = useRef<() => void>(() => undefined)

  const syncFlow = useCallback(
    (selected: string | null) => {
      const scene = sceneRef.current
      setNodes(sceneNodes(scene, briefsRef.current, selected, activate))
      setEdges(sceneEdges(scene))
    },
    [activate]
  )

  const requestFit = useCallback(() => {
    setFitToken((value) => value + 1)
  }, [])

  useEffect(() => {
    const scene = sceneRef.current
    const rootChanged = loadedRoot.current !== snapshot.root
    if (rootChanged || loadedEpoch.current !== layoutEpoch) {
      if (rootChanged) {
        scene.stack = [{ type: 'app' }]
        setSelectedId(null)
      }
      scene.loadCanvases(layout.canvases)
      scene.replaceGraph(snapshot.graph)
      loadedRoot.current = snapshot.root
      loadedEpoch.current = layoutEpoch
      lastGeneration.current = snapshot.generation
      lastHostId.current = snapshot.hostId
      scene.ensureLayout()
      setCanReset(scene.hasMovedCards())
      syncFlow(rootChanged ? null : selectedIdRef.current)
      requestFit()
      return
    }
    if (snapshot.hostId !== lastHostId.current || snapshot.generation !== lastGeneration.current) {
      scene.replaceGraph(snapshot.graph)
      lastGeneration.current = snapshot.generation
      lastHostId.current = snapshot.hostId
      scene.ensureLayout()
      setCanReset(scene.hasMovedCards())
      syncFlow(selectedIdRef.current)
      requestFit()
    }
  }, [
    layout.canvases,
    layoutEpoch,
    requestFit,
    snapshot.generation,
    snapshot.graph,
    snapshot.hostId,
    snapshot.root,
    syncFlow
  ])

  // Only the cards whose content differs are replaced, so nothing moves, also during a drag.
  useEffect(() => {
    const contentOf = cardContent(sceneRef.current, briefs)
    setNodes((current) =>
      current.map((node) => {
        const content = contentOf(node.id)
        return sameContent(node.data.content, content) ? node : { ...node, data: { ...node.data, content } }
      })
    )
  }, [briefs])

  useEffect(() => {
    // A map behind another tab has no size to fit into, so it waits until it is on screen.
    if (!visible || !nodesInitialized || fitToken === 0 || fitToken === lastFit.current) {
      return
    }
    const token = fitToken
    let inner = 0
    const outer = window.requestAnimationFrame(() => {
      inner = window.requestAnimationFrame(() => {
        lastFit.current = token
        void fitView({ padding: 0.28 })
      })
    })
    return () => {
      window.cancelAnimationFrame(outer)
      window.cancelAnimationFrame(inner)
    }
  }, [fitToken, fitView, nodesInitialized, visible])

  const persist = useCallback(() => {
    const scene = sceneRef.current
    return Promise.resolve(onLayoutChange(scene.canvasKey(), scene.movedPositions()))
  }, [onLayoutChange])

  persistRef.current = persist
  syncFlowRef.current = syncFlow
  requestFitRef.current = requestFit

  const onNodesChange = useCallback((changes: NodeChangeset<CarbonFlowNode>) => {
    setNodes((current) => changes.applyTo(current))
  }, [])

  const onEdgesChange = useCallback((changes: EdgeChangeset) => {
    setEdges((current) => changes.applyTo(current))
  }, [])

  const onNodeClick: NodeMouseHandler<CarbonFlowNode> = useCallback(
    (_event, node) => {
      activate(node.id)
    },
    [activate]
  )

  const onNodeDragStop: OnNodeDrag<CarbonFlowNode> = useCallback(
    (_event, node, draggedNodes) => {
      const scene = sceneRef.current
      const moved = draggedNodes.length > 0 ? draggedNodes : [node]
      for (const dragged of moved) {
        scene.commitDrag(dragged.id, [dragged.position.x, dragged.position.y])
      }
      const canvas = scene.canvasKey()
      canvasRevision.current[canvas] = (canvasRevision.current[canvas] ?? 0) + 1
      void persist().catch(() => undefined)
      setCanReset(scene.hasMovedCards())
      syncFlow(selectedId)
    },
    [persist, selectedId, syncFlow]
  )

  const resetLayout = useCallback(() => {
    const scene = sceneRef.current
    const previous = scene.movedPositions()
    const canvas = scene.canvasKey()
    const revision = (canvasRevision.current[canvas] ?? 0) + 1
    canvasRevision.current[canvas] = revision
    scene.resetLayout()
    setCanReset(false)
    syncFlow(selectedId)
    requestFit()
    void persist().catch(() => {
      if ((canvasRevision.current[canvas] ?? 0) !== revision) {
        return
      }
      scene.loadCanvases({ ...scene.snapshotCanvases(), [canvas]: previous })
      setCanReset(scene.hasMovedCards())
      syncFlow(selectedIdRef.current)
      requestFit()
    })
  }, [persist, requestFit, selectedId, syncFlow])

  const crumbs = sceneRef.current.crumbs()
  const shownGraph = sceneRef.current.graph
  const canvas = sceneRef.current.canvasKey()
  // A drag renders often, and none of this changes then.
  const pending = useMemo(() => {
    if (!briefs) {
      return null
    }
    const visible = sceneRef.current.visibleIds()
    const focused = focusedCard(canvas, visible, selectedId)
    const ids = canvasCards(shownGraph, canvas, visible, focused)
    return {
      focused,
      brief: focused === null ? undefined : briefs.briefs[focused],
      ids,
      ofCard: focused === null ? null : briefRequest(shownGraph, briefs.briefs, [focused], waitingBriefs),
      ofCanvas: briefRequest(shownGraph, briefs.briefs, ids, waitingBriefs),
      allWait: allBriefsWait(shownGraph, briefs.briefs, ids, waitingBriefs)
    }
  }, [briefs, canvas, selectedId, shownGraph, waitingBriefs])

  return (
    <div className="graph-canvas">
      <div className="graph-canvas__crumbs">
        <Breadcrumbs
          items={crumbs.map((crumb) => ({
            id: String(crumb.index),
            label: crumb.label,
            onSelect:
              crumb.index === crumbs.length - 1
                ? undefined
                : () => {
                    const scene = sceneRef.current
                    scene.jump(crumb.index)
                    scene.ensureLayout()
                    setCanReset(scene.hasMovedCards())
                    syncFlow(selectedId)
                    requestFit()
                  }
          }))}
        />
        {briefActions && pending ? (
          <BriefButtons actions={briefActions} pending={pending} settled={briefs?.settled === true} />
        ) : null}
        <Button kind="ghost" size="small" disabled={!canReset} onClick={resetLayout}>
          Reset layout
        </Button>
        <ZoomButton onFit={requestFit} />
      </div>
      <div className="graph-canvas__flow" ref={flow}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeClick={onNodeClick}
          onNodeDragStop={onNodeDragStop}
          minZoom={MIN_ZOOM}
          maxZoom={MAX_ZOOM}
          proOptions={{ hideAttribution: true }}
          nodesConnectable={false}
          nodesDraggable
          elementsSelectable
        >
          <Background />
        </ReactFlow>
      </div>
    </div>
  )
}

type PendingBriefs = {
  focused: string | null
  brief: NodeBrief | undefined
  ids: string[]
  ofCard: BriefRequest | null
  ofCanvas: BriefRequest | null
  allWait: boolean
}

/** `settled` is false while git changes the files, when a brief can look out of date for a moment. */
function BriefButtons({
  actions,
  pending: { focused, brief, ids, ofCard, ofCanvas, allWait },
  settled
}: {
  actions: BriefActions
  pending: PendingBriefs
  settled: boolean
}): ReactElement {
  const line = brief?.status === 'stale' && !brief.blocked ? brief.line : null
  return (
    <div className="graph-canvas__actions">
      {focused !== null && line !== null ? (
        <Button
          kind="ghost"
          size="small"
          disabled={!settled}
          title="Keeps the brief as it is and drops its mark"
          onClick={() => actions.confirm(focused, line)}
        >
          Still correct
        </Button>
      ) : null}
      {actions.canAsk && focused !== null && ofCard ? (
        <Button
          kind="ghost"
          size="small"
          disabled={!settled}
          onClick={() => actions.ask([focused])}
        >
          {brief?.status === 'stale' ? 'Ask agent to update this brief' : 'Ask agent for this brief'}
        </Button>
      ) : null}
      {actions.canAsk && ofCanvas ? (
        <Button
          kind="ghost"
          size="small"
          disabled={!settled}
          title={
            ofCanvas.covered < ofCanvas.count
              ? `One request covers up to ${MAX_REQUEST_FILES} files. When the agent is done, ask again for the next ones.`
              : undefined
          }
          onClick={() => actions.ask(ids)}
        >
          {`Ask agent to update ${ofCanvas.count} ${ofCanvas.count === 1 ? 'brief' : 'briefs'}`}
        </Button>
      ) : null}
      {allWait ? <span className="graph-canvas__hint">Briefs wait for Accept</span> : null}
    </div>
  )
}

export function GraphCanvas(props: GraphCanvasProps): ReactElement {
  return (
    <ReactFlowProvider>
      <GraphCanvasInner {...props} />
    </ReactFlowProvider>
  )
}
