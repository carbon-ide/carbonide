import { describe, expect, it, vi } from 'vitest'
import { createQuit } from './quit'

/** Like Electron: a quit asks first, and ends the app when nothing prevents it. */
function setup(stop = vi.fn(async (): Promise<void> => undefined)) {
  const app = { hasWindow: true, ended: false }
  const closeWindow = vi.fn(() => app.hasWindow)
  const request = (): void => {
    let prevented = false
    quit.beforeQuit({ preventDefault: () => (prevented = true) })
    app.ended ||= !prevented
  }
  const quit = createQuit({ closeWindow, stop, quit: request })
  const closed = (): void => {
    app.hasWindow = false
    quit.windowClosed()
  }
  return { app, closeWindow, stop, quit, request, closed }
}

describe('createQuit', () => {
  it('closes the window, then stops the host once, and then ends the app', async () => {
    const { app, stop, request, closed } = setup()
    request()
    expect(stop).not.toHaveBeenCalled()
    closed()
    // Outside macOS, Electron also quits because the last window is closed.
    request()
    expect(stop).toHaveBeenCalledOnce()
    expect(app.ended).toBe(false)
    await vi.waitFor(() => expect(app.ended).toBe(true))
    expect(stop).toHaveBeenCalledOnce()
  })

  it('goes on as before when the user keeps the window, and can quit later', async () => {
    const { app, stop, quit, request, closed } = setup()
    request()
    quit.cancel()
    expect(quit.isQuitting()).toBe(false)
    expect(stop).not.toHaveBeenCalled()
    request()
    closed()
    await vi.waitFor(() => expect(app.ended).toBe(true))
  })

  it('does not quit because a window was closed', () => {
    const { stop, closed } = setup()
    closed()
    expect(stop).not.toHaveBeenCalled()
  })

  it('ends the app also when the host cannot be stopped', async () => {
    const { app, request, closed } = setup(vi.fn(() => Promise.reject(new Error('stuck'))))
    closed()
    request()
    await vi.waitFor(() => expect(app.ended).toBe(true))
  })
})
