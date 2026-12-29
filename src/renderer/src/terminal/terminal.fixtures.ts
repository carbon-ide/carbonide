import { act } from '@testing-library/react'
import { vi, type Mocked } from 'vitest'
import type { TerminalApi, TerminalEvent } from '../../../shared/terminal'

/** What xterm needs from the page, and the page of a test does not have. */
export function stubDisplay(): void {
  const display = { matches: false, addListener: vi.fn(), removeListener: vi.fn() }
  vi.stubGlobal('matchMedia', () => display)
}

/** Terminals called t1, t2 and so on, without a shell behind them. */
export function stubTerminalApi(): {
  api: Mocked<TerminalApi>
  emit: (event: TerminalEvent) => void
  /** The system says that a screen reader started or ended. */
  tellScreenReader: (used: boolean) => void
} {
  const readerListeners = new Set<(used: boolean) => void>()
  const listeners = new Set<(event: TerminalEvent) => void>()
  let count = 0
  return {
    api: {
      open: vi.fn(async () => {
        count += 1
        return { ok: true as const, id: `t${count}` }
      }),
      write: vi.fn(async () => true),
      writeBinary: vi.fn(async () => true),
      resize: vi.fn(async () => true),
      shown: vi.fn(async () => true),
      close: vi.fn(async () => ({ closed: true as const, left: [] })),
      openLink: vi.fn(async () => true),
      onEvent: vi.fn((listener) => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      }),
      screenReader: vi.fn(async () => false),
      onScreenReader: vi.fn((listener) => {
        readerListeners.add(listener)
        return () => void readerListeners.delete(listener)
      })
    },
    tellScreenReader: (used) => act(() => readerListeners.forEach((listener) => listener(used))),
    emit: (event) => act(() => listeners.forEach((listener) => listener(event)))
  }
}
