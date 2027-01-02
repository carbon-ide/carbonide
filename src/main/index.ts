import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, safeStorage, shell } from 'electron'
import type { UtilityProcess } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import hostModulePath from '../host/index?modulePath'
import harnessChildPath from '../host/adapters/harness-child?modulePath'
import mapThreadPath from '../host/map-thread?modulePath'
import { IPC_CHANNELS } from '../shared/ipc'
import {
  APP_NAME,
  isAllowedRendererUrl,
  launchTokenMatches,
  rendererLaunchProbeUrl,
  resolveDevRendererUrl,
  shouldQuitOnAllWindowsClosed
} from '../shared/shell'
import { HOST_TAG, processTree } from '../host/process-tree'
import sample from '../shared/sample.json'
import { FRAME_SCHEME } from '../shared/visual'
import { AGENTS_DIR } from '../host/agent-folder'
import { agentsFolder, createAgents } from './agents'
import { registerAgentsIpc } from './agents-ipc'
import { leaveAppImage, takeShellPath } from './app-environment'
import { frameResponse, isAllowedFrameUrl, networkSwitches } from './frames'
import { createHostRuntime, forkUtilityHost, GRAPH_TIMEOUT_MS } from './host'
import { broadcastToWindows, registerIpc, restoreLastProject, type IpcContext } from './ipc'
import { createMcpSignIn } from './mcp-login'
import { createMcpStore, type SecretCipher } from './mcp-servers'
import { createMapLog } from './map-log'
import { mapsVersion } from './maps-version'
import { carbonideMemory, createMemoryLog } from './memory-log'
import { createNewProjects } from './new-projects'
import { pageEndLine, sendToPage } from './page'
import { readSettings, updateSettings } from './persist'
import { askInTurn, createQuit } from './quit'
import { createRunningPrograms } from './running-programs'
import { reopenWindowOnSecondInstance } from './second-instance'
import { mayCloseTerminals, registerTerminalIpc, usesScreenReader } from './terminal-ipc'
import { createTerminals } from './terminals'
import { createTests } from './tests'
import { registerTestsIpc } from './tests-ipc'
import { createThemes, type Themes } from './themes'
import { createUnsavedTheme } from './unsaved-theme'
import { createMainWindowOptions, keepTextSize } from './window'

let mainWindow: BrowserWindow | null = null
const singleInstance = app.requestSingleInstanceLock()

if (!singleInstance) {
  app.quit()
}

/** The file of the AppImage that this app runs from. Its folder goes away when the app closes. */
const appImage = app.isPackaged ? leaveAppImage(process.env) : null
// From the code, Carbonide has the environment of the terminal that it was started in.
const shellPath = app.isPackaged && singleInstance ? takeShellPath(process.env) : Promise.resolve()
/** The host and the terminals start with the PATH, so nothing opens before it is known. */
const ready = app.whenReady().then(() => shellPath)

// Electron takes these only before it is ready.
for (const [name, value] of networkSwitches(getDevRendererUrl() !== undefined)) {
  app.commandLine.appendSwitch(name, value)
}
protocol.registerSchemesAsPrivileged([{ scheme: FRAME_SCHEME, privileges: { standard: true, secure: true } }])

let openThemes: Themes | null = null

function themes(): Themes {
  openThemes ??= createThemes({
    userDataDir: app.getPath('userData'),
    system: nativeTheme,
    onChange: (state) => {
      // A reload and a resize show this color before the page paints.
      mainWindow?.setBackgroundColor(state.active.colors['app.background'])
      broadcastToWindows(IPC_CHANNELS.themeUpdated, state)
    },
    onFiles: () => broadcastToWindows(IPC_CHANNELS.themeFilesChanged, null)
  })
  return openThemes
}

/** Stops a project that is still being created, and removes what it created. */
let cancelNewProject = async (): Promise<void> => undefined
let stopAgentDownloads = async (): Promise<void> => undefined

const unsavedTheme = createUnsavedTheme({
  show: (question) =>
    mainWindow ? dialog.showMessageBoxSync(mainWindow, question) : dialog.showMessageBoxSync(question),
  isQuitting: () => quit.isQuitting()
})
const runningPrograms = createRunningPrograms({
  terminals: {
    count: () => terminals.count(),
    hasOpen: () => terminals.hasOpen(),
    closeAll: () => terminals.closeAll()
  },
  ask: () => mayCloseTerminals(terminals, mainWindow, APP_NAME),
  isQuitting: () => quit.isQuitting(),
  endsWithWindow: shouldQuitOnAllWindowsClosed(process.platform),
  quit: () => app.quit()
})
const quit = createQuit({
  mayQuit: askInTurn(runningPrograms.mayQuit, unsavedTheme.mayQuit),
  stop: () => {
    void openThemes?.close()
    memoryLog.stop()
    return Promise.allSettled([host.stop(), closePrograms(), cancelNewProject(), stopAgentDownloads()])
  },
  quit: () => app.quit()
})

/** The page that waited for this work is gone, with the text that it had. */
function pageGone(): void {
  unsavedTheme.set(false)
  host.stopAllChats()
  void cancelNewProject()
  // Their output was only in the page, so nobody could reach the terminals any more. The tests end with them.
  void closePrograms()
}

let relaunching = false

function reopenWindow(): void {
  reopenWindowOnSecondInstance({
    getWindow: () => mainWindow,
    createWindow,
    isQuitting: quit.isQuitting,
    relaunch: () => {
      // Electron starts one new process for each call, once this one exits.
      if (!relaunching) {
        relaunching = true
        app.relaunch(appImage ? { execPath: appImage } : undefined)
      }
    }
  })
}

app.on('second-instance', () => {
  void ready.then(reopenWindow)
})

/** The background process that was started last. It has no `pid` once it has ended. */
let hostProcess: UtilityProcess | null = null

const memoryLog = createMemoryLog(
  (line) => console.log(line),
  () => carbonideMemory(app.getAppMetrics(), hostProcess?.pid)
)
const mapLog = createMapLog((line) => console.log(line))

const host = createHostRuntime({
  processTree,
  logsDir: join(app.getPath('userData'), 'logs'),
  memoryLines: memoryLog.lastLines,
  onOutput: mapLog.follow,
  fork: (tag) => {
    hostProcess = forkUtilityHost(hostModulePath, join(app.getPath('userData'), 'agent-runs'), {
      ...process.env,
      CARBONIDE_HARNESS_CHILD: harnessChildPath,
      CARBONIDE_MAP_THREAD: mapThreadPath,
      CARBONIDE_MAPS_DIR: join(app.getPath('userData'), 'maps'),
      CARBONIDE_MAPS_VERSION: mapsVersion(app.getVersion(), mapThreadPath),
      [AGENTS_DIR]: agentsFolder(app.getPath('userData')),
      [HOST_TAG]: tag
    })
    return hostProcess
  }
})

/** The terminals of the person. The host and its agents know nothing of them. */
const terminals = createTerminals({
  onEvent: (event) => broadcastToWindows(IPC_CHANNELS.terminalEvent, event),
  onNotice: (text) => broadcastToWindows(IPC_CHANNELS.hostNotice, text),
  titleKey: () => readSettings(app.getPath('userData')).chat.titles.keyVariable
})

/** The tests of the open project. They run only when the person asks. */
const tests = createTests({
  onUpdate: (root, run) => broadcastToWindows(IPC_CHANNELS.testsUpdated, { root, run }),
  onNotice: (text) => broadcastToWindows(IPC_CHANNELS.hostNotice, text),
  titleKey: () => readSettings(app.getPath('userData')).chat.titles.keyVariable
})

/** Ends the terminals and the tests, or those of every project but `except`. */
async function closePrograms(except?: string): Promise<void> {
  await Promise.all([terminals.closeAll(except), tests.closeAll(except)])
}

const cipher: SecretCipher = {
  // Without a keychain, Electron on Linux uses a password that everybody knows.
  available: () =>
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (data) => safeStorage.decryptString(data)
}

function getDevRendererUrl(): string | undefined {
  return resolveDevRendererUrl(process.env.ELECTRON_RENDERER_URL, app.isPackaged)
}

function getBundledRendererPath(): string {
  return join(__dirname, '../renderer/index.html')
}

function getBundledRendererUrl(): string {
  return pathToFileURL(getBundledRendererPath()).href
}

function iconPath(): string {
  return join(app.getAppPath(), 'resources/icon.png')
}

function persistBounds(window: BrowserWindow): void {
  if (window.isDestroyed() || window.isMinimized()) {
    return
  }
  const bounds = window.getBounds()
  const content = window.getContentBounds()
  updateSettings(app.getPath('userData'), {
    windowBounds: {
      x: bounds.x,
      y: bounds.y,
      width: content.width,
      height: content.height
    }
  })
}

async function assertLaunchRenderer(rendererDevUrl: string): Promise<void> {
  const expected = process.env.CARBONIDE_DEV_LAUNCH_TOKEN
  if (!expected) {
    return
  }

  const response = await fetch(rendererLaunchProbeUrl(rendererDevUrl), {
    signal: AbortSignal.timeout(5000)
  })
  const body = await response.text()
  if (!response.ok || !launchTokenMatches(expected, body)) {
    throw new Error('The renderer server did not match this launch.')
  }
}

async function loadRenderer(window: BrowserWindow): Promise<void> {
  const rendererDevUrl = getDevRendererUrl()

  if (rendererDevUrl) {
    await assertLaunchRenderer(rendererDevUrl)
    await window.loadURL(rendererDevUrl)
    return
  }

  await window.loadFile(getBundledRendererPath())
}

function createWindow(): void {
  mainWindow = new BrowserWindow(
    createMainWindowOptions(
      join(__dirname, '../preload/index.js'),
      themes().state().active.colors['app.background'],
      readSettings(app.getPath('userData')),
      iconPath()
    )
  )

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  const window = mainWindow
  const { webContents } = window
  window.on('maximize', () => sendToPage(window, IPC_CHANNELS.frameMaximizedEvent, true))
  window.on('unmaximize', () => sendToPage(window, IPC_CHANNELS.frameMaximizedEvent, false))

  mainWindow.on('close', (event) => {
    runningPrograms.onClose(event, window)
    if (mainWindow && !event.defaultPrevented) {
      persistBounds(mainWindow)
    }
  })

  // A reloaded or crashed page starts with an empty chat too. The first load has nothing to stop.
  let isLoaded = false
  webContents.on('did-navigate', () => {
    if (isLoaded) {
      console.log('[window] The page of the window was loaded again.')
    }
    isLoaded = true
    pageGone()
  })
  webContents.on('render-process-gone', (_event, details) => {
    console.error(pageEndLine(details))
    pageGone()
  })
  mainWindow.on('closed', () => {
    mainWindow = null
    pageGone()
  })
  webContents.on('will-prevent-unload', unsavedTheme.willPreventUnload)

  keepTextSize(mainWindow, () => readSettings(app.getPath('userData')).appearance.textSize)

  mainWindow.webContents.setWindowOpenHandler(() => {
    return { action: 'deny' }
  })

  const blockDisallowedNavigation = (event: Electron.Event, url: string): void => {
    if (!isAllowedRendererUrl(url, getDevRendererUrl(), getBundledRendererUrl())) {
      event.preventDefault()
    }
  }

  mainWindow.webContents.on('will-navigate', blockDisallowedNavigation)
  mainWindow.webContents.on('will-redirect', blockDisallowedNavigation)
  // A page of an agent could otherwise send what it knows to a website, as a part of an address.
  mainWindow.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !isAllowedFrameUrl(event.url)) {
      event.preventDefault()
    }
  })
  // Carbonide has no calls, so nothing in the window may look for other computers through WebRTC.
  mainWindow.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')

  void loadRenderer(mainWindow).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'The renderer failed to load.'
    console.error(message)
    app.quit()
  })
}

void ready.then(() => {
  if (!singleInstance) {
    return
  }
  protocol.handle(FRAME_SCHEME, ({ url }) => frameResponse(url))
  // Removes what an earlier download left, so it comes before the host can use an agent. The downloads use the network of
  // Node, because `networkSwitches` closes the one of Electron.
  const agents = createAgents({
    dir: agentsFolder(app.getPath('userData')),
    onUpdate: (states) => broadcastToWindows(IPC_CHANNELS.agentsUpdated, states)
  })
  stopAgentDownloads = agents.stop
  registerAgentsIpc({ agents, host, getWindow: () => mainWindow, openExternal: (url) => shell.openExternal(url) })
  host.start()
  memoryLog.start()
  host.onHeartbeat((payload) => {
    broadcastToWindows(IPC_CHANNELS.hostHeartbeatEvent, payload)
  })
  host.onNotice((text) => {
    broadcastToWindows(IPC_CHANNELS.hostNotice, text)
  })
  host.onProjectChanged((event) => {
    broadcastToWindows(IPC_CHANNELS.projectChanged, event)
    tests.filesChanged(event.root, event.paths)
  })
  // The opening line in the output of the host can arrive after the map, but this event cannot.
  host.onGraphOpening(memoryLog.mapOpening)
  host.onGraphUpdated((snapshot) => {
    mapLog.sent(snapshot.root)
    // The full read that replaces an outdated map is still to come.
    if (!snapshot.outdated) {
      memoryLog.mapLoaded()
    }
    broadcastToWindows(IPC_CHANNELS.graphUpdated, snapshot)
  })
  ipcMain.on(IPC_CHANNELS.graphDrawn, (_event, root: unknown) => mapLog.drawn(root))
  host.onGraphFailed((event) => {
    broadcastToWindows(IPC_CHANNELS.graphFailed, event)
  })
  host.onBriefsUpdated((snapshot) => {
    broadcastToWindows(IPC_CHANNELS.briefsUpdated, snapshot)
  })
  host.onAgentRunsUpdated((list) => {
    broadcastToWindows(IPC_CHANNELS.agentRunUpdated, list)
  })
  host.onChatEvent((event) => {
    broadcastToWindows(IPC_CHANNELS.chatEvent, event)
  })

  const userDataDir = app.getPath('userData')
  const newProjects = createNewProjects({
    userDataDir,
    home: app.getPath('home'),
    samplePath: join(app.getAppPath(), sample.folder)
  })
  cancelNewProject = newProjects.cancel
  const context: IpcContext = {
    userDataDir,
    newProjects,
    host,
    themes: themes(),
    // Tests end with the terminals, but without a question, because they can run again.
    terminals: { ...terminals, closeAll: closePrograms },
    onUnsavedTheme: unsavedTheme.set,
    getWindow: () => mainWindow,
    mcp: createMcpStore(userDataDir, cipher, createMcpSignIn((url) => shell.openExternal(url)))
  }
  registerIpc(context)
  registerTerminalIpc({
    terminals,
    getWindow: () => mainWindow,
    getProject: () => host.getProject(GRAPH_TIMEOUT_MS),
    openExternal: (url) => shell.openExternal(url),
    screenReader: () => usesScreenReader(app)
  })
  registerTestsIpc({ tests, getWindow: () => mainWindow, getProject: () => host.getProject(GRAPH_TIMEOUT_MS) })
  app.on('accessibility-support-changed', () => {
    broadcastToWindows(IPC_CHANNELS.terminalScreenReaderEvent, usesScreenReader(app))
  })

  createWindow()
  void restoreLastProject(context)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      reopenWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (shouldQuitOnAllWindowsClosed(process.platform)) {
    app.quit()
  }
})

app.on('before-quit', quit.beforeQuit)
