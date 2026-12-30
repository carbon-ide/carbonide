import { describe, expect, it, vi } from 'vitest'
import { reopenWindowOnSecondInstance } from './second-instance'

describe('reopenWindowOnSecondInstance', () => {
  it('opens a window when the previous one is closed', () => {
    const createWindow = vi.fn()
    const relaunch = vi.fn()
    reopenWindowOnSecondInstance({
      getWindow: () => null,
      createWindow,
      isQuitting: () => false,
      relaunch
    })
    expect(createWindow).toHaveBeenCalledOnce()
    expect(relaunch).not.toHaveBeenCalled()
  })

  it('restores and focuses an existing window', () => {
    const window = {
      isMinimized: () => true,
      restore: vi.fn(),
      focus: vi.fn()
    }
    const createWindow = vi.fn()
    reopenWindowOnSecondInstance({
      getWindow: () => window,
      createWindow,
      isQuitting: () => false,
      relaunch: vi.fn()
    })
    expect(createWindow).not.toHaveBeenCalled()
    expect(window.restore).toHaveBeenCalledOnce()
    expect(window.focus).toHaveBeenCalledOnce()
  })

  it('starts the app again instead of opening a window while the app is quitting', () => {
    const window = { isMinimized: () => false, restore: vi.fn(), focus: vi.fn() }
    for (const open of [null, window]) {
      const createWindow = vi.fn()
      const relaunch = vi.fn()
      reopenWindowOnSecondInstance({
        getWindow: () => open,
        createWindow,
        isQuitting: () => true,
        relaunch
      })
      expect(relaunch).toHaveBeenCalledOnce()
      expect(createWindow).not.toHaveBeenCalled()
    }
    expect(window.focus).not.toHaveBeenCalled()
  })
})
