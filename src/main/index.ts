import { app, BrowserWindow, nativeTheme } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import hostModulePath from '../host/index?modulePath'
import harnessChildPath from '../host/adapters/harness-child?modulePath'
import { IPC_CHANNELS } from '../shared/ipc'
import {
  isAllowedRendererUrl,
  launchTokenMatches,
  rendererLaunchProbeUrl,
  resolveDevRendererUrl,
  shouldQuitOnAllWindowsClosed
} from '../shared/shell'
import { endProcesses, HOST_TAG } from '../host/process-tree'
import { createHostRuntime, forkUtilityHost } from './host'
import { broadcastToWindows, registerIpc, restoreLastProject, type IpcContext } from './ipc'
import { readSettings, updateSettings } from './persist'
import { reopenWindowOnSecondInstance } from './second-instance'
import { createThemes, type Themes } from './themes'
import { createMainWindowOptions } from './window'

let mainWindow: BrowserWindow | null = null
const singleInstance = app.requestSingleInstanceLock()

if (!singleInstance) {
  app.quit()
}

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
  endProcesses,
  fork: (tag) =>
    forkUtilityHost(hostModulePath, join(app.getPath('userData'), 'agent-runs'), {
      ...process.env,
      CARBONIDE_HARNESS_CHILD: harnessChildPath,
      [HOST_TAG]: tag
    })
})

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

  mainWindow.on('close', () => {
    if (mainWindow) {
      persistBounds(mainWindow)
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    host.stopAllChats()
  })

  // A reloaded or crashed page starts with an empty chat too. The first load has no turns to stop.
  mainWindow.webContents.on('did-navigate', () => host.stopAllChats())
  mainWindow.webContents.on('render-process-gone', () => host.stopAllChats())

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
  host.start()
  host.onHeartbeat((payload) => {
    broadcastToWindows(IPC_CHANNELS.hostHeartbeatEvent, payload)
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

  const context: IpcContext = {
    userDataDir: app.getPath('userData'),
    host,
    themes: themes(),
    getWindow: () => mainWindow
  }
  registerIpc(context)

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
