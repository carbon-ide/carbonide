import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { flushSync } from 'react-dom'
import { PERMISSION_MODES } from '../../shared/adapters'
import type { LeftOutSkill } from '../../shared/chat'
import { allBriefsWait, briefRequest } from '../../shared/brief-request'
import type { BriefConfirmResult } from '../../shared/briefs'
import { matchesFolder, type FolderIdentity } from '../../shared/folder'
import {
  DEFAULT_SETTINGS,
  type AgentRunSnapshot,
  type BriefSnapshot,
  type CarbonideSettings,
  type EditAction,
  type GraphFailedEvent,
  type GraphSnapshot,
  type HeartbeatPayload,
  type LayoutLoad,
  type LayoutPositions,
  type ProjectChangedEvent,
  type ProjectOpenResult,
  type SettingsPatch
} from '../../shared/ipc'
import { chatKeys, isPressed } from '../../shared/keys'
import type { Panel, PanelLayout } from '../../shared/panels'
import { THEME_MODES, type ThemeState } from '../../shared/themes'
import { ON_LIMIT, type ChatPreferences, type TitlePreferences } from '../../shared/threads'
import { effectiveMode, modeCaution, permissionModeOptions } from './chat'
import { ChatKeyFields, sendKeyProblem, usedBy } from './ChatKeys'
import { ChatAnnouncer, titleStatusOf } from './ChatRail'
import { McpServerFields, SkillFields } from './SessionSettings'
import { GraphCanvas } from './GraphCanvas'
import { EffortKeyFields } from './ModelPicker'
import { HiddenRunMessage, RunReview, type RunAction, type RunMessage } from './RunReview'
import { matchesShortcut, menusOf, paletteItems, type Command } from './shell/commands'
import { FilesPanel } from './shell/FilesPanel'
import { briefsToReview, changesToReview, folderName, writtenBriefs, type WrittenBriefs } from './shell/fileTree'
import { PanelEdge } from './shell/PanelEdge'
import { usePanels, type FittedPanel } from './shell/panels'
import { StatusBar } from './shell/StatusBar'
import { TitleBar } from './shell/TitleBar'
import { useSkills } from './skills'
import { SkillsDialog } from './SkillsDialog'
import { connectedAgent, StartScreen, useAgentList, type FirstMessage } from './StartScreen'
import { statusOf, threadSections, threadToStop, type ThreadManager } from './threads/manager'
import { messagesOf, threadTitle } from './threads/model'
import { ThreadRail } from './threads/ThreadRail'
import { ThreadsPanel, ThreadUndo } from './threads/ThreadsPanel'
import { useThreads } from './threads/useThreads'
import {
  Checkbox,
  CommandPalette,
  Console,
  Dialog,
  EmptyState,
  Field,
  Select,
  Tabs,
  Toggle,
  type CommandItem,
  type ConsoleLine
} from './ui'
import { LAYOUT_VERSION } from '../../shared/graph'
import { ChatIcon, FolderIcon, FolderOpenIcon, MapIcon } from './ui/icons/Icon'

const TITLE_FIELDS: Array<{ name: keyof TitlePreferences; label: string; placeholder: string }> = [
  { name: 'endpoint', label: 'Title endpoint', placeholder: 'http://localhost:11434/v1' },
  { name: 'model', label: 'Title model', placeholder: 'A small, cheap model' },
  { name: 'keyVariable', label: 'Environment variable with your key', placeholder: 'MY_API_KEY' },
  { name: 'instructions', label: 'Title instructions', placeholder: 'Use at most five words' }
]

const EMPTY_LAYOUT: LayoutLoad = { version: LAYOUT_VERSION, canvases: {}, notices: [], writable: true }

const EDIT_COMMANDS: Array<{ action: EditAction; title: string; shortcut: string }> = [
  { action: 'undo', title: 'Undo', shortcut: 'Mod+Z' },
  { action: 'redo', title: 'Redo', shortcut: 'Mod+Shift+Z' },
  { action: 'cut', title: 'Cut', shortcut: 'Mod+X' },
  { action: 'copy', title: 'Copy', shortcut: 'Mod+C' },
  { action: 'paste', title: 'Paste', shortcut: 'Mod+V' },
  { action: 'selectAll', title: 'Select all', shortcut: 'Mod+A' }
]

const PANEL_COMMANDS: Array<{ panel: Panel; name: string; shortcut: string }> = [
  { panel: 'left', name: 'sidebar', shortcut: 'Mod+B' },
  { panel: 'bottom', name: 'bottom panel', shortcut: 'Mod+J' },
  { panel: 'right', name: 'chat', shortcut: 'Mod+Shift+B' }
]

const PALETTE_COMMAND = 'palette'

type SidebarTab = 'files' | 'threads'

/**
 * `listed` is the run in the list at the moment the error arrived, if it was there. `discardToken` comes with a text
 * that warns about Discard. `restartToken` is set while the window asks about a restart of the background process.
 */
type RunError = RunMessage & {
  listed: AgentRunSnapshot | undefined
  restartToken?: string
  discardToken?: string
}

/**
 * Compares what an error can be about: if the run is listed, its status, if it is settled, if its copy is left, and if
 * its agent needs a restart to end.
 */
function sameRunState(a: AgentRunSnapshot | undefined, b: AgentRunSnapshot | undefined): boolean {
  return (
    a?.status === b?.status &&
    a?.settled === b?.settled &&
    a?.copyLeft === b?.copyLeft &&
    a?.needsRestart === b?.needsRestart
  )
}

export function ProductWindow(): ReactElement {
  const api = typeof window === 'undefined' ? undefined : window.carbonide
  const [settings, setSettings] = useState<CarbonideSettings>(DEFAULT_SETTINGS)
  const [themes, setThemes] = useState<ThemeState | null>(null)
  const reportedThemes = useRef<string[]>([])
  const [projectRoot, setProjectRoot] = useState<string | null>(null)
  /** The same as `projectRoot`, for answers that arrive before the next render. */
  const currentProject = useRef<string | null>(null)
  /**
   * The host said once which project is open, or that none is. It can be slow to answer while it opens the last project,
   * and a start screen would then go away with what the user typed or started there.
   */
  const [projectKnown, setProjectKnown] = useState<'asking' | 'slow' | 'known'>('asking')
  /** A project was open in this window. When it is lost, its threads stay on screen, so the start screen does not come. */
  const [hadProject, setHadProject] = useState(false)
  /** The message that a new project starts with, until its threads can take it. */
  const [firstMessage, setFirstMessage] = useState<(FirstMessage & { root: string }) | null>(null)
  const [projectFolder, setProjectFolder] = useState<FolderIdentity | null>(null)
  const [branch, setBranch] = useState<string | null>(null)
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('files')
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
  /** Changes only together with `agentRuns`. */
  const runBriefs = useRef<WrittenBriefs>(new Map())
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
    if (root !== null) {
      setHadProject(true)
    }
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

  const takeRuns = useCallback((runs: AgentRunSnapshot[]) => {
    listedRuns.current = runs
    runBriefs.current = writtenBriefs(runBriefs.current, runs)
    setAgentRuns(runs)
  }, [])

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
      setBranch(snapshot.branch ?? null)
    }
    setProjectKnown((current) => (snapshot.unknown && current !== 'known' ? 'slow' : 'known'))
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
    void api.agentRun.list().then((list) => takeRuns(list.runs))

    const stopHeartbeat = api.host.onHeartbeat((payload) => {
      heartbeatCount.current = payload.count
      setHeartbeat(payload)
      void refreshProject()
    })
    const stopNotices = api.host.onNotice(pushLine)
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
      takeRuns(list.runs)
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
      stopNotices()
      stopChanged()
      stopGraph()
      stopGraphFailed()
      stopRuns()
    }
  }, [api, pushLine, refreshProject, takeBriefs, takeRuns])

  // Read them all when the window or a project opens. Updates bring the rest.
  useEffect(() => {
    void api?.briefs.get().then(takeBriefs)
  }, [api, graph?.root, graph?.hostId, takeBriefs])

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
      // The next heartbeat brings the one of this project.
      setBranch(null)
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

  const showCreated = useCallback(
    (result: ProjectOpenResult, first?: FirstMessage) => {
      if (result.ok && first) {
        setFirstMessage({ ...first, root: result.root })
      }
      return showOpened(result)
    },
    [showOpened]
  )

  const starting = projectRoot === null && !hadProject
  const agentList = useAgentList(api?.chat, starting && projectKnown === 'known')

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
    // Changed chat preferences and panels can still wait to be saved, so the answer may not have them yet.
    void api?.settings
      .set(patch)
      .then((next) => setSettings((current) => ({ ...next, chat: current.chat, panels: current.panels })))
  }
  const savePanels = (root: string, layout: PanelLayout): void => {
    setSettings((current) => ({ ...current, panels: { ...current.panels, [root]: layout } }))
    api?.settings
      .set({ panels: { root, layout } })
      .catch(() => pushLine('The sizes of the panels could not be saved.'))
  }
  const panels = usePanels(projectRoot, projectRoot === null ? undefined : settings.panels[projectRoot], savePanels)
  // The start screen has the whole window. The panels come back as they were with the project.
  const shownPanel = (panel: Panel): FittedPanel =>
    starting ? { ...panels.shown[panel], open: false } : panels.shown[panel]
  const [left, right, bottom] = [shownPanel('left'), shownPanel('right'), shownPanel('bottom')]
  const openPanel = (panel: Panel, open: boolean): void => {
    if (!starting) {
      panels.setOpen(panel, open)
    }
  }
  const allowDelegates = (allowed: boolean): void => {
    if (projectRoot && projectFolder) {
      saveSettings({ delegateApproval: { root: projectRoot, folder: allowed ? projectFolder : null } })
    }
  }

  const threads = useThreads(api, projectRoot, settings.chat, pushLine, {
    defaultMode,
    hidden: !right.open,
    folder: projectFolder,
    delegates: { allowed: delegatesAllowed, allow: () => allowDelegates(true) },
    reopen: openRecent,
    onLeftOut: reportLeftOut
  })
  const agent = threads?.manager?.agentOf(threads.state.openId) ?? null
  /** The same as `threads.manager`, for answers that arrive after a later render. */
  const currentManager = useRef<ThreadManager | null>(null)
  currentManager.current = threads?.manager ?? null
  /** The same as `settings.hiddenSkills`, because the user can turn a skill off between the click and the request. */
  const currentHiddenSkills = useRef(settings.hiddenSkills)
  currentHiddenSkills.current = settings.hiddenSkills
  /** The ask for the briefs of some cards that waits for the user to say yes to a new chat. */
  const [briefStart, setBriefStart] = useState<{ manager: ThreadManager; ids: string[] } | null>(null)
  /** The project whose skills are being checked for an ask. A slow check must not hold up an ask in another project. */
  const checkingBriefAsk = useRef<ThreadManager | null>(null)

  useEffect(() => () => setBriefStart(null), [projectRoot])

  /** Makes the request from the newest briefs, because an agent or git can have brought some since the click. */
  const sendBriefAsk = (manager: ThreadManager, ids: string[], startNew: boolean): void => {
    const map = graphRef.current
    const known = newestBriefs.current
    if (map?.root !== manager.root || known?.root !== map.root || known.hostId !== map.hostId || !known.settled) {
      pushLine('The briefs are being read again. Ask again in a moment.')
      return
    }
    const waiting = briefsToReview(runBriefs.current, listedRuns.current, manager.root)
    const request = briefRequest(map.graph, known.briefs, ids, waiting)
    if (!request) {
      pushLine(
        allBriefsWait(map.graph, known.briefs, ids, waiting)
          ? 'An agent already wrote these briefs. They wait for Accept.'
          : 'The briefs were updated in the meantime, so there is nothing to ask for.'
      )
      return
    }
    // The request says to follow this skill, and a session is told not to when it is off.
    if (currentHiddenSkills.current[manager.root]?.includes('initialize')) {
      const reason = 'The skill "initialize" is turned off for this project. Turn it on in the settings to ask for briefs.'
      setError(reason)
      pushLine(reason)
      return
    }
    if (manager.askForBriefs(request.prompt, startNew) === 'busy') {
      const reason = 'The agent is working. Ask for the briefs when it is done, or in a new chat.'
      setError(reason)
      pushLine(reason)
      return
    }
    // The chat shows the request, or says why it was not sent.
    openPanel('right', true)
  }

  const askForBriefs = async (ids: string[]): Promise<void> => {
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
        sendBriefAsk(manager, ids, false)
      } else {
        setBriefStart({ manager, ids })
      }
    } finally {
      if (checkingBriefAsk.current === manager) {
        checkingBriefAsk.current = null
      }
    }
  }

  const confirmBrief = async (id: string, line: string): Promise<void> => {
    const root = currentProject.current
    if (!api || !root || !briefs) {
      return
    }
    setError(null)
    const result = await api.briefs
      // The briefs of this render are the ones that the user saw.
      .confirm(root, id, line, briefs.revision)
      .catch((): BriefConfirmResult => ({ ok: false, error: 'The host did not answer.' }))
    if (!result.ok && currentProject.current === root) {
      setError(result.error)
      pushLine(result.error)
    }
  }

  // The threads of a new project are read first, so its message waits for them.
  const firstManager = threads?.manager ?? null
  const setPanelOpen = panels.setOpen
  useEffect(() => {
    if (!firstMessage || (projectRoot === firstMessage.root && firstManager?.root !== projectRoot)) {
      return
    }
    setFirstMessage(null)
    if (!firstManager || projectRoot !== firstMessage.root) {
      // Another project was opened in the meantime.
      return
    }
    const { text, choice, supervised } = firstMessage
    firstManager.newThread()
    const id = firstManager.getState().openId
    if (id !== null) {
      firstManager.editMessage(id, (draft) => ({ ...draft, text }))
      if (supervised) {
        firstManager.submit(id, { picked: choice })
      }
    }
    setPanelOpen('right', true)
  }, [firstManager, firstMessage, projectRoot, setPanelOpen])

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
        const { error: text, discardToken, restartToken } = result
        setRunErrors((current) => ({
          ...current,
          [runId]: { run: listed ?? run, listed, text, discardToken, restartToken }
        }))
      })
      .finally(() => setBusyRunIds((current) => current.filter((id) => id !== runId)))
  }

  /** The errors of runs that are not in the list any more. */
  const goneRunErrors = Object.values(runErrors).filter(({ run }) => !agentRuns.some(({ id }) => id === run.id))

  const stuck = Object.values(runErrors).find(({ restartToken }) => restartToken !== undefined)

  /** The error stays after a no, and the next action on the run asks again. */
  const answerRestart = ({ run, restartToken }: RunError, restart: boolean): void => {
    setRunErrors((current) =>
      Object.fromEntries(Object.entries(current).map(([id, entry]) => [id, { ...entry, restartToken: undefined }]))
    )
    if (!restart || restartToken === undefined) {
      return
    }
    setBusyRunIds((current) => (current.includes(run.id) ? current : [...current, run.id]))
    void api?.host
      .restart(restartToken)
      .then(() => clearRunError(run.id))
      .catch(() => pushLine('The background process could not be restarted.'))
      .finally(() => setBusyRunIds((current) => current.filter((id) => id !== run.id)))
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

  const mac = api?.platform === 'darwin'
  const manager = threads?.manager ?? null
  const toStop = threads && manager ? threadToStop(threads.state) : null
  const showChat = (): void => openPanel('right', true)
  const keys = chatKeys(settings.composer)
  const showSidebar = (tab: SidebarTab): void => {
    setSidebarTab(tab)
    openPanel('left', true)
  }

  // The arrow keys of the palette follow this order, so the commands of a group stay together.
  const projectCommands: Command[] = [
    {
      id: 'open',
      title: 'Open project',
      shortcut: 'Mod+O',
      group: 'Project',
      menu: 'File',
      run: () => void openProject()
    },
    ...(offerTitle && !skillsRunning
      ? [{ id: 'skills:offer', title: offerTitle, group: 'Project', menu: 'File' as const, run: () => skills.ask('offer') }]
      : []),
    ...(canRemoveSkills && !skillsRunning
      ? [
          {
            id: 'skills:remove',
            title: 'Remove brief skills',
            group: 'Project',
            menu: 'File' as const,
            run: () => skills.ask('remove')
          }
        ]
      : []),
    {
      id: 'settings',
      title: 'Settings',
      shortcut: 'Mod+,',
      group: 'App',
      menu: 'File',
      run: () => setSettingsOpen(true)
    },
    { id: 'about', title: 'About Carbonide', group: 'App', menu: 'Help', run: () => void api?.app.about() },
    ...recents.map((path) => ({
      id: `recent:${path}`,
      title: path,
      subtitle: 'Recent project',
      group: 'Recent',
      menu: 'File' as const,
      run: () => void openRecent(path)
    })),
    {
      id: 'new-thread',
      title: 'New thread',
      shortcut: 'Mod+N',
      group: 'Threads',
      menu: 'Run',
      disabled: !manager,
      run: () => {
        manager?.newThread()
        showChat()
      }
    },
    {
      id: 'stop-turn',
      title: 'Stop turn',
      // The chat listens to this key itself, and only while it is on screen.
      shortcut: right.open ? keys.stop?.replace('Escape', 'Esc') : undefined,
      handled: true,
      group: 'Threads',
      menu: 'Run',
      disabled: !toStop,
      run: () => {
        if (toStop) {
          manager?.stop(toStop.id)
        }
      }
    }
  ]
  const windowCommands: Command[] = [
    {
      id: PALETTE_COMMAND,
      title: 'Command palette',
      shortcut: 'Mod+K',
      group: 'Palette',
      menu: 'View',
      run: () => setPaletteOpen(true)
    },
    ...PANEL_COMMANDS.map(({ panel, name, shortcut }) => ({
      id: `panel:${panel}`,
      title: `${shownPanel(panel).open ? 'Hide' : 'Show'} ${name}`,
      shortcut,
      group: 'View',
      menu: 'View' as const,
      disabled: starting,
      run: () => panels.toggle(panel)
    })),
    {
      id: 'files',
      title: 'Go to files',
      group: 'View',
      menu: 'View',
      disabled: starting,
      run: () => showSidebar('files')
    },
    {
      id: 'threads',
      title: 'Go to threads',
      group: 'View',
      menu: 'View',
      disabled: starting,
      run: () => showSidebar('threads')
    },
    ...EDIT_COMMANDS.map(({ action, title, shortcut }) => ({
      id: `edit:${action}`,
      title,
      shortcut,
      handled: true,
      group: 'Edit',
      menu: 'Edit' as const,
      run: () => void api?.frame.edit(action)
    })),
    ...(import.meta.env.DEV
      ? [
          {
            id: 'galleries',
            title: 'Open component galleries',
            group: 'Dev',
            menu: 'Help' as const,
            run: () => {
              window.location.search = '?gallery=1'
            }
          }
        ]
      : [])
  ]
  const commands = [...projectCommands, ...windowCommands]

  const latestCommands = useRef({ commands, mac, keys, chatShown: right.open, showChat })
  latestCommands.current = { commands, mac, keys, chatShown: right.open, showChat }
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const { commands, mac, keys } = latestCommands.current
      if (Object.values(keys).some((shortcut) => isPressed(event, shortcut))) {
        // The user can have given this key to the chat before the window used it.
        return
      }
      const command = commands.find(
        ({ shortcut, handled }) => shortcut && !handled && matchesShortcut(event, shortcut, mac)
      )
      // A dialog keeps the keyboard, except that the palette can always open.
      const covered = command?.id !== PALETTE_COMMAND && document.querySelector('[aria-modal="true"]') !== null
      if (!command || command.disabled || covered || event.defaultPrevented) {
        return
      }
      event.preventDefault()
      if (!event.repeat) {
        command.run()
      }
    }
    // The chat opens its own search. It has to be on screen before that, or the search could not take the focus.
    const onFind = (event: KeyboardEvent): void => {
      const { keys, chatShown, showChat } = latestCommands.current
      if (!chatShown && isPressed(event, keys.find) && !document.querySelector('[aria-modal="true"]')) {
        flushSync(showChat)
      }
    }
    window.addEventListener('keydown', onFind, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onFind, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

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
      manager?.open(id.slice('thread:'.length))
      showChat()
      return
    }
    const command = commands.find((entry) => entry.id === id)
    if (!command?.disabled) {
      command?.run()
    }
  }

  const ownSendKey = settings.composer.keys?.send
  const work = skillsRun
    ? ({ kind: 'running', text: `${skillsRun.kind === 'remove' ? 'Removing' : 'Adding'} brief skills` } as const)
    : error
      ? ({ kind: 'error', text: 'Needs attention' } as const)
      : null
  const changes = useMemo(() => changesToReview(agentRuns, projectRoot), [agentRuns, projectRoot])
  const waitingBriefs = useMemo(() => briefsToReview(runBriefs.current, agentRuns, projectRoot), [agentRuns, projectRoot])
  const waitingThreads =
    threads && manager
      ? threads.state.threads.filter((thread) => ['approval', 'input'].includes(statusOf(threads.state, thread))).length
      : 0
  const projectName = projectRoot && folderName(projectRoot)
  const { drag } = panels
  const panelClass = (panel: Panel): string =>
    drag?.panel === panel && drag.closing ? 'shell-panel shell-panel--closing' : 'shell-panel'

  return (
    <div className={drag ? 'product-shell product-shell--dragged' : 'product-shell'}>
      <TitleBar
        frame={api?.frame}
        mac={mac}
        menus={menusOf(commands, mac)}
        onCommand={onCommand}
        status={titleStatusOf(threads?.state ?? null, settings.chatView)}
        project={projectName}
        searches={manager ? 'find a thread or run a command' : 'run a command'}
        shown={starting ? null : { left: left.open, bottom: bottom.open, right: right.open }}
        onToggle={panels.toggle}
        onOpenPalette={() => setPaletteOpen(true)}
      />
      <div className="product-shell__body">
        <section
          id="sidebar"
          className={panelClass('left')}
          aria-label="Sidebar"
          hidden={!left.open}
          style={{ width: left.size }}
        >
          <Tabs
            className="sidebar"
            label="Sidebar views"
            value={sidebarTab}
            onValueChange={(tab) => setSidebarTab(tab === 'threads' ? 'threads' : 'files')}
            keepPanels
            items={[
              {
                id: 'files',
                label: 'Files',
                icon: <FolderIcon size={16} />,
                iconOnly: true,
                panel: projectRoot ? (
                  <FilesPanel
                    key={projectRoot}
                    api={api}
                    root={projectRoot}
                    changes={changes}
                    visible={left.open && sidebarTab === 'files'}
                  />
                ) : (
                  <p className="sidebar__empty">Open a project to see its files.</p>
                )
              },
              {
                id: 'threads',
                label: 'Threads',
                icon: <ChatIcon size={16} />,
                iconOnly: true,
                panel: <ThreadsPanel api={api} root={projectRoot} open={threads} notice={pushLine} onOpen={showChat} />
              }
            ]}
          />
        </section>
        {left.open ? <PanelEdge panel="left" label="Resize sidebar" controls="sidebar" panels={panels} /> : null}
        <div className="product-shell__middle">
          {starting ? (
            <section className="shell-panel product-shell__center" aria-label="Start">
              {projectKnown === 'known' ? (
                <StartScreen
                  api={api}
                  error={error}
                  runs={agentRuns}
                  agents={agentList}
                  preferences={settings.chat}
                  savePreferences={savePreferences}
                  sendKey={keys.send}
                  onOpenFolder={openProject}
                  onOpenRecent={openRecent}
                  onOpened={showCreated}
                  onRecents={setRecents}
                >
                  {agentRuns.length > 0 || goneRunErrors.length > 0 ? (
                    <details className="start-screen__runs">
                      <summary className="start-screen__heading">Agent runs ({agentRuns.length})</summary>
                      {agentRuns.map((run) => (
                        <RunReview
                          key={run.id}
                          run={run}
                          busy={busyRunIds.includes(run.id)}
                          error={runErrors[run.id]?.text}
                          question={copyQuestions[run.id]?.text}
                          canAccept={false}
                          onHideError={() => clearRunError(run.id)}
                          onAction={(action, copyQuestionShown) => runAction(run, action, copyQuestionShown)}
                        />
                      ))}
                      {goneRunErrors.map(({ run, text }) => (
                        <HiddenRunMessage key={run.id} run={run} text={text} onHide={() => clearRunError(run.id)} />
                      ))}
                    </details>
                  ) : null}
                </StartScreen>
              ) : projectKnown === 'slow' ? (
                <>
                  <EmptyState title="Still loading" description="The last project can take a while to open." />
                  {error ? <p className="product-shell__error">{error}</p> : null}
                </>
              ) : null}
            </section>
          ) : (
            <section className="shell-panel product-shell__center" aria-label="Canvas">
              <Tabs
                className="product-shell__tabs"
                label="Open tabs"
                items={[{ id: 'map', label: 'map', icon: <MapIcon size={16} /> }]}
              />
              {projectRoot ? (
                mapShown && graph.graph.nodes.length === 0 ? (
                  <EmptyState title="No files yet" description="The map shows the project as soon as it has code." />
                ) : mapShown ? (
                  <GraphCanvas
                    snapshot={graph}
                    briefs={briefs?.root === graph.root && briefs.hostId === graph.hostId ? briefs : null}
                    waitingBriefs={waitingBriefs}
                    briefActions={{
                      canAsk: agent !== null,
                      ask: (ids) => void askForBriefs(ids),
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
              {projectRoot && graph && graphError ? <p className="product-shell__error">{graphError}</p> : null}
            </section>
          )}
          {bottom.open ? (
            <PanelEdge panel="bottom" label="Resize bottom panel" controls="bottom-panel" panels={panels} />
          ) : null}
          <div
            id="bottom-panel"
            className={panelClass('bottom')}
            hidden={!bottom.open}
            style={{ height: bottom.size }}
          >
            <Console
              lines={lines}
              showPlay={false}
              emptyLabel="No output yet."
              onClear={() => setLines([])}
              onClose={() => openPanel('bottom', false)}
            />
          </div>
        </div>
        {right.open ? <PanelEdge panel="right" label="Resize chat" controls="chat-panel" panels={panels} /> : null}
        <div id="chat-panel" className={panelClass('right')} hidden={!right.open} style={{ width: right.size }}>
          <ThreadRail
            api={api}
            hidden={!right.open}
            onShow={showChat}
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
      </div>
      <StatusBar
        project={projectName}
        branch={branch}
        waiting={waitingThreads}
        changes={changes.size}
        work={work}
        agent={starting ? connectedAgent(agentList, settings.chat) : (agent?.label ?? null)}
        heartbeat={heartbeat?.count ?? null}
      />
      {/* These speak and stay in reach also while the chat is closed. */}
      <ChatAnnouncer state={threads?.state ?? null} preferences={settings.chatView} />
      <ThreadUndo open={threads} />
      <CommandPalette
        open={paletteOpen}
        items={[
          ...paletteItems(projectCommands, mac),
          ...threadCommands,
          ...paletteItems(windowCommands.filter(({ id }) => id !== PALETTE_COMMAND), mac)
        ]}
        placeholder="Find a command or a thread"
        onOpenChange={setPaletteOpen}
        onSelect={onCommand}
      />
      <SkillsDialog skills={skills} hidden={paletteOpen || settingsOpen || stuck !== undefined} />
      <Dialog
        open={stuck !== undefined && !paletteOpen && !settingsOpen}
        title="Restart the background process?"
        description="The agent of this run did not stop, so the run stays blocked. A restart ends that agent and every other agent that is working now. The edits so far stay in their runs, and the runs can be used again once every agent has ended."
        confirmLabel="Restart"
        cancelLabel="Not now"
        onCancel={() => stuck && answerRestart(stuck, false)}
        onConfirm={() => stuck && answerRestart(stuck, true)}
      />
      <Dialog
        open={briefStart !== null && briefStart.manager === threads?.manager && !paletteOpen && !settingsOpen}
        title="Start a chat for the briefs?"
        description="No conversation is open. A new one asks your agent to write the briefs in its own copy of the project. You accept or discard them before this project changes."
        confirmLabel="Start chat"
        confirmKind="primary"
        onConfirm={() => {
          if (briefStart) {
            sendBriefAsk(briefStart.manager, briefStart.ids, true)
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
