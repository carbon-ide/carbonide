import type { Terminals } from './terminals'

export type RunningPrograms = {
  /** Asks only when a program runs in a terminal. The quit itself ends the terminals. */
  mayQuit: () => boolean | Promise<boolean>
  /** The window is about to close, and its terminals would end with it. */
  onClose: (event: { preventDefault: () => void }, window: { isDestroyed: () => boolean; close: () => void }) => void
}

/** Asks before the app or its window closes while programs run in the terminals. */
export function createRunningPrograms(options: {
  terminals: Pick<Terminals, 'count' | 'closeAll'>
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
      window.close()
    }
  }
  return {
    mayQuit: () => ending || terminals.count() === 0 || ask(true),
    onClose: (event, window) => {
      // A quit has already asked.
      if (options.isQuitting() || terminals.count() === 0) {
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
