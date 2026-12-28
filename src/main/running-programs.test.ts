import { describe, expect, it, vi } from 'vitest'
import { createQuit } from './quit'
import { createRunningPrograms } from './running-programs'

/** Like Electron: a quit that nothing prevents closes the window and ends the app. */
function setup({ open = 1, endsWithWindow = true }: { open?: number; endsWithWindow?: boolean } = {}) {
  const app = { hasWindow: true, ended: false }
  let count = open
  const windowAtStop: boolean[] = []
  const closeAll = vi.fn(async () => {
    count = 0
  })
  const stop = vi.fn(async () => {
    windowAtStop.push(app.hasWindow)
    await closeAll()
  })
  const answers: Array<(allowed: boolean) => void> = []
  const ask = vi.fn(() => new Promise<boolean>((resolve) => answers.push(resolve)))
  const request = (): void => {
    let prevented = false
    quit.beforeQuit({ preventDefault: () => (prevented = true) })
    if (!prevented) {
      closeWindow()
      app.ended = !app.hasWindow
    }
  }
  const closeWindow = (): void => {
    let prevented = false
    const window = { isDestroyed: () => !app.hasWindow, close: closeWindow }
    programs.onClose({ preventDefault: () => (prevented = true) }, window)
    if (!prevented) {
      app.hasWindow = false
    }
  }
  const programs = createRunningPrograms({
    terminals: { count: () => count, closeAll },
    ask,
    isQuitting: () => quit.isQuitting(),
    endsWithWindow,
    quit: request
  })
  const quit = createQuit({ mayQuit: programs.mayQuit, stop, quit: request })
  const answer = async (allowed: boolean): Promise<void> => {
    answers.shift()?.(allowed)
    await new Promise((resolve) => setTimeout(resolve))
  }
  return { app, windowAtStop, closeAll, stop, ask, quit, request, closeWindow, answer }
}

describe('quitting with terminals', () => {
  it.each(['request', 'closeWindow'] as const)('asks once, and stops everything only after a yes: %s', async (way) => {
    const { app, windowAtStop, stop, ask, quit, request, closeWindow, answer, ...rest } = setup()
    const start = { request, closeWindow }[way]
    start()
    // Impatient clicks while the question is open.
    request()
    closeWindow()
    expect(ask).toHaveBeenCalledOnce()
    expect(quit.isQuitting()).toBe(false)
    await answer(false)
    expect(stop).not.toHaveBeenCalled()
    expect(rest.closeAll).not.toHaveBeenCalled()
    expect(app).toEqual({ hasWindow: true, ended: false })

    start()
    expect(ask).toHaveBeenCalledTimes(2)
    await answer(true)
    expect(windowAtStop).toEqual([true])
    expect(stop).toHaveBeenCalledOnce()
    expect(ask).toHaveBeenCalledTimes(2)
    expect(app).toEqual({ hasWindow: false, ended: true })
  })

  it('does not ask without a terminal', async () => {
    const { app, stop, ask, request } = setup({ open: 0 })
    request()
    expect(stop).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(app.ended).toBe(true))
    expect(ask).not.toHaveBeenCalled()
  })

  it('stays open when the question could not be shown, and asks again the next time', async () => {
    const { stop, ask, quit, request, answer } = setup()
    ask.mockRejectedValueOnce(new Error('no window'))
    request()
    await answer(false)
    expect(stop).not.toHaveBeenCalled()
    expect(quit.isQuitting()).toBe(false)
    request()
    expect(ask).toHaveBeenCalledTimes(2)
  })
})

describe('closing the window on macOS', () => {
  it('ends the terminals after a yes, and leaves the app running', async () => {
    const { app, closeAll, stop, ask, closeWindow, answer } = setup({ endsWithWindow: false })
    closeWindow()
    await answer(false)
    expect(app.hasWindow).toBe(true)
    expect(closeAll).not.toHaveBeenCalled()
    closeWindow()
    await answer(true)
    expect(closeAll).toHaveBeenCalledOnce()
    expect(ask).toHaveBeenCalledTimes(2)
    expect(stop).not.toHaveBeenCalled()
    expect(app).toEqual({ hasWindow: false, ended: false })
  })

  it('does not ask again for a quit while the terminals end', async () => {
    const { app, closeAll, ask, request, closeWindow, answer } = setup({ endsWithWindow: false })
    let ended = (): void => undefined
    closeAll.mockReturnValueOnce(new Promise((resolve) => (ended = resolve)))
    closeWindow()
    await answer(true)
    closeWindow()
    request()
    ended()
    await vi.waitFor(() => expect(app).toEqual({ hasWindow: false, ended: true }))
    expect(ask).toHaveBeenCalledOnce()
  })

  it('answers a quit with the same question, and keeps the window until the host has stopped', async () => {
    const { app, stop, ask, request, closeWindow, answer } = setup({ endsWithWindow: false })
    let stopped = (): void => undefined
    stop.mockReturnValueOnce(new Promise((resolve) => (stopped = resolve)))
    closeWindow()
    request()
    expect(ask).toHaveBeenCalledOnce()
    await answer(true)
    expect(stop).toHaveBeenCalledOnce()
    expect(app).toEqual({ hasWindow: true, ended: false })
    stopped()
    await vi.waitFor(() => expect(app.ended).toBe(true))
    expect(ask).toHaveBeenCalledOnce()
    expect(app).toEqual({ hasWindow: false, ended: true })
  })
})
