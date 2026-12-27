export type Quit = {
  isQuitting: () => boolean
  beforeQuit: (event: { preventDefault: () => void }) => void
  /** The window is gone, so a quit that waited for it goes on. */
  windowClosed: () => void
  /** The user wants to keep the window. */
  cancel: () => void
}

/**
 * Quits in steps: first the window closes, which the user can still refuse, and only then the host stops. The other way
 * around, a window that stays open would have no host.
 */
export function createQuit(options: {
  /** Asks the window to close. False when there is none. */
  closeWindow: () => boolean
  /** Ends the work of the app, so an agent does not keep editing after the app is gone. */
  stop: () => Promise<unknown>
  quit: () => void
}): Quit {
  let quitting = false
  let stopping = false
  let stopped = false
  return {
    isQuitting: () => quitting,
    beforeQuit: (event) => {
      quitting = true
      if (stopped) {
        return
      }
      event.preventDefault()
      if (stopping || options.closeWindow()) {
        return
      }
      stopping = true
      const done = (): void => {
        stopped = true
        options.quit()
      }
      void options.stop().then(done, done)
    },
    windowClosed: () => {
      if (quitting) {
        options.quit()
      }
    },
    cancel: () => {
      quitting = false
    }
  }
}
