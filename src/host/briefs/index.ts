import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BriefConfirmResult, BriefSnapshot, NodeBrief } from '../../shared/briefs'
import { groupMembers, isSymbol, type Graph } from '../../shared/graph'
import { groupHasFiles } from '../compilers/next/groups'
import { inventory, isCode, isStyle, type Inventory } from '../graph/discover'
import {
  HASH_TEXT_LIMIT,
  HASH_TURN_MS,
  hashSourceFile,
  type SourceFileHashes
} from '../graph/sourceHash'
import { inTurns, nextTurn, type Steps } from '../turns'
import {
  BRIEFS_DIR,
  CARBON_DIR,
  applyDrafts,
  briefFileOf,
  briefPath,
  briefStatus,
  copyDoc,
  fileInputHash,
  getBrief,
  groupInputHash,
  isHumanBrief,
  setBrief,
  targetName,
  type AppliedDrafts,
  type Brief,
  type BriefDrafts,
  type BriefTarget
} from './format'
import {
  checkGitBusy,
  createGitHistory,
  findGitDir,
  gitHead,
  gitHeadStamp,
  gitIgnoredPaths,
  gitIgnoresBriefs,
  gitNestedPaths,
  gitRunsUseWorktree,
  gitSignature,
  waitForIndexLock,
  type FileVersion
} from './git'
import { createBriefMarks, type MarkPlace } from './marks'
import { isSameFile, readAllBriefs, renameBriefCase, updateBriefDoc, type StoredBriefs } from './store'

const CLEANUP_DELAY_MS = 30000
const MARK_DELAY_MS = 30000
const GIT_POLL_MS = 1000
const GIT_RETRY_MS = 30000
const FILES_PER_TURN = 25
const MAX_CACHED_VERSIONS = 5000

export type SaveBriefsRequest = {
  target: BriefTarget
  drafts: BriefDrafts
  /** The code the lines were written for. The code on disk now is used when this is left out. */
  inputHash?: string
  /** The line that the user saw, and the hash of its code then. Nothing is saved when one of them changed by now. */
  shown?: { symbol: string | null; line: string; code: string }
}

export type SaveBriefsResult = { ok: true; kept: string[] } | { ok: false; error: string }

export type BriefIndexOptions = {
  root: string
  hostId: string
  /** The graph that is on screen, or null when there is none. */
  graph: () => { graph: Graph; unreadable: readonly string[] } | null
  publish: (snapshot: BriefSnapshot) => void
  /** Called after git finished an update. The caller decides whether the graph has to load first. */
  onGitMoved: () => void
  cleanupDelayMs?: number
  /** How long code has to stay unchanged before a stale or missing brief is marked. */
  markDelayMs?: number
  gitPollMs?: number
  /** How long to wait after git failed before everything is looked at again. */
  gitRetryMs?: number
}

export type BriefIndex = {
  /** Paths below the project root whose source just changed. The next `refresh` takes them into account. */
  sourcesChanged: (paths: readonly string[]) => void
  /** `graphLoaded` says whether the newest load of the graph worked. Briefs only move or go after one that did. */
  refresh: (graphLoaded?: boolean) => Promise<void>
  /** Says that a newer graph is loading, so briefs stay where they are until `refresh` tells how it went. */
  graphLoading: () => void
  save: (request: SaveBriefsRequest) => Promise<SaveBriefsResult>
  /**
   * Says that `line` still fits the code of this card. `revision` is that of the briefs that the user saw. It is refused
   * when newer briefs or newer code are there by now. The line stays as it is, whoever wrote it.
   */
  confirm: (id: string, line: string, revision: number) => Promise<BriefConfirmResult>
  snapshot: () => BriefSnapshot | null
  close: () => void
}

type Source = { status: 'ok'; id: string; text: string } | { status: 'missing' | 'unreadable' }

type ReadSource = (path: string) => Source

type LostBrief = { target: BriefTarget; symbol: string | null; brief: Brief }

/** The hashes are left out for files that are not code. */
type Version = { id: string; hashes: SourceFileHashes | undefined }

/** `to` is the version of the file at `path` that the brief moves to. */
type Move = { from: LostBrief; path: string; symbol: string | null; to: Version }

/** A file and its places that have no brief yet. `blocked` says that its brief file was left alone. */
type OpenFile = Version & { path: string; free: ReadonlySet<string | null>; blocked: boolean }

/** Versions that briefs in changed files were written for, by `versionKey`. */
type OldVersions = {
  committed: ReadonlyMap<string, SourceFileHashes>
  /** Git failed to look for these or to read them, so they may exist. */
  unknown: ReadonlySet<string>
}

type GraphIndex = {
  files: Map<string, Set<string>>
  groups: Map<string, string>
  unreadable: readonly string[]
}

/** Shared by all projects of this host, so a snapshot of the previous project is always the older one. */
let revision = 0

export function createBriefIndex(options: BriefIndexOptions): BriefIndex {
  const { root } = options
  const marks = createBriefMarks(options.markDelayMs ?? MARK_DELAY_MS)
  let markTimer: ReturnType<typeof setTimeout> | undefined
  const cleanupDelayMs = options.cleanupDelayMs ?? CLEANUP_DELAY_MS
  const history = createGitHistory(root)
  /**
   * Hashes of briefed versions seen while the project is open, by `versionKey`, so a rename before
   * the first commit is found.
   */
  const seen = new Map<string, SourceFileHashes>()
  /** Seen versions that are not hashed yet. Only a file above `HASH_TEXT_LIMIT` keeps its text here. */
  const unhashed = new Map<string, { path: string; id: string; text: string }>()
  let hashingSeen = false
  /** When each brief without code was first seen that way. */
  const lostSince = new Map<string, number>()
  /** Where HEAD was when `lostSince` was last used. */
  let lostHead = ''
  /**
   * Lines a person wrote whose code stayed gone for the cleanup delay, by `lostKey`. They are never
   * deleted, but nothing looks for their code until their place returns or the project is opened again.
   */
  const resting = new Map<string, LostBrief>()
  /** Where lines that a person wrote were moved to, by the `lostKey` of the old place. */
  const movedTo = new Map<string, { path: string; symbol: string | null }>()
  const hashes = new Map<string, SourceFileHashes>()
  let gitDir: string | null = null
  /** Null when git could not tell. */
  let conflicts: boolean | null = false
  let graphLoaded = true
  let latest: BriefSnapshot | null = null
  /** The hash of the code that each card with a brief in `latest` was judged with. */
  let latestCodes: ReadonlyMap<string, string> = new Map()
  let latestText = ''
  let closed = false
  let queued = false
  let running: Promise<void> | null = null
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  /** Git failed to answer something since the newest pass began. */
  let gitFailed = false
  /** The last time that git was asked which files a run leaves out, it did not answer for all of them. */
  let ignoredUnknown = false

  let signature = ''
  let signatureMoved = false
  const pollTimer = setInterval(() => {
    const next = gitDir ? gitSignature(gitDir, conflicts !== false) : ''
    if (next !== signature) {
      signature = next
      signatureMoved = true
      return
    }
    // Wait for one quiet interval, so an update made of several steps is seen as one.
    if (signatureMoved) {
      signatureMoved = false
      options.onGitMoved()
    }
  }, options.gitPollMs ?? GIT_POLL_MS)
  pollTimer.unref?.()

  async function locateGit(): Promise<void> {
    // When git could not answer, the folder that was found without it can be a wrong one, so ask again.
    if (gitDir && conflicts !== null && existsSync(gitDir)) {
      return
    }
    const found = await findGitDir(root)
    if (found !== gitDir) {
      gitDir = found
      signature = gitDir ? gitSignature(gitDir, conflicts !== false) : ''
    }
  }

  /** `unknown` means that no update was seen, but git could not answer every check. */
  async function gitActivity(): Promise<'idle' | 'updating' | 'unknown'> {
    if (!gitDir) {
      return 'idle'
    }
    const state = await checkGitBusy(root, gitDir)
    conflicts = state.conflicts
    gitFailed ||= state.failed
    if (state.updating) {
      return 'updating'
    }
    return state.busy ? 'unknown' : 'idle'
  }

  /** Whether writing has to wait. That is also so when git cannot tell. */
  async function gitBusy(): Promise<boolean> {
    return (await gitActivity()) !== 'idle'
  }

  function hashesOf(path: string, id: string, text: string): SourceFileHashes {
    const key = versionKey(path, id)
    const hashed = hashes.get(key) ?? hashSourceFile(path, text)
    hashes.set(key, hashed)
    return hashed
  }

  function seenHashes(key: string): SourceFileHashes | undefined {
    const version = unhashed.get(key)
    if (version) {
      seen.set(key, hashesOf(version.path, version.id, version.text))
      unhashed.delete(key)
    }
    return seen.get(key)
  }

  /** Hashes seen versions in short turns, so their text does not stay in memory. */
  function hashSeen(): void {
    if (hashingSeen) {
      return
    }
    hashingSeen = true
    setImmediate(() => {
      hashingSeen = false
      const turnEnd = performance.now() + HASH_TURN_MS
      for (const [key, { text }] of unhashed) {
        if (closed) {
          return
        }
        if (text.length > HASH_TEXT_LIMIT) {
          continue
        }
        if (performance.now() >= turnEnd) {
          hashSeen()
          return
        }
        seenHashes(key)
      }
    })
  }

  /** Hashes of a version that was read while the project is open, from git or from disk. */
  function knownHashes(key: string): SourceFileHashes | undefined {
    return hashes.get(key) ?? seenHashes(key)
  }

  function refresh(loaded?: boolean): Promise<void> {
    graphLoaded = loaded ?? graphLoaded
    if (closed) {
      return Promise.resolve()
    }
    queued = true
    running ??= run().finally(() => {
      running = null
    })
    return running
  }

  async function run(): Promise<void> {
    while (queued && !closed) {
      queued = false
      try {
        await pass()
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'unknown error'
        publish(latest?.briefs ?? {}, latestCodes, latest?.marks ?? [], false, [`Briefs could not be read: ${reason}`])
      }
    }
  }

  async function pass(): Promise<void> {
    const shown = options.graph()
    if (!shown) {
      return
    }
    clearTimeout(retryTimer)
    gitFailed = false
    await locateGit()
    if (gitDir) {
      await waitForIndexLock(gitDir)
    }
    const ignored = gitDir !== null && (await gitIgnoresBriefs(root))
    const graph = indexGraph(shown.graph, shown.unreadable)
    await nextTurn()
    const files = [...graph.files.keys()]
    const targets: BriefTarget[] = [
      ...files.map((path) => ({ kind: 'file' as const, path })),
      ...[...graph.groups.keys()].map((id) => ({ kind: 'group' as const, id }))
    ]
    // When git ignores all briefs, the skills check already says so.
    const briefFiles = ignored ? [] : targets.map(briefFileOf)
    const { leftOut, failed: leftOutFailed } = gitDir
      ? await leftOutOfRuns([...files, ...briefFiles])
      : { leftOut: new Set<string>(), failed: false }
    ignoredUnknown = leftOutFailed
    gitFailed ||= leftOutFailed
    const readSource = sourceReader(root)
    let stored = readAllBriefs(root)
    const old = await loadOldVersions(stored, readSource)
    if (closed) {
      return
    }
    // A walk that ran out of time is not repeated for this HEAD, so another pass would not help.
    gitFailed ||= old.unknown.size > 0 && !history.gaveUp()

    const notices: string[] = []
    clearTimeout(cleanupTimer)
    const mayWrite = graphLoaded && !(await gitBusy()) && !closed
    if (mayWrite && followCase(stored, graph, notices)) {
      stored = readAllBriefs(root)
    }
    const now = Date.now()
    for (const [key, { target, symbol }] of resting) {
      if (hasPlace(graph, target, symbol)) {
        resting.delete(key)
      }
    }
    const lost = mayWrite ? findLost(stored, graph, readSource) : []
    if (lost.length > 0) {
      const { moves, undecided } = await findMoves(lost, stored, graph, readSource, old)
      // Git or a load of the graph can start at any time, so look again right before writing.
      if ((await gitBusy()) || closed || !graphLoaded || options.graph() !== shown) {
        lostSince.clear()
      } else {
        // The sources were read before waiting for git, which can have put them back. Nothing waits from here on.
        const readAgain = sourceReader(root)
        const head = gitDir ? gitHeadStamp(gitDir) : ''
        if (head !== lostHead) {
          // A checkout can bring the code back in a place the graph does not have yet, so the delay starts again.
          lostHead = head
          lostSince.clear()
        }
        const gone = new Set(findLost(stored, graph, readAgain).map(lostKey))
        const stillLost = lost.filter((item) => gone.has(lostKey(item)))
        const ready = moves.filter(({ from, path, to }) => {
          const place = readAgain(path)
          if (place.status === 'ok' && place.id === to.id) {
            return gone.has(lostKey(from))
          }
          undecided.add(from)
          return false
        })
        const moved = applyMoves(ready, undecided, notices)
        const left = stillLost.filter((item) => !moved.has(item))
        const isLeftOver = (item: LostBrief): boolean => standsElsewhere(item, graph, gone)
        removeOld(left, undecided, notices, now, returnCheck(graph, readAgain), isLeftOver)
        stored = readAllBriefs(root)
      }
    } else {
      lostSince.clear()
    }
    if (closed) {
      return
    }

    const { briefs, places, codes } = await inTurns(readStatuses(shown.graph, stored, graph, readSource, old, leftOut))
    await nextTurn()
    if (closed) {
      return
    }
    for (const [path, problem] of stored.problems) {
      notices.push(`${path ? `${BRIEFS_DIR}/${path}` : BRIEFS_DIR} ${problem}. It was left alone.`)
    }
    if (ignored) {
      notices.push(`Git ignores ${CARBON_DIR}/ in this project, so teammates will not get its briefs.`)
    }
    // HEAD comes first, so an update that starts in between is still seen as one.
    const head = gitDir ? await gitHead(root) : null
    gitFailed ||= gitDir !== null && head === null
    const activity = await gitActivity()
    const settled = activity === 'idle'
    if (closed) {
      return
    }
    const { marked, wait } = marks.update([...places.values()], {
      // Marks write nothing, so they only wait for an update that was really seen. Git may never run here.
      settled: activity !== 'updating',
      head
    })
    clearTimeout(markTimer)
    if (wait !== null) {
      markTimer = setTimeout(() => void refresh(), wait)
      markTimer.unref?.()
    }
    const markedIds = Object.keys(briefs).filter((id) => marked.has(places.get(id)?.key ?? ''))
    publish(briefs, codes, markedIds, settled, notices.sort())
    if (gitFailed && !closed) {
      // Nothing in the project changes when git works again, so ask once more later.
      retryTimer = setTimeout(() => void refresh(), options.gitRetryMs ?? GIT_RETRY_MS)
      retryTimer.unref?.()
    }
  }

  function publish(
    briefs: Record<string, NodeBrief>,
    codes: ReadonlyMap<string, string>,
    markedIds: string[],
    settled: boolean,
    notices: string[]
  ): void {
    const next = {
      root,
      hostId: options.hostId,
      settled,
      ...(ignoredUnknown ? { ignoredUnknown: true as const } : {}),
      briefs,
      marks: markedIds,
      notices
    }
    // Changed code needs a new revision, also when every brief looks the same, or `confirm` would refuse it for good.
    const text = JSON.stringify([next, [...codes].sort()])
    if (closed || text === latestText) {
      return
    }
    revision += 1
    latest = { ...next, revision }
    latestCodes = codes
    latestText = text
    options.publish(latest)
  }

  /**
   * The files that git ignores or that belong to another repository, when agent runs use a worktree. The copy does not
   * have such a source file, and Accept would leave out such a brief file.
   */
  async function leftOutOfRuns(
    paths: readonly string[]
  ): Promise<{ leftOut: ReadonlySet<string>; failed: boolean }> {
    const { ignored, failed: ignoredFailed } = await gitIgnoredPaths(root, paths)
    const { nested, failed: nestedFailed } = await gitNestedPaths(root, paths)
    const missing = [...ignored, ...nested]
    const useWorktree = missing.length > 0 && (await gitRunsUseWorktree(root))
    return {
      leftOut: new Set(useWorktree ? missing : []),
      failed: ignoredFailed || nestedFailed || useWorktree === null
    }
  }

  /** Hashes of the committed versions that briefs in changed files were written for. */
  async function loadOldVersions(
    stored: StoredBriefs,
    readSource: ReadSource
  ): Promise<OldVersions> {
    const wanted = new Map<string, FileVersion>()
    const referenced = new Set<string>()
    if (hashes.size > MAX_CACHED_VERSIONS) {
      hashes.clear()
    }
    for (const { target, doc } of stored.docs.values()) {
      if (target.kind !== 'file' || !isCode(target.path)) {
        continue
      }
      const source = readSource(target.path)
      for (const brief of [doc.brief, ...doc.symbols.values()]) {
        if (!brief) {
          continue
        }
        const key = versionKey(target.path, brief.inputHash)
        referenced.add(key)
        if (source.status !== 'ok' || source.id !== brief.inputHash) {
          wanted.set(key, { id: brief.inputHash, path: target.path })
        } else if (!seen.has(key)) {
          unhashed.set(key, { path: target.path, id: source.id, text: source.text })
        }
      }
    }
    for (const versions of [seen, unhashed]) {
      for (const key of versions.keys()) {
        if (!referenced.has(key)) {
          versions.delete(key)
        }
      }
    }
    hashSeen()

    const committed = new Map<string, SourceFileHashes>()
    const unknown = new Set<string>()
    const versions = await history.committed(wanted.values())
    const texts = await history.read(
      [...wanted].filter(([key, { id }]) => versions.found.has(id) && !hashes.has(key)).map(([, { id }]) => id)
    )
    for (const [key, { id, path }] of wanted) {
      const text = texts.get(id)
      const known = hashes.get(key)
      if (versions.found.has(id) && (known || text !== undefined)) {
        committed.set(key, known ?? hashesOf(path, id, text ?? ''))
      } else if (versions.found.has(id) || versions.unknown.has(id)) {
        unknown.add(key)
      }
    }
    return { committed, unknown }
  }

  /**
   * The brief of each node and group, the place it comes from, and the hash of the code it was judged with. It pauses after
   * each node, because a large project has more than ten thousand.
   */
  function* readStatuses(
    graph: Graph,
    stored: StoredBriefs,
    index: GraphIndex,
    readSource: ReadSource,
    old: OldVersions,
    leftOut: ReadonlySet<string>
  ): Steps<{ briefs: Record<string, NodeBrief>; places: Map<string, MarkPlace>; codes: Map<string, string> }> {
    const briefs: Array<[string, NodeBrief]> = []
    const places = new Map<string, MarkPlace>()
    const codes = new Map<string, string>()
    const members = groupMembers(graph)
    for (const node of graph.nodes) {
      yield
      const path = node.file
      // A function without a symbol name has no brief. Without this it would get the brief of its file.
      if (!path || (isSymbol(node.kind) && node.symbol === null)) {
        continue
      }
      const target: BriefTarget = { kind: 'file', path }
      const brief = getBrief(storedDoc(stored, target), node.symbol)
      const source: Source = brief ? readSource(path) : { status: 'missing' }
      if (source.status === 'ok') {
        codes.set(node.id, source.id)
      }
      const isSame = (version: SourceFileHashes | undefined): boolean =>
        !!version &&
        source.status === 'ok' &&
        sameCode(version, hashesOf(path, source.id, source.text), node.symbol)
      const key = brief ? versionKey(path, brief.inputHash) : ''
      // When git failed, that does not prove that this code changed. A version seen before can still tell.
      const version = (): SourceFileHashes | undefined =>
        old.committed.get(key) ?? (old.unknown.has(key) ? knownHashes(key) : undefined)
      const status = briefStatus(brief, source.status === 'ok' ? source.id : null, () => isSame(version()))
      let markStatus: MarkPlace['status'] = !brief && isBlocked(stored, target) ? 'unknown' : status
      if (brief && status === 'stale' && old.unknown.has(key) && !version()) {
        markStatus = 'unknown'
      }
      if (source.status === 'unreadable') {
        markStatus = 'unreadable'
      }
      const blocked = markStatus === 'unknown' || markStatus === 'unreadable'
      const ignored = leftOut.has(path) || leftOut.has(briefFileOf(target))
      briefs.push([node.id, nodeBrief(brief, status, blocked, ignored)])
      places.set(node.id, {
        key: placeKey(path, node.symbol),
        status: markStatus,
        path,
        version: ''
      })
    }
    for (const [id, inputHash] of index.groups) {
      yield
      const target: BriefTarget = { kind: 'group', id }
      const brief = getBrief(storedDoc(stored, target), null)
      if (brief) {
        codes.set(id, inputHash)
      }
      const status = briefStatus(brief, inputHash)
      const blocked = !brief && isBlocked(stored, target)
      // The script refuses a group when one of its members is not there.
      const ignored =
        leftOut.has(briefFileOf(target)) || (members.get(id) ?? []).some((path) => leftOut.has(path))
      briefs.push([id, nodeBrief(brief, status, blocked, ignored)])
      places.set(id, {
        key: id,
        // Code that cannot be read can make this mark wrong for a while. That is accepted, it is only a hint.
        status: blocked ? 'unknown' : status,
        path: null,
        version: inputHash
      })
    }
    yield
    briefs.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return { briefs: Object.fromEntries(briefs), places, codes }
  }

  /**
   * A disk that ignores case still finds a file by its old name after a rename that only changes
   * case. Its briefs are not lost then, but the brief file needs the new name too.
   */
  function followCase(stored: StoredBriefs, graph: GraphIndex, notices: string[]): boolean {
    const unlisted = [...stored.docs.values()].flatMap(({ target }) =>
      target.kind === 'file' && !graph.files.has(target.path) ? [target] : []
    )
    if (unlisted.length === 0) {
      return false
    }
    let renamed = false
    const listed = new Map([...graph.files.keys()].map((path) => [path.toLowerCase(), path]))
    for (const from of unlisted) {
      const path = listed.get(from.path.toLowerCase())
      if (!path || !isSameFile(join(root, from.path), join(root, path))) {
        continue
      }
      const result = renameBriefCase(root, from, { kind: 'file', path })
      if (result.ok) {
        renamed = true
      } else {
        notices.push(result.error)
      }
    }
    return renamed
  }

  function isResting(target: BriefTarget, symbol: string | null, brief: Brief): boolean {
    const known = resting.get(lostKey({ target, symbol }))
    return known !== undefined && sameBrief(known.brief, brief)
  }

  /**
   * Briefs whose file, symbol or group is really gone, without those that rest. The disk decides,
   * because the graph can be older.
   */
  function findLost(stored: StoredBriefs, graph: GraphIndex, readSource: ReadSource): LostBrief[] {
    const lost: LostBrief[] = []
    /** Listed only when needed, and again for each call, because git can put files back in between. */
    let disk: Inventory | undefined
    const groupMayExist = (id: string): boolean => {
      // A file that cannot be read may belong to the group, or import the files that do.
      if (graph.groups.has(id) || graph.unreadable.length > 0) {
        return true
      }
      disk ??= inventory(root)
      return disk.unreadable.length > 0 || groupHasFiles(disk.files, id)
    }
    for (const { target, doc } of stored.docs.values()) {
      if (target.kind === 'group') {
        if (doc.brief && !isResting(target, null, doc.brief) && !groupMayExist(target.id)) {
          lost.push({ target, symbol: null, brief: doc.brief })
        }
        continue
      }
      const { path } = target
      const source = readSource(path)
      if (source.status === 'unreadable' || isUnreadable(path, graph.unreadable)) {
        continue
      }
      if (doc.brief && source.status === 'missing' && !isResting(target, null, doc.brief)) {
        lost.push({ target, symbol: null, brief: doc.brief })
      }
      for (const [symbol, brief] of doc.symbols) {
        if (isResting(target, symbol, brief)) {
          continue
        }
        if (source.status === 'ok') {
          if (graph.files.get(path)?.has(symbol)) {
            continue
          }
          const current = hashesOf(path, source.id, source.text)
          if (current.broken || current.symbols.has(symbol)) {
            continue
          }
        }
        lost.push({ target, symbol, brief })
      }
    }
    return lost
  }

  /**
   * Tells whether the code of a lost brief may be back in a place that the graph does not have yet.
   * `findLost` just looked for the files of a group on disk, so a group needs no check. It must not get
   * one either: only `findMoves` hashes the project in turns, and that does not run for groups alone.
   */
  function returnCheck(graph: GraphIndex, readSource: ReadSource): (item: LostBrief) => boolean {
    let files: string[] | undefined
    let behind: boolean | undefined
    return ({ target, brief }) => {
      if (target.kind === 'group') {
        return false
      }
      files ??= inventory(root).files
      if (isCode(target.path)) {
        return (behind ??= graphIsBehind(files, graph, readSource))
      }
      // A stylesheet or MDX file is only in the graph while something imports it, so one that stays out of
      // it is normal. Only the same text counts, and only files of the same kind are read for it.
      return files.some((path) => {
        if (graph.files.has(path) || !isSameKind(path, target.path)) {
          return false
        }
        const source = readSource(path)
        return source.status === 'ok' && source.id === brief.inputHash
      })
    }
  }

  /**
   * Whether the disk has a code file, or a symbol in one, that the graph does not have yet. A stash, a
   * checkout of some paths or a script can put lost code there under a new name.
   */
  function graphIsBehind(files: readonly string[], graph: GraphIndex, readSource: ReadSource): boolean {
    return files.filter(isCode).some((path) => {
      const symbols = graph.files.get(path)
      if (!symbols) {
        return true
      }
      const source = readSource(path)
      return (
        source.status === 'ok' &&
        [...hashesOf(path, source.id, source.text).symbols.keys()].some((symbol) => !symbols.has(symbol))
      )
    })
  }

  /**
   * The rule: a brief moves when exactly one node without a brief has the same code. If more than one
   * could match, nothing moves. Same code means the source hash of the version the brief was written
   * for, which is found from the brief's own `inputHash`, in memory or as a git blob.
   *
   * Four limits are accepted on purpose, to keep this simple:
   * - A brief may move to an identical copy that already existed, because its text still fits.
   * - A brief whose code was moved and changed at the same time is removed after the cleanup delay.
   * - A line that a person wrote is not removed then, but stays hidden in its old place. That is also so
   *   when an agent described the renamed code first.
   * - When an agent's line and a line that a person wrote are both lost and fit the same new place, the
   *   agent's line moves, whichever lost its code first. The person's line stays in its old file.
   */
  async function findMoves(
    lost: readonly LostBrief[],
    stored: StoredBriefs,
    graph: GraphIndex,
    readSource: ReadSource,
    old: OldVersions
  ): Promise<{ moves: Move[]; undecided: Set<LostBrief> }> {
    /**
     * Briefs whose old code git failed to give, or whose new place cannot be written now. That does
     * not prove the code is gone, so they stay.
     */
    const undecided = new Set<LostBrief>()
    const fromFiles = lost.filter((item) => item.target.kind === 'file')
    if (fromFiles.length === 0) {
      return { moves: [], undecided }
    }
    /** Files with at least one place that has no brief yet. */
    const open: OpenFile[] = []
    let turn = 0
    for (const [path, symbols] of graph.files) {
      const target: BriefTarget = { kind: 'file', path }
      const doc = storedDoc(stored, target)
      const free = new Set<string | null>([null, ...symbols].filter((symbol) => !getBrief(doc, symbol)))
      if (free.size === 0) {
        continue
      }
      const source = readSource(path)
      if (source.status === 'ok') {
        const { id, text } = source
        const hashes = isCode(path) ? hashesOf(path, id, text) : undefined
        open.push({ path, id, hashes, free, blocked: isBlocked(stored, target) })
      }
      turn += 1
      if (turn % FILES_PER_TURN === 0) {
        await new Promise((resolve) => setImmediate(resolve))
      }
    }

    const moves: Move[] = []
    for (const from of fromFiles) {
      const id = from.brief.inputHash
      const path = targetName(from.target)
      const key = versionKey(path, id)
      let hashes: SourceFileHashes | undefined
      if (isCode(path)) {
        hashes = old.committed.get(key) ?? seenHashes(key) ?? open.find((file) => file.id === id)?.hashes
        if (!hashes) {
          if (old.unknown.has(key)) {
            undecided.add(from)
          }
          continue
        }
      }
      const code = codeOf({ id, hashes }, from.symbol)
      const places = open.flatMap((file) =>
        [...file.free]
          .filter((symbol) => (symbol === null) === (from.symbol === null))
          .filter((symbol) => code !== undefined && codeOf(file, symbol) === code)
          .map((symbol) => ({ file, symbol }))
      )
      const matches = places
        .filter(({ file }) => !file.blocked)
        .map(({ file, symbol }): Move => ({ from, path: file.path, symbol, to: file }))
      if (matches.length === 1) {
        moves.push(...matches)
      } else if (matches.length === 0 && places.length > 0) {
        undecided.add(from)
      }
    }
    // Two briefs that fit the same place are as unclear as one brief that fits two. Only a single agent's
    // line among lines that people wrote still moves, because their lines are never deleted.
    const byPlace = groupBy(moves, (move) => placeKey(move.path, move.symbol))
    const clear = [...byPlace.values()].flatMap((group) => {
      const agents = group.filter(({ from }) => !isHumanBrief(from.brief))
      return group.length === 1 ? group : agents.length === 1 ? agents : []
    })
    return { moves: clear, undecided }
  }

  /** A brief that could not be written to its new place is added to `undecided`, so a later pass tries again. */
  function applyMoves(moves: readonly Move[], undecided: Set<LostBrief>, notices: string[]): Set<LostBrief> {
    const moved = new Set<LostBrief>()
    for (const [path, group] of groupBy(moves, (move) => move.path)) {
      const placed: LostBrief[] = []
      const result = updateBriefDoc(root, { kind: 'file', path }, (current) => {
        const doc = copyDoc(current)
        for (const { from, symbol, to } of group) {
          if (!getBrief(doc, symbol)) {
            setBrief(doc, symbol, { ...from.brief, inputHash: to.id })
            placed.push(from)
            if (isHumanBrief(from.brief)) {
              movedTo.set(lostKey(from), { path, symbol })
            }
            if (to.hashes) {
              // The code can change again before the next pass sees this version.
              seen.set(versionKey(path, to.id), to.hashes)
            }
          }
        }
        return doc
      })
      if (!result.ok) {
        notices.push(result.error)
        for (const { from } of group) {
          undecided.add(from)
        }
        continue
      }
      for (const from of placed) {
        moved.add(from)
      }
    }
    removeBriefs([...moved], notices)
    return moved
  }

  /**
   * Whether a person's line already stands at the place it was moved to, because only removing its old
   * entry failed. That place must still have its code, or both entries could go.
   */
  function standsElsewhere(item: LostBrief, graph: GraphIndex, gone: ReadonlySet<string>): boolean {
    const place = movedTo.get(lostKey(item))
    if (!place) {
      return false
    }
    const target: BriefTarget = { kind: 'file', path: place.path }
    if (!hasPlace(graph, target, place.symbol) || gone.has(lostKey({ target, symbol: place.symbol }))) {
      return false
    }
    // Read again, because someone may have changed the line there since this pass began.
    const brief = getBrief(storedDoc(readAllBriefs(root), target), place.symbol)
    return brief?.line === item.brief.line && brief.aiTextHash === item.brief.aiTextHash
  }

  /** A line that a person wrote is not removed but rests, unless `isLeftOver` says that it stands elsewhere. */
  function removeOld(
    lost: readonly LostBrief[],
    undecided: ReadonlySet<LostBrief>,
    notices: string[],
    now: number,
    mayBeBack: (item: LostBrief) => boolean,
    isLeftOver: (item: LostBrief) => boolean
  ): void {
    const keys = new Set(lost.map(lostKey))
    for (const key of lostSince.keys()) {
      if (!keys.has(key)) {
        lostSince.delete(key)
      }
    }
    const due: LostBrief[] = []
    let next = Infinity
    for (const item of lost) {
      const since = lostSince.get(lostKey(item)) ?? now
      lostSince.set(lostKey(item), since)
      if (now - since < cleanupDelayMs) {
        next = Math.min(next, since + cleanupDelayMs - now)
      } else if (!undecided.has(item)) {
        due.push(item)
      }
    }
    // The others stay due, and the load of a newer graph brings the next pass.
    const gone = due.filter((item) => !mayBeBack(item))
    const kept = new Set(gone.filter((item) => isHumanBrief(item.brief) && !isLeftOver(item)))
    removeBriefs(gone.filter((item) => !kept.has(item)), notices)
    for (const item of gone) {
      lostSince.delete(lostKey(item))
    }
    for (const item of kept) {
      resting.set(lostKey(item), item)
    }
    if (next < Infinity) {
      cleanupTimer = setTimeout(() => void refresh(), next)
      cleanupTimer.unref?.()
    }
  }

  function removeBriefs(items: readonly LostBrief[], notices: string[]): void {
    for (const group of groupBy(items, (item) => briefPath(item.target) ?? '').values()) {
      const target = group[0]?.target
      if (!target) {
        continue
      }
      const result = updateBriefDoc(root, target, (current) => {
        const doc = copyDoc(current)
        for (const { symbol, brief } of group) {
          const existing = getBrief(doc, symbol)
          // Someone may have written a new brief here since it was read.
          if (existing && sameBrief(existing, brief)) {
            setBrief(doc, symbol, null)
          }
        }
        return doc
      })
      if (!result.ok) {
        notices.push(result.error)
      }
    }
  }

  async function save(request: SaveBriefsRequest): Promise<SaveBriefsResult> {
    const { target, drafts } = request
    const shown = options.graph()
    if (closed || !shown) {
      return { ok: false, error: 'Open the project before saving briefs.' }
    }
    if (!briefPath(target)) {
      return { ok: false, error: 'That path cannot have briefs.' }
    }
    await locateGit()
    if (gitDir) {
      await waitForIndexLock(gitDir)
    }
    const activity = await gitActivity()
    if (activity !== 'idle' || closed) {
      return {
        ok: false,
        error:
          activity === 'unknown'
            ? 'Git could not check the project for conflicts, so the briefs were not saved.'
            : 'Finish the git operation before saving briefs.'
      }
    }
    const inputHash = inputHashNow(target)
    if (!inputHash) {
      return { ok: false, error: `${targetName(target)} is not in the project.` }
    }
    if (request.shown && request.shown.code !== inputHash) {
      return { ok: false, error: 'The code changed in the meantime. Look at it again first.' }
    }
    const codeHash = request.inputHash ?? inputHash
    let applied: AppliedDrafts | undefined
    const result = updateBriefDoc(root, target, (current) => {
      if (request.shown && getBrief(current, request.shown.symbol)?.line !== request.shown.line) {
        applied = { ok: false, errors: ['This brief changed in the meantime. Look at the new line first.'] }
        return copyDoc(current)
      }
      applied = applyDrafts(current, target, codeHash, drafts)
      return applied.ok ? applied.doc : copyDoc(current)
    })
    if (!result.ok) {
      return result
    }
    if (!applied?.ok) {
      return { ok: false, error: applied?.errors.join(' ') ?? 'The briefs could not be saved.' }
    }
    await refresh()
    return { ok: true, kept: applied.kept }
  }

  /** The hash that a brief gets when it is written now. */
  function inputHashNow(target: BriefTarget): string | undefined {
    if (target.kind === 'file') {
      const source = sourceReader(root)(target.path)
      return source.status === 'ok' ? source.id : undefined
    }
    const shown = options.graph()
    return shown ? indexGraph(shown.graph, shown.unreadable).groups.get(target.id) : undefined
  }

  function placeOfCard(id: string): { target: BriefTarget; symbol: string | null } | null {
    const graph = options.graph()?.graph
    const node = graph?.nodes.find((entry) => entry.id === id)
    if (node?.file) {
      return { target: { kind: 'file', path: node.file }, symbol: node.symbol ?? null }
    }
    return graph?.groups.some((group) => group.id === id) ? { target: { kind: 'group', id }, symbol: null } : null
  }

  async function confirm(id: string, line: string, revision: number): Promise<BriefConfirmResult> {
    const place = placeOfCard(id)
    if (!place) {
      return { ok: false, error: 'That card is no longer on the map.' }
    }
    const code = latest?.revision === revision ? latestCodes.get(id) : undefined
    if (code === undefined) {
      return { ok: false, error: 'The briefs changed in the meantime. Look at this one again first.' }
    }
    const { target, symbol } = place
    const drafts: BriefDrafts =
      symbol === null ? { brief: { confirm: true } } : { symbols: { [symbol]: { confirm: true } } }
    const saved = await save({ target, drafts, shown: { symbol, line, code } })
    return saved.ok ? { ok: true } : saved
  }

  return {
    refresh,
    sourcesChanged: marks.filesChanged,
    graphLoading: () => {
      graphLoaded = false
    },
    save,
    confirm,
    snapshot: () => latest,
    close: () => {
      closed = true
      clearInterval(pollTimer)
      clearTimeout(cleanupTimer)
      clearTimeout(retryTimer)
      clearTimeout(markTimer)
    }
  }
}

function nodeBrief(brief: Brief | null, status: NodeBrief['status'], blocked: boolean, ignored: boolean): NodeBrief {
  return {
    status,
    line: brief?.line ?? null,
    ...(brief && isHumanBrief(brief) ? { edited: true as const } : {}),
    ...(blocked ? { blocked: true as const } : {}),
    ...(ignored ? { ignored: true as const } : {})
  }
}

function indexGraph(graph: Graph, unreadable: readonly string[]): GraphIndex {
  const files = new Map<string, Set<string>>()
  for (const node of graph.nodes) {
    if (!node.file) {
      continue
    }
    const symbols = files.get(node.file) ?? new Set<string>()
    files.set(node.file, symbols)
    if (node.symbol) {
      symbols.add(node.symbol)
    }
  }
  const groups = new Map([...groupMembers(graph)].map(([id, members]) => [id, groupInputHash(members)]))
  return { files, groups, unreadable }
}

function hasPlace(graph: GraphIndex, target: BriefTarget, symbol: string | null): boolean {
  if (target.kind === 'group') {
    return graph.groups.has(target.id)
  }
  const symbols = graph.files.get(target.path)
  return symbols !== undefined && (symbol === null || symbols.has(symbol))
}

/** Reads each source file at most once, so one pass sees one version of it. */
function sourceReader(root: string): ReadSource {
  const sources = new Map<string, Source>()
  return (path) => {
    let source = sources.get(path)
    if (!source) {
      source = readSourceFile(join(root, path))
      sources.set(path, source)
    }
    return source
  }
}

function readSourceFile(full: string): Source {
  try {
    if (!lstatSync(full).isFile()) {
      return { status: 'unreadable' }
    }
    const bytes = readFileSync(full)
    return { status: 'ok', id: fileInputHash(bytes), text: isCode(full) ? bytes.toString('utf8') : '' }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    return { status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable' }
  }
}

/** The extension decides how the text is parsed. The rest of the path does not matter. */
function versionKey(path: string, id: string): string {
  return `${extensionOf(path)}:${id}`
}

function extensionOf(path: string): string {
  return path.slice(path.lastIndexOf('.'))
}

/** A stylesheet can change its extension, such as from `.css` to `.scss`, and still have the same text. */
function isSameKind(left: string, right: string): boolean {
  return extensionOf(left) === extensionOf(right) || (isStyle(left) && isStyle(right))
}

function sameCode(old: SourceFileHashes, current: SourceFileHashes, symbol: string | null): boolean {
  const before = symbol === null ? old.file : old.symbols.get(symbol)
  const now = symbol === null ? current.file : current.symbols.get(symbol)
  return !!before && before === now
}

/** What has to be equal for two places to have the same code. A file that is not code goes by its text. */
function codeOf({ id, hashes }: Version, symbol: string | null): string | undefined {
  return symbol === null ? (hashes?.file ?? id) : hashes?.symbols.get(symbol)
}

function sameBrief(left: Brief, right: Brief): boolean {
  return (
    left.line === right.line &&
    left.inputHash === right.inputHash &&
    left.aiTextHash === right.aiTextHash
  )
}

function storedDoc(stored: StoredBriefs, target: BriefTarget): ReturnType<typeof copyDoc> | undefined {
  return stored.docs.get(briefPath(target) ?? '')?.doc
}

/** The brief file, or a folder above it, was left alone. Its briefs are unknown, not missing. */
function isBlocked(stored: StoredBriefs, target: BriefTarget): boolean {
  const path = briefPath(target)
  return path === null || isUnreadable(path, [...stored.problems.keys()].map((key) => key || '.'))
}

function isUnreadable(path: string, unreadable: readonly string[]): boolean {
  return unreadable.some((entry) => entry === '.' || entry === path || path.startsWith(`${entry}/`))
}

function lostKey(item: Pick<LostBrief, 'target' | 'symbol'>): string {
  return `${briefPath(item.target)}\0${item.symbol ?? ''}`
}

function placeKey(path: string, symbol: string | null): string {
  return `${path}\0${symbol ?? ''}`
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const list = groups.get(key(item)) ?? []
    list.push(item)
    groups.set(key(item), list)
  }
  return groups
}
