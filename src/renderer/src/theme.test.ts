/// <reference types="node" />
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CARBONIDE_DARK, CARBONIDE_LIGHT, colorVariable, defaultTheme, THEME_COLORS, type Theme } from '../../shared/themes'
import { applyTheme, startTheme, useShownTheme, wearTheme } from './theme'
import { KELP, stubThemeApi, themeState } from './theme.fixtures'

const root = document.documentElement

afterEach(() => {
  root.removeAttribute('style')
  delete root.dataset.theme
})

function shown(name: (typeof THEME_COLORS)[number]): string {
  return root.style.getPropertyValue(colorVariable(name))
}

describe('applyTheme', () => {
  it('sets every color and the type', () => {
    applyTheme(CARBONIDE_LIGHT)
    for (const name of THEME_COLORS) {
      expect(shown(name), name).toBe(CARBONIDE_LIGHT.colors[name])
    }
    expect(root.style.colorScheme).toBe('light')
    expect(root.dataset.theme).toBe('light')
  })

  it('keeps the text on badges and matches readable when a theme only changes its button', () => {
    const on = (name: string): string => root.style.getPropertyValue(`--on-${name}`)
    applyTheme(CARBONIDE_DARK)
    expect([on('danger'), on('needs-you'), on('string')]).toEqual(Array(3).fill(CARBONIDE_DARK.colors['button.text']))
    const colors = { ...CARBONIDE_DARK.colors, button: '#1d4ed8', 'button.text': '#ffffff' }
    applyTheme({ ...CARBONIDE_DARK, colors })
    expect(shown('button.text')).toBe('#ffffff')
    expect([on('danger'), on('needs-you'), on('string')]).toEqual(Array(3).fill('#000000'))
    applyTheme({ ...CARBONIDE_LIGHT, colors: { ...CARBONIDE_LIGHT.colors, 'button.text': '#000000' } })
    expect(on('danger')).toBe('#ffffff')
  })

  it('lets nothing but a hex color through', () => {
    const colors = {
      ...CARBONIDE_DARK.colors,
      text: 'red; background: url(https://example.com)',
      extra: '#ffffff'
    }
    applyTheme({ ...CARBONIDE_DARK, type: 'dark; x' as 'dark', colors } as Theme)
    expect(shown('text')).toBe(defaultTheme('dark').colors.text)
    expect(root.getAttribute('style')).not.toMatch(/example|extra/)
    expect(root.style.colorScheme).toBe('dark')
  })
})

describe('startTheme', () => {
  it('shows the current theme at once and each later one', () => {
    const { api, emit } = stubThemeApi(themeState({ active: CARBONIDE_LIGHT }))
    const stop = startTheme(api)
    expect(shown('app.background')).toBe('#e4e9f4')
    emit(themeState({ active: CARBONIDE_DARK }))
    expect(shown('app.background')).toBe('#10141c')
    stop()
    emit(themeState({ active: CARBONIDE_LIGHT }))
    expect(shown('app.background')).toBe('#10141c')
  })

  it('wears a preview over the theme that is edited, and goes back to the chosen one', () => {
    const themes = [...themeState().themes, KELP]
    const { api, emit } = stubThemeApi(themeState({ active: CARBONIDE_DARK, themes }))
    const stop = startTheme(api)
    wearTheme('edited', 'kelp')
    expect(shown('text')).toBe(KELP.colors.text)
    // The editor saved the file, so the same theme has other colors now.
    const colors = { ...KELP.colors, text: '#abcdef' }
    emit(themeState({ active: CARBONIDE_DARK, themes: [...themeState().themes, { ...KELP, colors }] }))
    expect(shown('text')).toBe('#abcdef')
    wearTheme('preview', 'carbonide-light')
    expect(root.dataset.theme).toBe('light')
    wearTheme('preview', null)
    expect(shown('text')).toBe('#abcdef')
    // A theme whose file is gone cannot be worn.
    emit(themeState({ active: CARBONIDE_DARK }))
    expect(shown('text')).toBe(CARBONIDE_DARK.colors.text)
    wearTheme('edited', null)
    stop()
  })

  it('shows the chosen code font, with the font of the app behind it', () => {
    const { api, emit } = stubThemeApi()
    const stop = startTheme(api)
    emit(themeState({ font: 'Hack' }))
    expect(root.style.getPropertyValue('--font-ui')).toMatch(/^['"]?Hack['"]?, .*Spline Sans Mono/)
    stop()
  })

  it('tells the terminal which theme is on screen, and each time the font changes', () => {
    const themes = [...themeState().themes, KELP]
    const { api, emit } = stubThemeApi(themeState({ active: CARBONIDE_DARK, themes }))
    const { result } = renderHook(() => useShownTheme(CARBONIDE_LIGHT))
    expect(result.current).toBe(CARBONIDE_LIGHT)
    const stop = startTheme(api)
    act(() => wearTheme('edited', 'kelp'))
    expect(result.current).toEqual(KELP)
    act(() => wearTheme('edited', null))
    expect(result.current).toEqual(CARBONIDE_DARK)
    const before = result.current
    act(() => emit(themeState({ active: CARBONIDE_DARK, themes, font: 'Hack' })))
    expect(result.current).not.toBe(before)
    stop()
  })

  it('has colors without the app around it', () => {
    startTheme(undefined)
    expect(shown('text')).not.toBe('')
  })
})
