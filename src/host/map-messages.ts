import { MessageChannel, receiveMessageOnPort, type MessagePort } from 'node:worker_threads'
import type { Graph, GraphEdge, GraphNode, PageParts } from '../shared/graph'
import type { SourceHashes } from './graph/sourceHash'
import type { LoadReport, LoadStep } from './load-log'
import type { MapLoadResult, MapRest, MapWork } from './map-work'
import { nextTurn } from './turns'

/** What the thread gets when it starts. */
export type MapThreadData = { maps: { folder: string; version: string } | null }

/** From the host to the thread. `load` names a load, and `call` a question that gets an answer. */
export type ToMapThread =
  | { type: 'load'; load: number; root: string; isReload: boolean }
  | { type: 'stop' | 'show' | 'drop'; load: number }
  | { type: 'ask'; load: number; call: number; about: 'read' | 'hashes' }
  | { type: 'ask'; load: number; call: number; about: 'parts'; page: string }
  | { type: 'clear' }
  | { type: 'close' }

type SentLoad = Omit<Extract<MapLoadResult, { ok: true }>, 'graph' | 'rest'> & { graph: SentGraph }

/** The answer to a question. For `read`, it is whether the map is stale. */
export type MapAnswer = PageParts | SourceHashes | boolean | null

export type FromMapThread =
  | { type: 'progress'; load: number; step: LoadStep; done: number; total: number }
  | { type: 'loaded'; load: number; result: SentLoad | Extract<MapLoadResult, { ok: false }> }
  | { type: 'answer'; call: number; answer: MapAnswer }
  | { type: 'unsaved'; root: string; reason: string }

/** A graph without its nodes and edges. Those wait in `port`, in `pieces` messages. */
export type SentGraph = { port: MessagePort; pieces: number; rest: Omit<Graph, 'nodes' | 'edges'> }

type Piece = { nodes?: GraphNode[]; edges?: GraphEdge[] }

/** Taking over this many nodes or edges takes a few milliseconds. */
const PIECE_SIZE = 500
/** How long the host takes pieces before other work gets a turn. */
const RECEIVE_TURN_MS = 10
/** How often a step says how far it is. A load would send a message for each file otherwise. */
const PROGRESS_MS = 50

/**
 * A large graph is sent in pieces, because taking it over at once would keep the host busy for too long. `announce` passes
 * on what `receiveGraph` needs. It comes first, so the host takes the first pieces while the others are still written.
 */
export function sendGraph({ nodes, edges, ...rest }: Graph, announce: (sent: SentGraph) => void): void {
  const { port1, port2 } = new MessageChannel()
  const pieces = Math.ceil(nodes.length / PIECE_SIZE) + Math.ceil(edges.length / PIECE_SIZE)
  announce({ port: port2, pieces, rest })
  // A graph is plain data, and as JSON it takes less time than as a copy of its objects.
  const send = (piece: Piece): void => port1.postMessage(JSON.stringify(piece))
  for (let from = 0; from < nodes.length; from += PIECE_SIZE) {
    send({ nodes: nodes.slice(from, from + PIECE_SIZE) })
  }
  for (let from = 0; from < edges.length; from += PIECE_SIZE) {
    send({ edges: edges.slice(from, from + PIECE_SIZE) })
  }
}

/** Takes the pieces in short turns. `check` runs before each one, and throws when no more will come or are wanted. */
export async function receiveGraph({ port, pieces, rest }: SentGraph, check: () => void): Promise<Graph> {
  try {
    const graph: Graph = { nodes: [], edges: [], ...rest }
    let turnEnd = performance.now() + RECEIVE_TURN_MS
    for (let taken = 0; taken < pieces; ) {
      check()
      const sent = receiveMessageOnPort(port)
      if (sent) {
        const piece = JSON.parse(sent.message as string) as Piece
        graph.nodes.push(...(piece.nodes ?? []))
        graph.edges.push(...(piece.edges ?? []))
        taken += 1
      }
      if (!sent || performance.now() >= turnEnd) {
        await nextTurn()
        turnEnd = performance.now() + RECEIVE_TURN_MS
      }
    }
    // What the host does with the map gets a turn of its own.
    await nextTurn()
    check()
    return graph
  } finally {
    port.close()
  }
}

/** Does the map work in this thread for the host at the other end of `port`. */
export function serveMapWork(port: MessagePort, work: MapWork): void {
  const send = (message: FromMapThread, transfer: MessagePort[] = []): void => port.postMessage(message, transfer)
  const running = new Map<number, AbortController>()
  const loaded = new Map<number, MapRest>()
  let shown = 0

  async function load({ load: id, root, isReload }: Extract<ToMapThread, { type: 'load' }>): Promise<void> {
    const controller = new AbortController()
    running.set(id, controller)
    let sentAt = 0
    const report: LoadReport = (step, done, total) => {
      const now = performance.now()
      if (done >= total || now - sentAt >= PROGRESS_MS) {
        sentAt = now
        send({ type: 'progress', load: id, step, done, total })
      }
    }
    const result = await work.load(root, { isReload, report, signal: controller.signal })
    running.delete(id)
    if (!result.ok) {
      send({ type: 'loaded', load: id, result })
      return
    }
    const { graph, rest, ...facts } = result
    loaded.set(id, rest)
    sendGraph(graph, (sent) => send({ type: 'loaded', load: id, result: { ...facts, graph: sent } }, [sent.port]))
  }

  async function answer(message: Extract<ToMapThread, { type: 'ask' }>): Promise<MapAnswer> {
    const rest = loaded.get(message.load)
    if (!rest) {
      return null
    }
    if (message.about === 'read') {
      return rest.readParts()
    }
    return message.about === 'parts' ? rest.parts(message.page) : rest.hashes()
  }

  port.on('message', (message: ToMapThread) => {
    switch (message.type) {
      case 'load':
        void load(message)
        break
      case 'stop':
        running.get(message.load)?.abort()
        break
      case 'show':
        loaded.delete(shown)
        shown = message.load
        loaded.get(shown)?.show()
        break
      case 'drop':
        loaded.get(message.load)?.drop()
        loaded.delete(message.load)
        break
      case 'ask':
        void answer(message).then((found) => send({ type: 'answer', call: message.call, answer: found }))
        break
      case 'clear':
        loaded.delete(shown)
        work.clear()
        break
      case 'close':
        running.forEach((controller) => controller.abort())
        void work.close()
        // Nothing keeps the thread any more once the work has ended.
        port.close()
    }
  })
}
