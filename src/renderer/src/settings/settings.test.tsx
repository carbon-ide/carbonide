import { useState, type ReactElement } from 'react'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CARBONIDE_DARK, CARBONIDE_LIGHT, type ThemeImport, type ThemeState } from '../../../shared/themes'
import { useStopKey } from '../ChatRail'
import { startTheme } from '../theme'
import { KELP, stubThemeApi, themeState } from '../theme.fixtures'
import { AddVsCodeTheme, importText } from './AddVsCodeTheme'
import { hexToHsv, hsvToHex } from './color'
import { ThemeCards } from './ThemeCards'
import { ThemeEditor } from './ThemeEditor'

const shownText = (): string => document.documentElement.style.getPropertyValue('--color-text')
const root = document.documentElement

let theme: ReturnType<typeof stubThemeApi>
let stop: () => void
beforeEach(() => {
  theme = stubThemeApi(themeState({ themes: [...themeState().themes, KELP] }))
  stop = startTheme(theme.api)
})
afterEach(() => {
  stop()
  root.removeAttribute('style')
  delete root.dataset.theme
})

describe('ThemeCards', () => {
  function show(onChoose = vi.fn(async () => undefined)) {
    const { themes } = theme.api.current()
    const view = render(<ThemeCards type="dark" themes={themes} chosen="carbonide-dark" onChoose={onChoose} />)
    return { ...view, onChoose, user: userEvent.setup(), card: (name: RegExp) => screen.getByRole('option', { name }) }
  }

  it('previews a theme with the arrow keys, and Escape goes back to the chosen one', async () => {
    const { user, card, onChoose } = show()
    await user.tab()
    expect(card(/Carbonide Dark/)).toHaveFocus()
    await user.keyboard('{End}')
    expect(card(/Kelp/)).toHaveFocus()
    expect(shownText()).toBe(KELP.colors.text)
    const escape = vi.fn((event: KeyboardEvent) => event.defaultPrevented)
    window.addEventListener('keydown', escape)
    await user.keyboard('{Escape}')
    window.removeEventListener('keydown', escape)
    // Otherwise the same key would stop the turn of the agent.
    expect(escape).toHaveReturnedWith(true)
    expect(shownText()).toBe(CARBONIDE_DARK.colors.text)
    expect(card(/Carbonide Dark/)).toHaveFocus()
    expect(onChoose).not.toHaveBeenCalled()
  })

  it('goes back when the focus or the cards go away', async () => {
    const { user, unmount } = show()
    await user.tab()
    await user.keyboard('{ArrowLeft}')
    expect(shownText()).toBe(KELP.colors.text)
    await user.tab()
    expect(shownText()).toBe(CARBONIDE_DARK.colors.text)
    await user.tab({ shift: true })
    await user.keyboard('{ArrowLeft}')
    unmount()
    expect(shownText()).toBe(CARBONIDE_DARK.colors.text)
  })

  it('keeps the preview while another app has the focus, so Enter chooses the focused theme', async () => {
    const { user, card, onChoose } = show()
    await user.tab()
    await user.keyboard('{ArrowLeft}')
    // The browser reports a blur, but the card stays the active element.
    fireEvent.blur(card(/Kelp/))
    expect(card(/Kelp/)).toHaveFocus()
    expect(shownText()).toBe(KELP.colors.text)
    await user.keyboard('{Enter}')
    expect(onChoose).toHaveBeenLastCalledWith('kelp')
  })

  it('previews a theme again when a menu or the palette gives the focus back to its card', async () => {
    const { user, card, onChoose } = show()
    await user.tab()
    await user.keyboard('{ArrowLeft}')
    const kelp = card(/Kelp/)
    act(() => kelp.blur())
    expect(shownText()).toBe(CARBONIDE_DARK.colors.text)
    act(() => kelp.focus())
    expect(shownText()).toBe(KELP.colors.text)
    await user.keyboard('{Enter}')
    expect(onChoose).toHaveBeenLastCalledWith('kelp')
  })

  it('chooses with Enter or a click, and shows the theme until the choice is saved', async () => {
    let saved: () => void = () => undefined
    const onChoose = vi.fn(() => new Promise<undefined>((resolve) => (saved = () => resolve(undefined))))
    const { user, card } = show(onChoose)
    await user.tab()
    await user.keyboard('{ArrowLeft}{Enter}')
    expect(onChoose).toHaveBeenLastCalledWith('kelp')
    expect(shownText()).toBe(KELP.colors.text)
    act(() => theme.emit(themeState({ themes: theme.api.current().themes, active: KELP })))
    await act(async () => saved())
    expect(shownText()).toBe(KELP.colors.text)
    await user.click(card(/Graphite/))
    expect(onChoose).toHaveBeenLastCalledWith('graphite')
  })

  it('saves the old theme again when the user goes back to it while another choice is saved', async () => {
    const saves: Array<() => void> = []
    const onChoose = vi.fn(() => new Promise<undefined>((resolve) => saves.push(() => resolve(undefined))))
    const { user, card } = show(onChoose)
    await user.click(card(/Kelp/))
    await user.click(card(/Carbonide Dark/))
    expect(onChoose.mock.calls).toEqual([['kelp'], ['carbonide-dark']])
    await act(async () => saves[0]?.())
    expect(shownText()).toBe(CARBONIDE_DARK.colors.text)
    await act(async () => saves[1]?.())
    // It is saved now, so there is nothing to do.
    await user.click(card(/Carbonide Dark/))
    expect(onChoose).toHaveBeenCalledTimes(2)
  })

  it('does not end the preview of new cards when a choice of closed ones is saved', async () => {
    let saved: () => void = () => undefined
    const { user, unmount } = show(vi.fn(() => new Promise<undefined>((resolve) => (saved = () => resolve(undefined)))))
    await user.tab()
    await user.keyboard('{ArrowLeft}{Enter}')
    unmount()
    show()
    await user.tab()
    await user.keyboard('{ArrowLeft}')
    await act(async () => saved())
    expect(shownText()).toBe(KELP.colors.text)
  })
})

describe('colors', () => {
  it('come back the same from hue, saturation and brightness', () => {
    for (const hex of [...Object.values(CARBONIDE_DARK.colors), ...Object.values(CARBONIDE_LIGHT.colors)]) {
      expect(hsvToHex(hexToHsv(hex))).toBe(hex)
    }
    expect(hexToHsv('#00ff00')).toEqual({ h: 120, s: 1, v: 1 })
  })
})

describe('ThemeEditor', () => {
  const FILE = `{
  "author": "me",
  "name": "Kelp",
  "type": "dark",
  "colors": { "text": "#E2EFEA" }
}
`
  /** A themes folder with one file, which other apps can change too. */
  function openEditor(text = FILE) {
    const disk = { text }
    const path = '/data/themes/kelp.json'
    theme.api.read = vi.fn(async () => ({ ok: true, text: disk.text, path }) as const)
    theme.api.save = vi.fn(async (_id: string, next: string, base: string) => {
      if (disk.text !== base) {
        return { ok: false, error: 'changed', current: disk.text } as const
      }
      disk.text = next
      return { ok: true, text: next, path } as const
    })
    const onUse = vi.fn()
    const onUnsaved = vi.fn()
    function Editor(): ReactElement {
      const [themes, setThemes] = useState<ThemeState>(theme.api.current)
      useState(() => theme.api.onUpdated(setThemes))
      return <ThemeEditor api={theme.api} id="kelp" themes={themes} inUse={false} onUse={onUse} onUnsaved={onUnsaved} />
    }
    render(<Editor />)
    const write = async (next: string): Promise<void> => {
      disk.text = next
      await act(async () => theme.emitFiles())
    }
    return { disk, write, onUse, onUnsaved, user: userEvent.setup() }
  }
  const field = (): Promise<HTMLTextAreaElement> => screen.findByLabelText('Text of kelp.json')
  const color = (name: string): HTMLElement =>
    screen.getByRole('button', { name: new RegExp(`^${name.replace('.', '\\.')} ?#`) })

  it('saves a color in the file, and keeps the order and the unknown entries', async () => {
    const { disk, user } = openEditor()
    const text = await field()
    await user.click(color('text'))
    const picker = within(screen.getByRole('dialog', { name: 'Color of text' }))
    const hex = picker.getByLabelText('Hex color')
    await user.clear(hex)
    await user.type(hex, 'abcdef')
    await waitFor(() => expect(disk.text).toBe(FILE.replace('#E2EFEA', '#ABCDEF')))
    expect(text).toHaveValue(disk.text)
    expect(color('text')).toHaveTextContent('#ABCDEF')

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(color('text')).toHaveFocus()
    await user.click(color('keyword'))
    expect(screen.getByRole('slider', { name: 'Saturation and brightness' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    await waitFor(() => expect(JSON.parse(disk.text)).toMatchObject({ author: 'me', code: { keyword: expect.any(String) } }))
    fireEvent.change(screen.getByRole('slider', { name: 'Hue' }), { target: { value: '0' } })
    await waitFor(() => expect(hexToHsv(JSON.parse(disk.text).code.keyword).h).toBe(0))
  })

  it('does not save a text that waited behind a running save once the editor is closed', async () => {
    const { disk } = openEditor()
    const text = await field()
    const saves: Array<() => void> = []
    theme.api.save = vi.fn(
      (_id: string, next: string) =>
        new Promise<{ ok: true; text: string; path: string }>((resolve) => {
          saves.push(() => {
            disk.text = next
            resolve({ ok: true, text: next, path: '/data/themes/kelp.json' })
          })
        })
    )
    const [first, second] = ['One', 'Two'].map((name) => FILE.replace('Kelp', name))
    fireEvent.change(text, { target: { value: first } })
    fireEvent.change(text, { target: { value: second } })
    expect(theme.api.save).toHaveBeenCalledOnce()
    cleanup()
    await act(async () => saves[0]?.())
    expect(theme.api.save).toHaveBeenCalledOnce()
    expect(disk.text).toBe(first)
  })

  it('closes the picker with Escape, which does not stop the turn, also when the focus left it or with two presses', async () => {
    const { user } = openEditor()
    await field()
    const stopTurn = vi.fn()
    const { unmount } = renderHook(() => useStopKey(stopTurn, 'Escape'))
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await user.click(color('text'))
      await user.click(screen.getByText('reads well'))
      expect(document.body).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(color('text')).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(stopTurn).not.toHaveBeenCalled()
      vi.setSystemTime(Date.now() + 1000)
      await user.keyboard('{Escape}')
      expect(stopTurn).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      unmount()
    }
  })

  it('shows what another editor saved, also in the colors', async () => {
    const { write } = openEditor()
    const text = await field()
    const theirs = FILE.replace('#E2EFEA', '#123456')
    await write(theirs)
    expect(text).toHaveValue(theirs)
    expect(color('text')).toHaveTextContent('#123456')
  })

  it('saves a typed text only when it is a theme, and keeps the ends of the lines', async () => {
    const windows = FILE.replace(/\n/g, '\r\n')
    const { disk, onUnsaved } = openEditor(windows)
    const text = await field()
    fireEvent.change(text, { target: { value: FILE.replace('#E2EFEA', 'red') } })
    expect(await screen.findByText(/^Not saved\. kelp\.json: "text" must be a hex color/)).toBeInTheDocument()
    expect(text).toBeInvalid()
    expect(onUnsaved).toHaveBeenLastCalledWith(true)
    expect(disk.text).toBe(windows)
    fireEvent.change(text, { target: { value: FILE.replace('#E2EFEA', '#111111') } })
    await waitFor(() => expect(disk.text).toBe(windows.replace('#E2EFEA', '#111111')))
    expect(text).toBeValid()
    expect(onUnsaved).toHaveBeenLastCalledWith(false)
  })

  it('counts a text as unsaved until its own save is done', async () => {
    const { onUnsaved } = openEditor()
    const text = await field()
    const saves: Array<() => void> = []
    theme.api.save = vi.fn(
      (_id: string, next: string) =>
        new Promise<{ ok: true; text: string; path: string }>((resolve) => {
          saves.push(() => resolve({ ok: true, text: next, path: '/data/themes/kelp.json' }))
        })
    )
    onUnsaved.mockClear()
    fireEvent.change(text, { target: { value: FILE.replace('Kelp', 'One') } })
    fireEvent.change(text, { target: { value: FILE.replace('Kelp', 'Two') } })
    expect(onUnsaved.mock.calls).toEqual([[true]])
    await act(async () => saves[0]?.())
    expect(onUnsaved.mock.calls).toEqual([[true]])
    await act(async () => saves[1]?.())
    expect(onUnsaved.mock.calls).toEqual([[true], [false]])
  })

  it('says that a color was not changed only until the text changes', async () => {
    const { user } = openEditor()
    const text = await field()
    fireEvent.change(text, { target: { value: '{' } })
    await user.click(color('text'))
    fireEvent.change(screen.getByLabelText('Hex color'), { target: { value: '#ABCDEF' } })
    expect(screen.getByRole('alert')).toHaveTextContent('The color was not changed. kelp.json:')
    fireEvent.change(text, { target: { value: FILE } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('asks which text counts when both sides changed the file', async () => {
    const { disk, write, user } = openEditor()
    const text = await field()
    const draft = FILE.replace('"#E2EFEA"', '"#E2')
    const theirs = FILE.replace('Kelp', 'Theirs')
    fireEvent.change(text, { target: { value: draft } })
    await write(theirs)
    expect(text).toHaveValue(draft)
    await user.click(screen.getByRole('button', { name: 'Load the file' }))
    expect(text).toHaveValue(theirs)

    fireEvent.change(text, { target: { value: draft } })
    await write(FILE)
    fireEvent.change(text, { target: { value: FILE.replace('Kelp', 'Mine') } })
    expect(disk.text).toBe(FILE)
    await user.click(screen.getByRole('button', { name: 'Keep mine' }))
    await waitFor(() => expect(disk.text).toContain('Mine'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('saves the latest of many quick changes', async () => {
    const { disk } = openEditor()
    const text = await field()
    for (const digit of '123456789') {
      fireEvent.change(text, { target: { value: FILE.replace('#E2EFEA', `#${digit.repeat(6)}`) } })
      theme.emitFiles()
    }
    await waitFor(() => expect(disk.text).toContain('#999999'))
    expect(text).toHaveValue(disk.text)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('warns about text that is hard to read, and saves it all the same', async () => {
    const { disk, user } = openEditor()
    const text = await field()
    expect(screen.queryByText(/hard to read/)).not.toBeInTheDocument()
    fireEvent.change(text, { target: { value: FILE.replace('#E2EFEA', '#444444') } })
    await waitFor(() => expect(disk.text).toContain('#444444'))
    expect(screen.getByText('1 color is hard to read. Text needs a contrast of 4.5 to 1.')).toBeInTheDocument()
    expect(color('text')).toHaveTextContent(/Hard to read on border: 1\.\d to 1, and on 7 more/)
    await user.click(color('text'))
    const picker = within(screen.getByRole('dialog', { name: 'Color of text' }))
    expect(picker.getByText('hard to read')).toBeInTheDocument()
    fireEvent.change(picker.getByLabelText('Hex color'), { target: { value: '#FFFFFF' } })
    expect(await picker.findByText('reads well')).toBeInTheDocument()
    await user.click(color('map.wire'))
    expect(screen.queryByText('reads well')).not.toBeInTheDocument()
  })

  it('says why a file cannot be read, and shows it again when it is back', async () => {
    const { user, disk } = openEditor()
    await field()
    const { read } = theme.api
    theme.api.read = vi.fn(async () => ({ ok: false, error: 'kelp.json is gone.' }) as const)
    // The editor asks through the object that it got.
    await act(async () => theme.emitFiles())
    expect(screen.getByText('kelp.json is gone.')).toBeInTheDocument()
    theme.api.read = read
    await act(async () => theme.emitFiles())
    expect(screen.queryByText('kelp.json is gone.')).not.toBeInTheDocument()

    theme.api.share = vi.fn(async () => ({ ok: true, path: '/shared/kelp.json' }) as const)
    await user.click(screen.getByRole('button', { name: 'Share' }))
    expect(await screen.findByText('A copy was saved as /shared/kelp.json.')).toBeInTheDocument()
    expect(disk.text).toBe(FILE)
  })
})

describe('AddVsCodeTheme', () => {
  it('lists the installed themes, adds one, and says how many colors were matched', async () => {
    const listed = [
      { key: 'a', name: 'Nord', type: 'dark', extension: 'Nord themes' },
      { key: 'b', name: 'Paper', type: 'light', extension: 'Paper' }
    ] as const
    const nord: ThemeImport = {
      id: 'nord',
      name: 'Nord',
      type: 'dark',
      matched: 17,
      notes: ['base.json was not found.']
    }
    theme.api.listVsCode = vi.fn(async () => [...listed])
    theme.api.addVsCode = vi.fn(async () => ({ ok: true, theme: nord }) as const)
    const user = userEvent.setup()
    render(<AddVsCodeTheme api={theme.api} onClose={() => undefined} />)
    expect(await screen.findByRole('button', { name: /^Paper/ })).toBeInTheDocument()
    await user.type(screen.getByLabelText('Find a VS Code theme'), 'nord dark')
    expect(screen.queryByRole('button', { name: /^Paper/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /^Nord/ }))
    expect(theme.api.addVsCode).toHaveBeenLastCalledWith('a')
    expect(
      screen.getByText('Nord was added. 17 of 19 colors were matched. The other 2 come from Carbonide Dark.')
    ).toBeInTheDocument()
    expect(screen.getByText('base.json was not found.')).toBeInTheDocument()
    expect(importText({ ...nord, notes: [], matched: 18 })).toContain('The other 1 comes from')
    expect(importText({ ...nord, notes: [], matched: 19 })).not.toContain('other')

    theme.api.addVsCode = vi.fn(async () => ({ ok: false, error: 'x.json: this is not valid JSON, see line 2.' }) as const)
    await user.click(screen.getByRole('button', { name: 'Choose a file' }))
    expect(theme.api.addVsCode).toHaveBeenLastCalledWith(undefined)
    expect(screen.getByRole('alert')).toHaveTextContent('this is not valid JSON')
  })
})
