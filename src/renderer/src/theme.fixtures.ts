import { vi } from 'vitest'
import { BUILT_IN_THEMES, CARBONIDE_DARK, type Theme, type ThemeApi, type ThemeState } from '../../shared/themes'

/** A theme that the user made. */
export const KELP: Theme = {
  id: 'kelp',
  name: 'Kelp',
  type: 'dark',
  colors: { ...CARBONIDE_DARK.colors, text: '#e2efea' }
}

export function themeState(fields: Partial<ThemeState> = {}): ThemeState {
  return { active: CARBONIDE_DARK, themes: [...BUILT_IN_THEMES], problems: [], font: 'Spline Sans Mono', ...fields }
}

export function stubThemeApi(state = themeState()): {
  api: ThemeApi
  emit: (state: ThemeState) => void
  emitFiles: () => void
} {
  const listeners = new Set<(state: ThemeState) => void>()
  const fileListeners = new Set<() => void>()
  const none = { ok: false, error: 'There is no such theme.' } as const
  let current = state
  return {
    api: {
      current: vi.fn(() => current),
      onUpdated: vi.fn((listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }),
      onFilesChanged: vi.fn((listener) => {
        fileListeners.add(listener)
        return () => fileListeners.delete(listener)
      }),
      create: vi.fn(async () => none),
      read: vi.fn(async () => none),
      setColor: vi.fn(async () => none),
      save: vi.fn(async () => none),
      share: vi.fn(async () => none),
      openFolder: vi.fn(async () => ({ ok: true }) as const),
      listVsCode: vi.fn(async () => []),
      addVsCode: vi.fn(async () => ({ ok: true, theme: null }) as const)
    },
    emit: (next) => {
      current = next
      listeners.forEach((listener) => listener(next))
    },
    emitFiles: () => fileListeners.forEach((listener) => listener())
  }
}
