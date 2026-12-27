import type { BrowserWindow, BrowserWindowConstructorOptions, Point } from 'electron'
import { existsSync } from 'node:fs'
import { zoomOf, type TextSize } from '../shared/appearance'
import {
  APP_NAME,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolvePreloadPath
} from '../shared/shell'
import type { CarbonideSettings } from '../shared/ipc'

/** The place of the window buttons of macOS. The title bar grows with the zoom, but the buttons are always 14px high. */
function windowButtons(zoom: number): Point {
  return { x: Math.round(14 * zoom), y: Math.round((40 * zoom - 14) / 2) }
}

/** Makes everything in an open window as large as the text size says. */
export function showTextSize(
  window: Pick<BrowserWindow, 'setWindowButtonPosition'> & {
    webContents: Pick<BrowserWindow['webContents'], 'setZoomFactor'>
  },
  textSize: TextSize
): void {
  const zoom = zoomOf(textSize)
  window.webContents.setZoomFactor(zoom)
  if (process.platform === 'darwin') {
    window.setWindowButtonPosition(windowButtons(zoom))
  }
}

/** Electron does not remember a zoom of 1, so a reload would bring back the one that the window was made with. */
export function keepTextSize(window: BrowserWindow, savedSize: () => TextSize): void {
  window.webContents.on('dom-ready', () => showTextSize(window, savedSize()))
}

export function createMainWindowOptions(
  preloadPath: string,
  /** The color of the theme behind the panels. The window shows it until the page has painted. */
  backgroundColor: string,
  { windowBounds: bounds, appearance }: Pick<CarbonideSettings, 'windowBounds' | 'appearance'>,
  iconPath?: string
): BrowserWindowConstructorOptions {
  const zoomFactor = zoomOf(appearance.textSize)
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
    trafficLightPosition: windowButtons(zoomFactor),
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
      // For the file previews. Chromium counts its own PDF viewer as a plugin, and it is the only one there is.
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
