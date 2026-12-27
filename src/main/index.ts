import {
  app,
  BrowserWindow,
  dialog,
  nativeTheme,
  protocol,
  safeStorage,
  shell,
  type MessageBoxSyncOptions
} from 'electron'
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
import { createQuit } from './quit'
import { reopenWindowOnSecondInstance } from './second-instance'
import { createThemes, type Themes } from './themes'
import { createMainWindowOptions, showTextSize } from './window'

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
    },
    onFiles: () => broadcastToWindows(IPC_CHANNELS.themeFilesChanged, null)
  })
  return openThemes
}

const quit = createQuit({
  closeWindow: () => {
    // It can be gone as soon as it is asked to close.
    const window = mainWindow
    window?.close()
    return window !== null
  },
  stop: () => {
    void openThemes?.close()
    return host.stop()
  },
  quit: () => app.quit()
})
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
    quit.windowClosed()
  })

  // The page asks to stay while the text of a theme is not saved. Electron would keep it open without a word.
  webContents.on('will-prevent-unload', (event) => {
    const options: MessageBoxSyncOptions = {
      type: 'warning',
      title: APP_NAME,
      message: 'Leave without saving?',
      detail:
        'The text of a theme file is not a working theme yet, or another app changed the file. Closing or reloading the window loses what you wrote.',
      buttons: ['Leave anyway', 'Cancel'],
      defaultId: 1,
      cancelId: 1
    }
    const answer = mainWindow ? dialog.showMessageBoxSync(mainWindow, options) : 0
    if (answer === 0) {
      // This lets the page go.
      event.preventDefault()
    } else {
      quit.cancel()
    }
  })

  // A reloaded or crashed page starts with an empty chat too. The first load has no turns to stop.
  mainWindow.webContents.on('did-navigate', () => host.stopAllChats())
  mainWindow.webContents.on('render-process-gone', () => host.stopAllChats())
  // Electron does not remember a zoom of 1, so a reload would bring back the one that the window was made with.
  mainWindow.webContents.on('dom-ready', () => {
    if (mainWindow) {
      showTextSize(mainWindow, readSettings(app.getPath('userData')).appearance.textSize)
    }
  })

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
    getWindow: () => mainWindow,
    mcp: createMcpStore(userDataDir, cipher, createMcpSignIn((url) => shell.openExternal(url)))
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

app.on('before-quit', quit.beforeQuit)
