import { vi } from 'vitest'
import { BUILT_IN_THEMES, CARBONIDE_DARK, type ThemeApi, type ThemeState } from '../../shared/themes'

export function themeState(fields: Partial<ThemeState> = {}): ThemeState {
  return {
    active: CARBONIDE_DARK,
    themes: BUILT_IN_THEMES.map(({ id, name, type }) => ({ id, name, type })),
    problems: [],
    ...fields
  }
}

export function stubThemeApi(state = themeState()): { api: ThemeApi; emit: (state: ThemeState) => void } {
  const listeners = new Set<(state: ThemeState) => void>()
  let current = state
  return {
    api: {
      current: vi.fn(() => current),
      onUpdated: vi.fn((listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      })
    },
    emit: (next) => {
      current = next
      listeners.forEach((listener) => listener(next))
    }
  }
}
