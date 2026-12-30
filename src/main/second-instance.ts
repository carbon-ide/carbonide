export function reopenWindowOnSecondInstance(options: {
  getWindow: () => { isMinimized: () => boolean; restore: () => void; focus: () => void } | null
  createWindow: () => void
  isQuitting: () => boolean
  /** Starts the app again once this process is gone. */
  relaunch: () => void
}): void {
  if (options.isQuitting()) {
    // The host is already stopping, so a window opened now could not work and would close again.
    options.relaunch()
    return
  }
  const window = options.getWindow()
  if (!window) {
    options.createWindow()
    return
  }
  if (window.isMinimized()) {
    window.restore()
  }
  window.focus()
}
