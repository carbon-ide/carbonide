import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { pageEndLine, sendToPage } from './page'

function setup({ closed = false, destroyed = false, crashed = false, detached = false } = {}) {
  const send = vi.fn()
  const window = {
    isDestroyed: () => closed,
    webContents: {
      send,
      isDestroyed: () => destroyed,
      isCrashed: () => crashed,
      mainFrame: { isDestroyed: () => detached }
    }
  } as unknown as BrowserWindow
  return { send, window }
}

describe('sendToPage', () => {
  it('sends to a page that is there', () => {
    const { send, window } = setup()
    sendToPage(window, 'channel', { count: 1 })
    expect(send).toHaveBeenCalledExactlyOnceWith('channel', { count: 1 })
  })

  it.each([{ closed: true }, { destroyed: true }, { crashed: true }, { detached: true }])(
    'sends nothing when the page is gone: %o',
    (state) => {
      const { send, window } = setup(state)
      sendToPage(window, 'channel', 1)
      expect(send).not.toHaveBeenCalled()
    }
  )

  it('needs no window', () => {
    expect(() => sendToPage(null, 'channel', 1)).not.toThrow()
  })
})

describe('pageEndLine', () => {
  it('says why the page ended', () => {
    expect(pageEndLine({ reason: 'crashed', exitCode: 5 })).toBe('[window] The page of the window ended: crashed (exit code 5).')
    expect(pageEndLine({ reason: 'oom', exitCode: 9 })).toContain('it ran out of memory')
  })
})
