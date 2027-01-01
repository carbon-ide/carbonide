import type { BrowserWindow } from 'electron'

type Page = Pick<BrowserWindow, 'isDestroyed' | 'webContents'>

/**
 * Sends something to the page of a window. After a crash the window has no page until it is loaded again, and each send
 * would print an error.
 */
export function sendToPage(window: Page | null, channel: string, payload: unknown): void {
  if (!window || window.isDestroyed()) {
    return
  }
  const { webContents } = window
  if (webContents.isDestroyed() || webContents.isCrashed() || webContents.mainFrame.isDestroyed()) {
    return
  }
  webContents.send(channel, payload)
}

/** What the terminal says when the page of the window ends by itself. */
export function pageEndLine({ reason, exitCode }: { reason: string; exitCode: number }): string {
  const why = reason === 'oom' ? 'it ran out of memory' : reason
  return `[window] The page of the window ended: ${why} (exit code ${exitCode}).`
}
