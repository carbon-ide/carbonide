import type { MessageBoxSyncOptions } from 'electron'
import { APP_NAME } from '../shared/shell'

const LEAVE = 'Leave anyway'
const BUTTONS = [LEAVE, 'Cancel']

export type UnsavedTheme = {
  /** The page says when this changes. A page that is gone has nothing left to lose. */
  set: (unsaved: boolean) => void
  /** Asks only when there is text to lose. */
  mayQuit: () => boolean
  /** The page asks to stay. Electron would keep it open without a word. */
  willPreventUnload: (event: { preventDefault: () => void }) => void
}

/** Asks before the window loses the text of a theme that is not saved. */
export function createUnsavedTheme(options: {
  /** Shows the question and returns the index of the chosen button. */
  show: (question: MessageBoxSyncOptions) => number
  isQuitting: () => boolean
}): UnsavedTheme {
  let unsaved = false
  const mayLeave = (): boolean => {
    const answer = options.show({
      type: 'warning',
      title: APP_NAME,
      message: 'Leave without saving?',
      detail:
        'The text of a theme file is not a working theme yet, or another app changed the file. Quitting, or closing or reloading the window, loses what you wrote.',
      buttons: BUTTONS,
      defaultId: 1,
      cancelId: 1
    })
    return BUTTONS[answer] === LEAVE
  }
  return {
    set: (next) => {
      unsaved = next
    },
    mayQuit: () => !unsaved || mayLeave(),
    willPreventUnload: (event) => {
      // A quit has already asked.
      if (options.isQuitting() || mayLeave()) {
        // This lets the page go.
        event.preventDefault()
      }
    }
  }
}
