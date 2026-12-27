import { describe, expect, it, vi } from 'vitest'
import {
  APP_NAME,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH
} from '../shared/shell'
import { createMainWindowOptions } from './window'

describe('createMainWindowOptions', () => {
  it('creates a Carbonide window in the color of the theme with a secure renderer', () => {
    const options = createMainWindowOptions('/app/out/preload/index.js', '#e4e9f4')

    expect(options.title).toBe(APP_NAME)
    expect(options.backgroundColor).toBe('#e4e9f4')
    expect(options.width).toBe(DEFAULT_WINDOW_WIDTH)
    expect(options.height).toBe(DEFAULT_WINDOW_HEIGHT)
    expect(options.minWidth).toBe(MIN_WINDOW_WIDTH)
    expect(options.minHeight).toBe(MIN_WINDOW_HEIGHT)
    expect(options.useContentSize).toBe(true)
    expect(options.show).toBe(false)
    expect(options.webPreferences).toMatchObject({
      preload: '/app/out/preload/index.js',
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      plugins: true
    })
  })

  it('leaves the title bar to the page, but keeps the window buttons of macOS', () => {
    const options = createMainWindowOptions('/app/out/preload/index.js', '#e4e9f4')
    expect(options.titleBarStyle).toBe('hidden')
    expect(options.frame).toBeUndefined()
    expect(options.trafficLightPosition).toEqual({ x: 14, y: 13 })
  })

  it.each([
    ['darwin', true],
    ['linux', false],
    ['win32', false]
  ])('checks spelling only where the system has the dictionary: %s', (platform, spellcheck) => {
    vi.stubGlobal('process', { ...process, platform })
    try {
      const { webPreferences } = createMainWindowOptions('/app/out/preload/index.js', '#e4e9f4')
      expect(webPreferences).toMatchObject({ spellcheck })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('restores persisted window bounds', () => {
    const options = createMainWindowOptions('/app/out/preload/index.js', '#e4e9f4', {
      x: 40,
      y: 50,
      width: 1280,
      height: 800
    })

    expect(options.x).toBe(40)
    expect(options.y).toBe(50)
    expect(options.width).toBe(1280)
    expect(options.height).toBe(800)
    expect(options.useContentSize).toBe(true)
  })

  it('rejects a missing preload path instead of launching an insecure window', () => {
    expect(() => createMainWindowOptions('', '#e4e9f4')).toThrow('Preload path is required')
  })
})
