import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { flushSync } from 'react-dom'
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
import { defaultTheme, type Theme, type ThemeState } from '../../shared/themes'
import type { ChatPreferences, ContextChip } from '../../shared/threads'
import { isBehindDialog } from './ChatKeys'
import { ChatAnnouncer, titleStatusOf } from './ChatRail'
import { terminalChip } from './draft'
import { FileTab } from './files/FileTab'
import { fileLabels, fileTab, moveTab, pathOfTab, readOpenFiles, saveOpenFiles } from './files/openFiles'
import { GraphCanvas, type BriefActions } from './GraphCanvas'
import { countText, projectFiles, withChanged } from './map/files'
import { FlowCanvas } from './map/flow/FlowCanvas'
import { MapSwitch } from './map/flow/MapSwitch'
import { PagePanel } from './map/flow/PagePanel'
import { pageNodes } from './map/flow/pages'
import { defaultMapView, readMapView, saveMapView, type MapView } from './map/flow/view'
import { HiddenRunMessage, RunReview, type RunMessage } from './RunReview'
import type { RunAction, RunControls } from './runRules'
import { SearchPanel } from './search/SearchPanel'
import { AddVsCodeTheme } from './settings/AddVsCodeTheme'
import { SettingsView } from './settings/SettingsView'
import { ThemeEditor } from './settings/ThemeEditor'
import { ChangesPanel } from './shell/ChangesPanel'
import { matchesShortcut, menusOf, PALETTE_SHORTCUT, paletteItems, type Command } from './shell/commands'
import { FilesPanel } from './shell/FilesPanel'
import { briefsToReview, changesToReview, folderName, writtenBriefs, type WrittenBriefs } from './shell/fileTree'
import { PanelEdge } from './shell/PanelEdge'
import { usePanels, type FittedPanel } from './shell/panels'
import { StatusBar } from './shell/StatusBar'
import { TitleBar } from './shell/TitleBar'
import { useSkills } from './skills'
import { SkillsDialog } from './SkillsDialog'
import { connectedAgent, StartScreen, useAgentList, type FirstMessage } from './StartScreen'
import { isInTerminal } from './terminal/keys'
import { TerminalPanel } from './terminal/TerminalPanel'
import { useTerminals } from './terminal/useTerminals'
import { TestsPanel } from './tests/TestsPanel'
import { testsMark, useTests } from './tests/useTests'
import { statusOf, threadSections, threadToStop, type ThreadManager } from './threads/manager'
import { messagesOf, threadTitle } from './threads/model'
import { LooseRuns } from './threads/LooseRuns'
import { ThreadRail } from './threads/ThreadRail'
import { ThreadsPanel, ThreadUndo } from './threads/ThreadsPanel'
import { useThreads } from './threads/useThreads'
import { useShownTheme, wearTheme } from './theme'
import {
  CommandPalette,
  Console,
  Dialog,
  EmptyState,
  IconButton,
  Tabs,
  type CommandItem,
  type ConsoleLine,
  type ConsoleTab
} from './ui'
import { isSameGraph, LAYOUT_VERSION, type GraphVersion } from '../../shared/graph'
import { ChangesIcon, ChatIcon, FolderIcon, FolderOpenIcon, MagnifyingGlassIcon, MapIcon, PlusIcon } from './ui/icons/Icon'
import { OWN_ESCAPE } from './ui/overlay'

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

const CHAT_BUSY =
  'The request for briefs was not sent, because this chat is busy. Ask again when its agent is done and no messages wait.'

const MAP_LATE = 'The map did not arrive in time. Carbonide tries again.'

const MAP_TAB = 'map'
const SETTINGS_TAB = 'settings'
const THEME_TAB = 'theme:'
const themeTab = (id: string): string => `${THEME_TAB}${id}`
/** The theme that a tab edits, or null for another tab. */
const themeOf = (tab: string): string | null => (tab.startsWith(THEME_TAB) ? tab.slice(THEME_TAB.length) : null)

type SidebarTab = 'files' | 'changes' | 'threads' | 'search'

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
  /** A new count moves the focus into the view of the sidebar that a command asked for. */
  const [sidebarFocus, setSidebarFocus] = useState<{ tab: SidebarTab; count: number }>({ tab: 'files', count: 0 })
  /** Null until the user or a command chooses one. */
  const [wantedBottomTab, setBottomTab] = useState<ConsoleTab | null>(null)
  // `fromGitCheck` marks the git error of a skills check, the only error that goes away when git works again.
  const [shownError, setShownError] = useState<{ text: string; fromGitCheck: boolean } | null>(null)
  const error = shownError?.text ?? null
  const [heartbeat, setHeartbeat] = useState<HeartbeatPayload | null>(null)
  const [lines, setLines] = useState<ConsoleLine[]>([])
  const [paletteOpen, setPaletteOpen] = useState(false)
  /** The tabs next to the first one, which is always there and has the map or the start screen. */
  const [openTabs, setOpenTabs] = useState<string[]>([])
  const [tab, setTab] = useState(MAP_TAB)
  /** The project that the open files belong to. */
  const [tabsRoot, setTabsRoot] = useState<string | null>(null)
  /** Which version the user chose of a changed file, by path: that of a run, or null for the project. */
  const [fileVersions, setFileVersions] = useState<Record<string, string | null>>({})
  /** The file that takes the focus. */
  const [fileFocus, setFileFocus] = useState<{ path: string; count: number } | null>(null)
  /** The line that a test failed at, or that a search found. It stays the same object until another one is chosen. */
  const [lineTarget, setLineTarget] = useState<{ path: string; line: number; isOld?: boolean } | null>(null)
  /** The view of the map in the open project. It stays when pages come or go, so the map does not change under the user. */
  const [wantedView, setWantedView] = useState<{ root: string; view: MapView } | null>(null)
  const switchTakesFocus = useRef(false)
  /** The id of the page that is selected on the map. */
  const [selectedPage, setSelectedPage] = useState<string | null>(null)
  /** The page that was selected in the panel, for the map to show. */
  const [pageTarget, setPageTarget] = useState<{ page: string } | null>(null)
  const [mapTarget, setMapTarget] = useState<{ path: string; runId?: string } | null>(null)
  /** The files of a run that the map brings on screen together. */
  const [reveal, setReveal] = useState<{ files: string[] } | null>(null)
  const [settingsFocus, setSettingsFocus] = useState(0)
  const [addingVsCode, setAddingVsCode] = useState(false)
  /** The themes with a text that is not saved. */
  const [unsavedThemes, setUnsavedThemes] = useState<string[]>([])
  /** The theme whose tab closes only after a question. */
  const [closing, setClosing] = useState<string | null>(null)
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
  /** The run without a thread whose changes the user opened last. */
  const [reviewRequest, setReviewRequest] = useState<{ runId: string } | null>(null)
  const [busyRunIds, setBusyRunIds] = useState<string[]>([])
  const heartbeatCount = useRef<number | null>(null)
  const graphRef = useRef<GraphSnapshot | null>(null)
  const runningLoads = useRef(0)
  const layoutRootRef = useRef<string | null>(null)
  const layoutReadyRef = useRef(true)
  const layoutWritableRef = useRef(true)
  const reportedLayoutNotice = useRef<string | null>(null)
  const loadSeq = useRef(0)
  const heartbeatRefresh = useRef(false)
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
  const pageIds = useMemo(() => new Set(mapShown ? pageNodes(graph.graph).map(({ id }) => id) : []), [graph, mapShown])
  const pageCount = pageIds.size
  // A page that comes back later is not selected again.
  if (mapShown && selectedPage !== null && !pageIds.has(selectedPage)) {
    setSelectedPage(null)
  }
  // A project without any code yet has no map, so its view is chosen with its first files.
  if (mapShown && graph.graph.nodes.length > 0 && wantedView?.root !== graph.root) {
    setWantedView({ root: graph.root, view: readMapView(graph.root) ?? defaultMapView(pageCount) })
    setSelectedPage(null)
    setPageTarget(null)
  }
  const mapView: MapView = pageCount > 0 && wantedView?.root === graph?.root ? (wantedView?.view ?? 'files') : 'files'
  const flowShown = mapView === 'flow'
  /** Files have a card only in this view. Going there for one is not a choice of the user, so it is not remembered. */
  const showFiles = useCallback(
    (): void => setWantedView((current) => current && { ...current, view: 'files' }),
    []
  )
  const chooseView = (view: MapView): void => {
    if (graph) {
      setWantedView({ root: graph.root, view })
      saveMapView(graph.root, view)
    }
  }
  const bottomTab: ConsoleTab =
    wantedBottomTab === null ? (flowShown ? 'page' : 'terminal') : wantedBottomTab === 'page' && !flowShown ? 'terminal' : wantedBottomTab
  const pageTabShown = flowShown && bottomTab === 'page'
  /** The tab about the page comes to the front, but a panel that the user closed stays closed. */
  const selectPage = useCallback((page: string | null): void => {
    setSelectedPage(page)
    if (page !== null) {
      setBottomTab('page')
    }
  }, [])
  const skillsRoot = mapShown ? projectRoot : null
  const skills = useSkills(api?.skills, skillsRoot, currentProject, pushLine, setError, clearGitCheckError)
  const refreshSkills = skills.refresh

  // The commands depend on which files are there now.
  useEffect(() => {
    if (paletteOpen) {
      refreshSkills()
    }
  }, [paletteOpen, refreshSkills])

  // Quitting, and closing or reloading the window, ask first, like closing the tab does. The main process shows the
  // question. A quit asks before the window closes, so the main process has to know about the text by then.
  const losesThemeText = unsavedThemes.length > 0
  useEffect(() => {
    if (!losesThemeText) {
      return
    }
    const stay = (event: BeforeUnloadEvent): void => event.preventDefault()
    window.addEventListener('beforeunload', stay)
    api?.theme.setUnsaved(true)
    return () => {
      window.removeEventListener('beforeunload', stay)
      api?.theme.setUnsaved(false)
    }
  }, [api, losesThemeText])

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

  /** Another tab can cover the map, which is loaded behind it. */
  const mapOnScreen = mapShown && tab === MAP_TAB

  useEffect(() => {
    // The map can arrive before the window knows which project is open, and waits for that.
    if (!api || !graph || !mapOnScreen) {
      return undefined
    }
    // The browser paints after the first frame, so the second one comes when the map is on the screen.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => api.graph.drawn(graph.root))
    })
    return () => cancelAnimationFrame(frame)
  }, [api, graph, mapOnScreen])

  /** Shows the map of the host, or `known` when the window has it already. */
  const loadGraph = useCallback(
    async (quiet = false, known: GraphSnapshot | null = null) => {
      if (!api) {
        return
      }
      const seq = ++loadSeq.current
      runningLoads.current += 1
      if (!quiet) {
        setGraphLoading(true)
      }
      try {
        const openRoot = known ? known.root : (await api.project.get()).root
        const nextGraph =
          known ??
          (await api.graph.get().catch(() => {
            throw new Error(MAP_LATE)
          }))
        const nextRoot = nextGraph?.root ?? openRoot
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
        runningLoads.current -= 1
        if (seq === loadSeq.current) {
          setGraphLoading(false)
        }
      }
    },
    [api, pushLine, reportLayoutNotices, reportUnreadable]
  )

  /** `version` is the map that the host has. Without it, the map is read again. */
  const refreshProject = useCallback(async (version?: GraphVersion | null) => {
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
    // A large map can take longer than the time between two heartbeats. A new load would end the one that runs.
    if (runningLoads.current > 0) {
      return
    }
    const current = graphRef.current
    const isNewest = version !== undefined && isSameGraph(current, version)
    if (isNewest && layoutRootRef.current === snapshot.root && (layoutReadyRef.current || !current)) {
      setGraphLoading(false)
      // Nothing is tried again, because the window has the newest map. Other errors still count.
      setGraphError((error) => (error === MAP_LATE ? null : error))
      return
    }
    // The map can be the newest one while its saved positions could not be read yet.
    await loadGraph(Boolean(current), isNewest ? current : null)
  }, [api, loadGraph, showProject])

  const openTab = useCallback((id: string): void => {
    setOpenTabs((current) => (current.includes(id) ? current : [...current, id]))
    setTab(id)
  }, [])

  // Files belong to a project, so another one brings its own. The other tabs stay.
  if (projectRoot !== null && tabsRoot !== projectRoot) {
    const saved = readOpenFiles(projectRoot)
    setTabsRoot(projectRoot)
    setFileVersions({})
    setFileFocus(null)
    setLineTarget(null)
    setMapTarget(null)
    setOpenTabs((current) => [...current.filter((id) => pathOfTab(id) === null), ...saved.open.map(fileTab)])
    setTab((current) =>
      current !== MAP_TAB && pathOfTab(current) === null
        ? current
        : saved.active === null
          ? MAP_TAB
          : fileTab(saved.active)
    )
  }
  useEffect(() => {
    if (projectRoot !== null && tabsRoot === projectRoot) {
      saveOpenFiles(projectRoot, {
        open: openTabs.flatMap((id) => pathOfTab(id) ?? []),
        active: pathOfTab(tab)
      })
    }
  }, [openTabs, projectRoot, tab, tabsRoot])

  /** Opens a file in a tab, in the version of a run when one is given. */
  const openFile = useCallback(
    (path: string, runId?: string): void => {
      if (runId !== undefined) {
        setFileVersions((current) => ({ ...current, [path]: runId }))
      }
      openTab(fileTab(path))
      setFileFocus((current) => ({ path, count: (current?.count ?? 0) + 1 }))
    },
    [openTab]
  )
  const chooseVersion = useCallback(
    (path: string, runId: string | null): void => setFileVersions((current) => ({ ...current, [path]: runId })),
    []
  )
  /** Tests and the search read the project, so the file opens in that version and not in the one of a run. */
  const openLine = useCallback(
    (path: string, line: number | null): void => {
      chooseVersion(path, null)
      setLineTarget(line === null ? null : { path, line })
      openFile(path)
    },
    [chooseVersion, openFile]
  )
  const readFile = useCallback(
    async (path: string): Promise<string | null> => {
      const result = await api?.workspace.read({ runId: null, path })
      return result?.ok ? (result.file.text ?? null) : null
    },
    [api]
  )
  /** Opens a place that the map names. The code there can have moved or gone since an outdated map was made. */
  const openMapLine = useCallback(
    (path: string, line: number): void => {
      openLine(path, line)
      if (graphRef.current?.outdated) {
        setLineTarget({ path, line, isOld: true })
      }
    },
    [openLine]
  )
  const showOnMap = useCallback((path: string): void => {
    setTab(MAP_TAB)
    showFiles()
    setMapTarget({ path })
  }, [showFiles])
  const showRunOnMap = (files: string[]): void => {
    setTab(MAP_TAB)
    showFiles()
    setReveal({ files })
  }
  const closeTab = (id: string): void => {
    const all = [MAP_TAB, ...openTabs]
    if (tab === id) {
      setTab(all[all.indexOf(id) - 1] ?? MAP_TAB)
    }
    setOpenTabs(openTabs.filter((open) => open !== id))
    setUnsavedThemes((current) => current.filter((theme) => theme !== themeOf(id)))
    setFileVersions((current) => Object.fromEntries(Object.entries(current).filter(([path]) => fileTab(path) !== id)))
  }
  // The window wears the theme that is edited, also on the map. The settings show the chosen one, or a new choice there
  // would not be seen.
  const lastEdited = useRef<string | null>(null)
  if (themeOf(tab) !== null) {
    lastEdited.current = tab
  } else if (tab === SETTINGS_TAB || !openTabs.includes(lastEdited.current ?? '')) {
    lastEdited.current = null
  }
  const wornTheme = lastEdited.current && themeOf(lastEdited.current)
  useEffect(() => {
    wearTheme('edited', wornTheme)
    return () => wearTheme('edited', null)
  }, [wornTheme])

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
      // A busy host answers later than the next heartbeat, and more questions would only keep it busy.
      if (heartbeatRefresh.current) {
        return
      }
      heartbeatRefresh.current = true
      void refreshProject(payload.graph).finally(() => {
        heartbeatRefresh.current = false
      })
    })
    const stopNotices = api.host.onNotice(pushLine)
    const stopChanged = api.project.onChanged((event: ProjectChangedEvent) => {
      const paths = event.paths.join(', ')
      pushLine(`project.changed ${event.root} ${paths}`)
    })
    const stopGraph = api.graph.onUpdated((snapshot: GraphSnapshot) => {
      // Another project is still opening, which can also fail. Its map is read once it is open.
      if (currentProject.current !== null && snapshot.root !== currentProject.current) {
        return
      }
      void loadGraph(true, snapshot)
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

  const closingProject = useRef(false)
  const closeProject = useCallback(async () => {
    // Null when the project was lost. It can still be closed, which takes its threads off the screen.
    const root = currentProject.current
    // Agents can take a while to end, and a second close could then hit a project that was opened in the meantime.
    if (!api || !hadProject || closingProject.current) {
      return
    }
    closingProject.current = true
    try {
      const result = await api.project.close()
      if (!result.ok) {
        if (result.canceled) {
          return
        }
        setError(result.error)
        pushLine(result.error)
        return
      }
      setError(result.warning ?? null)
      showProject(null)
      setHadProject(false)
      setProjectFolder(null)
      setBranch(null)
      setTab(MAP_TAB)
      // The same project opens again in its saved view, and not in the one that a file needed.
      setWantedView(null)
      pushLine(`Closed ${root ?? 'the lost project'}`)
      if (result.warning) {
        pushLine(result.warning)
      }
      await refreshProject()
    } finally {
      closingProject.current = false
    }
  }, [api, hadProject, pushLine, refreshProject, setError, showProject])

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

  const saveSettings = async (patch: SettingsPatch): Promise<void> => {
    try {
      const next = await api?.settings.set(patch)
      if (next) {
        // Changed chat preferences and panels can still wait to be saved, so the answer may not have them yet.
        setSettings((current) => ({ ...next, chat: current.chat, panels: current.panels }))
      }
    } catch {
      pushLine('The setting could not be saved.')
    }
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
      void saveSettings({ delegateApproval: { root: projectRoot, folder: allowed ? projectFolder : null } })
    }
  }

  const keptThreads = useThreads(api, projectRoot, settings.chat, pushLine, {
    defaultMode,
    hidden: !right.open,
    folder: projectFolder,
    delegates: { allowed: delegatesAllowed, allow: () => allowDelegates(true) },
    reopen: openRecent,
    onLeftOut: reportLeftOut
  })
  // The threads of a lost project stay on screen, but not those of a project that the user closed.
  const threads = starting ? null : keptThreads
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
    if (map.outdated) {
      pushLine('The map is still being updated. Ask again in a moment.')
      return
    }
    if (known.ignoredUnknown) {
      pushLine('Git could not say which files it ignores, so no agent was asked. Carbonide checks again soon.')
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
    openPanel('right', true)
    const sent = manager.askForBriefs(request.prompt, startNew)
    if (sent === 'busy') {
      setError(CHAT_BUSY)
      pushLine(CHAT_BUSY)
    } else if (sent) {
      setShownError((current) => (current?.text === CHAT_BUSY ? null : current))
    }
  }

  /** `startNew` is the yes to a new chat. The skills are checked again then, because the question can wait for long. */
  const askForBriefs = async (ids: string[], startNew = false): Promise<void> => {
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
      if (startNew || manager.hasSession()) {
        sendBriefAsk(manager, ids, startNew)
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
      .confirm(root, id, line, briefs.revision, briefs.hostId)
      .catch((): BriefConfirmResult => ({ ok: false, error: 'The host did not answer.' }))
    if (!result.ok && currentProject.current === root) {
      setError(result.error)
      pushLine(result.error)
    }
  }

  const latestBriefActions = useRef({ askForBriefs, confirmBrief })
  latestBriefActions.current = { askForBriefs, confirmBrief }
  const canAskForBriefs = agent !== null
  /** For the map. It stays the same while a reply arrives, like `review`. */
  const briefActions = useMemo<BriefActions>(
    () => ({
      canAsk: canAskForBriefs,
      ask: (ids) => void latestBriefActions.current.askForBriefs(ids),
      confirm: (id, line) => void latestBriefActions.current.confirmBrief(id, line)
    }),
    [canAskForBriefs]
  )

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
          // A finished run only loses its copy or its message now.
          if (action !== 'stop' && !run.settled) {
            manager?.noteReview(runId, action === 'accept' ? 'accepted' : 'discarded')
          }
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

  const latestActions = useRef({ runAction, clearRunError })
  latestActions.current = { runAction, clearRunError }
  /** For the map. It stays the same while a reply arrives, or every card would be drawn again for each word. */
  const review = useMemo<RunControls>(
    () => ({
      runs: agentRuns,
      busyRunIds,
      errors: runErrors,
      canAccept: projectRoot !== null,
      onAction: (run, action) => latestActions.current.runAction(run, action),
      onHideError: (runId) => latestActions.current.clearRunError(runId)
    }),
    [agentRuns, busyRunIds, projectRoot, runErrors]
  )

  /** The runs that the chat and the sidebar show. */
  const projectRuns = agentRuns.filter(
    (run) =>
      !projectRoot ||
      run.projectRoot === projectRoot ||
      run.canonicalRoot === projectRoot ||
      // Its folder cannot be opened, so the run must stay in reach from any project.
      run.projectMissing
  )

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
      .then((restarted) => {
        if (restarted) {
          clearRunError(run.id)
        } else {
          // An agent of the old process can still hold back the run, so its error stays.
          pushLine('The background process was replaced before, so Carbonide did not restart it again.')
        }
      })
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

  const terminals = useTerminals(
    api,
    projectRoot,
    hadProject,
    useShownTheme(themes?.active ?? defaultTheme('dark')),
    settings.terminal.screenReader,
    pushLine
  )
  const tests = useTests(api, projectRoot)
  const terminalShown = bottom.open && bottomTab === 'terminal'
  /** Where the keyboard was before the terminal took it. */
  const beforeTerminal = useRef<Element | null>(null)
  const revealTerminal = (): void => {
    if (!isInTerminal(document.activeElement)) {
      beforeTerminal.current = document.activeElement
    }
    setBottomTab('terminal')
    openPanel('bottom', true)
  }
  // The panel can be open without a terminal. Then the key starts one, unless there is no project to start it in.
  const hidesTerminal = terminalShown && (terminals.entries.length > 0 || projectRoot === null)
  const toggleTerminal = (): void => {
    if (!hidesTerminal) {
      revealTerminal()
      terminals.show()
      return
    }
    const hadKeyboard = isInTerminal(document.activeElement)
    openPanel('bottom', false)
    if (hadKeyboard && beforeTerminal.current instanceof HTMLElement) {
      beforeTerminal.current.focus()
    }
  }
  const openThreadId = threads?.state.openId ?? null
  const addOutput = (text: string): void => {
    if (manager && openThreadId !== null) {
      showChat()
      manager.addChip(openThreadId, terminalChip(text))
    }
  }
  const keys = chatKeys(settings.composer)
  const showSidebar = (tab: SidebarTab): void => {
    setSidebarTab(tab)
    setSidebarFocus(({ count }) => ({ tab, count: count + 1 }))
    openPanel('left', true)
  }
  const focusOf = (tab: SidebarTab): number => (sidebarFocus.tab === tab ? sidebarFocus.count : 0)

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
    {
      id: 'close',
      title: 'Close project',
      group: 'Project',
      menu: 'File',
      disabled: starting,
      run: () => void closeProject()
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
      run: () => {
        openTab(SETTINGS_TAB)
        setSettingsFocus((count) => count + 1)
      }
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
      shortcut: PALETTE_SHORTCUT,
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
      id: 'terminal',
      title: `${hidesTerminal ? 'Hide' : 'Show'} terminal`,
      shortcut: 'Ctrl+`',
      group: 'View',
      menu: 'View',
      disabled: starting,
      run: toggleTerminal
    },
    {
      id: 'terminal:new',
      title: 'New terminal',
      group: 'View',
      menu: 'View',
      disabled: projectRoot === null,
      run: () => {
        revealTerminal()
        terminals.start()
      }
    },
    {
      id: 'terminal:find',
      title: 'Find in terminal',
      group: 'View',
      menu: 'View',
      disabled: terminals.active === null,
      run: () => {
        revealTerminal()
        terminals.setFinding(true)
      }
    },
    {
      id: 'files',
      title: 'Go to files',
      group: 'View',
      menu: 'View',
      disabled: starting,
      run: () => showSidebar('files')
    },
    {
      id: 'changes',
      title: 'Go to changes',
      group: 'View',
      menu: 'View',
      disabled: starting,
      run: () => showSidebar('changes')
    },
    {
      id: 'threads',
      title: 'Go to threads',
      group: 'View',
      menu: 'View',
      disabled: starting,
      run: () => showSidebar('threads')
    },
    {
      id: 'search',
      title: 'Go to search',
      group: 'View',
      menu: 'View',
      disabled: starting,
      run: () => showSidebar('search')
    },
    ...EDIT_COMMANDS.map(({ action, title, shortcut }) => ({
      id: `edit:${action}`,
      title,
      shortcut,
      handled: true,
      group: 'Edit',
      menu: 'Edit' as const,
      run: () => {
        if (action === 'paste') {
          terminals.notePaste()
        }
        void api?.frame.edit(action)
      }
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
      const covered = command?.id !== PALETTE_COMMAND && isBehindDialog()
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
      const elsewhere = isInTerminal(event.target) || isBehindDialog()
      if (!chatShown && isPressed(event, keys.find) && !elsewhere) {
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
      // The palette first gives the keyboard back, because the commands of the terminal look at where it is.
      flushSync(() => setPaletteOpen(false))
      command?.run()
    }
  }

  const changes = useMemo(() => changesToReview(agentRuns, projectRoot), [agentRuns, projectRoot])
  // Briefs that are left from an earlier open of this project do not belong to an outdated map.
  const shownBriefs =
    mapShown && !graph.outdated && briefs?.root === graph.root && briefs.hostId === graph.hostId ? briefs : null
  /** After a failed read, the error below the map says that it is not the newest one. */
  const mapUpdating = mapShown && graph.outdated === true && graphError === null
  const shownGraph = mapShown ? graph.graph : null
  /** The files that have a card. A map without code is not drawn, so changed files get no card there either. */
  const files = useMemo(
    () => shownGraph && withChanged(projectFiles(shownGraph), shownGraph.nodes.length > 0 ? changes.keys() : []),
    [changes, shownGraph]
  )
  const mapFiles = useMemo(() => (files ? new Set(files.files.keys()) : undefined), [files])
  /** The card on the map shows what a run changed. A file without a card opens in a tab, in the version of the run. */
  const openChange = (path: string, runId: string): void => {
    if (mapFiles?.has(path)) {
      setTab(MAP_TAB)
      showFiles()
      setMapTarget({ path, runId })
    } else {
      openFile(path, runId)
    }
  }
  const latestFileActions = useRef({ manager, showChat, closeTab })
  latestFileActions.current = { manager, showChat, closeTab }
  /** The same functions for every render, so the open files are not drawn again for each word of a reply. */
  const fileActions = useMemo(
    () => ({
      onAsk: (chip: ContextChip): void => {
        const { manager, showChat } = latestFileActions.current
        if (manager?.getState().openId === null) {
          manager.newThread()
        }
        const id = manager?.getState().openId ?? null
        if (id !== null) {
          manager?.addChip(id, chip)
          showChat()
        }
      },
      onClose: (path: string): void => latestFileActions.current.closeTab(fileTab(path))
    }),
    []
  )
  const labels = fileLabels(openTabs.flatMap((id) => pathOfTab(id) ?? []))

  /** The start screen has no tab bar until another tab is open. */
  const startAlone = starting && openTabs.length === 0
  /** The start screen says itself what went wrong. */
  const startShown = starting && projectKnown === 'known' && tab === MAP_TAB
  const start =
    projectKnown === 'known' ? (
      <StartScreen
        api={api}
        error={error}
        runs={agentRuns}
        agents={agentList}
        preferences={settings.chat}
        savePreferences={savePreferences}
        sendKey={keys.send}
        takesFocus={startAlone}
        onOpenFolder={openProject}
        onOpenRecent={openRecent}
        onOpened={showCreated}
        onRecents={setRecents}
        onCloneDropped={(name) => {
          const text = `The clone of ${name} was canceled, because another project was opened.`
          setError(text)
          pushLine(text)
        }}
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
      <EmptyState title="Still loading" description="The last project can take a while to open." />
    ) : null
  const waitingBriefs = useMemo(() => briefsToReview(runBriefs.current, agentRuns, projectRoot), [agentRuns, projectRoot])
  const hasPages = pageCount > 0
  /** One for each view. They stay the same while a reply arrives, or the maps would be drawn again for each word. */
  const latestChooseView = useRef(chooseView)
  latestChooseView.current = chooseView
  const [flowSwitch, filesSwitch] = useMemo(
    () =>
      (['flow', 'files'] as const).map((own) => (
        <Fragment key={own}>
          {mapUpdating ? (
            <span className="graph-canvas__hint" role="status" title="Files changed since this map was saved">
              Updating
            </span>
          ) : null}
          <MapSwitch
            view={mapView}
            shown={mapView === own}
            hasPages={hasPages}
            takesFocus={switchTakesFocus}
            onChange={(view) => latestChooseView.current(view)}
          />
        </Fragment>
      )),
    [hasPages, mapUpdating, mapView]
  )
  const map = projectRoot ? (
    mapShown && graph.graph.nodes.length === 0 ? (
      <EmptyState title="No files yet" description="The map shows the project as soon as it has code." />
    ) : mapShown ? (
      // Both stay, so each one is where the user left it when it comes back.
      <>
        {hasPages ? (
          <div className="map-view" hidden={!flowShown}>
            <FlowCanvas
              key={graph.root}
              snapshot={graph}
              briefs={shownBriefs}
              visible={tab === MAP_TAB && flowShown}
              viewSwitch={flowSwitch}
              target={pageTarget}
              selected={selectedPage}
              onSelect={selectPage}
              onOpenFile={openFile}
              onOpenLine={openMapLine}
              readFile={readFile}
            />
          </div>
        ) : null}
        <div className="map-view" hidden={flowShown}>
          <GraphCanvas
            snapshot={graph}
            briefs={shownBriefs}
            waitingBriefs={waitingBriefs}
            briefActions={briefActions}
            layout={layout}
            layoutEpoch={layoutEpoch}
            visible={tab === MAP_TAB && !flowShown}
            viewSwitch={filesSwitch}
            changes={changes}
            review={review}
            workspace={api?.workspace}
            target={mapTarget}
            reveal={reveal}
            onOpenFile={openFile}
            onLayoutChange={saveLayout}
          />
        </div>
      </>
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
  )
  const askToClose = (id: string): void => {
    const theme = themeOf(id)
    if (theme !== null && unsavedThemes.includes(theme)) {
      setClosing(theme)
    } else {
      closeTab(id)
    }
  }
  /** Chooses the theme for its mode, and turns that mode on when the other one is shown. */
  const chooseTheme = ({ id, type }: Theme): void => {
    void saveSettings({ theme: { [type]: id, ...(themes?.active.type === type ? {} : { mode: type }) } })
  }
  const tabPanel = (id: string): ReactElement | null => {
    if (!api) {
      return null
    }
    const path = pathOfTab(id)
    if (path !== null) {
      return tabsRoot !== null ? (
        <FileTab
          key={tabsRoot}
          api={api}
          root={tabsRoot}
          path={path}
          changes={changes.get(path)}
          wanted={fileVersions[path]}
          visible={tab === id}
          project={files}
          briefs={shownBriefs}
          focusToken={fileFocus?.path === path ? fileFocus.count : 0}
          target={lineTarget?.path === path ? lineTarget : undefined}
          onVersion={chooseVersion}
          onOpen={openFile}
          onShowOnMap={showOnMap}
          onAsk={manager ? fileActions.onAsk : undefined}
          onClose={fileActions.onClose}
        />
      ) : null
    }
    const theme = themeOf(id)
    if (theme !== null) {
      return themes ? (
        <ThemeEditor
          api={api.theme}
          id={theme}
          themes={themes}
          inUse={themes.active.id === theme}
          onUse={chooseTheme}
          onUnsaved={(unsaved) => {
            setUnsavedThemes((current) => [...current.filter((entry) => entry !== theme), ...(unsaved ? [theme] : [])])
            if (!unsaved && closing === theme) {
              // The save that was under way is done, so there is nothing to ask any more.
              setClosing(null)
              closeTab(id)
            }
          }}
        />
      ) : null
    }
    return (
      <SettingsView
        api={api}
        settings={settings}
        themes={themes}
        project={projectRoot && projectFolder ? { root: projectRoot, folder: projectFolder } : null}
        agent={agent}
        defaultMode={defaultMode}
        delegatesAllowed={delegatesAllowed}
        visible={tab === id}
        focusToken={settingsFocus}
        onAllowDelegates={allowDelegates}
        onSave={saveSettings}
        onSavePreferences={savePreferences}
        onServers={(mcpServers) => setSettings((current) => ({ ...current, mcpServers }))}
        onResetPanels={panels.resetSizes}
        onEditTheme={(theme) => openTab(themeTab(theme))}
        onAddVsCode={() => setAddingVsCode(true)}
      />
    )
  }

  const work = skillsRun
    ? ({ kind: 'running', text: `${skillsRun.kind === 'remove' ? 'Removing' : 'Adding'} brief skills` } as const)
    : error
      ? ({ kind: 'error', text: 'Needs attention' } as const)
      : null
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
            onValueChange={(tab) => setSidebarTab(tab as SidebarTab)}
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
                    map={graph}
                    changes={changes}
                    visible={left.open && sidebarTab === 'files'}
                    onOpen={openFile}
                  />
                ) : (
                  <p className="sidebar__empty">Open a project to see its files.</p>
                )
              },
              {
                id: 'changes',
                label: 'Changes',
                note: changes.size > 0 ? `${countText(changes.size, 'file')} to review` : undefined,
                icon: (
                  <>
                    <ChangesIcon size={16} />
                    {changes.size > 0 ? <span className="sidebar__dot changed-dot" /> : null}
                  </>
                ),
                iconOnly: true,
                panel: projectRoot ? (
                  <ChangesPanel
                    key={projectRoot}
                    root={projectRoot}
                    threads={threads?.state.threads ?? []}
                    review={review}
                    visible={left.open && sidebarTab === 'changes'}
                    focusToken={focusOf('changes')}
                    onOpen={openChange}
                  />
                ) : (
                  <p className="sidebar__empty">Open a project to see its changes.</p>
                )
              },
              {
                id: 'threads',
                label: 'Threads',
                icon: <ChatIcon size={16} />,
                iconOnly: true,
                panel: (
                  <ThreadsPanel
                    api={api}
                    root={projectRoot}
                    open={threads}
                    runs={agentRuns}
                    notice={pushLine}
                    onOpen={showChat}
                  >
                    <LooseRuns
                      open={threads}
                      runs={projectRuns}
                      root={projectRoot}
                      busyRunIds={busyRunIds}
                      runErrors={runErrors}
                      copyQuestions={copyQuestions}
                      onHideRunError={clearRunError}
                      onRunAction={runAction}
                      onReview={(runId) => {
                        showChat()
                        setReviewRequest({ runId })
                      }}
                      mapFiles={mapFiles}
                      onShowOnMap={showRunOnMap}
                    />
                  </ThreadsPanel>
                )
              },
              {
                id: 'search',
                label: 'Search',
                icon: <MagnifyingGlassIcon size={16} />,
                iconOnly: true,
                panel: projectRoot ? (
                  <SearchPanel
                    key={projectRoot}
                    api={api?.search}
                    root={projectRoot}
                    focusToken={focusOf('search')}
                    onOpen={openLine}
                  />
                ) : (
                  <p className="sidebar__empty">Open a project to search its files.</p>
                )
              }
            ]}
          />
        </section>
        {left.open ? <PanelEdge panel="left" label="Resize sidebar" controls="sidebar" panels={panels} /> : null}
        <div className="product-shell__middle">
          {/* One section for both, so a tab stays as it is when a project opens. */}
          <section className="shell-panel product-shell__center" aria-label={starting ? 'Start' : 'Canvas'}>
            <Tabs
              className={startAlone ? 'product-shell__tabs product-shell__tabs--alone' : 'product-shell__tabs'}
              label="Open tabs"
              value={tab}
              onValueChange={setTab}
              onMove={(id, target, after) => setOpenTabs((current) => moveTab(current, id, target, after))}
              keepPanels
              items={[
                starting
                  ? { id: MAP_TAB, label: 'start', panel: start }
                  : { id: MAP_TAB, label: 'map', icon: <MapIcon size={16} />, panel: map },
                ...openTabs.map((id) => {
                  const path = pathOfTab(id)
                  return {
                    id,
                    label:
                      path !== null ? (labels.get(path) ?? path) : id === SETTINGS_TAB ? 'settings' : `${themeOf(id)}.json`,
                    title: path ?? undefined,
                    changed: path !== null && changes.has(path),
                    panel: tabPanel(id),
                    onClose: () => askToClose(id)
                  }
                })
              ]}
            />
            {error && !startShown ? <p className="product-shell__error">{error}</p> : null}
            {tab === MAP_TAB && projectRoot && graph && graphError ? (
              <p className="product-shell__error">{graphError}</p>
            ) : null}
          </section>
          {bottom.open ? (
            <PanelEdge panel="bottom" label="Resize bottom panel" controls="bottom-panel" panels={panels} />
          ) : null}
          <div
            id="bottom-panel"
            className={panelClass('bottom')}
            hidden={!bottom.open}
            style={{ height: bottom.size }}
            {...(pageTabShown ? OWN_ESCAPE : {})}
            onKeyDown={(event) => {
              const hasModifier = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
              if (pageTabShown && event.key === 'Escape' && !hasModifier && !event.defaultPrevented) {
                event.preventDefault()
                selectPage(null)
              }
            }}
          >
            <Console
              label="Bottom panel"
              lines={lines}
              showPlay={false}
              emptyLabel="No output yet."
              tab={bottomTab}
              onTabChange={setBottomTab}
              page={
                flowShown && shownGraph ? (
                  <PagePanel
                    graph={shownGraph}
                    briefs={shownBriefs}
                    selected={selectedPage}
                    onSelect={(page) => {
                      setTab(MAP_TAB)
                      selectPage(page)
                      setPageTarget({ page })
                    }}
                    onOpenFile={openFile}
                    onOpenLine={openMapLine}
                    onShowFiles={() => {
                      setTab(MAP_TAB)
                      // This tab goes away with the view, and its button with it.
                      switchTakesFocus.current = true
                      chooseView('files')
                    }}
                  />
                ) : undefined
              }
              terminal={{
                panel: (
                  <TerminalPanel
                    terminals={terminals}
                    visible={terminalShown}
                    onAddToChat={manager && openThreadId !== null ? addOutput : undefined}
                  />
                ),
                actions: (
                  <IconButton
                    label="New terminal"
                    disabled={projectRoot === null || terminals.starting}
                    onClick={() => terminals.start()}
                  >
                    <PlusIcon size={16} />
                  </IconButton>
                )
              }}
              tests={{
                panel: <TestsPanel tests={tests} onOpen={openLine} onAddToChat={manager ? fileActions.onAsk : undefined} />,
                ...testsMark(tests.run)
              }}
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
            onViewChange={(chatView) => void saveSettings({ chatView })}
            diffView={settings.diffView}
            onDiffViewChange={(diffView) => void saveSettings({ diffView })}
            composer={settings.composer}
            runs={projectRuns}
            looseRunsShown={left.open && sidebarTab === 'threads'}
            reviewRequest={reviewRequest}
            busyRunIds={busyRunIds}
            runErrors={runErrors}
            copyQuestions={copyQuestions}
            onHideRunError={clearRunError}
            onHideCopyQuestion={clearCopyQuestion}
            onRunAction={runAction}
            mapFiles={mapFiles}
            onShowOnMap={showRunOnMap}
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
      <SkillsDialog
        skills={skills}
        hidden={paletteOpen || addingVsCode || closing !== null || stuck !== undefined}
      />
      {api && addingVsCode ? <AddVsCodeTheme api={api.theme} onClose={() => setAddingVsCode(false)} /> : null}
      <Dialog
        open={stuck !== undefined && !paletteOpen && !addingVsCode && closing === null}
        title="Restart the background process?"
        description="The agent of this run did not stop, so the run stays blocked. A restart ends that agent and every other agent that is working now. The edits so far stay in their runs, and the runs can be used again once every agent has ended."
        confirmLabel="Restart"
        cancelLabel="Not now"
        onCancel={() => stuck && answerRestart(stuck, false)}
        onConfirm={() => stuck && answerRestart(stuck, true)}
      />
      <Dialog
        // It waits while another tab is shown, so the settings can be used before the answer.
        open={
          briefStart !== null &&
          briefStart.manager === threads?.manager &&
          tab === MAP_TAB &&
          skills.asking === null &&
          stuck === undefined &&
          !paletteOpen &&
          !addingVsCode &&
          closing === null
        }
        title="Start a chat for the briefs?"
        description="No conversation is open. A new one asks your agent to write the briefs in its own copy of the project. You accept or discard them before this project changes."
        confirmLabel="Start chat"
        confirmKind="primary"
        onConfirm={() => {
          if (briefStart) {
            void askForBriefs(briefStart.ids, true)
          }
        }}
        onOpenChange={() => setBriefStart(null)}
      />
      <Dialog
        open={closing !== null}
        title="Close without saving?"
        description={`The text of ${closing}.json is not a working theme yet, or another app changed the file. Closing loses what you wrote.`}
        confirmLabel="Close anyway"
        onOpenChange={() => setClosing(null)}
        onConfirm={() => closing && closeTab(themeTab(closing))}
      />
    </div>
  )
}
