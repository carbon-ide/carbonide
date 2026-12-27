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
  type ThemeColor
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
