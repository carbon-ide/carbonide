import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import {
  HOST_MESSAGE,
  isAdapterHostRequest,
  isAgentRunId,
  isChatHostRequest,
  type AgentRunList,
  type BriefConfirmResult,
  type GraphSnapshot,
  type HeartbeatPayload,
  type HostEvent,
  type HostRequest,
  type HostResponse
} from '../shared/ipc'
import {
  SKILLS_CHECK_FAILED,
  isSkillsHostRequest,
  type SkillsHostRequest,
  type SkillsRefusal,
  type SkillsResult,
  type SkillsState
} from '../shared/skills'
import { FAKE_CAPABILITIES, VENDOR_PROVIDERS, type VendorProvider } from '../shared/adapters'
import type { AgentResult } from '../shared/agents'
import type { ChatSetup } from '../shared/chat'
import type { PagePartsAnswer } from '../shared/graph'
import { isSearchRequest } from '../shared/search'
import { isWorkspaceCall } from '../shared/workspace'
import { whenAdded } from './adapters/added'
import { endAgentProcesses } from './adapters/agent-process'
import { createChildAdapter } from './adapters/child'
import { createClaudeAdapter } from './adapters/claude'
import { createCodexAdapter } from './adapters/codex'
import { createCursorAdapter } from './adapters/cursor'
import { createFakeAdapter } from './adapters/fake'
import { handleAdapterRequest } from './adapters/requests'
import { createSessionHost } from './adapters/session'
import type { AgentAdapter } from './adapters/types'
import {
  detectProject,
  loadCompiledProject,
  type GraphCompiler,
  type LoadOptions,
  type LoadResult,
  type ReuseMap
} from './compilers'
import { createLoadMemory, type LoadMemory } from './compilers/memory'
import type { PagePartsSource } from './compilers/types'
import {
  createBriefIndex,
  type BriefIndex,
  type SaveBriefsRequest,
  type SaveBriefsResult
} from './briefs'
import { checkedOutBranch, findGitDir } from './briefs/git'
import { createAgentRunHost, type AgentRunHost } from './agent-runs'
import { createChatHost } from './chat'
import { readChatCatalog, readProjectFolder } from './chat-catalog'
import { createCheckpoints } from './checkpoints'
import { HASH_TURN_MS, type SourceHashes } from './graph/sourceHash'
import type { MapStore } from './map-store'
import type { ConnectMcp } from './mcp-client'
import { isBriefsWatchPath, projectRelativePath } from './project'
import { canonicalRoot, outgoingProjectRoot, shouldStopSessionsOnWatchFault } from './project-teardown'
import { folderIdentity, type FolderIdentity } from './run-files'
import { createProjectSearch } from './search'
import {
  addIgnoredNotice,
  addSkills,
  agentsLinkForCheck,
  agentsLinkInGit,
  checkSkills,
  removeSkills
} from './skills'
import { createLoadLog, type LoadReport } from './load-log'
import { SESSION_END_TIMEOUT_MS, SHUTDOWN_END_MS } from './stop-times'
import { watchProject, type ProjectChangeListener, type ProjectWatcher } from './watch'
import { createWorkspaceHost } from './workspace'

export type HostPort = {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  start(): void
  postMessage(message: unknown): void
}

export type HostRuntimeOptions = {
  compilers?: readonly GraphCompiler[]
  load?: (root: string, report?: LoadReport, reuse?: ReuseMap, options?: LoadOptions) => Promise<LoadResult>
  /** Keeps the maps, so a project opens at once the next time. */
  maps?: MapStore
  /** How long a full read waits for the window to ask for the outdated map. */
  refreshWaitMs?: number
  /** Gets a line for each step of loading the map. */
  log?: (line: string) => void
  detect?: (root: string) => ReturnType<typeof detectProject>
  watch?: (
    root: string,
    onChange: ProjectChangeListener,
    debounceMs?: number,
    onError?: (error: Error) => void
  ) => ProjectWatcher
  openTimeoutMs?: number
  detectTimeoutMs?: number
  reloadTimeoutMs?: number
  /** How long newer changes can stop a read before one is finished anyway. */
  maxStaleMs?: number
  agentRuns?: AgentRunHost
  runsDir?: string
  openCommitDeadlineMs?: number
  briefCleanupDelayMs?: number
  briefMarkDelayMs?: number
  gitPollMs?: number
  /** How long to wait before the git folder of the project is looked for again. */
  gitFolderRetryMs?: number
  delegateWaitMs?: number
  connectMcp?: ConnectMcp
  sessionEndTimeoutMs?: number
  adapters?: AgentAdapter[]
  /** The home folder with the user's own skills and MCP servers. */
  home?: string
}

const HEARTBEAT_INTERVAL_MS = 1000
const WATCH_READY_TIMEOUT_MS = 4000
const OPEN_COMPILE_TIMEOUT_MS = 20000
const DETECT_TIMEOUT_MS = 20000
const RELOAD_TIMEOUT_MS = 20000
/** After this long without a new map, a read is finished even when newer changes arrive. */
const MAX_STALE_MS = 3000
const OPEN_COMMIT_DEADLINE_MS = 25000
const GIT_FOLDER_RETRY_MS = 10000
/** A window that did not ask for the outdated map by then got it with the event. */
const REFRESH_WAIT_MS = 1000
/** The window asks for more right after the map, such as the briefs and the skills, and a read holds all of that up. */
const REFRESH_DELAY_MS = 150
/** How often background work looks whether a load has ended. */
const LOAD_CHECK_MS = 20
const MAP_OUTDATED = 'The map is still being updated. Try again in a moment.'
const SKILLS_MOVED = 'The project path now leads to another folder, so nothing was changed. Open the project again.'

type QuietTimer = { restart: () => void; stop: () => void }

/** Runs `end` after `ms` without a restart. A large project can take longer than that, as long as it goes on. */
function whenQuiet(ms: number, end: () => void): QuietTimer {
  let lastAt = performance.now()
  let timer = setTimeout(check, ms)
  function check(): void {
    const left = lastAt + ms - performance.now()
    if (left > 1) {
      timer = setTimeout(check, left)
    } else {
      end()
    }
  }
  return {
    restart() {
      lastAt = performance.now()
    },
    stop: () => clearTimeout(timer)
  }
}

type PendingHashes = { hashes: () => SourceHashes; hashNext?: () => boolean }
/**
 * `read` ends when all pages are read, or when a newer graph or a closed project ended the work. It is null until the work
 * starts. `isSaved` is set for a saved map, whose parts first need all of the code to be read and parsed.
 */
type PublishedParts = { source: PagePartsSource; read: Promise<void> | null; isSaved: boolean }

export function createHostRuntime(options: HostRuntimeOptions = {}): {
  attachPort(nextPort: HostPort): void
  handleRequest(request: HostRequest, receivedAt?: number): Promise<void>
  notifyChanged(root: string, paths: string[]): void
  getSourceHashes(): SourceHashes | null
  saveBriefs(request: SaveBriefsRequest): Promise<SaveBriefsResult>
  /** Ends the agent sessions, and kills the agent processes that do not end by themselves in a short time. */
  stop(): Promise<void>
} {
  const compilers = options.compilers
  const load: NonNullable<HostRuntimeOptions['load']> =
    options.load ??
    ((root, report, reuse, loadOptions) => loadCompiledProject(root, compilers, report, reuse, loadOptions))
  const maps = options.maps
  const detect =
    options.detect ??
    ((root: string) => (compilers ? detectProject(root, compilers) : detectProject(root)))
  const watch = options.watch ?? watchProject
  const openTimeoutMs = options.openTimeoutMs ?? OPEN_COMPILE_TIMEOUT_MS
  const detectTimeoutMs = options.detectTimeoutMs ?? DETECT_TIMEOUT_MS
  const reloadTimeoutMs = options.reloadTimeoutMs ?? RELOAD_TIMEOUT_MS
  const maxStaleMs = options.maxStaleMs ?? MAX_STALE_MS
  const checkpoints = createCheckpoints()
  const agentRuns = options.agentRuns ?? createAgentRunHost({ runsDir: options.runsDir, checkpoints })
  const openCommitDeadlineMs = options.openCommitDeadlineMs ?? OPEN_COMMIT_DEADLINE_MS
  const sessionEndTimeoutMs = options.sessionEndTimeoutMs ?? SESSION_END_TIMEOUT_MS

  let count = 0
  let currentRoot: string | null = null
  let canonicalCurrentRoot: string | null = null
  /** The folder that was at the path when the project was opened. The path can lead to another one later. */
  let currentFolder: FolderIdentity | null = null
  /**
   * Where git keeps the open project, once git has said so. The window asks for the branch every second, so git
   * is only asked again after `retryAt`. The user can run `git init` later, also in a folder of another repository.
   */
  let gitFolder: { root: string; path: string | null; retryAt: number } | null = null

  function currentBranch(): string | null {
    const root = canonicalCurrentRoot
    if (root === null) {
      return null
    }
    if (gitFolder?.root !== root || performance.now() >= gitFolder.retryAt) {
      // No second search starts while this one runs, and the folder from before counts until it ends.
      const found = { root, path: gitFolder?.root === root ? gitFolder.path : null, retryAt: Infinity }
      gitFolder = found
      void findGitDir(root)
        .catch(() => found.path)
        .then((path) => {
          found.path = path
          found.retryAt = performance.now() + (options.gitFolderRetryMs ?? GIT_FOLDER_RETRY_MS)
        })
    }
    return gitFolder.path === null ? null : checkedOutBranch(gitFolder.path)
  }

  let pendingOpenRoot: string | null = null
  let deferredWatchFault: string | null = null
  let watcher: ProjectWatcher | null = null
  let port: HostPort | null = null
  let projectQueue: Promise<void> = Promise.resolve()
  let graphSnapshot: GraphSnapshot | null = null
  /** What the next read of the open project can use again. */
  let memory: { root: string; kept: LoadMemory } | null = null
  /** The loads that run, to stop them when their project is closed. */
  const loads = new Set<AbortController>()
  /** The one of them that a change started. A newer change stops it, unless the map is too old by then. */
  let changeLoad: AbortController | null = null
  let sourceHashes: SourceHashes | null = null
  /** Holds source text of the published graph until its hashes are ready. */
  let pendingHashes: PendingHashes | null = null
  /** The parts of the pages of the published graph. */
  let publishedParts: PublishedParts | null = null
  /** How many requests wait for the parts of a page. */
  let partsRequests = 0
  /** What waits until a full read replaces an outdated map. */
  const graphWaiters = new Set<() => void>()
  let briefIndex: BriefIndex | null = null
  /** Starts the full read that replaces an outdated map. */
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  let loadSeq = 0
  let settledSeq = 0
  let watchSeq = 0
  let reloadQueued = false
  /** Since when there are changes that the map does not show. */
  let staleSince: number | null = null
  let reloadLoop: Promise<void> | null = null
  let reloadRoot: string | null = null
  let reloadWatchSeq = 0
  let closingWatcher: ProjectWatcher | null = null
  let closingRoot: string | null = null
  const watchFailures = new WeakMap<ProjectWatcher, Promise<void>>()
  const resolveWatchFailure = new WeakMap<ProjectWatcher, () => void>()
  const publishListeners = new Set<() => void>()
  const hostId = randomUUID()
  /** What waits for the settings, by the id of its question to the main process. */
  const wantedSetups = new Map<string, (setup: ChatSetup | null) => void>()
  const harnessChildPath = process.env.CARBONIDE_HARNESS_CHILD
  const adapters = options.adapters ?? [
    harnessChildPath
      ? createChildAdapter({
          provider: 'fake',
          capabilities: FAKE_CAPABILITIES,
          modulePath: harnessChildPath
        })
      : createFakeAdapter(),
    whenAdded(createClaudeAdapter(), 'claude'),
    createCodexAdapter(),
    whenAdded(createCursorAdapter(), 'cursor')
  ]
  const sessions = createSessionHost({ blocked: (cwd) => agentRuns.blocksAgents(cwd), adapters })
  /** The sign-ins that wait for the user in the browser. */
  const signIns = new Map<VendorProvider, AbortController>()

  async function signIn(provider: VendorProvider): Promise<AgentResult> {
    const adapter = adapters.find((entry) => entry.provider === provider)
    if (!adapter?.signIn) {
      return { ok: false, error: 'This agent has no sign-in here.' }
    }
    // A second try takes the place of the first, whose page in the browser can be closed.
    signIns.get(provider)?.abort()
    const controller = new AbortController()
    signIns.set(provider, controller)
    try {
      await adapter.signIn(controller.signal)
      return { ok: true }
    } catch (error) {
      return controller.signal.aborted
        ? { ok: false, error: 'The sign-in was canceled.', canceled: true }
        : { ok: false, error: error instanceof Error ? error.message : 'The sign-in did not work. Try again.' }
    } finally {
      if (signIns.get(provider) === controller) {
        signIns.delete(provider)
      }
    }
  }
  const workspace = createWorkspaceHost({
    agentRuns,
    checkpoints,
    projectRoot: () => canonicalCurrentRoot ?? currentRoot,
    openedRoot: () => currentRoot
  })
  const search = createProjectSearch()
  const chat = createChatHost({
    sessions,
    agentRuns,
    checkpoints,
    project: () =>
      currentRoot
        ? {
            root: currentRoot,
            canonicalRoot: canonicalCurrentRoot ?? canonicalRoot(currentRoot)
          }
        : null,
    inProjectQueue,
    publish: (payload) => {
      send({ type: HOST_MESSAGE.event, event: { type: 'chat.event', payload } })
    },
    publishRuns,
    home: options.home,
    delegateWaitMs: options.delegateWaitMs,
    connectMcp: options.connectMcp,
    readSetup: (root) =>
      new Promise((resolve) => {
        const id = randomUUID()
        wantedSetups.set(id, resolve)
        send({ type: HOST_MESSAGE.event, event: { type: 'chat.setup-wanted', payload: { id, root } } })
      })
  })
  sessions.onEvent((event) => {
    if (!chat.take(event)) {
      send({
        type: HOST_MESSAGE.event,
        event: { type: 'adapter.event', payload: event }
      })
    }
  })
  /** The runs for which the window was asked to offer a restart, until their agent has ended. */
  const stuckRuns = new Set<string>()
  /** The ones of them whose refusal is not sent yet. */
  const refusing = new Set<string>()
  sessions.onWorkChanged(publishFreedRuns)

  /**
   * Nothing else about the run has to change, so only this list tells the window that no restart is needed any more. It
   * does not wait for the other requests, which can take long. Before the refusal it would be of no use, because the
   * window only asks once it has that.
   */
  function publishFreedRuns(): void {
    const freed = [...stuckRuns].filter((runId) => {
      const folder = agentRuns.folder(runId)
      return !refusing.has(runId) && (!folder || !sessions.needsRestart(folder))
    })
    if (freed.length === 0) {
      return
    }
    freed.forEach((runId) => stuckRuns.delete(runId))
    publishRuns()
  }

  function refuseBusyRun(id: string, runId: string, busy: { error: string; asksToRestart?: true }): void {
    send({ id, type: 'agent-run.rejected', ...busy })
    refusing.delete(runId)
    publishFreedRuns()
  }
  const heartbeatTimer = setInterval(() => {
    count += 1
    send({
      type: HOST_MESSAGE.event,
      event: { type: 'heartbeat', payload: nowHeartbeat() }
    })
  }, HEARTBEAT_INTERVAL_MS)
  heartbeatTimer.unref?.()

  function nowHeartbeat(): HeartbeatPayload {
    const graph = graphSnapshot && {
      root: graphSnapshot.root,
      generation: graphSnapshot.generation,
      hostId: graphSnapshot.hostId
    }
    return { at: Date.now(), count, graph }
  }

  function send(message: HostResponse | { type: typeof HOST_MESSAGE.event; event: HostEvent }): void {
    port?.postMessage(message)
  }

  function runsForOpenProject(): AgentRunList['runs'] {
    return agentRuns.list().map((listed) => {
      const run = stuckRuns.has(listed.id) ? { ...listed, needsRestart: true } : listed
      const relation = currentRoot ? agentRuns.relation(run.id, currentRoot) : null
      if (currentRoot && (relation === 'own' || relation === 'moved')) {
        return { ...run, projectRoot: currentRoot }
      }
      // A link can be pointed at another project after the run started. Its old path no longer names this run's project.
      if (currentRoot && run.projectRoot === currentRoot) {
        return { ...run, projectRoot: run.canonicalRoot }
      }
      return run
    })
  }

  // With no project open the window lists every run, so any of them can be stopped or discarded.
  // A run whose project folder is gone can be stopped or discarded from any project.
  function runBelongsToOtherProject(runId: string): boolean {
    return currentRoot !== null && agentRuns.relation(runId, currentRoot) === 'other'
  }

  /** An agent that is still writing would change the files that Stop, Accept or Discard work with. */
  async function endRunSessions(runId: string): Promise<{ error: string; asksToRestart?: true } | null> {
    const folder = agentRuns.folder(runId)
    if (!folder || (await sessions.stopSessionsIn([folder], { timeoutMs: sessionEndTimeoutMs }))) {
      return null
    }
    const error = 'The agent did not stop in time, so nothing was changed. Try again in a moment.'
    if (!sessions.needsRestart(folder)) {
      return { error }
    }
    // The window compares later lists with this one, so it has to arrive before the answer.
    stuckRuns.add(runId)
    refusing.add(runId)
    publishRuns()
    return { error, asksToRestart: true }
  }

  /**
   * Cancels the sessions in a project and in its runs, and gives them `timeoutMs` to end. Later sessions belong to
   * whoever started them. An agent that does not end must not keep the user in the project, so this does not fail.
   * Stop, Accept and Discard check again, and refuse while a session still works in the run's folder.
   * The chats stay, because an open that fails goes back to this project and its rail needs the end of the turn.
   */
  async function endProjectSessions(root: string, timeoutMs = sessionEndTimeoutMs): Promise<void> {
    await sessions.stopSessionsIn([root, ...agentRuns.foldersOf(root)], {
      timeoutMs,
      startedBefore: sessions.nextRunId()
    })
  }

  function publishRuns(): AgentRunList {
    const payload = { runs: runsForOpenProject() }
    send({
      type: HOST_MESSAGE.event,
      event: { type: 'agent-run.updated', payload }
    })
    return payload
  }

  function clearGraph(): void {
    graphSnapshot = null
    sourceHashes = null
    pendingHashes = null
    publishedParts = null
    memory = null
    noteGraphSettled()
  }

  /** What earlier reads of a project found out. After a start of the app, that is what was saved with its map. */
  function memoryOf(root: string): LoadMemory {
    if (memory?.root !== root) {
      memory = { root, kept: createLoadMemory(() => maps?.readRemembered(canonicalRoot(root)) ?? null) }
    }
    return memory.kept
  }

  /** Hashes of the published graph. A call before the background work is done finishes it at once. */
  function getSourceHashes(): SourceHashes | null {
    if (pendingHashes) {
      sourceHashes = pendingHashes.hashes()
      pendingHashes = null
    }
    return sourceHashes
  }

  /**
   * Gives background work for the published graph its turn. While it is still needed, it waits for a running load. Work
   * for an older graph gets its turn at once, so it can end and let go of the source text.
   */
  function inBackground(isNeeded: () => boolean, work: () => void): void {
    setImmediate(() => {
      if (isNeeded() && [...loads].some(({ signal }) => !signal.aborted)) {
        setTimeout(() => inBackground(isNeeded, work), LOAD_CHECK_MS)
      } else {
        work()
      }
    })
  }

  /** Hashes in short turns, so the source text is released even if nobody asks for a hash. */
  function hashInBackground(pending: PendingHashes): void {
    // A newer graph, a closed project or a call to getSourceHashes ends this work.
    const isNeeded = (): boolean => pendingHashes === pending
    inBackground(isNeeded, () => {
      const turnEnd = performance.now() + HASH_TURN_MS
      while (isNeeded()) {
        if (!pending.hashNext?.()) {
          getSourceHashes()
        } else if (performance.now() >= turnEnd) {
          hashInBackground(pending)
          return
        }
      }
    })
  }

  /** Reads the pages in short turns, as with the hashes, so the source text is released even if nobody asks for parts. */
  function readPartsInBackground(source: PagePartsSource): Promise<void> {
    // A newer graph or a closed project ends this work.
    const isNeeded = (): boolean => publishedParts?.source === source
    return new Promise((resolve) => {
      function takeTurn(): void {
        const turnEnd = performance.now() + HASH_TURN_MS
        while (isNeeded()) {
          try {
            if (!source.readNext()) {
              break
            }
          } catch {
            // The map works without the parts, so the graph stays.
            publishedParts = null
            break
          }
          if (performance.now() >= turnEnd) {
            inBackground(isNeeded, takeTurn)
            return
          }
        }
        resolve()
      }
      inBackground(isNeeded, takeTurn)
    })
  }

  /**
   * Waits until the pages are read. When a newer graph comes meanwhile, the answer is about that one. An outdated map has
   * no parts, so the answer waits for the full read that replaces it. Until the answer, the next read for a change waits
   * for the parts of the current map, unless that is a saved one.
   */
  async function pagePartsOf(page: string): Promise<PagePartsAnswer | null> {
    partsRequests += 1
    try {
      while (graphSnapshot) {
        const snapshot: GraphSnapshot = graphSnapshot
        if (snapshot.outdated) {
          const settled = new Promise<void>((resolve) => graphWaiters.add(resolve))
          refreshOutdated(REFRESH_DELAY_MS)
          await settled
          if (graphSnapshot === snapshot) {
            // The full read failed.
            return null
          }
          continue
        }
        const current: PublishedParts | null = publishedParts
        if (!current) {
          return null
        }
        current.read ??= readPartsInBackground(current.source)
        await current.read
        if (publishedParts === current && current.source.isStale?.()) {
          // A file changed after the saved map was opened, so the map needs a full read as well.
          if (graphSnapshot === snapshot) {
            graphSnapshot = { ...snapshot, outdated: true }
            // The full read can fail, and then the window has to know that its map is an old one.
            send({ type: HOST_MESSAGE.event, event: { type: 'graph.updated', payload: graphSnapshot } })
          }
        } else if (publishedParts === current) {
          const parts = current.source.of(page)
          return parts && { root: snapshot.root, generation: snapshot.generation, hostId, parts }
        }
      }
      return null
    } finally {
      partsRequests -= 1
    }
  }

  /** Tells what waits for a full read that the graph was replaced or closed, or that the read failed. */
  function noteGraphSettled(): void {
    const waiting = [...graphWaiters]
    graphWaiters.clear()
    waiting.forEach((resolve) => resolve())
  }

  function openBriefs(root: string): BriefIndex {
    briefIndex ??= createBriefIndex({
      root,
      hostId,
      graph: () => (graphSnapshot?.root === root ? graphSnapshot : null),
      publish: (snapshot) => {
        send({
          type: HOST_MESSAGE.event,
          event: { type: 'briefs.updated', payload: snapshot }
        })
      },
      onGitMoved: reloadBriefs,
      cleanupDelayMs: options.briefCleanupDelayMs,
      markDelayMs: options.briefMarkDelayMs,
      gitPollMs: options.gitPollMs
    })
    return briefIndex
  }

  /** While the graph is loading, its publish reloads the briefs afterwards. */
  function reloadBriefs(): void {
    if (!reloadQueued && !(reloadLoop && reloadWatchSeq === watchSeq)) {
      void briefIndex?.refresh()
    }
  }

  /** Gives the saved map of a project, with the number of files that changed since. */
  function savedMap(root: string): ReuseMap | undefined {
    if (!maps) {
      return undefined
    }
    return (files) => {
      const saved = maps.read(canonicalRoot(root))
      // An empty map would say that the project has no code, and without code a full read takes no time.
      if (!saved || saved.graph.nodes.length === 0) {
        return null
      }
      const paths = new Set([...files.keys(), ...saved.files.keys()])
      const changed = [...paths].filter((path) => files.get(path) !== saved.files.get(path)).length
      return { ok: true, graph: saved.graph, unreadable: saved.unreadable, changed }
    }
  }

  /** A read keeps this process busy, so it waits until the open is answered and the window has the outdated map. */
  function refreshOutdated(waitMs: number): void {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      const isReading = reloadQueued || (reloadLoop !== null && reloadWatchSeq === watchSeq)
      if (!graphSnapshot?.outdated || isReading) {
        return
      }
      if (pendingOpenRoot !== null) {
        refreshOutdated(waitMs)
      } else {
        scheduleReload(graphSnapshot.root)
      }
    }, waitMs)
  }

  function invalidateLoads(): void {
    clearTimeout(refreshTimer)
    loads.forEach((load) => load.abort())
    loadSeq += 1
    reloadQueued = false
    staleSince = null
    watchSeq += 1
  }

  function notePublished(): void {
    for (const listener of publishListeners) {
      listener()
    }
  }

  /** `onProgress` runs after each step of the load. With `timeoutMs`, it fails after that long without one. */
  async function publishGraph(
    root: string,
    keepLastOnFailure: boolean,
    { timeoutMs, onProgress, controller = new AbortController() }: {
      timeoutMs?: number
      onProgress?: () => void
      controller?: AbortController
    } = {}
  ): Promise<boolean> {
    const seq = ++loadSeq
    const owner = watchSeq
    briefIndex?.graphLoading()
    const isReload = graphSnapshot?.root === root
    if (!isReload) {
      send({ type: HOST_MESSAGE.event, event: { type: 'graph.opening' } })
    }
    const log = createLoadLog(options.log ?? (() => undefined), { name: basename(root), isReload })
    let loaded: LoadResult
    let quiet: QuietTimer | undefined
    let timedOut = false
    const report: LoadReport = (...step) => {
      log.report(...step)
      quiet?.restart()
      onProgress?.()
    }
    loads.add(controller)
    try {
      loaded = await Promise.race([
        // While the project is open, the map on screen is newer than the saved one.
        load(root, report, graphSnapshot?.root === root ? undefined : savedMap(root), {
          memory: memoryOf(root),
          signal: controller.signal
        }).catch((error: unknown) => ({
          ok: false as const,
          error: error instanceof Error ? error.message : 'The project graph could not be loaded.'
        })),
        ...(timeoutMs
          ? [
              new Promise<LoadResult>((resolve) => {
                quiet = whenQuiet(timeoutMs, () => {
                  timedOut = true
                  controller.abort()
                  resolve({
                    ok: false,
                    error: 'The project graph could not be loaded in time.'
                  })
                })
              })
            ]
          : [])
      ])
    } finally {
      quiet?.stop()
      loads.delete(controller)
    }
    if (!loaded.ok && loaded.isStopped) {
      // A newer load takes its place, or its project was closed.
      return false
    }
    log.end(
      loaded.ok
        ? {
            nodes: loaded.graph.nodes.length,
            edges: loaded.graph.edges.length,
            changed: loaded.changed,
            parsed: loaded.parsed
          }
        : { error: loaded.error }
    )
    if (owner !== watchSeq || currentRoot !== root) {
      return false
    }
    if (!loaded.ok) {
      if (seq !== loadSeq) {
        return false
      }
      if (!keepLastOnFailure) {
        clearGraph()
      }
      settledSeq = seq
      if (timedOut) {
        loadSeq += 1
        settledSeq = loadSeq
      }
      send({
        type: HOST_MESSAGE.event,
        event: { type: 'graph.failed', payload: { root, error: loaded.error } }
      })
      noteGraphSettled()
      void briefIndex?.refresh(false)
      return false
    }
    if (seq < settledSeq) {
      return false
    }
    settledSeq = seq
    generation += 1
    // Changes that came during this read may not be in its map.
    staleSince = reloadQueued ? performance.now() : null
    sourceHashes = null
    pendingHashes = loaded.hashes ? { hashes: loaded.hashes, hashNext: loaded.hashNext } : null
    const isOutdated = (loaded.changed ?? 0) > 0
    graphSnapshot = {
      root,
      generation,
      hostId,
      graph: loaded.graph,
      unreadable: loaded.unreadable,
      ...(isOutdated ? { outdated: true as const } : {})
    }
    publishedParts = loaded.parts
      ? { source: loaded.parts, read: null, isSaved: loaded.changed !== undefined }
      : null
    // The parts of a saved map would parse all of the code, so they wait until someone asks.
    if (publishedParts && !publishedParts.isSaved) {
      publishedParts.read = readPartsInBackground(publishedParts.source)
    }
    send({
      type: HOST_MESSAGE.event,
      event: { type: 'graph.updated', payload: graphSnapshot }
    })
    notePublished()
    noteGraphSettled()
    if (isOutdated) {
      // The briefs wait for the new map. With this one they would be compared with code that it does not know.
      refreshOutdated(options.refreshWaitMs ?? REFRESH_WAIT_MS)
      return true
    }
    // The hashes of a saved map would parse all of the code, so they wait until someone asks.
    if (pendingHashes && loaded.changed === undefined) {
      hashInBackground(pendingHashes)
    }
    if (loaded.files) {
      const { graph, unreadable, files, remembered } = loaded
      maps?.save(canonicalRoot(root), { graph, unreadable, files, remembered })
    }
    // A newer load can be running already. Its own result decides then.
    void openBriefs(root).refresh(seq === loadSeq)
    return true
  }

  function scheduleReload(root: string): void {
    reloadQueued = true
    staleSince ??= performance.now()
    if (reloadLoop && reloadWatchSeq === watchSeq) {
      // Its result would be old already. What it found out until now is used again. With steady changes no read would
      // ever finish, so after a while one does, and the next one follows it.
      if (performance.now() - staleSince < maxStaleMs) {
        changeLoad?.abort()
      }
      return
    }
    const owner = watchSeq
    reloadWatchSeq = owner
    reloadRoot = root
    const loop = runReloadLoop(root, owner).finally(() => {
      if (reloadLoop !== loop) {
        return
      }
      reloadLoop = null
      reloadRoot = null
      if (reloadQueued && currentRoot) {
        scheduleReload(currentRoot)
      }
    })
    reloadLoop = loop
  }

  function watchStillOwns(root: string, expected: ProjectWatcher): boolean {
    return watcher === expected && currentRoot === root && !expected.failed()
  }

  async function runReloadLoop(root: string, owner: number): Promise<void> {
    while (reloadQueued && currentRoot === root && watchSeq === owner) {
      if (partsRequests > 0 && publishedParts?.read && !publishedParts.isSaved) {
        // The next read would replace this map, and the work for its parts would start again. A saved map is replaced only
        // once, and its parts would take longer than that read.
        await publishedParts.read
        if (currentRoot !== root || watchSeq !== owner) {
          return
        }
      }
      reloadQueued = false
      const controller = new AbortController()
      changeLoad = controller
      await publishGraph(root, true, { timeoutMs: reloadTimeoutMs, controller })
      if (changeLoad === controller) {
        changeLoad = null
      }
    }
  }

  async function closeWatcher(): Promise<void> {
    invalidateLoads()
    search.cancel()
    const closing = watcher
    const root = currentRoot
    watcher = null
    currentRoot = null
    canonicalCurrentRoot = null
    currentFolder = null
    gitFolder = null
    clearGraph()
    briefIndex?.close()
    briefIndex = null
    closingWatcher = closing
    closingRoot = root
    try {
      if (closing) {
        await closing.close()
      }
    } finally {
      if (closingWatcher === closing) {
        closingWatcher = null
        closingRoot = null
      }
    }
  }

  async function applyDeferredWatchFault(): Promise<void> {
    if (!deferredWatchFault) {
      return
    }
    const ending = endProjectSessions(deferredWatchFault)
    await closeWatcher()
    await ending
  }

  function trackWatchFailure(nextWatcher: ProjectWatcher): void {
    let resolve: () => void = () => undefined
    const failed = new Promise<void>((done) => {
      resolve = done
    })
    watchFailures.set(nextWatcher, failed)
    resolveWatchFailure.set(nextWatcher, resolve)
    if (nextWatcher.failed()) {
      resolve()
    }
  }

  async function publishUntilOwned(
    root: string,
    expected: ProjectWatcher
  ): Promise<'owned' | 'lost' | 'timeout'> {
    let quiet: QuietTimer | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      quiet = whenQuiet(openTimeoutMs, () => resolve('timeout'))
    })
    const published = publishGraph(root, false, { onProgress: () => quiet?.restart() })
    const failed = watchFailures.get(expected) ?? Promise.resolve()
    let resolvePublished: (() => void) | undefined
    const anyPublished = new Promise<'published'>((resolve) => {
      resolvePublished = () => resolve('published')
    })
    const onPublished = (): void => {
      if (watchStillOwns(root, expected) && graphSnapshot?.root === root) {
        resolvePublished?.()
      }
    }
    publishListeners.add(onPublished)
    if (graphSnapshot?.root === root && watchStillOwns(root, expected)) {
      onPublished()
    }
    try {
      const winner = await Promise.race([
        published.then(() => 'settled' as const),
        anyPublished,
        failed.then(() => 'failed' as const),
        timeout
      ])
      if (winner === 'timeout') {
        return 'timeout'
      }
      if (!watchStillOwns(root, expected)) {
        return 'lost'
      }
      if (winner === 'settled') {
        await published
      }
      return watchStillOwns(root, expected) ? 'owned' : 'lost'
    } finally {
      publishListeners.delete(onPublished)
      quiet?.stop()
    }
  }

  async function handleRequest(request: HostRequest, receivedAt = Date.now()): Promise<void> {
    if (request.type === 'heartbeat') {
      send({ id: request.id, type: 'heartbeat', payload: nowHeartbeat() })
      return
    }

    if (request.type === 'chat.options') {
      const adapters = await Promise.all(
        VENDOR_PROVIDERS.map((provider) => sessions.describe(provider, { refresh: true }))
      )
      send({ id: request.id, type: 'chat.options', adapters })
      return
    }

    if (request.type === 'chat.sign-in') {
      send({ id: request.id, type: 'chat.signed-in', result: await signIn(request.provider) })
      return
    }

    if (request.type === 'chat.cancel-sign-in') {
      signIns.get(request.provider)?.abort()
      send({ id: request.id, type: 'chat.done', result: { ok: true } })
      return
    }

    if (request.type === 'chat.limits') {
      const windows = await sessions.usageLimits(request.provider, request.model ?? null)
      send({ id: request.id, type: 'chat.limits', windows })
      return
    }

    if (request.type === 'chat.send') {
      const { id, type: _type, ...message } = request
      send({ id, type: 'chat.done', result: await chat.send(message) })
      return
    }

    if (request.type === 'chat.steer') {
      send({ id: request.id, type: 'chat.done', result: await chat.steer(request) })
      return
    }

    if (request.type === 'chat.control') {
      send({ id: request.id, type: 'chat.done', result: await chat.control(request) })
      return
    }

    if (request.type === 'chat.catalog' || request.type === 'chat.folder') {
      if (request.root !== currentRoot) {
        send({ id: request.id, type: 'chat.catalog-rejected', error: 'That project is not open.' })
        return
      }
      if (request.type === 'chat.folder') {
        const listing = await readProjectFolder(currentRoot, request.folder, request.limit)
        send({ id: request.id, type: 'chat.folder', listing })
        return
      }
      const catalog = await readChatCatalog(currentRoot, options.home)
      send({ id: request.id, type: 'chat.cataloged', catalog })
      return
    }

    if (request.type === 'search.cancel') {
      search.cancel()
      send({ id: request.id, type: 'search.done', result: { ok: false, canceled: true } })
      return
    }

    if (request.type === 'search.find') {
      const { id, root, text, matchCase, wholeWord } = request
      const folder = root === currentRoot ? canonicalCurrentRoot : null
      const result =
        folder === null
          ? ({ ok: false, canceled: false, error: 'That project is not open.' } as const)
          : await search.find(folder, { text, matchCase, wholeWord })
      send({ id, type: 'search.done', result })
      return
    }

    if (request.type === 'chat.agent') {
      send({ id: request.id, type: 'chat.agent', result: await chat.agent(request.chatId) })
      return
    }

    if (request.type === 'chat.stop') {
      send({ id: request.id, type: 'chat.done', result: chat.stop(request.chatId) })
      return
    }

    if (request.type === 'chat.answer') {
      send({ id: request.id, type: 'chat.done', result: chat.answer(request) })
      return
    }

    if (request.type === 'chat.rewind') {
      send({ id: request.id, type: 'chat.rewound', result: await chat.rewind(request) })
      return
    }

    if (request.type === 'workspace') {
      send({ id: request.id, type: 'workspace', result: workspace.handle(request.call) })
      return
    }

    if (request.type === 'chat.setup') {
      wantedSetups.get(request.id)?.(request.setup)
      wantedSetups.delete(request.id)
      send({ id: request.id, type: 'chat.done', result: { ok: true } })
      return
    }

    if (request.type === 'chat.app') {
      send({ id: request.id, type: 'chat.app-done', result: await chat.app(request) })
      return
    }

    if (isAdapterHostRequest(request)) {
      send(await handleAdapterRequest(sessions, request))
      return
    }

    if (request.type === 'project.get') {
      send({
        id: request.id,
        type: 'project.state',
        root: currentRoot,
        canonicalRoot: canonicalCurrentRoot,
        folder: currentFolder,
        branch: currentBranch()
      })
      return
    }

    if (request.type === 'graph.get') {
      send({ id: request.id, type: 'graph.state', snapshot: graphSnapshot })
      if (graphSnapshot?.outdated) {
        refreshOutdated(REFRESH_DELAY_MS)
      }
      return
    }

    if (request.type === 'graph.parts') {
      send({ id: request.id, type: 'graph.parts', answer: await pagePartsOf(request.page) })
      return
    }

    if (request.type === 'briefs.get') {
      send({ id: request.id, type: 'briefs.state', snapshot: briefIndex?.snapshot() ?? null })
      return
    }

    if (request.type === 'briefs.confirm') {
      send({ id: request.id, type: 'briefs.confirmed', result: await confirmBrief(request) })
      return
    }

    if (isSkillsHostRequest(request)) {
      send(await handleSkills(request.id, request))
      return
    }

    if (request.type === 'project.close') {
      const releasedRoot = canonicalCurrentRoot ?? (currentRoot ? canonicalRoot(currentRoot) : null)
      const ending = releasedRoot ? endProjectSessions(releasedRoot) : null
      await closeWatcher()
      await ending
      // As when another project opens, the chats go last, so their threads still get the end of the turn.
      chat.releaseOthers(null)
      send({ id: request.id, type: 'project.closed' })
      publishRuns()
      return
    }

    if (request.type === 'agent-run.list') {
      try {
        send({
          id: request.id,
          type: 'agent-run.state',
          runs: runsForOpenProject(),
          unreadable: agentRuns.unreadable()
        })
      } catch (error) {
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: error instanceof Error ? error.message : 'The agent runs could not be listed.'
        })
      }
      return
    }

    if (request.type === 'agent-run.start') {
      if (!currentRoot) {
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: 'Open a project before starting an agent run.'
        })
        return
      }
      try {
        const started = agentRuns.start(currentRoot)
        if (!started.ok) {
          send({ id: request.id, type: 'agent-run.rejected', error: started.error })
          return
        }
        publishRuns()
        send({ id: request.id, type: 'agent-run.started', run: started.run })
      } catch (error) {
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: error instanceof Error ? error.message : 'The agent run could not be started.'
        })
      }
      return
    }

    if (request.type === 'agent-run.stop') {
      try {
        if (runBelongsToOtherProject(request.runId)) {
          send({
            id: request.id,
            type: 'agent-run.rejected',
            error: 'Open the project that this run belongs to before stopping it.'
          })
          return
        }
        const busy = await endRunSessions(request.runId)
        if (busy) {
          refuseBusyRun(request.id, request.runId, busy)
          return
        }
        const stopped = agentRuns.stop(request.runId, currentRoot)
        if (!stopped.ok) {
          send({ id: request.id, type: 'agent-run.rejected', error: stopped.error })
          return
        }
        // Without edits there is nothing to review.
        agentRuns.clear(request.runId)
        publishRuns()
        send({ id: request.id, type: 'agent-run.updated', run: stopped.run })
      } catch (error) {
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: error instanceof Error ? error.message : 'The agent run could not be stopped.'
        })
      }
      return
    }

    if (request.type === 'agent-run.accept') {
      try {
        // Accept itself explains why it refuses a run of another project. That run's agent keeps working.
        const busy =
          currentRoot && !runBelongsToOtherProject(request.runId) ? await endRunSessions(request.runId) : null
        if (busy) {
          refuseBusyRun(request.id, request.runId, busy)
          return
        }
        const accepted = agentRuns.accept(request.runId, currentRoot)
        if (!accepted.ok) {
          publishRuns()
          const { error, discardToken } = accepted
          send({ id: request.id, type: 'agent-run.rejected', error, ...(discardToken ? { discardToken } : {}) })
          return
        }
        publishRuns()
        send({ id: request.id, type: 'agent-run.accepted', run: accepted.run, changed: accepted.changed })
      } catch (error) {
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: error instanceof Error ? error.message : 'The agent run could not be accepted.'
        })
      }
      return
    }

    if (request.type === 'agent-run.discard') {
      try {
        if (runBelongsToOtherProject(request.runId)) {
          send({
            id: request.id,
            type: 'agent-run.rejected',
            error: 'Open the project that this run belongs to before discarding it.'
          })
          return
        }
        const busy = await endRunSessions(request.runId)
        if (busy) {
          refuseBusyRun(request.id, request.runId, busy)
          return
        }
        const { runId, copyQuestionShown, discardToken: shownToken } = request
        const discarded = agentRuns.discard(runId, copyQuestionShown === true, shownToken, currentRoot)
        if (!discarded.ok) {
          publishRuns()
          const { error, asksAboutCopy, discardToken } = discarded
          send({
            id: request.id,
            type: 'agent-run.rejected',
            error,
            ...(asksAboutCopy ? { asksAboutCopy } : {}),
            ...(discardToken ? { discardToken } : {})
          })
          return
        }
        publishRuns()
        send({ id: request.id, type: 'agent-run.discarded' })
      } catch (error) {
        publishRuns()
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: error instanceof Error ? error.message : 'The agent run could not be discarded.'
        })
      }
      return
    }

    const openMarker = sessions.nextRunId()
    const attemptedCanonical = canonicalRoot(request.path)
    const attemptedFolder = folderIdentity(attemptedCanonical)
    let check: Awaited<ReturnType<typeof detect>>
    let detectTimer: ReturnType<typeof setTimeout> | undefined
    try {
      check = await Promise.race([
        detect(request.path),
        new Promise<never>((_, reject) => {
          detectTimer = setTimeout(() => {
            reject(new Error('The project could not be opened in time.'))
          }, detectTimeoutMs)
        })
      ])
    } catch (error) {
      sessions.stopSessionsStartedIn(
        openMarker,
        attemptedCanonical,
        canonicalCurrentRoot
      )
      send({
        id: request.id,
        type: 'project.rejected',
        error: error instanceof Error ? error.message : 'The project could not be opened.'
      })
      return
    } finally {
      if (detectTimer) {
        clearTimeout(detectTimer)
      }
    }
    if (!check.ok) {
      sessions.stopSessionsStartedIn(
        openMarker,
        attemptedCanonical,
        canonicalCurrentRoot
      )
      send({ id: request.id, type: 'project.rejected', error: check.error, code: check.code })
      return
    }

    const stopAttemptedRuns = (): void => {
      sessions.stopSessionsStartedIn(openMarker, attemptedCanonical, canonicalCurrentRoot)
      const currentCanonical = canonicalRoot(request.path)
      if (currentCanonical !== attemptedCanonical) {
        sessions.stopSessionsStartedIn(openMarker, currentCanonical, canonicalCurrentRoot)
      }
    }
    const pathChanged = (): boolean => canonicalRoot(request.path) !== attemptedCanonical
    if (pathChanged()) {
      stopAttemptedRuns()
      send({
        id: request.id,
        type: 'project.rejected',
        error: 'The project path changed while it was opening.'
      })
      return
    }

    pendingOpenRoot = request.path
    deferredWatchFault = null
    try {
      let nextWatcher: ProjectWatcher
      try {
        nextWatcher = await startWatch(request.path)
      } catch (error) {
        await applyDeferredWatchFault()
        sessions.stopSessionsStartedIn(openMarker, attemptedCanonical, canonicalCurrentRoot)
        send({
          id: request.id,
          type: 'project.rejected',
          error: error instanceof Error ? error.message : 'The project could not be watched.'
        })
        return
      }

      if (pathChanged()) {
        await nextWatcher.close()
        await applyDeferredWatchFault()
        stopAttemptedRuns()
        send({
          id: request.id,
          type: 'project.rejected',
          error: 'The project path changed while it was opening.'
        })
        return
      }

      const previousRoot = currentRoot
      const previousCanonical = canonicalCurrentRoot
      const previousFolder = currentFolder
      const releasePrevious = async (): Promise<void> => {
        if (previousCanonical && previousCanonical !== canonicalCurrentRoot) {
          // The caller stops waiting for its answer at the deadline.
          const left = (request.deadline ?? receivedAt + openCommitDeadlineMs) - Date.now()
          await endProjectSessions(previousCanonical, Math.max(0, Math.min(sessionEndTimeoutMs, left - 500)))
        }
      }
      const returnToPrevious = async (): Promise<void> => {
        if (previousRoot && previousCanonical) {
          await restoreWatch(previousRoot, previousCanonical, previousFolder)
        }
        await releasePrevious()
      }
      await closeWatcher()
      if (nextWatcher.failed()) {
        await nextWatcher.close()
        await returnToPrevious()
        sessions.stopSessionsStartedIn(openMarker, attemptedCanonical, canonicalCurrentRoot)
        send({
          id: request.id,
          type: 'project.rejected',
          error: 'The project could not be watched.'
        })
        return
      }
      currentRoot = request.path
      canonicalCurrentRoot = attemptedCanonical
      currentFolder = attemptedFolder
      watcher = nextWatcher
      const opened = await publishUntilOwned(request.path, nextWatcher)
      const lateCommit =
        typeof request.deadline === 'number'
          ? Date.now() > request.deadline
          : Date.now() - receivedAt > openCommitDeadlineMs
      const lostProject = (): string | null =>
        !watchStillOwns(request.path, nextWatcher)
          ? 'The project could not be watched.'
          : pathChanged()
            ? 'The project path changed while it was opening.'
            : null
      let problem =
        opened === 'timeout' || (opened === 'owned' && lateCommit)
          ? 'The project could not be opened in time.'
          : lostProject()
      if (!problem) {
        await releasePrevious()
        // The watcher can fail, and a link can be changed, while the sessions of the previous project end.
        problem = lostProject()
      }
      if (problem) {
        if (watcher === nextWatcher) {
          await closeWatcher()
        }
        await returnToPrevious()
        stopAttemptedRuns()
        send({ id: request.id, type: 'project.rejected', error: problem })
        return
      }
      chat.releaseOthers(canonicalCurrentRoot)
      send({
        id: request.id,
        type: 'project.opened',
        root: request.path,
        canonicalRoot: attemptedCanonical,
        folder: attemptedFolder
      })
    } finally {
      pendingOpenRoot = null
      deferredWatchFault = null
    }
    publishRuns()
  }

  /** Always answers, because the window waits without a time limit. */
  async function confirmBrief(request: {
    root: string
    node: string
    line: string
    revision: number
    hostId: string
  }): Promise<BriefConfirmResult> {
    if (request.hostId !== hostId) {
      // The revisions start again with each host, so this one can have other briefs with the same revision.
      return { ok: false, error: 'The background process was restarted, so the briefs were read again. Look at the brief again first.' }
    }
    try {
      // An open or an Accept that was asked for before this request has to finish first.
      const index = await inProjectQueue(() => (request.root === currentRoot ? briefIndex : null))
      if (graphSnapshot?.root === request.root && graphSnapshot.outdated) {
        return { ok: false, error: MAP_OUTDATED }
      }
      return index
        ? await index.confirm(request.node, request.line, request.revision)
        : { ok: false, error: 'That project is no longer open.' }
    } catch {
      return { ok: false, error: 'The brief could not be saved.' }
    }
  }

  /** Always answers, because the window waits without a time limit. */
  async function handleSkills(id: string, request: SkillsHostRequest): Promise<HostResponse> {
    try {
      return await answerSkills(id, request)
    } catch {
      // The project can become unreadable at any time. Failed writes have their own answer, so nothing was changed here.
      return request.type === 'skills.check'
        ? { id, type: 'skills.state', state: { error: SKILLS_CHECK_FAILED } }
        : { id, type: 'skills.done', result: { ok: false, changed: [], error: `${SKILLS_CHECK_FAILED} Nothing was changed.` } }
    }
  }

  /**
   * The window can show another project by now, and only the open one may be read or changed. Git can take long, so it
   * runs outside the project queue, where it would hold up Stop, Close and Open. The queue is entered for the rest, and
   * each time the project is checked again. So this must not be called from the queue itself.
   */
  async function answerSkills(id: string, request: SkillsHostRequest): Promise<HostResponse> {
    const { root } = request
    // An open that was asked for before this request has to finish first.
    const folder = await inProjectQueue(() => (root === currentRoot ? canonicalCurrentRoot : null))
    if (request.type === 'skills.check') {
      return { id, type: 'skills.state', state: folder === null ? null : await checkOpenSkills(root, folder) }
    }
    const linkInGit = folder === null ? null : await agentsLinkInGit(folder)
    const result = await inProjectQueue((): SkillsResult => {
      const refuse = (error: string): SkillsResult => ({ ok: false, changed: [], error })
      const place = folder === null ? 'closed' : skillsPlace(root, folder)
      if (place !== 'open') {
        return refuse(place === 'moved' ? SKILLS_MOVED : 'That project is no longer open.')
      }
      if (request.folder !== folder) {
        // The link was changed and the project was opened again while the question was on screen.
        return refuse('The question was about another folder, so nothing was changed. Choose the command again.')
      }
      return request.type === 'skills.add'
        ? addSkills(root, request.changes, linkInGit)
        : removeSkills(root, request.changes, linkInGit)
    })
    return { id, type: 'skills.done', result }
  }

  async function checkOpenSkills(root: string, folder: string): Promise<SkillsState | SkillsRefusal | null> {
    const whileOpen = <T>(work: () => T): Promise<T | SkillsRefusal | null> =>
      inProjectQueue(() => {
        const place = skillsPlace(root, folder)
        return place === 'open' ? work() : place === 'moved' ? { error: SKILLS_MOVED } : null
      })
    const linkInGit = await agentsLinkForCheck(folder)
    const seen = await whileOpen(() => checkSkills(root, linkInGit))
    if (!seen || 'error' in seen) {
      return seen
    }
    const state = await addIgnoredNotice(seen)
    return whileOpen(() => state)
  }

  /**
   * Whether `root` is still open and leads to the `folder` that git was asked about. It can be a link that leads to
   * another folder by now, and the user can also have opened it again since then.
   */
  function skillsPlace(root: string, folder: string): 'open' | 'moved' | 'closed' {
    if (root !== currentRoot) {
      return 'closed'
    }
    return canonicalCurrentRoot === folder && canonicalRoot(root) === folder ? 'open' : 'moved'
  }

  async function startWatch(path: string): Promise<ProjectWatcher> {
    const nextWatcher = watch(
      path,
      (paths, forMap) => {
        notifyChanged(path, paths, nextWatcher, forMap)
      },
      undefined,
      () => {
        resolveWatchFailure.get(nextWatcher)?.()
        if (watcher === nextWatcher) {
          const failedRoot = canonicalCurrentRoot ?? outgoingProjectRoot(currentRoot, null)
          if (failedRoot && !shouldStopSessionsOnWatchFault(failedRoot, pendingOpenRoot)) {
            deferredWatchFault = failedRoot
            return
          }
          if (failedRoot) {
            void endProjectSessions(failedRoot)
          }
          void closeWatcher()
        }
      }
    )
    trackWatchFailure(nextWatcher)
    try {
      await waitForWatcher(nextWatcher)
      if (nextWatcher.failed()) {
        throw new Error('The project could not be watched.')
      }
      return nextWatcher
    } catch (error) {
      await nextWatcher.close()
      throw error
    }
  }

  function notifyChanged(
    path: string,
    paths: string[],
    expectedWatcher: ProjectWatcher | null = watcher,
    forMap: string[] = paths
  ): void {
    const live = watcher === expectedWatcher && currentRoot === path
    const retiring = closingWatcher === expectedWatcher && closingRoot === path
    if (!live && !retiring) {
      return
    }
    const isSource = (changed: string): boolean => !isBriefsWatchPath(path, changed)
    const sources = paths.filter(isSource)
    if (sources.length > 0) {
      send({
        type: HOST_MESSAGE.event,
        event: { type: 'project.changed', payload: { root: path, paths: sources } }
      })
    }
    if (!live) {
      return
    }
    const mapSources = forMap.filter(isSource)
    if (mapSources.length > 0) {
      briefIndex?.sourcesChanged(mapSources.flatMap((source) => projectRelativePath(path, source) ?? []))
      // The briefs of this batch are read after the new graph is published.
      scheduleReload(path)
      sessions.noteProjectChanged(mapSources)
    } else if (sources.length < paths.length) {
      reloadBriefs()
    }
  }

  /**
   * Goes back to a project after another open failed. The path can be a link that leads to another folder by now. The
   * user did not open that folder, so then no project stays open.
   */
  async function restoreWatch(path: string, canonical: string, folder: FolderIdentity | null): Promise<void> {
    const moved = (): boolean => canonicalRoot(path) !== canonical
    if (moved()) {
      return
    }
    try {
      const restored = await startWatch(path)
      if (restored.failed() || moved()) {
        await restored.close()
        return
      }
      currentRoot = path
      canonicalCurrentRoot = canonical
      currentFolder = folder
      watcher = restored
      const restoredOpen = await publishUntilOwned(path, restored)
      if (restoredOpen !== 'owned' || moved()) {
        if (watcher === restored) {
          await closeWatcher()
        }
      }
    } catch {
      currentRoot = null
      canonicalCurrentRoot = null
      currentFolder = null
      watcher = null
      clearGraph()
    }
  }

  async function waitForWatcher(nextWatcher: ProjectWatcher): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    void nextWatcher.ready.catch(() => undefined)
    try {
      await Promise.race([
        nextWatcher.ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('The project watch did not start in time.'))
          }, WATCH_READY_TIMEOUT_MS)
        })
      ])
    } finally {
      if (timer) {
        clearTimeout(timer)
      }
    }
  }

  function enqueueProjectWork(work: () => Promise<void>): void {
    projectQueue = projectQueue.then(work, work)
  }

  /** Runs `work` when the project work that came before it is done, and passes on what it returns or throws. */
  function inProjectQueue<T>(work: () => T): Promise<T> {
    return new Promise((resolve, reject) => {
      enqueueProjectWork(async () => {
        try {
          resolve(work())
        } catch (error) {
          reject(error)
        }
      })
    })
  }

  function isHostRequest(value: unknown): value is HostRequest {
    if (!value || typeof value !== 'object') {
      return false
    }
    const request = value as HostRequest
    if (typeof request.id !== 'string' || request.id.length === 0) {
      return false
    }
    if (
      request.type === 'heartbeat' ||
      request.type === 'project.get' ||
      request.type === 'project.close' ||
      request.type === 'graph.get' ||
      request.type === 'briefs.get' ||
      request.type === 'search.cancel' ||
      request.type === 'agent-run.start' ||
      request.type === 'agent-run.list'
    ) {
      return true
    }
    if (request.type === 'search.find') {
      return isSearchRequest(request)
    }
    if (request.type === 'graph.parts') {
      return typeof request.page === 'string'
    }
    if (
      request.type === 'agent-run.stop' ||
      request.type === 'agent-run.accept' ||
      request.type === 'agent-run.discard'
    ) {
      return isAgentRunId(request.runId)
    }
    if (request.type === 'briefs.confirm') {
      return (
        [request.root, request.node, request.line, request.hostId].every((text) => typeof text === 'string') &&
        typeof request.revision === 'number'
      )
    }
    if (isChatHostRequest(request) || isAdapterHostRequest(request) || isSkillsHostRequest(request)) {
      return true
    }
    if (request.type === 'workspace') {
      return isWorkspaceCall(request.call)
    }
    return (
      request.type === 'project.open' &&
      typeof request.path === 'string' &&
      request.path.length > 0 &&
      (request.deadline === undefined ||
        (typeof request.deadline === 'number' && Number.isFinite(request.deadline)))
    )
  }

  function attachPort(nextPort: HostPort): void {
    port = nextPort
    port.on('message', (event) => {
      const data = event.data as { type?: string; request?: unknown }
      if (data?.type !== HOST_MESSAGE.request || !isHostRequest(data.request)) {
        return
      }
      const request = data.request
      if (
        request.type === 'project.open' ||
        request.type === 'project.close' ||
        request.type === 'project.get' ||
        request.type === 'graph.get' ||
        request.type === 'briefs.get' ||
        request.type === 'agent-run.start' ||
        request.type === 'agent-run.stop' ||
        request.type === 'agent-run.list' ||
        request.type === 'agent-run.accept' ||
        request.type === 'agent-run.discard' ||
        request.type === 'workspace'
      ) {
        const receivedAt = Date.now()
        enqueueProjectWork(() => handleRequest(request, receivedAt))
        return
      }
      void handleRequest(request)
    })
    port.start()
    try {
      publishRuns()
    } catch {
      // Listing recovered runs must not prevent the host from attaching.
    }
  }

  return {
    attachPort,
    handleRequest,
    notifyChanged: (root, paths) => notifyChanged(root, paths),
    getSourceHashes,
    saveBriefs: async (request) =>
      graphSnapshot?.outdated
        ? { ok: false, error: MAP_OUTDATED }
        : (briefIndex?.save(request) ?? { ok: false, error: 'Open the project before saving briefs.' }),
    stop: async () => {
      clearInterval(heartbeatTimer)
      signIns.forEach((controller) => controller.abort())
      void closeWatcher()
      maps?.close()
      chat.close()
      await sessions.close()
      await endAgentProcesses(SHUTDOWN_END_MS)
    }
  }
}
