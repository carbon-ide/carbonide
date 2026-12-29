type Keys = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>

/** The class of the element that the keys of a shell are typed in. */
export const SCREEN_CLASS = 'terminal-screen'

/**
 * Who gets a key that is pressed in a terminal. The shell needs Ctrl with a letter, Alt, Escape and the F keys, so the
 * app only gets what a shell cannot tell apart anyway, or what has Cmd.
 */
export function keyOwner(
  event: Keys,
  { platform, selected }: { platform: string; selected: boolean }
): 'shell' | 'app' | 'copy' | 'paste' | 'find' {
  const { ctrlKey, metaKey, shiftKey, altKey, code } = event
  const key = event.key.toLowerCase()
  if (ctrlKey && !metaKey && !altKey && !shiftKey && (key === '`' || code === 'Backquote')) {
    return 'app'
  }
  if (platform === 'darwin') {
    // Copy and Paste of the system menu reach the page as events of their own.
    return !metaKey ? 'shell' : key === 'f' && !ctrlKey && !altKey && !shiftKey ? 'find' : 'app'
  }
  if (!ctrlKey && !metaKey && !altKey && shiftKey && key === 'insert') {
    return 'paste'
  }
  if (!ctrlKey || altKey || metaKey) {
    return 'shell'
  }
  if (key === 'tab') {
    return 'app'
  }
  if (shiftKey) {
    return key === 'c' ? 'copy' : key === 'v' ? 'paste' : key === 'f' ? 'find' : 'app'
  }
  if (platform === 'win32') {
    // As in every other terminal there: Ctrl C copies a selection, and without one it stops the program.
    return key === 'v' ? 'paste' : key === 'c' && selected ? 'copy' : 'shell'
  }
  return 'shell'
}

/**
 * Whether a terminal may take the keyboard: nothing else has it, or only a button of the panel does. A field that the
 * person types in keeps it, because the rest of the text would go to the shell.
 */
export function mayTakeKeyboard(focused: Element | null): boolean {
  if (focused === null || focused === document.body || isInTerminal(focused)) {
    return true
  }
  return focused.closest('.terminal-panel') !== null && !focused.matches('input, textarea')
}

export function isInTerminal(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(`.${SCREEN_CLASS}`) !== null
}
