import { useSyncExternalStore } from 'react'
import { fontStack } from '../../shared/appearance'
import {
  colorVariable,
  defaultTheme,
  FILL_COLORS,
  fillTextVariable,
  isHexColor,
  textOn,
  THEME_COLORS,
  type Theme,
  type ThemeApi,
  type ThemeColor,
  type ThemeState
} from '../../shared/themes'

/** Shows a theme. Each value is checked once more here, so nothing but a hex color can reach the CSS. */
export function applyTheme(theme: Theme, root: HTMLElement = document.documentElement): void {
  const type = theme.type === 'light' ? 'light' : 'dark'
  const colorOf = (name: ThemeColor): string => {
    const value = theme.colors[name]
    return isHexColor(value) ? value : defaultTheme(type).colors[name]
  }
  for (const name of THEME_COLORS) {
    root.style.setProperty(colorVariable(name), colorOf(name))
  }
  // `button.text` is only sure to be readable on `button`, so the text on the other fills is worked out here.
  for (const name of FILL_COLORS) {
    root.style.setProperty(fillTextVariable(name), textOn(colorOf(name), colorOf('button.text')))
  }
  // Scroll bars, form controls and React Flow follow these two.
  root.style.colorScheme = type
  root.dataset.theme = type
}

/** The themes that this window shows for a while in place of the chosen one. A preview covers the theme that is edited. */
const worn: { preview: string | null; edited: string | null } = { preview: null, edited: null }
let latest: ThemeState | null = null
/** The theme on screen. It is a new object each time the colors or the font were set. */
let onScreen: Theme | null = null
const watchers = new Set<() => void>()

function watch(watcher: () => void): () => void {
  watchers.add(watcher)
  return () => watchers.delete(watcher)
}

/** The theme on screen, for what CSS cannot color. `chosen` stands in for it before `startTheme`. */
export function useShownTheme(chosen: Theme): Theme {
  return useSyncExternalStore(watch, () => onScreen) ?? chosen
}

function show(): void {
  if (!latest) {
    return
  }
  const { themes, active, font } = latest
  const find = (id: string | null): Theme | undefined => themes.find((theme) => theme.id === id)
  // The frames look at the theme again when `applyTheme` marks the page, so the font comes first.
  document.documentElement.style.setProperty('--font-ui', fontStack(font))
  onScreen = { ...(find(worn.preview) ?? find(worn.edited) ?? active) }
  applyTheme(onScreen)
  watchers.forEach((watcher) => watcher())
}

/** Shows a theme in the whole window without choosing it, until it is called with null. */
export function wearTheme(why: keyof typeof worn, id: string | null): void {
  if (worn[why] !== id) {
    worn[why] = id
    show()
  }
}

/** Shows the current theme before the first paint, and every later one. */
export function startTheme(api: ThemeApi | undefined): () => void {
  if (!api) {
    applyTheme(defaultTheme(window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'))
    return () => undefined
  }
  const take = (state: ThemeState): void => {
    latest = state
    show()
  }
  const stop = api.onUpdated(take)
  take(api.current())
  return () => {
    stop()
    latest = onScreen = null
  }
}
