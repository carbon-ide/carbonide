import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { PERMISSION_MODES } from '../../shared/adapters'
import type { LeftOutSkill } from '../../shared/chat'
import { briefRequest } from '../../shared/brief-request'
import type { BriefConfirmResult } from '../../shared/briefs'
import { matchesFolder, type FolderIdentity } from '../../shared/folder'
import {
  DEFAULT_SETTINGS,
  type AgentRunSnapshot,
  type BriefSnapshot,
  type CarbonideSettings,
  type GraphFailedEvent,
  type GraphSnapshot,
  type HeartbeatPayload,
  type LayoutLoad,
  type LayoutPositions,
  type ProjectChangedEvent,
  type ProjectOpenResult,
  type SettingsPatch
} from '../../shared/ipc'
import { chatKeys } from '../../shared/keys'
import { THEME_MODES, type ThemeState } from '../../shared/themes'
import { ON_LIMIT, type ChatPreferences, type TitlePreferences } from '../../shared/threads'
import { effectiveMode, modeCaution, permissionModeOptions } from './chat'
import { ChatKeyFields, sendKeyProblem, usedBy } from './ChatKeys'
import { McpServerFields, SkillFields } from './SessionSettings'
import { GraphCanvas, type BriefAsk } from './GraphCanvas'
import { LogoMark } from './LogoMark'
import { EffortKeyFields } from './ModelPicker'
import type { RunAction, RunMessage } from './RunReview'
import { useSkills } from './skills'
import { SkillsDialog } from './SkillsDialog'
import { threadSections, type ThreadManager } from './threads/manager'
import { messagesOf, threadTitle } from './threads/model'
import { ThreadRail } from './threads/ThreadRail'
import { useThreads } from './threads/useThreads'
import {
  Checkbox,
  CommandPalette,
  Console,
  Dialog,
  EmptyState,
  Field,
  IconButton,
  Kbd,
  SearchField,
  Select,
  Status,
  Toggle,
  Toolbar,
  ToolbarSeparator,
  type CommandItem,
  type ConsoleLine
} from './ui'
import { LAYOUT_VERSION } from '../../shared/graph'
import {
  ArrowClockwiseIcon,
  FolderOpenIcon,
  GearIcon,
  PlayIcon,
  SidebarIcon,
  StopIcon
} from './ui/icons/Icon'

const TITLE_FIELDS: Array<{ name: keyof TitlePreferences; label: string; placeholder: string }> = [
  { name: 'endpoint', label: 'Title endpoint', placeholder: 'http://localhost:11434/v1' },
  { name: 'model', label: 'Title model', placeholder: 'A small, cheap model' },
  { name: 'keyVariable', label: 'Environment variable with your key', placeholder: 'MY_API_KEY' },
  { name: 'instructions', label: 'Title instructions', placeholder: 'Use at most five words' }
]

const EMPTY_LAYOUT: LayoutLoad = { version: LAYOUT_VERSION, canvases: {}, notices: [], writable: true }

function formatHeartbeat(payload: HeartbeatPayload | null): string {
  if (!payload) {
    return 'Host starting'
  }
  return `Host ${payload.count}`
}

/**
 * `listed` is the run in the list at the moment the error arrived, if it was there. `discardToken` comes with a text
 * that warns about Discard.
 */
type RunError = RunMessage & {
  listed: AgentRunSnapshot | undefined
  discardToken?: string
}

/** Compares what an error can be about: if the run is listed, its status, if it is settled, and if its copy is left. */
function sameRunState(a: AgentRunSnapshot | undefined, b: AgentRunSnapshot | undefined): boolean {
  return a?.status === b?.status && a?.settled === b?.settled && a?.copyLeft === b?.copyLeft
}

export function ProductWindow(): ReactElement {
  const api = typeof window === 'undefined' ? undefined : window.carbonide
  const [settings, setSettings] = useState<CarbonideSettings>(DEFAULT_SETTINGS)
  const [themes, setThemes] = useState<ThemeState | null>(null)
  const reportedThemes = useRef<string[]>([])
  const [projectRoot, setProjectRoot] = useState<string | null>(null)
  /** The same as `projectRoot`, for answers that arrive before the next render. */
  const currentProject = useRef<string | null>(null)
  const [projectFolder, setProjectFolder] = useState<FolderIdentity | null>(null)
  // `fromGitCheck` marks the git error of a skills check, the only error that goes away when git works again.
  const [shownError, setShownError] = useState<{ text: string; fromGitCheck: boolean } | null>(null)
  const error = shownError?.text ?? null
  const [heartbeat, setHeartbeat] = useState<HeartbeatPayload | null>(null)
  const [lines, setLines] = useState<ConsoleLine[]>([])
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  /** Why the key that was chosen for Send was not saved. */
  const [sendProblem, setSendProblem] = useState<string | null>(null)
  const [recents, setRecents] = useState<string[]>([])
  const [graph, setGraph] = useState<GraphSnapshot | null>(null)
  const [briefs, setBriefs] = useState<BriefSnapshot | null>(null)
  const [layout, setLayout] = useState<LayoutLoad>(EMPTY_LAYOUT)
  const [layoutRoot, setLayoutRoot] = useState<string | null>(null)
  const [layoutEpoch, setLayoutEpoch] = useState(0)
  const [graphError, setGraphError] = useState<string | null>(null)
  const [graphLoading, setGraphLoading] = useState(false)
  const [agentRuns, setAgentRuns] = useState<AgentRunSnapshot[]>([])
  /** The runs of the last list, for the state of a run when an error arrives. */
  const listedRuns = useRef<AgentRunSnapshot[]>([])
  /** Why the last action on a run failed, by run. */
  const [runErrors, setRunErrors] = useState<Record<string, RunError>>({})
  /** What Remove copy asked before it deletes edits that were not accepted, by run. */
  const [copyQuestions, setCopyQuestions] = useState<Record<string, RunMessage>>({})
  const [busyRunIds, setBusyRunIds] = useState<string[]>([])
  const heartbeatCount = useRef<number | null>(null)
  const graphRef = useRef<GraphSnapshot | null>(null)
  const layoutRootRef = useRef<string | null>(null)
  const layoutReadyRef = useRef(true)
  const layoutWritableRef = useRef(true)
  const reportedLayoutNotice = useRef<string | null>(null)
  const loadSeq = useRef(0)
  const reportedUnreadable = useRef<string | null>(null)
  const reportedBriefs = useRef<{ root: string; notices: string[] } | null>(null)
  /** The left-out skills that the console already named, with their project. */
  const reportedSkills = useRef(new Set<string>())
  const newestBriefs = useRef<BriefSnapshot | null>(null)
  graphRef.current = graph
  layoutRootRef.current = layoutRoot

  const showProject = useCallback((root: string | null) => {
    currentProject.current = root
    setProjectRoot(root)
  }, [])

  const pushLine = useCallback((text: string) => {
    setLines((current) => [...current, { text, tone: 'output' }])
  }, [])

  const setError = useCallback((text: string | null, fromGitCheck = false) => {
    setShownError(text === null ? null : { text, fromGitCheck })
  }, [])

  const clearGitCheckError = useCallback(() => {
    setShownError((current) => (current?.fromGitCheck ? null : current))
  }, [])

  const mapShown = graph !== null && layoutRoot === graph.root && projectRoot === graph.root
  const skillsRoot = mapShown ? projectRoot : null
  const skills = useSkills(api?.skills, skillsRoot, currentProject, pushLine, setError, clearGitCheckError)
  const refreshSkills = skills.refresh

  // The commands depend on which files are there now.
  useEffect(() => {
    if (paletteOpen) {
      refreshSkills()
    }
  }, [paletteOpen, refreshSkills])

  const saving = useRef(Promise.resolve())
  /** Shows the change at once. The saved copy does not come back into the state, because it can be older than a later change. */
  const savePreferences = useCallback(
    (change: (preferences: ChatPreferences) => ChatPreferences) => {
      if (!api) {
        return
      }
      setSettings((current) => ({ ...current, chat: change(current.chat) }))
      // One at a time and from the saved state, because a save replaces all chat preferences.
      saving.current = saving.current
        .then(async () => {
          const saved = await api.settings.get()
          await api.settings.set({ chat: change(saved.chat) })
        })
        .catch(() => pushLine('The chat preferences could not be saved.'))
    },
    [api, pushLine]
  )

  const reportLayoutNotices = useCallback(
    (root: string | null, notices: string[]) => {
      const noticeKey = notices.join('\n')
      if (!root || !noticeKey || reportedLayoutNotice.current === `${root}:${noticeKey}`) {
        return
      }
      reportedLayoutNotice.current = `${root}:${noticeKey}`
      for (const notice of notices) {
        pushLine(notice)
      }
    },
    [pushLine]
  )

  const reportUnreadable = useCallback(
    (snapshot: GraphSnapshot) => {
      const key = `${snapshot.hostId}:${snapshot.root}:${snapshot.unreadable.join('\0')}`
      if (reportedUnreadable.current === key) {
        return
      }
      reportedUnreadable.current = key
      for (const path of snapshot.unreadable) {
        pushLine(`unreadable ${path}`)
      }
    },
    [pushLine]
  )

  const takeBriefs = useCallback(
    (snapshot: BriefSnapshot | null) => {
      const newest = newestBriefs.current
      // A message can be late, also one of the project that was open before.
      if (!snapshot || (newest?.hostId === snapshot.hostId && newest.revision >= snapshot.revision)) {
        return
      }
      newestBriefs.current = snapshot
      setBriefs(snapshot)
      const { root, notices } = snapshot
      const reported = reportedBriefs.current?.root === root ? reportedBriefs.current.notices : []
      reportedBriefs.current = { root, notices }
      for (const notice of notices) {
        if (!reported.includes(notice)) {
          pushLine(notice)
        }
      }
    },
    [pushLine]
  )

  const loadGraph = useCallback(
    async (quiet = false) => {
      if (!api) {
        return
      }
      const seq = ++loadSeq.current
      if (!quiet) {
        setGraphLoading(true)
      }
      try {
        const snapshot = await api.project.get()
        const nextGraph = await api.graph.get()
        const nextRoot = nextGraph?.root ?? snapshot.root
        let nextLayout: LayoutLoad = EMPTY_LAYOUT
        let layoutError: string | null = null
        try {
          nextLayout = nextRoot ? await api.layout.get(nextRoot) : EMPTY_LAYOUT
        } catch (error) {
          layoutError =
            error instanceof Error ? error.message : 'Saved positions could not be read.'
        }
        if (layoutError === null) {
          // A damaged file is set aside on the first read. A later load of the
          // same open can replace this one before the notice is shown.
          reportLayoutNotices(nextRoot, nextLayout.notices)
        }
        if (seq !== loadSeq.current) {
          return
        }
        const recoveredWritable =
          layoutRootRef.current === nextRoot &&
          layoutReadyRef.current &&
          !layoutWritableRef.current &&
          nextLayout.writable &&
          Object.values(nextLayout.canvases).some((positions) => Object.keys(positions).length > 0)
        const shouldReloadLayout =
          layoutError === null &&
          (layoutRootRef.current !== nextRoot || !layoutReadyRef.current || recoveredWritable)
        setGraph(nextGraph)
        setLayout(nextLayout)
        setLayoutRoot(nextRoot)
        layoutReadyRef.current = layoutError === null
        layoutWritableRef.current = layoutError === null && nextLayout.writable
        if (nextGraph) {
          reportUnreadable(nextGraph)
        }
        if (layoutError) {
          setGraphError(`Saved positions could not be read. ${layoutError}`)
        } else {
          if (shouldReloadLayout) {
            setLayoutEpoch((value) => value + 1)
          }
          if (nextGraph) {
            setGraphError(null)
          }
        }
      } catch (loadError) {
        if (seq !== loadSeq.current) {
          return
        }
        setGraphError(loadError instanceof Error ? loadError.message : 'The map could not be loaded.')
      } finally {
        if (seq === loadSeq.current) {
          setGraphLoading(false)
        }
      }
    },
    [api, pushLine, reportLayoutNotices, reportUnreadable]
  )

  const refreshProject = useCallback(async () => {
    if (!api) {
      return
    }
    const snapshot = await api.project.get()
    if (!snapshot.unknown) {
      showProject(snapshot.root)
      setProjectFolder(snapshot.folder ?? null)
    }
    // These do not come from the host, so the user can pick another project while it is slow to answer.
    setRecents(await api.project.recents())
    if (snapshot.unknown) {
      // The project can still be open, and clearing it would stop its chat turn. The next heartbeat asks again.
      return
    }
    if (!snapshot.root) {
      loadSeq.current += 1
      setGraph(null)
      setLayout(EMPTY_LAYOUT)
      setLayoutRoot(null)
      layoutReadyRef.current = true
      layoutWritableRef.current = true
      reportedLayoutNotice.current = null
      setGraphError(null)
      setGraphLoading(false)
      reportedUnreadable.current = null
      return
    }
    if (!graphRef.current && layoutRootRef.current !== snapshot.root) {
      setGraphLoading(true)
    }
    const nextGraph = await api.graph.get()
    const current = graphRef.current
    if (
      current &&
      nextGraph &&
      current.root === nextGraph.root &&
      current.hostId === nextGraph.hostId &&
      current.generation === nextGraph.generation &&
      layoutRootRef.current === nextGraph.root &&
      layoutReadyRef.current
    ) {
      return
    }
    if (!current && !nextGraph && layoutRootRef.current === snapshot.root) {
      setGraphLoading(false)
      return
    }
    await loadGraph(Boolean(current))
  }, [api, loadGraph, showProject])

  // `startTheme` shows the colors. This only has what the settings and the console say about the themes.
  useEffect(() => {
    if (!api) {
      return
    }
    const take = (state: ThemeState): void => {
      const reported = reportedThemes.current
      reportedThemes.current = state.problems
      setThemes(state)
      for (const problem of state.problems) {
        if (!reported.includes(problem)) {
          pushLine(problem)
        }
      }
    }
    const stop = api.theme.onUpdated(take)
    take(api.theme.current())
    return stop
  }, [api, pushLine])

  useEffect(() => {
    if (!api) {
      return
    }

    void api.settings.get().then(setSettings)
    void api.host
      .heartbeat()
      .then((payload) => {
        heartbeatCount.current = payload.count
        setHeartbeat(payload)
      })
      .catch(() => undefined)
    void refreshProject()
    void api.agentRun.list().then((list) => {
      listedRuns.current = list.runs
      setAgentRuns(list.runs)
    })

    const stopHeartbeat = api.host.onHeartbeat((payload) => {
      heartbeatCount.current = payload.count
      setHeartbeat(payload)
      void refreshProject()
    })
    const stopChanged = api.project.onChanged((event: ProjectChangedEvent) => {
      const paths = event.paths.join(', ')
      pushLine(`project.changed ${event.root} ${paths}`)
    })
    const stopGraph = api.graph.onUpdated((_snapshot: GraphSnapshot) => {
      loadSeq.current += 1
      void loadGraph(true)
    })
    const stopGraphFailed = api.graph.onFailed((event: GraphFailedEvent) => {
      loadSeq.current += 1
      setGraphError(event.error)
      setGraphLoading(false)
      pushLine(event.error)
    })
    const stopBriefs = api.briefs.onUpdated(takeBriefs)
    const stopRuns = api.agentRun.onUpdated((list) => {
      listedRuns.current = list.runs
      setAgentRuns(list.runs)
      // An error can say what the next click deletes, so it stays until Hide error, an action on the same run, or a
      // change of that run since the error arrived, for example when the host finished it after a restart.
      setRunErrors((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([id, { listed }]) =>
            sameRunState(listed, list.runs.find((run) => run.id === id))
          )
        )
      )
      // The next Remove copy deletes the edits, so its question stays for as long as the copy is kept.
      setCopyQuestions((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([id]) => list.runs.some((run) => run.id === id && run.copyKept))
        )
      )
    })

    return () => {
      stopBriefs()
      stopHeartbeat()
      stopChanged()
      stopGraph()
      stopGraphFailed()
      stopRuns()
    }
  }, [api, pushLine, refreshProject, takeBriefs])

  // Read them all when the window or a project opens. Updates bring the rest.
  useEffect(() => {
    void api?.briefs.get().then(takeBriefs)
  }, [api, graph?.root, graph?.hostId, takeBriefs])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setPaletteOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /** Shows the project that was opened. Returns the reason when none was. */
  const showOpened = useCallback(
    async (result: ProjectOpenResult): Promise<string | null> => {
      if (!result.ok) {
        if (result.canceled) {
          return null
        }
        setError(result.error)
        pushLine(result.error)
        return result.error
      }
      setError(null)
      showProject(result.root)
      setProjectFolder(result.folder ?? null)
      pushLine(`Opened ${result.root}`)
      setRecents((await api?.project.recents()) ?? [])
      await loadGraph()
      return null
    },
    [api, loadGraph, pushLine, setError, showProject]
  )

  const openProject = useCallback(async () => {
    if (api) {
      await showOpened(await api.project.open())
    }
  }, [api, showOpened])

  const openRecent = useCallback(
    async (path: string) => (api ? showOpened(await api.project.openPath(path)) : null),
    [api, showOpened]
  )

  const savedMode = projectRoot ? settings.permissionModes[projectRoot] : undefined
  // Another folder can be at the path that the mode was saved for.
  const defaultMode = savedMode && matchesFolder(projectFolder, savedMode.folder) ? savedMode.mode : 'supervised'
  const reportLeftOut = (root: string, skills: LeftOutSkill[]): void => {
    for (const { name, reason } of skills) {
      const key = JSON.stringify([root, name, reason])
      if (!reportedSkills.current.has(key)) {
        reportedSkills.current.add(key)
        pushLine(`Left out the skill "${name}". ${reason}`)
      }
    }
  }
  const delegatesAllowed = projectRoot
    ? matchesFolder(projectFolder, settings.delegateApprovals[projectRoot])
    : false

  const saveSettings = (patch: SettingsPatch): void => {
    // Changed chat preferences can still wait to be saved, so the answer may not have them yet.
    void api?.settings.set(patch).then((next) => setSettings((current) => ({ ...next, chat: current.chat })))
  }
  const allowDelegates = (allowed: boolean): void => {
    if (projectRoot && projectFolder) {
      saveSettings({ delegateApproval: { root: projectRoot, folder: allowed ? projectFolder : null } })
    }
  }

  const threads = useThreads(api, projectRoot, settings.chat, pushLine, {
    defaultMode,
    folder: projectFolder,
    delegates: { allowed: delegatesAllowed, allow: () => allowDelegates(true) },
    reopen: openRecent,
    onLeftOut: reportLeftOut
  })
  const agent = threads?.manager?.agentOf(threads.state.openId) ?? null
  /** The same as `threads.manager`, for answers that arrive after a later render. */
  const currentManager = useRef<ThreadManager | null>(null)
  currentManager.current = threads?.manager ?? null
  /** The ask that waits for the user to say yes to a new chat. */
  const [briefStart, setBriefStart] = useState<{ manager: ThreadManager; ask: BriefAsk } | null>(null)
  /** The project whose skills are being checked for an ask. A slow check must not hold up an ask in another project. */
  const checkingBriefAsk = useRef<ThreadManager | null>(null)
  /** What this window asked an agent for in the open project. The next ask for a canvas starts with the others. */
  const askedBriefs = useRef(new Set<string>())

  useEffect(
    () => () => {
      setBriefStart(null)
      askedBriefs.current.clear()
    },
    [projectRoot]
  )

  // A brief that arrived is done. If it goes out of date later, it is like one that nobody asked for.
  useEffect(() => {
    const map = graphRef.current
    if (askedBriefs.current.size === 0 || !map || !briefs?.settled || briefs.root !== map.root) {
      return
    }
    const cards = [...map.graph.groups, ...map.graph.nodes].map((card) => card.id)
    const pending = new Set(briefRequest(map.graph, briefs.briefs, cards)?.pending)
    askedBriefs.current = new Set([...askedBriefs.current].filter((key) => pending.has(key)))
  }, [briefs])

  /** Makes the request from the newest briefs, because an agent or git can have brought some since the click. */
  const sendBriefAsk = (manager: ThreadManager, { scope, ids }: BriefAsk, startNew: boolean): void => {
    const map = graphRef.current
    const known = newestBriefs.current
    if (map?.root !== manager.root || known?.root !== map.root || known.hostId !== map.hostId || !known.settled) {
      pushLine('The briefs are being read again. Ask again in a moment.')
      return
    }
    const request = briefRequest(map.graph, known.briefs, ids, scope === 'canvas' ? askedBriefs.current : undefined)
    if (!request) {
      pushLine('The briefs were updated in the meantime, so there is nothing to ask for.')
      return
    }
    if (manager.askForBriefs(request.prompt, startNew)) {
      request.keys.forEach((key) => askedBriefs.current.add(key))
    }
  }

  const askForBriefs = async (ask: BriefAsk): Promise<void> => {
    const manager = currentManager.current
    if (!manager || checkingBriefAsk.current === manager) {
      return
    }
    checkingBriefAsk.current = manager
    try {
      const ready = await skills.ensure()
      // The user can have opened another project while the files were checked.
      if (!ready || currentManager.current !== manager || currentProject.current !== manager.root) {
        return
      }
      if (manager.hasSession()) {
        sendBriefAsk(manager, ask, false)
      } else {
        setBriefStart({ manager, ask })
      }
    } finally {
      if (checkingBriefAsk.current === manager) {
        checkingBriefAsk.current = null
      }
    }
  }

  const confirmBrief = async (id: string, line: string): Promise<void> => {
    const root = currentProject.current
    if (!api || !root) {
      return
    }
    setError(null)
    const result = await api.briefs
      .confirm(root, id, line)
      .catch((): BriefConfirmResult => ({ ok: false, error: 'The host did not answer.' }))
    if (!result.ok && currentProject.current === root) {
      setError(result.error)
      pushLine(result.error)
    }
  }

  const defaultCaution = projectRoot && agent ? modeCaution(agent, effectiveMode(defaultMode, agent)) : null

  const saveLayout = useCallback(
    async (canvas: string, positions: LayoutPositions) => {
      const root = layoutRootRef.current
      if (!root || !layoutReadyRef.current || !api) {
        throw new Error('The layout could not be saved.')
      }
      if (!layoutWritableRef.current) {
        return
      }
      try {
        const next = await api.layout.set(root, canvas, positions)
        reportLayoutNotices(root, next.notices)
        if (layoutRootRef.current === root) {
          setLayout((current) => ({
            ...next,
            notices: next.notices.length > 0 ? next.notices : current.notices,
            writable: next.writable
          }))
        }
      } catch (saveError) {
        pushLine(saveError instanceof Error ? saveError.message : 'The layout could not be saved.')
        throw saveError instanceof Error ? saveError : new Error('The layout could not be saved.')
      }
    },
    [api, pushLine, reportLayoutNotices]
  )

  const clearRunError = (runId: string): void =>
    setRunErrors((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== runId)))

  const clearCopyQuestion = (runId: string): void =>
    setCopyQuestions((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== runId)))

  const runAction = (
    run: AgentRunSnapshot,
    action: RunAction,
    copyQuestionShown = false
  ): void => {
    const runId = run.id
    // Only a warning that is still on screen counts as shown. After a reload or Hide error, the host warns again.
    const tokenShown = runErrors[runId]?.discardToken
    setBusyRunIds((current) => (current.includes(runId) ? current : [...current, runId]))
    clearRunError(runId)
    const work =
      action === 'discard'
        ? api?.agentRun.discard(runId, copyQuestionShown, tokenShown)
        : api?.agentRun[action](runId)
    void work
      ?.then((result) => {
        if (result.ok) {
          return
        }
        const listed = listedRuns.current.find(({ id }) => id === runId)
        if (result.asksAboutCopy) {
          setCopyQuestions((current) => ({ ...current, [runId]: { run: listed ?? run, text: result.error } }))
          return
        }
        const { error: text, discardToken } = result
        setRunErrors((current) => ({ ...current, [runId]: { run: listed ?? run, listed, text, discardToken } }))
      })
      .finally(() => setBusyRunIds((current) => current.filter((id) => id !== runId)))
  }

  const skillsRun = skills.running?.root === projectRoot ? skills.running : null
  const skillsRunning = skillsRun !== null
  // When git could not be read, both commands are there to say so.
  const gitFailed = Boolean(skills.state?.gitError)
  const offerTitle =
    skills.state?.offer === 'update'
      ? 'Update brief skills'
      : skills.state?.offer === 'add' || skills.state?.paste || gitFailed
        ? 'Add brief skills'
        : null
  const canRemoveSkills = gitFailed || (skills.state?.removals.length ?? 0) > 0

  const commands = useMemo(() => {
    // The arrow keys follow this order, so the items of a group stay together.
    const items: CommandItem[] = [{ id: 'open', title: 'Open project', shortcut: '⌘O', group: 'Project' }]
    if (offerTitle && !skillsRunning) {
      items.push({ id: 'skills:offer', title: offerTitle, group: 'Project' })
    }
    if (canRemoveSkills && !skillsRunning) {
      items.push({ id: 'skills:remove', title: 'Remove brief skills', group: 'Project' })
    }
    items.push({ id: 'settings', title: 'Settings', group: 'App' }, { id: 'about', title: 'About Carbonide', group: 'App' })
    for (const path of recents) {
      items.push({
        id: `recent:${path}`,
        title: path,
        subtitle: 'Recent project',
        group: 'Recent'
      })
    }
    if (import.meta.env.DEV) {
      items.push({ id: 'galleries', title: 'Open component galleries', group: 'Dev' })
    }
    return items
  }, [canRemoveSkills, offerTitle, recents, skillsRunning])

  // Built only for an open palette, because every part of a reply changes the threads.
  const threadCommands = useMemo<CommandItem[]>(
    () =>
      !paletteOpen || !threads?.manager
        ? []
        : threadSections(threads.state).flatMap(({ section, threads: listed }) =>
            listed.map((thread) => ({
              id: `thread:${thread.id}`,
              title: threadTitle(thread),
              subtitle: section,
              keywords: [thread.branch ?? '', ...messagesOf(thread.items).map((message) => message.text)].join(' '),
              group: 'Threads'
            }))
          ),
    [paletteOpen, threads?.manager, threads?.state]
  )

  const onCommand = (id: string): void => {
    if (id.startsWith('thread:')) {
      threads?.manager?.open(id.slice('thread:'.length))
      return
    }
    if (id === 'new-thread') {
      threads?.manager?.newThread()
      return
    }
    if (id === 'open') {
      void openProject()
      return
    }
    if (id === 'settings') {
      setSettingsOpen(true)
      return
    }
    if (id === 'skills:offer' || id === 'skills:remove') {
      skills.ask(id === 'skills:remove' ? 'remove' : 'offer')
      return
    }
    if (id === 'about') {
      void api?.app.about()
      return
    }
    if (id === 'galleries') {
      window.location.search = '?gallery=1'
      return
    }
    if (id.startsWith('recent:')) {
      void openRecent(id.slice('recent:'.length))
    }
  }

  const ownSendKey = settings.composer.keys?.send
  const statusKind = skillsRun ? 'running' : error ? 'error' : projectRoot ? 'ready' : 'idle'
  const statusLabel = skillsRun
    ? `${skillsRun.kind === 'remove' ? 'Removing' : 'Adding'} brief skills`
    : error
      ? 'Needs attention'
      : projectRoot
        ? 'Ready'
        : 'Idle'

  return (
    <div className="product-shell">
      <header className="product-shell__top">
        <p className="product-shell__wordmark">
          <LogoMark size={18} />
          Carbonide
        </p>
        <div className="product-shell__top-end">
          <label className="product-shell__search">
            <SearchField
              label="Find a node"
              placeholder="Find a node"
              readOnly
              onClick={() => setPaletteOpen(true)}
            />
            <Kbd>Cmd K</Kbd>
          </label>
          <Toolbar label="Window controls">
            <IconButton label="Sidebar">
              <SidebarIcon size={16} />
            </IconButton>
            <IconButton label="Play" variant="filled">
              <PlayIcon size={16} />
            </IconButton>
            <IconButton label="Stop">
              <StopIcon size={16} />
            </IconButton>
            <IconButton label="Refresh">
              <ArrowClockwiseIcon size={16} />
            </IconButton>
            <ToolbarSeparator />
            <IconButton label="Open folder" onClick={() => void openProject()}>
              <FolderOpenIcon size={16} />
            </IconButton>
            <IconButton label="Settings" onClick={() => setSettingsOpen(true)}>
              <GearIcon size={16} />
            </IconButton>
          </Toolbar>
        </div>
      </header>
      <div className="product-shell__sash product-shell__sash--horizontal" role="separator" />
      <div className="product-shell__mid">
        <section className="product-shell__center" aria-label="Canvas">
          {projectRoot ? (
            mapShown ? (
              <GraphCanvas
                snapshot={graph}
                briefs={briefs?.root === graph.root && briefs.hostId === graph.hostId ? briefs : null}
                briefActions={{
                  canAsk: agent !== null,
                  ask: (ask) => void askForBriefs(ask),
                  confirm: (id, line) => void confirmBrief(id, line)
                }}
                layout={layout}
                layoutEpoch={layoutEpoch}
                onLayoutChange={saveLayout}
              />
            ) : (
              <EmptyState
                title={graphLoading ? 'Loading map' : 'Map unavailable'}
                description={
                  graphError ??
                  (graphLoading
                    ? 'Reading the Next.js project into the graph.'
                    : 'The last good map stays on screen after a failed reload.')
                }
              />
            )
          ) : (
            <EmptyState
              title="No graph yet"
              description="The folder must be a Next.js app."
              action={
                <button type="button" className="product-shell__text-link" onClick={() => void openProject()}>
                  <FolderOpenIcon size={16} />
                  Open project
                </button>
              }
            />
          )}
          {error ? <p className="product-shell__error">{error}</p> : null}
          {projectRoot && graph && graphError ? (
            <p className="product-shell__error">{graphError}</p>
          ) : null}
        </section>
        <div className="product-shell__sash product-shell__sash--vertical" role="separator" />
        <ThreadRail
          api={api}
          root={projectRoot}
          open={threads}
          preferences={settings.chat}
          savePreferences={savePreferences}
          view={settings.chatView}
          onViewChange={(chatView) => saveSettings({ chatView })}
          composer={settings.composer}
          runs={agentRuns.filter(
            (run) =>
              !projectRoot ||
              run.projectRoot === projectRoot ||
              run.canonicalRoot === projectRoot ||
              // Its folder cannot be opened, so the run must stay in reach from any project.
              run.projectMissing
          )}
          busyRunIds={busyRunIds}
          runErrors={runErrors}
          copyQuestions={copyQuestions}
          onHideRunError={clearRunError}
          onHideCopyQuestion={clearCopyQuestion}
          onRunAction={runAction}
          notice={pushLine}
        />
      </div>
      <div className="product-shell__sash product-shell__sash--horizontal" role="separator" />
      <div className="product-shell__console">
        <Console
          lines={lines}
          showPlay={false}
          emptyLabel="No output yet."
          onClear={() => setLines([])}
        />
      </div>
      <footer className="product-shell__status">
        <div className="product-shell__status-left">
          <span>{projectRoot ?? 'No project'}</span>
          <span>{formatHeartbeat(heartbeat)}</span>
        </div>
        <div className="product-shell__status-right">
          <Status kind={statusKind}>{statusLabel}</Status>
        </div>
      </footer>
      <CommandPalette
        open={paletteOpen}
        items={
          threads?.manager
            ? [...commands, { id: 'new-thread', title: 'New thread', group: 'Threads' }, ...threadCommands]
            : commands
        }
        placeholder="Find a command or a thread"
        onOpenChange={setPaletteOpen}
        onSelect={onCommand}
      />
      <SkillsDialog skills={skills} hidden={paletteOpen || settingsOpen} />
      <Dialog
        open={briefStart !== null && briefStart.manager === threads?.manager && !paletteOpen && !settingsOpen}
        title="Start a chat for the briefs?"
        description="No conversation is open. A new one asks your agent to write the briefs in its own copy of the project. You accept or discard them before this project changes."
        confirmLabel="Start chat"
        confirmKind="primary"
        onConfirm={() => {
          if (briefStart) {
            sendBriefAsk(briefStart.manager, briefStart.ask, true)
          }
        }}
        onOpenChange={() => setBriefStart(null)}
      />
      <Dialog
        open={settingsOpen}
        title="Settings"
        className="settings-dialog"
        description="Settings are saved on this machine. Clear a shortcut with Backspace."
        kind="form"
        confirmLabel="Done"
        cancelLabel="Close"
        onOpenChange={setSettingsOpen}
        onConfirm={() => setSettingsOpen(false)}
      >
        <div className="product-shell__preferences">
          <Select
            label="Theme"
            value={settings.theme.mode}
            options={[
              { value: 'system', label: 'System' },
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' }
            ]}
            onValueChange={(value) =>
              saveSettings({ theme: { mode: THEME_MODES.find((mode) => mode === value) ?? 'system' } })
            }
          />
          {(['light', 'dark'] as const).map((type) => (
            <Select
              key={type}
              label={type === 'light' ? 'Light theme' : 'Dark theme'}
              value={settings.theme[type]}
              placeholder="Choose a theme"
              options={(themes?.themes ?? [])
                .filter((theme) => theme.type === type)
                .map(({ id, name }) => ({ value: id, label: name }))}
              onValueChange={(id) => saveSettings({ theme: { [type]: id } })}
            />
          ))}
          {themes?.problems.map((problem) => (
            <p key={problem} className="chat-composer__problem">
              {problem}
            </p>
          ))}
          <Toggle
            checked={settings.composer.liveMarkdown}
            onCheckedChange={(liveMarkdown) => saveSettings({ composer: { liveMarkdown } })}
          >
            Style Markdown while typing
          </Toggle>
          <Select
            label="While the agent works"
            value={settings.composer.followUp}
            options={[
              { value: 'queue', label: 'Queue the next message' },
              { value: 'steer', label: 'Steer the running turn' }
            ]}
            onValueChange={(value) => saveSettings({ composer: { followUp: value === 'steer' ? 'steer' : 'queue' } })}
          />
          <Select
            label="Send with"
            value={ownSendKey ? 'own' : settings.composer.sendKey}
            options={[
              { value: 'enter', label: 'Enter' },
              { value: 'mod-enter', label: 'Cmd or Ctrl + Enter' },
              ...(ownSendKey ? [{ value: 'own', label: ownSendKey }] : [])
            ]}
            onValueChange={(value) => {
              if (value === 'own') {
                return
              }
              const sendKey = value === 'mod-enter' ? 'mod-enter' : 'enter'
              const taken = sendKeyProblem(settings.composer, sendKey, settings.chat.effortKeys)
              setSendProblem(taken)
              if (!taken) {
                const { send, ...keys } = settings.composer.keys ?? {}
                saveSettings({ composer: { sendKey, ...(send ? { keys } : {}) } })
              }
            }}
          />
          {sendProblem ? (
            <p className="chat-rail__hint" role="alert">
              {sendProblem}
            </p>
          ) : null}
          {projectRoot && projectFolder && agent ? (
            <Select
              label="Permissions for new chats in this project"
              value={effectiveMode(defaultMode, agent) ?? ''}
              placeholder="Choose a permission mode"
              options={permissionModeOptions(agent)}
              onValueChange={(value) => {
                const mode = PERMISSION_MODES.find((entry) => entry === value)
                if (mode) {
                  saveSettings({ permissionMode: { root: projectRoot, mode, folder: projectFolder } })
                }
              }}
            />
          ) : null}
          {defaultCaution ? <p className="chat-rail__weak">{defaultCaution}</p> : null}
          {projectRoot && projectFolder ? (
            <Checkbox checked={delegatesAllowed} onChange={(event) => allowDelegates(event.target.checked)}>
              Let agents start child threads in this project without asking
            </Checkbox>
          ) : null}
          <Checkbox
            checked={settings.chatView.announceMessages}
            onChange={(event) => saveSettings({ chatView: { announceMessages: event.target.checked } })}
          >
            Read agent messages to a screen reader
          </Checkbox>
          <Checkbox
            checked={settings.chatView.announceSteps}
            onChange={(event) => saveSettings({ chatView: { announceSteps: event.target.checked } })}
          >
            Read the current step to a screen reader
          </Checkbox>
          <Checkbox
            checked={settings.chatView.titleStatus}
            onChange={(event) => saveSettings({ chatView: { titleStatus: event.target.checked } })}
          >
            Show the chat status in the window title
          </Checkbox>
          <Select
            label="When a usage limit stops a thread"
            value={settings.chat.onLimit}
            options={[
              { value: 'ask', label: 'Ask me' },
              { value: 'resume', label: 'Resume at reset' },
              { value: 'snooze', label: 'Snooze until reset' }
            ]}
            onValueChange={(value) =>
              savePreferences((saved) => ({ ...saved, onLimit: ON_LIMIT.find((entry) => entry === value) ?? 'ask' }))
            }
          />
          <p className="ui-dialog__description">
            Thread titles come from the first prompt. To have a model write them, enter a local endpoint, or an https
            endpoint with the environment variable that holds your own key.
          </p>
          {TITLE_FIELDS.map(({ name, label, placeholder }) => (
            <Field
              key={name}
              label={label}
              placeholder={placeholder}
              autoComplete="off"
              value={settings.chat.titles[name]}
              onChange={(event) => {
                const { value } = event.target
                savePreferences((saved) => ({ ...saved, titles: { ...saved.titles, [name]: value } }))
              }}
            />
          ))}
          <EffortKeyFields
            preferences={settings.chat}
            savePreferences={savePreferences}
            isTaken={(shortcut) => usedBy(shortcut, chatKeys(settings.composer), undefined) !== null}
          />
          <ChatKeyFields
            settings={settings.composer}
            effortKeys={settings.chat.effortKeys}
            onChange={(keys) => {
              setSendProblem(null)
              saveSettings({ composer: { keys } })
            }}
          />
          {api ? (
            <McpServerFields
              api={api.mcp}
              servers={settings.mcpServers}
              onChange={(mcpServers) => setSettings((current) => ({ ...current, mcpServers }))}
            />
          ) : null}
          {api && projectRoot ? (
            <SkillFields
              catalog={api.chat.catalog}
              root={projectRoot}
              hidden={settings.hiddenSkills[projectRoot] ?? []}
              onChange={(names) => saveSettings({ hiddenSkills: { root: projectRoot, names } })}
            />
          ) : null}
        </div>
      </Dialog>
    </div>
  )
}
