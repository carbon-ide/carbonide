import type { BrowserWindowConstructorOptions } from 'electron'
import { existsSync } from 'node:fs'
import {
  APP_NAME,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  GRAPHITE_BACKGROUND,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolvePreloadPath
} from '../shared/shell'
import type { WindowBounds } from '../shared/ipc'

export function createMainWindowOptions(
  preloadPath: string,
  bounds?: WindowBounds | null,
  iconPath?: string
): BrowserWindowConstructorOptions {
  const options: BrowserWindowConstructorOptions = {
    width: bounds?.width ?? DEFAULT_WINDOW_WIDTH,
    height: bounds?.height ?? DEFAULT_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    useContentSize: true,
    show: false,
    title: APP_NAME,
    backgroundColor: GRAPHITE_BACKGROUND,
    autoHideMenuBar: true,
    webPreferences: {
      preload: resolvePreloadPath(preloadPath),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      // Elsewhere Electron downloads a dictionary through the network of the window, which `networkSwitches` closes.
      spellcheck: process.platform === 'darwin',
      // Chromium counts its own PDF viewer as a plugin. It is the only one there is.
      plugins: true
    }
  }

  if (typeof bounds?.x === 'number' && typeof bounds.y === 'number') {
    options.x = bounds.x
    options.y = bounds.y
  }

  if (iconPath && existsSync(iconPath)) {
    options.icon = iconPath
  }

  return options
}
