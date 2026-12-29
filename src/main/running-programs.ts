import type { Terminals } from './terminals'

export type RunningPrograms = {
  /** Asks only when a program runs in a terminal. The quit itself ends the terminals. */
  mayQuit: () => boolean | Promise<boolean>
  /** The window is about to close, and its terminals would end with it. */
  onClose: (event: { preventDefault: () => void }, window: { isDestroyed: () => boolean; close: () => void }) => void
}

/** Asks before the app or its window closes while programs run in the terminals. */
export function createRunningPrograms(options: {
  terminals: Pick<Terminals, 'count' | 'hasOpen' | 'closeAll'>
  /** Shows the question when something runs. */
  ask: () => Promise<boolean>
  isQuitting: () => boolean
  /** Whether the app ends with its window, as everywhere but on macOS. */
  endsWithWindow: boolean
  quit: () => void
}): RunningPrograms {
  const { terminals } = options
  let asking: Promise<boolean> | null = null
  /** Whether a quit waits for the open question too. It then closes the window itself, once the host has stopped. */
  let quitWaits = false
  /** The answer was yes, and the terminals are ending. */
  let ending = false
  /** The window that closes after a yes, although a program that could not be stopped still runs. */
  let allowed: object | null = null
  /** One question answers all who ask meanwhile. */
  const ask = (forQuit: boolean): Promise<boolean> => {
    if (!asking) {
      quitWaits = false
      asking = options.ask().finally(() => {
        asking = null
      })
    }
    quitWaits ||= forQuit
    return asking
  }
  const closeWindow = async (window: { isDestroyed: () => boolean; close: () => void }): Promise<void> => {
    if (!(await ask(false)) || quitWaits || ending) {
      return
    }
    ending = true
    try {
      await terminals.closeAll()
    } finally {
      ending = false
    }
    if (!options.isQuitting() && !window.isDestroyed()) {
      // The answer does not cover a terminal that was opened in the meantime.
      allowed = terminals.hasOpen() ? null : window
      window.close()
    }
  }
  return {
    mayQuit: () => ending || terminals.count() === 0 || ask(true),
    onClose: (event, window) => {
      const isAllowed = allowed === window
      // The page can still refuse to close, and a later close needs an answer of its own.
      allowed = null
      // A quit has already asked.
      if (isAllowed || options.isQuitting() || terminals.count() === 0) {
        return
      }
      event.preventDefault()
      if (options.endsWithWindow) {
        options.quit()
      } else if (!ending) {
        // Without an answer the window stays.
        void closeWindow(window).catch(() => undefined)
      }
    }
  }
}
