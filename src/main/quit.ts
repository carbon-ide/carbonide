export type Quit = {
  /** True once nothing keeps the app open any more. */
  isQuitting: () => boolean
  beforeQuit: (event: { preventDefault: () => void }) => void
}

/**
 * Quits in steps: first the user can refuse, then the host stops, and only then the window closes. The window stays open
 * while the host stops, because it saves the last output and the end of the turns.
 */
export function createQuit(options: {
  /** Asks the user when something would be lost. False keeps the app open. */
  mayQuit: () => boolean | Promise<boolean>
  /** Ends the work of the app, so an agent does not keep editing after the app is gone. */
  stop: () => Promise<unknown>
  quit: () => void
}): Quit {
  let step: 'open' | 'asking' | 'stopping' | 'stopped' = 'open'
  const answer =(allowed: boolean): void => {
    if (!allowed) {
      step = 'open'
      return
    }
    step = 'stopping'
    const done = (): void => {
      step = 'stopped'
      options.quit()
    }
    void options.stop().then(done, done)
  }
  return {
    isQuitting: () => step === 'stopping' || step === 'stopped',
    beforeQuit: (event) => {
      if (step === 'stopped') {
        return
      }
      event.preventDefault()
      // Another quit can come while the question is open or the host stops.
      if (step !== 'open') {
        return
      }
      step = 'asking'
      const allowed = options.mayQuit()
      if (typeof allowed === 'boolean') {
        answer(allowed)
      } else {
        // A question that could not be shown was not answered with yes.
        void allowed.catch(() => false).then(answer)
      }
    }
  }
}

/** Asks the second question only after a yes to the first one. Without a question to wait for, the answer is there at once. */
export function askInTurn(
  first: () => boolean | Promise<boolean>,
  second: () => boolean
): () => boolean | Promise<boolean> {
  return () => {
    const allowed = first()
    return typeof allowed === 'boolean' ? allowed && second() : allowed.then((yes) => yes && second())
  }
}
