import type { BrowserWindowConstructorOptions } from 'electron'
import { existsSync } from 'node:fs'
import {
  APP_NAME,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolvePreloadPath
} from '../shared/shell'
import type { WindowBounds } from '../shared/ipc'

export function createMainWindowOptions(
  preloadPath: string,
  /** The color of the theme behind the panels. The window shows it until the page has painted. */
  backgroundColor: string,
  bounds?: WindowBounds | null,
  iconPath?: string,
  /** How much larger than usual everything is. It follows the text size. */
  zoomFactor = 1
): BrowserWindowConstructorOptions {
  const options: BrowserWindowConstructorOptions = {
    width: bounds?.width ?? DEFAULT_WINDOW_WIDTH,
    height: bounds?.height ?? DEFAULT_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    useContentSize: true,
    show: false,
    title: APP_NAME,
    backgroundColor,
    autoHideMenuBar: true,
    // The page draws the title bar. macOS keeps its own window buttons, which stand in the middle of it on the left.
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 14, y: 13 },
    webPreferences: {
      preload: resolvePreloadPath(preloadPath),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      zoomFactor,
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
