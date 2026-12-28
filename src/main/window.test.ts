import type { BrowserWindow } from 'electron'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../shared/ipc'
import {
  APP_NAME,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH
} from '../shared/shell'
import type { TextSize } from '../shared/appearance'
import { createMainWindowOptions, keepTextSize, showTextSize } from './window'

const PRELOAD = '/app/out/preload/index.js'
const withText = (textSize: TextSize): typeof DEFAULT_SETTINGS => ({
  ...DEFAULT_SETTINGS,
  appearance: { ...DEFAULT_SETTINGS.appearance, textSize }
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createMainWindowOptions', () => {
  it('creates a Carbonide window in the color of the theme with a secure renderer', () => {
    const options = createMainWindowOptions(PRELOAD, '#e4e9f4', DEFAULT_SETTINGS)

    expect(options.title).toBe(APP_NAME)
    expect(options.backgroundColor).toBe('#e4e9f4')
    expect(options.width).toBe(DEFAULT_WINDOW_WIDTH)
    expect(options.height).toBe(DEFAULT_WINDOW_HEIGHT)
    expect(options.minWidth).toBe(MIN_WINDOW_WIDTH)
    expect(options.minHeight).toBe(MIN_WINDOW_HEIGHT)
    expect(options.useContentSize).toBe(true)
    expect(options.show).toBe(false)
    expect(options.webPreferences).toMatchObject({
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      zoomFactor: 1,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      plugins: true
    })
  })

  it('leaves the title bar to the page, but keeps the window buttons of macOS', () => {
    const options = createMainWindowOptions(PRELOAD, '#e4e9f4', DEFAULT_SETTINGS)
    expect(options.titleBarStyle).toBe('hidden')
    expect(options.frame).toBeUndefined()
    expect(options.trafficLightPosition).toEqual({ x: 14, y: 13 })
  })

  it('opens with the saved text size, and with the window buttons in the middle of the larger title bar', () => {
    const options = createMainWindowOptions(PRELOAD, '#e4e9f4', withText(18))
    expect(options.webPreferences?.zoomFactor).toBe(1.5)
    expect(options.trafficLightPosition).toEqual({ x: 21, y: 23 })
  })

  it.each([
    ['darwin', true],
    ['linux', false],
    ['win32', false]
  ])('checks spelling only where the system has the dictionary: %s', (platform, spellcheck) => {
    vi.stubGlobal('process', { ...process, platform })
    const { webPreferences } = createMainWindowOptions(PRELOAD, '#e4e9f4', DEFAULT_SETTINGS)
    expect(webPreferences).toMatchObject({ spellcheck })
  })

  it('restores persisted window bounds', () => {
    const options = createMainWindowOptions(PRELOAD, '#e4e9f4', {
      ...DEFAULT_SETTINGS,
      windowBounds: { x: 40, y: 50, width: 1280, height: 800 }
    })

    expect(options.x).toBe(40)
    expect(options.y).toBe(50)
    expect(options.width).toBe(1280)
    expect(options.height).toBe(800)
    expect(options.useContentSize).toBe(true)
  })

  it('rejects a missing preload path instead of launching an insecure window', () => {
    expect(() => createMainWindowOptions('', '#e4e9f4', DEFAULT_SETTINGS)).toThrow('Preload path is required')
  })
})

describe('keepTextSize', () => {
  it('shows the size that is saved by then on each load', () => {
    const setZoomFactor = vi.fn()
    const webContents = Object.assign(new EventEmitter(), { setZoomFactor })
    let size: TextSize = 18
    keepTextSize({ webContents, setWindowButtonPosition: vi.fn() } as unknown as BrowserWindow, () => size)
    webContents.emit('dom-ready')
    size = 12
    webContents.emit('dom-ready')
    expect(setZoomFactor.mock.calls).toEqual([[1.5], [1]])
  })
})

describe('showTextSize', () => {
  it.each(['darwin', 'linux'])('zooms the page, and moves the window buttons only on macOS: %s', (platform) => {
    vi.stubGlobal('process', { ...process, platform })
    const setZoomFactor = vi.fn()
    const setWindowButtonPosition = vi.fn()
    showTextSize({ setWindowButtonPosition, webContents: { setZoomFactor } }, 18)
    expect(setZoomFactor).toHaveBeenCalledExactlyOnceWith(1.5)
    expect(setWindowButtonPosition.mock.calls).toEqual(platform === 'darwin' ? [[{ x: 21, y: 23 }]] : [])
  })
})
