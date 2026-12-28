import { app, BrowserWindow, nativeTheme, protocol, safeStorage, shell } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import hostModulePath from '../host/index?modulePath'
import harnessChildPath from '../host/adapters/harness-child?modulePath'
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
import { FRAME_SCHEME } from '../shared/visual'
import { frameResponse, isAllowedFrameUrl, networkSwitches } from './frames'
import { createHostRuntime, forkUtilityHost } from './host'
import { broadcastToWindows, registerIpc, restoreLastProject, type IpcContext } from './ipc'
import { createMcpSignIn } from './mcp-login'
import { createMcpStore, type SecretCipher } from './mcp-servers'
import { readSettings, updateSettings } from './persist'
import { reopenWindowOnSecondInstance } from './second-instance'
import { mayCloseTerminals, registerTerminalIpc, usesScreenReader } from './terminal-ipc'
import { createTerminals } from './terminals'
import { createThemes, type Themes } from './themes'
import { createMainWindowOptions } from './window'

let mainWindow: BrowserWindow | null = null
const singleInstance = app.requestSingleInstanceLock()

if (!singleInstance) {
  app.quit()
}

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
    }
  })
  return openThemes
}

let quitting = false
let relaunching = false

function reopenWindow(): void {
  reopenWindowOnSecondInstance({
    getWindow: () => mainWindow,
    createWindow,
    isQuitting: () => quitting,
    relaunch: () => {
      // Electron starts one new process for each call, once this one exits.
      if (!relaunching) {
        relaunching = true
        app.relaunch()
      }
    }
  })
}

app.on('second-instance', () => {
  void app.whenReady().then(reopenWindow)
})

const host = createHostRuntime({
  processTree,
  logsDir: join(app.getPath('userData'), 'logs'),
  fork: (tag) =>
    forkUtilityHost(hostModulePath, join(app.getPath('userData'), 'agent-runs'), {
      ...process.env,
      CARBONIDE_HARNESS_CHILD: harnessChildPath,
      [HOST_TAG]: tag
    })
})

/** The terminals of the person. The host and its agents know nothing of them. */
const terminals = createTerminals({
  onEvent: (event) => broadcastToWindows(IPC_CHANNELS.terminalEvent, event),
  onNotice: (text) => broadcastToWindows(IPC_CHANNELS.hostNotice, text),
  titleKey: () => readSettings(app.getPath('userData')).chat.titles.keyVariable
})

let asking: Promise<boolean> | null = null

/** Asks about running programs, and closes the terminals after a yes. One question answers all who ask meanwhile. */
function closeTerminals(): Promise<boolean> {
  asking ??= mayCloseTerminals(terminals, mainWindow, APP_NAME)
    .then(async (allowed) => {
      if (allowed) {
        await terminals.closeAll()
      }
      return allowed
    })
    .finally(() => {
      asking = null
    })
  return asking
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
  const settings = readSettings(app.getPath('userData'))
  mainWindow = new BrowserWindow(
    createMainWindowOptions(
      join(__dirname, '../preload/index.js'),
      themes().state().active.colors['app.background'],
      settings.windowBounds,
      iconPath()
    )
  )

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  const { webContents } = mainWindow
  mainWindow.on('maximize', () => webContents.send(IPC_CHANNELS.frameMaximizedEvent, true))
  mainWindow.on('unmaximize', () => webContents.send(IPC_CHANNELS.frameMaximizedEvent, false))

  const window = mainWindow
  mainWindow.on('close', (event) => {
    if (terminals.count() > 0) {
      event.preventDefault()
      void closeTerminals().then((closed) => {
        if (closed && !window.isDestroyed()) {
          window.close()
        }
      })
      return
    }
    if (mainWindow) {
      persistBounds(mainWindow)
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    pageGone()
  })

  const pageGone = (): void => {
    host.stopAllChats()
    // Their output was only in the page, so nobody could reach the terminals any more.
    void terminals.closeAll()
  }
  // A reloaded or crashed page starts with an empty chat too. The first load has no turns to stop.
  mainWindow.webContents.on('did-navigate', pageGone)
  mainWindow.webContents.on('render-process-gone', pageGone)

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

app.whenReady().then(() => {
  if (!singleInstance) {
    return
  }
  protocol.handle(FRAME_SCHEME, ({ url }) => frameResponse(url))
  host.start()
  host.onHeartbeat((payload) => {
    broadcastToWindows(IPC_CHANNELS.hostHeartbeatEvent, payload)
  })
  host.onNotice((text) => {
    broadcastToWindows(IPC_CHANNELS.hostNotice, text)
  })
  host.onProjectChanged((event) => {
    broadcastToWindows(IPC_CHANNELS.projectChanged, event)
  })
  host.onGraphUpdated((snapshot) => {
    broadcastToWindows(IPC_CHANNELS.graphUpdated, snapshot)
  })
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
  const context: IpcContext = {
    userDataDir,
    host,
    themes: themes(),
    terminals,
    getWindow: () => mainWindow,
    mcp: createMcpStore(userDataDir, cipher, createMcpSignIn((url) => shell.openExternal(url)))
  }
  registerIpc(context)
  registerTerminalIpc({
    terminals,
    getWindow: () => mainWindow,
    getProject: () => host.getProject(),
    openExternal: (url) => shell.openExternal(url),
    screenReader: () => usesScreenReader(app)
  })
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

let hostStopped = false

app.on('before-quit', (event) => {
  if (terminals.count() > 0) {
    // This comes before anything is stopped, because the answer can be no.
    event.preventDefault()
    void closeTerminals().then((closed) => {
      if (closed) {
        app.quit()
      }
    })
    return
  }
  quitting = true
  if (hostStopped) {
    return
  }
  // Wait for the host, so an agent does not keep editing after the app is gone.
  event.preventDefault()
  void openThemes?.close()
  void host.stop().finally(() => {
    hostStopped = true
    app.quit()
  })
})
