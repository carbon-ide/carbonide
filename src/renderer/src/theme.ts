import { colorVariable, defaultTheme, isHexColor, THEME_COLORS, type Theme, type ThemeApi } from '../../shared/themes'

/** Shows a theme. Each value is checked once more here, so nothing but a hex color can reach the CSS. */
export function applyTheme(theme: Theme, root: HTMLElement = document.documentElement): void {
  const type = theme.type === 'light' ? 'light' : 'dark'
  for (const name of THEME_COLORS) {
    const value = theme.colors[name]
    root.style.setProperty(colorVariable(name), isHexColor(value) ? value : defaultTheme(type).colors[name])
  }
  // Scroll bars, form controls and React Flow follow these two.
  root.style.colorScheme = type
  root.dataset.theme = type
}

/** Shows the current theme before the first paint, and every later one. */
export function startTheme(api: ThemeApi | undefined): () => void {
  if (!api) {
    applyTheme(defaultTheme(window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'))
    return () => undefined
  }
  const stop = api.onUpdated((state) => applyTheme(state.active))
  applyTheme(api.current().active)
  return stop
}
