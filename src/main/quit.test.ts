import type { MessageBoxSyncOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { askInTurn, createQuit } from './quit'
import { createUnsavedTheme } from './unsaved-theme'

/** Like Electron: a quit that nothing prevents closes the window, whose page can ask to stay, and then ends the app. */
function setup(stopHost: () => Promise<void> = async () => undefined) {
  const app = { hasWindow: true, ended: false }
  const windowAtStop: boolean[] = []
  const stop = vi.fn(() => {
    windowAtStop.push(app.hasWindow)
    return stopHost()
  })
  let choice = 'Cancel'
  const show = vi.fn((question: MessageBoxSyncOptions) => (question.buttons ?? []).indexOf(choice))
  let pageAsks = false
  const theme = createUnsavedTheme({ show, isQuitting: () => quit.isQuitting() })
  const setUnsaved = (unsaved: boolean): void => {
    pageAsks = unsaved
    theme.set(unsaved)
  }
  /** Closes or reloads the window. False when the page stays. */
  const unload = (): boolean => {
    let leaves = !pageAsks
    if (pageAsks) {
      theme.willPreventUnload({ preventDefault: () => (leaves = true) })
    }
    return leaves
  }
  const request = (): void => {
    let prevented = false
    quit.beforeQuit({ preventDefault: () => (prevented = true) })
    if (!prevented && unload()) {
      app.hasWindow = false
      app.ended = true
    }
  }
  const quit = createQuit({ mayQuit: theme.mayQuit, stop, quit: request })
  const choose = (next: string): void => {
    choice = next
  }
  return { app, windowAtStop, stop, show, quit, request, setUnsaved, unload, choose }
}

describe('quitting', () => {
  it('stops the host once while the window is still there, and then ends the app', async () => {
    let hostStopped = (): void => undefined
    const { app, windowAtStop, stop, show, quit, request } = setup(
      () => new Promise((resolve) => (hostStopped = resolve))
    )
    request()
    request()
    expect(quit.isQuitting()).toBe(true)
    expect(windowAtStop).toEqual([true])
    expect(app).toEqual({ hasWindow: true, ended: false })
    hostStopped()
    await vi.waitFor(() => expect(app).toEqual({ hasWindow: false, ended: true }))
    expect(stop).toHaveBeenCalledOnce()
    expect(show).not.toHaveBeenCalled()
  })

  it('leaves the host running after Cancel, and can quit later with one question', async () => {
    const { app, windowAtStop, stop, show, quit, request, setUnsaved, choose } = setup()
    setUnsaved(true)
    request()
    expect(show).toHaveBeenCalledOnce()
    expect(stop).not.toHaveBeenCalled()
    expect(quit.isQuitting()).toBe(false)
    expect(app).toEqual({ hasWindow: true, ended: false })

    show.mockClear()
    choose('Leave anyway')
    request()
    expect(windowAtStop).toEqual([true])
    await vi.waitFor(() => expect(app.ended).toBe(true))
    expect(show).toHaveBeenCalledOnce()
  })

  it('does not ask again when another quit comes while the question is open', () => {
    const { stop, show, request, setUnsaved } = setup()
    setUnsaved(true)
    show.mockImplementationOnce(() => {
      request()
      return 1
    })
    request()
    expect(show).toHaveBeenCalledOnce()
    expect(stop).not.toHaveBeenCalled()
  })

  it('does not ask when the text was saved or its page is gone', async () => {
    const { app, show, request, setUnsaved } = setup()
    setUnsaved(true)
    setUnsaved(false)
    request()
    await vi.waitFor(() => expect(app.ended).toBe(true))
    expect(show).not.toHaveBeenCalled()
  })

  it('ends the app also when the host cannot be stopped', async () => {
    const { app, request } = setup(() => Promise.reject(new Error('stuck')))
    request()
    await vi.waitFor(() => expect(app.ended).toBe(true))
  })
})

describe('quitting with programs in the terminal and theme text that is not saved', () => {
  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false]
  ])('needs a yes to both questions: %s and %s', async (programs, theme, quits) => {
    const askTheme = vi.fn(() => theme)
    const stop = vi.fn(async () => undefined)
    const quit = createQuit({ mayQuit: askInTurn(async () => programs, askTheme), stop, quit: vi.fn() })
    quit.beforeQuit({ preventDefault: vi.fn() })
    await new Promise((resolve) => setTimeout(resolve))
    expect(askTheme).toHaveBeenCalledTimes(programs ? 1 : 0)
    expect(stop).toHaveBeenCalledTimes(quits ? 1 : 0)
    expect(quit.isQuitting()).toBe(quits)
  })

  it('answers at once when no program runs', () => {
    expect(askInTurn(() => true, () => false)()).toBe(false)
    expect(askInTurn(() => true, () => true)()).toBe(true)
  })
})

describe('closing or reloading the window', () => {
  it.each([
    ['Leave anyway', true],
    ['Cancel', false]
  ])('asks before it loses theme text: %s', (choice, leaves) => {
    const { stop, show, quit, setUnsaved, unload, choose } = setup()
    setUnsaved(true)
    choose(choice)
    expect(unload()).toBe(leaves)
    expect(show).toHaveBeenCalledOnce()
    expect(quit.isQuitting()).toBe(false)
    expect(stop).not.toHaveBeenCalled()
  })

  it('takes Enter and Escape as Cancel', () => {
    const { show, setUnsaved, unload } = setup()
    setUnsaved(true)
    unload()
    const question = show.mock.calls[0]?.[0]
    expect(question?.buttons?.[question.defaultId ?? -1]).toBe('Cancel')
    expect(question?.buttons?.[question.cancelId ?? -1]).toBe('Cancel')
  })
})
